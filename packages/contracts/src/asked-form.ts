/**
 * The form an MCP server or an agent asks a person with (`elicitation/create`). Servers write the same field in many ways:
 * behind a reference, as "a text or null", or with words that only describe it. Here it becomes the plain field it means.
 */

type Schema = Readonly<Record<string, unknown>>;

export interface AskedForm {
  readonly schema: Record<string, unknown>;
  /** Fields that have to be in the answer, and may be null there. They can be left empty, and null is sent for them. */
  readonly mayBeNull: readonly string[];
}

interface PlainField {
  readonly field: Schema;
  readonly mayBeNull: boolean;
}

/** References can lead in a circle. */
const MAX_STEPS = 8;

const asSchema = (value: unknown): Schema | undefined =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Schema : undefined);

const isNull = (value: unknown): boolean => {
  const { type, const: only } = asSchema(value) ?? {};
  return type === 'null' || only === null;
};

const isChoice = (value: unknown): boolean => asSchema(value)?.['const'] !== undefined;

function definition(form: Schema, ref: unknown): Schema | undefined {
  const [, list = '', name = ''] = (typeof ref === 'string' && /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref)) || [];
  return asSchema(asSchema(form[list])?.[name.replaceAll('~1', '/').replaceAll('~0', '~')]);
}

function plainField(given: Schema, form: Schema, step = 0): PlainField {
  if (step > MAX_STEPS) return { field: given, mayBeNull: false };
  const { $ref: ref, allOf, ...own } = given;
  const behind = definition(form, ref) ?? (Array.isArray(allOf) && allOf.length === 1 ? asSchema(allOf[0]) : undefined);
  if (behind) return plainField({ ...behind, ...own }, form, step + 1);

  let mayBeNull = false;
  const without = (entries: readonly unknown[], isOne: (entry: unknown) => boolean): unknown[] => {
    const others = entries.filter((entry) => !isOne(entry));
    mayBeNull ||= others.length < entries.length;
    return others;
  };
  const field: Record<string, unknown> = { ...given };
  for (const list of ['anyOf', 'oneOf']) {
    const entries = field[list];
    if (!Array.isArray(entries)) continue;
    const others = without(entries, isNull);
    field[list] = others;
    if (others.every(isChoice)) continue;
    // What can be a text or something else is typed as a text.
    const meant = asSchema(others.length === 1 ? others[0] : others.find((entry) => asSchema(entry)?.['type'] === 'string'));
    if (!meant) continue;
    delete field[list];
    const inner = plainField({ ...meant, ...field }, form, step + 1);
    return { field: inner.field, mayBeNull: mayBeNull || inner.mayBeNull };
  }
  if (Array.isArray(field['type'])) {
    const types = without(field['type'], (type) => type === 'null');
    field['type'] = types.includes('string') ? 'string' : types[0];
  }
  if (Array.isArray(field['enum'])) field['enum'] = without(field['enum'], (value) => value === null);
  const items = asSchema(field['items']);
  if (items) field['items'] = plainField(items, form, step + 1).field;
  return { field, mayBeNull };
}

/** Nothing when it is no form at all. */
export function readAskedForm(given: unknown): AskedForm | undefined {
  const form = asSchema(given);
  const properties = asSchema(form?.['properties'] ?? {});
  if (!form || !properties) return undefined;
  const fields = Object.entries(properties).map(([name, value]) => {
    const field = asSchema(value);
    return { name, ...(field ? plainField(field, form) : { field: value, mayBeNull: false }) };
  });
  const required: unknown = form['required'];
  const mayBeNull = fields.filter((one) => one.mayBeNull && Array.isArray(required) && required.includes(one.name)).map(({ name }) => name);
  return {
    schema: {
      ...form,
      properties: Object.fromEntries(fields.map(({ name, field }) => [name, field])),
      ...(Array.isArray(required) ? { required: required.filter((name) => !mayBeNull.includes(name)) } : {}),
    },
    mayBeNull,
  };
}

/** The answer with null for what was left empty and has to be there. */
export const withNulls = ({ mayBeNull }: Pick<AskedForm, 'mayBeNull'>, content: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  ({ ...Object.fromEntries(mayBeNull.map((name) => [name, null])), ...content });
