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
  readonly isNullable: boolean;
} {
  let cur = schema;
  let description = getDef(cur).description;
  let isNullable = false;
  for (let i = 0; i < 16; i += 1) {
    const def = getDef(cur);
    isNullable ||= def.typeName === 'ZodNullable';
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
  return { inner: cur, description: finalDesc, isNullable };
}

const isObject = (value: unknown): value is JsonSchemaObject => typeof value === 'object' && value !== null && !Array.isArray(value);

function orNull(schema: JsonSchemaObject): JsonSchemaObject {
  if (Object.keys(schema).length === 0 || schema['type'] === 'null') return schema;
  return { anyOf: [...(Array.isArray(schema['anyOf']) ? schema['anyOf'] : [schema]), { type: 'null' }] };
}

/** What a field takes that isn't null, for one that takes that and null. Of any other field, the schema as it is. */
export function withoutNull(schema: JsonSchemaObject): JsonSchemaObject {
  const { anyOf, type } = schema;
  if (Array.isArray(type)) {
    const [only, ...more] = type.filter((one) => one !== 'null');
    return only === undefined || more.length > 0 ? schema : { ...schema, type: only };
  }
  if (!Array.isArray(anyOf)) return schema;
  const [only, ...more] = anyOf.filter((form) => !isObject(form) || form['type'] !== 'null');
  if (!isObject(only) || more.length > 0) return schema;
  const { anyOf: _, ...own } = schema;
  return { ...only, ...own };
}

/**
 * Convert a Zod schema into a clean JSON Schema object suitable for OpenAI,
 * Anthropic, and MCP tool definitions.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny, depth = 0): JsonSchemaObject {
  if (depth > MAX_ZOD_SCHEMA_DEPTH) {
    return { type: 'object', additionalProperties: true };
  }
  const { inner: unwrapped, description, isNullable } = unwrapSchemaWithDescription(schema);
  const def = getDef(unwrapped);
  const withDesc = (obj: JsonSchemaObject): JsonSchemaObject => {
    const whole = isNullable && depth > 0 ? orNull(obj) : obj;
    return description ? { ...whole, description } : whole;
  };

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
    case 'ZodRecord': {
      const values = def.valueType ? zodToJsonSchema(def.valueType, depth + 1) : {};
      return withDesc({
        type: 'object',
        additionalProperties: Object.keys(values).length > 0 ? values : true,
      });
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      if (def.options && def.options.length > 0) {
        return withDesc({ anyOf: def.options.map((o) => zodToJsonSchema(o, depth + 1)) });
      }
      return withDesc({ type: 'string' });
    case 'ZodUnknown':
    case 'ZodAny':
      // Any value, a text or a number as well as an object. All that a tool takes together is always an object.
      if (depth > 0) return withDesc({});
  }
  return withDesc({ type: 'object', additionalProperties: true });
}
