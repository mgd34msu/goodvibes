import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  buildOpenCodeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  formatHandoffPrefix,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  type AgentDriver,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';
import {
  readBoundedJsonStrict,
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
    if (!this.options.baseUrl) return [];
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': 'GoodVibes/4.0.0',
      'x-goodvibes-client': 'goodvibes',
    };
    if (this.options.password) {
      headers['authorization'] = `Basic ${Buffer.from(`opencode:${this.options.password}`).toString('base64')}`;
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
        const json = (await readBoundedJsonStrict(res, MAX_RESPONSE_JSON_BYTES, 'OpenCode providers')) as {
          providers?: Array<{ id?: string; models?: Record<string, { name?: string }> | Array<{ id?: string; name?: string }> }>;
        };
        const models: DriverModelInfo[] = [];
        for (const prov of json.providers ?? []) {
          const provId = prov.id?.trim() || 'opencode';
          if (Array.isArray(prov.models)) {
            for (const m of prov.models) {
              if (m.id) models.push({ id: `${provId}/${m.id}`, displayName: m.name ?? m.id, providerId: provId });
            }
          } else if (prov.models && typeof prov.models === 'object') {
            for (const [mId, meta] of Object.entries(prov.models)) {
              models.push({ id: `${provId}/${mId}`, displayName: meta?.name ?? mId, providerId: provId });
            }
          }
        }
        if (models.length > 0) return models;
      } catch {
        // Try next endpoint
      }
    }
    return [];
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    if (this.options.transport === 'acp' || (!this.options.baseUrl && this.options.acpSpawnImpl)) {
      const acp = new AcpAgentDriver({
        id: 'opencode',
        displayName: this.displayName,
        command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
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

    if (!baseUrl) {
      const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode';
      const port = await allocateLoopbackPort();
      baseUrl = `http://127.0.0.1:${port}`;
      const env = buildOpenCodeHarnessEnv(process.env, password);
      const binds = resolveHarnessSandboxBinds('opencode');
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

    const baseClean = assertLoopbackBaseUrl(baseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: authHeader,
      'x-opencode-directory': sessionOpts.cwd,
      'user-agent': 'GoodVibes/4.0.0',
      'x-goodvibes-client': 'goodvibes',
    };

    const assertChildAlive = (): void => {
      if (proc && childExitedCode !== null) {
        const tail = stderrRing.tail();
        throw new Error(`OpenCode server exited prematurely (code ${childExitedCode})${tail ? `: ${tail}` : ''}`);
      }
    };

    let created: { id?: string };
    try {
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
              headers: { authorization: authHeader, 'x-opencode-directory': sessionOpts.cwd, 'user-agent': 'GoodVibes/4.0.0' },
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
      created = (await readBoundedJsonStrict(createResp, MAX_RESPONSE_JSON_BYTES, 'OpenCode session create')) as { id?: string };
    } catch (err) {
      if (proc) {
        await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 3_000 });
        proc = null;
      }
      // Automatic fallback to `opencode acp` when local `opencode serve` fails to boot
      if (!this.options.baseUrl && !this.options.fetchImpl) {
        const acp = new AcpAgentDriver({
          id: 'opencode',
          displayName: this.displayName,
          command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
          spawnImpl: this.options.acpSpawnImpl,
          sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy,
        });
        return acp.startSession(sessionOpts);
      }
      throw err;
    }

    const remoteSessionId = created.id ?? sessionOpts.sessionId;
    let activeModel = sessionOpts.model;
    let completedTurns = 0;
    const handledPermissions = new Set<string>();

    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
    ): Promise<{ readonly text: string; readonly sawTerminal: boolean }> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let droppingOversizedLine = false;
      let full = '';
      let sawTerminal = false;
      let outputTruncated = false;
      const seenPartText = new Map<string, string>();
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
            const ev = unwrapped as {
              type?: string;
              sessionId?: string;
              sessionID?: string;
              properties?: {
                id?: string;
                requestID?: string;
                permission?: string;
                sessionID?: string;
                sessionId?: string;
                title?: string;
                type?: string;
                tool?: string;
                toolName?: string;
                command?: string;
                path?: string;
                pattern?: string;
                patterns?: readonly string[];
                metadata?: Record<string, unknown>;
                delta?: string;
                info?: { sessionID?: string; role?: string };
                part?: { id?: string; sessionID?: string; type?: string; text?: string; role?: string };
              };
              delta?: string;
              text?: string;
              tool?: { id?: string; name?: string; status?: string; detail?: string; error?: string };
              permission?: { id?: string; toolName?: string; summary?: string; command?: string; path?: string };
            };
            const evSession = ev.sessionId
              ?? ev.sessionID
              ?? ev.properties?.sessionID
              ?? ev.properties?.sessionId
              ?? ev.properties?.part?.sessionID
              ?? ev.properties?.info?.sessionID;
            // Fail closed on shared /event bus: require exact matching sessionID
            if (filterSessionId && evSession !== filterSessionId) continue;
            if (ev.type === 'session.idle' || ev.type === 'message.completed') {
              sawTerminal = true;
              return { text: full, sawTerminal: true };
            }
            if (ev.properties?.info?.role === 'user' || ev.properties?.part?.role === 'user') continue;

            let delta = ev.delta ?? ev.text ?? ev.properties?.delta ?? '';
            if (ev.properties?.part?.type === 'text' && typeof ev.properties.part.text === 'string') {
              const partId = ev.properties.part.id ?? '__default__';
              const prevText = seenPartText.get(partId) ?? '';
              const nextText = ev.properties.part.text;
              if (!delta) {
                if (nextText.startsWith(prevText)) {
                  delta = nextText.slice(prevText.length);
                } else if (nextText !== prevText) {
                  delta = nextText;
                }
              }
              if (seenPartText.size >= MAX_SEEN_PART_TEXT_ENTRIES && !seenPartText.has(partId)) {
                const oldest = seenPartText.keys().next().value;
                if (oldest !== undefined) seenPartText.delete(oldest);
              }
              seenPartText.set(partId, nextText);
            }
            if (delta && !suppressDeltas?.()) {
              appendFull(delta);
              callbacks.onDelta(delta);
            }
            if (ev.tool) {
              const callId = ev.tool.id ?? (ev.tool.name ? `oc_${Date.now()}` : undefined);
              const redactedDetail = ev.tool.detail !== undefined ? redactLocalText(ev.tool.detail) : undefined;
              if (callId && (ev.tool.status === 'done' || ev.tool.status === 'error')) {
                const errText = ev.tool.status === 'error'
                  ? redactLocalText(ev.tool.error ?? ev.tool.detail ?? 'Tool error')
                  : undefined;
                callbacks.onToolResult(callId, ev.tool.status, redactedDetail, errText);
              } else if (callId && ev.tool.name) {
                callbacks.onToolCall({
                  callId,
                  toolName: ev.tool.name,
                  label: `OpenCode ${ev.tool.name}`,
                  status: 'running',
                  startedAt: Date.now(),
                });
              }
            }

            // Support real OpenCode `permission.updated` / `permission.asked` events AND legacy `ev.permission` envelopes
            const isPropPerm = ev.type === 'permission.updated' || ev.type === 'permission.asked';
            const props = ev.properties;
            const permId = isPropPerm
              ? (props?.id ?? props?.requestID)
              : ev.permission?.id;
            if (permId && !handledPermissions.has(permId)) {
              if (handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
                const oldest = handledPermissions.values().next().value;
                if (oldest !== undefined) handledPermissions.delete(oldest);
              }
              handledPermissions.add(permId);
              const extractCmdFromObj = (obj: Record<string, unknown> | undefined): { readonly cmd?: string | undefined; readonly malformed?: string | undefined; readonly sawField: boolean } => {
                if (!obj) return { sawField: false };
                let cmd: string | undefined;
                let malformed: string | undefined;
                let sawField = false;
                for (const key of ['command', 'cmd', 'script'] as const) {
                  if (key in obj && obj[key] !== undefined) {
                    sawField = true;
                    const val = obj[key];
                    if (typeof val === 'string' && val.trim()) {
                      cmd = cmd ?? val.trim();
                    } else if (
                      (key === 'command' || key === 'cmd')
                      && Array.isArray(val)
                      && val.length > 0
                      && val.every((el) => typeof el === 'string' && el.trim().length > 0)
                    ) {
                      cmd = cmd ?? (val as string[]).join(' ');
                    } else {
                      malformed = malformed ?? `OpenCode permission "${key}" field is empty or malformed`;
                    }
                  }
                }
                if ('commands' in obj && obj['commands'] !== undefined) {
                  sawField = true;
                  const arr = obj['commands'];
                  if (Array.isArray(arr) && arr.length > 0 && arr.every((el) => typeof el === 'string' && el.trim().length > 0)) {
                    cmd = cmd ?? (arr as string[]).join(' && ');
                  } else {
                    malformed = malformed ?? 'OpenCode permission "commands" array is empty or malformed';
                  }
                }
                return { cmd, malformed, sawField };
              };

              const permSourceObj = (isPropPerm ? (props ?? {}) : (ev.permission ?? {})) as Record<string, unknown>;
              const meta = asRec(permSourceObj['metadata']) ?? undefined;
              const topCmdRes = extractCmdFromObj(permSourceObj);
              const metaCmdRes = extractCmdFromObj(meta);
              const metaPath = typeof meta?.['path'] === 'string'
                ? meta['path']
                : typeof meta?.['filePath'] === 'string'
                  ? meta['filePath']
                  : undefined;
              const permToolName = isPropPerm
                ? (props?.toolName ?? props?.tool ?? props?.permission ?? props?.type ?? 'opencode_action')
                : (ev.permission?.toolName ?? 'opencode_action');
              const permCommand = topCmdRes.cmd
                ?? metaCmdRes.cmd
                ?? (isPropPerm && (permToolName === 'bash' || permToolName === 'exec') && typeof props?.pattern === 'string' && props.pattern.trim()
                  ? props.pattern.trim()
                  : undefined);
              const unverifiableReason = topCmdRes.malformed ?? metaCmdRes.malformed;
              const sawAnyCmdField = topCmdRes.sawField || metaCmdRes.sawField || permCommand !== undefined;
              const permPaths: string[] = [];
              if (isPropPerm) {
                if (props?.path) permPaths.push(props.path);
                if (metaPath) permPaths.push(metaPath);
                if (Array.isArray(props?.patterns)) {
                  for (const pat of props.patterns) {
                    if (typeof pat === 'string' && pat.trim() && permToolName !== 'bash' && permToolName !== 'exec') {
                      permPaths.push(pat.trim());
                    }
                  }
                }
              } else if (ev.permission?.path) {
                permPaths.push(ev.permission.path);
              }
              const permSummary = isPropPerm
                ? (props?.title ?? (permCommand ? `OpenCode ${permToolName}: ${permCommand}` : `OpenCode ${permToolName}`))
                : (ev.permission?.summary ?? 'OpenCode permission request');
              const lowerTool = permToolName.toLowerCase();
              const riskClass: 'exec' | 'write' | 'network' | 'read' =
                sawAnyCmdField || lowerTool.includes('bash') || lowerTool.includes('exec') || lowerTool.includes('shell')
                  ? 'exec'
                  : lowerTool.includes('fetch') || lowerTool.includes('web')
                    ? 'network'
                    : lowerTool.includes('read') || lowerTool.includes('glob') || lowerTool.includes('grep')
                      ? 'read'
                      : 'write';
              const approvalReq = {
                callId: permId,
                toolName: permToolName,
                riskClass,
                kind: (riskClass === 'exec' ? 'command' : permPaths.length > 0 ? 'file-change' : 'tool') as 'command' | 'file-change' | 'tool',
                summary: redactLocalText(permSummary),
                ...(permCommand ? { command: permCommand } : {}),
                ...(permPaths.length > 0 ? { targetPaths: permPaths } : {}),
                rawInput: permSourceObj,
                ...(unverifiableReason ? { unverifiableReason } : {}),
              };
              let decision: 'once' | 'always' | 'reject' = 'reject';
              try {
                if (callbacks.onApprovalDetailed) {
                  const res = await callbacks.onApprovalDetailed(approvalReq);
                  decision = !res.approved ? 'reject' : (res.scope && res.scope !== 'once') ? 'always' : 'once';
                } else {
                  const approved = await callbacks.onApproval(approvalReq);
                  decision = approved ? 'once' : 'reject';
                }
              } catch {
                decision = 'reject';
              }
              await fetchImpl(`${baseClean}/session/${encodeURIComponent(remoteSessionId)}/permissions/${encodeURIComponent(permId)}`, {
                method: 'POST',
                redirect: 'error',
                headers,
                body: JSON.stringify({ response: decision }),
              }).catch(() => {});
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return { text: full, sawTerminal };
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`OpenCode session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        const eventStreamAbort = new AbortController();
        const onOuterAbort = (): void => {
          eventStreamAbort.abort();
          void fetchImpl(`${baseClean}/session/${encodeURIComponent(remoteSessionId)}/abort`, {
            method: 'POST',
            redirect: 'error',
            headers,
          }).catch(() => {});
        };
        signal.addEventListener('abort', onOuterAbort, { once: true });
        let streamedFromEventBus = '';
        let postSseActive = false;
        const startEventBus = async (): Promise<void> => {
          for (let attempt = 0; attempt < MAX_SSE_RECONNECT_ATTEMPTS && !eventStreamAbort.signal.aborted; attempt += 1) {
            try {
              const evResp = await fetchImpl(`${baseClean}/event`, {
                method: 'GET',
                redirect: 'error',
                headers: {
                  authorization: authHeader,
                  accept: 'text/event-stream',
                  'x-opencode-directory': sessionOpts.cwd,
                  'user-agent': 'GoodVibes/4.0.0',
                  'x-goodvibes-client': 'goodvibes',
                },
                signal: eventStreamAbort.signal,
              });
              if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                const streamRes = await parseOpenCodeSseStream(
                  evResp.body,
                  callbacks,
                  eventStreamAbort.signal,
                  remoteSessionId,
                  () => postSseActive,
                );
                if (streamRes.text) streamedFromEventBus += streamRes.text;
                if (streamRes.sawTerminal || eventStreamAbort.signal.aborted) {
                  return;
                }
                // Premature EOF before session.idle -> reconnect up to MAX_SSE_RECONNECT_ATTEMPTS
                continue;
              }
              await evResp.body?.cancel().catch(() => {});
              return;
            } catch {
              if (eventStreamAbort.signal.aborted) return;
              // Retry transient /event drop up to MAX_SSE_RECONNECT_ATTEMPTS
            }
          }
        };
        const eventBusPromise = startEventBus();

        const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
        handoffPrefix = '';
        let resp: Response;
        try {
          resp = await fetchImpl(
            `${baseClean}/session/${encodeURIComponent(remoteSessionId)}/message`,
            {
              method: 'POST',
              redirect: 'error',
              headers,
              signal,
              body: JSON.stringify({
                parts: [{ type: 'text', text: effectivePrompt }],
                ...(activeModel ? { model: activeModel } : {}),
              }),
            },
          );
        } catch (err) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          if (signal.aborted) return { content: streamedFromEventBus, cancelled: true };
          throw err;
        }
        if (!resp.ok) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          await resp.body?.cancel().catch(() => {});
          throw new Error(`OpenCode message failed: HTTP ${resp.status}`);
        }
        const contentType = resp.headers.get('content-type') ?? '';
        if (contentType.includes('text/event-stream') && resp.body) {
          postSseActive = true;
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          try {
            let postAccum = '';
            let emittedUpTo = 0;
            let diverged = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                postAccum += chunk;
                if (!streamedFromEventBus || diverged) {
                  emittedUpTo = postAccum.length;
                  callbacks.onDelta(chunk);
                  return;
                }
                if (streamedFromEventBus.startsWith(postAccum)) return;
                if (postAccum.startsWith(streamedFromEventBus)) {
                  const start = Math.max(streamedFromEventBus.length, emittedUpTo);
                  if (postAccum.length > start) {
                    const tail = postAccum.slice(start);
                    emittedUpTo = postAccum.length;
                    callbacks.onDelta(tail);
                  }
                  return;
                }
                diverged = true;
                const tail = postAccum.slice(emittedUpTo);
                emittedUpTo = postAccum.length;
                if (tail) callbacks.onDelta(tail);
              },
            };
            const postRes = await parseOpenCodeSseStream(resp.body, dedupCallbacks, signal);
            const full = postRes.text;
            completedTurns += 1;
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            return { content, cancelled: signal.aborted };
          } finally {
            signal.removeEventListener('abort', onOuterAbort);
          }
        }
        let json: {
          parts?: Array<{ type?: string; text?: string }>;
          text?: string;
        };
        try {
          json = (await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode message')) as typeof json;
        } catch (err) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          if (signal.aborted) return { content: streamedFromEventBus, cancelled: true };
          throw err;
        }
        eventStreamAbort.abort();
        await eventBusPromise.catch(() => {});
        signal.removeEventListener('abort', onOuterAbort);
        completedTurns += 1;
        const text = json.text
          ?? (json.parts ?? []).filter((p) => p.type === 'text' && p.text).map((p) => p.text!).join('');
        if (text) {
          if (!streamedFromEventBus) {
            callbacks.onDelta(text);
          } else if (text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
            callbacks.onDelta(text.slice(streamedFromEventBus.length));
          }
        }
        return { content: text || streamedFromEventBus, cancelled: signal.aborted };
      },
      setModel: async (model: string) => {
        activeModel = model;
      },
      interrupt: async () => {
        await fetchImpl(`${baseClean}/session/${encodeURIComponent(remoteSessionId)}/abort`, {
          method: 'POST',
          redirect: 'error',
          headers,
        }).catch(() => {});
      },
      stop: async () => {
        if (proc) {
          const target = proc;
          proc = null;
          await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
        }
      },
    };
  }
}
