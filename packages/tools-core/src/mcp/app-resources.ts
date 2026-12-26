import { formatMcpToolName } from './tool-pinning.ts';

// ---------------------------------------------------------------------------
// MCP Tool Schema Declarability & MCP Apps `_meta.ui.resourceUri`
// ---------------------------------------------------------------------------

export type McpToolExposure = 'direct' | 'codemode';

export interface McpSchemaDeclarabilityResult {
  readonly declarable: boolean;
  readonly reason?: string | undefined;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly exposure?: McpToolExposure | undefined;
  readonly exposureReason?: string | undefined;
  readonly uiResourceUri?: string | undefined;
}

export interface McpToolInfo extends McpToolDescriptor {
  readonly serverId: string;
  readonly qualifiedName: string;
  readonly title?: string | undefined;
  /** `false` for one that the pages of its server may not call. */
  readonly isForPages?: boolean | undefined;
  /** It says how its answer is built, so a program that only passes on text gives JSON. */
  readonly isStructured?: boolean | undefined;
}

export interface McpResourceContentItem {
  readonly uri: string;
  readonly mimeType?: string | undefined;
  readonly text?: string | undefined;
  readonly blob?: string | undefined;
  readonly _meta?: Readonly<Record<string, unknown>> | undefined;
}

export interface McpReadResourceResult {
  readonly uri: string;
  readonly contents: readonly McpResourceContentItem[];
}

export interface McpReadResourceOptions {
  /** Permitted URI schemes (default `['ui', 'mcp', 'resource', 'goodvibes']`). Dangerous schemes are always refused. */
  readonly allowedSchemes?: readonly string[] | undefined;
  /**
   * Maximum total payload bytes across all content items (default 2 MiB, hard cap 8 MiB). With `Infinity` neither size
   * nor number matter: what arrived had room in memory.
   */
  readonly maxBytes?: number | undefined;
}

export interface RawMcpToolMetaCandidate {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly title?: string | undefined;
  readonly outputSchema?: unknown;
  readonly _meta?: unknown;
}

export const DEFAULT_MAX_MCP_RESOURCE_BYTES = 2 * 1024 * 1024;
export const MAX_MCP_RESOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_RESOURCE_ITEMS = 64;
export const MAX_MCP_RESOURCE_URI_CHARS = 2_048;

export const DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES: readonly string[] = [
  'ui',
  'mcp',
  'resource',
  'goodvibes',
];

const ALWAYS_FORBIDDEN_RESOURCE_SCHEMES: ReadonlySet<string> = new Set([
  'file',
  'javascript',
  'vbscript',
  'data',
  'blob',
  'about',
  'chrome',
  'chrome-extension',
  'jar',
  'ftp',
  'gopher',
]);

const RESOURCE_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i;

/**
 * Strictly validate an MCP resource URI (e.g. `ui://app/dashboard`, `mcp://...`, `resource://...`).
 * Rejects control characters, whitespace, path traversal (`..` / `%2e%2e`), NULs, oversized URIs,
 * and disallowed or dangerous URI schemes (`file:`, `javascript:`, `data:`, `vbscript:`, etc.).
 */
export function validateMcpResourceUri(
  rawUri: string,
  allowedSchemes: readonly string[] = DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
): string {
  if (typeof rawUri !== 'string') {
    throw new Error('MCP resource URI must be a string.');
  }
  const uri = rawUri.trim();
  if (uri.length === 0 || uri.length > MAX_MCP_RESOURCE_URI_CHARS) {
    throw new Error(`MCP resource URI must be between 1 and ${MAX_MCP_RESOURCE_URI_CHARS} characters.`);
  }
  if (/[\x00-\x1f\x7f\s]/.test(uri)) {
    throw new Error('MCP resource URI must not contain whitespace or control characters.');
  }
  const m = RESOURCE_SCHEME_RE.exec(uri);
  if (!m) {
    throw new Error('MCP resource URI must include a valid "scheme://..." prefix.');
  }
  const scheme = m[1]!.toLowerCase();
  const rest = m[2]!;
  if (ALWAYS_FORBIDDEN_RESOURCE_SCHEMES.has(scheme)) {
    throw new Error(`MCP resource URI scheme "${scheme}://" is forbidden.`);
  }
  const allowedSet = new Set(allowedSchemes.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!allowedSet.has(scheme)) {
    throw new Error(
      `MCP resource URI scheme "${scheme}://" is not allowed (permitted: ${[...allowedSet].join(', ')}).`,
    );
  }
  if (!rest || rest.startsWith('/')) {
    throw new Error(`MCP resource URI "${scheme}://..." must include a non-empty authority/host.`);
  }
  // Iteratively percent-decode (up to 3 passes) and reject malformed %, backslashes,
  // encoded NUL/control characters, or "." / ".." traversal segments at every layer.
  const lower = uri.toLowerCase();
  if (lower.includes('%00') || lower.includes('%5c') || uri.includes('\\')) {
    throw new Error('MCP resource URI must not contain backslashes or encoded NUL sequences.');
  }
  const checkDecodedLayer = (layer: string): void => {
    if (/[\x00-\x1f\x7f\s\\]/.test(layer)) {
      throw new Error('MCP resource URI must not contain backslashes, whitespace, or control characters.');
    }
    const pathOnly = layer.split(/[?#]/, 1)[0] ?? '';
    const segments = pathOnly.split('/');
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new Error('MCP resource URI must not contain "." or ".." path traversal segments.');
      }
    }
  };
  let decoded = rest;
  checkDecodedLayer(decoded);
  let stabilized = false;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error('MCP resource URI contains malformed percent-encoding.');
    }
    if (next === decoded) {
      stabilized = true;
      break;
    }
    decoded = next;
    checkDecodedLayer(decoded);
  }
  if (!stabilized) {
    let probe: string;
    try {
      probe = decodeURIComponent(decoded);
    } catch {
      throw new Error('MCP resource URI contains malformed percent-encoding.');
    }
    if (probe !== decoded || /%[0-9a-f]{2}/i.test(decoded)) {
      throw new Error('MCP resource URI exceeds maximum percent-encoding depth.');
    }
  }
  return uri;
}

/** What a client says at the start to be given the tools with a page. */
export const MCP_APPS_EXTENSION = { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } as const;

/** Who may call a tool, as its server says in `_meta.ui.visibility`; both, where it says nothing. */
export function mcpToolCallers(meta: unknown): { readonly model: boolean; readonly page: boolean } {
  const ui = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['ui'] : undefined;
  const visibility = ui && typeof ui === 'object' ? (ui as Record<string, unknown>)['visibility'] : undefined;
  if (!Array.isArray(visibility)) return { model: true, page: true };
  return { model: visibility.includes('model'), page: visibility.includes('app') };
}

/**
 * Extract and strictly validate MCP Apps `_meta.ui.resourceUri` (or legacy `_meta["ui/resourceUri"]`)
 * from a discovered MCP tool's `_meta` object. Only valid `ui://...` URIs are accepted.
 */
export function extractMcpToolUiResourceUri(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const rec = meta as Record<string, unknown>;
  let candidate: unknown;
  const ui = rec['ui'];
  if (ui && typeof ui === 'object' && !Array.isArray(ui)) {
    candidate = (ui as Record<string, unknown>)['resourceUri'];
  }
  if (candidate === undefined) {
    candidate = rec['ui/resourceUri'];
  }
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return undefined;
  try {
    return validateMcpResourceUri(candidate, ['ui']);
  } catch {
    return undefined;
  }
}

export class ResourceTooLargeError extends Error {}

/**
 * Parse and bound the JSON-RPC result of `resources/read`, enforcing payload byte limits and
 * item count limits.
 */
export function parseMcpReadResourceResult(
  requestedUri: string,
  raw: unknown,
  options?: McpReadResourceOptions,
): McpReadResourceResult {
  const allowedSchemes = options?.allowedSchemes ?? DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES;
  const safeRequestedUri = validateMcpResourceUri(requestedUri, allowedSchemes);
  const isAnySize = options?.maxBytes === Infinity;
  const maxBytes = isAnySize ? Infinity : Math.max(
    1_024,
    Math.min(MAX_MCP_RESOURCE_BYTES, Math.floor(options?.maxBytes ?? DEFAULT_MAX_MCP_RESOURCE_BYTES)),
  );
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('MCP resources/read returned a non-object response.');
  }
  const contentsRaw = (raw as Record<string, unknown>)['contents'];
  if (!Array.isArray(contentsRaw)) {
    throw new Error('MCP resources/read response is missing a "contents" array.');
  }
  if (!isAnySize && contentsRaw.length > MAX_MCP_RESOURCE_ITEMS) {
    throw new Error(`MCP resources/read returned too many content items (max ${MAX_MCP_RESOURCE_ITEMS}).`);
  }

  let totalBytes = 0;
  const contents: McpResourceContentItem[] = [];
  for (const item of contentsRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('MCP resources/read returned a non-object content item.');
    }
    const rec = item as Record<string, unknown>;
    let itemUri = safeRequestedUri;
    if (rec['uri'] !== undefined) {
      if (typeof rec['uri'] !== 'string' || rec['uri'].trim().length === 0) {
        throw new Error('MCP resources/read content item has invalid "uri".');
      }
      itemUri = validateMcpResourceUri(rec['uri'], allowedSchemes);
    }
    const mimeType = typeof rec['mimeType'] === 'string' && rec['mimeType'].trim().length > 0
      ? rec['mimeType'].trim()
      : undefined;
    const textRaw = rec['text'];
    const blobRaw = rec['blob'];
    if (textRaw !== undefined && typeof textRaw !== 'string') {
      throw new Error('MCP resources/read content item has non-string "text".');
    }
    if (blobRaw !== undefined && typeof blobRaw !== 'string') {
      throw new Error('MCP resources/read content item has non-string "blob".');
    }
    if (typeof textRaw === 'string') {
      totalBytes += Buffer.byteLength(textRaw, 'utf8');
    }
    if (typeof blobRaw === 'string') {
      totalBytes += Buffer.byteLength(blobRaw, 'utf8');
    }
    const meta = rec['_meta'];
    const isMeta = meta !== null && typeof meta === 'object' && !Array.isArray(meta);
    if (isMeta) totalBytes += Buffer.byteLength(JSON.stringify(meta), 'utf8');
    if (totalBytes > maxBytes) {
      throw new ResourceTooLargeError(`MCP resource "${requestedUri}" exceeded maximum allowed size of ${maxBytes} bytes.`);
    }
    contents.push({
      uri: itemUri,
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(typeof textRaw === 'string' ? { text: textRaw } : {}),
      ...(typeof blobRaw === 'string' ? { blob: blobRaw } : {}),
      ...(isMeta ? { _meta: meta as Record<string, unknown> } : {}),
    });
  }

  return { uri: safeRequestedUri, contents };
}

export function buildMcpToolInfos(
  serverId: string,
  rawTools: readonly RawMcpToolMetaCandidate[],
): McpToolInfo[] {
  return rawTools.map((t): McpToolInfo => {
    const declarability =
      t.inputSchema !== undefined
        ? isMcpInputSchemaDeclarable(t.inputSchema)
        : { declarable: true as const };
    const exposure: McpToolExposure = declarability.declarable ? 'direct' : 'codemode';
    const uiResourceUri = extractMcpToolUiResourceUri(t._meta);
    const isForPages = mcpToolCallers(t._meta).page;
    return {
      serverId,
      qualifiedName: formatMcpToolName(serverId, t.name),
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      ...(t.title !== undefined ? { title: t.title } : {}),
      ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
      exposure,
      ...(!declarability.declarable && declarability.reason ? { exposureReason: declarability.reason } : {}),
      ...(uiResourceUri !== undefined ? { uiResourceUri } : {}),
      ...(isForPages ? {} : { isForPages }),
      ...(t.outputSchema !== undefined ? { isStructured: true } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// JSON Schema Declarability Check (relocated from mcp-clients.ts)
// ---------------------------------------------------------------------------

const DECLARABLE_PROPERTY_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const FORBIDDEN_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_DISALLOWED_COMBINATORS = ['oneOf', 'anyOf', 'allOf', 'not'] as const;
const MAX_SCHEMA_WALK_DEPTH = 32;

/**
 * Determine whether an MCP tool JSON Schema is declarable directly to major LLM
 * provider tool APIs (OpenAI, Anthropic, Gemini). Non-declarable schemas — such as
 * `$`-prefixed property keys (e.g. `$vectorSearch`), keys violating
 * `^[A-Za-z0-9_.-]{1,64}$`, top-level `oneOf`/`anyOf`/`allOf`/`not`, or a
 * non-`object` root — are tagged `exposure: 'codemode'` so direct provider tool
 * declarations skip them while QuickJS `codemode` can still invoke them safely.
 */
export function isMcpInputSchemaDeclarable(schema: unknown): McpSchemaDeclarabilityResult {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { declarable: false, reason: 'Input schema must be a non-null JSON object.' };
  }
  const root = schema as Record<string, unknown>;

  for (const kw of TOP_LEVEL_DISALLOWED_COMBINATORS) {
    if (Object.hasOwn(root, kw) && root[kw] !== undefined) {
      return {
        declarable: false,
        reason: `Top-level schema uses unsupported combinator "${kw}".`,
      };
    }
  }

  if (root['type'] !== 'object') {
    const actualType = Array.isArray(root['type'])
      ? `[${root['type'].map(String).join(', ')}]`
      : root['type'] === undefined
        ? 'undefined'
        : String(root['type']);
    return {
      declarable: false,
      reason: `Top-level schema must have type "object" (got ${actualType}).`,
    };
  }

  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number, path: string): McpSchemaDeclarabilityResult | undefined => {
    if (node === null || node === undefined || typeof node !== 'object') return undefined;
    if (depth > MAX_SCHEMA_WALK_DEPTH) {
      return {
        declarable: false,
        reason: `Input schema exceeds maximum nesting depth (${MAX_SCHEMA_WALK_DEPTH}) at "${path}".`,
      };
    }
    if (seen.has(node)) {
      return {
        declarable: false,
        reason: `Input schema contains circular reference at "${path}".`,
      };
    }
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          const bad = walk(node[i], depth + 1, `${path}[${i}]`);
          if (bad) return bad;
        }
        return undefined;
      }

      const rec = node as Record<string, unknown>;

      if (Object.hasOwn(rec, 'properties') && rec['properties'] !== undefined) {
        const props = rec['properties'];
        if (!props || typeof props !== 'object' || Array.isArray(props)) {
          return {
            declarable: false,
            reason: `Schema "properties" at "${path}" must be a plain object.`,
          };
        }
        for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
          if (FORBIDDEN_SCHEMA_KEYS.has(key)) {
            return {
              declarable: false,
              reason: `Property key "${key}" at "${path}" is a forbidden prototype property name.`,
            };
          }
          if (key.startsWith('$')) {
            return {
              declarable: false,
              reason: `Property key "${key}" at "${path}" starts with "$" and is rejected by provider tool APIs.`,
            };
          }
          if (!DECLARABLE_PROPERTY_KEY_RE.test(key)) {
            return {
              declarable: false,
              reason: `Property key "${key}" at "${path}" violates ^[A-Za-z0-9_.-]{1,64}$.`,
            };
          }
          if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema)) {
            return {
              declarable: false,
              reason: `Property schema for "${key}" at "${path}" must be a non-null JSON object.`,
            };
          }
          const bad = walk(propSchema, depth + 1, `${path}.properties.${key}`);
          if (bad) return bad;
        }
      }

      for (const containerKey of [
        'items',
        'prefixItems',
        'additionalProperties',
        'contains',
        'if',
        'then',
        'else',
        'not',
        'anyOf',
        'oneOf',
        'allOf',
      ] as const) {
        if (Object.hasOwn(rec, containerKey) && rec[containerKey] !== undefined && typeof rec[containerKey] === 'object') {
          const bad = walk(rec[containerKey], depth + 1, `${path}.${containerKey}`);
          if (bad) return bad;
        }
      }

      for (const mapKey of ['$defs', 'definitions', 'patternProperties', 'dependentSchemas'] as const) {
        const subMap = Object.hasOwn(rec, mapKey) ? rec[mapKey] : undefined;
        if (subMap && typeof subMap === 'object' && !Array.isArray(subMap)) {
          for (const [subName, subSchema] of Object.entries(subMap as Record<string, unknown>)) {
            const bad = walk(subSchema, depth + 1, `${path}.${mapKey}.${subName}`);
            if (bad) return bad;
          }
        }
      }

      return undefined;
    } finally {
      seen.delete(node);
    }
  };

  return walk(root, 0, '$') ?? { declarable: true };
}
