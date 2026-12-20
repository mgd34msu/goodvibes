import { z } from 'zod';

export type JsonSchemaObject = Record<string, unknown>;

const FORBIDDEN_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ZOD_SCHEMA_DEPTH = 32;

interface ZodDefLike {
  readonly typeName?: string;
  readonly description?: string;
  readonly innerType?: z.ZodTypeAny;
  readonly schema?: z.ZodTypeAny;
  readonly in?: z.ZodTypeAny;
  readonly shape?: () => Record<string, z.ZodTypeAny>;
  readonly unknownKeys?: string;
  readonly catchall?: z.ZodTypeAny;
  readonly type?: z.ZodTypeAny;
  readonly valueType?: z.ZodTypeAny;
  readonly values?: readonly string[];
  readonly value?: unknown;
  readonly options?: readonly z.ZodTypeAny[];
  readonly checks?: ReadonlyArray<{ readonly kind: string; readonly value?: number }>;
}

function getDef(schema: z.ZodTypeAny): ZodDefLike {
  const rawDef: unknown = Reflect.get(schema, '_def');
  return rawDef && typeof rawDef === 'object' ? (rawDef as ZodDefLike) : {};
}

function isOptionalSchema(schema: z.ZodTypeAny): boolean {
  let cur: z.ZodTypeAny | undefined = schema;
  for (let i = 0; i < 16 && cur; i += 1) {
    const def = getDef(cur);
    if (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault') {
      return true;
    }
    if (
      (def.typeName === 'ZodNullable' || def.typeName === 'ZodCatch' || def.typeName === 'ZodReadonly')
      && def.innerType
    ) {
      cur = def.innerType;
    } else if (def.typeName === 'ZodEffects' && def.schema) {
      cur = def.schema;
    } else if (def.typeName === 'ZodBranded' && def.type) {
      cur = def.type;
    } else if (def.typeName === 'ZodPipeline' && def.in) {
      cur = def.in;
    } else {
      break;
    }
  }
  return false;
}

function unwrapSchemaWithDescription(schema: z.ZodTypeAny): {
  readonly inner: z.ZodTypeAny;
  readonly description: string | undefined;
} {
  let cur = schema;
  let description = getDef(cur).description;
  for (let i = 0; i < 16; i += 1) {
    const def = getDef(cur);
    if (description === undefined && def.description !== undefined) {
      description = def.description;
    }
    if (
      (def.typeName === 'ZodOptional'
        || def.typeName === 'ZodDefault'
        || def.typeName === 'ZodNullable'
        || def.typeName === 'ZodCatch'
        || def.typeName === 'ZodReadonly')
      && def.innerType
    ) {
      cur = def.innerType;
    } else if (def.typeName === 'ZodEffects' && def.schema) {
      cur = def.schema;
    } else if (def.typeName === 'ZodBranded' && def.type) {
      cur = def.type;
    } else if (def.typeName === 'ZodPipeline' && def.in) {
      cur = def.in;
    } else {
      break;
    }
  }
  const finalDesc = description ?? getDef(cur).description;
  return { inner: cur, description: finalDesc };
}

/**
 * Convert a Zod schema into a clean JSON Schema object suitable for OpenAI,
 * Anthropic, and MCP tool definitions.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny, depth = 0): JsonSchemaObject {
  if (depth > MAX_ZOD_SCHEMA_DEPTH) {
    return { type: 'object', additionalProperties: true };
  }
  const { inner: unwrapped, description } = unwrapSchemaWithDescription(schema);
  const def = getDef(unwrapped);
  const withDesc = (obj: JsonSchemaObject): JsonSchemaObject =>
    description ? { ...obj, description } : obj;

  switch (def.typeName) {
    case 'ZodObject': {
      const shape = def.shape ? def.shape() : {};
      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        if (FORBIDDEN_SCHEMA_KEYS.has(key)) continue;
        Object.defineProperty(properties, key, {
          value: zodToJsonSchema(fieldSchema, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        if (!isOptionalSchema(fieldSchema)) {
          required.push(key);
        }
      }
      let additionalProperties: boolean | JsonSchemaObject = false;
      if (def.unknownKeys === 'passthrough') {
        additionalProperties = true;
      } else if (def.catchall && getDef(def.catchall).typeName !== 'ZodNever') {
        additionalProperties = zodToJsonSchema(def.catchall, depth + 1);
      }
      return withDesc({
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties,
      });
    }
    case 'ZodString':
      return withDesc({ type: 'string' });
    case 'ZodNumber': {
      const isInt = def.checks?.some((c) => c.kind === 'int');
      return withDesc({ type: isInt ? 'integer' : 'number' });
    }
    case 'ZodBoolean':
      return withDesc({ type: 'boolean' });
    case 'ZodNull':
      return withDesc({ type: 'null' });
    case 'ZodArray':
      return withDesc({
        type: 'array',
        items: def.type ? zodToJsonSchema(def.type, depth + 1) : { type: 'string' },
      });
    case 'ZodEnum':
      return withDesc({
        type: 'string',
        enum: [...(def.values ?? [])],
      });
    case 'ZodLiteral':
      if (def.value === null) {
        return withDesc({ type: 'null' });
      }
      return withDesc({
        type: typeof def.value === 'number' ? 'number' : typeof def.value === 'boolean' ? 'boolean' : 'string',
        enum: [def.value],
      });
    case 'ZodRecord':
      return withDesc({
        type: 'object',
        additionalProperties: def.valueType ? zodToJsonSchema(def.valueType, depth + 1) : true,
      });
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      if (def.options && def.options.length > 0) {
        return withDesc({ anyOf: def.options.map((o) => zodToJsonSchema(o, depth + 1)) });
      }
      return withDesc({ type: 'string' });
    default:
      return withDesc({ type: 'object', additionalProperties: true });
  }
}

const GEMINI_TYPE_MAP = new Map<string, string>([
  ['object', 'OBJECT'],
  ['string', 'STRING'],
  ['integer', 'INTEGER'],
  ['number', 'NUMBER'],
  ['boolean', 'BOOLEAN'],
  ['array', 'ARRAY'],
]);

/**
 * Convert a standard JSON Schema into Gemini's uppercase `Schema` format
 * (`OBJECT`, `STRING`, `INTEGER`, `NUMBER`, `BOOLEAN`, `ARRAY`) without
 * unsupported `additionalProperties`, `anyOf`, or `oneOf` keywords.
 */
export function jsonSchemaToGeminiSchema(schema: JsonSchemaObject, depth = 0): JsonSchemaObject {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 32) {
    return { type: 'STRING' };
  }
  // Map JSON Schema `anyOf` / `oneOf` unions to their first non-null concrete branch for Gemini compatibility,
  // preserving outer `description` when present.
  const unionBranches = Array.isArray(schema['anyOf']) && schema['anyOf'].length > 0
    ? schema['anyOf']
    : Array.isArray(schema['oneOf']) && schema['oneOf'].length > 0
      ? schema['oneOf']
      : undefined;
  if (unionBranches) {
    const firstBranch = unionBranches.find(
      (b): b is JsonSchemaObject =>
        Boolean(b && typeof b === 'object' && !Array.isArray(b) && (b as JsonSchemaObject)['type'] !== 'null'),
    );
    const converted = firstBranch ? jsonSchemaToGeminiSchema(firstBranch, depth + 1) : { type: 'STRING' };
    if (typeof schema['description'] === 'string') {
      return { ...converted, description: schema['description'] };
    }
    return converted;
  }
  let rawType = 'object';
  if (typeof schema['type'] === 'string') {
    rawType = schema['type'].toLowerCase();
  } else if (Array.isArray(schema['type'])) {
    const firstNonNull = schema['type'].find(
      (t): t is string => typeof t === 'string' && t.toLowerCase() !== 'null',
    );
    rawType = firstNonNull ? firstNonNull.toLowerCase() : 'string';
  }
  const geminiType = GEMINI_TYPE_MAP.get(rawType) ?? 'STRING';
  const out: JsonSchemaObject = { type: geminiType };
  if (typeof schema['description'] === 'string') out['description'] = schema['description'];
  // Gemini only supports string `enum` values on `STRING` schemas
  if (geminiType === 'STRING' && Array.isArray(schema['enum'])) {
    const stringValues = schema['enum'].filter((v): v is string => typeof v === 'string');
    if (stringValues.length > 0) {
      out['enum'] = stringValues;
    }
  }
  if (rawType === 'object') {
    const rawProps = schema['properties'];
    const props =
      rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)
        ? (rawProps as Record<string, unknown>)
        : {};
    const geminiProps: Record<string, JsonSchemaObject> = {};
    for (const [k, v] of Object.entries(props)) {
      if (FORBIDDEN_SCHEMA_KEYS.has(k)) continue;
      const converted =
        v && typeof v === 'object' && !Array.isArray(v)
          ? jsonSchemaToGeminiSchema(v as JsonSchemaObject, depth + 1)
          : { type: 'STRING' };
      Object.defineProperty(geminiProps, k, {
        value: converted,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    // Gemini rejects OBJECT schemas with empty `properties: {}`; omit when empty
    if (Object.keys(geminiProps).length > 0) {
      out['properties'] = geminiProps;
      if (Array.isArray(schema['required']) && schema['required'].length > 0) {
        const safeRequired = schema['required'].filter(
          (r): r is string => typeof r === 'string' && !FORBIDDEN_SCHEMA_KEYS.has(r) && Object.hasOwn(geminiProps, r),
        );
        if (safeRequired.length > 0) {
          out['required'] = safeRequired;
        }
      }
    }
  } else if (rawType === 'array') {
    // Gemini rejects ARRAY schemas without `items`
    const rawItems = schema['items'];
    if (rawItems && typeof rawItems === 'object' && !Array.isArray(rawItems)) {
      out['items'] = jsonSchemaToGeminiSchema(rawItems as JsonSchemaObject, depth + 1);
    } else if (Array.isArray(rawItems) && rawItems[0] && typeof rawItems[0] === 'object' && !Array.isArray(rawItems[0])) {
      out['items'] = jsonSchemaToGeminiSchema(rawItems[0] as JsonSchemaObject, depth + 1);
    } else {
      out['items'] = { type: 'STRING' };
    }
  }
  return out;
}
