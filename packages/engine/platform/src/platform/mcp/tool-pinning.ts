/**
 * Automatic MCP tool-schema hash pinning ("rug-pull" defense).
 *
 * Computes a deterministic canonical SHA-256 hash of each MCP tool's
 * `{ name, description, inputSchema }` (plus `annotations`, `outputSchema`, and
 * `title` when present) using recursive sorted-key JSON canonicalization, and
 * persists pins atomically (`0o600`) under `.goodvibes/` scoped per
 * `(serverName, endpoint)` under an advisory cross-process file lock.
 *
 * On reconnect or `notifications/tools/list_changed`:
 * - Previously pinned tools whose canonical hash changed are flagged as drift
 *   without overwriting the pinned hash, blocking silent execution until the
 *   owner explicitly calls `repinServerTools(serverName)`.
 * - Newly added tools on an already-pinned server are also flagged as drift
 *   (closing post-initial rug-pull injection via newly registered tools) until
 *   the owner explicitly calls `repinServerTools(serverName)`.
 */
import { createHash } from 'node:crypto';
import { withSyncFileLock } from '../config/sync-file-lock.js';
import { readJsonFileOrQuarantine, writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { isRecord } from '../utils/record-coerce.js';
import { resolveSharedDirectory } from '../runtime/surface-root.js';
import type { McpToolSchema } from './client-types.js';

const PINS_FILE = 'mcp-tool-pins.json';

export interface McpPinnableTool extends Pick<McpToolSchema, 'name' | 'description' | 'inputSchema' | 'annotations'> {
  readonly title?: string | undefined;
  readonly outputSchema?: Record<string, unknown> | undefined;
  readonly _meta?: Record<string, unknown> | undefined;
}

export interface McpPinnedToolRecord {
  readonly name: string;
  readonly hash: string;
  readonly pinnedAt: number;
}

export interface McpServerToolPins {
  readonly serverName: string;
  readonly endpoint: string;
  readonly updatedAt: number;
  readonly tools: Readonly<Record<string, McpPinnedToolRecord>>;
}

export interface McpToolPinDrift {
  readonly serverName: string;
  readonly endpoint: string;
  readonly toolName: string;
  readonly expectedHash: string;
  readonly actualHash: string;
  readonly detectedAt: number;
}

export interface McpToolPinVerificationResult {
  readonly serverName: string;
  readonly endpoint: string;
  readonly verified: readonly string[];
  readonly newlyPinned: readonly string[];
  readonly drifted: readonly McpToolPinDrift[];
  readonly pins: McpServerToolPins;
}

interface PersistedToolPinsDocument {
  readonly version: 1;
  readonly servers: readonly McpServerToolPins[];
}

/**
 * Deterministically serialize any JSON-compatible value with recursively sorted
 * object keys so equivalent schemas hash identically regardless of property order.
 */
export function canonicalizeJsonValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalizeJsonValue(item))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      parts.push(`${JSON.stringify(key)}:${canonicalizeJsonValue(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/**
 * Compute the canonical SHA-256 hex digest of a tool's `{ name, description, inputSchema }`
 * along with `annotations`, `outputSchema`, `title`, and `_meta` when present.
 */
export function hashMcpToolSchema(tool: McpPinnableTool): string {
  const payload: Record<string, unknown> = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
  if (tool.annotations !== undefined) payload.annotations = tool.annotations;
  if (tool.outputSchema !== undefined) payload.outputSchema = tool.outputSchema;
  if (tool.title !== undefined) payload.title = tool.title;
  if (tool._meta !== undefined) payload._meta = tool._meta;
  const canonical = canonicalizeJsonValue(payload);
  return createHash('sha256').update(canonical).digest('hex');
}

/** Resolve the `.goodvibes/mcp-tool-pins.json` storage path for a workspace or base directory. */
export function mcpToolPinsPath(baseDirectory: string): string {
  return resolveSharedDirectory(baseDirectory, PINS_FILE);
}

function readPinDocument(filePath: string): PersistedToolPinsDocument {
  const loaded = readJsonFileOrQuarantine<PersistedToolPinsDocument>(filePath, {
    label: 'mcp/tool-pins',
    recovery: 'MCP tool schema pins will be re-established on the next tool listing.',
    validate: (parsed) => {
      if (!isRecord(parsed) || !Array.isArray(parsed.servers)) {
        throw new Error('MCP tool pins file has no list of servers');
      }
      const servers: McpServerToolPins[] = [];
      for (const rawServer of parsed.servers) {
        if (!isRecord(rawServer) || typeof rawServer.serverName !== 'string' || typeof rawServer.endpoint !== 'string' || !isRecord(rawServer.tools)) {
          continue;
        }
        const tools = Object.create(null) as Record<string, McpPinnedToolRecord>;
        for (const [toolName, rawPin] of Object.entries(rawServer.tools)) {
          if (!isRecord(rawPin) || typeof rawPin.hash !== 'string' || !rawPin.hash) continue;
          tools[toolName] = {
            name: typeof rawPin.name === 'string' && rawPin.name ? rawPin.name : toolName,
            hash: rawPin.hash,
            pinnedAt: typeof rawPin.pinnedAt === 'number' ? rawPin.pinnedAt : 0,
          };
        }
        servers.push({
          serverName: rawServer.serverName,
          endpoint: rawServer.endpoint,
          updatedAt: typeof rawServer.updatedAt === 'number' ? rawServer.updatedAt : 0,
          tools,
        });
      }
      return { version: 1, servers };
    },
  });
  return loaded ?? { version: 1, servers: [] };
}

function writePinDocument(filePath: string, doc: PersistedToolPinsDocument): void {
  writeJsonFileAtomic(filePath, doc, { mode: 0o600 });
}

function sameScope(entry: McpServerToolPins, serverName: string, endpoint: string): boolean {
  return entry.serverName === serverName && entry.endpoint === endpoint;
}

/**
 * Verify a server's freshly listed tools against persisted pins.
 *
 * - First observation of `(serverName, endpoint)`: pins all tools and writes atomically (`0o600`).
 * - Previously pinned tool with matching hash: verified.
 * - Previously pinned tool with mutated hash: reported in `drifted` (existing pin is preserved!).
 * - Newly added tool on an already-pinned server: reported in `drifted` (not auto-pinned!) until
 *   explicitly approved via `repinServerToolSchemas`.
 */
export function verifyAndPinServerTools(
  filePath: string,
  serverName: string,
  endpoint: string,
  tools: readonly McpPinnableTool[],
  now = Date.now(),
): McpToolPinVerificationResult {
  return withSyncFileLock(filePath, () => {
    const doc = readPinDocument(filePath);
    const existing = doc.servers.find((entry) => sameScope(entry, serverName, endpoint));
    const verified: string[] = [];
    const newlyPinned: string[] = [];
    const drifted: McpToolPinDrift[] = [];
    const nextTools = Object.create(null) as Record<string, McpPinnedToolRecord>;
    if (existing) {
      for (const [toolName, record] of Object.entries(existing.tools)) {
        nextTools[toolName] = record;
      }
    }
    const dirty = !existing;

    for (const tool of tools) {
      const actualHash = hashMcpToolSchema(tool);
      if (!existing) {
        nextTools[tool.name] = { name: tool.name, hash: actualHash, pinnedAt: now };
        newlyPinned.push(tool.name);
        continue;
      }
      const prior = Object.hasOwn(existing.tools, tool.name)
        ? existing.tools[tool.name]
        : undefined;
      if (!prior) {
        drifted.push({
          serverName,
          endpoint,
          toolName: tool.name,
          expectedHash: 'unpinned-new-tool',
          actualHash,
          detectedAt: now,
        });
        continue;
      }
      if (prior.hash === actualHash) {
        verified.push(tool.name);
        continue;
      }
      drifted.push({
        serverName,
        endpoint,
        toolName: tool.name,
        expectedHash: prior.hash,
        actualHash,
        detectedAt: now,
      });
    }

    const nextEntry: McpServerToolPins = {
      serverName,
      endpoint,
      updatedAt: dirty ? now : (existing?.updatedAt ?? now),
      tools: nextTools,
    };

    if (dirty) {
      const others = doc.servers.filter((entry) => !sameScope(entry, serverName, endpoint));
      writePinDocument(filePath, { version: 1, servers: [...others, nextEntry] });
    }

    return {
      serverName,
      endpoint,
      verified,
      newlyPinned,
      drifted,
      pins: nextEntry,
    };
  });
}

/**
 * Explicitly re-pin all currently listed tools for `(serverName, endpoint)`,
 * replacing any previously recorded hashes after the owner approves the change.
 */
export function repinServerToolSchemas(
  filePath: string,
  serverName: string,
  endpoint: string,
  tools: readonly McpPinnableTool[],
  now = Date.now(),
): McpServerToolPins {
  return withSyncFileLock(filePath, () => {
    const doc = readPinDocument(filePath);
    const nextTools = Object.create(null) as Record<string, McpPinnedToolRecord>;
    for (const tool of tools) {
      nextTools[tool.name] = {
        name: tool.name,
        hash: hashMcpToolSchema(tool),
        pinnedAt: now,
      };
    }
    const nextEntry: McpServerToolPins = {
      serverName,
      endpoint,
      updatedAt: now,
      tools: nextTools,
    };
    const others = doc.servers.filter((entry) => !sameScope(entry, serverName, endpoint));
    writePinDocument(filePath, { version: 1, servers: [...others, nextEntry] });
    return nextEntry;
  });
}

/** Read the persisted tool pin record for `(serverName, endpoint)`, or null if none exists. */
export function readServerToolPins(
  filePath: string,
  serverName: string,
  endpoint: string,
): McpServerToolPins | null {
  return withSyncFileLock(filePath, () => {
    const doc = readPinDocument(filePath);
    return doc.servers.find((entry) => sameScope(entry, serverName, endpoint)) ?? null;
  });
}
