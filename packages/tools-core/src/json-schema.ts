import { z } from 'zod';

export type JsonSchemaObject = Record<string, unknown>;

interface ZodDefLike {
  readonly typeName?: string;
  readonly description?: string;
  readonly innerType?: z.ZodTypeAny;
  readonly schema?: z.ZodTypeAny;
  readonly shape?: () => Record<string, z.ZodTypeAny>;
  readonly type?: z.ZodTypeAny;
  readonly valueType?: z.ZodTypeAny;
  readonly values?: readonly string[];
  readonly value?: unknown;
  readonly options?: readonly z.ZodTypeAny[];
  readonly checks?: ReadonlyArray<{ readonly kind: string; readonly value?: number }>;
}

function getDef(schema: z.ZodTypeAny): ZodDefLike {
  return (schema as unknown as { _def?: ZodDefLike })._def ?? {};
}

function isOptionalSchema(schema: z.ZodTypeAny): boolean {
  const def = getDef(schema);
  return def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault';
}

function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let cur = schema;
  for (let i = 0; i < 8; i += 1) {
    const def = getDef(cur);
    if ((def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault' || def.typeName === 'ZodNullable') && def.innerType) {
      cur = def.innerType;
    } else if (def.typeName === 'ZodEffects' && def.schema) {
      cur = def.schema;
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Convert a Zod schema into a clean JSON Schema object suitable for OpenAI,
 * Anthropic, and MCP tool definitions.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchemaObject {
  const outerDef = getDef(schema);
  const unwrapped = unwrapSchema(schema);
  const def = getDef(unwrapped);
  const description = outerDef.description ?? def.description;
  const withDesc = (obj: JsonSchemaObject): JsonSchemaObject =>
    description ? { ...obj, description } : obj;

  switch (def.typeName) {
    case 'ZodObject': {
      const shape = def.shape ? def.shape() : {};
      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = zodToJsonSchema(fieldSchema);
        if (!isOptionalSchema(fieldSchema)) {
          required.push(key);
        }
      }
      return withDesc({
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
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
    case 'ZodArray':
      return withDesc({
        type: 'array',
        items: def.type ? zodToJsonSchema(def.type) : { type: 'string' },
      });
    case 'ZodEnum':
      return withDesc({
        type: 'string',
        enum: [...(def.values ?? [])],
      });
    case 'ZodLiteral':
      return withDesc({
        type: typeof def.value === 'number' ? 'number' : typeof def.value === 'boolean' ? 'boolean' : 'string',
        enum: [def.value],
      });
    case 'ZodRecord':
      return withDesc({
        type: 'object',
        additionalProperties: def.valueType ? zodToJsonSchema(def.valueType) : true,
      });
    case 'ZodUnion':
      if (def.options && def.options.length > 0) {
        return withDesc({ anyOf: def.options.map((o) => zodToJsonSchema(o)) });
      }
      return withDesc({ type: 'string' });
    default:
      return withDesc({ type: 'object', additionalProperties: true });
  }
}

/**
 * Convert a standard JSON Schema into Gemini's uppercase `Schema` format
 * (`OBJECT`, `STRING`, `INTEGER`, `NUMBER`, `BOOLEAN`, `ARRAY`) without
 * unsupported `additionalProperties` or `anyOf` keywords.
 */
export function jsonSchemaToGeminiSchema(schema: JsonSchemaObject): JsonSchemaObject {
  // Map JSON Schema `anyOf` unions to their first concrete branch for Gemini compatibility
  if (Array.isArray(schema['anyOf']) && schema['anyOf'].length > 0) {
    const firstBranch = schema['anyOf'].find(
      (b): b is JsonSchemaObject => Boolean(b && typeof b === 'object' && (b as JsonSchemaObject)['type'] !== 'null'),
    );
    if (firstBranch) return jsonSchemaToGeminiSchema(firstBranch);
    return { type: 'STRING' };
  }
  const rawType = typeof schema['type'] === 'string' ? schema['type'].toLowerCase() : 'object';
  const typeMap: Record<string, string> = {
    object: 'OBJECT',
    string: 'STRING',
    integer: 'INTEGER',
    number: 'NUMBER',
    boolean: 'BOOLEAN',
    array: 'ARRAY',
  };
  const out: JsonSchemaObject = { type: typeMap[rawType] ?? 'STRING' };
  if (typeof schema['description'] === 'string') out['description'] = schema['description'];
  if (Array.isArray(schema['enum'])) out['enum'] = schema['enum'];
  if (rawType === 'object') {
    const props = (schema['properties'] ?? {}) as Record<string, JsonSchemaObject>;
    const geminiProps: Record<string, JsonSchemaObject> = {};
    for (const [k, v] of Object.entries(props)) {
      geminiProps[k] = jsonSchemaToGeminiSchema(v);
    }
    // Gemini rejects OBJECT schemas with empty `properties: {}`; omit when empty
    if (Object.keys(geminiProps).length > 0) {
      out['properties'] = geminiProps;
      if (Array.isArray(schema['required']) && schema['required'].length > 0) {
        out['required'] = schema['required'];
      }
    }
  } else if (rawType === 'array' && schema['items'] && typeof schema['items'] === 'object') {
    out['items'] = jsonSchemaToGeminiSchema(schema['items'] as JsonSchemaObject);
  }
  return out;
}
