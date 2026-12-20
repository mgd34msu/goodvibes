import { readFileSync } from 'node:fs';
import { endianness } from 'node:os';
import { dlopen, FFIType } from 'bun:ffi';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface LoopbackTcpSocketRecord {
  readonly family: 'ipv4' | 'ipv6';
  readonly localAddress: string;
  readonly localPort: number;
  readonly remoteAddress: string;
  readonly remotePort: number;
  readonly state: 'ESTABLISHED' | string;
  readonly ownerUid?: number | undefined;
  readonly ownerPid?: number | undefined;
  readonly sameOwner?: boolean | undefined;
}

export type DarwinLoopbackSocketProbe = (query: {
  readonly remoteAddress: string;
  readonly remotePort: number;
  readonly boundPort: number;
  readonly currentUid: number;
}) => readonly LoopbackTcpSocketRecord[] | null;

export type WindowsLoopbackSocketProbe = (query: {
  readonly remoteAddress: string;
  readonly remotePort: number;
  readonly boundPort: number;
}) => readonly LoopbackTcpSocketRecord[] | null;

export interface LoopbackPeerOwnerOptions {
  readonly platform?: NodeJS.Platform | undefined;
  /** Override current process UID on Linux/macOS (primarily for deterministic tests). */
  readonly currentUid?: number | undefined;
  /** Override reading `/proc/net/tcp` and `/proc/net/tcp6` on Linux (for deterministic tests). */
  readonly readProcFile?: ((path: string) => string | null) | undefined;
  /** Override endianness when parsing Linux `/proc/net/tcp*` hex addresses in tests. */
  readonly byteOrder?: 'LE' | 'BE' | undefined;
  /** Injectable macOS socket ownership probe for deterministic unit tests. */
  readonly darwinSocketProbe?: DarwinLoopbackSocketProbe | undefined;
  /** Injectable Windows socket ownership probe for deterministic unit tests. */
  readonly windowsSocketProbe?: WindowsLoopbackSocketProbe | undefined;
}

// ---------------------------------------------------------------------------
// Loopback Address Normalization & Matching
// ---------------------------------------------------------------------------

interface NormalizedLoopbackAddress {
  readonly family: 'ipv4' | 'ipv6';
  readonly canonical: string;
}

function parseIpv4Strict(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6ToBytes(raw: string): Uint8Array | null {
  if (!raw || raw.includes('%')) return null;
  const lower = raw.toLowerCase();
  const doubleColonParts = lower.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowEmbeddedIpv4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (allowEmbeddedIpv4 && i === tokens.length - 1 && tok.includes('.')) {
        const ipv4 = parseIpv4Strict(tok);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  let hextets: number[];
  if (doubleColonParts.length === 1) {
    const parsed = parseSide(doubleColonParts[0]!, true);
    if (!parsed || parsed.length !== 8) return null;
    hextets = parsed;
  } else {
    const left = parseSide(doubleColonParts[0]!, false);
    const right = parseSide(doubleColonParts[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array<number>(missing).fill(0), ...right];
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const h = hextets[i]!;
    bytes[i * 2] = (h >> 8) & 0xff;
    bytes[i * 2 + 1] = h & 0xff;
  }
  return bytes;
}

function formatLoopbackFromIpv6Bytes(bytes: Uint8Array): NormalizedLoopbackAddress | null {
  if (bytes.byteLength !== 16) return null;
  // Exact ::1
  let allZeroPrefix = true;
  for (let i = 0; i < 15; i += 1) {
    if (bytes[i] !== 0) {
      allZeroPrefix = false;
      break;
    }
  }
  if (allZeroPrefix && bytes[15] === 1) {
    return { family: 'ipv6', canonical: '::1' };
  }
  // IPv4-mapped ::ffff:127.x.x.x
  let isMapped = true;
  for (let i = 0; i < 10; i += 1) {
    if (bytes[i] !== 0) {
      isMapped = false;
      break;
    }
  }
  if (isMapped && bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127) {
    return {
      family: 'ipv4',
      canonical: `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`,
    };
  }
  return null;
}

export function normalizeLoopbackAddress(raw: string | undefined): NormalizedLoopbackAddress | null {
  if (!raw) return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  if (trimmed.includes('%')) return null;

  const ipv4 = parseIpv4Strict(trimmed);
  if (ipv4) {
    if (ipv4[0] !== 127) return null;
    return { family: 'ipv4', canonical: `${ipv4[0]}.${ipv4[1]}.${ipv4[2]}.${ipv4[3]}` };
  }

  const ipv6Bytes = parseIpv6ToBytes(trimmed);
  if (!ipv6Bytes) return null;
  return formatLoopbackFromIpv6Bytes(ipv6Bytes);
}

function isValidPort(port: number | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function swapPort16(netPort: number): number {
  const low16 = netPort & 0xffff;
  return ((low16 & 0xff) << 8) | ((low16 >> 8) & 0xff);
}

function matchesClientLoopbackSocket(
  rec: LoopbackTcpSocketRecord,
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
): boolean {
  if (rec.state !== 'ESTABLISHED') return false;
  if (rec.localPort !== remotePort || rec.remotePort !== boundPort) return false;
  const normLocal = normalizeLoopbackAddress(rec.localAddress);
  const normRemote = normalizeLoopbackAddress(rec.remoteAddress);
  if (!normLocal || !normRemote) return false;
  if (normLocal.family !== targetRemote.family || normRemote.family !== targetRemote.family) {
    return false;
  }
  return normLocal.canonical === targetRemote.canonical;
}

// ---------------------------------------------------------------------------
// Linux `/proc/net/tcp` & `/proc/net/tcp6` Verifier
// ---------------------------------------------------------------------------

function decodeProcIpv4Hex(hex: string, byteOrder: 'LE' | 'BE'): NormalizedLoopbackAddress | null {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
  const b0 = Number.parseInt(hex.slice(0, 2), 16);
  const b1 = Number.parseInt(hex.slice(2, 4), 16);
  const b2 = Number.parseInt(hex.slice(4, 6), 16);
  const b3 = Number.parseInt(hex.slice(6, 8), 16);
  const octets = byteOrder === 'LE' ? [b3, b2, b1, b0] : [b0, b1, b2, b3];
  if (octets[0] !== 127) return null;
  return { family: 'ipv4', canonical: `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}` };
}

function decodeProcIpv6Hex(hex: string, byteOrder: 'LE' | 'BE'): NormalizedLoopbackAddress | null {
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const bytes = new Uint8Array(16);
  for (let word = 0; word < 4; word += 1) {
    const start = word * 8;
    const w0 = Number.parseInt(hex.slice(start, start + 2), 16);
    const w1 = Number.parseInt(hex.slice(start + 2, start + 4), 16);
    const w2 = Number.parseInt(hex.slice(start + 4, start + 6), 16);
    const w3 = Number.parseInt(hex.slice(start + 6, start + 8), 16);
    const dst = word * 4;
    if (byteOrder === 'LE') {
      bytes[dst] = w3;
      bytes[dst + 1] = w2;
      bytes[dst + 2] = w1;
      bytes[dst + 3] = w0;
    } else {
      bytes[dst] = w0;
      bytes[dst + 1] = w1;
      bytes[dst + 2] = w2;
      bytes[dst + 3] = w3;
    }
  }
  return formatLoopbackFromIpv6Bytes(bytes);
}

function parseProcNetTcpTable(
  content: string,
  isIpv6: boolean,
  byteOrder: 'LE' | 'BE',
): readonly LoopbackTcpSocketRecord[] {
  const records: LoopbackTcpSocketRecord[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 8) continue;
    const stateHex = cols[3];
    if (stateHex?.toUpperCase() !== '01') continue; // 01 = TCP_ESTABLISHED

    const localParts = cols[1]?.split(':');
    const remParts = cols[2]?.split(':');
    if (localParts?.length !== 2 || remParts?.length !== 2) continue;

    const localPort = Number.parseInt(localParts[1]!, 16);
    const remotePort = Number.parseInt(remParts[1]!, 16);
    if (!isValidPort(localPort) || !isValidPort(remotePort)) continue;

    const localNorm = isIpv6
      ? decodeProcIpv6Hex(localParts[0]!, byteOrder)
      : decodeProcIpv4Hex(localParts[0]!, byteOrder);
    const remNorm = isIpv6
      ? decodeProcIpv6Hex(remParts[0]!, byteOrder)
      : decodeProcIpv4Hex(remParts[0]!, byteOrder);
    if (!localNorm || !remNorm) continue;

    const uid = Number.parseInt(cols[7]!, 10);
    if (!Number.isInteger(uid) || uid < 0) continue;

    records.push({
      family: localNorm.family,
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerUid: uid,
    });
  }
  return records;
}

function readProcFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function verifyLinuxLoopbackPeerOwner(
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
  currentUid: number,
  readProcFile: (path: string) => string | null,
  byteOrder: 'LE' | 'BE',
): boolean {
  const procPaths: ReadonlyArray<{ readonly path: string; readonly isIpv6: boolean }> =
    targetRemote.family === 'ipv6'
      ? [{ path: '/proc/net/tcp6', isIpv6: true }]
      : [
          { path: '/proc/net/tcp', isIpv6: false },
          { path: '/proc/net/tcp6', isIpv6: true },
        ];

  let foundMatch = false;
  for (const entry of procPaths) {
    let raw: string | null;
    try {
      raw = readProcFile(entry.path);
    } catch {
      return false;
    }
    if (!raw) continue;
    const records = parseProcNetTcpTable(raw, entry.isIpv6, byteOrder);
    for (const rec of records) {
      if (!matchesClientLoopbackSocket(rec, targetRemote, remotePort, boundPort)) continue;
      if (rec.ownerUid !== currentUid) return false;
      foundMatch = true;
    }
  }
  return foundMatch;
}

// ---------------------------------------------------------------------------
// macOS `libSystem.B.dylib` (`proc_listpids` + `proc_pidfdinfo`) Verifier
// ---------------------------------------------------------------------------

const DARWIN_PROC_ALL_PIDS = 1;
const DARWIN_PROC_PIDLISTFDS = 1;
const DARWIN_PROC_PIDTBSDINFO = 3;
const DARWIN_PROC_PIDFDSOCKETINFO = 3;
const DARWIN_PROX_FDTYPE_SOCKET = 2;
const DARWIN_PROC_FDINFO_SIZE = 8;
const DARWIN_PROC_BSDINFO_SIZE = 136;
const DARWIN_PROC_BSDINFO_UID_OFFSET = 20;

export const DARWIN_SOCKET_FDINFO_SIZE = 792;
export const DARWIN_SOI_FAMILY_OFFSET = 216;
export const DARWIN_SOI_KIND_OFFSET = 288;
export const DARWIN_TCP_FPORT_OFFSET = 296;
export const DARWIN_TCP_LPORT_OFFSET = 300;
export const DARWIN_TCP_VFLAG_OFFSET = 320;
export const DARWIN_TCP_FADDR_OFFSET = 328;
export const DARWIN_TCP_LADDR_OFFSET = 344;
export const DARWIN_TCP_STATE_OFFSET = 384;

const DARWIN_AF_INET = 2;
const DARWIN_AF_INET6 = 30;
const DARWIN_SOCKINFO_TCP = 2;
const DARWIN_INI_IPV4 = 1;
const DARWIN_INI_IPV6 = 2;
const DARWIN_TSI_S_ESTABLISHED = 4;

/**
 * Parse a macOS `struct socket_fdinfo` buffer returned by
 * `proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, ...)` into a loopback TCP record.
 * Exported for cross-platform binary layout verification tests.
 */
export function parseDarwinSocketFdInfo(
  buf: Uint8Array,
  ownerUid: number,
  ownerPid?: number,
): LoopbackTcpSocketRecord | null {
  if (buf.byteLength < DARWIN_TCP_STATE_OFFSET + 4) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const soiKind = view.getInt32(DARWIN_SOI_KIND_OFFSET, true);
  if (soiKind !== DARWIN_SOCKINFO_TCP) return null;

  const tcpState = view.getInt32(DARWIN_TCP_STATE_OFFSET, true);
  if (tcpState !== DARWIN_TSI_S_ESTABLISHED) return null;

  const soiFamily = view.getInt32(DARWIN_SOI_FAMILY_OFFSET, true);
  const vflag = view.getUint8(DARWIN_TCP_VFLAG_OFFSET);
  const remotePort = swapPort16(view.getInt32(DARWIN_TCP_FPORT_OFFSET, true));
  const localPort = swapPort16(view.getInt32(DARWIN_TCP_LPORT_OFFSET, true));
  if (!isValidPort(localPort) || !isValidPort(remotePort)) return null;

  if (soiFamily === DARWIN_AF_INET || (vflag & DARWIN_INI_IPV4) !== 0) {
    // in_addr sits at +12 within the 16-byte in4in6_addr union
    const fOff = DARWIN_TCP_FADDR_OFFSET + 12;
    const lOff = DARWIN_TCP_LADDR_OFFSET + 12;
    const localIp = `${buf[lOff]}.${buf[lOff + 1]}.${buf[lOff + 2]}.${buf[lOff + 3]}`;
    const remoteIp = `${buf[fOff]}.${buf[fOff + 1]}.${buf[fOff + 2]}.${buf[fOff + 3]}`;
    const localNorm = normalizeLoopbackAddress(localIp);
    const remoteNorm = normalizeLoopbackAddress(remoteIp);
    if (!localNorm || !remoteNorm) return null;
    return {
      family: 'ipv4',
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remoteNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerUid,
      ...(ownerPid !== undefined ? { ownerPid } : {}),
    };
  }

  if (soiFamily === DARWIN_AF_INET6 || (vflag & DARWIN_INI_IPV6) !== 0) {
    const localNorm = formatLoopbackFromIpv6Bytes(
      buf.subarray(DARWIN_TCP_LADDR_OFFSET, DARWIN_TCP_LADDR_OFFSET + 16),
    );
    const remoteNorm = formatLoopbackFromIpv6Bytes(
      buf.subarray(DARWIN_TCP_FADDR_OFFSET, DARWIN_TCP_FADDR_OFFSET + 16),
    );
    if (!localNorm || !remoteNorm) return null;
    return {
      family: localNorm.family,
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remoteNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerUid,
      ...(ownerPid !== undefined ? { ownerPid } : {}),
    };
  }

  return null;
}

interface DarwinLibProcFfi {
  proc_listpids(type: number, typeinfo: number, buffer: Uint8Array | null, buffersize: number): number;
  proc_pidinfo(pid: number, flavor: number, arg: bigint, buffer: Uint8Array | null, buffersize: number): number;
  proc_pidfdinfo(pid: number, fd: number, flavor: number, buffer: Uint8Array, buffersize: number): number;
}

let cachedDarwinLibProc: DarwinLibProcFfi | null | undefined;

function loadDarwinLibProc(): DarwinLibProcFfi | null {
  if (cachedDarwinLibProc !== undefined) return cachedDarwinLibProc;
  if (process.platform !== 'darwin') {
    cachedDarwinLibProc = null;
    return null;
  }
  try {
    const lib = dlopen('/usr/lib/libSystem.B.dylib', {
      proc_listpids: {
        args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
      proc_pidinfo: {
        args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
      proc_pidfdinfo: {
        args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    cachedDarwinLibProc = {
      proc_listpids: (t, ti, b, sz) => lib.symbols.proc_listpids(t, ti, b, sz),
      proc_pidinfo: (p, fl, arg, b, sz) => lib.symbols.proc_pidinfo(p, fl, arg, b, sz),
      proc_pidfdinfo: (p, fd, fl, b, sz) => lib.symbols.proc_pidfdinfo(p, fd, fl, b, sz),
    };
    return cachedDarwinLibProc;
  } catch {
    cachedDarwinLibProc = null;
    return null;
  }
}

function queryNativeDarwinLoopbackSockets(currentUid: number): readonly LoopbackTcpSocketRecord[] | null {
  const lib = loadDarwinLibProc();
  if (!lib) return null;

  try {
    const neededBytes = lib.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, null, 0);
    if (neededBytes <= 0) return null;

    const pidBufSize = Math.max(neededBytes + 1024, 4096);
    const pidBytes = new Uint8Array(pidBufSize);
    const actualBytes = lib.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, pidBytes, pidBufSize);
    if (actualBytes <= 0) return null;

    const pidView = new DataView(pidBytes.buffer, pidBytes.byteOffset, actualBytes);
    const pidCount = Math.floor(actualBytes / 4);
    const bsdInfoBuf = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
    const bsdInfoView = new DataView(bsdInfoBuf.buffer);
    const socketInfoBuf = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);
    const results: LoopbackTcpSocketRecord[] = [];

    for (let i = 0; i < pidCount; i += 1) {
      const pid = pidView.getInt32(i * 4, true);
      if (pid <= 0) continue;

      const bsdBytes = lib.proc_pidinfo(
        pid,
        DARWIN_PROC_PIDTBSDINFO,
        0n,
        bsdInfoBuf,
        DARWIN_PROC_BSDINFO_SIZE,
      );
      if (bsdBytes < DARWIN_PROC_BSDINFO_UID_OFFSET + 4) continue;
      const pidUid = bsdInfoView.getUint32(DARWIN_PROC_BSDINFO_UID_OFFSET, true);
      if (pidUid !== currentUid) continue;

      const fdNeeded = lib.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, null, 0);
      if (fdNeeded <= 0) continue;
      const fdBuf = new Uint8Array(fdNeeded + DARWIN_PROC_FDINFO_SIZE * 16);
      const fdActual = lib.proc_pidinfo(pid, DARWIN_PROC_PIDLISTFDS, 0n, fdBuf, fdBuf.byteLength);
      if (fdActual <= 0) continue;

      const fdView = new DataView(fdBuf.buffer, fdBuf.byteOffset, fdActual);
      const fdCount = Math.floor(fdActual / DARWIN_PROC_FDINFO_SIZE);
      for (let j = 0; j < fdCount; j += 1) {
        const off = j * DARWIN_PROC_FDINFO_SIZE;
        const fdType = fdView.getUint32(off + 4, true);
        if (fdType !== DARWIN_PROX_FDTYPE_SOCKET) continue;
        const fdNum = fdView.getInt32(off, true);
        const sockBytes = lib.proc_pidfdinfo(
          pid,
          fdNum,
          DARWIN_PROC_PIDFDSOCKETINFO,
          socketInfoBuf,
          DARWIN_SOCKET_FDINFO_SIZE,
        );
        if (sockBytes <= 0) continue;
        const parsed = parseDarwinSocketFdInfo(socketInfoBuf.subarray(0, sockBytes), pidUid, pid);
        if (parsed) results.push(parsed);
      }
    }
    return results;
  } catch {
    return null;
  }
}

function verifyDarwinLoopbackPeerOwner(
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
  currentUid: number,
  probe?: DarwinLoopbackSocketProbe,
): boolean {
  let records: readonly LoopbackTcpSocketRecord[] | null;
  try {
    records = probe
      ? probe({ remoteAddress: targetRemote.canonical, remotePort, boundPort, currentUid })
      : queryNativeDarwinLoopbackSockets(currentUid);
  } catch {
    return false;
  }
  if (!records) return false;

  let foundMatch = false;
  for (const rec of records) {
    if (!matchesClientLoopbackSocket(rec, targetRemote, remotePort, boundPort)) continue;
    if (rec.ownerUid !== currentUid) return false;
    foundMatch = true;
  }
  return foundMatch;
}

// ---------------------------------------------------------------------------
// Windows `iphlpapi.dll` + `advapi32.dll` (`GetExtendedTcpTable` + `EqualSid`)
// ---------------------------------------------------------------------------

const WIN32_AF_INET = 2;
const WIN32_AF_INET6 = 23;
const WIN32_TCP_TABLE_OWNER_PID_ALL = 5;
const WIN32_MIB_TCP_STATE_ESTAB = 5;
const WIN32_ERROR_INSUFFICIENT_BUFFER = 122;
const WIN32_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WIN32_TOKEN_QUERY = 0x0008;
const WIN32_TOKEN_USER_INFO_CLASS = 1;

export const WIN32_MIB_TCPROW_OWNER_PID_SIZE = 24;
export const WIN32_MIB_TCP6ROW_OWNER_PID_SIZE = 56;

/**
 * Parse a Windows `MIB_TCPTABLE_OWNER_PID` buffer returned by
 * `GetExtendedTcpTable(..., AF_INET, TCP_TABLE_OWNER_PID_ALL, 0)`.
 * Exported for cross-platform binary layout verification tests.
 */
export function parseWindowsTcp4Table(buf: Uint8Array): readonly LoopbackTcpSocketRecord[] {
  if (buf.byteLength < 4) return [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint32(0, true);
  const maxEntries = Math.floor((buf.byteLength - 4) / WIN32_MIB_TCPROW_OWNER_PID_SIZE);
  const n = Math.min(count, maxEntries);
  const out: LoopbackTcpSocketRecord[] = [];

  for (let i = 0; i < n; i += 1) {
    const off = 4 + i * WIN32_MIB_TCPROW_OWNER_PID_SIZE;
    const state = view.getUint32(off, true);
    if (state !== WIN32_MIB_TCP_STATE_ESTAB) continue;

    const localIp = `${buf[off + 4]}.${buf[off + 5]}.${buf[off + 6]}.${buf[off + 7]}`;
    const localPort = swapPort16(view.getUint32(off + 8, true));
    const remoteIp = `${buf[off + 12]}.${buf[off + 13]}.${buf[off + 14]}.${buf[off + 15]}`;
    const remotePort = swapPort16(view.getUint32(off + 16, true));
    const owningPid = view.getUint32(off + 20, true);

    if (!isValidPort(localPort) || !isValidPort(remotePort)) continue;
    const localNorm = normalizeLoopbackAddress(localIp);
    const remoteNorm = normalizeLoopbackAddress(remoteIp);
    if (!localNorm || !remoteNorm) continue;

    out.push({
      family: 'ipv4',
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remoteNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerPid: owningPid,
    });
  }
  return out;
}

/**
 * Parse a Windows `MIB_TCP6TABLE_OWNER_PID` buffer returned by
 * `GetExtendedTcpTable(..., AF_INET6, TCP_TABLE_OWNER_PID_ALL, 0)`.
 * Exported for cross-platform binary layout verification tests.
 */
export function parseWindowsTcp6Table(buf: Uint8Array): readonly LoopbackTcpSocketRecord[] {
  if (buf.byteLength < 4) return [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint32(0, true);
  const maxEntries = Math.floor((buf.byteLength - 4) / WIN32_MIB_TCP6ROW_OWNER_PID_SIZE);
  const n = Math.min(count, maxEntries);
  const out: LoopbackTcpSocketRecord[] = [];

  for (let i = 0; i < n; i += 1) {
    const off = 4 + i * WIN32_MIB_TCP6ROW_OWNER_PID_SIZE;
    const state = view.getUint32(off + 48, true);
    if (state !== WIN32_MIB_TCP_STATE_ESTAB) continue;

    const localNorm = formatLoopbackFromIpv6Bytes(buf.subarray(off, off + 16));
    const localPort = swapPort16(view.getUint32(off + 20, true));
    const remoteNorm = formatLoopbackFromIpv6Bytes(buf.subarray(off + 24, off + 40));
    const remotePort = swapPort16(view.getUint32(off + 44, true));
    const owningPid = view.getUint32(off + 52, true);

    if (!isValidPort(localPort) || !isValidPort(remotePort) || !localNorm || !remoteNorm) continue;

    out.push({
      family: localNorm.family,
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remoteNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerPid: owningPid,
    });
  }
  return out;
}

interface WindowsLoopbackFfi {
  GetExtendedTcpTable(
    pTcpTable: Uint8Array | null,
    pdwSize: Uint32Array,
    bOrder: number,
    ulAf: number,
    tableClass: number,
    reserved: number,
  ): number;
  GetCurrentProcess(): bigint;
  OpenProcess(dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number): bigint;
  CloseHandle(hObject: bigint): number;
  OpenProcessToken(processHandle: bigint, desiredAccess: number, tokenHandle: BigUint64Array): number;
  GetTokenInformation(
    tokenHandle: bigint,
    tokenInfoClass: number,
    tokenInfo: Uint8Array | null,
    tokenInfoLength: number,
    returnLength: Uint32Array,
  ): number;
  EqualSid(pSid1: bigint, pSid2: bigint): number;
}

let cachedWindowsLoopbackFfi: WindowsLoopbackFfi | null | undefined;

function loadWindowsLoopbackFfi(): WindowsLoopbackFfi | null {
  if (cachedWindowsLoopbackFfi !== undefined) return cachedWindowsLoopbackFfi;
  if (process.platform !== 'win32') {
    cachedWindowsLoopbackFfi = null;
    return null;
  }
  try {
    const iphlpapi = dlopen('iphlpapi.dll', {
      GetExtendedTcpTable: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.u32, FFIType.u32],
        returns: FFIType.u32,
      },
    });
    const kernel32 = dlopen('kernel32.dll', {
      GetCurrentProcess: {
        args: [],
        returns: FFIType.u64,
      },
      OpenProcess: {
        args: [FFIType.u32, FFIType.i32, FFIType.u32],
        returns: FFIType.u64,
      },
      CloseHandle: {
        args: [FFIType.u64],
        returns: FFIType.i32,
      },
    });
    const advapi32 = dlopen('advapi32.dll', {
      OpenProcessToken: {
        args: [FFIType.u64, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      GetTokenInformation: {
        args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      EqualSid: {
        args: [FFIType.u64, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    cachedWindowsLoopbackFfi = {
      GetExtendedTcpTable: (tbl, sz, ord, af, cls, res) =>
        iphlpapi.symbols.GetExtendedTcpTable(tbl, sz, ord, af, cls, res),
      GetCurrentProcess: () => kernel32.symbols.GetCurrentProcess(),
      OpenProcess: (access, inherit, pid) => kernel32.symbols.OpenProcess(access, inherit, pid),
      CloseHandle: (h) => kernel32.symbols.CloseHandle(h),
      OpenProcessToken: (hProc, access, outTok) => advapi32.symbols.OpenProcessToken(hProc, access, outTok),
      GetTokenInformation: (hTok, cls, buf, len, retLen) =>
        advapi32.symbols.GetTokenInformation(hTok, cls, buf, len, retLen),
      EqualSid: (s1, s2) => advapi32.symbols.EqualSid(s1, s2),
    };
    return cachedWindowsLoopbackFfi;
  } catch {
    cachedWindowsLoopbackFfi = null;
    return null;
  }
}

function readTokenUserBuffer(
  ffi: WindowsLoopbackFfi,
  processHandle: bigint,
): { readonly buf: Uint8Array; readonly sidPtr: bigint } | null {
  const tokenOut = new BigUint64Array(1);
  if (ffi.OpenProcessToken(processHandle, WIN32_TOKEN_QUERY, tokenOut) === 0) return null;
  const hToken = tokenOut[0] ?? 0n;
  if (hToken === 0n) return null;
  try {
    const needed = new Uint32Array(1);
    ffi.GetTokenInformation(hToken, WIN32_TOKEN_USER_INFO_CLASS, null, 0, needed);
    const size = needed[0] ?? 0;
    if (size < 16 || size > 65_536) return null;
    const buf = new Uint8Array(size);
    const ok = ffi.GetTokenInformation(hToken, WIN32_TOKEN_USER_INFO_CLASS, buf, size, needed);
    if (ok === 0) return null;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    // TOKEN_USER.User.Sid is the first pointer-sized field (offset 0)
    const sidPtr = view.getBigUint64(0, true);
    if (sidPtr === 0n) return null;
    return { buf, sidPtr };
  } finally {
    try { ffi.CloseHandle(hToken); } catch { /* ignore */ }
  }
}

function isWindowsPidSameTokenSid(ffi: WindowsLoopbackFfi, pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const selfToken = readTokenUserBuffer(ffi, ffi.GetCurrentProcess());
  if (!selfToken) return false;

  const hPeer = ffi.OpenProcess(WIN32_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (hPeer === 0n) return false;
  try {
    const peerToken = readTokenUserBuffer(ffi, hPeer);
    if (!peerToken) return false;
    return ffi.EqualSid(selfToken.sidPtr, peerToken.sidPtr) !== 0;
  } finally {
    try { ffi.CloseHandle(hPeer); } catch { /* ignore */ }
  }
}

function queryNativeWindowsLoopbackSockets(
  targetFamily: 'ipv4' | 'ipv6',
): readonly LoopbackTcpSocketRecord[] | null {
  const ffi = loadWindowsLoopbackFfi();
  if (!ffi) return null;

  const families: readonly number[] =
    targetFamily === 'ipv6' ? [WIN32_AF_INET6] : [WIN32_AF_INET, WIN32_AF_INET6];
  const all: LoopbackTcpSocketRecord[] = [];

  try {
    for (const af of families) {
      const sizeArr = new Uint32Array(1);
      const firstStatus = ffi.GetExtendedTcpTable(
        null,
        sizeArr,
        0,
        af,
        WIN32_TCP_TABLE_OWNER_PID_ALL,
        0,
      );
      if (firstStatus !== WIN32_ERROR_INSUFFICIENT_BUFFER && firstStatus !== 0) {
        return null;
      }
      const allocSize = Math.max((sizeArr[0] ?? 0) + 4096, 4096);
      const tableBuf = new Uint8Array(allocSize);
      sizeArr[0] = allocSize;
      const status = ffi.GetExtendedTcpTable(
        tableBuf,
        sizeArr,
        0,
        af,
        WIN32_TCP_TABLE_OWNER_PID_ALL,
        0,
      );
      if (status !== 0) return null;
      const parsed =
        af === WIN32_AF_INET
          ? parseWindowsTcp4Table(tableBuf)
          : parseWindowsTcp6Table(tableBuf);
      for (const rec of parsed) {
        const sameOwner = rec.ownerPid !== undefined ? isWindowsPidSameTokenSid(ffi, rec.ownerPid) : false;
        all.push({ ...rec, sameOwner });
      }
    }
    return all;
  } catch {
    return null;
  }
}

function verifyWindowsLoopbackPeerOwner(
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
  probe?: WindowsLoopbackSocketProbe,
): boolean {
  let records: readonly LoopbackTcpSocketRecord[] | null;
  try {
    records = probe
      ? probe({ remoteAddress: targetRemote.canonical, remotePort, boundPort })
      : queryNativeWindowsLoopbackSockets(targetRemote.family);
  } catch {
    return false;
  }
  if (!records) return false;

  let foundMatch = false;
  for (const rec of records) {
    if (!matchesClientLoopbackSocket(rec, targetRemote, remotePort, boundPort)) continue;
    if (rec.sameOwner !== true) return false;
    foundMatch = true;
  }
  return foundMatch;
}

// ---------------------------------------------------------------------------
// Cross-OS Entry Point
// ---------------------------------------------------------------------------

/**
 * Synchronously verify that a loopback TCP peer `(remoteAddress, remotePort)` connected
 * to local server port `boundPort` belongs to the SAME OS user/owner as the current process.
 *
 * - **Linux**: parses `/proc/net/tcp` and `/proc/net/tcp6` matching `state=01` (ESTABLISHED)
 *   and `uid === process.getuid()`.
 * - **macOS**: queries native `libSystem.B.dylib` (`proc_listpids` + `proc_pidfdinfo`) via
 *   `bun:ffi` with zero subprocesses.
 * - **Windows**: queries native `iphlpapi.dll` (`GetExtendedTcpTable`) + `advapi32.dll`
 *   (`OpenProcessToken` / `GetTokenInformation(TokenUser)` / `EqualSid`) via `bun:ffi`
 *   with zero subprocesses.
 *
 * Strictly fail-closed: non-loopback addresses, invalid ports, probe/FFI errors, and
 * unsupported platforms always return `false`.
 */
export function isLoopbackPeerSameOwner(
  remoteAddress: string | undefined,
  remotePort: number | undefined,
  boundPort: number,
  opts?: LoopbackPeerOwnerOptions,
): boolean {
  const normalized = normalizeLoopbackAddress(remoteAddress);
  if (!normalized || !isValidPort(remotePort) || !isValidPort(boundPort)) {
    return false;
  }

  const platform = opts?.platform ?? process.platform;

  if (platform === 'linux') {
    const uid = opts?.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (!Number.isInteger(uid) || uid < 0) return false;
    const byteOrder = opts?.byteOrder ?? endianness();
    return verifyLinuxLoopbackPeerOwner(
      normalized,
      remotePort,
      boundPort,
      uid,
      opts?.readProcFile ?? readProcFileSafe,
      byteOrder,
    );
  }

  if (platform === 'darwin') {
    const uid = opts?.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (!Number.isInteger(uid) || uid < 0) return false;
    return verifyDarwinLoopbackPeerOwner(
      normalized,
      remotePort,
      boundPort,
      uid,
      opts?.darwinSocketProbe,
    );
  }

  if (platform === 'win32') {
    return verifyWindowsLoopbackPeerOwner(
      normalized,
      remotePort,
      boundPort,
      opts?.windowsSocketProbe,
    );
  }

  return false;
}
