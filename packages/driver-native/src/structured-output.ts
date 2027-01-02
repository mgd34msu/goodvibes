/** The form in which a program wants an answer: what the model is told of it, and whether an answer has it. */
import { firstChars, isTextFormat, matchesFormat } from '@goodvibes/contracts';
import { fitsPattern, safeRegexOrWhy } from '@goodvibes/sandbox';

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

const TYPES: readonly unknown[] = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

const isOfType = (value: unknown, type: unknown): boolean =>
  (type === 'integer' ? Number.isInteger(value) : !TYPES.includes(type) || typeOf(value) === type);

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? '';
  return text.length > 200 ? `${firstChars(text, 200)}…` : text;
};

/** So many steps no schema and answer from a person need. */
const MOST_STEPS = 1_000_000;

const allIn = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : Object.values(fieldsOf(value) ?? {}));

/** What `$ref` stands for in a schema, by the place or the name it gives. Undefined when it isn't there. */
class SchemaNames {
  #names: Map<string, unknown> | undefined;

  constructor(readonly root: unknown) {}

  /** The parts of the schema that have a name of their own. */
  #named(): ReadonlyMap<string, unknown> {
    if (this.#names) return this.#names;
    const names = new Map<string, unknown>();
    const waiting = [this.root];
    for (let part = waiting.pop(); part !== undefined; part = waiting.pop()) {
      const { $id, $anchor } = fieldsOf(part) ?? {};
      if (typeof $id === 'string') names.set($id.replace(/#$/, ''), part);
      if (typeof $anchor === 'string') names.set(`#${$anchor}`, part);
      waiting.push(...allIn(part));
    }
    this.#names = names;
    return names;
  }

  find(ref: string): unknown {
    const at = ref.indexOf('#');
    const [name, place] = at < 0 ? [ref, ''] : [ref.slice(0, at), ref.slice(at + 1)];
    let found: unknown = name ? this.#named().get(name) : this.root;
    if (!place) return found;
    if (!place.startsWith('/')) return this.#named().get(`#${place}`);
    for (const part of place.split('/').slice(1)) {
      const key = (/%(?![\da-f]{2})/i.test(part) ? part : decodeURIComponent(part)).replaceAll('~1', '/').replaceAll('~0', '~');
      found = Array.isArray(found) ? found[Number(key)] : fieldsOf(found)?.[key];
    }
    return found;
  }
}

class SchemaCheck {
  #steps = 0;
  readonly #names: SchemaNames;

  /** `withFormats`: a text has to have the `format` too, such as that of a date. */
  constructor(root: unknown, readonly withFormats = false) {
    this.#names = new SchemaNames(root);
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
    const named = typeof ref === 'string' ? this.wrong(value, this.#names.find(ref), at) : undefined;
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
    const { minLength, maxLength, pattern, format } = schema;
    if (typeof minLength === 'number' && [...value].length < minLength) return `${at} must have at least ${minLength} characters.`;
    if (typeof maxLength === 'number' && [...value].length > maxLength) return `${at} must have at most ${maxLength} characters.`;
    if (this.withFormats && isTextFormat(format) && !matchesFormat(value, format)) return `${at} must have the format ${format}.`;
    if (typeof pattern !== 'string' || !pattern) return undefined;
    return fitsPattern(pattern, value) ? undefined : `${at} must match ${shown(pattern)}.`;
  }

  #ofNumber(value: number, schema: Fields, at: string): string | undefined {
    const { minimum, maximum, multipleOf } = schema;
    // Older schemas say with true that the limit itself isn't allowed.
    const above = schema['exclusiveMinimum'] === true ? minimum : schema['exclusiveMinimum'];
    const below = schema['exclusiveMaximum'] === true ? maximum : schema['exclusiveMaximum'];
    if (typeof minimum === 'number' && value < minimum) return `${at} must be at least ${minimum}.`;
    if (typeof maximum === 'number' && value > maximum) return `${at} must be at most ${maximum}.`;
    if (typeof above === 'number' && value <= above) return `${at} must be more than ${above}.`;
    if (typeof below === 'number' && value >= below) return `${at} must be less than ${below}.`;
    if (typeof multipleOf !== 'number' || multipleOf <= 0) return undefined;
    // 0.3 is a multiple of 0.1, though not for a computer.
    const times = value / multipleOf;
    return Math.abs(times - Math.round(times)) < 1e-9 * Math.max(1, Math.abs(times)) ? undefined : `${at} must be a multiple of ${multipleOf}.`;
  }

  #ofList(value: readonly unknown[], schema: Fields, at: string): string | undefined {
    const { minItems, maxItems, uniqueItems, contains, minContains, maxContains } = schema;
    if (typeof minItems === 'number' && value.length < minItems) return `${at} must have at least ${minItems} entries.`;
    if (typeof maxItems === 'number' && value.length > maxItems) return `${at} must have at most ${maxItems} entries.`;
    if (uniqueItems === true && new Set(value.map(plain)).size < value.length) return `${at} must not have the same entry twice.`;
    if (contains !== undefined) {
      const count = value.filter((one) => this.wrong(one, contains, at) === undefined).length;
      if (count < (typeof minContains === 'number' ? minContains : 1)) return `${at} lacks an entry that "contains" asks for.`;
      if (typeof maxContains === 'number' && count > maxContains) return `${at} must have at most ${maxContains} of the entries that "contains" means.`;
    }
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
    const lacks = (needed: unknown): string | undefined => {
      const missing = Array.isArray(needed) ? needed.filter((key) => typeof key === 'string' && !Object.hasOwn(value, key)) : [];
      return missing.length === 0 ? undefined : `${at} lacks the field${missing.length > 1 ? 's' : ''} ${missing.map(shown).join(', ')}`;
    };
    const missing = lacks(required);
    if (missing) return `${missing}.`;
    // Older schemas have both under `dependencies`.
    for (const keyword of ['dependentRequired', 'dependentSchemas', 'dependencies']) {
      for (const [key, needed] of Object.entries(fieldsOf(schema[keyword]) ?? {})) {
        if (!Object.hasOwn(value, key)) continue;
        const missingToo = lacks(needed);
        if (missingToo) return `${missingToo}, which ${shown(key)} needs.`;
        const wrong = Array.isArray(needed) ? undefined : this.wrong(value, needed, at);
        if (wrong) return wrong;
      }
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

/**
 * The same for somebody who relies on it: with the formats of texts, and with an error when it can't be found out. `name`
 * is what the value is called in the answer. `notCheckedIn` says beforehand what this doesn't look at.
 */
export const whyNotBySchema = (value: unknown, schema: unknown, name: string): string | undefined => new SchemaCheck(schema, true).wrong(value, schema, name);

/** The keywords that hold schemas: one, several in a list, or several by a name. */
const ONE_SCHEMA = ['not', 'if', 'then', 'else', 'contains', 'propertyNames', 'additionalProperties', 'additionalItems', 'items'];
const LISTED_SCHEMAS = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'];
const NAMED_SCHEMAS = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies', '$defs', 'definitions'];
const OTHER_CHECKED = [
  '$ref', 'type', 'const', 'enum', 'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minItems', 'maxItems', 'uniqueItems', 'minContains', 'maxContains', 'minProperties', 'maxProperties', 'required', 'dependentRequired',
];
/** These say something about a schema, and ask nothing of a value. */
const NOTHING_TO_CHECK = [
  '$schema', '$id', 'id', '$anchor', '$dynamicAnchor', '$recursiveAnchor', '$comment', '$vocabulary', 'title', 'description', 'default', 'example', 'examples',
  'deprecated', 'readOnly', 'writeOnly', 'contentEncoding', 'contentMediaType', 'contentSchema',
];
const KNOWN = new Set([...ONE_SCHEMA, ...LISTED_SCHEMAS, ...NAMED_SCHEMAS, ...OTHER_CHECKED, ...NOTHING_TO_CHECK]);

/** What `whyNotBySchema` doesn't look at in a schema, as it stands there. */
export function notCheckedIn(schema: unknown): readonly string[] {
  const names = new SchemaNames(schema);
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const waiting = [schema];
  for (let one = waiting.pop(); one !== undefined; one = waiting.pop()) {
    const fields = fieldsOf(one);
    if (!fields || seen.has(fields)) continue;
    seen.add(fields);
    for (const [key, value] of Object.entries(fields)) {
      const isMissing = key === '$ref' && typeof value === 'string' && names.find(value) === undefined;
      const isUnreadable = key === 'pattern' && typeof value === 'string' && value !== '' && typeof safeRegexOrWhy(value) === 'string';
      const isOtherFormat = key === 'format' && !isTextFormat(value);
      if (isMissing || isUnreadable || isOtherFormat) found.add(`"${key}": ${shown(value)}`);
      else if (key === 'type' && (Array.isArray(value) ? value : [value]).some((type) => !TYPES.includes(type))) found.add(`"${key}": ${shown(value)}`);
      else if (!KNOWN.has(key)) found.add(`"${key}"`);
      if (key === 'patternProperties') {
        for (const pattern of Object.keys(fieldsOf(value) ?? {})) if (typeof safeRegexOrWhy(pattern) === 'string') found.add(`"${key}": ${shown(pattern)}`);
      }
      if (ONE_SCHEMA.includes(key) && !Array.isArray(value)) waiting.push(value);
      if (LISTED_SCHEMAS.includes(key) && Array.isArray(value)) waiting.push(...value);
      if (NAMED_SCHEMAS.includes(key)) waiting.push(...allIn(value));
    }
  }
  return [...found];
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
