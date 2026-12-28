import { readdirSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { parseIpv6ToBytes } from './loopback-peer.ts';

/**
 * Bun's requests never notice that the other side has vanished without a word, as after a power cut or when a router
 * forgot the connection. The system can ask the other side now and then, and ends the connection when nothing answers.
 */

/** After so much silence it asks for the first time. How often, and when it gives up, is up to the system. */
const ASK_AFTER_SECONDS = 60;

/** SOL_SOCKET, SO_KEEPALIVE, SO_RCVBUF, the option of TCP that holds the time, and SO_NWRITE, which only macOS has. */
const OPTIONS = process.platform === 'darwin'
  ? { socket: 0xffff, keepAlive: 0x0008, arrived: 0x1002, idle: 0x10, unsent: 0x1024 }
  : { socket: 1, keepAlive: 9, arrived: 8, idle: 4, unsent: undefined };
/** What Linux asks with `ioctl` instead. */
const SIOCOUTQ = 0x5411;
const IPPROTO_TCP = 6;
const AF_INET = 2;
const AF_INET6 = process.platform === 'darwin' ? 30 : 10;

/** Under these names the C library of the system is looked for. */
export const LIBRARIES = process.platform === 'darwin'
  ? ['/usr/lib/libSystem.B.dylib']
  : ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1'];

/**
 * What the system tells about a connection, in numbers of eight bytes: on Linux how many bytes the other side has, on macOS
 * how many went out, and how many of them a second time.
 */
const SAID_OF_CONNECTION = process.platform === 'darwin' ? 0x106 : 11;
const takenBytes = (said: BigUint64Array): bigint => (process.platform === 'darwin' ? said[8]! - said[9]! : said[15]!);

type AskForAddress = (fd: number, address: Uint8Array, length: Uint32Array) => number;

interface SocketCalls {
  readonly getpeername: AskForAddress;
  readonly getsockname: AskForAddress;
  readonly setsockopt: (fd: number, level: number, option: number, value: Int32Array, length: number) => number;
  readonly getsockopt: (fd: number, level: number, option: number, value: Int32Array, length: Uint32Array) => number;
  readonly ioctl: (fd: number, request: number, value: Int32Array) => number;
}

let calls: SocketCalls | null | undefined;

function socketCalls(): SocketCalls | null {
  if (calls !== undefined) return calls;
  calls = null;
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, {
        getpeername: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        getsockname: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        setsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
        ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      });
      calls = {
        getpeername: (fd, address, length) => symbols.getpeername(fd, address, length),
        getsockname: (fd, address, length) => symbols.getsockname(fd, address, length),
        setsockopt: (fd, level, option, value, length) => symbols.setsockopt(fd, level, option, value, length),
        getsockopt: (fd, level, option, value, length) => symbols.getsockopt(fd, level, option, value, length),
        ioctl: (fd, request, value) => symbols.ioctl(fd, request, value),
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

const peerOf = (fd: number, { getpeername }: SocketCalls): Peer | undefined => endOf(fd, getpeername);

function endOf(fd: number, ask: AskForAddress): Peer | undefined {
  const raw = new Uint8Array(128);
  if (ask(fd, raw, new Uint32Array([raw.length])) !== 0) return undefined;
  const family = process.platform === 'darwin' ? raw[1] : raw[0]! | (raw[1]! << 8);
  const port = (raw[2]! << 8) | raw[3]!;
  if (family === AF_INET) return { address: String([...MAPPED, ...raw.subarray(4, 8)]), port };
  return family === AF_INET6 ? { address: String([...raw.subarray(8, 24)]), port } : undefined;
}

function setNumber({ setsockopt }: SocketCalls, fd: number, level: number, option: number, value: number): void {
  setsockopt(fd, level, option, new Int32Array([value]), 4);
}

function asPeer(address: string, port: number): Peer {
  return { address: String([...(parseIpv6ToBytes(address.includes(':') ? address : `::ffff:${address}`) ?? [])]), port };
}

function openFiles(): number[] {
  try {
    return readdirSync(process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd').map(Number);
  } catch {
    // This program may open no further file, not even this list.
    return [];
  }
}

/**
 * Finds the connection of this program to a client, and tells from then on how much the system still has to send on it.
 * Undefined when it is gone, or when this system doesn't say.
 */
export function unsentTo(address: string, port: number): () => number | undefined {
  const native = socketCalls();
  if (!native || (process.platform !== 'linux' && process.platform !== 'darwin')) return () => undefined;
  const wanted = asPeer(address, port);
  // The number of a closed connection is given to the next one.
  const isIt = (fd: number): boolean => {
    const peer = peerOf(fd, native);
    return peer?.port === wanted.port && peer.address === wanted.address;
  };
  const fd = openFiles().find(isIt);
  return () => {
    if (fd === undefined || !isIt(fd)) return undefined;
    const bytes = new Int32Array(1);
    const said = OPTIONS.unsent === undefined
      ? native.ioctl(fd, SIOCOUTQ, bytes)
      : native.getsockopt(fd, OPTIONS.socket, OPTIONS.unsent, bytes, new Uint32Array([4]));
    return said === 0 ? bytes[0] : undefined;
  };
}

/**
 * What the system keeps at most for a connection until this program takes it. Bun takes 512 KB at a time, and a pause holds
 * only once it got less than that. Until then Bun does nothing else either. From a program on the same computer that can
 * take forever.
 */
const ARRIVED_BYTES = 256 * 1024;

/** The connections of this program to `address` and `port` can be paused from now on, also when the other side is on this computer. */
export function makePausable(address: string, port: number): void {
  const native = socketCalls();
  if (!native) return;
  const wanted = asPeer(address, port);
  for (const fd of openFiles()) {
    const peer = peerOf(fd, native);
    if (peer?.port === wanted.port && peer.address === wanted.address) setNumber(native, fd, OPTIONS.socket, OPTIONS.arrived, ARRIVED_BYTES);
  }
}

/**
 * From now on the system checks the open connections of this program to `address` and `port`, or to the port of a proxy.
 * False when there is none yet.
 */
export function checkConnectionsTo(address: string, port: number, proxyPort?: number): boolean {
  const native = socketCalls();
  if (!native) return true;
  const { address: wanted } = asPeer(address, port);
  let isFound = false;
  for (const fd of openFiles()) {
    const peer = peerOf(fd, native);
    if (!peer || !((peer.port === port && peer.address === wanted) || peer.port === proxyPort)) continue;
    setNumber(native, fd, OPTIONS.socket, OPTIONS.keepAlive, 1);
    setNumber(native, fd, IPPROTO_TCP, OPTIONS.idle, ASK_AFTER_SECONDS);
    isFound = true;
  }
  return isFound;
}

/**
 * Tells at each call whether the other side has got more since the call before, on the connections of this program that are
 * open to `address` and `port`, or to the port of a proxy, at the first call. Bun doesn't say how far a request has come.
 */
export function takingAt(address: string, port: number, proxyPort?: number): () => boolean {
  const { address: wanted } = asPeer(address, port);
  /** The bytes that arrived, by the connection's port on this side. The number of a closed file is given to the next one. */
  let before: ReadonlyMap<number, bigint> | undefined;
  return () => {
    const native = socketCalls();
    if (!native) return false;
    const now = new Map<number, bigint>();
    for (const fd of openFiles()) {
      const peer = peerOf(fd, native);
      if (!peer || !((peer.port === port && peer.address === wanted) || peer.port === proxyPort)) continue;
      const own = endOf(fd, native.getsockname)?.port;
      const said = new Int32Array(64);
      if (own === undefined || (before && !before.has(own))) continue;
      if (native.getsockopt(fd, IPPROTO_TCP, SAID_OF_CONNECTION, said, new Uint32Array([said.byteLength])) === 0) {
        now.set(own, takenBytes(new BigUint64Array(said.buffer)));
      }
    }
    const hasMore = [...now].some(([own, bytes]) => bytes > (before?.get(own) ?? 0n));
    if (now.size > 0) before = now;
    return hasMore;
  };
}
