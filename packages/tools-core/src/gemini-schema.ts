import type { JsonSchemaObject } from './json-schema.ts';

/**
 * What a tool takes, as Gemini wants it described: types in capitals, no references, no `allOf` and no `additionalProperties`.
 * What Gemini has no field for is said in the description, so that the model knows of it.
 */
export function jsonSchemaToGeminiSchema(schema: JsonSchemaObject): JsonSchemaObject {
  const { nullable, ...converted } = new GeminiSchemas(schema).convert(schema, 0, []);
  // Tools always take fields, also those of servers that describe nothing. With one that doesn't, Gemini refuses the whole request.
  return converted['type'] === 'OBJECT' ? converted : described({ type: 'OBJECT' }, schema['description']);
}

const TYPES: ReadonlyMap<string, string> = new Map([
  ['object', 'OBJECT'],
  ['string', 'STRING'],
  ['integer', 'INTEGER'],
  ['number', 'NUMBER'],
  ['boolean', 'BOOLEAN'],
  ['array', 'ARRAY'],
]);
const LEFT_OUT_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 32;
/**
 * Schemas that use one another many times can become longer than any memory when each is put in its place. No tool that a model
 * can use has so many parts.
 */
const MOST_PARTS = 10_000;
/** A part of an `anyOf` without any of these only says which fields go together. */
const SAYS_WHAT_IT_IS = ['type', 'properties', 'items', 'prefixItems', 'enum', 'const', '$ref', 'allOf', 'anyOf', 'oneOf'];

const isObject = (value: unknown): value is JsonSchemaObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const textsIn = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []);

const ONE_OF_ANY_KIND = ['STRING', 'NUMBER', 'BOOLEAN', 'OBJECT'].map((type) => ({ type }));
const ofAnyKind = (): JsonSchemaObject => ({ anyOf: [...ONE_OF_ANY_KIND, { type: 'ARRAY', items: { anyOf: ONE_OF_ANY_KIND } }] });

/** With `text` before what its own description says. Some of Gemini's addresses take nothing beside an `anyOf`, so the text goes into its first part. */
function described(schema: JsonSchemaObject, ...texts: readonly unknown[]): JsonSchemaObject {
  const before = texts.filter((text) => typeof text === 'string' && text !== '').join(' ');
  if (!before) return schema;
  if (Array.isArray(schema['anyOf'])) {
    const [first, ...others] = schema['anyOf'] as JsonSchemaObject[];
    return { anyOf: [described(first ?? {}, before), ...others] };
  }
  const own = schema['description'];
  return { ...schema, description: typeof own === 'string' ? `${before} ${own}` : before };
}

function orNull(schema: JsonSchemaObject): JsonSchemaObject {
  return Array.isArray(schema['anyOf'])
    ? { anyOf: (schema['anyOf'] as JsonSchemaObject[]).map(orNull) }
    : { ...schema, nullable: true };
}

/** One of several forms. Those that are only fixed texts become one list of texts. */
function oneOfThese(forms: readonly JsonSchemaObject[]): JsonSchemaObject {
  const all = forms.flatMap((form) => (Array.isArray(form['anyOf']) ? form['anyOf'] as JsonSchemaObject[] : [form]));
  if (all.length === 1) return all[0]!;
  if (all.every((form) => Array.isArray(form['enum']) && form['description'] === undefined)) {
    const isNullable = all.some((form) => form['nullable'] === true);
    return { type: 'STRING', enum: [...new Set(all.flatMap((form) => textsIn(form['enum'])))], ...(isNullable ? { nullable: true } : {}) };
  }
  return { anyOf: all };
}

function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
}

/** The kinds of value that fit, in lower case. Empty: any. */
function kindsOf(schema: JsonSchemaObject, values: readonly unknown[] | undefined): string[] {
  const named = (Array.isArray(schema['type']) ? textsIn(schema['type']) : textsIn([schema['type']])).map((type) => type.toLowerCase());
  const known = named.filter((type) => type === 'null' || TYPES.has(type));
  if (named.length > 0) return known;
  if (values) return [...new Set(values.map(kindOf))];
  if (isObject(schema['properties']) || isObject(schema['additionalProperties'])) return ['object'];
  return schema['items'] !== undefined || schema['prefixItems'] !== undefined ? ['array'] : [];
}

/** Both at once. What `own` says itself counts more. */
function joined(own: JsonSchemaObject, other: JsonSchemaObject): JsonSchemaObject {
  const both: JsonSchemaObject = { ...other, ...own };
  const [ownFields, otherFields] = [own['properties'], other['properties']];
  if (isObject(ownFields) && isObject(otherFields)) {
    both['properties'] = Object.fromEntries([...new Set([...Object.keys(otherFields), ...Object.keys(ownFields)])].map((name) => {
      const inOwn = Object.hasOwn(ownFields, name);
      if (inOwn && Object.hasOwn(otherFields, name)) return [name, { allOf: [ownFields[name], otherFields[name]] }];
      return [name, inOwn ? ownFields[name] : otherFields[name]];
    }));
  }
  const required = [...new Set([...textsIn(other['required']), ...textsIn(own['required'])])];
  if (required.length > 0) both['required'] = required;
  const [ownValues, otherValues] = [own['enum'], other['enum']];
  if (Array.isArray(ownValues) && Array.isArray(otherValues)) both['enum'] = ownValues.filter((value) => otherValues.includes(value));
  return both;
}

class GeminiSchemas {
  private parts = 0;

  constructor(private readonly root: JsonSchemaObject) {}

  /** `within`: the references that lead here. One of them again would never end. */
  convert(given: unknown, depth: number, within: readonly string[]): JsonSchemaObject {
    if (!isObject(given)) return ofAnyKind();
    this.parts += 1;
    if (depth > MAX_DEPTH || this.parts > MOST_PARTS) return described(ofAnyKind(), given['description']);
    const partly = Array.isArray(given['allOf']) ? given['allOf'].filter(isObject) : [];
    const again = textsIn([given, ...partly].map((part) => part['$ref'])).find((ref) => within.includes(ref));
    if (again !== undefined) {
      const isOfFields = kindsOf(this.find(again) ?? {}, undefined).includes('object');
      const which = again === '#' ? 'all of this together' : `the ${again.split('/').at(-1)} that this is in`;
      return described(isOfFields ? { type: 'OBJECT' } : ofAnyKind(), given['description'], `[the same form as ${which}]`);
    }
    const { schema, refs } = this.withAllParts(given, within);

    const forms = [schema['anyOf'], schema['oneOf']].find((all): all is unknown[] => Array.isArray(all) && all.length > 0);
    if (forms) return this.convertForms(schema, forms.filter(isObject), depth, refs);

    const values = Array.isArray(schema['enum']) ? schema['enum'] : Object.hasOwn(schema, 'const') ? [schema['const']] : undefined;
    const all = kindsOf(schema, values);
    const kinds = all.filter((kind) => kind !== 'null');
    const description = schema['description'];
    if (kinds.length === 0) {
      return all.length > 0 ? described({ type: 'STRING', nullable: true }, description, '[only null]') : described(ofAnyKind(), description);
    }
    const one = kinds.map((kind) => this.convertKind(kind, schema, values, depth, refs));
    const converted = described(oneOfThese(one), description);
    return all.length > kinds.length || values?.includes(null) ? orNull(converted) : converted;
  }

  private convertForms(schema: JsonSchemaObject, forms: readonly JsonSchemaObject[], depth: number, refs: readonly string[]): JsonSchemaObject {
    const { anyOf, oneOf, description, title, default: usual, ...common } = schema;
    const nulls = forms.filter((form) => form['type'] === 'null' || (Object.hasOwn(form, 'const') && form['const'] === null));
    const others = forms.filter((form) => !nulls.includes(form));
    const all = others.filter((form) => SAYS_WHAT_IT_IS.some((key) => Object.hasOwn(form, key)));
    // At the top there have to be fields, and no choice between several.
    const kinds = depth === 0 ? all.slice(0, 1) : all;
    let converted: JsonSchemaObject;
    if (kinds.length === 0) {
      const together = others.map((form) => textsIn(form['required']).join(' and ')).filter(Boolean);
      converted = described(this.convert(common, depth + 1, refs), description, together.length > 0 ? `[needs ${together.join(', or ')}]` : undefined);
    } else if (kinds.length === 1) {
      // The place where something is used says more than what is used there.
      converted = this.convert({ ...common, ...(description === undefined ? {} : { description }), allOf: kinds }, depth + 1, refs);
    } else {
      const isAlone = Object.keys(common).length === 0;
      converted = described(oneOfThese(kinds.map((form) => this.convert(isAlone ? form : { ...common, allOf: [form] }, depth + 1, refs))), description);
    }
    return nulls.length > 0 ? orNull(converted) : converted;
  }

  /** As far as it is a value of this kind. */
  private convertKind(kind: string, schema: JsonSchemaObject, values: readonly unknown[] | undefined, depth: number, refs: readonly string[]): JsonSchemaObject {
    const type = TYPES.get(kind);
    if (type === undefined) return ofAnyKind();
    if (type === 'OBJECT') return this.convertFields(schema, depth, refs);
    if (type === 'ARRAY') return this.convertList(schema, depth, refs);
    const fitting = values?.filter((value) => kindOf(value) === kind || (kind === 'number' && typeof value === 'number'));
    if (!fitting?.length) return { type };
    // Only texts can be listed there, and no empty one.
    if (type !== 'STRING') return { type, description: fitting.length === 1 ? `[always ${String(fitting[0])}]` : `[one of ${fitting.join(', ')}]` };
    const texts = textsIn(fitting).filter(Boolean);
    return {
      type,
      ...(texts.length > 0 ? { enum: texts } : {}),
      ...(fitting.includes('') ? { description: texts.length > 0 ? '[or an empty text]' : '[always an empty text]' } : {}),
    };
  }

  private convertFields(schema: JsonSchemaObject, depth: number, refs: readonly string[]): JsonSchemaObject {
    const fields: Record<string, JsonSchemaObject> = {};
    for (const [name, field] of Object.entries(isObject(schema['properties']) ? schema['properties'] : {})) {
      if (LEFT_OUT_NAMES.has(name)) continue;
      fields[name] = this.convert(field, depth + 1, refs);
    }
    // Gemini refuses an empty `properties`.
    if (Object.keys(fields).length > 0) {
      const required = textsIn(schema['required']).filter((name) => Object.hasOwn(fields, name));
      return { type: 'OBJECT', properties: fields, ...(required.length > 0 ? { required } : {}) };
    }
    const others = schema['additionalProperties'];
    if (depth === 0 || others === false) return { type: 'OBJECT' };
    const isOfOneForm = isObject(others) && Object.keys(others).length > 0;
    return { type: 'OBJECT', description: isOfOneForm
      ? `[any names, each with a value of this form: ${JSON.stringify(this.convert(others, depth + 1, refs))}]`
      : '[any names and values]' };
  }

  private convertList(schema: JsonSchemaObject, depth: number, refs: readonly string[]): JsonSchemaObject {
    const { items, prefixItems } = schema;
    const inOrder = [prefixItems, items].find((all): all is unknown[] => Array.isArray(all) && all.length > 0);
    if (!inOrder) {
      const ofItems = isObject(items) ? this.convert(items, depth + 1, refs) : ofAnyKind();
      return { type: 'ARRAY', items: ofItems };
    }
    const forms = inOrder.map((item) => this.convert(item, depth + 1, refs));
    return { type: 'ARRAY', items: oneOfThese(forms), description: `[in this order: ${forms.map((form) => JSON.stringify(form)).join(', ')}]` };
  }

  /** With what it refers to and all parts of its `allOf`. */
  private withAllParts(given: JsonSchemaObject, within: readonly string[]): { readonly schema: JsonSchemaObject; readonly refs: readonly string[] } {
    const { $ref: ref, allOf, ...own } = given;
    let whole: JsonSchemaObject = own;
    let refs = within;
    const add = (part: unknown): void => {
      this.parts += 1;
      if (!isObject(part) || this.parts > MOST_PARTS) return;
      const added = this.withAllParts(part, refs);
      whole = joined(whole, added.schema);
      refs = added.refs;
    };
    if (typeof ref === 'string' && !refs.includes(ref)) {
      refs = [...refs, ref];
      add(this.find(ref));
    }
    for (const part of Array.isArray(allOf) ? allOf : []) add(part);
    return { schema: whole, refs };
  }

  /** What `#/$defs/Name` and the like lead to. */
  private find(ref: string): JsonSchemaObject | undefined {
    if (ref !== '#' && !ref.startsWith('#/')) return undefined;
    let at: unknown = this.root;
    try {
      for (const part of ref.split('/').slice(1)) {
        const name = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
        if (typeof at !== 'object' || at === null || !Object.hasOwn(at, name)) return undefined;
        at = Reflect.get(at, name);
      }
    } catch {
      // Not written as such an address is
      return undefined;
    }
    return isObject(at) ? at : undefined;
  }
}
