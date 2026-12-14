import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  buildConciseHarnessAppendPrompt,
  buildOpenCodeAcpHarnessEnv,
  buildOpenCodeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  isRateLimitOrQuotaError,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  type AgentDriver,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import {
  readBoundedJsonStrict,
  readBoundedTextStrict,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type SpawnSandboxPolicy,
} from '@goodvibes/sandbox';

export type OpenCodeFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  /** Optional already-running loopback HTTP server URL (for managed or test servers). */
  readonly baseUrl?: string | undefined;
  readonly password?: string | undefined;
  readonly transport?: 'http' | 'acp' | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly fetchImpl?: OpenCodeFetchLike | undefined;
  readonly acpSpawnImpl?: AcpSpawnFn | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_SSE_RECONNECT_ATTEMPTS = 3;
const MAX_SEEN_PART_TEXT_ENTRIES = 128;
const MAX_HANDLED_PERMISSIONS = 2_048;
const MAX_OPENCODE_OUTPUT_BYTES = 64 * 1024;
const MAX_RESPONSE_JSON_BYTES = 8 * 1024 * 1024;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function encodeSafePathSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid OpenCode ${label}: unsafe path segment`);
  }
  return encodeURIComponent(trimmed);
}

export interface OpenCodeSseStreamState {
  sawExplicitDelta: boolean;
  readonly seenPartText: Map<string, string>;
  readonly seenPartLen?: Map<string, number> | undefined;
}

/**
 * Compute any incremental delta from a cumulative `message.part.updated` text frame
 * while capping stored prefix strings in `seenPartText` at `MAX_OPENCODE_OUTPUT_BYTES`
 * and tracking true lengths in `seenPartLen`.
 */
export function updateOpenCodePartTextState(
  state: OpenCodeSseStreamState,
  seenPartLen: Map<string, number>,
  partId: string,
  nextText: string,
  hasExplicitDelta: boolean,
): string {
  const prevPrefix = state.seenPartText.get(partId) ?? '';
  const prevLen = seenPartLen.get(partId) ?? prevPrefix.length;
  let delta = '';
  if (!hasExplicitDelta && !state.sawExplicitDelta && nextText.startsWith(prevPrefix) && nextText.length > prevLen) {
    delta = nextText.slice(prevLen);
  }
  if (state.seenPartText.size >= MAX_SEEN_PART_TEXT_ENTRIES && !state.seenPartText.has(partId)) {
    const oldest = state.seenPartText.keys().next().value;
    if (oldest !== undefined) {
      state.seenPartText.delete(oldest);
      seenPartLen.delete(oldest);
    }
  }
  state.seenPartText.set(
    partId,
    nextText.length <= MAX_OPENCODE_OUTPUT_BYTES ? nextText : nextText.slice(0, MAX_OPENCODE_OUTPUT_BYTES),
  );
  seenPartLen.set(partId, nextText.length);
  return delta;
}

/** Strictly enforce loopback origin (`http://127.0.0.1` / `http://localhost` / `http://[::1]`) for OpenCode HTTP servers. */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`OpenCode baseUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error(`OpenCode HTTP server must bind to loopback only (refused host "${parsed.hostname}")`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('OpenCode baseUrl must not embed credentials');
  }
  return parsed.toString().replace(/\/$/, '');
}

/** Allocate a free ephemeral TCP port on `127.0.0.1` via `net.createServer().listen(0, '127.0.0.1')`. */
export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err) => rejectPort(err));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rejectPort(new Error('Failed to allocate ephemeral loopback port'));
        return;
      }
      const port = addr.port;
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

/**
 * OpenCode CLI driver supporting loopback HTTP + SSE (`opencode serve`) with:
 * - OS sandbox containment via `@goodvibes/sandbox`'s `spawnContainedProcess`
 * - Ephemeral loopback port allocation (`net.createServer().listen(0, '127.0.0.1')`)
 * - Strict loopback origin assertion, `redirect: 'error'`, >=16-char CSPRNG Basic auth, `x-opencode-directory`
 * - `GET /global/health` readiness poll with early child-exit detection (`assertChildAlive`)
 * - Bounded JSON reads, SSE oversized-frame recovery + up to 3 reconnects, permission dedup & `'once'|'always'|'reject'`
 * - Live model discovery (`GET /config/providers` / `/provider`) & automatic fallback to `opencode acp`.
 */
/** Encode `x-opencode-directory` safely for Fetch ByteString headers (ASCII stays verbatim; non-ASCII/control bytes percent-encode). */
export function encodeOpenCodeDirectoryHeader(cwd: string): string {
  return /[^\x20-\x7E]/.test(cwd) ? encodeURIComponent(cwd) : cwd;
}

export class OpenCodeAgentDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  } as const;

  constructor(private readonly options: OpenCodeDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'opencode';
    const found = this.options.baseUrl || this.options.acpSpawnImpl ? bin : resolveHarnessBinary(bin);
    const home = homedir();
    const hasLocalAuth = Boolean(
      this.options.baseUrl
      || this.options.acpSpawnImpl
      || (home && (existsSync(join(home, '.local', 'share', 'opencode', 'auth.json')) || existsSync(join(home, '.config', 'opencode')))),
    );
    return {
      id: 'opencode',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasLocalAuth,
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels(): Promise<readonly DriverModelInfo[]> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let baseClean: string;
    let password = this.options.password;
    let ephemeralProc: ContainedProcessHandle | null = null;
    try {
      if (this.options.baseUrl) {
        baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
      } else {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode');
        if (!bin || this.options.acpSpawnImpl) return [];
        try {
          const port = await allocateLoopbackPort();
          baseClean = `http://127.0.0.1:${port}`;
          password = password && password.length >= 16 ? password : randomBytes(24).toString('base64url');
          const env = buildOpenCodeHarnessEnv(process.env, password);
          const binds = resolveHarnessSandboxBinds('opencode', { env });
          ephemeralProc = spawnContainedProcess([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
            cwd: resolveSafeProbeCwd(),
            env,
            sandboxPolicy: this.options.sandboxPolicy ?? 'contain',
            boundary: 'host-allowed',
            isolateNetwork: false,
            extraRoBinds: binds.extraRoBinds,
            extraRwBinds: binds.extraRwBinds,
          });
        } catch {
          return [];
        }
        void drainStream(ephemeralProc.stdout);
        void drainStream(ephemeralProc.stderr);
        let childExited = false;
        void ephemeralProc.exited.then(() => { childExited = true; }).catch(() => { childExited = true; });
        const deadline = Date.now() + 5_000;
        const probeAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
        while (Date.now() < deadline && !childExited) {
          let ready = false;
          try {
            const h = await fetchImpl(`${baseClean}/global/health`, {
              method: 'GET',
              redirect: 'error',
              headers: { authorization: probeAuth, accept: 'application/json' },
              signal: AbortSignal.timeout(500),
            });
            await h.body?.cancel().catch(() => {});
            ready = h.ok;
          } catch {
            ready = false;
          }
          if (ready) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (childExited) return [];
      }
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'GoodVibes/4.0.0',
        'x-goodvibes-client': 'goodvibes',
      };
      if (password) {
        headers['authorization'] = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      }
      for (const endpoint of ['/config/providers', '/provider']) {
        try {
          const res = await fetchImpl(`${baseClean}${endpoint}`, {
            method: 'GET',
            redirect: 'error',
            headers,
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            continue;
          }
          const rawJson = await readBoundedJsonStrict(res, MAX_RESPONSE_JSON_BYTES, 'OpenCode providers');
          const json = asRecord(rawJson);
          if (!json) continue;
          const providersRaw = json['providers'];
          if (!Array.isArray(providersRaw)) continue;
          const models: DriverModelInfo[] = [];
          for (const rawProv of providersRaw) {
            const prov = asRecord(rawProv);
            if (!prov) continue;
            const provId = typeof prov['id'] === 'string' && prov['id'].trim() ? prov['id'].trim() : 'opencode';
            const provModels = prov['models'];
            if (Array.isArray(provModels)) {
              for (const rawModel of provModels) {
                const m = asRecord(rawModel);
                const mId = typeof m?.['id'] === 'string' ? m['id'] : '';
                if (mId) {
                  const displayName = typeof m?.['name'] === 'string' ? m['name'] : mId;
                  models.push({ id: `${provId}/${mId}`, displayName, providerId: provId });
                }
              }
            } else {
              const modelsObj = asRecord(provModels);
              if (modelsObj) {
                for (const [mId, rawMeta] of Object.entries(modelsObj)) {
                  const meta = asRecord(rawMeta);
                  const displayName = typeof meta?.['name'] === 'string' ? meta['name'] : mId;
                  models.push({ id: `${provId}/${mId}`, displayName, providerId: provId });
                }
              }
            }
          }
          if (models.length > 0) return models;
        } catch {
          // Try next endpoint
        }
      }
      return [];
    } finally {
      if (ephemeralProc) {
        await stopChildGracefully(ephemeralProc, { graceMs: 250, forcedExitMs: 2_000 }).catch(() => {});
      }
    }
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    if (this.options.transport === 'acp' || (this.options.transport !== 'http' && !this.options.baseUrl && this.options.acpSpawnImpl)) {
      const acp = new AcpAgentDriver({
        id: 'opencode',
        displayName: this.displayName,
        command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
        buildEnv: (hostEnv, partyEnv) => buildOpenCodeAcpHarnessEnv(hostEnv, partyEnv),
        spawnImpl: this.options.acpSpawnImpl,
        sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy,
      });
      return acp.startSession(sessionOpts);
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const password = this.options.password ?? randomBytes(24).toString('base64url');
    if (password.length < 16) {
      throw new Error('OpenCode server password must be at least 16 characters');
    }
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    let proc: ContainedProcessHandle | null = null;
    let childExitedCode: number | null = null;
    const stderrRing = createStderrRingBuffer();
    let baseUrl = this.options.baseUrl ? assertLoopbackBaseUrl(this.options.baseUrl) : undefined;
    let baseClean = '';
    const encodedDirectoryHeader = encodeOpenCodeDirectoryHeader(sessionOpts.cwd);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: authHeader,
      'x-opencode-directory': encodedDirectoryHeader,
      'user-agent': 'GoodVibes/4.0.0',
      'x-goodvibes-client': 'goodvibes',
    };

    const assertChildAlive = (): void => {
      if (proc && childExitedCode !== null) {
        const tail = stderrRing.tail();
        throw new Error(`OpenCode server exited prematurely (code ${childExitedCode})${tail ? `: ${tail}` : ''}`);
      }
    };

    let remoteSessionId: string;
    let encodedRemoteSessionId: string;
    try {
      if (!baseUrl) {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode';
        const port = await allocateLoopbackPort();
        baseUrl = `http://127.0.0.1:${port}`;
        const env = buildOpenCodeHarnessEnv(process.env, password);
        const binds = resolveHarnessSandboxBinds('opencode', { env });
        proc = spawnContainedProcess([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: sessionOpts.cwd,
          env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain',
          boundary: 'host-allowed',
          isolateNetwork: false,
          extraRoBinds: binds.extraRoBinds,
          extraRwBinds: binds.extraRwBinds,
        });
        void proc.exited.then((code) => { childExitedCode = code; }, () => { childExitedCode = -1; });
        void drainStream(proc.stdout);
        void drainStream(proc.stderr, stderrRing);
      }

      baseClean = assertLoopbackBaseUrl(baseUrl);
      // When we spawned `opencode serve`, poll GET /global/health with early child-exit detection before POST /session
      if (proc) {
        let healthy = false;
        let lastHealthErr: unknown;
        for (let i = 0; i < 30; i += 1) {
          assertChildAlive();
          try {
            const hResp = await fetchImpl(`${baseClean}/global/health`, {
              method: 'GET',
              redirect: 'error',
              headers: { authorization: authHeader, 'x-opencode-directory': encodedDirectoryHeader, 'user-agent': 'GoodVibes/4.0.0' },
              signal: AbortSignal.timeout(1_500),
            });
            await hResp.body?.cancel().catch(() => {});
            if (hResp.ok || hResp.status === 404) {
              healthy = true;
              break;
            }
          } catch (err) {
            lastHealthErr = err;
          }
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            (t as unknown as { unref?: () => void }).unref?.();
          });
        }
        assertChildAlive();
        if (!healthy) {
          throw lastHealthErr ?? new Error('OpenCode server failed /global/health readiness check');
        }
      }

      const createResp = await fetchImpl(`${baseClean}/session`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({ title: `GoodVibes ${sessionOpts.sessionId}` }),
      });
      if (!createResp.ok) {
        await createResp.body?.cancel().catch(() => {});
        throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
      }
      const rawCreated = await readBoundedJsonStrict(createResp, MAX_RESPONSE_JSON_BYTES, 'OpenCode session create');
      const createdRec = asRecord(rawCreated);
      if (!createdRec) {
        throw new Error('OpenCode session create returned a non-object JSON response');
      }
      const createdDataRec = asRecord(createdRec['data']);
      const rawCreatedId = createdRec['id'];
      if (rawCreatedId !== undefined && typeof rawCreatedId !== 'string') {
        throw new Error('OpenCode session create returned a non-string session id');
      }
      const rawDataId = createdDataRec?.['id'];
      if (rawDataId !== undefined && typeof rawDataId !== 'string') {
        throw new Error('OpenCode session create returned a non-string session id');
      }
      remoteSessionId = rawCreatedId ?? rawDataId ?? sessionOpts.sessionId;
      encodedRemoteSessionId = encodeSafePathSegment(remoteSessionId, 'sessionId');
    } catch (err) {
      if (proc) {
        await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 3_000 });
        proc = null;
      }
      // Automatic fallback to `opencode acp` when local `opencode serve` fails to boot (unless HTTP transport was explicitly requested)
      if (this.options.transport !== 'http' && !this.options.baseUrl && !this.options.fetchImpl) {
        const acp = new AcpAgentDriver({
          id: 'opencode',
          displayName: this.displayName,
          command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
          buildEnv: (hostEnv, partyEnv) => buildOpenCodeAcpHarnessEnv(hostEnv, partyEnv),
          spawnImpl: this.options.acpSpawnImpl,
          sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy,
        });
        return acp.startSession(sessionOpts);
      }
      throw err;
    }

    let activeModel = sessionOpts.model;
    let completedTurns = 0;
    const handledPermissions = new Set<string>();

    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
      approvalSignal?: AbortSignal,
      streamState?: OpenCodeSseStreamState,
    ): Promise<{ readonly text: string; readonly sawTerminal: boolean; readonly truncated: boolean }> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let droppingOversizedLine = false;
      let full = '';
      let sawTerminal = false;
      let outputTruncated = false;
      const state: OpenCodeSseStreamState = streamState ?? {
        sawExplicitDelta: false,
        seenPartText: new Map<string, string>(),
        seenPartLen: new Map<string, number>(),
      };
      const seenPartLen = state.seenPartLen ?? new Map<string, number>();
      const onAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      const appendFull = (chunkText: string): void => {
        if (full.length + chunkText.length <= MAX_OPENCODE_OUTPUT_BYTES) {
          full += chunkText;
        } else if (!outputTruncated) {
          const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - full.length);
          if (rem > 0) full += chunkText.slice(0, rem);
          outputTruncated = true;
        }
      };

      const asRec = (v: unknown): Record<string, unknown> | null =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      const firstString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string') return v;
        }
        return undefined;
      };
      const firstNonEmptyString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string' && v.length > 0) return v;
        }
        return undefined;
      };
      const stringifySafeText = (v: unknown): string | undefined => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        try {
          return JSON.stringify(v);
        } catch {
          return String(v);
        }
      };

      try {
        while (!signal.aborted) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (signal.aborted) break;
            throw readErr;
          }
          if (signal.aborted || chunk.done) break;
          if (!chunk.value) continue;
          const decoded = decoder.decode(chunk.value, { stream: true });
          if (droppingOversizedLine) {
            const nl = decoded.indexOf('\n');
            if (nl === -1) continue;
            droppingOversizedLine = false;
            buf = decoded.slice(nl + 1);
          } else {
            buf += decoded;
          }
          if (buf.length > MAX_SSE_BUFFER_BYTES && !buf.includes('\n')) {
            // Oversized frame drop recovery: discard until next newline instead of crashing stream
            buf = '';
            droppingOversizedLine = true;
            continue;
          }
          while (!signal.aborted) {
            const idx = buf.indexOf('\n');
            if (idx === -1) break;
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let parsedRaw: unknown;
            try {
              parsedRaw = JSON.parse(payload);
            } catch {
              continue;
            }
            const parsedObj = asRec(parsedRaw);
            if (!parsedObj) continue;
            // Support OpenCode `/global/event` `{ payload: { type, properties } }` wrapper as well as direct `/event` envelopes
            const unwrapped = asRec(parsedObj['payload']) ?? parsedObj;
            const evType = firstString(unwrapped['type']);
            const propsRec = asRec(unwrapped['properties']);
            const partRec = asRec(propsRec?.['part']);
            const infoRec = asRec(propsRec?.['info']);
            const stateRec = asRec(partRec?.['state']);
            const toolRec = asRec(unwrapped['tool']);
            const permRec = asRec(unwrapped['permission']);

            const evSession = firstString(
              unwrapped['sessionId'],
              unwrapped['sessionID'],
              propsRec?.['sessionID'],
              propsRec?.['sessionId'],
              partRec?.['sessionID'],
              infoRec?.['sessionID'],
            );
            // Fail closed on shared /event bus: require exact matching sessionID
            if (filterSessionId && evSession !== filterSessionId) continue;
            if (evType === 'session.idle' || evType === 'message.completed') {
              sawTerminal = true;
              return { text: full, sawTerminal: true, truncated: outputTruncated };
            }
            if (infoRec?.['role'] === 'user' || partRec?.['role'] === 'user') continue;

            const propField = firstString(propsRec?.['field']);
            if (evType === 'message.part.delta' && propField && propField !== 'text') continue;
            const explicitDelta = firstString(unwrapped['delta'], unwrapped['text'], propsRec?.['delta']) ?? '';
            let delta = explicitDelta;
            if (evType === 'message.part.delta' || explicitDelta.length > 0) {
              state.sawExplicitDelta = true;
            }
            if (partRec?.['type'] === 'text' && typeof partRec['text'] === 'string') {
              const partId = firstString(partRec['id']) ?? '__default__';
              const partDelta = updateOpenCodePartTextState(state, seenPartLen, partId, partRec['text'], Boolean(delta));
              if (!delta && partDelta) {
                delta = partDelta;
              }
            }
            if (delta && !suppressDeltas?.()) {
              appendFull(delta);
              callbacks.onDelta(delta);
            }
            if (partRec?.['type'] === 'tool') {
              const callId = firstNonEmptyString(partRec['callID'], partRec['id']);
              const toolName = firstNonEmptyString(partRec['tool']) ?? 'opencode_tool';
              const st = firstNonEmptyString(stateRec?.['status']) ?? 'running';
              if (callId) {
                if (st === 'completed' || st === 'done') {
                  const rawOutput = stringifySafeText(stateRec?.['output']);
                  const detail = rawOutput !== undefined ? redactLocalText(rawOutput).slice(0, 200) : undefined;
                  callbacks.onToolResult(callId, 'done', detail);
                } else if (st === 'error' || st === 'failed') {
                  const rawErr = stringifySafeText(stateRec?.['error']) ?? stringifySafeText(stateRec?.['output']) ?? 'Tool error';
                  const errText = redactLocalText(rawErr).slice(0, 200);
                  callbacks.onToolResult(callId, 'error', errText, errText);
                } else {
                  const rawTitle = firstNonEmptyString(stateRec?.['title']) ?? `OpenCode ${toolName}`;
                  callbacks.onToolCall({
                    callId,
                    toolName,
                    label: redactLocalText(rawTitle),
                    status: 'running',
                    startedAt: Date.now(),
                  });
                }
              }
            }
            if (toolRec) {
              const toolName = firstNonEmptyString(toolRec['name']);
              const callId = firstNonEmptyString(toolRec['id']) ?? (toolName ? `oc_${Date.now()}` : undefined);
              const rawDetail = stringifySafeText(toolRec['detail']);
              const redactedDetail = rawDetail !== undefined ? redactLocalText(rawDetail) : undefined;
              const toolStatus = firstString(toolRec['status']);
              if (callId && (toolStatus === 'done' || toolStatus === 'error')) {
                const errText = toolStatus === 'error'
                  ? redactLocalText(stringifySafeText(toolRec['error']) ?? rawDetail ?? 'Tool error')
                  : undefined;
                callbacks.onToolResult(callId, toolStatus, redactedDetail, errText);
              } else if (callId && toolName) {
                callbacks.onToolCall({
                  callId,
                  toolName,
                  label: `OpenCode ${toolName}`,
                  status: 'running',
                  startedAt: Date.now(),
                });
              }
            }

            // Support real OpenCode `permission.updated` / `permission.asked` events AND legacy `ev.permission` envelopes
            const isPropPerm = evType === 'permission.updated' || evType === 'permission.asked';
            const permId = isPropPerm
              ? firstNonEmptyString(propsRec?.['id'], propsRec?.['permissionID'], propsRec?.['requestID'])
              : firstNonEmptyString(permRec?.['id']);
            if (permId && !handledPermissions.has(permId)) {
              if (handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
                const oldest = handledPermissions.values().next().value;
                if (oldest !== undefined) handledPermissions.delete(oldest);
              }
              handledPermissions.add(permId);
              const permSourceObj = isPropPerm ? (propsRec ?? {}) : (permRec ?? {});
              const permToolName = isPropPerm
                ? (firstNonEmptyString(propsRec?.['toolName'], propsRec?.['tool'], propsRec?.['permission'], propsRec?.['type']) ?? 'opencode_action')
                : (firstNonEmptyString(permRec?.['toolName']) ?? 'opencode_action');
              const lowerTool = permToolName.toLowerCase();
              const typeField = isPropPerm
                ? [propsRec?.['permission'], propsRec?.['type']].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).join(' ')
                : '';
              const combinedTool = `${permToolName} ${typeField}`.toLowerCase();
              const isShellTool =
                combinedTool.includes('bash')
                || combinedTool.includes('exec')
                || combinedTool.includes('shell')
                || combinedTool.includes('command');
              const isPermissionsKind = combinedTool.includes('external_directory') || combinedTool.includes('permission');
              const isReadOnlyTool = /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(lowerTool);
              const isReadOnlyType = !typeField || /^(?:read|read_file|glob|grep|ls|list|list_dir|find)(?:\s+(?:read|read_file|glob|grep|ls|list|list_dir|find))*$/.test(typeField.toLowerCase());
              const isReadOnly = isReadOnlyTool && isReadOnlyType;
              const baseRiskClass: 'exec' | 'write' | 'network' | 'read' =
                isShellTool
                  ? 'exec'
                  : combinedTool.includes('fetch') || combinedTool.includes('web')
                    ? 'network'
                    : isReadOnly
                      ? 'read'
                      : 'write';
              const pluralPatterns = isPropPerm && Array.isArray(propsRec?.['patterns'])
                ? propsRec['patterns'].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
                : [];
              const singularPattern = isPropPerm && typeof propsRec?.['pattern'] === 'string' && propsRec['pattern'].trim()
                ? propsRec['pattern'].trim()
                : undefined;
              const allShellPatterns: string[] = [];
              if (singularPattern) allShellPatterns.push(singularPattern);
              for (const pat of pluralPatterns) {
                if (!allShellPatterns.includes(pat)) allShellPatterns.push(pat);
              }
              const patternCmd = isPropPerm && isShellTool && allShellPatterns.length > 0
                ? allShellPatterns.join(' && ')
                : undefined;
              const shellPatternSet = new Set<string>(allShellPatterns);
              const extracted = extractHarnessApprovalTargets({
                toolName: permToolName,
                riskClass: baseRiskClass,
                command: patternCmd,
                rawInput: permSourceObj,
              });
              const permCommand = extracted.primaryCommand;
              const unverifiableReason = extracted.unverifiableReason;
              const permPaths = extracted.targetPaths.filter((p) => !isShellTool || !shellPatternSet.has(p));
              const permSummary = isPropPerm
                ? (firstNonEmptyString(propsRec?.['title']) ?? (permCommand ? `OpenCode ${permToolName}: ${permCommand}` : `OpenCode ${permToolName}`))
                : (firstNonEmptyString(permRec?.['summary']) ?? 'OpenCode permission request');
              const riskClass: 'exec' | 'write' | 'network' | 'read' =
                extracted.commands.length > 0 ? 'exec' : baseRiskClass;
              const permAbortSignal = approvalSignal ?? signal;
              const approvalKind: 'command' | 'file-change' | 'permissions' | 'tool' =
                riskClass === 'exec'
                  ? 'command'
                  : isPermissionsKind
                    ? 'permissions'
                    : (riskClass === 'write' && permPaths.length > 0)
                      ? 'file-change'
                      : 'tool';
              const approvalReq = {
                callId: permId,
                toolName: permToolName,
                riskClass,
                kind: approvalKind,
                summary: redactLocalText(permSummary),
                ...(permCommand ? { command: permCommand } : {}),
                ...(permPaths.length > 0 ? { targetPaths: permPaths } : {}),
                rawInput: permSourceObj,
                ...(unverifiableReason ? { unverifiableReason } : {}),
                signal: permAbortSignal,
              };
              // Dispatch permission approval & response asynchronously so SSE `readLoop` NEVER stalls!
              void (async () => {
                let decision: 'once' | 'always' | 'reject' = 'reject';
                if (!permAbortSignal.aborted && !closed) {
                  try {
                    if (callbacks.onApprovalDetailed) {
                      const res = await callbacks.onApprovalDetailed(approvalReq, permAbortSignal);
                      decision = !res.approved ? 'reject' : (res.scope && res.scope !== 'once') ? 'always' : 'once';
                    } else {
                      const approved = await callbacks.onApproval(approvalReq, permAbortSignal);
                      decision = approved ? 'once' : 'reject';
                    }
                  } catch {
                    decision = 'reject';
                  }
                }
                // Fence post-await allow against turn completion/abort or session close
                if (permAbortSignal.aborted || closed) {
                  decision = 'reject';
                }
                let encodedPermId: string;
                try {
                  encodedPermId = encodeSafePathSegment(permId, 'permissionId');
                } catch {
                  return;
                }
                await fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/permissions/${encodedPermId}`, {
                  method: 'POST',
                  redirect: 'error',
                  headers,
                  body: JSON.stringify({ response: decision }),
                }).then((r) => r.body?.cancel().catch(() => {})).catch(() => {});
              })();
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return { text: full, sawTerminal, truncated: outputTruncated };
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    let turnInFlight = false;
    let closed = false;
    const sessionAbort = new AbortController();
    let stopPromise: Promise<void> | null = null;

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`OpenCode session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        turnInFlight = true;
        const turnDoneAbort = new AbortController();
        const eventStreamAbort = new AbortController();
        const combinedSignal = AbortSignal.any([signal, sessionAbort.signal]);
        const onOuterAbort = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          void fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/abort`, {
            method: 'POST',
            redirect: 'error',
            headers,
          }).then((r) => r.body?.cancel().catch(() => {})).catch(() => {});
        };
        if (combinedSignal.aborted) {
          onOuterAbort();
        } else {
          combinedSignal.addEventListener('abort', onOuterAbort, { once: true });
        }
        let streamedFromEventBus = '';
        let eventBusOutputTruncated = false;
        let postSseActive = false;
        let eventBusReadySettled = false;
        let resolveEventBusReady!: () => void;
        const eventBusReady = new Promise<void>((r) => {
          resolveEventBusReady = r;
        });
        let eventBusReadyTimer: ReturnType<typeof setTimeout> | null = null;
        const markEventBusReady = (): void => {
          if (eventBusReadySettled) return;
          eventBusReadySettled = true;
          if (eventBusReadyTimer) {
            clearTimeout(eventBusReadyTimer);
            eventBusReadyTimer = null;
          }
          resolveEventBusReady();
        };
        eventBusReadyTimer = setTimeout(markEventBusReady, 2_000);
        (eventBusReadyTimer as unknown as { unref?: () => void }).unref?.();
        if (combinedSignal.aborted) {
          markEventBusReady();
        } else {
          combinedSignal.addEventListener('abort', markEventBusReady, { once: true });
        }
        const eventBusStreamState: {
          sawExplicitDelta: boolean;
          readonly seenPartText: Map<string, string>;
          readonly seenPartLen: Map<string, number>;
        } = {
          sawExplicitDelta: false,
          seenPartText: new Map<string, string>(),
          seenPartLen: new Map<string, number>(),
        };
        const startEventBus = async (): Promise<void> => {
          try {
            for (let attempt = 0; attempt < MAX_SSE_RECONNECT_ATTEMPTS && !eventStreamAbort.signal.aborted; attempt += 1) {
              if (attempt > 0) {
                const delayMs = Math.min(500, 50 * (2 ** (attempt - 1)));
                await new Promise<void>((r) => {
                  const t = setTimeout(r, delayMs);
                  (t as unknown as { unref?: () => void }).unref?.();
                  eventStreamAbort.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
                });
                if (eventStreamAbort.signal.aborted) return;
              }
              try {
                const evResp = await fetchImpl(`${baseClean}/event`, {
                  method: 'GET',
                  redirect: 'error',
                  headers: {
                    authorization: authHeader,
                    accept: 'text/event-stream',
                    'x-opencode-directory': encodedDirectoryHeader,
                    'user-agent': 'GoodVibes/4.0.0',
                    'x-goodvibes-client': 'goodvibes',
                  },
                  signal: eventStreamAbort.signal,
                });
                if (attempt === 0) markEventBusReady();
                if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                  const streamRes = await parseOpenCodeSseStream(
                    evResp.body,
                    callbacks,
                    eventStreamAbort.signal,
                    remoteSessionId,
                    () => postSseActive,
                    turnDoneAbort.signal,
                    eventBusStreamState,
                  );
                  if (streamRes.truncated) eventBusOutputTruncated = true;
                  if (streamRes.text) {
                    if (streamedFromEventBus.length + streamRes.text.length <= MAX_OPENCODE_OUTPUT_BYTES) {
                      streamedFromEventBus += streamRes.text;
                    } else {
                      const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - streamedFromEventBus.length);
                      if (rem > 0) streamedFromEventBus += streamRes.text.slice(0, rem);
                      eventBusOutputTruncated = true;
                    }
                  }
                  if (streamRes.sawTerminal || eventStreamAbort.signal.aborted) {
                    return;
                  }
                  continue;
                }
                await evResp.body?.cancel().catch(() => {});
                return;
              } catch {
                if (attempt === 0) markEventBusReady();
                if (eventStreamAbort.signal.aborted) return;
              }
            }
          } finally {
            markEventBusReady();
          }
        };
        const eventBusPromise = startEventBus();

        try {
          await eventBusReady;
          if (combinedSignal.aborted) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            return { content: streamedFromEventBus, cancelled: true };
          }
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          const appendSystem = buildConciseHarnessAppendPrompt({
            cwd: sessionOpts.cwd,
            ...(sessionOpts.mcpServers && sessionOpts.mcpServers.length > 0
              ? { mcpServerIds: sessionOpts.mcpServers.map((s) => s.id) }
              : {}),
          });
          let resp: Response;
          try {
            resp = await fetchImpl(
              `${baseClean}/session/${encodedRemoteSessionId}/message`,
              {
                method: 'POST',
                redirect: 'error',
                headers,
                signal: combinedSignal,
                body: JSON.stringify({
                  parts: [{ type: 'text', text: effectivePrompt }],
                  system: appendSystem,
                  ...(activeModel ? { model: activeModel } : {}),
                }),
              },
            );
          } catch (err) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            throw err;
          }
          if (!resp.ok) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            const errBody = await readBoundedTextStrict(resp, 8 * 1024, 'OpenCode error').catch(() => '');
            const detail = errBody ? redactLocalText(errBody).slice(0, 300) : '';
            const prefix = resp.status === 429 || isRateLimitOrQuotaError(detail)
              ? 'OpenCode rate/quota limit reached: '
              : '';
            throw new Error(`${prefix}OpenCode message failed: HTTP ${resp.status}${detail ? ` (${detail})` : ''}`);
          }
          const contentType = resp.headers.get('content-type') ?? '';
          if (contentType.includes('text/event-stream') && resp.body) {
            postSseActive = true;
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            let postAccum = '';
            let diverged = false;
            let prefixMatched = false;
            let truncatedPrefixMatched = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                if (!streamedFromEventBus || diverged || prefixMatched) {
                  callbacks.onDelta(chunk);
                  return;
                }
                if (truncatedPrefixMatched) {
                  return;
                }
                postAccum += chunk;
                if (streamedFromEventBus.startsWith(postAccum)) {
                  if (postAccum.length === streamedFromEventBus.length) {
                    if (eventBusOutputTruncated) {
                      truncatedPrefixMatched = true;
                    } else {
                      prefixMatched = true;
                    }
                    postAccum = '';
                  }
                  return;
                }
                if (postAccum.startsWith(streamedFromEventBus)) {
                  if (eventBusOutputTruncated) {
                    truncatedPrefixMatched = true;
                    postAccum = '';
                    return;
                  }
                  const tail = postAccum.slice(streamedFromEventBus.length);
                  prefixMatched = true;
                  postAccum = '';
                  if (tail) callbacks.onDelta(tail);
                  return;
                }
                diverged = true;
                const tail = postAccum;
                postAccum = '';
                if (tail) callbacks.onDelta(tail);
              },
            };
            const postRes = await parseOpenCodeSseStream(resp.body, dedupCallbacks, turnDoneAbort.signal, undefined, undefined, turnDoneAbort.signal);
            const full = postRes.text;
            completedTurns += 1;
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            return { content, cancelled: combinedSignal.aborted };
          }
          let msgRec: Record<string, unknown>;
          try {
            const rawJson = await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode message');
            const parsedRec = asRecord(rawJson);
            if (!parsedRec) {
              throw new Error('OpenCode message returned a non-object JSON response');
            }
            msgRec = parsedRec;
          } catch (err) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            throw err;
          }
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          completedTurns += 1;
          let usage: DriverTurnUsage | undefined;
          const infoRec = asRecord(msgRec['info']);
          const tokensRec = asRecord(infoRec?.['tokens']);
          const cacheRec = asRecord(tokensRec?.['cache']);
          const costNum = typeof infoRec?.['cost'] === 'number' && Number.isFinite(infoRec['cost']) ? infoRec['cost'] : undefined;
          if (tokensRec || costNum !== undefined) {
            usage = {
              inputTokens: typeof tokensRec?.['input'] === 'number' && Number.isFinite(tokensRec['input']) ? tokensRec['input'] : 0,
              outputTokens: typeof tokensRec?.['output'] === 'number' && Number.isFinite(tokensRec['output']) ? tokensRec['output'] : 0,
              ...(typeof cacheRec?.['read'] === 'number' && Number.isFinite(cacheRec['read']) ? { cacheReadTokens: cacheRec['read'] } : {}),
              ...(costNum !== undefined ? { costUsd: costNum } : {}),
            };
            callbacks.onUsage?.(usage);
          }
          const rawParts = Array.isArray(msgRec['parts']) ? msgRec['parts'] : [];
          const partsText = rawParts
            .map((p) => {
              const pr = asRecord(p);
              return pr && pr['type'] === 'text' && typeof pr['text'] === 'string' ? pr['text'] : '';
            })
            .join('');
          const text = (typeof msgRec['text'] === 'string' && msgRec['text'].length > 0)
            ? msgRec['text']
            : partsText;
          if (text) {
            if (!streamedFromEventBus) {
              callbacks.onDelta(text);
            } else if (!eventBusOutputTruncated && text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
              callbacks.onDelta(text.slice(streamedFromEventBus.length));
            }
          }
          return { content: text || streamedFromEventBus, cancelled: combinedSignal.aborted, ...(usage ? { usage } : {}) };
        } finally {
          markEventBusReady();
          combinedSignal.removeEventListener('abort', markEventBusReady);
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          combinedSignal.removeEventListener('abort', onOuterAbort);
          turnInFlight = false;
        }
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        activeModel = model;
      },
      interrupt: async () => {
        await fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/abort`, {
          method: 'POST',
          redirect: 'error',
          headers,
        }).then((r) => r.body?.cancel().catch(() => {})).catch(() => {});
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
          sessionAbort.abort();
          if (proc) {
            const target = proc;
            proc = null;
            await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
          }
        })();
        return stopPromise;
      },
    };
  }
}
