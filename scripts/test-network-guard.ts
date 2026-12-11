// Preloaded by `scripts/test.ts` to block accidental outbound network access during isolated unit tests.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function stripHostPort(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 1 ? trimmed.slice(1, end) : trimmed;
  }
  if (trimmed.indexOf(':') !== trimmed.lastIndexOf(':')) return trimmed;
  return trimmed.split(':')[0] ?? trimmed;
}

function isAllowedHost(rawHost: string | undefined | null): boolean {
  if (!rawHost) return false;
  const host = stripHostPort(rawHost).toLowerCase();
  return ALLOWED_HOSTS.has(host);
}

function isAllowedTestUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'file:') return true;
    return isAllowedHost(parsed.hostname);
  } catch {
    return false;
  }
}

// 1. Guard global fetch
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (!isAllowedTestUrl(url)) {
    throw new Error(`Blocked outbound network fetch in isolated test suite: ${url}`);
  }
  return originalFetch(input, init);
}) as typeof fetch;

// 2. Guard global WebSocket
const OriginalWebSocket = globalThis.WebSocket;
class GuardedWebSocket extends OriginalWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const str = typeof url === 'string' ? url : url.toString();
    if (!isAllowedTestUrl(str)) {
      throw new Error(`Blocked outbound WebSocket in isolated test suite: ${str}`);
    }
    super(url, protocols);
  }
}
globalThis.WebSocket = GuardedWebSocket as typeof WebSocket;

// 3. Guard Bun.connect (TCP/TLS sockets)
const originalBunConnect = Bun.connect;
if (typeof originalBunConnect === 'function') {
  (Bun as unknown as { connect: typeof Bun.connect }).connect = ((opts: Parameters<typeof Bun.connect>[0]) => {
    const host = (opts as { hostname?: string }).hostname;
    if (host && !isAllowedHost(host)) {
      throw new Error(`Blocked outbound Bun.connect in isolated test suite: ${host}`);
    }
    return originalBunConnect(opts);
  }) as typeof Bun.connect;
}

// 4. Recursively collect ALL destination hosts from node:http / node:https / node:net / node:tls args
// (including normalized `[options, cb]` arrays from `net.Socket.prototype.connect` and `options` overrides in `args[1]`)
function collectHosts(arg: unknown, isSecondArg: boolean, out: string[]): void {
  if (Array.isArray(arg)) {
    for (let i = 0; i < arg.length; i += 1) {
      collectHosts(arg[i], i === 1, out);
    }
    return;
  }
  if (typeof arg === 'string') {
    if (arg.includes('://')) {
      try { out.push(new URL(arg).hostname); } catch { /* ignore */ }
    } else if (isSecondArg) {
      out.push(arg);
    }
    return;
  }
  if (arg instanceof URL) {
    out.push(arg.hostname);
    return;
  }
  if (arg && typeof arg === 'object') {
    const rec = arg as { hostname?: unknown; host?: unknown; servername?: unknown; path?: unknown };
    if (typeof rec.path === 'string' && !rec.host && !rec.hostname) return; // Unix domain socket
    if (typeof rec.hostname === 'string' && rec.hostname) out.push(rec.hostname);
    if (typeof rec.host === 'string' && rec.host) out.push(rec.host);
    if (typeof rec.servername === 'string' && rec.servername) out.push(rec.servername);
  }
}

function assertLoopbackSocketArgs(label: string, args: readonly unknown[]): void {
  const hosts: string[] = [];
  for (let i = 0; i < Math.min(2, args.length); i += 1) {
    collectHosts(args[i], i === 1, hosts);
  }
  for (const host of hosts) {
    if (!isAllowedHost(host)) {
      throw new Error(`Blocked outbound ${label} in isolated test suite: ${host}`);
    }
  }
}

// Guard http.ClientRequest / OutgoingMessage prototype methods so even frozen named ESM imports
// (`import { get, request } from 'node:http'` / `'node:https'`) cannot bypass the guard.
function assertClientRequestLoopback(req: unknown): void {
  if (!req || typeof req !== 'object') return;
  const r = req as { host?: unknown; getHeader?: (name: string) => unknown };
  const candidates: string[] = [];
  if (typeof r.host === 'string' && r.host) candidates.push(r.host);
  const hdrHost = r.getHeader?.('host');
  if (typeof hdrHost === 'string' && hdrHost) candidates.push(hdrHost);
  for (const h of candidates) {
    if (!isAllowedHost(h)) {
      throw new Error(`Blocked outbound HTTP client request in isolated test suite: ${h}`);
    }
  }
}

const outProto = Object.getPrototypeOf(http.ClientRequest.prototype) as {
  end: (...args: unknown[]) => unknown;
  write: (...args: unknown[]) => unknown;
  flushHeaders: (...args: unknown[]) => unknown;
};
const origOutEnd = outProto.end;
outProto.end = function (this: unknown, ...args: unknown[]) {
  if (this instanceof http.ClientRequest) assertClientRequestLoopback(this);
  return origOutEnd.apply(this, args);
};
const origOutWrite = outProto.write;
outProto.write = function (this: unknown, ...args: unknown[]) {
  if (this instanceof http.ClientRequest) assertClientRequestLoopback(this);
  return origOutWrite.apply(this, args);
};
const origOutFlush = outProto.flushHeaders;
outProto.flushHeaders = function (this: unknown, ...args: unknown[]) {
  if (this instanceof http.ClientRequest) assertClientRequestLoopback(this);
  return origOutFlush.apply(this, args);
};

// Also guard direct default-import calls up front
const origHttpRequest = http.request;
(http as unknown as { request: typeof http.request }).request = ((...args: Parameters<typeof http.request>) => {
  assertLoopbackSocketArgs('node:http request', args);
  return origHttpRequest(...args);
}) as typeof http.request;

const origHttpGet = http.get;
(http as unknown as { get: typeof http.get }).get = ((...args: Parameters<typeof http.get>) => {
  assertLoopbackSocketArgs('node:http get', args);
  return origHttpGet(...args);
}) as typeof http.get;

const origHttpsRequest = https.request;
(https as unknown as { request: typeof https.request }).request = ((...args: Parameters<typeof https.request>) => {
  assertLoopbackSocketArgs('node:https request', args);
  return origHttpsRequest(...args);
}) as typeof https.request;

const origHttpsGet = https.get;
(https as unknown as { get: typeof https.get }).get = ((...args: Parameters<typeof https.get>) => {
  assertLoopbackSocketArgs('node:https get', args);
  return origHttpsGet(...args);
}) as typeof https.get;

const origSocketConnect = net.Socket.prototype.connect;
(net.Socket.prototype as unknown as { connect: typeof origSocketConnect }).connect = function (
  this: net.Socket,
  ...args: unknown[]
) {
  assertLoopbackSocketArgs('node:net socket connect', args);
  return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof origSocketConnect;

const origNetConnect = net.connect;
(net as unknown as { connect: typeof net.connect }).connect = ((...args: unknown[]) => {
  assertLoopbackSocketArgs('node:net connect', args);
  return (origNetConnect as (...a: unknown[]) => net.Socket)(...args);
}) as typeof net.connect;

const origNetCreateConnection = net.createConnection;
(net as unknown as { createConnection: typeof net.createConnection }).createConnection = ((...args: unknown[]) => {
  assertLoopbackSocketArgs('node:net createConnection', args);
  return (origNetCreateConnection as (...a: unknown[]) => net.Socket)(...args);
}) as typeof net.createConnection;

const origTlsConnect = tls.connect;
(tls as unknown as { connect: typeof tls.connect }).connect = ((...args: unknown[]) => {
  assertLoopbackSocketArgs('node:tls connect', args);
  return (origTlsConnect as (...a: unknown[]) => tls.TLSSocket)(...args);
}) as typeof tls.connect;
