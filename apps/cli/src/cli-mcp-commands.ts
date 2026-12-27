import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isRefused, isUnknownMethod, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  autonomyLevelToPermissionMode,
  CALL_TOO_LARGE,
  MAX_RPC_CALL_BYTES,
  mcpServerAfterCallsLine,
  toolCountText,
  type PermissionMode,
  type RiskClass,
} from '@goodvibes/contracts';
import { acquireHomeSingleWriterLock } from '@goodvibes/kernel';
import {
  ExposureTracker,
  PolicyGate,
  UntrustedContentLedger,
  extractOutgoingTaintSpecForTool,
  loadManagedPolicy,
  type ManagedPolicy,
} from '@goodvibes/policy';
import { endSignals, hasOsContainmentBackend, letCommandsFinish, markWhatIsStarted } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, McpStdioServer, stopAllBackgroundProcesses, ToolRegistry } from '@goodvibes/tools-core';
import { emitUsageError, type ParsedCliArgs } from './cli-args.ts';
import {
  extractCommandFromParams,
  extractTargetPathsFromParams,
  loadPersistedPolicyState,
  type PersistedPolicyState,
} from './cli-daemon-bootstrap.ts';
import { handleMcpAddCommand, readSecrets, type Secret } from './cli-mcp-add.ts';
import {
  mcpImportText,
  mcpRemovalText,
  mcpServerListText,
  tellMcpServerStarts,
  type ListedMcpServer,
  type McpImport,
  type McpRemoval,
} from './mcp-server-lines.ts';
import { confirmDestructiveCliAction } from './subcommands.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface OfflineMcpRepinResult {
  readonly ok: true;
  readonly mode: 'offline';
  readonly serverName: string;
  readonly pinFilePath: string;
  readonly clearedKeys: readonly string[];
  readonly clearedDbDigest: boolean;
  readonly remainingServers: number;
}

const VALID_MCP_SERVER_NAME_RE = /^[A-Za-z0-9._@-]{1,128}$/;

const PIN_LOCK_TIMEOUT_MS = 2_000;
const PIN_LOCK_STALE_MS = 30_000;
const PIN_SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Matches `McpToolPinStore`'s exclusive lockfile protocol (`${pinFilePath}.lock`, `wx` 0o600)
 * with inode-verified stale-lock reclamation and release so concurrent lock holders can never
 * unlink each other's freshly acquired lock.
 */
function withExclusiveMcpPinLockSync<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const reclaimPath = `${lockPath}.reclaim`;
  const deadline = Date.now() + PIN_LOCK_TIMEOUT_MS;
  let ownedDev = -1;
  let ownedIno = -1;
  let acquired = false;

  const tryReclaimStaleLock = (): void => {
    let initialSt: ReturnType<typeof lstatSync>;
    try {
      initialSt = lstatSync(lockPath);
    } catch {
      return;
    }
    if (Date.now() - initialSt.mtimeMs <= PIN_LOCK_STALE_MS) return;

    let reclaimFd: number | undefined;
    try {
      reclaimFd = openSync(reclaimPath, 'wx', 0o600);
    } catch (rErr) {
      if ((rErr as NodeJS.ErrnoException).code !== 'EEXIST') return;
      try {
        const rst = lstatSync(reclaimPath);
        if (Date.now() - rst.mtimeMs > PIN_LOCK_STALE_MS) {
          const gateTombstone = `${reclaimPath}.stale.${process.pid}.${randomUUID()}`;
          renameSync(reclaimPath, gateTombstone);
          try {
            const movedGate = lstatSync(gateTombstone);
            if (movedGate.dev === rst.dev && movedGate.ino === rst.ino) {
              unlinkSync(gateTombstone);
            } else {
              try { linkSync(gateTombstone, reclaimPath); } catch { /* ignore */ }
              try { unlinkSync(gateTombstone); } catch { /* ignore */ }
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      return;
    }

    const reclaimSt = fstatSync(reclaimFd);
    try {
      const currentSt = lstatSync(lockPath);
      if (
        currentSt.dev === initialSt.dev
        && currentSt.ino === initialSt.ino
        && Date.now() - currentSt.mtimeMs > PIN_LOCK_STALE_MS
      ) {
        const tombstone = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        renameSync(lockPath, tombstone);
        try {
          const moved = lstatSync(tombstone);
          if (moved.dev === currentSt.dev && moved.ino === currentSt.ino) {
            unlinkSync(tombstone);
          } else {
            try { linkSync(tombstone, lockPath); } catch { /* ignore */ }
            try { unlinkSync(tombstone); } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    } catch {
      // Lock disappeared or changed concurrently
    } finally {
      try {
        const curReclaim = lstatSync(reclaimPath);
        if (curReclaim.dev === reclaimSt.dev && curReclaim.ino === reclaimSt.ino) {
          unlinkSync(reclaimPath);
        }
      } catch { /* ignore */ }
      try { closeSync(reclaimFd); } catch { /* ignore */ }
    }
  };

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        const st = fstatSync(fd);
        ownedDev = st.dev;
        ownedIno = st.ino;
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      tryReclaimStaleLock();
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
      try {
        const curSt = lstatSync(lockPath);
        if (curSt.dev === ownedDev && curSt.ino === ownedIno) {
          unlinkSync(lockPath);
        }
      } catch { /* ignore */ }
    }
  }
}

/**
 * Offline update of `mcp-tool-pins.json` (`0o600`, atomic temp write + rename under the shared
 * `mcp-tool-pins.json.lock` lock used by `McpToolPinStore`) and `mcp_servers.expected_digest`
 * in `goodvibes.db` under `acquireHomeSingleWriterLock(dataDir)`.
 * Fails closed on corrupt/invalid JSON (never silently wipes a corrupt pin file).
 * Clears pinned entries for `<serverName>` (keys matching `<serverName>` or `<serverName>::*`)
 * and clears non-explicit persisted SQLite digests so the next daemon connection re-pins fresh schemas cleanly.
 */
export function repinMcpServerOffline(dataDir: string, serverName: string): OfflineMcpRepinResult {
  const pinFilePath = join(dataDir, 'mcp-tool-pins.json');
  const dbPath = join(dataDir, 'goodvibes.db');
  const homeLock = acquireHomeSingleWriterLock(dataDir);
  try {
    let clearedKeys: string[] = [];
    let remainingServers = 0;

    if (existsSync(pinFilePath)) {
      const pinRes = withExclusiveMcpPinLockSync(`${pinFilePath}.lock`, () => {
        if (!existsSync(pinFilePath)) {
          return { cleared: [] as string[], remaining: 0 };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(pinFilePath, 'utf8'));
        } catch (err) {
          throw new Error(
            `The list of the tools you know of your MCP servers is damaged, so nothing was changed: ${pinFilePath} (${err instanceof Error ? err.message : String(err)})`,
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
          throw new Error(`The list of the tools you know of your MCP servers is damaged, so nothing was changed: ${pinFilePath}`);
        }

        const rawServers = (parsed as { servers: Record<string, unknown> }).servers;
        const nextServers = Object.create(null) as Record<string, unknown>;
        const cleared: string[] = [];
        const prefix = `${serverName}::`;

        for (const [k, v] of Object.entries(rawServers)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (k === serverName || k.startsWith(prefix)) {
            cleared.push(k);
          } else {
            nextServers[k] = v;
          }
        }

        if (cleared.length > 0) {
          const pinParent = dirname(pinFilePath);
          try {
            const parentSt = lstatSync(pinParent);
            if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
              throw new Error(`Refusing symlink or non-directory MCP pin dir at "${pinParent}".`);
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          mkdirSync(pinParent, { recursive: true, mode: 0o700 });
          try {
            const targetSt = lstatSync(pinFilePath);
            if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
              throw new Error(`Refusing to overwrite symlink or directory at "${pinFilePath}".`);
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          const tmp = `${pinFilePath}.tmp.${process.pid}.${randomUUID()}`;
          try {
            writeFileSync(
              tmp,
              `${JSON.stringify({ version: 1, servers: nextServers }, null, 2)}\n`,
              { mode: 0o600, flag: 'wx' },
            );
            renameSync(tmp, pinFilePath);
          } catch (writeErr) {
            try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
            throw writeErr;
          }
        }

        return { cleared, remaining: Object.keys(nextServers).length };
      });
      clearedKeys = pinRes.cleared;
      remainingServers = pinRes.remaining;
    }

    let clearedDbDigest = false;
    if (existsSync(dbPath)) {
      const db = new Database(dbPath);
      try {
        const tbl = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mcp_servers'").get();
        if (tbl) {
          const cols = db.query('PRAGMA table_info(mcp_servers)').all() as Array<{ name?: string }>;
          const colNames = new Set(cols.map((c) => c.name));
          if (colNames.has('expected_digest')) {
            const sql = colNames.has('explicit_tools_pin')
              ? 'UPDATE mcp_servers SET expected_digest = NULL WHERE id = ? AND COALESCE(explicit_tools_pin, 0) = 0 AND expected_digest IS NOT NULL'
              : 'UPDATE mcp_servers SET expected_digest = NULL WHERE id = ? AND expected_digest IS NOT NULL';
            const res = db.query(sql).run(serverName);
            clearedDbDigest = res.changes > 0;
          }
        }
      } finally {
        db.close();
      }
    }

    return {
      ok: true,
      mode: 'offline',
      serverName,
      pinFilePath,
      clearedKeys,
      clearedDbDigest,
      remainingServers,
    };
  } finally {
    homeLock.release();
  }
}

export interface BoundedStdioLineReader {
  readonly close: () => void;
}

/** So much is kept of both ends of a line that is too long. The id of a request stands at one of them. */
const KEPT_END_CHARS = 4_096;
const JSON_TEXT = String.raw`"(?:[^"\\]|\\.)*"`;
const JSON_ID = String.raw`(${JSON_TEXT}|-?\d+)`;
const REQUEST_START = new RegExp(String.raw`^\s*\{(?:\s*"(?:jsonrpc|id)"\s*:\s*(?:${JSON_TEXT}|-?\d+)\s*,)*\s*"method"\s*:`);
const ID_AT_START = new RegExp(String.raw`^\s*\{(?:\s*"(?:jsonrpc|method)"\s*:\s*${JSON_TEXT}\s*,)*\s*"id"\s*:\s*${JSON_ID}`);
const ID_AT_END = new RegExp(String.raw`"id"\s*:\s*${JSON_ID}\s*(?:,\s*"jsonrpc"\s*:\s*${JSON_TEXT}\s*)?\}\s*$`);

/** The id a refusal has to carry, so that whoever asked doesn't wait for ever. None when the line is an answer itself. */
function requestIdOf(start: string, end: string): string | number | null {
  if (!REQUEST_START.test(start)) return null;
  const id = (ID_AT_START.exec(start) ?? ID_AT_END.exec(end))?.[1];
  return id === undefined ? null : JSON.parse(id) as string | number;
}

/**
 * Reads the lines that another program writes to `mcp serve` and `acp`, one message each. Of a line longer than
 * `maxLineChars` only the id is read, and what follows it is read again.
 */
export function createBoundedStdioLineReader(
  stream: NodeJS.ReadableStream,
  opts: {
    readonly maxLineChars?: number | undefined;
    readonly onLine: (line: string) => void;
    readonly onOversizedLine: (requestId: string | number | null) => void;
    readonly onClose: () => void;
  },
): BoundedStdioLineReader {
  const maxLineChars = opts.maxLineChars ?? MAX_RPC_CALL_BYTES;
  const decoder = new StringDecoder('utf8');
  /** What has come of a line that isn't complete yet. */
  let parts: string[] = [];
  let partsChars = 0;
  /** Both ends of a line that is too long. The rest of it is thrown away. */
  let tooLong: { readonly start: string; end: string } | undefined;
  let closed = false;

  const add = (text: string): void => {
    if (tooLong) {
      tooLong.end = (tooLong.end + text).slice(-KEPT_END_CHARS);
      return;
    }
    parts.push(text);
    partsChars += text.length;
    if (partsChars <= maxLineChars) return;
    const line = parts.join('');
    // Copies: a piece cut out of the line would keep all of it in memory.
    const copyOf = (piece: string): string => Buffer.from(piece).toString();
    tooLong = { start: copyOf(line.slice(0, KEPT_END_CHARS)), end: copyOf(line.slice(-KEPT_END_CHARS)) };
    parts = [];
    partsChars = 0;
  };
  const endLine = (): void => {
    const line = parts.join('');
    const refused = tooLong;
    parts = [];
    partsChars = 0;
    tooLong = undefined;
    if (refused) opts.onOversizedLine(requestIdOf(refused.start, refused.end));
    else opts.onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
  };

  const finish = (flushTrailing: boolean): void => {
    if (closed) return;
    closed = true;
    stream.off('data', onData);
    stream.off('end', onEnd);
    stream.off('close', onCloseEvent);
    stream.off('error', onError);
    if (flushTrailing) {
      add(decoder.end());
      if (partsChars > 0 || tooLong) endLine();
    }
    parts = [];
    opts.onClose();
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let from = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', from)) {
      add(text.slice(from, end));
      from = end + 1;
      endLine();
      if (closed) return;
    }
    add(text.slice(from));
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
  const maxLineChars = input.maxLineChars ?? MAX_RPC_CALL_BYTES;
  const shutdownTimeoutMs = input.shutdownTimeoutMs ?? 2_500;
  // Protect MCP JSON-RPC stdout framing by diverting stray console logs to stderr
  const origLog = console.log;
  const origInfo = console.info;
  const origDebug = console.debug;
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = (...a: unknown[]) => console.error(...a);
  console.debug = (...a: unknown[]) => console.error(...a);
  let commandsFinished: (() => Promise<void>) | undefined;
  const endCommands = (): (() => Promise<void>) => {
    commandsFinished ??= letCommandsFinish((line) => console.error(line));
    stopAllBackgroundProcesses();
    return commandsFinished;
  };
  try {
    // The commands of the agent on the other end don't sign in to the web app either.
    markWhatIsStarted(dataDir);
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
          temporaryFolders: req.temporaryFolders,
          rawInput: argsRec,
          ...(cmd ? { command: cmd } : {}),
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          ...(Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
          ...(taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
          ...(taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
        });
        if (dec.action === 'allow' && riskClass === 'network') {
          policy.exposure.record(sid, 'mcp', req.toolName);
          // The text of the network response itself is added in `onToolResult`.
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
          isReadOnlySession: mcpMode === 'plan',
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
      endCommands();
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
        onOversizedLine: (id) => {
          if (shuttingDown) return;
          out(`${JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32600, message: CALL_TOO_LARGE },
          })}\n`);
        },
        onClose: () => {
          if (drainStarted) return;
          drainStarted = true;
          for (const signal of endSignals()) process.off(signal, onSig);
          triggerShutdown();
          const drain = Promise.allSettled([...inflightLines]);
          const timeout = new Promise<void>((r) => {
            const t = setTimeout(r, shutdownTimeoutMs);
            t.unref?.();
          });
          void Promise.race([drain, timeout]).finally(resolveMcp);
        },
      });
      for (const signal of endSignals()) process.on(signal, onSig);
    });
    return 0;
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.debug = origDebug;
    await endCommands()();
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
      `"${trimmed}" can't be the name of an MCP server. It takes letters, digits, ".", "_", "@" and "-".`,
      output,
      out,
      errOut,
    );
  }

  if (client) {
    try {
      const rpcRes = await client.call<Record<string, unknown>>('mcp.repin', {
        id: trimmed,
      });
      if (output === 'json' || output === 'stream-json') {
        out(`${JSON.stringify({ ok: true, mode: 'daemon', serverName: trimmed, ...rpcRes }, null, 2)}\n`);
      } else if (rpcRes['afterCalls'] === true) {
        out(`MCP server "${sanitizeDisplayText(trimmed)}": ${mcpServerAfterCallsLine('change')}\n`);
      } else {
        const pinnedCount = typeof rpcRes['pinnedCount'] === 'number' ? ` (${toolCountText(rpcRes['pinnedCount'])})` : '';
        out(`The new and changed tools of "${sanitizeDisplayText(trimmed)}" are used now${pinnedCount}.\n`);
      }
      return 0;
    } catch (err) {
      if (!isUnknownMethod(err)) {
        throw err;
      }
      // Fall through cleanly to offline pin-store update when daemon lacks `mcp.repin`
    }
  }

  const res = repinMcpServerOffline(dataDir, trimmed);
  if (output === 'json' || output === 'stream-json') {
    out(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.clearedKeys.length > 0 || res.clearedDbDigest) {
    out(`From the next start on, all tools of "${sanitizeDisplayText(trimmed)}" are used.\n`);
  } else {
    out(`No tools of "${sanitizeDisplayText(trimmed)}" are known yet, so there is nothing to accept.\n`);
  }
  return 0;
}

/**
 * Dispatch daemon-connected `goodvibes mcp <list|import|add|change|remove|repin|oauth>` subcommands.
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
  readonly yes?: boolean | undefined;
  readonly isTty?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { parsed, cwd, dataDir, client, out, errOut } = input;
  const sub = parsed.subArgs[0];
  const isTty = input.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (sub === 'add' || sub === 'change') {
    return handleMcpAddCommand({ parsed, cwd, client, isTty, stdin: input.stdin, stdinText: input.stdinText, out, errOut });
  }
  if (sub === 'import') {
    const isText = parsed.output === 'text';
    const res = await client.call<McpImport>('mcp.servers.importProjectConfig', {
      workspaceRoot: cwd,
      ...(isText ? { waitForStart: false } : {}),
    });
    if (!isText) {
      out(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    out(`${mcpImportText(res)}\n`);
    return await tellMcpServerStarts(client, res.imported, out) ? 0 : 1;
  }
  if (sub === 'reconnect') {
    const serverId = parsed.subArgs[1]?.trim();
    if (!serverId) {
      return emitUsageError(
        'Usage: goodvibes mcp reconnect <serverId>',
        parsed.output,
        out,
        errOut,
      );
    }
    const DAEMON_MCP_SERVER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
    if (!DAEMON_MCP_SERVER_ID_RE.test(serverId) || serverId.includes('..')) {
      return emitUsageError(
        `"${serverId}" can't be the ID of an MCP server. It has up to 64 letters, digits, ".", "_" and "-".`,
        parsed.output,
        out,
        errOut,
      );
    }
    const isText = parsed.output === 'text';
    const res = await client.call<{
      readonly id: string;
      readonly toolNames: readonly string[];
      readonly digest: string;
      readonly afterCalls?: boolean | undefined;
      readonly isStarting?: boolean | undefined;
    }>('mcp.servers.reconnect', { id: serverId, ...(isText ? { waitForStart: false } : {}) });
    if (!isText) {
      out(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
    } else if (res.afterCalls) {
      out(`MCP server "${sanitizeDisplayText(serverId)}": ${mcpServerAfterCallsLine('reconnect')}\n`);
    } else if (res.isStarting) {
      out(`"${sanitizeDisplayText(serverId)}" starts…\n`);
      return await tellMcpServerStarts(client, [serverId], out) ? 0 : 1;
    } else {
      out(`"${sanitizeDisplayText(serverId)}" is connected again (${toolCountText(res.toolNames.length)}).\n`);
    }
    return 0;
  }
  if (sub === 'remove') {
    const serverId = parsed.subArgs[1]?.trim();
    if (!serverId) {
      return emitUsageError(
        'Usage: goodvibes mcp remove <serverId> [--yes]',
        parsed.output,
        out,
        errOut,
      );
    }
    const confirmed = await confirmDestructiveCliAction({
      yes: Boolean(input.yes ?? parsed.yes),
      isTty,
      output: parsed.output,
      stdin: input.stdin,
      out,
      errOut,
      prompt: `Remove the MCP server "${sanitizeDisplayText(serverId)}" and delete its keys and sign-in?`,
    });
    if (!confirmed) return 2;
    const res = await client.call<McpRemoval>('mcp.servers.remove', { id: serverId });
    out(parsed.output === 'text' ? mcpRemovalText(serverId, res) : `${JSON.stringify(res, null, 2)}\n`);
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
    const oauthAction = parsed.subArgs[1]?.trim();
    if (oauthAction?.toLowerCase() === 'complete') {
      const rest = parsed.subArgs.slice(2);
      const completeUsage =
        'Usage: goodvibes mcp oauth complete <state> <code> [iss] [--allow-http] [--allow-private-host] | <callbackUrl> [--allow-http] [--allow-private-host] | [serverId] --code <code> --state <state> [--iss <iss>] [--allow-http] [--allow-private-host]';
      let code: string | undefined;
      let state: string | undefined;
      let iss: string | undefined;
      let allowHttp = false;
      let allowPrivateHost = false;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === '--code') {
          const val = rest[++i]?.trim();
          if (!val) return emitUsageError(`Missing value for --code. ${completeUsage}`, parsed.output, out, errOut);
          code = val;
        } else if (arg.startsWith('--code=')) {
          const val = arg.slice('--code='.length).trim();
          if (!val) return emitUsageError(`Missing value for --code. ${completeUsage}`, parsed.output, out, errOut);
          code = val;
        } else if (arg === '--state') {
          const val = rest[++i]?.trim();
          if (!val) return emitUsageError(`Missing value for --state. ${completeUsage}`, parsed.output, out, errOut);
          state = val;
        } else if (arg.startsWith('--state=')) {
          const val = arg.slice('--state='.length).trim();
          if (!val) return emitUsageError(`Missing value for --state. ${completeUsage}`, parsed.output, out, errOut);
          state = val;
        } else if (arg === '--iss') {
          const val = rest[++i]?.trim();
          if (!val) return emitUsageError(`Missing value for --iss. ${completeUsage}`, parsed.output, out, errOut);
          iss = val;
        } else if (arg.startsWith('--iss=')) {
          const val = arg.slice('--iss='.length).trim();
          if (!val) return emitUsageError(`Missing value for --iss. ${completeUsage}`, parsed.output, out, errOut);
          iss = val;
        } else if (arg === '--allow-http') {
          allowHttp = true;
        } else if (arg === '--allow-private-host') {
          allowPrivateHost = true;
        } else if (arg.startsWith('-')) {
          return emitUsageError(`Unknown option "${arg}". ${completeUsage}`, parsed.output, out, errOut);
        } else {
          positionals.push(arg.trim());
        }
      }

      if (!code && !state && positionals.length === 1) {
        const maybeUrl = positionals[0]!;
        try {
          const u = new URL(maybeUrl);
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            const urlCode = u.searchParams.get('code')?.trim();
            const urlState = u.searchParams.get('state')?.trim();
            const urlIss = u.searchParams.get('iss')?.trim();
            if (urlCode) code = urlCode;
            if (urlState) state = urlState;
            if (urlIss && !iss) iss = urlIss;
          }
        } catch {
          // Not a callback URL
        }
      } else if (!code && !state && positionals.length >= 2) {
        state = positionals[0];
        code = positionals[1];
        if (!iss && positionals[2]) {
          iss = positionals[2];
        }
      }

      if (!state || !code) {
        return emitUsageError(completeUsage, parsed.output, out, errOut);
      }

      const res = await client.call<Record<string, unknown>>('mcp.oauthComplete', {
        state,
        code,
        ...(iss ? { iss } : {}),
        ...(allowHttp ? { allowHttp: true } : {}),
        ...(allowPrivateHost ? { allowPrivateHost: true } : {}),
      });
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
      } else {
        const completedServerId = typeof res['serverId'] === 'string' ? res['serverId'] : 'MCP server';
        const issuer = typeof res['issuer'] === 'string' ? res['issuer'] : undefined;
        const lines = [`Signed in to "${sanitizeDisplayText(completedServerId)}".`];
        if (issuer) lines.push(`  Signed in at: ${sanitizeDisplayText(issuer)}`);
        out(`${lines.join('\n')}\n`);
      }
      return 0;
    }

    const startUsage =
      'Usage: goodvibes mcp oauth <serverId> [serverUrl] [redirectUri] [--client-id <ID> [--client-secret]] [--allow-http] [--allow-private-host] | goodvibes mcp oauth complete <state> <code> [iss]';
    const serverName = oauthAction;
    if (!serverName) {
      return emitUsageError(startUsage, parsed.output, out, errOut);
    }
    const DAEMON_MCP_SERVER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
    if (!DAEMON_MCP_SERVER_ID_RE.test(serverName) || serverName.includes('..')) {
      return emitUsageError(
        `"${serverName}" can't be the ID of an MCP server. It has up to 64 letters, digits, ".", "_" and "-".`,
        parsed.output,
        out,
        errOut,
      );
    }
    let allowHttp = false;
    let allowPrivateHost = false;
    let clientId: string | undefined;
    let clientSecret: Secret | undefined;
    const startPositionals: string[] = [];
    const startArgs = parsed.subArgs.slice(2);
    for (let i = 0; i < startArgs.length; i += 1) {
      const arg = startArgs[i]!.trim();
      if (!arg) continue;
      if (arg === '--allow-http') {
        allowHttp = true;
      } else if (arg === '--allow-private-host') {
        allowPrivateHost = true;
      } else if (arg === '--client-id' || arg.startsWith('--client-id=')) {
        clientId = (arg === '--client-id' ? startArgs[++i] : arg.slice('--client-id='.length))?.trim();
        if (!clientId) return emitUsageError(`Missing value for --client-id. ${startUsage}`, parsed.output, out, errOut);
      } else if (arg === '--client-secret' || arg.startsWith('--client-secret=')) {
        clientSecret = { label: 'the client secret', value: arg.slice('--client-secret='.length) || undefined };
      } else if (arg.startsWith('-')) {
        return emitUsageError(`Unknown option "${arg}". ${startUsage}`, parsed.output, out, errOut);
      } else {
        startPositionals.push(arg);
      }
    }
    if (startPositionals.length > 2) {
      return emitUsageError(
        `Unexpected extra argument "${startPositionals[2]}". ${startUsage}`,
        parsed.output,
        out,
        errOut,
      );
    }
    if (clientSecret && !clientId) {
      return emitUsageError(`--client-secret belongs to a client ID; give that with --client-id. ${startUsage}`, parsed.output, out, errOut);
    }
    if (clientSecret && !clientSecret.value) {
      const problem = await readSecrets([clientSecret], { parsed, isTty, stdin: input.stdin, stdinText: input.stdinText, out });
      if (problem === 'stopped') return 130;
      if (problem) return emitUsageError(`${problem.problem} ${startUsage}`, parsed.output, out, errOut);
    } else if (clientSecret) {
      errOut('Warning: a client secret in the command itself stays in the history of your shell, and other programs can read it. Give --client-secret without the value: you are asked for it, or give it with --stdin.\n');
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
    const rawServerUrl = startPositionals[0];
    let serverUrl = rawServerUrl ? parseHttpUrl(rawServerUrl) : null;
    if (rawServerUrl && !serverUrl) {
      return emitUsageError(
        `"${rawServerUrl}" is no address. It starts with https:// or http://.`,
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
        `The address of "${serverName}" isn't known. Give it: goodvibes mcp oauth ${serverName} <https://address>`,
        parsed.output,
        out,
        errOut,
      );
    }
    const rawRedirect = startPositionals[1];
    let redirectUri: string | null = null;
    if (rawRedirect) {
      redirectUri = parseHttpUrl(rawRedirect);
      if (!redirectUri) {
        return emitUsageError(
          `"${rawRedirect}" is no address to come back to. It starts with https:// or http://.`,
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
      ...(clientId ? { clientId } : {}),
      ...(clientSecret?.value ? { clientSecret: clientSecret.value } : {}),
      ...(allowHttp ? { allowHttp: true } : {}),
      ...(allowPrivateHost ? { allowPrivateHost: true } : {}),
    }).catch((err: unknown) => {
      if (!(err instanceof Error)) throw err;
      if (isRefused(err, 'NEEDS_CLIENT_ID')) throw new Error(`${err.message} That is: goodvibes mcp oauth ${serverName} --client-id <ID> --client-secret`);
      if (allowHttp || !serverUrl.startsWith('http:')) throw err;
      throw new Error(`${err.message}\nFor a server on this computer add --allow-http, and for one in your own network --allow-private-host as well.`);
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
      const lines = [`Sign in to "${sanitizeDisplayText(serverName)}" in your browser${issuer ? `, at ${sanitizeDisplayText(issuer)}` : ''}.`];
      if (authUrl) lines.push(`  Open this address: ${sanitizeDisplayText(authUrl)}`);
      lines.push(`  Then the browser goes to: ${sanitizeDisplayText(redirectUri)}`);
      if (state) {
        const extraFlags = [
          ...(allowHttp ? ['--allow-http'] : []),
          ...(allowPrivateHost ? ['--allow-private-host'] : []),
        ];
        lines.push(`  If it can't get there, finish with the code in its address: goodvibes mcp oauth complete ${sanitizeDisplayText(state)} <code>${extraFlags.length > 0 ? ` ${extraFlags.join(' ')}` : ''}`);
      }
      out(`${lines.join('\n')}\n`);
    }
    return 0;
  }

  if (sub !== undefined && sub !== 'list') {
    return emitUsageError(
      `Unknown mcp subcommand "${sub}". Usage: goodvibes mcp [list|import|add <serverId>|change <serverId>|reconnect <serverId>|remove <serverId>|repin <serverName>|oauth <serverId> [serverUrl] [redirectUri]|serve]`,
      parsed.output,
      out,
      errOut,
    );
  }

  const res = await client.call<{ readonly servers: readonly ListedMcpServer[] }>('mcp.servers.list', {});
  if (parsed.output === 'json' || parsed.output === 'stream-json') {
    out(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }
  out(mcpServerListText(res.servers));
  return 0;
}
