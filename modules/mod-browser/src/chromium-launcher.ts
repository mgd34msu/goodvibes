import { Database, SQLiteError } from 'bun:sqlite';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { connect as netConnect, createServer as createNetServer, isIP, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  assertSafeServiceBaseUrl,
  buildSanitizedEnv,
  ensurePrivateSafeTmpCwd,
  readBoundedJsonStrict,
  removeTreeSync,
  resolveSafePublicDestination,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { browserLaunchCauseBattery, browserProvisionFailureBattery } from './batteries.ts';
import { endBrowser, endLeftBrowser, endLeftBrowsers, starterArgument } from './left-browser.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

export interface ManagedChromiumOptions {
  readonly executablePath?: string | undefined;
  readonly profileName?: string | undefined;
  readonly headless?: boolean | undefined;
  readonly debugPort?: number | undefined;
  readonly profilesRoot?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly disablePinningProxy?: boolean | undefined;
}

export interface ManagedChromiumStatus {
  readonly running: boolean;
  readonly pid?: number | undefined;
  readonly executablePath?: string | undefined;
  readonly profileDir?: string | undefined;
  readonly cdpConnected: boolean;
  readonly browserVersion?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly lastError?: string | undefined;
}

export interface ChromiumDiagnostic {
  readonly cause: string;
  readonly summary: string;
  readonly evaluatedBy: 'deterministic' | 'system-one';
}

const SAFE_PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const CHROMIUM_VERSION_BANNER_RE = /^(?:Google\s+Chrome|Chromium|Ungoogled\s+Chromium|Brave\s+Browser|Microsoft\s+Edge)\b[^\n]*\b\d+\.\d+/i;
const MAX_ACTIVE_PORT_FILE_BYTES = 4_096;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function isExistingRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function assertNotSymlinkIfExists(targetPath: string, label: string): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused managed Chromium launch: ${label} must not be a symlink.`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refused managed Chromium launch: ${label} is not a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function ensureSafeProfileDirectory(profilesRoot: string, profileName: string): string {
  const resolvedRoot = resolve(profilesRoot);
  assertNotSymlinkIfExists(resolvedRoot, 'profilesRoot');
  mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  const rootLstat = lstatSync(resolvedRoot);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('Refused managed Chromium launch: profilesRoot must be a real non-symlink directory.');
  }
  const profileDir = resolve(resolvedRoot, profileName);
  const relProfile = relative(resolvedRoot, profileDir);
  if (
    !relProfile
    || relProfile === '..'
    || relProfile.startsWith(`..${sep}`)
    || relProfile.startsWith('../')
    || relProfile.startsWith('..\\')
    || isAbsolute(relProfile)
  ) {
    throw new Error(`Browser profile path escaped profiles root: "${profileName}"`);
  }
  assertNotSymlinkIfExists(profileDir, `profileDir "${profileName}"`);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const profileLstat = lstatSync(profileDir);
  if (profileLstat.isSymbolicLink() || !profileLstat.isDirectory()) {
    throw new Error(`Refused managed Chromium launch: profileDir "${profileName}" must be a real non-symlink directory.`);
  }
  const realRoot = realpathSync(resolvedRoot);
  const realProfile = realpathSync(profileDir);
  const realRel = relative(realRoot, realProfile);
  if (
    !realRel
    || realRel === '..'
    || realRel.startsWith(`..${sep}`)
    || realRel.startsWith('../')
    || realRel.startsWith('..\\')
    || isAbsolute(realRel)
  ) {
    throw new Error(`Refused managed Chromium launch: profileDir "${profileName}" escaped profilesRoot via symlink.`);
  }
  return realProfile;
}

/**
 * Chromium keeps the open pages in this folder to restore them, with what stands in their forms: a card the agent filled
 * in would lie there in plain text. A file in its place keeps Chromium from writing any of it.
 */
function blockTabRestoreFiles(profileDir: string): void {
  const inner = join(profileDir, 'Default');
  assertNotSymlinkIfExists(inner, 'the profile\'s folder "Default"');
  const sessions = join(inner, 'Sessions');
  if (isExistingRegularFile(sessions)) return;
  removeTreeSync(sessions);
  mkdirSync(inner, { recursive: true, mode: 0o700 });
  writeFileSync(sessions, '');
}

/** Tables of Chromium's "Web Data" that hold what was typed into forms. The others hold sign-ins and search engines. */
const FORM_TABLE = /^(?:autocomplete|autofill|address|local_|contact_info|credit_cards)/;

/** Empties Chromium's memory of forms. False: that can't be done now, for instance because another program has it open. */
function forgetForms(file: string): boolean {
  if (!isExistingRegularFile(file)) return true;
  try {
    const db = new Database(file, { readwrite: true });
    try {
      db.exec('PRAGMA secure_delete = ON');
      for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
        if (FORM_TABLE.test(name)) db.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`);
      }
      db.exec('VACUUM');
    } finally {
      db.close();
    }
  } catch (err) {
    // Chromium can't read a damaged file either and begins a new one.
    if (!(err instanceof SQLiteError) || !/^SQLITE_(?:CORRUPT|NOTADB)/.test(err.code ?? '')) return false;
    rmSync(file, { force: true });
  }
  return true;
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Chromium remembers what was sent in a form to offer it again, and so the name on a card and the month it runs out.
 * Turned off for this profile, and what it kept so far is deleted first: a stop in between does both again next time.
 */
function turnOffFormMemory(profileDir: string): void {
  const inner = join(profileDir, 'Default');
  assertNotSymlinkIfExists(inner, 'the profile\'s folder "Default"');
  const file = join(inner, 'Preferences');
  let preferences: Readonly<Record<string, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (isJsonObject(parsed)) preferences = parsed;
  } catch { /* A new profile, or a file that Chromium can't read either. */ }
  const autofill = isJsonObject(preferences['autofill']) ? preferences['autofill'] : {};
  if (autofill['profile_enabled'] === false && autofill['credit_card_enabled'] === false) return;
  if (!['Web Data', 'Account Web Data'].map((name) => forgetForms(join(inner, name))).every(Boolean)) return;
  mkdirSync(inner, { recursive: true, mode: 0o700 });
  const fresh = join(inner, 'Preferences.goodvibes');
  rmSync(fresh, { force: true });
  writeFileSync(
    fresh,
    JSON.stringify({ ...preferences, autofill: { ...autofill, profile_enabled: false, credit_card_enabled: false } }),
    { mode: 0o600 },
  );
  renameSync(fresh, file);
}

function assertSafeActivePortFilePath(activePortFile: string, profileDir: string): void {
  try {
    const st = lstatSync(activePortFile);
    if (st.isSymbolicLink()) {
      throw new Error('Refused managed Chromium launch: DevToolsActivePort must not be a symlink.');
    }
    if (!st.isFile()) {
      throw new Error('Refused managed Chromium launch: DevToolsActivePort must be a regular file.');
    }
    const realFile = realpathSync(activePortFile);
    const rel = relative(profileDir, realFile);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('Refused managed Chromium launch: DevToolsActivePort escaped profileDir.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function readBoundedActivePortFile(activePortFile: string): string | null {
  let fd: number | undefined;
  try {
    const lst = lstatSync(activePortFile);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_ACTIVE_PORT_FILE_BYTES) {
      return null;
    }
    fd = openSync(activePortFile, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_ACTIVE_PORT_FILE_BYTES) {
      return null;
    }
    const buf = Buffer.allocUnsafe(MAX_ACTIVE_PORT_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > MAX_ACTIVE_PORT_FILE_BYTES) {
      return null;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch { /* ignore */ }
    }
  }
}

const BROWSER_NON_SECRET_ENV_KEYS = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'XAUTHORITY',
  'XDG_SESSION_TYPE',
  'CHROME_DEVEL_SANDBOX',
  'FONTCONFIG_PATH',
  'LANG',
  'LC_ALL',
  'TZ',
] as const;

function buildBrowserChildEnv(sourceEnv: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const preserved: Record<string, string> = {};
  for (const key of BROWSER_NON_SECRET_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) preserved[key] = value;
  }
  return buildSanitizedEnv(sourceEnv, preserved);
}

const CANDIDATE_BINARIES: Readonly<Record<string, readonly string[]>> = {
  linux: [
    'chromium',
    'chromium-browser',
    'google-chrome',
    'google-chrome-stable',
    'brave-browser',
    'microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'chromium',
    'google-chrome',
  ],
};

export function discoverChromiumBinary(overridePath?: string): string | null {
  if (overridePath?.trim()) {
    const p = resolve(overridePath.trim());
    return isExistingRegularFile(p) ? p : null;
  }
  const envBin = process.env['GOODVIBES_CHROMIUM_PATH'];
  if (envBin?.trim() && isExistingRegularFile(envBin.trim())) {
    return envBin.trim();
  }
  const list = CANDIDATE_BINARIES[process.platform] ?? CANDIDATE_BINARIES['linux']!;
  for (const candidate of list) {
    if (candidate.startsWith('/')) {
      if (isExistingRegularFile(candidate)) return candidate;
    } else {
      const found = Bun.which(candidate);
      if (found && isExistingRegularFile(found)) return found;
    }
  }
  return null;
}

export function buildChromiumLaunchArgs(params: {
  readonly profileDir: string;
  readonly debugPort: number;
  readonly headless: boolean;
  readonly proxyServer?: string | undefined;
}): string[] {
  const args = [
    `--user-data-dir=${params.profileDir}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${params.debugPort}`,
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-features=ServiceWorkerBypassFetchHandler,BackgroundFetch',
    '--disable-sync',
    '--metrics-recording-only',
    '--disable-default-apps',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    starterArgument(),
  ];
  if (params.proxyServer) {
    args.push(`--proxy-server=${params.proxyServer}`, '--proxy-bypass-list=<-loopback>');
  }
  if (params.headless) {
    args.push('--headless=new', '--disable-gpu');
  }
  return args;
}

/**
 * Validate a CDP browser WebSocket debugger URL returned by `/json/version` or stderr:
 * must use `ws:`/`wss:`, have no embedded credentials, bind strictly to `127.0.0.1:<expectedPort>`,
 * and target `/devtools/browser/...`.
 */
export function validateManagedCdpWsUrl(rawWsUrl: string, expectedPort: number): string {
  let parsed: URL;
  try {
    parsed = new URL(rawWsUrl.trim());
  } catch {
    throw new Error('Blocked malformed CDP webSocketDebuggerUrl.');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Blocked non-WebSocket CDP debugger URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked CDP debugger URL containing embedded credentials.');
  }
  if (parsed.hostname.toLowerCase() !== '127.0.0.1') {
    throw new Error(`Blocked non-loopback CDP debugger host: ${parsed.hostname}`);
  }
  const actualPort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : (parsed.protocol === 'wss:' ? 443 : 80);
  if (!Number.isInteger(actualPort) || actualPort !== expectedPort) {
    throw new Error(`Blocked mismatched CDP debugger port: expected ${expectedPort}, got ${actualPort}`);
  }
  if (!parsed.pathname.startsWith('/devtools/browser/')) {
    throw new Error(`Blocked unexpected CDP debugger path: ${parsed.pathname}`);
  }
  return parsed.toString();
}

async function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolveFree) => {
    const probe = createNetServer();
    probe.once('error', () => {
      resolveFree(false);
    });
    probe.listen(port, '127.0.0.1', () => {
      probe.close(() => resolveFree(true));
    });
  });
}

function parseBoundPortFromChildArtifacts(
  stderrBuf: string,
  activePortFile: string,
): { readonly port: number; readonly wsHint?: string | undefined } | null {
  const stderrMatch = /DevTools listening on (wss?:\/\/[^\s]+)/i.exec(stderrBuf);
  if (stderrMatch && stderrMatch[1]) {
    try {
      const parsed = new URL(stderrMatch[1]);
      if (
        (parsed.protocol === 'ws:' || parsed.protocol === 'wss:')
        && parsed.hostname.toLowerCase() === '127.0.0.1'
        && parsed.port
      ) {
        const port = Number.parseInt(parsed.port, 10);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          return { port, wsHint: parsed.toString() };
        }
      }
    } catch { /* ignore malformed stderr line */ }
  }
  if (existsSync(activePortFile)) {
    const rawContent = readBoundedActivePortFile(activePortFile);
    if (rawContent) {
      const raw = rawContent.trim();
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const port = lines[0] ? Number.parseInt(lines[0], 10) : Number.NaN;
      const wsPath = lines[1];
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && wsPath && wsPath.startsWith('/devtools/browser/')) {
        return { port, wsHint: `ws://127.0.0.1:${port}${wsPath}` };
      }
    }
  }
  return null;
}

interface PinningBrowserProxyHandle {
  readonly proxyUrl: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const PROXY_CONNECT_TIMEOUT_MS = 10_000;
const PROXY_IDLE_TIMEOUT_MS = 60_000;

async function connectPinnedAnyAddress(
  addresses: readonly string[],
  port: number,
  options: {
    readonly connectTimeoutMs: number;
    readonly idleTimeoutMs: number;
    readonly isAborted: () => boolean;
    readonly openSockets: Set<Socket>;
  },
): Promise<{ readonly socket: Socket; readonly address: string; readonly family: 4 | 6 }> {
  if (addresses.length === 0) {
    throw new Error('No resolved public IP addresses available');
  }
  let lastError: Error | null = null;
  for (const addr of addresses) {
    if (options.isAborted()) {
      throw new Error('Client connection aborted before upstream connect');
    }
    const family: 4 | 6 = isIP(addr) === 6 ? 6 : 4;
    try {
      const sock = await new Promise<Socket>((resolveSock, rejectSock) => {
        let settled = false;
        const candidate = netConnect({ host: addr, port, family });
        options.openSockets.add(candidate);
        const cleanupAttemptListeners = (): void => {
          candidate.off('connect', onConnect);
          candidate.off('error', onError);
          candidate.off('timeout', onTimeout);
          candidate.off('close', onCloseBeforeConnect);
        };
        const failAttempt = (err: Error): void => {
          if (settled) return;
          settled = true;
          cleanupAttemptListeners();
          options.openSockets.delete(candidate);
          if (!candidate.destroyed) {
            try { candidate.destroy(); } catch { /* ignore */ }
          }
          rejectSock(err);
        };
        const onConnect = (): void => {
          if (settled) return;
          if (options.isAborted()) {
            failAttempt(new Error('Client connection aborted during upstream connect'));
            return;
          }
          settled = true;
          cleanupAttemptListeners();
          candidate.setTimeout(options.idleTimeoutMs);
          candidate.once('close', () => {
            options.openSockets.delete(candidate);
          });
          resolveSock(candidate);
        };
        const onError = (err: Error): void => {
          failAttempt(err);
        };
        const onTimeout = (): void => {
          failAttempt(new Error(`Upstream connect timed out after ${options.connectTimeoutMs}ms (${addr}:${port})`));
        };
        const onCloseBeforeConnect = (): void => {
          failAttempt(new Error(`Upstream socket closed before connect (${addr}:${port})`));
        };
        candidate.setTimeout(options.connectTimeoutMs);
        candidate.once('connect', onConnect);
        candidate.once('error', onError);
        candidate.once('timeout', onTimeout);
        candidate.once('close', onCloseBeforeConnect);
      });
      return { socket: sock, address: addr, family };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (options.isAborted()) throw lastError;
    }
  }
  throw lastError ?? new Error('All resolved upstream addresses failed');
}

async function startPinningBrowserProxy(dnsLookupFn?: DnsLookupFn): Promise<PinningBrowserProxyHandle> {
  const openSockets = new Set<Socket>();
  const server: HttpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    let upstreamReq: ReturnType<typeof httpRequest> | null = null;
    let upstreamSock: Socket | null = null;
    let clientClosed = false;
    req.pause();
    const teardownUpstream = (): void => {
      if (upstreamReq && !upstreamReq.destroyed) {
        try { upstreamReq.destroy(); } catch { /* ignore */ }
      }
      if (upstreamSock && !upstreamSock.destroyed) {
        try { upstreamSock.destroy(); } catch { /* ignore */ }
      }
    };
    const onClientAbort = (): void => {
      clientClosed = true;
      teardownUpstream();
    };
    req.on('error', onClientAbort);
    req.once('aborted', onClientAbort);
    res.on('error', onClientAbort);
    res.once('close', () => {
      if (!res.writableEnded) onClientAbort();
    });

    const sendPlainError = (statusCode: number, body: string): void => {
      if (clientClosed || res.destroyed || res.writableEnded) return;
      try {
        if (!res.headersSent) {
          res.writeHead(statusCode, { 'content-type': 'text/plain' });
        }
        res.end(body);
      } catch {
        try { res.destroy(); } catch { /* ignore */ }
      }
    };

    void (async () => {
      try {
        const rawUrl = req.url ?? '';
        let dest: Awaited<ReturnType<typeof resolveSafePublicDestination>>;
        try {
          dest = await resolveSafePublicDestination(rawUrl, dnsLookupFn);
        } catch (err) {
          sendPlainError(403, err instanceof Error ? err.message : 'Blocked by browser IP-pinning proxy');
          return;
        }
        if (clientClosed || res.destroyed || req.destroyed) return;
        // M-2: Refuse plaintext downgrade for absolute-form `https://` requests on the HTTP proxy handler;
        // TLS origins MUST use HTTP CONNECT tunneling so traffic is never sent in cleartext.
        if (dest.url.protocol !== 'http:') {
          sendPlainError(400, 'HTTPS requests must use HTTP CONNECT tunneling');
          return;
        }
        if (dest.addresses.length === 0) {
          sendPlainError(403, 'Blocked: no resolved public IP address');
          return;
        }
        const headers: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
          headers[k] = v;
        }
        headers['host'] = dest.url.host;
        const port = dest.url.port ? Number.parseInt(dest.url.port, 10) : 80;
        let connected: { readonly socket: Socket; readonly address: string; readonly family: 4 | 6 };
        try {
          connected = await connectPinnedAnyAddress(dest.addresses, port, {
            connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
            idleTimeoutMs: PROXY_IDLE_TIMEOUT_MS,
            isAborted: () => clientClosed || res.destroyed || req.destroyed,
            openSockets,
          });
        } catch {
          sendPlainError(502, 'Upstream connection failed');
          return;
        }
        if (clientClosed || res.destroyed || req.destroyed) {
          try { connected.socket.destroy(); } catch { /* ignore */ }
          return;
        }
        upstreamSock = connected.socket;
        connected.socket.on('timeout', () => {
          if (!connected.socket.destroyed) {
            try { connected.socket.destroy(new Error('Upstream socket idle timeout')); } catch { /* ignore */ }
          }
        });
        const upstream = httpRequest(
          {
            host: connected.address,
            port,
            family: connected.family,
            agent: false,
            createConnection: () => connected.socket,
            timeout: PROXY_IDLE_TIMEOUT_MS,
            method: req.method ?? 'GET',
            path: `${dest.url.pathname}${dest.url.search}`,
            headers,
          },
          (upRes) => {
            upRes.on('error', () => {
              if (!res.destroyed) {
                try { res.destroy(); } catch { /* ignore */ }
              }
            });
            if (clientClosed || res.destroyed || res.writableEnded) {
              upRes.destroy();
              return;
            }
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstreamReq = upstream;
        upstream.on('timeout', () => {
          sendPlainError(504, 'Upstream request timed out');
          teardownUpstream();
        });
        upstream.on('error', () => {
          sendPlainError(502, 'Upstream connection failed');
          teardownUpstream();
        });
        req.pipe(upstream);
        req.resume();
      } catch {
        sendPlainError(502, 'Proxy request failed');
        teardownUpstream();
      }
    })();
  });

  // Track ALL accepted TCP connections (including HTTP keep-alive sockets) so proxy.close()
  // never hangs and socket errors on idle/aborted connections cannot crash the daemon.
  server.on('connection', (sock: Socket) => {
    openSockets.add(sock);
    sock.setTimeout(PROXY_IDLE_TIMEOUT_MS);
    sock.on('timeout', () => {
      if (!sock.destroyed) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    });
    sock.once('close', () => openSockets.delete(sock));
    sock.on('error', () => {
      openSockets.delete(sock);
      if (!sock.destroyed) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    });
  });

  server.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    let upstream: Socket | null = null;
    let clientClosed = false;
    let established = false;
    openSockets.add(clientSocket);

    const cleanupTunnel = (): void => {
      clientClosed = true;
      openSockets.delete(clientSocket);
      if (upstream && !upstream.destroyed) {
        try { upstream.destroy(); } catch { /* ignore */ }
      }
    };
    const endClientWithStatus = (statusLine: string): void => {
      if (clientClosed || clientSocket.destroyed) return;
      try {
        clientSocket.end(`${statusLine}\r\n\r\n`);
      } catch {
        try { clientSocket.destroy(); } catch { /* ignore */ }
      }
    };

    // Register error, timeout, & close listeners IMMEDIATELY before any await or socket write so aborted
    // CONNECT sockets during DNS resolution or error replies can never crash the daemon or leak idle tunnels.
    clientSocket.setTimeout(PROXY_IDLE_TIMEOUT_MS);
    clientSocket.on('timeout', () => {
      cleanupTunnel();
      if (!clientSocket.destroyed) {
        try { clientSocket.destroy(); } catch { /* ignore */ }
      }
    });
    clientSocket.on('error', () => {
      cleanupTunnel();
      if (!clientSocket.destroyed) {
        try { clientSocket.destroy(); } catch { /* ignore */ }
      }
    });
    clientSocket.once('close', cleanupTunnel);

    void (async () => {
      try {
        const authority = (req.url ?? '').trim();
        const lastColon = authority.lastIndexOf(':');
        if (lastColon <= 0) {
          endClientWithStatus('HTTP/1.1 400 Bad Request');
          return;
        }
        const rawHost = authority.slice(0, lastColon);
        const portNum = Number.parseInt(authority.slice(lastColon + 1), 10);
        if (!rawHost || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
          endClientWithStatus('HTTP/1.1 400 Bad Request');
          return;
        }
        let dest: Awaited<ReturnType<typeof resolveSafePublicDestination>>;
        try {
          dest = await resolveSafePublicDestination(`https://${rawHost}:${portNum}/`, dnsLookupFn);
        } catch {
          endClientWithStatus('HTTP/1.1 403 Forbidden');
          return;
        }
        if (clientClosed || clientSocket.destroyed) return;
        if (dest.addresses.length === 0) {
          endClientWithStatus('HTTP/1.1 403 Forbidden');
          return;
        }
        let connected: { readonly socket: Socket; readonly address: string; readonly family: 4 | 6 };
        try {
          connected = await connectPinnedAnyAddress(dest.addresses, portNum, {
            connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
            idleTimeoutMs: PROXY_IDLE_TIMEOUT_MS,
            isAborted: () => clientClosed || clientSocket.destroyed,
            openSockets,
          });
        } catch {
          endClientWithStatus('HTTP/1.1 502 Bad Gateway');
          return;
        }
        if (clientClosed || clientSocket.destroyed) {
          try { connected.socket.destroy(); } catch { /* ignore */ }
          return;
        }
        const nextUpstream = connected.socket;
        upstream = nextUpstream;
        nextUpstream.on('timeout', () => {
          openSockets.delete(nextUpstream);
          if (!nextUpstream.destroyed) {
            try { nextUpstream.destroy(); } catch { /* ignore */ }
          }
          if (!clientSocket.destroyed) {
            try { clientSocket.destroy(); } catch { /* ignore */ }
          }
        });
        nextUpstream.once('close', () => {
          openSockets.delete(nextUpstream);
          if (!clientSocket.destroyed) {
            try { clientSocket.destroy(); } catch { /* ignore */ }
          }
        });
        nextUpstream.on('error', () => {
          openSockets.delete(nextUpstream);
          if (!established) {
            endClientWithStatus('HTTP/1.1 502 Bad Gateway');
          }
          if (!clientSocket.destroyed) {
            try { clientSocket.destroy(); } catch { /* ignore */ }
          }
        });
        established = true;
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) nextUpstream.write(head);
          nextUpstream.pipe(clientSocket);
          clientSocket.pipe(nextUpstream);
        } catch {
          try { nextUpstream.destroy(); } catch { /* ignore */ }
          try { clientSocket.destroy(); } catch { /* ignore */ }
        }
      } catch {
        if (!established) {
          endClientWithStatus('HTTP/1.1 502 Bad Gateway');
        }
        cleanupTunnel();
        if (!clientSocket.destroyed) {
          try { clientSocket.destroy(); } catch { /* ignore */ }
        }
      }
    })();
  });

  const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
    const onListenError = (err: Error): void => {
      rejectPort(err);
    };
    server.once('error', onListenError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onListenError);
      server.on('error', () => {
        /* swallow post-listen socket/server errors to prevent daemon crash */
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        rejectPort(new Error('Failed to bind local loopback browser pinning proxy'));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return {
    proxyUrl: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    close: async () => {
      for (const sock of [...openSockets]) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      openSockets.clear();
      const closeAll = (server as HttpServer & { closeAllConnections?: () => void }).closeAllConnections;
      if (typeof closeAll === 'function') {
        try { closeAll.call(server); } catch { /* ignore */ }
      }
      await new Promise<void>((resolveClose) => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    },
  };
}

export async function diagnoseLaunchFailure(
  stderr: string,
  judgmentPort?: JudgmentPort,
): Promise<ChromiumDiagnostic> {
  const lower = stderr.toLowerCase();
  if (/singletonlock|processsingleton|profile.*in use/.test(lower)) {
    return {
      cause: 'profile_locked',
      summary: 'Chromium profile directory is locked by another running browser instance.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/missing x server|\$display|cannot open display|ozone|no usable sandbox|setuid sandbox/.test(lower)) {
    return {
      cause: 'missing_display_or_sandbox',
      summary: 'Chromium could not initialize display or sandbox; try headless mode or verify display permissions.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/cannot open shared object|dyld|libgbm|libnss3|libatk|enoent|exec format/.test(lower)) {
    return {
      cause: 'binary_corrupt_or_missing',
      summary: 'Chromium binary or required shared system libraries are missing.',
      evaluatedBy: 'deterministic',
    };
  }
  if (/eaddrinuse|failed to bind|remote-debugging-port/.test(lower)) {
    return {
      cause: 'port_bind_failed',
      summary: 'Failed to bind loopback DevTools remote debugging port.',
      evaluatedBy: 'deterministic',
    };
  }
  if (judgmentPort) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Launch cause diagnosis timed out', 'TimeoutError')), 15_000);
    unrefTimer(timer);
    try {
      const run = await browserLaunchCauseBattery.run(
        judgmentPort,
        { stderr: firstChars(stderr, 2_000) },
        { site: 'mod-browser.launch-cause', signal: controller.signal },
      );
      if (run.readings.cause.outcome === 'act') {
        return {
          cause: run.readings.cause.choice,
          summary: `Classified launch failure: ${run.readings.cause.choice}`,
          evaluatedBy: 'system-one',
        };
      }
    } catch { /* fall through */ } finally {
      clearTimeout(timer);
    }
  }
  return { cause: 'other', summary: firstChars(stderr.trim(), 240) || 'Unknown Chromium launch failure', evaluatedBy: 'deterministic' };
}

export async function diagnoseProvisionFailure(
  stderr: string,
  judgmentPort?: JudgmentPort,
): Promise<ChromiumDiagnostic> {
  const lower = stderr.toLowerCase();
  if (/shared librar|libnss3|libgbm|libatk|dyld|ld\.so/.test(lower)) {
    return { cause: 'missing_shared_libs', summary: 'Missing shared system libraries required by Chromium.', evaluatedBy: 'deterministic' };
  }
  if (/eacces|eperm|enospc|permission denied|read-only file system/.test(lower)) {
    return { cause: 'disk_or_permissions', summary: 'Insufficient disk space or directory permissions.', evaluatedBy: 'deterministic' };
  }
  if (/enotfound|econnrefused|etimedout|certificate|tls/.test(lower)) {
    return { cause: 'network_blocked', summary: 'Network or TLS error during Chromium provisioning.', evaluatedBy: 'deterministic' };
  }
  if (/exec format|unsupported architecture/.test(lower)) {
    return { cause: 'unsupported_arch', summary: 'Binary architecture does not match this host.', evaluatedBy: 'deterministic' };
  }
  if (judgmentPort) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('Provision failure diagnosis timed out', 'TimeoutError')), 15_000);
    unrefTimer(timer);
    try {
      const run = await browserProvisionFailureBattery.run(
        judgmentPort,
        { stderr: firstChars(stderr, 2_000) },
        { site: 'mod-browser.provision-failure', signal: controller.signal },
      );
      if (run.readings.cause.outcome === 'act') {
        return { cause: run.readings.cause.choice, summary: `Classified provisioning failure: ${run.readings.cause.choice}`, evaluatedBy: 'system-one' };
      }
    } catch { /* fall through */ } finally {
      clearTimeout(timer);
    }
  }
  return { cause: 'other', summary: firstChars(stderr.trim(), 240) || 'Unknown provisioning failure', evaluatedBy: 'deterministic' };
}

/**
 * Manages a local Chromium child process with isolated v4 profiles under `~/.goodvibes/v4/browser/profiles/`.
 * Spawns strictly via `@goodvibes/sandbox`'s `spawnContainedProcess(..., { sandboxPolicy: 'host' })`
 * (stripping dynamic-linker env) and tears down via `stopChildGracefully`.
 */
export class ManagedChromiumManager {
  private child: ContainedProcessHandle | null = null;
  private pinningProxy: PinningBrowserProxyHandle | null = null;
  private launchPromise: Promise<ManagedChromiumStatus> | null = null;
  private launchPromiseGen = 0;
  private launchGen = 0;
  private statusState: ManagedChromiumStatus = { running: false, cdpConnected: false };
  private internalCdpBaseUrl: string | undefined = undefined;
  private internalWsEndpoint: string | undefined = undefined;
  private readonly defaultProfilesRoot: string;
  private readonly defaultExecutablePath?: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly isNeverRun?: ((command: string) => boolean) | undefined;

  constructor(options?: {
    readonly profilesRoot?: string | undefined;
    readonly executablePath?: string | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly isNeverRun?: ((command: string) => boolean) | undefined;
  }) {
    this.defaultProfilesRoot = options?.profilesRoot ?? join(homedir(), '.goodvibes', 'v4', 'browser', 'profiles');
    this.defaultExecutablePath = options?.executablePath;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.isNeverRun = options?.isNeverRun;
  }

  getStatus(): ManagedChromiumStatus {
    return this.statusState;
  }

  /** Ends the browser that a killed GoodVibes left behind. */
  endLeft(): Promise<void> {
    return endLeftBrowsers(this.defaultProfilesRoot);
  }

  /** Internal-only CDP base URL for BrowserController; never exposed over public RPCs. */
  getInternalCdpBaseUrl(): string | undefined {
    return this.statusState.running ? this.internalCdpBaseUrl : undefined;
  }

  /** Internal-only loopback pinning proxy port for BrowserController; never exposed over public RPCs. */
  getInternalPinningProxyPort(): number | undefined {
    return this.statusState.running ? this.pinningProxy?.port : undefined;
  }

  /** Internal-only CDP endpoints for internal callers; never exposed over public RPCs. */
  getInternalEndpoints(): {
    readonly cdpBaseUrl?: string | undefined;
    readonly wsEndpoint?: string | undefined;
    readonly pinningProxyPort?: number | undefined;
  } | null {
    if (!this.statusState.running) return null;
    return {
      ...(this.internalCdpBaseUrl ? { cdpBaseUrl: this.internalCdpBaseUrl } : {}),
      ...(this.internalWsEndpoint ? { wsEndpoint: this.internalWsEndpoint } : {}),
      ...(this.pinningProxy ? { pinningProxyPort: this.pinningProxy.port } : {}),
    };
  }

  async verifyBinary(executablePath: string, cwd = ensurePrivateSafeTmpCwd('goodvibes-browser')): Promise<{ readonly ok: boolean; readonly version?: string; readonly error?: string }> {
    const resolvedBin = resolve(executablePath.trim());
    if (this.isNeverRun?.(resolvedBin) || this.isNeverRun?.(executablePath)) {
      return { ok: false, error: 'Refused Chromium binary blocked by neverRun policy.' };
    }
    if (!isExistingRegularFile(resolvedBin)) {
      return { ok: false, error: `Chromium executable is not a regular file: ${resolvedBin}` };
    }
    mkdirSync(cwd, { recursive: true });
    const res = await runContained([resolvedBin, '--version'], { cwd, timeoutMs: 5_000 });
    if (res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Exit ${res.exitCode}` };
    }
    const versionBanner = res.stdout.trim().slice(0, 160);
    if (!CHROMIUM_VERSION_BANNER_RE.test(versionBanner)) {
      return {
        ok: false,
        error: 'Refused binary: --version output did not match a Chromium/Chrome/Brave/Edge version banner.',
      };
    }
    return { ok: true, version: versionBanner };
  }

  async launch(options?: ManagedChromiumOptions & { readonly judgmentPort?: JudgmentPort | undefined }): Promise<ManagedChromiumStatus> {
    if (this.child && this.statusState.running) {
      return this.statusState;
    }
    if (this.launchPromise && this.launchPromiseGen === this.launchGen) {
      return this.launchPromise;
    }
    const gen = ++this.launchGen;
    const task = this.launchInner(gen, options).finally(() => {
      if (this.launchPromise === task) {
        this.launchPromise = null;
        this.launchPromiseGen = 0;
      }
    });
    this.launchPromise = task;
    this.launchPromiseGen = gen;
    return task;
  }

  private async launchInner(
    gen: number,
    options?: ManagedChromiumOptions & { readonly judgmentPort?: JudgmentPort | undefined },
  ): Promise<ManagedChromiumStatus> {
    if (this.child && this.statusState.running) {
      return this.statusState;
    }

    const bin = discoverChromiumBinary(options?.executablePath ?? this.defaultExecutablePath);
    if (!bin) {
      const err = 'No Chromium/Chrome executable found. Install Chromium or set GOODVIBES_CHROMIUM_PATH.';
      if (gen === this.launchGen) {
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, lastError: err };
      }
      throw new Error(err);
    }
    if (this.isNeverRun?.(bin)) {
      const err = 'Refused managed Chromium launch: executable blocked by neverRun policy.';
      if (gen === this.launchGen) {
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, executablePath: bin, lastError: err };
      }
      throw new Error(err);
    }

    const profileName = (options?.profileName ?? 'default').trim();
    if (!SAFE_PROFILE_NAME.test(profileName) || profileName.includes('..')) {
      throw new Error(`Invalid browser profile name: "${profileName}"`);
    }
    const profilesRoot = resolve(options?.profilesRoot ?? this.defaultProfilesRoot);
    const profileDir = ensureSafeProfileDirectory(profilesRoot, profileName);

    const safeCwd = ensurePrivateSafeTmpCwd('goodvibes-browser');
    const verified = await this.verifyBinary(bin, safeCwd);
    if (gen !== this.launchGen) {
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }
    if (!verified.ok) {
      const diag = await diagnoseProvisionFailure(
        verified.error ?? '',
        options?.judgmentPort,
      );
      if (gen !== this.launchGen) {
        throw new Error('Managed Chromium launch cancelled by shutdown.');
      }
      const err = `Chromium binary verification failed (${diag.cause}): ${diag.summary}`;
      this.internalCdpBaseUrl = undefined;
      this.internalWsEndpoint = undefined;
      this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
      throw new Error(err);
    }

    const requestedPort = options?.debugPort === undefined
      ? 0
      : (options.debugPort === 0 ? 0 : Math.max(1024, Math.min(65535, Math.floor(options.debugPort))));
    const fetchFn = options?.fetchImpl ?? this.fetchImpl;
    await endLeftBrowser(profileDir);
    if (gen !== this.launchGen) {
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }
    const activePortFile = join(profileDir, 'DevToolsActivePort');
    assertSafeActivePortFilePath(activePortFile, profileDir);
    try {
      rmSync(activePortFile, { force: true });
    } catch { /* ignore */ }
    blockTabRestoreFiles(profileDir);
    turnOffFormMemory(profileDir);

    // Never silently attach to a pre-existing process listening on a fixed debugPort!
    if (requestedPort > 0) {
      const portFree = await isLoopbackPortFree(requestedPort);
      if (gen !== this.launchGen) {
        throw new Error('Managed Chromium launch cancelled by shutdown.');
      }
      if (!portFree) {
        const err = `Refused managed Chromium launch: debugPort ${requestedPort} on 127.0.0.1 is already in use by another process.`;
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
        throw new Error(err);
      }
      // Also refuse if a custom/virtual fetchImpl already serves 200 OK on /json/version before child spawn
      let preExistingListening = false;
      try {
        const preProbe = await fetchFn(`http://127.0.0.1:${requestedPort}/json/version`, {
          redirect: 'error',
          signal: AbortSignal.timeout(400),
        });
        preExistingListening = preProbe.ok;
        await preProbe.body?.cancel().catch(() => {});
      } catch {
        preExistingListening = false;
      }
      if (gen !== this.launchGen) {
        throw new Error('Managed Chromium launch cancelled by shutdown.');
      }
      if (preExistingListening) {
        const err = `Refused managed Chromium launch: debugPort ${requestedPort} already has an active CDP listener prior to launch.`;
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
        throw new Error(err);
      }
    }

    if (gen !== this.launchGen) {
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }

    let localProxy: PinningBrowserProxyHandle | null = null;
    if (options?.disablePinningProxy !== true) {
      localProxy = await startPinningBrowserProxy(options?.dnsLookupFn ?? this.dnsLookupFn);
      if (gen !== this.launchGen) {
        await localProxy.close().catch(() => {});
        throw new Error('Managed Chromium launch cancelled by shutdown.');
      }
    }
    this.pinningProxy = localProxy;

    const headless = options?.headless ?? true;
    const args = buildChromiumLaunchArgs({
      profileDir,
      debugPort: requestedPort,
      headless,
      ...(localProxy ? { proxyServer: localProxy.proxyUrl } : {}),
    });

    let child: ContainedProcessHandle;
    try {
      child = spawnContainedProcess([bin, ...args], {
        cwd: safeCwd,
        env: buildBrowserChildEnv(process.env),
        sandboxPolicy: 'host',
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      });
    } catch (err) {
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      throw err;
    }
    if (gen !== this.launchGen) {
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }
    this.child = child;

    let stderrBuf = '';
    if (child.stderr) {
      const reader = child.stderr.getReader();
      const dec = new TextDecoder();
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && stderrBuf.length < 16_384) {
              stderrBuf += dec.decode(value, { stream: true });
            }
          }
        } catch { /* ignore */ }
      })();
    }

    let exitedEarly = false;
    void child.exited.then(() => {
      exitedEarly = true;
      if (this.child === child) {
        this.child = null;
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        if (this.pinningProxy === localProxy) {
          this.pinningProxy = null;
          void localProxy?.close().catch(() => {});
        }
        this.statusState = { ...this.statusState, running: false, cdpConnected: false };
      }
    });

    // Discover bound port (from child stderr/DevToolsActivePort for port 0, or fixed requestedPort)
    // and probe loopback /json/version until CDP responds with a strictly validated loopback wsEndpoint.
    let boundPort: number | undefined = requestedPort > 0 ? requestedPort : undefined;
    let cdpBaseUrl: string | undefined = boundPort
      ? assertSafeServiceBaseUrl(`http://127.0.0.1:${boundPort}`, 'Managed Chromium CDP URL')
      : undefined;
    let wsEndpoint: string | undefined;
    let browserVersion = verified.version;
    let wsValidationError: string | undefined;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !exitedEarly && gen === this.launchGen) {
      if (/eaddrinuse|address already in use|failed to bind/i.test(stderrBuf)) {
        break;
      }
      if (boundPort === undefined) {
        const discovered = parseBoundPortFromChildArtifacts(stderrBuf, activePortFile);
        if (discovered) {
          boundPort = discovered.port;
          cdpBaseUrl = assertSafeServiceBaseUrl(`http://127.0.0.1:${boundPort}`, 'Managed Chromium CDP URL');
        }
      }
      if (boundPort !== undefined && cdpBaseUrl) {
        try {
          const res = await fetchFn(`${cdpBaseUrl}/json/version`, {
            redirect: 'error',
            signal: AbortSignal.timeout(800),
          });
          if (gen !== this.launchGen) {
            await res.body?.cancel().catch(() => {});
            break;
          }
          if (res.ok) {
            const info = (await readBoundedJsonStrict(res, 64 * 1024, 'CDP /json/version')) as {
              webSocketDebuggerUrl?: string;
              Browser?: string;
            };
            if (info.webSocketDebuggerUrl) {
              try {
                wsEndpoint = validateManagedCdpWsUrl(info.webSocketDebuggerUrl, boundPort);
                browserVersion = info.Browser ?? browserVersion;
                break;
              } catch (err) {
                wsValidationError = err instanceof Error ? err.message : 'Invalid CDP webSocketDebuggerUrl';
                break;
              }
            }
          } else {
            await res.body?.cancel().catch(() => {});
          }
        } catch {
          // Not listening yet
        }
      }
      if (gen !== this.launchGen) break;
      await new Promise<void>((r) => {
        const t = setTimeout(r, 100);
        unrefTimer(t);
      });
    }

    if (gen !== this.launchGen) {
      if (this.child === child) {
        this.child = null;
      }
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }

    if (!wsEndpoint || !cdpBaseUrl) {
      if (this.child === child) {
        this.child = null;
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
      }
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      const err = wsValidationError
        ? `Managed Chromium rejected unsafe CDP endpoint: ${wsValidationError}`
        : await (async () => {
            const diag = await diagnoseLaunchFailure(
              stderrBuf,
              options?.judgmentPort,
            );
            return `Managed Chromium failed to expose CDP (${diag.cause}): ${diag.summary}`;
          })();
      if (gen === this.launchGen) {
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
      }
      throw new Error(err);
    }

    if (gen !== this.launchGen) {
      if (this.child === child) {
        this.child = null;
      }
      await stopChildGracefully(child, { graceMs: 500, forcedExitMs: 3_000 });
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      throw new Error('Managed Chromium launch cancelled by shutdown.');
    }

    if (exitedEarly || this.child !== child) {
      if (this.pinningProxy === localProxy) this.pinningProxy = null;
      await localProxy?.close().catch(() => {});
      const err = 'Managed Chromium exited unexpectedly immediately after CDP startup.';
      if (gen === this.launchGen) {
        this.internalCdpBaseUrl = undefined;
        this.internalWsEndpoint = undefined;
        this.statusState = { running: false, cdpConnected: false, executablePath: bin, profileDir, lastError: err };
      }
      throw new Error(err);
    }

    this.internalCdpBaseUrl = cdpBaseUrl;
    this.internalWsEndpoint = wsEndpoint;
    this.statusState = {
      running: true,
      pid: child.pid,
      executablePath: bin,
      profileDir,
      cdpConnected: true,
      ...(browserVersion ? { browserVersion } : {}),
      startedAt: Date.now(),
    };
    return this.statusState;
  }

  async shutdown(): Promise<void> {
    this.launchGen += 1;
    this.launchPromise = null;
    this.launchPromiseGen = 0;
    const c = this.child;
    this.child = null;
    const proxy = this.pinningProxy;
    this.pinningProxy = null;
    const address = this.internalWsEndpoint;
    this.internalCdpBaseUrl = undefined;
    this.internalWsEndpoint = undefined;
    if (c) {
      await endBrowser(c, address, 1_000);
    }
    if (proxy) {
      await proxy.close().catch(() => {});
    }
    this.statusState = { ...this.statusState, running: false, cdpConnected: false };
  }
}
