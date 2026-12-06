/**
 * A real daemon for a browser journey: the daemon started from this checkout,
 * in its own scratch home on free loopback ports, serving the web UI build the
 * run made (globalSetup). Nothing reads or writes the login home: HOME, the
 * GoodVibes homes, the XDG folders and TMPDIR all point inside the scratch
 * folder, and the engine's network preload and the port guard (port-guard.ts
 * beside this file) are preloaded into the daemon so it refuses any connection
 * off loopback or to a port that was listening before (the owner's own daemon
 * among them).
 *
 * The only stand-in is the conversation model at the HTTP wire: an
 * OpenAI-compatible endpoint on loopback that asks for one command and then
 * answers in text.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_DIST_DIR } from './build';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const DAEMON_ENTRY = join(REPO, 'products/daemon/src/cli/entrypoint.ts');
const NETWORK_GUARD = join(REPO, 'packages/engine/toolchain/src/test-runner/test-network-preload.ts');
const PORT_GUARD = fileURLToPath(new URL('./port-guard.ts', import.meta.url));
const MODEL_ID = 'e2e-1';

export interface ScriptedCommand {
  /** A word the owner's message carries that makes the model ask for `command`. */
  readonly marker: string;
  readonly command: string;
  /** The text answer after the command ran. */
  readonly answer: string;
}

export interface RealDaemon {
  readonly baseUrl: string;
  /** The web UI at the network address it was started with (`publicHost`): `web.publicBaseUrl`, which the browser maps to this loopback listener. */
  readonly publicUrl: string | undefined;
  /** The operator credential the daemon minted in its own home (what the owner's apps on this machine hold). */
  readonly ownerToken: string;
  invoke(token: string, method: string, body?: Record<string, unknown>): Promise<{ status: number; body: unknown; text: string }>;
  api(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown; text: string }>;
  stop(): Promise<void>;
}

let nextWorkerPortOffset = 0;

function tryBindPort(port: number): Promise<NetServer | null> {
  return new Promise((done) => {
    const server = createNetServer();
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => done(server));
  });
}

/**
 * Allocate `count` distinct loopback ports held simultaneously until all are
 * reserved. Under Playwright, each parallel worker uses a disjoint port slice
 * (falling back to OS ephemeral ports) so 4 workers never collide.
 */
async function allocateDistinctPorts(count: number): Promise<number[]> {
  const workerRaw = process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '';
  const workerIndex = /^\d+$/.test(workerRaw) ? Number(workerRaw) : -1;
  const held: NetServer[] = [];
  try {
    if (workerIndex >= 0) {
      const rangeBase = 20_000 + (workerIndex % 16) * 200;
      for (let tries = 0; held.length < count && tries < 100; tries++) {
        const candidate = rangeBase + ((nextWorkerPortOffset++) % 200);
        const bound = await tryBindPort(candidate);
        if (bound) held.push(bound);
      }
    }
    while (held.length < count) {
      const bound = await tryBindPort(0);
      if (!bound) throw new Error('Could not bind an ephemeral loopback port for the e2e daemon');
      held.push(bound);
    }
    return held.map((server) => {
      const address = server.address();
      return typeof address === 'object' && address ? address.port : 0;
    });
  } finally {
    await Promise.all(held.map((server) => new Promise<void>((done) => server.close(() => done()))));
  }
}

function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid !== undefined) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch { /* fall through to direct kill */ }
  try { child.kill(signal); } catch { /* already gone */ }
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((done) => {
    child.once('exit', () => done());
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    killChild(child, 'SIGTERM');
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        killChild(child, 'SIGKILL');
      }
    }, 3_000);
    killTimer.unref?.();
    await exited;
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer);
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group already gone */ }
    }
  }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections?.();
  });
}

/** Loopback ports listening before this daemon started: the guard refuses them. */
function listeningPorts(): number[] {
  const ports = new Set<number>();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === '0A' && fields[1]) ports.add(parseInt(fields[1].split(':').at(-1) ?? '0', 16));
    }
  }
  return [...ports];
}

function sse(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

type WireMessage = { role: string; content?: unknown };

const HOST_MESSAGE_HEADER = '[Host] Written by GoodVibes for this request only; not from the user.';

function wireMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('');
  }
  return JSON.stringify(content ?? '');
}

/** The model at the HTTP wire: an exec call for a message carrying a marker, then the scripted answer. */
function startModel(commands: readonly ScriptedCommand[]): Promise<{ server: Server; baseURL: string }> {
  let calls = 0;
  const server = createHttpServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    request.on('end', () => {
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_ID, object: 'model', owned_by: 'e2e', context_length: 200000 }] }));
        return;
      }
      const body = JSON.parse(raw || '{}') as { messages?: WireMessage[]; model?: string };
      const messages = body.messages ?? [];
      let lastUser = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]!.role !== 'user') continue;
        if (!wireMessageText(messages[i]!.content).startsWith(HOST_MESSAGE_HEADER)) { lastUser = i; break; }
      }
      const userText = lastUser >= 0 ? wireMessageText(messages[lastUser]!.content) : '';
      const after = lastUser >= 0 ? messages.slice(lastUser + 1) : [];
      const scripted = commands.find((entry) => userText.includes(entry.marker));
      const base = { id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model: body.model ?? MODEL_ID };
      let out = sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      if (scripted && !after.some((message) => message.role === 'tool')) {
        out += sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_e2e_${++calls}`, type: 'function',
          function: { name: 'exec', arguments: JSON.stringify({ commands: [{ cmd: scripted.command }] }) } }] }, finish_reason: null }] });
        out += sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        out += sse({ ...base, choices: [{ index: 0, delta: { content: scripted?.answer ?? 'Noted.' }, finish_reason: null }] });
        out += sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      }
      out += sse({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      out += 'data: [DONE]\n\n';
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.end(out);
    });
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      done({ server, baseURL: `http://127.0.0.1:${port}/v1` });
    });
  });
}

/** Start the daemon from source in a fresh scratch home; resolves once it reports it is ready. */
export async function startRealDaemon(options: {
  commands?: readonly ScriptedCommand[];
  /** A host name the web UI is also served at over plain http (`web.publicBaseUrl`), as a phone on the local network reaches it. */
  publicHost?: string;
} = {}): Promise<RealDaemon> {
  const model = await startModel(options.commands ?? []);
  const modelPort = Number(new URL(model.baseURL).port);
  const root = mkdtempSync(join(tmpdir(), 'gv-webui-e2e-'));
  let activeChild: ChildProcess | undefined;
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const daemonHome = join(home, '.goodvibes', 'daemon');
    const tmp = join(root, 'tmp');
    for (const dir of [home, workspace, daemonHome, tmp, join(home, '.config'), join(home, '.cache'), join(home, '.local/share'), join(home, '.local/state')]) mkdirSync(dir, { recursive: true });
    // The model setting and the provider file, in each surface's settings as the apps on this machine write them.
    for (const surface of ['tui', 'agent', 'daemon-host']) {
      const dir = join(home, '.goodvibes', surface);
      mkdirSync(join(dir, 'providers'), { recursive: true });
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ provider: { model: `e2efake:${MODEL_ID}` } }, null, 2));
      writeFileSync(join(dir, 'providers', 'e2efake.json'), JSON.stringify({
        name: 'e2efake', displayName: 'E2E scripted model', type: 'openai-compat', baseURL: model.baseURL, apiKeyEnv: 'E2E_FAKE_API_KEY',
        models: [{ id: MODEL_ID, displayName: MODEL_ID, description: 'scripted', contextWindow: 200000, capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false } }],
      }, null, 2));
    }

    const MAX_BIND_ATTEMPTS = 4;
    let ports: { controlPlane: number; http: number; web: number } | undefined;
    let publicUrl: string | undefined;
    for (let attempt = 1; attempt <= MAX_BIND_ATTEMPTS; attempt++) {
      const before = listeningPorts();
      const [controlPlane, http, web] = await allocateDistinctPorts(3);
      ports = { controlPlane: controlPlane!, http: http!, web: web! };
      publicUrl = options.publicHost ? `http://${options.publicHost}:${ports.controlPlane}` : undefined;
      writeFileSync(join(daemonHome, 'settings.json'), JSON.stringify({
        controlPlane: { host: '127.0.0.1', port: ports.controlPlane, webui: { serve: true, bundleDir: E2E_DIST_DIR } },
        httpListener: { host: '127.0.0.1', port: ports.http },
        web: { host: '127.0.0.1', port: ports.web, ...(publicUrl ? { publicBaseUrl: publicUrl } : {}) },
      }, null, 2));
      const own = new Set([ports.controlPlane, ports.http, ports.web, modelPort]);
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'dumb', TZ: 'UTC', NO_COLOR: '1',
        HOME: home, USERPROFILE: home, GOODVIBES_HOME: home, GOODVIBES_DAEMON_HOME: daemonHome,
        XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
        XDG_STATE_HOME: join(home, '.local/state'), XDG_RUNTIME_DIR: tmp, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
        E2E_FAKE_API_KEY: 'e2e-local-key',
        BUN_OPTIONS: `--preload ${NETWORK_GUARD} --preload ${PORT_GUARD}`,
        DAEMON_GUARD_DENY_PORTS: before.filter((port) => !own.has(port)).join(','),
      };
      const child: ChildProcess = spawn('bun', ['--no-env-file', DAEMON_ENTRY, 'serve', '--port', String(ports.controlPlane), '--hostname', '127.0.0.1'], {
        cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      });
      activeChild = child;
      let output = '';
      try {
        await new Promise<void>((done, fail) => {
          const detachListeners = () => {
            child.stdout?.off('data', onStdout);
            child.stderr?.off('data', onStderr);
            child.off('error', onError);
            child.off('exit', onExit);
          };
          const onStdout = (chunk: Buffer) => {
            output += chunk.toString('utf8');
            if (/host started \((ready|degraded)\)/.test(output)) {
              detachListeners();
              child.stdout?.resume();
              child.stderr?.resume();
              done();
            }
          };
          const onStderr = (chunk: Buffer) => { output += chunk.toString('utf8'); };
          const onError = (error: Error) => {
            detachListeners();
            fail(error);
          };
          const onExit = (code: number | null) => {
            detachListeners();
            fail(new Error(`the daemon exited ${code} before it was ready: ${output.slice(-1500)}`));
          };
          child.stdout?.on('data', onStdout);
          child.stderr?.on('data', onStderr);
          child.once('error', onError);
          child.once('exit', onExit);
        });
        break;
      } catch (error) {
        await stopChild(child);
        activeChild = undefined;
        const bindConflict = /EADDRINUSE|address already in use|Failed to start server/i.test(output);
        if (bindConflict && attempt < MAX_BIND_ATTEMPTS) continue;
        throw error;
      }
    }

    const child = activeChild!;
    const baseUrl = `http://127.0.0.1:${ports!.controlPlane}`;
    const tokens = JSON.parse(readFileSync(join(daemonHome, 'operator-tokens.json'), 'utf8')) as { token?: string; operator?: { token?: string }; tokens?: { token?: string }[] };
    const ownerToken = [tokens.token, tokens.operator?.token, ...(tokens.tokens ?? []).map((entry) => entry.token)].find((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    if (!ownerToken) throw new Error('the daemon wrote no operator token');
    const api: RealDaemon['api'] = async (token, method, path, body) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, body: parsed, text };
    };
    return {
      baseUrl, publicUrl, ownerToken, api,
      invoke: (token, method, body = {}) => api(token, 'POST', `/api/control-plane/methods/${method}/invoke`, { body }),
      async stop() {
        await stopChild(child);
        await closeHttpServer(model.server);
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await stopChild(activeChild);
    await closeHttpServer(model.server).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Pair the browser as the owner's own device, as the terminal's pairing QR does; returns the link's fragment and token.
 * `forThisMachine: false` asks for the code a phone scans, which the daemon makes only when its web address reaches other devices.
 */
export async function ownerPairingLink(daemon: RealDaemon, options: { forThisMachine?: boolean } = {}): Promise<{ fragment: string; token: string }> {
  const minted = await daemon.invoke(daemon.ownerToken, 'pairing.handoff.create', { name: 'e2e-browser', offers: [], forThisMachine: options.forThisMachine ?? true });
  const body = minted.body as { fragment?: string; token?: { token?: string } };
  if (minted.status !== 200 || !body.fragment || !body.token?.token) throw new Error(`pairing.handoff.create answered ${minted.status}: ${minted.text.slice(0, 300)}`);
  return { fragment: body.fragment, token: body.token.token };
}
