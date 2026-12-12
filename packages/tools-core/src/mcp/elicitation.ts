import type { PermissionMode } from '@goodvibes/contracts';

/**
 * MCP Elicitation (`elicitation/create`) strict JSON-Schema content validator and 3-tier
 * autonomous / person / decline resolver, lifted from `main@0793f5bee:platform/mcp/elicitation*.ts`.
 */

export interface ElicitationRequest {
  readonly requestId: string | number;
  readonly serverName: string;
  readonly message: string;
  readonly requestedSchema: Record<string, unknown>;
  readonly rawParams: Record<string, unknown>;
}

export interface ElicitationResponse {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Record<string, unknown> | undefined;
  readonly wasHandedBackToAgent?: boolean | undefined;
}

export type ElicitationHandler = (req: ElicitationRequest) => Promise<ElicitationResponse>;

const ALLOWED_ROOT_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', 'title', 'description', '$schema']);
const ALLOWED_FIELD_KEYS = new Set([
  'type',
  'title',
  'description',
  'enum',
  'enumNames',
  'const',
  'oneOf',
  'format',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'uniqueItems',
  'items',
  'default',
]);
const ALLOWED_FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array']);
const ALLOWED_FORMATS = new Set(['email', 'uri', 'uuid', 'date-time', 'date', 'ipv4', 'ipv6']);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function matchesFormat(val: string, format: string): boolean {
  switch (format) {
    case 'email':
      return EMAIL_RE.test(val);
    case 'uuid':
      return UUID_RE.test(val);
    case 'date':
      return DATE_RE.test(val);
    case 'date-time':
      return DATETIME_RE.test(val) && !Number.isNaN(Date.parse(val));
    case 'uri':
      try {
        new URL(val);
        return true;
      } catch {
        return false;
      }
    case 'ipv4':
      return IPV4_RE.test(val);
    case 'ipv6':
      return val.includes(':') && /^[0-9a-fA-F:.]+$/.test(val);
    default:
      return false;
  }
}

export function parseElicitationParams(
  requestId: string | number,
  serverName: string,
  rawParams: unknown,
): { readonly ok: true; readonly request: ElicitationRequest } | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(rawParams)) {
    return { ok: false, error: 'elicitation/create params must be a JSON object.' };
  }
  const message = typeof rawParams['message'] === 'string' ? rawParams['message'].trim() : '';
  const requestedSchema = rawParams['requestedSchema'];
  if (!message) {
    return { ok: false, error: 'elicitation/create params missing non-empty message.' };
  }
  if (!isPlainObject(requestedSchema) || requestedSchema['type'] !== 'object' || !isPlainObject(requestedSchema['properties'])) {
    return { ok: false, error: 'elicitation/create requestedSchema must be an object schema with properties.' };
  }
  for (const key of Object.keys(requestedSchema)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return { ok: false, error: `Disallowed root keyword "${key}" in elicitation requestedSchema.` };
    }
  }
  return {
    ok: true,
    request: { requestId, serverName, message, requestedSchema, rawParams },
  };
}

function validateFieldValue(key: string, val: unknown, schema: Record<string, unknown>): string | undefined {
  for (const sk of Object.keys(schema)) {
    if (!ALLOWED_FIELD_KEYS.has(sk)) {
      return `Field "${key}" uses disallowed schema keyword "${sk}".`;
    }
  }
  const fieldType = typeof schema['type'] === 'string' ? schema['type'] : '';
  if (!ALLOWED_FIELD_TYPES.has(fieldType)) {
    return `Field "${key}" has unsupported schema type "${fieldType}".`;
  }
  if ('const' in schema && val !== schema['const']) {
    return `Field "${key}" must equal const value.`;
  }
  if (Array.isArray(schema['enum']) && !schema['enum'].includes(val)) {
    return `Field "${key}" is not in allowed enum values.`;
  }
  if ('oneOf' in schema) {
    if (!Array.isArray(schema['oneOf']) || schema['oneOf'].length === 0) {
      return `Field "${key}" has malformed oneOf schema.`;
    }
    const allowedConsts = schema['oneOf']
      .filter((entry): entry is Record<string, unknown> => isPlainObject(entry) && 'const' in entry)
      .map((entry) => entry['const']);
    if (allowedConsts.length !== schema['oneOf'].length) {
      return `Field "${key}" oneOf must consist exclusively of const entries.`;
    }
    if (!allowedConsts.includes(val)) {
      return `Field "${key}" does not match any oneOf const option.`;
    }
  }

  if (fieldType === 'string') {
    if (typeof val !== 'string') return `Field "${key}" must be a string (no coercion).`;
    // Unicode code-point length per JSON Schema
    const cpLen = [...val].length;
    if (typeof schema['minLength'] === 'number' && cpLen < schema['minLength']) {
      return `Field "${key}" shorter than minLength ${schema['minLength']}.`;
    }
    if (typeof schema['maxLength'] === 'number' && cpLen > schema['maxLength']) {
      return `Field "${key}" longer than maxLength ${schema['maxLength']}.`;
    }
    if (typeof schema['format'] === 'string') {
      if (!ALLOWED_FORMATS.has(schema['format'])) return `Field "${key}" uses unsupported format "${schema['format']}".`;
      if (!matchesFormat(val, schema['format'])) return `Field "${key}" does not match format "${schema['format']}".`;
    }
    return undefined;
  }

  if (fieldType === 'number' || fieldType === 'integer') {
    if (typeof val !== 'number' || !Number.isFinite(val)) return `Field "${key}" must be a finite number.`;
    if (fieldType === 'integer' && !Number.isInteger(val)) return `Field "${key}" must be an integer.`;
    if (typeof schema['minimum'] === 'number' && val < schema['minimum']) return `Field "${key}" below minimum.`;
    if (typeof schema['maximum'] === 'number' && val > schema['maximum']) return `Field "${key}" above maximum.`;
    if (typeof schema['exclusiveMinimum'] === 'number' && val <= schema['exclusiveMinimum']) return `Field "${key}" below exclusiveMinimum.`;
    if (typeof schema['exclusiveMaximum'] === 'number' && val >= schema['exclusiveMaximum']) return `Field "${key}" above exclusiveMaximum.`;
    return undefined;
  }

  if (fieldType === 'boolean') {
    if (typeof val !== 'boolean') return `Field "${key}" must be a boolean.`;
    return undefined;
  }

  if (fieldType === 'array') {
    if (!Array.isArray(val)) return `Field "${key}" must be an array.`;
    if (typeof schema['minItems'] === 'number' && val.length < schema['minItems']) return `Field "${key}" has fewer than minItems.`;
    if (typeof schema['maxItems'] === 'number' && val.length > schema['maxItems']) return `Field "${key}" has more than maxItems.`;
    if (schema['uniqueItems'] === true) {
      const seen = new Set(val.map((item) => JSON.stringify(item)));
      if (seen.size !== val.length) return `Field "${key}" requires uniqueItems.`;
    }
    if (!isPlainObject(schema['items'])) {
      return `Field "${key}" array schema must define an object items schema.`;
    }
    for (let i = 0; i < val.length; i += 1) {
      const err = validateFieldValue(`${key}[${i}]`, val[i], schema['items']);
      if (err) return err;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Strict structural validator for MCP elicitation response `content` (zero defaults, zero coercion, zero extra keys).
 */
export function validateElicitationContent(
  requestedSchema: Record<string, unknown>,
  content: unknown,
): { readonly ok: true; readonly content: Record<string, unknown> } | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(content)) {
    return { ok: false, error: 'Elicitation content must be a plain JSON object.' };
  }
  const props = isPlainObject(requestedSchema['properties'])
    ? (requestedSchema['properties'] as Record<string, Record<string, unknown>>)
    : {};
  const required = Array.isArray(requestedSchema['required'])
    ? requestedSchema['required'].filter((x): x is string => typeof x === 'string')
    : [];

  for (const key of Object.keys(content)) {
    if (!(key in props)) {
      return { ok: false, error: `Unexpected extra key "${key}" in elicitation content.` };
    }
  }
  for (const reqKey of required) {
    if (!(reqKey in content) || content[reqKey] === undefined) {
      return { ok: false, error: `Missing required elicitation field "${reqKey}".` };
    }
  }
  for (const [key, val] of Object.entries(content)) {
    const fieldSchema = props[key];
    if (!fieldSchema || !isPlainObject(fieldSchema)) {
      return { ok: false, error: `Invalid schema definition for field "${key}".` };
    }
    const err = validateFieldValue(key, val, fieldSchema);
    if (err) return { ok: false, error: err };
  }
  return { ok: true, content };
}

export interface PersonElicitationSurface {
  readonly collectsFields: boolean;
  prompt(req: ElicitationRequest): Promise<ElicitationResponse>;
}

/**
 * Create the 3-tier MCP elicitation handler:
 * 1. Fact-based resolution from the active tool call's own arguments (validated strictly against `requestedSchema`).
 * 2. Attached person surface (disabled in `yolo` and `plan` modes; approve-only surfaces decline form-with-fields and hand back to agent).
 * 3. Fallback `{ action: 'decline', wasHandedBackToAgent: true }`.
 */
export function createMcpAutonomousElicitationHandler(options: {
  readonly getPermissionMode: () => PermissionMode;
  readonly getActiveToolArgs?: (() => Record<string, unknown> | undefined) | undefined;
  readonly personSurface?: PersonElicitationSurface | undefined;
  readonly onCommit?: ((req: ElicitationRequest, res: ElicitationResponse) => void) | undefined;
}): ElicitationHandler {
  return async (req: ElicitationRequest): Promise<ElicitationResponse> => {
    const props = isPlainObject(req.requestedSchema['properties'])
      ? (req.requestedSchema['properties'] as Record<string, Record<string, unknown>>)
      : {};
    const fieldNames = Object.keys(props);

    // Tier 1: fact-based resolution from the active tool call's own arguments
    const activeArgs = options.getActiveToolArgs?.();
    if (activeArgs && fieldNames.length > 0 && fieldNames.length <= 32) {
      const candidate: Record<string, unknown> = {};
      for (const field of fieldNames) {
        if (field in activeArgs && activeArgs[field] !== undefined) {
          candidate[field] = activeArgs[field];
        }
      }
      if (Object.keys(candidate).length > 0) {
        const valid = validateElicitationContent(req.requestedSchema, candidate);
        if (valid.ok) {
          const accepted: ElicitationResponse = { action: 'accept', content: valid.content };
          options.onCommit?.(req, accepted);
          return accepted;
        }
      }
    }

    // Tier 2: attached person surface (disabled in `yolo` and `plan` modes)
    const mode = options.getPermissionMode();
    if (options.personSurface && mode !== 'yolo' && mode !== 'plan') {
      if (fieldNames.length > 0 && !options.personSurface.collectsFields) {
        return { action: 'decline', wasHandedBackToAgent: true };
      }
      const res = await options.personSurface.prompt(req);
      if (res.action === 'accept') {
        const valid = validateElicitationContent(req.requestedSchema, res.content ?? {});
        if (!valid.ok) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        const checked: ElicitationResponse = { action: 'accept', content: valid.content };
        options.onCommit?.(req, checked);
        return checked;
      }
      return res;
    }

    // Tier 3: decline and hand back to agent
    return { action: 'decline', wasHandedBackToAgent: true };
  };
}
