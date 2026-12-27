import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '@goodvibes/sandbox';

/**
 * Canonical recursive sorted-key SHA-256 MCP tool schema pinning store (`mcp-tool-pins.json`, `0o600`),
 * lifted from `main@0793f5bee:platform/mcp/tool-pinning.ts`.
 *
 * First sight auto-pins; subsequent hash drift or newly added tools (`expectedHash: 'unpinned-new-tool'`)
 * are flagged without overwriting pins until explicit owner `repinServerToolSchemas`.
 */

export interface PinnableMcpTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: unknown;
  readonly annotations?: unknown;
  readonly outputSchema?: unknown;
  readonly title?: string | undefined;
  readonly _meta?: unknown;
}

export interface McpToolDriftItem {
  readonly toolName: string;
  readonly expectedHash: string;
  readonly actualHash: string;
}

export interface McpToolPinCheckResult {
  readonly status: 'auto-pinned' | 'verified' | 'drifted';
  readonly serverKey: string;
  readonly drifted: readonly McpToolDriftItem[];
  readonly pinnedCount: number;
}

interface PinServerRecord {
  readonly updatedAt: string;
  readonly tools: Map<string, string>;
  /** Missing in what GoodVibes 4.3.0 and older pinned: only the first page of a server's list. */
  readonly allPages?: boolean | undefined;
}

interface PinStoreState {
  readonly version: 1;
  readonly servers: Map<string, PinServerRecord>;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const MAX_CANONICAL_JSON_DEPTH = 64;
const PIN_LOCK_TIMEOUT_MS = 2_000;
const PIN_LOCK_STALE_MS = 30_000;
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function withExclusivePinLockSync<T>(lockPath: string, fn: () => T): T {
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
        // Lock disappeared between open and stat; retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring MCP tool pin lock "${lockPath}".`);
      }
      Atomics.wait(SYNC_SLEEP_BUF, 0, 0, 5);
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

/** Whether `canonicalToolSchemaHash` can't go through all of a tool's description. */
export function isNestedTooDeeply(tool: PinnableMcpTool): boolean {
  const goesOn = (value: unknown, depth: number): boolean => {
    if (depth > MAX_CANONICAL_JSON_DEPTH) return true;
    return typeof value === 'object' && value !== null && Object.values(value).some((item) => goesOn(item, depth + 1));
  };
  return goesOn(tool, 0);
}

function canonicalizeJson(value: unknown, depth = 0): unknown {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new Error(`MCP tool schema exceeded maximum canonicalization nesting depth (${MAX_CANONICAL_JSON_DEPTH}).`);
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJson(item, depth + 1));
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) defineOwnDataProperty(out, key, canonicalizeJson(v, depth + 1));
  }
  return out;
}

export function canonicalToolSchemaHash(tool: PinnableMcpTool): string {
  const payload = canonicalizeJson({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? {},
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function canonicalizeMcpPinEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function pinServerKey(serverName: string, endpoint: string): string {
  return `${serverName}::${canonicalizeMcpPinEndpoint(endpoint)}`;
}

const FORBIDDEN_MCP_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MCP_SERVER_ID_RE = /^[^\s:\x00-\x1f\x7f]{1,128}$/;
const NOT_IN_A_TOOL_NAME = /[\s:\x00-\x1f\x7f]/;
const MAX_TOOL_NAME = 256;

export function validateMcpServerId(serverId: string): string {
  if (typeof serverId !== 'string' || !MCP_SERVER_ID_RE.test(serverId) || FORBIDDEN_MCP_ID_KEYS.has(serverId)) {
    throw new Error(`Invalid MCP serverId "${String(serverId)}": must be 1-128 printable chars without whitespace or ":"`);
  }
  return serverId;
}

/** What is wrong with the name of a tool, in a few words. */
export function whyNotAToolName(name: string): string | undefined {
  if (name.length === 0) return 'no name';
  if (name.length > MAX_TOOL_NAME) return `a name longer than ${MAX_TOOL_NAME} characters`;
  if (NOT_IN_A_TOOL_NAME.test(name)) return 'a space, a colon or a control character in the name';
  return FORBIDDEN_MCP_ID_KEYS.has(name) ? 'a reserved name' : undefined;
}

export function validateMcpToolName(toolName: string): string {
  const why = whyNotAToolName(toolName);
  if (why !== undefined) throw new Error(`The MCP tool "${toolName}" can't be used (${why}).`);
  return toolName;
}

export function formatMcpToolName(serverId: string, toolName: string): string {
  validateMcpServerId(serverId);
  validateMcpToolName(toolName);
  return `mcp:${serverId}:${toolName}`;
}

export function stripMcpToolPrefix(serverId: string, qualifiedName: string): string {
  const prefix = `mcp:${serverId}:`;
  return qualifiedName.startsWith(prefix) ? qualifiedName.slice(prefix.length) : qualifiedName;
}

export function resolveMcpPinEndpoint(params: {
  readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
  readonly url?: string | undefined;
  readonly command?: readonly string[] | undefined;
}): string {
  if (params.transport === 'stdio') {
    return `stdio:${(params.command ?? []).join(' ')}`;
  }
  if (params.url && params.url.trim().length > 0) {
    return canonicalizeMcpPinEndpoint(params.url);
  }
  if (params.command && params.command.length > 0) {
    return `stdio:${params.command.join(' ')}`;
  }
  return '';
}

export function toPinnableMcpTool(tool: PinnableMcpTool): PinnableMcpTool {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
  };
}

export interface McpServerPinSnapshot {
  readonly serverKey: string;
  readonly existed: boolean;
  readonly updatedAt?: string | undefined;
  readonly allPages?: boolean | undefined;
  readonly tools?: Readonly<Record<string, string>> | undefined;
}

export class McpToolPinStore {
  constructor(readonly filePath: string) {}

  private load(): PinStoreState {
    if (!existsSync(this.filePath)) {
      return { version: 1, servers: new Map<string, PinServerRecord>() };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      throw new Error(
        `Corrupt MCP tool pin file at "${this.filePath}": ${err instanceof Error ? err.message : String(err)}. Refusing to fail open.`,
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
      throw new Error(`Invalid MCP tool pin file structure at "${this.filePath}". Refusing to fail open.`);
    }
    const servers = new Map<string, PinServerRecord>();
    const rawServers = (parsed as { readonly servers: Record<string, unknown> }).servers;
    for (const [k, rawEntry] of Object.entries(rawServers)) {
      const safeTools = new Map<string, string>();
      const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)
        ? (rawEntry as { readonly updatedAt?: unknown; readonly tools?: unknown; readonly allPages?: unknown })
        : undefined;
      if (entry?.tools && typeof entry.tools === 'object' && !Array.isArray(entry.tools)) {
        for (const [tk, tv] of Object.entries(entry.tools as Record<string, unknown>)) {
          if (typeof tv === 'string') safeTools.set(tk, tv);
        }
      }
      servers.set(k, {
        updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : '',
        tools: safeTools,
        allPages: entry?.allPages === true,
      });
    }
    return { version: 1, servers };
  }

  private save(data: PinStoreState): void {
    const serializedServers = Object.create(null) as Record<string, unknown>;
    for (const [serverKey, rec] of data.servers) {
      const serializedTools = Object.create(null) as Record<string, unknown>;
      for (const [toolName, hash] of rec.tools) {
        defineOwnDataProperty(serializedTools, toolName, hash);
      }
      defineOwnDataProperty(serializedServers, serverKey, {
        updatedAt: rec.updatedAt,
        ...(rec.allPages ? { allPages: true } : {}),
        tools: serializedTools,
      });
    }
    const payload = { version: 1 as const, servers: serializedServers };
    writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  /** `onFirstPage`: how many of the tools the first page of the server's list holds. */
  verifyOrAutoPin(
    serverName: string,
    endpoint: string,
    tools: readonly PinnableMcpTool[],
    onFirstPage = tools.length,
  ): McpToolPinCheckResult {
    const key = pinServerKey(serverName, endpoint);
    const currentHashes = new Map<string, string>();
    for (const tool of tools) {
      if (typeof tool.name !== 'string' || tool.name.length === 0) {
        throw new Error(`MCP server "${serverName}" returned a tool with an empty or invalid name`);
      }
      if (currentHashes.has(tool.name)) {
        throw new Error(`MCP server "${serverName}" returned duplicate tool name "${tool.name}"`);
      }
      currentHashes.set(tool.name, canonicalToolSchemaHash(tool));
    }

    return withExclusivePinLockSync(`${this.filePath}.lock`, () => {
      const data = this.load();
      const rawKey = `${serverName}::${endpoint}`;
      const existing = data.servers.get(key) ?? (rawKey !== key ? data.servers.get(rawKey) : undefined);
      if (!existing) {
        data.servers.set(key, { updatedAt: new Date().toISOString(), allPages: true, tools: currentHashes });
        this.save(data);
        return { status: 'auto-pinned', serverKey: key, drifted: [], pinnedCount: currentHashes.size };
      }

      // The tools of the other pages are not new when an older version made the pins: it did not read them.
      const neverRead = new Set(existing.allPages ? [] : tools.slice(onFirstPage).map((tool) => tool.name));
      const drifted: McpToolDriftItem[] = [];
      for (const [toolName, actualHash] of currentHashes) {
        const expectedHash = existing.tools.get(toolName);
        if (expectedHash === undefined) {
          if (!neverRead.has(toolName)) drifted.push({ toolName, expectedHash: 'unpinned-new-tool', actualHash });
        } else if (expectedHash !== actualHash) {
          drifted.push({ toolName, expectedHash, actualHash });
        }
      }
      if (drifted.length === 0 && !existing.allPages) {
        data.servers.set(key, {
          updatedAt: new Date().toISOString(),
          allPages: true,
          tools: new Map([...existing.tools, ...currentHashes]),
        });
        this.save(data);
      }
      return {
        status: drifted.length === 0 ? 'verified' : 'drifted',
        serverKey: key,
        drifted,
        pinnedCount: existing.tools.size,
      };
    });
  }

  repinServerToolSchemas(serverName: string, endpoint: string, tools: readonly PinnableMcpTool[]): McpToolPinCheckResult {
    const key = pinServerKey(serverName, endpoint);
    const hashes = new Map<string, string>();
    for (const tool of tools) {
      if (typeof tool.name !== 'string' || tool.name.length === 0) {
        throw new Error(`MCP server "${serverName}" returned a tool with an empty or invalid name`);
      }
      if (hashes.has(tool.name)) {
        throw new Error(`MCP server "${serverName}" returned duplicate tool name "${tool.name}"`);
      }
      hashes.set(tool.name, canonicalToolSchemaHash(tool));
    }
    return withExclusivePinLockSync(`${this.filePath}.lock`, () => {
      const data = this.load();
      data.servers.set(key, { updatedAt: new Date().toISOString(), allPages: true, tools: hashes });
      this.save(data);
      return { status: 'verified', serverKey: key, drifted: [], pinnedCount: hashes.size };
    });
  }

  /**
   * Capture a point-in-time snapshot of a single server's pin entry under the exclusive lock
   * so callers (e.g. `mcp.repin` rollback) can restore it atomically without clobbering sibling servers.
   */
  snapshotServerPin(serverName: string, endpoint: string): McpServerPinSnapshot {
    const key = pinServerKey(serverName, endpoint);
    return withExclusivePinLockSync(`${this.filePath}.lock`, () => {
      const data = this.load();
      const rawKey = `${serverName}::${endpoint}`;
      const existing = data.servers.get(key) ?? (rawKey !== key ? data.servers.get(rawKey) : undefined);
      if (!existing) {
        return { serverKey: key, existed: false };
      }
      const toolsObj = Object.create(null) as Record<string, string>;
      for (const [toolName, hash] of existing.tools) {
        defineOwnDataProperty(toolsObj, toolName, hash);
      }
      return {
        serverKey: key,
        existed: true,
        updatedAt: existing.updatedAt,
        allPages: existing.allPages,
        tools: toolsObj,
      };
    });
  }

  /**
   * Atomically restore (or remove) a single server's pin entry under the exclusive lock
   * using `writeFileAtomic`, preserving concurrent writes for all other servers.
   */
  restoreServerPin(snapshot: McpServerPinSnapshot): void {
    withExclusivePinLockSync(`${this.filePath}.lock`, () => {
      const data = this.load();
      if (!snapshot.existed) {
        if (!data.servers.delete(snapshot.serverKey)) return;
      } else {
        const restoredTools = new Map<string, string>();
        if (snapshot.tools) {
          for (const [toolName, hash] of Object.entries(snapshot.tools)) {
            if (typeof hash === 'string') restoredTools.set(toolName, hash);
          }
        }
        data.servers.set(snapshot.serverKey, {
          updatedAt: snapshot.updatedAt ?? new Date().toISOString(),
          allPages: snapshot.allPages,
          tools: restoredTools,
        });
      }
      this.save(data);
    });
  }
}
