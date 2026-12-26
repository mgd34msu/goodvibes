import { readdirSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { parseIpv6ToBytes } from './loopback-peer.ts';

/**
 * Bun's requests never notice that the other side has vanished without a word, as after a power cut or when a router
 * forgot the connection. The system can ask the other side now and then, and ends the connection when nothing answers.
 */

/** After so much silence it asks for the first time. How often, and when it gives up, is up to the system. */
const ASK_AFTER_SECONDS = 60;

/** SOL_SOCKET, SO_KEEPALIVE, and the option of TCP that holds the time. */
const OPTIONS = process.platform === 'darwin'
  ? { socket: 0xffff, keepAlive: 0x0008, idle: 0x10 }
  : { socket: 1, keepAlive: 9, idle: 4 };
const IPPROTO_TCP = 6;
const AF_INET = 2;
const AF_INET6 = process.platform === 'darwin' ? 30 : 10;

/** Under these names the C library of the system is looked for. */
export const LIBRARIES = process.platform === 'darwin'
  ? ['/usr/lib/libSystem.B.dylib']
  : ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1'];

interface SocketCalls {
  readonly getpeername: (fd: number, address: Uint8Array, length: Uint32Array) => number;
  readonly setsockopt: (fd: number, level: number, option: number, value: Int32Array, length: number) => number;
}

let calls: SocketCalls | null | undefined;

function socketCalls(): SocketCalls | null {
  if (calls !== undefined) return calls;
  calls = null;
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, {
        getpeername: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      });
      calls = {
        getpeername: (fd, address, length) => symbols.getpeername(fd, address, length),
        setsockopt: (fd, level, option, value, length) => symbols.setsockopt(fd, level, option, value, length),
      };
      break;
    } catch {
      // Not the library of this system.
    }
  }
  return calls;
}

interface Peer {
  /** An IPv4 address as IPv6 writes it. */
  readonly address: string;
  readonly port: number;
}

const MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

function peerOf(fd: number, { getpeername }: SocketCalls): Peer | undefined {
  const raw = new Uint8Array(128);
  if (getpeername(fd, raw, new Uint32Array([raw.length])) !== 0) return undefined;
  const family = process.platform === 'darwin' ? raw[1] : raw[0]! | (raw[1]! << 8);
  const port = (raw[2]! << 8) | raw[3]!;
  if (family === AF_INET) return { address: String([...MAPPED, ...raw.subarray(4, 8)]), port };
  return family === AF_INET6 ? { address: String([...raw.subarray(8, 24)]), port } : undefined;
}

function setNumber({ setsockopt }: SocketCalls, fd: number, level: number, option: number, value: number): void {
  setsockopt(fd, level, option, new Int32Array([value]), 4);
}

/**
 * From now on the system checks the open connections of this program to `address` and `port`, or to the port of a proxy.
 * False when there is none yet.
 */
export function checkConnectionsTo(address: string, port: number, proxyPort?: number): boolean {
  const native = socketCalls();
  if (!native) return true;
  const wanted = String([...(parseIpv6ToBytes(address.includes(':') ? address : `::ffff:${address}`) ?? [])]);
  let isFound = false;
  for (const name of readdirSync(process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd')) {
    const fd = Number(name);
    const peer = peerOf(fd, native);
    if (!peer || !((peer.port === port && peer.address === wanted) || peer.port === proxyPort)) continue;
    setNumber(native, fd, OPTIONS.socket, OPTIONS.keepAlive, 1);
    setNumber(native, fd, IPPROTO_TCP, OPTIONS.idle, ASK_AFTER_SECONDS);
    isFound = true;
  }
  return isFound;
}
