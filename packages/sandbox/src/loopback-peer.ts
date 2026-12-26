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
  /** Linux: the number under which the processes that hold the socket show it. */
  readonly inode?: string | undefined;
  readonly sameOwner?: boolean | undefined;
}

export type DarwinLoopbackSocketProbe = (query: {
  readonly remoteAddress: string;
  readonly remotePort: number;
  readonly boundPort: number;
  readonly currentUid: number;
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

export function parseIpv6ToBytes(raw: string): Uint8Array | null {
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
    const inode = cols[9];

    records.push({
      family: localNorm.family,
      localAddress: localNorm.canonical,
      localPort,
      remoteAddress: remNorm.canonical,
      remotePort,
      state: 'ESTABLISHED',
      ownerUid: uid,
      ...(inode && inode !== '0' ? { inode } : {}),
    });
  }
  return records;
}

export function readProcFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function ownLinuxLoopbackSockets(
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
  currentUid: number,
  readProcFile: (path: string) => string | null,
  byteOrder: 'LE' | 'BE',
): readonly LoopbackTcpSocketRecord[] {
  const procPaths: ReadonlyArray<{ readonly path: string; readonly isIpv6: boolean }> =
    targetRemote.family === 'ipv6'
      ? [{ path: '/proc/net/tcp6', isIpv6: true }]
      : [
          { path: '/proc/net/tcp', isIpv6: false },
          { path: '/proc/net/tcp6', isIpv6: true },
        ];

  const found: LoopbackTcpSocketRecord[] = [];
  for (const entry of procPaths) {
    let raw: string | null;
    try {
      raw = readProcFile(entry.path);
    } catch {
      return [];
    }
    if (!raw) continue;
    const records = parseProcNetTcpTable(raw, entry.isIpv6, byteOrder);
    for (const rec of records) {
      if (!matchesClientLoopbackSocket(rec, targetRemote, remotePort, boundPort)) continue;
      if (rec.ownerUid !== currentUid) return [];
      found.push(rec);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// macOS `libSystem.B.dylib` (`proc_listpids` + `proc_pidfdinfo`) Verifier
// ---------------------------------------------------------------------------

const DARWIN_PROC_ALL_PIDS = 1;
const DARWIN_PROC_PIDLISTFDS = 1;
const DARWIN_PROC_PIDTBSDINFO = 3;
const DARWIN_PROC_PIDFDSOCKETINFO = 3;
const DARWIN_PROX_FDTYPE_SOCKET = 2;
/** `struct vnode_fdinfowithpath`: about the open file, then 1,024 bytes with its path. */
const DARWIN_PROC_PIDFDVNODEPATHINFO = 2;
const DARWIN_PROX_FDTYPE_VNODE = 1;
const DARWIN_VNODE_FDINFO_SIZE = 1200;
const DARWIN_VNODE_PATH_OFFSET = 176;
const DARWIN_PROC_FDINFO_SIZE = 8;
const DARWIN_PROC_BSDINFO_SIZE = 136;
const DARWIN_PROC_BSDINFO_UID_OFFSET = 20;
/** `struct proc_bsdshortinfo`. Unlike the long one it can be read for the processes of every user. */
const DARWIN_PROC_PIDT_SHORTBSDINFO = 13;
const DARWIN_SHORTBSDINFO_SIZE = 64;
const DARWIN_SHORTBSDINFO_PPID_OFFSET = 4;
const DARWIN_SHORTBSDINFO_COMM_OFFSET = 16;
const DARWIN_SHORTBSDINFO_COMM_SIZE = 16;
/** `struct proc_pidcoalitioninfo`: the numbers of the two groups in which launchd starts each job, then three that are not used. */
const DARWIN_PROC_PIDCOALITIONINFO = 20;
const DARWIN_COALITIONINFO_SIZE = 40;
/** For `proc_listpids`: the processes that this one has started. */
const DARWIN_PROC_PPID_ONLY = 6;
/** `struct proc_taskinfo` */
const DARWIN_PROC_PIDTASKINFO = 4;
const DARWIN_TASKINFO_SIZE = 96;
const DARWIN_TASKINFO_CSW_OFFSET = 80;

export const DARWIN_SOCKET_FDINFO_SIZE = 792;
export const DARWIN_SOI_FAMILY_OFFSET = 184;
export const DARWIN_SOI_KIND_OFFSET = 256;
export const DARWIN_TCP_FPORT_OFFSET = 264;
export const DARWIN_TCP_LPORT_OFFSET = 268;
export const DARWIN_TCP_VFLAG_OFFSET = 288;
export const DARWIN_TCP_FADDR_OFFSET = 296;
export const DARWIN_TCP_LADDR_OFFSET = 312;
export const DARWIN_TCP_STATE_OFFSET = 344;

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
  getsid(pid: number): number;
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
      getsid: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    cachedDarwinLibProc = {
      proc_listpids: (t, ti, b, sz) => lib.symbols.proc_listpids(t, ti, b, sz),
      proc_pidinfo: (p, fl, arg, b, sz) => lib.symbols.proc_pidinfo(p, fl, arg, b, sz),
      proc_pidfdinfo: (p, fd, fl, b, sz) => lib.symbols.proc_pidfdinfo(p, fd, fl, b, sz),
      getsid: (p) => lib.symbols.getsid(p),
    };
    return cachedDarwinLibProc;
  } catch {
    cachedDarwinLibProc = null;
    return null;
  }
}

/** What macOS says about a process: see `ProcessFacts`. */
export function darwinProcess(pid: number): { readonly name: string; readonly parent: number; readonly session: number; readonly job?: bigint } | null {
  const lib = loadDarwinLibProc();
  if (!lib) return null;
  const facts = new Uint8Array(DARWIN_SHORTBSDINFO_SIZE);
  if (lib.proc_pidinfo(pid, DARWIN_PROC_PIDT_SHORTBSDINFO, 0n, facts, facts.byteLength) !== facts.byteLength) return null;
  const name = facts.subarray(DARWIN_SHORTBSDINFO_COMM_OFFSET, DARWIN_SHORTBSDINFO_COMM_OFFSET + DARWIN_SHORTBSDINFO_COMM_SIZE);
  const job = new Uint8Array(DARWIN_COALITIONINFO_SIZE);
  const hasJob = lib.proc_pidinfo(pid, DARWIN_PROC_PIDCOALITIONINFO, 0n, job, job.byteLength) === job.byteLength;
  return {
    name: new TextDecoder().decode(name).split('\0', 1)[0]!,
    parent: new DataView(facts.buffer).getInt32(DARWIN_SHORTBSDINFO_PPID_OFFSET, true),
    session: lib.getsid(pid),
    ...(hasJob ? { job: new DataView(job.buffer).getBigUint64(0, true) } : {}),
  };
}

/** How often macOS has given a process the processor so far. */
export function darwinTurns(pid: number): number | undefined {
  const facts = new Uint8Array(DARWIN_TASKINFO_SIZE);
  if (loadDarwinLibProc()?.proc_pidinfo(pid, DARWIN_PROC_PIDTASKINFO, 0n, facts, facts.byteLength) !== facts.byteLength) return undefined;
  return new DataView(facts.buffer).getInt32(DARWIN_TASKINFO_CSW_OFFSET, true);
}

export const hasStartedOnDarwin = (pid: number): boolean => (loadDarwinLibProc()?.proc_listpids(DARWIN_PROC_PPID_ONLY, pid, new Uint8Array(64), 64) ?? 0) > 0;

/** Goes through what programs of this user have open, of one type. `take` reads each with `flavor` into `info` first. Says whether macOS let it. */
function eachDarwinFile(currentUid: number, type: number, flavor: number, info: Uint8Array, take: (pid: number, size: number) => void): boolean {
  const lib = loadDarwinLibProc();
  if (!lib) return false;

  try {
    const neededBytes = lib.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, null, 0);
    if (neededBytes <= 0) return false;

    const pidBufSize = Math.max(neededBytes + 1024, 4096);
    const pidBytes = new Uint8Array(pidBufSize);
    const actualBytes = lib.proc_listpids(DARWIN_PROC_ALL_PIDS, 0, pidBytes, pidBufSize);
    if (actualBytes <= 0) return false;

    const pidView = new DataView(pidBytes.buffer, pidBytes.byteOffset, actualBytes);
    const pidCount = Math.floor(actualBytes / 4);
    const bsdInfoBuf = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
    const bsdInfoView = new DataView(bsdInfoBuf.buffer);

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
        if (fdView.getUint32(off + 4, true) !== type) continue;
        const size = lib.proc_pidfdinfo(pid, fdView.getInt32(off, true), flavor, info, info.byteLength);
        if (size > 0) take(pid, size);
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** All connections on this computer that programs of this user hold. */
export function queryNativeDarwinLoopbackSockets(currentUid: number): readonly LoopbackTcpSocketRecord[] | null {
  const results: LoopbackTcpSocketRecord[] = [];
  const info = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);
  const isRead = eachDarwinFile(currentUid, DARWIN_PROX_FDTYPE_SOCKET, DARWIN_PROC_PIDFDSOCKETINFO, info, (pid, size) => {
    const parsed = parseDarwinSocketFdInfo(info.subarray(0, size), currentUid, pid);
    if (parsed) results.push(parsed);
  });
  return isRead ? results : null;
}

/** The files with such a name that programs of this user have open on macOS, each with the process. */
export function darwinOpenFiles(pattern: RegExp): Array<{ readonly pid: number; readonly path: string }> {
  const found: Array<{ readonly pid: number; readonly path: string }> = [];
  const info = new Uint8Array(DARWIN_VNODE_FDINFO_SIZE);
  eachDarwinFile(process.getuid?.() ?? -1, DARWIN_PROX_FDTYPE_VNODE, DARWIN_PROC_PIDFDVNODEPATHINFO, info, (pid, size) => {
    if (size !== info.byteLength) return;
    const path = new TextDecoder().decode(info.subarray(DARWIN_VNODE_PATH_OFFSET, info.indexOf(0, DARWIN_VNODE_PATH_OFFSET)));
    if (pattern.test(path)) found.push({ pid, path });
  });
  return found;
}

function ownDarwinLoopbackSockets(
  targetRemote: NormalizedLoopbackAddress,
  remotePort: number,
  boundPort: number,
  currentUid: number,
  probe?: DarwinLoopbackSocketProbe,
): readonly LoopbackTcpSocketRecord[] {
  let records: readonly LoopbackTcpSocketRecord[] | null;
  try {
    records = probe
      ? probe({ remoteAddress: targetRemote.canonical, remotePort, boundPort, currentUid })
      : queryNativeDarwinLoopbackSockets(currentUid);
  } catch {
    return [];
  }
  const found = records?.filter((rec) => matchesClientLoopbackSocket(rec, targetRemote, remotePort, boundPort)) ?? [];
  return found.every((rec) => rec.ownerUid === currentUid) ? found : [];
}

// ---------------------------------------------------------------------------
// Cross-OS Entry Point
// ---------------------------------------------------------------------------

/**
 * The other end of a loopback TCP connection `(remoteAddress, remotePort)` to local server port `boundPort`,
 * once for every socket (Linux) or process (macOS) that shows it, when it belongs to the SAME OS user/owner as
 * the current process. Otherwise empty.
 *
 * - **Linux (including WSL2)**: parses `/proc/net/tcp` and `/proc/net/tcp6` matching
 *   `state=01` (ESTABLISHED) and `uid === process.getuid()`.
 * - **macOS**: queries native `libSystem.B.dylib` (`proc_listpids` + `proc_pidfdinfo`) via
 *   `bun:ffi` with zero subprocesses.
 *
 * Strictly fail-closed: non-loopback addresses, invalid ports, probe/FFI errors, and
 * unsupported platforms always give nothing.
 */
export function ownLoopbackPeerSockets(
  remoteAddress: string | undefined,
  remotePort: number | undefined,
  boundPort: number,
  opts?: LoopbackPeerOwnerOptions,
): readonly LoopbackTcpSocketRecord[] {
  const normalized = normalizeLoopbackAddress(remoteAddress);
  if (!normalized || !isValidPort(remotePort) || !isValidPort(boundPort)) {
    return [];
  }

  const platform = opts?.platform ?? process.platform;

  if (platform === 'linux') {
    const uid = opts?.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    if (!Number.isInteger(uid) || uid < 0) return [];
    const byteOrder = opts?.byteOrder ?? endianness();
    return ownLinuxLoopbackSockets(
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
    if (!Number.isInteger(uid) || uid < 0) return [];
    return ownDarwinLoopbackSockets(
      normalized,
      remotePort,
      boundPort,
      uid,
      opts?.darwinSocketProbe,
    );
  }

  return [];
}
