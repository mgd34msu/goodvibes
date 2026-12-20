import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  autonomyLevelToPermissionMode,
  type PermissionMode,
  type RiskClass,
} from '@goodvibes/contracts';
import {
  ExposureTracker,
  PolicyGate,
  UntrustedContentLedger,
  extractOutgoingTaintSpecForTool,
  loadManagedPolicy,
  type ManagedPolicy,
} from '@goodvibes/policy';
import { hasOsContainmentBackend } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, McpStdioServer, stopAllBackgroundProcesses, ToolRegistry } from '@goodvibes/tools-core';
import { emitUsageError, type ParsedCliArgs } from './cli-args.ts';
import {
  extractCommandFromParams,
  extractTargetPathsFromParams,
  loadPersistedPolicyState,
  type PersistedPolicyState,
} from './cli-daemon-bootstrap.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface OfflineMcpRepinResult {
  readonly ok: true;
  readonly mode: 'offline';
  readonly serverName: string;
  readonly pinFilePath: string;
  readonly clearedKeys: readonly string[];
  readonly remainingServers: number;
}

const VALID_MCP_SERVER_NAME_RE = /^[A-Za-z0-9._@-]{1,128}$/;

function isUnknownRpcMethodError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found');
}

const PIN_LOCK_TIMEOUT_MS = 2_000;
const PIN_LOCK_STALE_MS = 30_000;
const PIN_SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Matches `McpToolPinStore`'s exclusive lockfile protocol (`${pinFilePath}.lock`, `wx` 0o600)
 * so offline pin updates never race with a live daemon's `McpToolPinStore`.
 */
function withExclusiveMcpPinLockSync<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + PIN_LOCK_TIMEOUT_MS;
  let acquired = false;
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > PIN_LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring MCP tool pin lock "${lockPath}".`);
      }
      Atomics.wait(PIN_SYNC_SLEEP_BUF, 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
}

/**
 * Offline update of `mcp-tool-pins.json` (`0o600`, atomic temp write + rename under the shared
 * `mcp-tool-pins.json.lock` lock used by `McpToolPinStore`).
 * Fails closed on corrupt/invalid JSON (never silently wipes a corrupt pin file).
 * Clears pinned entries for `<serverName>` (keys matching `<serverName>` or `<serverName>::*`)
 * so the next daemon connection re-pins fresh schemas cleanly.
 */
export function repinMcpServerOffline(dataDir: string, serverName: string): OfflineMcpRepinResult {
  const pinFilePath = join(dataDir, 'mcp-tool-pins.json');
  if (!existsSync(pinFilePath)) {
    return {
      ok: true,
      mode: 'offline',
      serverName,
      pinFilePath,
      clearedKeys: [],
      remainingServers: 0,
    };
  }
  return withExclusiveMcpPinLockSync(`${pinFilePath}.lock`, () => {
    if (!existsSync(pinFilePath)) {
      return {
        ok: true,
        mode: 'offline',
        serverName,
        pinFilePath,
        clearedKeys: [],
        remainingServers: 0,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(pinFilePath, 'utf8'));
    } catch (err) {
      throw new Error(
        `Corrupt MCP tool pin file at "${pinFilePath}": ${err instanceof Error ? err.message : String(err)}. Refusing to fail open.`,
      );
    }
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || (parsed as { version?: unknown }).version !== 1
      || typeof (parsed as { servers?: unknown }).servers !== 'object'
      || (parsed as { servers?: unknown }).servers === null
      || Array.isArray((parsed as { servers?: unknown }).servers)
    ) {
      throw new Error(`Invalid MCP tool pin file structure at "${pinFilePath}". Refusing to fail open.`);
    }

    const rawServers = (parsed as { servers: Record<string, unknown> }).servers;
    const nextServers = Object.create(null) as Record<string, unknown>;
    const clearedKeys: string[] = [];
    const prefix = `${serverName}::`;

    for (const [k, v] of Object.entries(rawServers)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (k === serverName || k.startsWith(prefix)) {
        clearedKeys.push(k);
      } else {
        nextServers[k] = v;
      }
    }

    if (clearedKeys.length > 0) {
      mkdirSync(dirname(pinFilePath), { recursive: true, mode: 0o700 });
      const tmp = `${pinFilePath}.tmp.${process.pid}.${randomUUID()}`;
      writeFileSync(tmp, `${JSON.stringify({ version: 1, servers: nextServers }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, pinFilePath);
    }

    return {
      ok: true,
      mode: 'offline',
      serverName,
      pinFilePath,
      clearedKeys,
      remainingServers: Object.keys(nextServers).length,
    };
  });
}

export const DEFAULT_MAX_STDIO_LINE_CHARS = 2 * 1024 * 1024;

export interface BoundedStdioLineReader {
  readonly close: () => void;
}

/**
 * Chunked, memory-bounded newline-delimited reader for stdio JSON-RPC transports (`mcp serve`, `acp`).
 * Unlike `readline.createInterface`, enforces `maxLineChars` incrementally on every incoming chunk
 * and discards oversized frames until the next `\n` without unbounded heap buffering.
 */
export function createBoundedStdioLineReader(
  stream: NodeJS.ReadableStream,
  opts: {
    readonly maxLineChars?: number | undefined;
    readonly onLine: (line: string) => void;
    readonly onOversizedLine: (maxLineChars: number) => void;
    readonly onClose: () => void;
  },
): BoundedStdioLineReader {
  const maxLineChars = opts.maxLineChars ?? DEFAULT_MAX_STDIO_LINE_CHARS;
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let discardUntilNewline = false;
  let closed = false;

  const finish = (flushTrailing: boolean): void => {
    if (closed) return;
    closed = true;
    stream.off('data', onData);
    stream.off('end', onEnd);
    stream.off('close', onCloseEvent);
    stream.off('error', onError);
    if (flushTrailing) {
      const tail = decoder.end();
      if (tail) {
        if (discardUntilNewline) {
          const nl = tail.indexOf('\n');
          if (nl !== -1) {
            buf = tail.slice(nl + 1);
            discardUntilNewline = false;
          }
        } else {
          buf += tail;
        }
      }
      if (!discardUntilNewline && buf.length > 0) {
        const line = buf.endsWith('\r') ? buf.slice(0, -1) : buf;
        buf = '';
        if (line.length > maxLineChars) {
          opts.onOversizedLine(maxLineChars);
        } else if (line.length > 0) {
          opts.onLine(line);
        }
      }
    }
    buf = '';
    opts.onClose();
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (!text) return;
    buf += text;
    while (!closed) {
      if (discardUntilNewline) {
        const nl = buf.indexOf('\n');
        if (nl === -1) {
          buf = '';
          break;
        }
        buf = buf.slice(nl + 1);
        discardUntilNewline = false;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > maxLineChars) {
          buf = '';
          discardUntilNewline = true;
          opts.onOversizedLine(maxLineChars);
        }
        break;
      }
      const rawLine = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length > maxLineChars) {
        opts.onOversizedLine(maxLineChars);
      } else {
        opts.onLine(line);
      }
    }
  };

  const onEnd = (): void => finish(true);
  const onCloseEvent = (): void => finish(false);
  const onError = (): void => finish(false);

  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('close', onCloseEvent);
  stream.on('error', onError);
  const resumable = stream as NodeJS.ReadableStream & { resume?: () => void };
  if (typeof resumable.resume === 'function') {
    resumable.resume();
  }

  return {
    close: () => {
      finish(false);
      try {
        (stream as NodeJS.ReadableStream & { pause?: () => void }).pause?.();
      } catch { /* ignore */ }
    },
  };
}

/**
 * Run GoodVibes as a local MCP stdio server (`goodvibes mcp serve`),
 * diverting stray console logs to stderr and enforcing persisted PolicyGate rules.
 */
export async function handleMcpServeCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly maxLineChars?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly out: (s: string) => void;
}): Promise<number> {
  const { parsed, cwd, dataDir, stdin, stdinText, out } = input;
  const maxLineChars = input.maxLineChars ?? DEFAULT_MAX_STDIO_LINE_CHARS;
  const shutdownTimeoutMs = input.shutdownTimeoutMs ?? 2_500;
  // Protect MCP JSON-RPC stdout framing by diverting stray console logs to stderr
  const origLog = console.log;
  const origInfo = console.info;
  const origDebug = console.debug;
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = (...a: unknown[]) => console.error(...a);
  console.debug = (...a: unknown[]) => console.error(...a);
  try {
    const managedPolicy = input.managedPolicy !== undefined ? input.managedPolicy : loadManagedPolicy();
    const shutdownController = new AbortController();
    const tools = new ToolRegistry();
    for (const baseTool of createBuiltinCoreTools()) {
      tools.register({
        ...baseTool,
        execute: (rawInput, ctx) => {
          if (shutdownController.signal.aborted) {
            return Promise.resolve({
              ok: false,
              output: 'MCP server shutting down',
              error: 'MCP server shutting down',
            });
          }
          const combinedSignal = AbortSignal.any([ctx.signal, shutdownController.signal]);
          return baseTool.execute(rawInput, { ...ctx, signal: combinedSignal });
        },
      });
    }
    const mcpExposure = new ExposureTracker();
    const mcpTaintLedger = new UntrustedContentLedger();
    const mcpMode: PermissionMode = parsed.mode ?? (parsed.autonomy ? autonomyLevelToPermissionMode(parsed.autonomy) : 'ask');
    const validRiskClasses = new Set<RiskClass>(['read', 'write', 'exec', 'network', 'admin']);
    const mcpServer = new McpStdioServer({
      tools,
      workspaceRoot: cwd,
      exposure: mcpExposure,
      taintLedger: mcpTaintLedger,
      maxLineChars,
      requireOsContainment: () => Boolean(managedPolicy?.limits?.requireOsContainment),
      writeLine: (line) => out(`${line}\n`),
      policyCheck: async (req) => {
        let persisted: PersistedPolicyState;
        let policy: PolicyGate;
        try {
          persisted = loadPersistedPolicyState(dataDir);
          policy = new PolicyGate({
            exposure: mcpExposure,
            taintLedger: mcpTaintLedger,
            ...(managedPolicy ? { managedPolicy } : {}),
            neverRunPatterns: persisted.neverRunPatterns,
            ruleStore: {
              load: () => persisted.rules,
              save: () => {},
              revoke: () => false,
            },
          });
        } catch {
          return { allowed: false, reason: 'Failed to load persisted policy state' };
        }
        const riskClass: RiskClass = validRiskClasses.has(req.riskClass as RiskClass)
          ? (req.riskClass as RiskClass)
          : 'admin';
        const argsRec = req.args && typeof req.args === 'object' && !Array.isArray(req.args)
          ? (req.args as Record<string, unknown>)
          : {};
        const cmd = extractCommandFromParams(argsRec);
        const targetPaths = extractTargetPathsFromParams(argsRec);
        const taintSpec = extractOutgoingTaintSpecForTool(req.toolName, argsRec);
        const sid = req.sessionId ?? 'mcp-stdio';
        const dec = await policy.evaluate({
          sessionId: sid,
          toolName: req.toolName,
          riskClass,
          summary: `MCP ${req.toolName}`,
          workspaceRoot: cwd,
          mode: mcpMode,
          goodvibesHomes: [dataDir],
          sandboxed: hasOsContainmentBackend(),
          rawInput: argsRec,
          ...(cmd ? { command: cmd } : {}),
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          ...(Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
          ...(taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
          ...(taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
        });
        if (dec.action === 'allow' && riskClass === 'network') {
          policy.exposure.record(sid, 'mcp', req.toolName);
          // Record a matching taintLedger entry for `(surface: 'mcp', origin: req.toolName)` so
          // per-field taint evaluation (`PolicyGate` step 2b) stays active rather than dead-ending
          // on an uncovered exposure; the actual network response text is appended in `onToolResult`.
          let argSummary = `mcp:${req.toolName}`;
          try {
            const serialized = JSON.stringify(argsRec);
            if (serialized && serialized !== '{}') argSummary = serialized;
          } catch {
            // keep fallback summary
          }
          mcpTaintLedger.recordRead(sid, 'mcp', req.toolName, argSummary);
        }
        return {
          allowed: dec.action === 'allow',
          reason: dec.reason,
          ...(dec.action !== 'deny' && dec.isolateNetwork !== undefined ? { isolateNetwork: dec.isolateNetwork } : {}),
        };
      },
      onToolResult: (info) => {
        const toolDef = tools.get(info.toolName);
        if (toolDef?.riskClass === 'network') {
          const text = info.result.ok
            ? info.result.output
            : (info.result.error ?? info.result.output);
          if (text && text.trim().length > 0) {
            mcpTaintLedger.recordRead(info.sessionId, 'mcp', info.toolName, text);
          }
        }
      },
    });
    if (stdinText !== undefined) {
      for (const line of stdinText.split('\n')) {
        if (line.trim()) await mcpServer.handleLine(line);
      }
      return 0;
    }
    const inflightLines = new Set<Promise<void>>();
    let shuttingDown = false;
    let drainStarted = false;
    const triggerShutdown = (): void => {
      shuttingDown = true;
      if (!shutdownController.signal.aborted) {
        shutdownController.abort();
      }
      stopAllBackgroundProcesses();
    };
    await new Promise<void>((resolveMcp) => {
      const onSig = (): void => {
        triggerShutdown();
        reader.close();
      };
      const reader = createBoundedStdioLineReader(stdin ?? process.stdin, {
        maxLineChars,
        onLine: (line) => {
          if (shuttingDown) return;
          // Dispatch concurrently so `notifications/cancelled` aborts in-flight `tools/call` immediately
          const p = mcpServer.handleLine(line).catch(() => {}).finally(() => {
            inflightLines.delete(p);
          });
          inflightLines.add(p);
        },
        onOversizedLine: (limit) => {
          if (shuttingDown) return;
          out(`${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `Line exceeds ${limit} character limit` },
          })}\n`);
        },
        onClose: () => {
          if (drainStarted) return;
          drainStarted = true;
          process.off('SIGINT', onSig);
          process.off('SIGTERM', onSig);
          process.off('SIGHUP', onSig);
          triggerShutdown();
          const drain = Promise.allSettled([...inflightLines]);
          const timeout = new Promise<void>((r) => {
            const t = setTimeout(r, shutdownTimeoutMs);
            t.unref?.();
          });
          void Promise.race([drain, timeout]).finally(resolveMcp);
        },
      });
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
      process.on('SIGHUP', onSig);
    });
    return 0;
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.debug = origDebug;
    stopAllBackgroundProcesses();
  }
}

/**
 * Handle `goodvibes mcp repin <serverName>` directly without requiring a daemon when offline.
 * If a live daemon client is passed, attempts `mcp.repin` RPC first and falls back to offline
 * `mcp-tool-pins.json` update only when the daemon does not yet expose `mcp.repin`.
 */
export async function handleMcpRepinCommand(input: {
  readonly serverName: string | undefined;
  readonly dataDir: string;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly client?: GoodVibesClient | null | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { serverName, dataDir, output, client, out, errOut } = input;
  const trimmed = serverName?.trim();
  if (!trimmed) {
    return emitUsageError('Usage: goodvibes mcp repin <serverName>', output, out, errOut);
  }
  if (!VALID_MCP_SERVER_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    return emitUsageError(
      `Invalid MCP server name "${trimmed}" (expected alphanumeric, dot, underscore, @, or hyphen)`,
      output,
      out,
      errOut,
    );
  }

  if (client) {
    try {
      const rpcRes = await client.call<Record<string, unknown>>('mcp.repin', {
        id: trimmed,
        serverName: trimmed,
      });
      if (output === 'json' || output === 'stream-json') {
        out(`${JSON.stringify({ ok: true, mode: 'daemon', serverName: trimmed, ...rpcRes }, null, 2)}\n`);
      } else {
        const pinnedCount = typeof rpcRes['pinnedCount'] === 'number' ? rpcRes['pinnedCount'] : undefined;
        out(
          pinnedCount !== undefined
            ? `Repinned MCP server "${sanitizeDisplayText(trimmed)}" (${pinnedCount} tool schema(s) pinned).\n`
            : `Repinned MCP server "${sanitizeDisplayText(trimmed)}".\n`,
        );
      }
      return 0;
    } catch (err) {
      if (!isUnknownRpcMethodError(err)) {
        throw err;
      }
      // Fall through cleanly to offline pin-store update when daemon lacks `mcp.repin`
    }
  }

  const res = repinMcpServerOffline(dataDir, trimmed);
  if (output === 'json' || output === 'stream-json') {
    out(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.clearedKeys.length > 0) {
    out(
      `Cleared ${res.clearedKeys.length} pinned entry(ies) for MCP server "${sanitizeDisplayText(trimmed)}" in ${sanitizeDisplayText(res.pinFilePath)}; schemas will re-pin on next connect.\n`,
    );
  } else {
    out(
      `No existing tool schema pins found for MCP server "${sanitizeDisplayText(trimmed)}" in ${sanitizeDisplayText(res.pinFilePath)}.\n`,
    );
  }
  return 0;
}

/**
 * Dispatch daemon-connected `goodvibes mcp <list|import|remove|repin|oauth>` subcommands.
 */
function deriveHttpBaseFromRoute(
  route?: { readonly httpBaseUrl?: string | undefined; readonly url?: string | undefined } | null,
  fallbackWsUrl?: string,
): string | undefined {
  const direct = route?.httpBaseUrl?.trim();
  if (direct) return direct.replace(/\/+$/, '');
  const raw = route?.url?.trim() || fallbackWsUrl?.trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol === 'ws:') u.protocol = 'http:';
    else if (u.protocol === 'wss:') u.protocol = 'https:';
    else if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
    return `${u.origin}${cleanPath}`.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export async function handleMcpSubcommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly client: GoodVibesClient;
  readonly wsUrl?: string | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { parsed, cwd, dataDir, client, out, errOut } = input;
  const sub = parsed.subArgs[0];

  if (sub === 'import') {
    const res = await client.call('mcp.servers.importProjectConfig', { workspaceRoot: cwd });
    out(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }
  if (sub === 'remove') {
    const serverId = parsed.subArgs[1]?.trim();
    if (!serverId) {
      return emitUsageError(
        'Usage: goodvibes mcp remove <serverId>',
        parsed.output,
        out,
        errOut,
      );
    }
    const res = await client.call('mcp.servers.remove', { id: serverId });
    out(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }
  if (sub === 'repin') {
    return handleMcpRepinCommand({
      serverName: parsed.subArgs[1],
      dataDir,
      output: parsed.output,
      client,
      out,
      errOut,
    });
  }
  if (sub === 'oauth') {
    const serverName = parsed.subArgs[1]?.trim();
    if (!serverName) {
      return emitUsageError(
        'Usage: goodvibes mcp oauth <serverId> [serverUrl] [redirectUri]',
        parsed.output,
        out,
        errOut,
      );
    }
    const DAEMON_MCP_SERVER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
    if (!DAEMON_MCP_SERVER_ID_RE.test(serverName) || serverName.includes('..')) {
      return emitUsageError(
        `Invalid MCP server ID "${serverName}" (expected 1-64 characters matching [A-Za-z0-9._-])`,
        parsed.output,
        out,
        errOut,
      );
    }
    const parseHttpUrl = (raw: string): string | null => {
      try {
        const u = new URL(raw);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        return u.toString();
      } catch {
        return null;
      }
    };
    let serverUrl = parsed.subArgs[2]?.trim() ? parseHttpUrl(parsed.subArgs[2].trim()) : null;
    if (parsed.subArgs[2]?.trim() && !serverUrl) {
      return emitUsageError(
        `Invalid MCP server URL "${parsed.subArgs[2]}" (expected http:// or https:// URL)`,
        parsed.output,
        out,
        errOut,
      );
    }
    if (!serverUrl) {
      const listed = await client
        .call<{ servers?: Array<{ id: string; transport?: string; target?: string }> }>('mcp.servers.list', {})
        .catch(() => null);
      const matched = listed?.servers?.find((s) => s.id === serverName);
      if (matched?.target) {
        serverUrl = parseHttpUrl(matched.target);
      }
    }
    if (!serverUrl) {
      return emitUsageError(
        `Could not determine HTTP/HTTPS server URL for MCP server "${serverName}". Pass it explicitly: goodvibes mcp oauth ${serverName} <https://server-url> [redirectUri]`,
        parsed.output,
        out,
        errOut,
      );
    }
    const rawRedirect = parsed.subArgs[3]?.trim();
    let redirectUri: string | null = null;
    if (rawRedirect) {
      redirectUri = parseHttpUrl(rawRedirect);
      if (!redirectUri) {
        return emitUsageError(
          `Invalid redirect URI "${rawRedirect}" (expected http:// or https:// URL)`,
          parsed.output,
          out,
          errOut,
        );
      }
    } else {
      const activeRoute = typeof client.getActiveRoute === 'function'
        ? client.getActiveRoute()
        : undefined;
      const activeHttpBase = deriveHttpBaseFromRoute(activeRoute, input.wsUrl);
      redirectUri = activeHttpBase
        ? `${activeHttpBase}/api/mcp/oauth/callback`
        : 'http://127.0.0.1:4878/api/mcp/oauth/callback';
    }
    const res = await client.call<Record<string, unknown>>('mcp.oauthStart', {
      id: serverName,
      serverUrl,
      redirectUri,
    });
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ ok: true, id: serverName, serverName, serverUrl, redirectUri, ...res }, null, 2)}\n`);
    } else {
      const authUrl = typeof res['authorizationUrl'] === 'string'
        ? res['authorizationUrl']
        : (typeof res['url'] === 'string' ? res['url'] : undefined);
      const state = typeof res['state'] === 'string'
        ? res['state']
        : (typeof res['flowId'] === 'string' ? res['flowId'] : undefined);
      const issuer = typeof res['issuer'] === 'string' ? res['issuer'] : undefined;
      const lines = [`Started MCP OAuth flow for "${sanitizeDisplayText(serverName)}".`];
      if (authUrl) lines.push(`  Authorize URL: ${sanitizeDisplayText(authUrl)}`);
      if (state) lines.push(`  State:         ${sanitizeDisplayText(state)}`);
      if (issuer) lines.push(`  Issuer:        ${sanitizeDisplayText(issuer)}`);
      out(`${lines.join('\n')}\n`);
    }
    return 0;
  }

  if (sub !== undefined && sub !== 'list') {
    return emitUsageError(
      `Unknown mcp subcommand "${sub}". Usage: goodvibes mcp [list|import|remove <serverId>|repin <serverName>|oauth <serverId> [serverUrl] [redirectUri]|serve]`,
      parsed.output,
      out,
      errOut,
    );
  }

  const res = await client.call<{ servers: Array<{ id: string; transport: string; toolCount: number }> }>('mcp.servers.list', {});
  out(`${JSON.stringify(res, null, 2)}\n`);
  return 0;
}
