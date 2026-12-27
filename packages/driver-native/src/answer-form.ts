/** The form in which a program wants an answer: what the model is told of it, and whether an answer has it. */
import { firstChars } from '@goodvibes/contracts';
import { safeRegexOrWhy } from '@goodvibes/sandbox';

export interface AnswerForm {
  /** What the model reads after the message. */
  readonly note: string;
  /** The JSON schema an answer has to fit. A form GoodVibes doesn't know has none, and is only told. */
  readonly schema?: unknown;
}

type Fields = Readonly<Record<string, unknown>>;
const fieldsOf = (value: unknown): Fields | undefined =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined);
const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

const ONLY_THIS = 'Write this one answer as JSON and nothing else: no words before or after it, and no code block around it.';

/** The form `response_format` asks for, in the way OpenAI's chat format says it; `undefined` when any text will do. */
export function answerFormOf(asked: unknown): AnswerForm | undefined {
  const fields: Fields | undefined = fieldsOf(asked) ?? (typeof asked === 'string' ? { type: asked } : undefined);
  const type = textOf(fields?.['type'])?.toLowerCase();
  if (!fields || type === undefined || type === 'text') return undefined;
  if (type === 'json_object' || type === 'json') {
    return { schema: { type: 'object' }, note: `${ONLY_THIS} It has to be one JSON object.` };
  }
  if (type === 'json_schema') {
    // Some programs write the schema beside the type.
    const named = fieldsOf(fields['json_schema']) ?? fields;
    const schema = named['schema'] ?? {};
    const about = [textOf(named['name']), textOf(named['description'])].filter((part) => part !== undefined).join(': ');
    return { schema, note: `${ONLY_THIS}${about ? ` It is for "${about}".` : ''} It has to fit this JSON schema:\n${JSON.stringify(schema)}` };
  }
  return { note: `The program that asks wants this one answer in this form:\n${JSON.stringify(asked)}` };
}

const typeOf = (value: unknown): string =>
  (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** The same text for the same value, however its fields are ordered. */
const plain = (value: unknown): string => JSON.stringify(value, (_key, part: unknown) => {
  const fields = fieldsOf(part);
  return fields ? Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1))) : part;
}) ?? '';

const isOfType = (value: unknown, type: unknown): boolean =>
  (type === 'integer' ? Number.isInteger(value) : typeOf(value) === type);

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? '';
  return text.length > 200 ? `${firstChars(text, 200)}…` : text;
};

/** So many steps no schema and answer from a person need. */
const MOST_STEPS = 1_000_000;

class SchemaCheck {
  #steps = 0;

  constructor(readonly root: unknown) {}

  #named(ref: string): unknown {
    if (!ref.startsWith('#')) return undefined;
    let found: unknown = this.root;
    for (const part of ref.slice(1).split('/').slice(1)) {
      const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
      found = Array.isArray(found) ? found[Number(key)] : fieldsOf(found)?.[key];
    }
    return found;
  }

  /** What is wrong with a value, or nothing. */
  wrong(value: unknown, asked: unknown, at: string): string | undefined {
    this.#steps += 1;
    if (this.#steps > MOST_STEPS) throw new RangeError('This schema takes too long.');
    if (asked === false) return `${at} must not be there.`;
    const schema = fieldsOf(asked);
    if (!schema) return undefined;
    const ref = schema['$ref'];
    const list = (key: string): readonly unknown[] => {
      const all = schema[key];
      return Array.isArray(all) ? all : [];
    };
    const fits = (one: unknown): boolean => this.wrong(value, one, at) === undefined;
    const named = typeof ref === 'string' ? this.wrong(value, this.#named(ref), at) : undefined;
    if (named) return named;

    const { type } = schema;
    if (type !== undefined && !(Array.isArray(type) ? type : [type]).some((one) => isOfType(value, one))) {
      return `${at} must be of the type ${Array.isArray(type) ? type.join(' or ') : String(type)}, not ${typeOf(value)}.`;
    }
    if ('const' in schema && plain(value) !== plain(schema['const'])) return `${at} must be ${shown(schema['const'])}.`;
    if (Array.isArray(schema['enum']) && !schema['enum'].some((one) => plain(one) === plain(value))) {
      return `${at} must be one of ${shown(schema['enum'])}.`;
    }
    for (const one of list('allOf')) {
      const wrong = this.wrong(value, one, at);
      if (wrong) return wrong;
    }
    if (list('anyOf').length > 0 && !list('anyOf').some(fits)) return `${at} fits none of what "anyOf" allows.`;
    if (list('oneOf').length > 0 && list('oneOf').filter(fits).length !== 1) return `${at} must fit exactly one of "oneOf".`;
    if (schema['not'] !== undefined && fits(schema['not'])) return `${at} is what "not" rules out.`;
    if (schema['if'] !== undefined) {
      const wrong = this.wrong(value, fits(schema['if']) ? schema['then'] : schema['else'], at);
      if (wrong) return wrong;
    }

    if (typeof value === 'string') return this.#ofText(value, schema, at);
    if (typeof value === 'number') return this.#ofNumber(value, schema, at);
    if (Array.isArray(value)) return this.#ofList(value, schema, at);
    const fields = fieldsOf(value);
    return fields && this.#ofFields(fields, schema, at);
  }

  #ofText(value: string, schema: Fields, at: string): string | undefined {
    const { minLength, maxLength, pattern } = schema;
    if (typeof minLength === 'number' && [...value].length < minLength) return `${at} must have at least ${minLength} characters.`;
    if (typeof maxLength === 'number' && [...value].length > maxLength) return `${at} must have at most ${maxLength} characters.`;
    if (typeof pattern !== 'string' || !pattern) return undefined;
    const regex = safeRegexOrWhy(pattern);
    return typeof regex === 'string' || regex.test(value) ? undefined : `${at} must match ${shown(pattern)}.`;
  }

  #ofNumber(value: number, schema: Fields, at: string): string | undefined {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema;
    if (typeof minimum === 'number' && value < minimum) return `${at} must be at least ${minimum}.`;
    if (typeof maximum === 'number' && value > maximum) return `${at} must be at most ${maximum}.`;
    if (typeof exclusiveMinimum === 'number' && value <= exclusiveMinimum) return `${at} must be more than ${exclusiveMinimum}.`;
    if (typeof exclusiveMaximum === 'number' && value >= exclusiveMaximum) return `${at} must be less than ${exclusiveMaximum}.`;
    if (typeof multipleOf !== 'number' || multipleOf <= 0) return undefined;
    // 0.3 is a multiple of 0.1, though not for a computer.
    const times = value / multipleOf;
    return Math.abs(times - Math.round(times)) < 1e-9 * Math.max(1, Math.abs(times)) ? undefined : `${at} must be a multiple of ${multipleOf}.`;
  }

  #ofList(value: readonly unknown[], schema: Fields, at: string): string | undefined {
    const { minItems, maxItems, uniqueItems, contains } = schema;
    if (typeof minItems === 'number' && value.length < minItems) return `${at} must have at least ${minItems} entries.`;
    if (typeof maxItems === 'number' && value.length > maxItems) return `${at} must have at most ${maxItems} entries.`;
    if (uniqueItems === true && new Set(value.map(plain)).size < value.length) return `${at} must not have the same entry twice.`;
    if (contains !== undefined && !value.some((one) => this.wrong(one, contains, at) === undefined)) return `${at} lacks an entry that "contains" asks for.`;
    // Older schemas have the first entries under `items` and the rest under `additionalItems`.
    const isOlder = Array.isArray(schema['items']);
    const first: readonly unknown[] = Array.isArray(schema['items']) ? schema['items'] : Array.isArray(schema['prefixItems']) ? schema['prefixItems'] : [];
    const rest = isOlder ? schema['additionalItems'] : schema['items'];
    for (const [i, one] of value.entries()) {
      const wrong = this.wrong(one, i < first.length ? first[i] : rest, `${at}[${i}]`);
      if (wrong) return wrong;
    }
    return undefined;
  }

  #ofFields(value: Fields, schema: Fields, at: string): string | undefined {
    const keys = Object.keys(value);
    const { minProperties, maxProperties, required, propertyNames, additionalProperties } = schema;
    if (typeof minProperties === 'number' && keys.length < minProperties) return `${at} must have at least ${minProperties} fields.`;
    if (typeof maxProperties === 'number' && keys.length > maxProperties) return `${at} must have at most ${maxProperties} fields.`;
    const lacks = (needed: unknown): unknown => (Array.isArray(needed) ? needed.find((key) => typeof key === 'string' && !Object.hasOwn(value, key)) : undefined);
    const missing = lacks(required);
    if (missing !== undefined) return `${at} lacks the field ${shown(missing)}.`;
    for (const [key, needed] of Object.entries(fieldsOf(schema['dependentRequired']) ?? {})) {
      const missingToo = Object.hasOwn(value, key) ? lacks(needed) : undefined;
      if (missingToo !== undefined) return `${at} lacks the field ${shown(missingToo)}, which belongs to ${shown(key)}.`;
    }
    const known: Fields = fieldsOf(schema['properties']) ?? {};
    const patterns = Object.entries(fieldsOf(schema['patternProperties']) ?? {}).map(([pattern, one]) => ({ regex: safeRegexOrWhy(pattern), one }));
    for (const key of keys) {
      const place = `${at}.${key}`;
      const name = propertyNames === undefined ? undefined : this.wrong(key, propertyNames, `The name of ${place}`);
      if (name) return name;
      // A pattern that can't be read may be meant for any field.
      const meant = patterns.filter(({ regex }) => typeof regex === 'string' || regex.test(key));
      const isKnown = Object.hasOwn(known, key);
      const all = [...(isKnown ? [known[key]] : []), ...meant.flatMap(({ regex, one }) => (typeof regex === 'string' ? [] : [one]))];
      if (!isKnown && meant.length === 0 && additionalProperties !== undefined) {
        if (additionalProperties === false) return `${at} must not have the field ${shown(key)}.`;
        all.push(additionalProperties);
      }
      for (const one of all) {
        const wrong = this.wrong(value[key], one, place);
        if (wrong) return wrong;
      }
    }
    return undefined;
  }
}

/** What is wrong with a value, by its JSON schema. A schema that can't be read rules nothing out. */
export function wrongBySchema(value: unknown, schema: unknown): string | undefined {
  try {
    return new SchemaCheck(schema).wrong(value, schema, 'The answer');
  } catch {
    return undefined;
  }
}

/** Where the JSON of an answer can be: all of it, its last code block, or what stands between other words. */
function* jsonPlaces(text: string): Generator<string> {
  yield text.trim();
  const end = text.lastIndexOf('```');
  const start = end > 0 ? text.lastIndexOf('```', end - 1) : -1;
  const line = start < 0 ? -1 : text.indexOf('\n', start);
  if (line >= 0 && line < end) yield text.slice(line + 1, end).trim();
  for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
    const from = text.indexOf(open);
    const to = text.lastIndexOf(close);
    if (from >= 0 && to > from) yield text.slice(from, to + 1);
  }
}

/** The part of an answer that has the form, or what is wrong with it. */
export function inForm(form: AnswerForm, text: string): { readonly text: string } | { readonly wrong: string } {
  if (form.schema === undefined) return { text };
  let wrong: string | undefined;
  for (const place of jsonPlaces(text)) {
    let value: unknown;
    try {
      value = JSON.parse(place);
    } catch {
      continue;
    }
    const why = wrongBySchema(value, form.schema);
    if (why === undefined) return { text: place };
    wrong ??= why;
  }
  return { wrong: wrong ?? 'It is not JSON.' };
}
