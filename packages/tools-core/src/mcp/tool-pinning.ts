import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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

interface PinFileShape {
  readonly version: 1;
  readonly servers: Record<string, { readonly updatedAt: string; readonly tools: Record<string, string> }>;
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalizeJson(v);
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

export function pinServerKey(serverName: string, endpoint: string): string {
  return `${serverName}::${endpoint}`;
}

export class McpToolPinStore {
  constructor(readonly filePath: string) {}

  private load(): PinFileShape {
    if (!existsSync(this.filePath)) {
      return { version: 1, servers: Object.create(null) as PinFileShape['servers'] };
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
    const servers = Object.create(null) as PinFileShape['servers'];
    for (const [k, v] of Object.entries((parsed as PinFileShape).servers)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const safeTools = Object.create(null) as Record<string, string>;
      if (v && typeof v === 'object' && v.tools && typeof v.tools === 'object') {
        for (const [tk, tv] of Object.entries(v.tools)) {
          if (tk === '__proto__' || tk === 'constructor' || tk === 'prototype') continue;
          if (typeof tv === 'string') safeTools[tk] = tv;
        }
      }
      servers[k] = { updatedAt: typeof v?.updatedAt === 'string' ? v.updatedAt : '', tools: safeTools };
    }
    return { version: 1, servers };
  }

  private save(data: PinFileShape): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  verifyOrAutoPin(serverName: string, endpoint: string, tools: readonly PinnableMcpTool[]): McpToolPinCheckResult {
    const key = pinServerKey(serverName, endpoint);
    const data = this.load();
    const currentHashes = Object.create(null) as Record<string, string>;
    for (const tool of tools) {
      if (tool.name === '__proto__' || tool.name === 'constructor' || tool.name === 'prototype') continue;
      currentHashes[tool.name] = canonicalToolSchemaHash(tool);
    }

    const existing = Object.hasOwn(data.servers, key) ? data.servers[key] : undefined;
    if (!existing) {
      data.servers[key] = { updatedAt: new Date().toISOString(), tools: currentHashes };
      this.save(data);
      return { status: 'auto-pinned', serverKey: key, drifted: [], pinnedCount: Object.keys(currentHashes).length };
    }

    const drifted: McpToolDriftItem[] = [];
    for (const [toolName, actualHash] of Object.entries(currentHashes)) {
      const expectedHash = Object.hasOwn(existing.tools, toolName) ? existing.tools[toolName] : undefined;
      if (expectedHash === undefined) {
        drifted.push({ toolName, expectedHash: 'unpinned-new-tool', actualHash });
      } else if (expectedHash !== actualHash) {
        drifted.push({ toolName, expectedHash, actualHash });
      }
    }
    return {
      status: drifted.length === 0 ? 'verified' : 'drifted',
      serverKey: key,
      drifted,
      pinnedCount: Object.keys(existing.tools).length,
    };
  }

  repinServerToolSchemas(serverName: string, endpoint: string, tools: readonly PinnableMcpTool[]): McpToolPinCheckResult {
    const key = pinServerKey(serverName, endpoint);
    const data = this.load();
    const hashes = Object.create(null) as Record<string, string>;
    for (const tool of tools) {
      if (tool.name === '__proto__' || tool.name === 'constructor' || tool.name === 'prototype') continue;
      hashes[tool.name] = canonicalToolSchemaHash(tool);
    }
    data.servers[key] = { updatedAt: new Date().toISOString(), tools: hashes };
    this.save(data);
    return { status: 'verified', serverKey: key, drifted: [], pinnedCount: Object.keys(hashes).length };
  }
}
