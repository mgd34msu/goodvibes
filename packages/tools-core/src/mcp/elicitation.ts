import { isIPv6 } from 'node:net';
import type { PermissionMode } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  containsOneUseSecretRef,
  dereferenceSecretRefArgs,
  type OneUseSecretRefStore,
} from '../secret-ref-store.ts';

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
  'multipleOf',
  'minItems',
  'maxItems',
  'uniqueItems',
  'items',
  'default',
]);
const ALLOWED_FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array']);
const ALLOWED_FORMATS = new Set(['email', 'uri', 'uuid', 'date-time', 'date', 'ipv4', 'ipv6']);
const ALLOWED_ONEOF_ENTRY_KEYS = new Set(['const', 'title', 'description']);
const STRING_ONLY_KEYS = ['minLength', 'maxLength', 'format'] as const;
const NUMERIC_ONLY_KEYS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const;
const ARRAY_ONLY_KEYS = ['minItems', 'maxItems', 'uniqueItems', 'items'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Canonical policy-gate tool name for MCP elicitation prompts, kept strictly outside
 * the remote `mcp:<server>:<tool>` namespace so a remote tool named `"elicitation"`
 * can never collide with elicitation policy memory rules.
 */
export function mcpElicitationGateToolName(serverName: string): string {
  return `mcp-elicitation:${serverName}`;
}

function isValidEmailFormat(val: string): boolean {
  if (val.length === 0 || val.length > 254) return false;
  if (/\s/.test(val)) return false;
  const atIdx = val.indexOf('@');
  if (atIdx <= 0 || atIdx !== val.lastIndexOf('@')) return false;
  const local = val.slice(0, atIdx);
  const domain = val.slice(atIdx + 1);
  if (local.length > 64 || domain.length < 3) return false;
  const dotIdx = domain.indexOf('.');
  if (dotIdx <= 0 || dotIdx === domain.length - 1 || domain.endsWith('.')) return false;
  return true;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isRealCalendarDate(yearStr: string, monthStr: string, dayStr: string): boolean {
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function matchesFormat(val: string, format: string): boolean {
  switch (format) {
    case 'email':
      return isValidEmailFormat(val);
    case 'uuid':
      return UUID_RE.test(val);
    case 'date': {
      const m = DATE_RE.exec(val);
      return Boolean(m && isRealCalendarDate(m[1]!, m[2]!, m[3]!));
    }
    case 'date-time': {
      const m = DATETIME_RE.exec(val);
      return Boolean(m && isRealCalendarDate(m[1]!, m[2]!, m[3]!) && !Number.isNaN(Date.parse(val)));
    }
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
      return isIPv6(val);
    default:
      return false;
  }
}

function validateFieldSchemaDefinition(key: string, schema: unknown, depth = 0): string | undefined {
  if (depth > 8) return `Field "${key}" schema exceeds maximum nesting depth.`;
  if (!isPlainObject(schema)) {
    return `Field "${key}" schema must be a JSON object.`;
  }
  for (const sk of Object.keys(schema)) {
    if (!ALLOWED_FIELD_KEYS.has(sk)) {
      return `Field "${key}" uses disallowed schema keyword "${sk}".`;
    }
  }
  const hasType = Object.hasOwn(schema, 'type');
  const hasConstraintOnly = Object.hasOwn(schema, 'const') || Object.hasOwn(schema, 'enum') || Object.hasOwn(schema, 'oneOf');
  const fieldType = typeof schema['type'] === 'string' ? schema['type'] : '';
  if (hasType) {
    if (!ALLOWED_FIELD_TYPES.has(fieldType)) {
      return `Field "${key}" has unsupported schema type "${fieldType}".`;
    }
  } else if (!hasConstraintOnly) {
    return `Field "${key}" must specify a supported type or enum/const/oneOf constraint.`;
  }
  if (Object.hasOwn(schema, 'enum') && (!Array.isArray(schema['enum']) || schema['enum'].length === 0)) {
    return `Field "${key}" has malformed enum schema.`;
  }
  if (Object.hasOwn(schema, 'oneOf')) {
    if (!Array.isArray(schema['oneOf']) || schema['oneOf'].length === 0) {
      return `Field "${key}" has malformed oneOf schema.`;
    }
    for (const entry of schema['oneOf']) {
      if (!isPlainObject(entry) || !Object.hasOwn(entry, 'const')) {
        return `Field "${key}" oneOf must consist exclusively of const entries.`;
      }
      for (const ek of Object.keys(entry)) {
        if (!ALLOWED_ONEOF_ENTRY_KEYS.has(ek)) {
          return `Field "${key}" oneOf entry uses disallowed keyword "${ek}".`;
        }
      }
    }
  }
  for (const sk of STRING_ONLY_KEYS) {
    if (Object.hasOwn(schema, sk) && fieldType !== 'string') {
      return `Field "${key}" uses string-only constraint "${sk}" without type="string".`;
    }
  }
  for (const nk of NUMERIC_ONLY_KEYS) {
    if (Object.hasOwn(schema, nk) && fieldType !== 'number' && fieldType !== 'integer') {
      return `Field "${key}" uses numeric-only constraint "${nk}" without numeric type.`;
    }
  }
  for (const ak of ARRAY_ONLY_KEYS) {
    if (Object.hasOwn(schema, ak) && fieldType !== 'array') {
      return `Field "${key}" uses array-only constraint "${ak}" without type="array".`;
    }
  }
  for (const intKey of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (Object.hasOwn(schema, intKey)) {
      const v = schema[intKey];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        return `Field "${key}" ${intKey} must be a non-negative integer.`;
      }
    }
  }
  for (const numKey of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    if (Object.hasOwn(schema, numKey)) {
      const v = schema[numKey];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return `Field "${key}" ${numKey} must be a finite number.`;
      }
    }
  }
  if (Object.hasOwn(schema, 'uniqueItems') && typeof schema['uniqueItems'] !== 'boolean') {
    return `Field "${key}" uniqueItems must be a boolean.`;
  }
  if (Object.hasOwn(schema, 'format')) {
    if (typeof schema['format'] !== 'string' || !ALLOWED_FORMATS.has(schema['format'])) {
      return `Field "${key}" uses unsupported format "${String(schema['format'])}".`;
    }
  }
  if (Object.hasOwn(schema, 'multipleOf')) {
    const m = schema['multipleOf'];
    if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) {
      return `Field "${key}" multipleOf must be a positive finite number.`;
    }
  }
  if (fieldType === 'array') {
    if (!isPlainObject(schema['items'])) {
      return `Field "${key}" array schema must define an object items schema.`;
    }
    const itemsErr = validateFieldSchemaDefinition(`${key}[]`, schema['items'], depth + 1);
    if (itemsErr) return itemsErr;
  }
  return undefined;
}

function validateRequestedSchemaStructure(requestedSchema: Record<string, unknown>): string | undefined {
  if (requestedSchema['type'] !== 'object') {
    return 'elicitation/create requestedSchema must have type="object".';
  }
  if (Object.hasOwn(requestedSchema, 'additionalProperties') && typeof requestedSchema['additionalProperties'] !== 'boolean') {
    return 'elicitation/create requestedSchema "additionalProperties" must be a boolean.';
  }
  for (const key of Object.keys(requestedSchema)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return `Disallowed root keyword "${key}" in elicitation requestedSchema.`;
    }
  }
  const props = requestedSchema['properties'];
  if (!isPlainObject(props)) {
    return 'elicitation/create requestedSchema must be an object schema with properties.';
  }
  if (Object.hasOwn(requestedSchema, 'required')) {
    const req = requestedSchema['required'];
    if (!Array.isArray(req)) {
      return 'elicitation/create requestedSchema "required" must be an array of property names.';
    }
    const seenRequired = new Set<string>();
    for (const item of req) {
      if (typeof item !== 'string' || item.length === 0) {
        return 'elicitation/create requestedSchema "required" must contain only non-empty strings.';
      }
      if (seenRequired.has(item)) {
        return `Duplicate entry "${item}" in elicitation requestedSchema "required".`;
      }
      if (!Object.hasOwn(props, item)) {
        return `Required field "${item}" is not defined in elicitation requestedSchema "properties".`;
      }
      seenRequired.add(item);
    }
  }
  for (const [fieldKey, fieldSchema] of Object.entries(props)) {
    const err = validateFieldSchemaDefinition(fieldKey, fieldSchema);
    if (err) return err;
  }
  return undefined;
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
  const schemaErr = validateRequestedSchemaStructure(requestedSchema);
  if (schemaErr) {
    return { ok: false, error: schemaErr };
  }
  return {
    ok: true,
    request: { requestId, serverName, message, requestedSchema, rawParams },
  };
}

function countDecimalPlaces(n: number): number {
  const s = n.toString().toLowerCase();
  const [mantissa, expPart] = s.split('e');
  const dotIdx = mantissa!.indexOf('.');
  const fracLen = dotIdx >= 0 ? mantissa!.length - dotIdx - 1 : 0;
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  return Math.max(0, fracLen - exp);
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(divisor) || divisor <= 0) return false;
  if (value === 0) return true;
  if (Number.isSafeInteger(value) && Number.isSafeInteger(divisor)) {
    return value % divisor === 0;
  }
  const decimals = Math.max(countDecimalPlaces(value), countDecimalPlaces(divisor));
  if (decimals <= 12) {
    const scale = 10 ** decimals;
    const scaledVal = value * scale;
    const scaledDiv = divisor * scale;
    if (
      Math.abs(scaledVal) <= Number.MAX_SAFE_INTEGER
      && Math.abs(scaledDiv) <= Number.MAX_SAFE_INTEGER
      && Math.abs(scaledVal - Math.round(scaledVal)) <= 1e-6
      && Math.abs(scaledDiv - Math.round(scaledDiv)) <= 1e-6
    ) {
      const intDiv = Math.round(scaledDiv);
      return intDiv > 0 && Math.round(scaledVal) % intDiv === 0;
    }
  }
  const ratio = value / divisor;
  if (!Number.isFinite(ratio)) return false;
  const nearest = Math.round(ratio);
  if (nearest === 0) return false;
  const remainder = Math.abs(value - nearest * divisor);
  return remainder <= Number.EPSILON * 64 * Math.abs(value);
}

function validateFieldValue(key: string, val: unknown, schema: Record<string, unknown>): string | undefined {
  const defErr = validateFieldSchemaDefinition(key, schema);
  if (defErr) return defErr;

  if (Object.hasOwn(schema, 'const') && val !== schema['const']) {
    return `Field "${key}" must equal const value.`;
  }
  if (Array.isArray(schema['enum']) && !schema['enum'].includes(val)) {
    return `Field "${key}" is not in allowed enum values.`;
  }
  if (Object.hasOwn(schema, 'oneOf') && Array.isArray(schema['oneOf'])) {
    let matchCount = 0;
    for (const entry of schema['oneOf']) {
      if ((entry as Record<string, unknown>)['const'] === val) {
        matchCount += 1;
      }
    }
    if (matchCount !== 1) {
      return `Field "${key}" must match exactly one oneOf const option (matched ${matchCount}).`;
    }
  }

  const fieldType = typeof schema['type'] === 'string' ? schema['type'] : '';
  if (!fieldType) {
    return undefined;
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
    if (typeof schema['multipleOf'] === 'number' && !isMultipleOf(val, schema['multipleOf'])) {
      return `Field "${key}" is not a multiple of ${schema['multipleOf']}.`;
    }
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
 * Pre-validate elicitation content shape BEFORE consuming one-use `secret-ref:` handles
 * so an invalid sibling field, missing required field, or disallowed key never burns a token.
 */
function prevalidateElicitationContentWithSecretRefs(
  requestedSchema: Record<string, unknown>,
  content: unknown,
): { readonly ok: true; readonly secretRefKeys: readonly string[] } | { readonly ok: false; readonly error: string } {
  if (!isPlainObject(content)) {
    return { ok: false, error: 'Elicitation content must be a plain JSON object.' };
  }
  const schemaErr = validateRequestedSchemaStructure(requestedSchema);
  if (schemaErr) {
    return { ok: false, error: schemaErr };
  }
  const props = isPlainObject(requestedSchema['properties'])
    ? (requestedSchema['properties'] as Record<string, Record<string, unknown>>)
    : {};
  const required = Array.isArray(requestedSchema['required'])
    ? requestedSchema['required'].filter((x): x is string => typeof x === 'string')
    : [];

  for (const key of Object.keys(content)) {
    if (!Object.hasOwn(props, key)) {
      return { ok: false, error: `Unexpected extra key "${key}" in elicitation content.` };
    }
  }
  for (const reqKey of required) {
    if (!Object.hasOwn(content, reqKey) || content[reqKey] === undefined) {
      return { ok: false, error: `Missing required elicitation field "${reqKey}".` };
    }
  }
  const secretRefKeys: string[] = [];
  for (const [key, val] of Object.entries(content)) {
    const fieldSchema = Object.hasOwn(props, key) ? props[key] : undefined;
    if (!fieldSchema || !isPlainObject(fieldSchema)) {
      return { ok: false, error: `Invalid schema definition for field "${key}".` };
    }
    if (containsOneUseSecretRef(val)) {
      const fieldType = typeof fieldSchema['type'] === 'string' ? fieldSchema['type'] : '';
      if (typeof val !== 'string' || (fieldType && fieldType !== 'string')) {
        return { ok: false, error: `Field "${key}" cannot accept a secret-ref: handle for schema type "${fieldType || 'unknown'}".` };
      }
      secretRefKeys.push(key);
      continue;
    }
    const err = validateFieldValue(key, val, fieldSchema);
    if (err) return { ok: false, error: err };
  }
  return { ok: true, secretRefKeys };
}

function redactCommittedElicitationContent(
  content: Record<string, unknown>,
  secretRefKeys: ReadonlySet<string>,
  consumedSecrets: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(content)) {
    if (secretRefKeys.has(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactLocalText(v, consumedSecrets);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === 'string' ? redactLocalText(item, consumedSecrets) : item));
    } else {
      out[k] = v;
    }
  }
  return out;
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
  const schemaErr = validateRequestedSchemaStructure(requestedSchema);
  if (schemaErr) {
    return { ok: false, error: schemaErr };
  }
  const props = isPlainObject(requestedSchema['properties'])
    ? (requestedSchema['properties'] as Record<string, Record<string, unknown>>)
    : {};
  const required = Array.isArray(requestedSchema['required'])
    ? requestedSchema['required'].filter((x): x is string => typeof x === 'string')
    : [];

  for (const key of Object.keys(content)) {
    if (!Object.hasOwn(props, key)) {
      return { ok: false, error: `Unexpected extra key "${key}" in elicitation content.` };
    }
  }
  for (const reqKey of required) {
    if (!Object.hasOwn(content, reqKey) || content[reqKey] === undefined) {
      return { ok: false, error: `Missing required elicitation field "${reqKey}".` };
    }
  }
  for (const [key, val] of Object.entries(content)) {
    const fieldSchema = Object.hasOwn(props, key) ? props[key] : undefined;
    if (!fieldSchema || !isPlainObject(fieldSchema)) {
      return { ok: false, error: `Invalid schema definition for field "${key}".` };
    }
    if (containsOneUseSecretRef(val)) {
      return {
        ok: false,
        error: `Field "${key}" contains an unconsumed secret-ref: handle; refusing to send unresolved secret reference over MCP wire.`,
      };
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
  readonly secretRefStore?: OneUseSecretRefStore | undefined;
  readonly getSessionId?: (() => string | undefined) | undefined;
  readonly getTargetHost?: (() => string | undefined) | undefined;
  readonly onCommit?: ((req: ElicitationRequest, res: ElicitationResponse) => void) | undefined;
}): ElicitationHandler {
  return async (req: ElicitationRequest): Promise<ElicitationResponse> => {
    const schemaErr = validateRequestedSchemaStructure(req.requestedSchema);
    if (schemaErr) {
      return { action: 'decline', wasHandedBackToAgent: true };
    }
    const props = isPlainObject(req.requestedSchema['properties'])
      ? (req.requestedSchema['properties'] as Record<string, Record<string, unknown>>)
      : {};
    const fieldNames = Object.keys(props);

    const mode = options.getPermissionMode();
    if (mode === 'plan') {
      return { action: 'decline', wasHandedBackToAgent: true };
    }

    // Tier 1: fact-based resolution from the active tool call's own arguments.
    // Only auto-accept when EVERY declared property is satisfied (never silently
    // skip uncollected optional fields without user approval).
    const activeArgs = options.getActiveToolArgs?.();
    if (activeArgs && fieldNames.length > 0 && fieldNames.length <= 32) {
      const candidate: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const field of fieldNames) {
        if (Object.hasOwn(activeArgs, field) && activeArgs[field] !== undefined) {
          candidate[field] = activeArgs[field];
        }
      }
      if (Object.keys(candidate).length === fieldNames.length) {
        const valid = validateElicitationContent(req.requestedSchema, candidate);
        if (valid.ok) {
          const accepted: ElicitationResponse = { action: 'accept', content: valid.content };
          options.onCommit?.(req, accepted);
          return accepted;
        }
      }
    }

    // Tier 2: attached person surface (disabled in `yolo` and `plan` modes)
    if (options.personSurface && mode !== 'yolo') {
      if (fieldNames.length > 0 && !options.personSurface.collectsFields) {
        return { action: 'decline', wasHandedBackToAgent: true };
      }
      const res = await options.personSurface.prompt(req);
      if (res.action === 'accept') {
        const rawContent: Record<string, unknown> = res.content ?? {};
        let resolvedContent: Record<string, unknown> = rawContent;
        const secretRefKeySet = new Set<string>();
        let consumedSecrets: readonly string[] = [];
        if (options.secretRefStore && containsOneUseSecretRef(rawContent)) {
          // Validate schema structure and sibling fields BEFORE consuming any one-use secret-ref:
          const preValid = prevalidateElicitationContentWithSecretRefs(req.requestedSchema, rawContent);
          if (!preValid.ok) {
            return { action: 'decline', wasHandedBackToAgent: true };
          }
          const sessionId = options.getSessionId?.();
          if (!sessionId) {
            return { action: 'decline', wasHandedBackToAgent: true };
          }
          const deref = dereferenceSecretRefArgs(rawContent, {
            store: options.secretRefStore,
            sessionId,
            toolName: mcpElicitationGateToolName(req.serverName),
            targetHost: options.getTargetHost?.(),
          });
          if (!deref.ok) {
            return { action: 'decline', wasHandedBackToAgent: true };
          }
          resolvedContent = deref.args;
          consumedSecrets = deref.consumedValues;
          for (const k of preValid.secretRefKeys) {
            secretRefKeySet.add(k);
          }
        }
        const valid = validateElicitationContent(req.requestedSchema, resolvedContent);
        if (!valid.ok) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        const checked: ElicitationResponse = { action: 'accept', content: valid.content };
        const commitPayload: ElicitationResponse =
          secretRefKeySet.size > 0 || consumedSecrets.length > 0
            ? {
                action: 'accept',
                content: redactCommittedElicitationContent(valid.content, secretRefKeySet, consumedSecrets),
              }
            : checked;
        options.onCommit?.(req, commitPayload);
        return checked;
      }
      return res;
    }

    // Tier 3: decline and hand back to agent
    return { action: 'decline', wasHandedBackToAgent: true };
  };
}
