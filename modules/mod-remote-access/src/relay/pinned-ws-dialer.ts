import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { unrefTimer } from '@goodvibes/contracts';
import { whyNoAnswer } from '@goodvibes/contracts/no-answer';
import { redactLocalText } from '@goodvibes/redaction';
import { isRestrictedHost, resolveSafePublicDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  isLoopbackRelayHost,
  validateRelayUrl,
} from '../relay-protocol.ts';
import type { RelaySocket } from './rate-limiter.ts';

const DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS = 10_000;
const MAX_RELAY_CONNECT_ADDRESSES = 8;
const MAX_EARLY_RELAY_MESSAGES = 256;
const MAX_TLS_WS_UPGRADE_HEADER_BYTES = 16 * 1024;
const MAX_TLS_WS_MESSAGE_BYTES = Math.max(DEFAULT_MAX_RELAY_MESSAGE_BYTES + 65_536, 16 * 1024 * 1024);
const MAX_TLS_WS_FRAGMENTS = 1024;
const DEFAULT_TLS_WS_CLOSE_DESTROY_GRACE_MS = 1_000;
const TLS_WS_RX_SLAB_BYTES = 64 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Why there is no connection to a relay, in a sentence. */
function noConnection(address: string, hostname: string, fault: unknown): Error {
  const code = fault instanceof Error && 'code' in fault ? fault.code : fault;
  if (typeof code === 'string') return new Error(whyNoAnswer(code, { origin: address, hostname, protocol: 'https:' }, false));
  return new Error(`${address} can't be reached${fault instanceof Error && fault.message ? `: ${fault.message}` : '.'}`);
}
const noAnswer = (address: string): Error => new Error(`${address} did not answer.`);
const brokenOff = (address: string, code: number, reason: string): Error =>
  new Error(`${address} broke the connection off at once (${reason || code}).`);
const notARelay = (address: string, said = ''): Error => new Error(`What answers at ${address} is not a relay${said ? ` (${said})` : ''}.`);

/**
 * Validate and normalize a pinned IP address to a bare IPv4 or IPv6 literal (`net.isIP`).
 * Rejects hostnames, malformed brackets, zone IDs, and arbitrary strings so pinned dialing
 * can never trigger an unvalidated OS DNS lookup.
 */
function normalizePinnedIpAddress(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (net.isIP(inner) === 6) return inner;
    throw new Error(`Invalid pinned relay address "${redactLocalText(raw)}": must be a valid IPv4 or IPv6 literal`);
  }
  if (net.isIP(trimmed) !== 0) return trimmed;
  throw new Error(`Invalid pinned relay address "${redactLocalText(raw)}": must be an IPv4 or IPv6 literal`);
}

interface ByteChunkEntry {
  readonly buf: Buffer;
  start: number;
  end: number;
  readonly isSlab: boolean;
}

/**
 * Linear-time (`O(N)`) chunked byte queue with slab coalescing for small incoming TLS segments.
 * Eliminates both quadratic `Buffer.concat` copy stalls on trickled large frames and small-chunk
 * Buffer object amplification.
 */
export class ChunkedByteBuffer {
  private readonly entries: ByteChunkEntry[] = [];
  private headIdx = 0;
  private totalBytes = 0;

  get byteLength(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    this.totalBytes += len;
    if (len >= TLS_WS_RX_SLAB_BYTES) {
      this.entries.push({ buf: Buffer.from(chunk), start: 0, end: len, isSlab: false });
      return;
    }
    const last = this.entries.length > this.headIdx ? this.entries[this.entries.length - 1] : undefined;
    if (last && last.isSlab && last.buf.byteLength - last.end >= len) {
      chunk.copy(last.buf, last.end);
      last.end += len;
      return;
    }
    const slab = Buffer.allocUnsafe(TLS_WS_RX_SLAB_BYTES);
    chunk.copy(slab, 0);
    this.entries.push({ buf: slab, start: 0, end: len, isSlab: true });
  }

  peekByte(index: number): number {
    let remaining = index;
    for (let i = this.headIdx; i < this.entries.length; i += 1) {
      const e = this.entries[i]!;
      const avail = e.end - e.start;
      if (remaining < avail) {
        return e.buf[e.start + remaining]!;
      }
      remaining -= avail;
    }
    throw new RangeError(`ChunkedByteBuffer.peekByte(${index}) out of bounds (${this.totalBytes})`);
  }

  peekUInt16BE(offset: number): number {
    return (this.peekByte(offset) << 8) | this.peekByte(offset + 1);
  }

  peekUInt32BE(offset: number): number {
    return (
      ((this.peekByte(offset) << 24) >>> 0)
      + (this.peekByte(offset + 1) << 16)
      + (this.peekByte(offset + 2) << 8)
      + this.peekByte(offset + 3)
    );
  }

  skip(length: number): void {
    let remaining = length;
    while (remaining > 0 && this.headIdx < this.entries.length) {
      const e = this.entries[this.headIdx]!;
      const avail = e.end - e.start;
      if (remaining < avail) {
        e.start += remaining;
        this.totalBytes -= remaining;
        return;
      }
      remaining -= avail;
      this.totalBytes -= avail;
      this.headIdx += 1;
    }
    this.compactHead();
  }

  consume(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length && this.headIdx < this.entries.length) {
      const e = this.entries[this.headIdx]!;
      const avail = e.end - e.start;
      const toCopy = Math.min(avail, length - written);
      e.buf.copy(out, written, e.start, e.start + toCopy);
      e.start += toCopy;
      written += toCopy;
      this.totalBytes -= toCopy;
      if (e.start >= e.end) {
        this.headIdx += 1;
      }
    }
    this.compactHead();
    return out;
  }

  clear(): void {
    this.entries.length = 0;
    this.headIdx = 0;
    this.totalBytes = 0;
  }

  private compactHead(): void {
    if (this.headIdx > 0 && (this.headIdx >= 64 || this.headIdx * 2 >= this.entries.length)) {
      this.entries.splice(0, this.headIdx);
      this.headIdx = 0;
    }
  }
}

function buildMaskedWsClientFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  const headerLen = len < 126 ? 2 : len <= 0xffff ? 4 : 10;
  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
    out.writeUInt32BE(len >>> 0, 6);
  }
  const mask = randomBytes(4);
  out[headerLen] = mask[0]!;
  out[headerLen + 1] = mask[1]!;
  out[headerLen + 2] = mask[2]!;
  out[headerLen + 3] = mask[3]!;
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i += 1) {
    out[bodyOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

/**
 * Dial a pinned `wss://` WebSocket directly over `node:tls` (`tls.connect`) so Bun emits TLS SNI
 * (`servername`) and strictly enforces RFC 6125 certificate hostname/SAN verification via
 * `tls.checkServerIdentity` against the original URL hostname while connecting TCP exclusively
 * to the pre-validated IP literal (`pinnedAddress`).
 */
function dialSinglePinnedTlsRelayWebSocket(
  parsed: URL,
  pinnedAddress: string,
  safeDisplayUrl: string,
  timeoutMs: number,
  getExtraSecrets?: (() => readonly string[]) | undefined,
  tlsCa?: string | undefined,
  closeDestroyGraceMs?: number | undefined,
): Promise<RelaySocket> {
  let normalizedPinned: string;
  try {
    normalizedPinned = normalizePinnedIpAddress(pinnedAddress);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  const bareOriginalHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const isIpLiteral = net.isIP(bareOriginalHost) !== 0;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  const requestTarget = `${parsed.pathname || '/'}${parsed.search}`;
  if (/[\r\n]/.test(requestTarget) || /[\r\n]/.test(parsed.host)) {
    return Promise.reject(new Error(`Invalid relay WebSocket request target for ${safeDisplayUrl}`));
  }

  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const effectiveCloseGraceMs =
    closeDestroyGraceMs !== undefined && Number.isFinite(closeDestroyGraceMs) && closeDestroyGraceMs >= 0
      ? Math.floor(closeDestroyGraceMs)
      : DEFAULT_TLS_WS_CLOSE_DESTROY_GRACE_MS;

  return new Promise<RelaySocket>((resolve, reject) => {
    let verifiedPeerCert: tls.PeerCertificate | null = null;
    const tlsSocket = tls.connect({
      host: normalizedPinned,
      port,
      ...(isIpLiteral ? {} : { servername: bareOriginalHost }),
      ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
      rejectUnauthorized: true,
      checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => {
        verifiedPeerCert = cert;
        return tls.checkServerIdentity(bareOriginalHost, cert);
      },
    });

    const textHandlers: Array<(s: string) => void> = [];
    const binHandlers: Array<(b: Uint8Array) => void> = [];
    const closeHandlers: Array<(c?: number, r?: string) => void> = [];
    const drainHandlers: Array<() => void> = [];
    const pendingTextMessages: string[] = [];
    const pendingBinMessages: Uint8Array[] = [];
    let closedInfo: { readonly code: number; readonly reason: string } | null = null;
    let closeFrameSent = false;
    let opened = false;
    let settled = false;
    let upgradeDone = false;
    const upgradeChunks: Buffer[] = [];
    let upgradeBytes = 0;
    let upgradeTail: Buffer = Buffer.alloc(0);
    const rxQueue = new ChunkedByteBuffer();
    let fragOpcode: number | null = null;
    const fragChunks: Buffer[] = [];
    let fragBytes = 0;
    let fragCount = 0;
    let closeDestroyTimer: ReturnType<typeof setTimeout> | null = null;

    const clearCloseDestroyTimer = (): void => {
      if (closeDestroyTimer !== null) {
        clearTimeout(closeDestroyTimer);
        closeDestroyTimer = null;
      }
    };

    const endAndScheduleDestroy = (): void => {
      try {
        tlsSocket.end();
      } catch {
        try { tlsSocket.destroy(); } catch { /* ignore */ }
        return;
      }
      if (tlsSocket.destroyed || closeDestroyTimer !== null) return;
      closeDestroyTimer = setTimeout(() => {
        closeDestroyTimer = null;
        if (!tlsSocket.destroyed) {
          tlsSocket.destroy();
        }
      }, effectiveCloseGraceMs);
      unrefTimer(closeDestroyTimer);
    };

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (settled) return;
      settled = true;
      clearCloseDestroyTimer();
      tlsSocket.destroy();
      reject(noAnswer(safeDisplayUrl));
    }, timeoutMs);
    unrefTimer(timer);

    const clearConnectTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const clearRxBuffers = (): void => {
      upgradeChunks.length = 0;
      upgradeBytes = 0;
      upgradeTail = Buffer.alloc(0);
      rxQueue.clear();
      fragOpcode = null;
      fragChunks.length = 0;
      fragBytes = 0;
      fragCount = 0;
      drainHandlers.length = 0;
    };

    const failConnect = (err: unknown): void => {
      clearConnectTimer();
      clearCloseDestroyTimer();
      clearRxBuffers();
      if (!settled) {
        settled = true;
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), getExtraSecrets?.());
        tlsSocket.destroy();
        reject(new Error(msg));
      }
    };

    const emitClose = (code: number, reason: string): void => {
      clearConnectTimer();
      clearRxBuffers();
      const safeReason = reason ? redactLocalText(reason, getExtraSecrets?.()) : '';
      if (!settled) {
        settled = true;
        closedInfo = { code, reason: safeReason };
        reject(brokenOff(safeDisplayUrl, code, safeReason));
        return;
      }
      if (!opened || closedInfo !== null) return;
      closedInfo = { code, reason: safeReason };
      const handlers = closeHandlers.splice(0, closeHandlers.length);
      for (const cb of handlers) {
        try {
          cb(closedInfo.code, closedInfo.reason);
        } catch {
          /* isolate handler errors */
        }
      }
    };

    const sendCloseFrame = (code = 1000, reason = ''): void => {
      if (closeFrameSent || tlsSocket.destroyed || !tlsSocket.writable) return;
      closeFrameSent = true;
      const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
      payload.writeUInt16BE(code >= 1000 && code <= 4999 ? code : 1000, 0);
      reasonBytes.copy(payload, 2);
      try {
        tlsSocket.write(buildMaskedWsClientFrame(0x8, payload));
      } catch {
        /* ignore write failure during close */
      }
    };

    const deliverText = (text: string): void => {
      if (textHandlers.length === 0) {
        if (pendingTextMessages.length < MAX_EARLY_RELAY_MESSAGES) {
          pendingTextMessages.push(text);
        }
        return;
      }
      for (const cb of [...textHandlers]) {
        try {
          cb(text);
        } catch {
          /* isolate handler errors */
        }
      }
    };

    const deliverBinary = (bytes: Uint8Array): void => {
      if (binHandlers.length === 0) {
        if (pendingBinMessages.length < MAX_EARLY_RELAY_MESSAGES) {
          pendingBinMessages.push(bytes);
        }
        return;
      }
      for (const cb of [...binHandlers]) {
        try {
          cb(bytes);
        } catch {
          /* isolate handler errors */
        }
      }
    };

    const failProtocol = (code: number, reason: string): void => {
      clearCloseDestroyTimer();
      sendCloseFrame(code, reason);
      tlsSocket.destroy();
      emitClose(code, reason);
    };

    const drainWsFrames = (): void => {
      while (rxQueue.byteLength >= 2 && closedInfo === null) {
        const b0 = rxQueue.peekByte(0);
        const b1 = rxQueue.peekByte(1);
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        if (rsv !== 0 || masked) {
          failProtocol(1002, 'protocol-error');
          return;
        }
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxQueue.byteLength < 4) return;
          payloadLen = rxQueue.peekUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxQueue.byteLength < 10) return;
          const hi = rxQueue.peekUInt32BE(2);
          const lo = rxQueue.peekUInt32BE(6);
          if ((hi & 0x8000_0000) !== 0) {
            failProtocol(1002, 'invalid-length');
            return;
          }
          payloadLen = hi * 0x1_0000_0000 + lo;
          offset = 10;
        }
        const isControl = (opcode & 0x08) !== 0;
        if (isControl && (!fin || payloadLen > 125)) {
          failProtocol(1002, 'invalid-control-frame');
          return;
        }
        if (payloadLen > MAX_TLS_WS_MESSAGE_BYTES) {
          failProtocol(1009, 'message-too-large');
          return;
        }
        if (opcode === 0x0) {
          if (fragOpcode === null) {
            failProtocol(1002, 'unexpected-continuation');
            return;
          }
          if (fragCount + 1 > MAX_TLS_WS_FRAGMENTS) {
            failProtocol(1009, 'too-many-fragments');
            return;
          }
          if (fragBytes + payloadLen > MAX_TLS_WS_MESSAGE_BYTES) {
            failProtocol(1009, 'message-too-large');
            return;
          }
        } else if ((opcode === 0x1 || opcode === 0x2) && fragOpcode !== null) {
          failProtocol(1002, 'interleaved-data-frame');
          return;
        }
        if (rxQueue.byteLength < offset + payloadLen) return;
        rxQueue.skip(offset);
        const payload = rxQueue.consume(payloadLen);

        if (opcode === 0x9) {
          // Ping -> reply with Pong echoing payload
          if (!tlsSocket.destroyed && tlsSocket.writable) {
            try {
              tlsSocket.write(buildMaskedWsClientFrame(0xa, payload));
            } catch {
              /* ignore */
            }
          }
          continue;
        }
        if (opcode === 0xa) {
          // Pong
          continue;
        }
        if (opcode === 0x8) {
          let code = 1005;
          let reason = '';
          if (payload.byteLength >= 2) {
            code = payload.readUInt16BE(0);
            reason = payload.subarray(2).toString('utf8');
          }
          sendCloseFrame(code === 1005 ? 1000 : code, '');
          endAndScheduleDestroy();
          emitClose(code, reason);
          return;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) {
              deliverText(payload.toString('utf8'));
            } else {
              deliverBinary(new Uint8Array(payload));
            }
          } else {
            fragOpcode = opcode;
            fragChunks.length = 0;
            fragCount = 1;
            fragBytes = payload.byteLength;
            if (payload.byteLength > 0) {
              fragChunks.push(payload);
            }
          }
          continue;
        }
        if (opcode === 0x0) {
          fragCount += 1;
          if (payload.byteLength > 0) {
            fragChunks.push(payload);
            fragBytes += payload.byteLength;
          }
          if (fin) {
            const full = fragChunks.length === 0
              ? Buffer.alloc(0)
              : fragChunks.length === 1
                ? fragChunks[0]!
                : Buffer.concat(fragChunks, fragBytes);
            const completedOpcode = fragOpcode;
            fragOpcode = null;
            fragChunks.length = 0;
            fragBytes = 0;
            fragCount = 0;
            if (completedOpcode === 0x1) {
              deliverText(full.toString('utf8'));
            } else {
              deliverBinary(new Uint8Array(full));
            }
          }
          continue;
        }
        failProtocol(1002, 'unknown-opcode');
        return;
      }
    };

    const adapter: RelaySocket = {
      sendText: (data) => {
        if (closedInfo !== null || !opened || tlsSocket.destroyed || !tlsSocket.writable) {
          throw new Error('Relay WebSocket is not open');
        }
        tlsSocket.write(buildMaskedWsClientFrame(0x1, Buffer.from(data, 'utf8')));
      },
      sendBinary: (data) => {
        if (closedInfo !== null || !opened || tlsSocket.destroyed || !tlsSocket.writable) {
          throw new Error('Relay WebSocket is not open');
        }
        tlsSocket.write(buildMaskedWsClientFrame(0x2, data));
      },
      close: (code, reason) => {
        const closeCode = code ?? 1000;
        const closeReason = reason ?? '';
        sendCloseFrame(closeCode, closeReason);
        endAndScheduleDestroy();
        emitClose(closeCode, closeReason);
      },
      onText: (cb) => {
        textHandlers.push(cb);
        if (pendingTextMessages.length > 0) {
          const queued = pendingTextMessages.splice(0, pendingTextMessages.length);
          for (const msg of queued) {
            try { cb(msg); } catch { /* isolate handler errors */ }
          }
        }
      },
      onBinary: (cb) => {
        binHandlers.push(cb);
        if (pendingBinMessages.length > 0) {
          const queued = pendingBinMessages.splice(0, pendingBinMessages.length);
          for (const msg of queued) {
            try { cb(msg); } catch { /* isolate handler errors */ }
          }
        }
      },
      onClose: (cb) => {
        if (closedInfo !== null) {
          try { cb(closedInfo.code, closedInfo.reason); } catch { /* isolate handler errors */ }
          return;
        }
        closeHandlers.push(cb);
      },
      getBufferedAmount: () => tlsSocket.writableLength,
      onDrain: (cb) => { drainHandlers.push(cb); },
    };

    tlsSocket.on('drain', () => {
      for (const cb of [...drainHandlers]) {
        try { cb(); } catch { /* isolate handler errors */ }
      }
    });

    tlsSocket.on('secureConnect', () => {
      if (settled) {
        tlsSocket.destroy();
        return;
      }
      if (!tlsSocket.authorized) {
        failConnect(noConnection(safeDisplayUrl, bareOriginalHost, tlsSocket.authorizationError));
        return;
      }
      const peerCert = verifiedPeerCert ?? tlsSocket.getPeerCertificate(false);
      const idErr = tls.checkServerIdentity(bareOriginalHost, peerCert);
      if (idErr) {
        failConnect(noConnection(safeDisplayUrl, bareOriginalHost, 'ERR_TLS_CERT_ALTNAME_INVALID'));
        return;
      }
      const upgradeReq =
        `GET ${requestTarget} HTTP/1.1\r\n` +
        `Host: ${parsed.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;
      tlsSocket.write(upgradeReq);
    });

    tlsSocket.on('data', (chunk: Buffer) => {
      if (!upgradeDone) {
        if (chunk.byteLength > 0) {
          // Check for CRLFCRLF boundary across the rolling <=3-byte tail accumulated from ALL
          // prior chunks + the first <=3 bytes of the incoming chunk, handling 3+ chunk splits
          // (e.g. "\r\n", "\r", "\n") in O(N) time without O(N^2) Buffer.concat.
          let foundHeaderEnd = false;
          if (chunk.indexOf('\r\n\r\n') !== -1) {
            foundHeaderEnd = true;
          } else if (upgradeTail.byteLength > 0) {
            const headLen = Math.min(3, chunk.byteLength);
            const bridge = Buffer.concat([
              upgradeTail,
              chunk.subarray(0, headLen),
            ]);
            if (bridge.indexOf('\r\n\r\n') !== -1) {
              foundHeaderEnd = true;
            }
          }
          upgradeChunks.push(Buffer.from(chunk));
          upgradeBytes += chunk.byteLength;
          if (!foundHeaderEnd) {
            if (upgradeBytes > MAX_TLS_WS_UPGRADE_HEADER_BYTES) {
              failConnect(notARelay(safeDisplayUrl));
              return;
            }
            if (chunk.byteLength >= 3) {
              upgradeTail = Buffer.from(chunk.subarray(chunk.byteLength - 3));
            } else {
              const combinedTail = Buffer.concat([upgradeTail, chunk]);
              upgradeTail = combinedTail.byteLength > 3
                ? Buffer.from(combinedTail.subarray(combinedTail.byteLength - 3))
                : combinedTail;
            }
            return;
          }
        } else {
          return;
        }
        const combinedUpgrade = upgradeChunks.length === 1
          ? upgradeChunks[0]!
          : Buffer.concat(upgradeChunks, upgradeBytes);
        upgradeChunks.length = 0;
        upgradeBytes = 0;
        upgradeTail = Buffer.alloc(0);
        const sepIdx = combinedUpgrade.indexOf('\r\n\r\n');
        if (sepIdx === -1 || sepIdx > MAX_TLS_WS_UPGRADE_HEADER_BYTES) {
          failConnect(notARelay(safeDisplayUrl));
          return;
        }
        const headerText = combinedUpgrade.subarray(0, sepIdx).toString('latin1');
        const remainder = combinedUpgrade.subarray(sepIdx + 4);
        const lines = headerText.split('\r\n');
        const statusLine = lines[0] ?? '';
        if (!/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
          failConnect(notARelay(safeDisplayUrl, statusLine.trim()));
          return;
        }
        const headers = new Map<string, string>();
        for (let i = 1; i < lines.length; i += 1) {
          const line = lines[i]!;
          const colon = line.indexOf(':');
          if (colon <= 0) continue;
          const k = line.slice(0, colon).trim().toLowerCase();
          const v = line.slice(colon + 1).trim();
          const prev = headers.get(k);
          headers.set(k, prev ? `${prev}, ${v}` : v);
        }
        const upgradeHdr = headers.get('upgrade')?.toLowerCase() ?? '';
        const connectionHdr = headers.get('connection')?.toLowerCase() ?? '';
        const acceptHdr = headers.get('sec-websocket-accept') ?? '';
        const hasUpgradeToken = connectionHdr.split(',').some((t) => t.trim() === 'upgrade');
        if (upgradeHdr !== 'websocket' || !hasUpgradeToken || acceptHdr !== expectedAccept) {
          failConnect(notARelay(safeDisplayUrl));
          return;
        }
        upgradeDone = true;
        opened = true;
        clearConnectTimer();
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        resolve(adapter);
        if (remainder.byteLength > 0) {
          rxQueue.push(remainder);
          drainWsFrames();
        }
        return;
      }
      if (closedInfo !== null) return;
      rxQueue.push(chunk);
      drainWsFrames();
    });

    tlsSocket.on('error', (err) => {
      clearCloseDestroyTimer();
      if (!settled) {
        failConnect(noConnection(safeDisplayUrl, bareOriginalHost, err));
        return;
      }
      emitClose(1006, err.message);
    });

    tlsSocket.on('close', () => {
      clearCloseDestroyTimer();
      emitClose(1006, '');
    });
  });
}

function dialSinglePinnedRelayWebSocket(
  parsed: URL,
  pinnedAddress: string,
  safeDisplayUrl: string,
  timeoutMs: number,
  getExtraSecrets?: (() => readonly string[]) | undefined,
  tlsCa?: string | undefined,
  closeDestroyGraceMs?: number | undefined,
): Promise<RelaySocket> {
  let normalizedPinned: string;
  try {
    normalizedPinned = normalizePinnedIpAddress(pinnedAddress);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  if (parsed.protocol === 'wss:') {
    return dialSinglePinnedTlsRelayWebSocket(
      parsed,
      normalizedPinned,
      safeDisplayUrl,
      timeoutMs,
      getExtraSecrets,
      tlsCa,
      closeDestroyGraceMs,
    );
  }
  const pinnedUrl = new URL(parsed.toString());
  pinnedUrl.hostname = normalizedPinned.includes(':') ? `[${normalizedPinned}]` : normalizedPinned;
  const wsOpts: Bun.WebSocketOptions = {
    headers: { Host: parsed.host },
  };

  return new Promise<RelaySocket>((resolve, reject) => {
    const ws = Reflect.construct(WebSocket, [pinnedUrl.toString(), wsOpts]) as WebSocket;
    ws.binaryType = 'arraybuffer';
    const textHandlers: Array<(s: string) => void> = [];
    const binHandlers: Array<(b: Uint8Array) => void> = [];
    const closeHandlers: Array<(c?: number, r?: string) => void> = [];
    const pendingTextMessages: string[] = [];
    const pendingBinMessages: Uint8Array[] = [];
    let closedInfo: { readonly code: number; readonly reason: string } | null = null;
    let opened = false;
    let settled = false;

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (settled) return;
      settled = true;
      try { ws.close(1000, 'connect-timeout'); } catch { /* ignore */ }
      reject(noAnswer(safeDisplayUrl));
    }, timeoutMs);
    unrefTimer(timer);

    const clearConnectTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const adapter: RelaySocket = {
      sendText: (data) => {
        if (closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Relay WebSocket is not open');
        }
        ws.send(data);
      },
      sendBinary: (data) => {
        if (closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Relay WebSocket is not open');
        }
        ws.send(data);
      },
      close: (code, reason) => { try { ws.close(code, reason); } catch { /* ignore */ } },
      onText: (cb) => {
        textHandlers.push(cb);
        if (pendingTextMessages.length > 0) {
          const queued = pendingTextMessages.splice(0, pendingTextMessages.length);
          for (const msg of queued) {
            try {
              cb(msg);
            } catch {
              /* isolate handler errors */
            }
          }
        }
      },
      onBinary: (cb) => {
        binHandlers.push(cb);
        if (pendingBinMessages.length > 0) {
          const queued = pendingBinMessages.splice(0, pendingBinMessages.length);
          for (const msg of queued) {
            try {
              cb(msg);
            } catch {
              /* isolate handler errors */
            }
          }
        }
      },
      onClose: (cb) => {
        if (closedInfo !== null) {
          try {
            cb(closedInfo.code, closedInfo.reason);
          } catch {
            /* isolate handler errors */
          }
          return;
        }
        closeHandlers.push(cb);
      },
      getBufferedAmount: () => ws.bufferedAmount,
    };

    ws.addEventListener('open', () => {
      clearConnectTimer();
      if (settled) {
        try { ws.close(1000, 'connect-timeout'); } catch { /* ignore */ }
        return;
      }
      opened = true;
      settled = true;
      resolve(adapter);
    });
    ws.addEventListener('error', () => {
      clearConnectTimer();
      if (!settled) {
        settled = true;
        reject(noConnection(safeDisplayUrl, parsed.hostname, undefined));
      }
    });
    ws.addEventListener('message', (ev) => {
      if (!opened) return;
      if (typeof ev.data === 'string') {
        if (textHandlers.length === 0) {
          if (pendingTextMessages.length < MAX_EARLY_RELAY_MESSAGES) {
            pendingTextMessages.push(ev.data);
          }
          return;
        }
        for (const cb of [...textHandlers]) {
          try {
            cb(ev.data);
          } catch {
            /* isolate handler errors */
          }
        }
      } else if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
        const bytes = ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).slice();
        if (binHandlers.length === 0) {
          if (pendingBinMessages.length < MAX_EARLY_RELAY_MESSAGES) {
            pendingBinMessages.push(bytes);
          }
          return;
        }
        for (const cb of [...binHandlers]) {
          try {
            cb(bytes);
          } catch {
            /* isolate handler errors */
          }
        }
      }
    });
    ws.addEventListener('close', (ev) => {
      clearConnectTimer();
      const safeReason = ev.reason
        ? redactLocalText(ev.reason, getExtraSecrets?.())
        : '';
      if (!settled) {
        settled = true;
        closedInfo = { code: ev.code, reason: safeReason };
        reject(brokenOff(safeDisplayUrl, ev.code, safeReason));
        return;
      }
      if (!opened || closedInfo !== null) return;
      closedInfo = { code: ev.code, reason: safeReason };
      const handlers = closeHandlers.splice(0, closeHandlers.length);
      for (const cb of handlers) {
        try {
          cb(closedInfo.code, closedInfo.reason);
        } catch {
          /* isolate handler errors */
        }
      }
    });
  });
}

/**
 * Open a real client `WebSocket` pinned directly to pre-validated IP address(es) (eliminating DNS-rebinding
 * TOCTOU) while preserving the original `Host` header, TLS SNI (`serverName`), and certificate verification.
 * Fail-closed SSRF guard: unless `options.allowLoopback === true`, validates `wss://` via `validateRelayUrl`
 * AND resolves DNS through `resolveSafePublicDestination(..., { requireHttps: true })` before dialing.
 */
export async function connectRelayWebSocket(
  wsUrl: string,
  options?: {
    readonly allowLoopback?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly pinnedAddresses?: readonly string[] | undefined;
    readonly connectTimeoutMs?: number | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly tlsCa?: string | undefined;
    readonly closeDestroyGraceMs?: number | undefined;
  },
): Promise<RelaySocket> {
  const parsed = validateRelayUrl(wsUrl, { allowLoopback: options?.allowLoopback });
  const safeDisplayUrl = redactLocalText(`${parsed.origin}${parsed.pathname}`, options?.getExtraSecrets?.());
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses: readonly string[];

  if (options?.allowLoopback && isLoopbackRelayHost(parsed.hostname)) {
    if (net.isIP(bareHost) !== 0) {
      addresses = [bareHost];
    } else {
      const lookupFn = options.dnsLookupFn ?? ((h: string) => dnsLookup(h, { all: true }));
      const records = await lookupFn(bareHost);
      if (records.length === 0) {
        throw new Error(`Blocked relay loopback host "${bareHost}": DNS resolution returned no addresses`);
      }
      const verifiedLoopback: string[] = [];
      for (const rec of records) {
        const normalized = normalizePinnedIpAddress(rec.address);
        if (!isLoopbackRelayHost(normalized)) {
          throw new Error(`Blocked relay loopback host "${bareHost}" resolving to non-loopback IP ${normalized}`);
        }
        verifiedLoopback.push(normalized);
      }
      addresses = verifiedLoopback;
    }
  } else if (options?.pinnedAddresses && options.pinnedAddresses.length > 0) {
    const validatedPinned: string[] = [];
    for (const addr of options.pinnedAddresses) {
      const normalized = normalizePinnedIpAddress(addr);
      if (isRestrictedHost(normalized)) {
        throw new Error(`Blocked pinned relay address "${normalized}": restricted host`);
      }
      validatedPinned.push(normalized);
    }
    addresses = validatedPinned;
  } else {
    const httpsUrl = new URL(parsed.toString());
    httpsUrl.protocol = 'https:';
    const dest = await resolveSafePublicDestination(httpsUrl.toString(), options?.dnsLookupFn, {
      requireHttps: true,
    });
    addresses = dest.addresses.map((addr) => normalizePinnedIpAddress(addr));
  }

  if (addresses.length === 0) {
    throw new Error(`No validated IP addresses available for relay "${safeDisplayUrl}"`);
  }

  const uniqueAddresses: string[] = [];
  for (const addr of addresses) {
    if (!uniqueAddresses.includes(addr)) {
      uniqueAddresses.push(addr);
      if (uniqueAddresses.length >= MAX_RELAY_CONNECT_ADDRESSES) break;
    }
  }

  const totalTimeoutMs = Math.max(1, Math.trunc(options?.connectTimeoutMs ?? DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS));
  const deadline = Date.now() + totalTimeoutMs;
  let lastErr: unknown;
  for (let i = 0; i < uniqueAddresses.length; i += 1) {
    const addr = uniqueAddresses[i]!;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      lastErr = lastErr ?? noAnswer(safeDisplayUrl);
      break;
    }
    const remainingAttempts = uniqueAddresses.length - i;
    const perAttemptMs = remainingAttempts > 1
      ? Math.max(1, Math.floor(remainingMs / remainingAttempts))
      : remainingMs;
    try {
      return await dialSinglePinnedRelayWebSocket(
        parsed,
        addr,
        safeDisplayUrl,
        perAttemptMs,
        options?.getExtraSecrets,
        options?.tlsCa,
        options?.closeDestroyGraceMs,
      );
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : noConnection(safeDisplayUrl, parsed.hostname, undefined);
}
