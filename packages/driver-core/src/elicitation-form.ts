/**
 * An agent or an MCP server can send a form (`elicitation/create`). GoodVibes has no form screen: every property of
 * the form's schema becomes one question on the card, and the answers go back as the form's content.
 */
import { firstChars, isTextFormat, readAskedForm, typedValue, withNulls, type ApprovalAnswer, type ApprovalQuestion, type TypedAnswer } from '@goodvibes/contracts';

export interface ElicitationForm {
  /** What the agent or the server says to all of it. */
  readonly summary: string;
  /** None when the form has no properties: the agent only wants it approved or declined. */
  readonly questions: readonly ApprovalQuestion[];
  /** What the agent gets back, or nothing when something it demands is missing or not allowed. */
  readonly content: (answers: readonly ApprovalAnswer[]) => Readonly<Record<string, unknown>> | undefined;
}

type Schema = Readonly<Record<string, unknown>>;

const asRecord = (value: unknown): Schema | undefined =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Schema : undefined);

/** How one property is asked, and what an answer to it means. */
interface Control {
  readonly look: Pick<ApprovalQuestion, 'options' | 'multiSelect' | 'minSelections' | 'maxSelections' | 'allowText' | 'typed' | 'secret'>;
  readonly read: (answer: ApprovalAnswer) => unknown;
  readonly kind?: 'list' | 'text';
  /** Picking nothing is an answer too. */
  readonly mayBeEmpty?: boolean;
}

interface Row extends Control {
  readonly name: string;
  readonly title: string | undefined;
  readonly explanation: string | undefined;
  readonly isDemanded: boolean;
}

function words(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || undefined;
}

/** The entries of a list to pick from: bare values, whose names can stand in a list beside them, or objects with a `const` and how to show it. */
class PickList {
  private constructor(
    readonly values: readonly (string | number | boolean)[],
    readonly options: ApprovalQuestion['options'],
  ) {}

  static from(entries: unknown, names?: unknown): PickList | undefined {
    if (!Array.isArray(entries) || !entries.length) return undefined;
    const shown = new Map<string, number>();
    const rows = entries.map((entry, i) => {
      const { const: value = entry, title, description } = asRecord(entry) ?? {};
      const label = words(title) ?? words(Array.isArray(names) ? names[i] : undefined) ?? words(value) ?? JSON.stringify(value);
      // Two entries that read the same are told apart by a number.
      const sameBefore = shown.get(label) ?? 0;
      shown.set(label, sameBefore + 1);
      const more = words(description);
      return {
        value,
        option: { label: sameBefore ? `${label} (${sameBefore + 1})` : label, ...(more && { description: more }) },
      };
    });
    const values = rows.map((row) => row.value);
    return values.every((value) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      ? new PickList(values, rows.map((row) => row.option))
      : undefined;
  }

  pickOne(): Control {
    return {
      kind: 'list',
      look: { options: this.options },
      read: ({ options: [first] }) => (first === undefined ? undefined : this.values[first]),
    };
  }

  pickSeveral(least: number, most: number): Control | undefined {
    if (most < 1 || least > Math.min(most, this.values.length)) return undefined;
    return {
      kind: 'list',
      look: {
        options: this.options,
        multiSelect: true,
        ...(least > 1 && { minSelections: least }),
        ...(Number.isFinite(most) && { maxSelections: most }),
      },
      read: ({ options }) => {
        const picked = this.values.filter((_, position) => options.includes(position));
        return picked.length < least || picked.length > most ? undefined : picked;
      },
      mayBeEmpty: least === 0,
    };
  }
}

const yesOrNo: Control = {
  look: { options: [{ label: 'Yes' }, { label: 'No' }] },
  read: ({ options: [first] }) => (first === undefined ? undefined : first === 0),
};

/** A text or a number. What the form says about it is checked where it is typed. */
function typedText(schema: Schema): Control {
  const { type, format, minLength, pattern } = schema;
  const isText = type === 'string';
  const limit = (name: Exclude<keyof TypedAnswer, 'kind'>, value: unknown): Omit<TypedAnswer, 'kind'> => (typeof value === 'number' ? { [name]: value } : {});
  const typed: TypedAnswer = isText
    ? {
        ...(isTextFormat(format) ? { kind: format } : {}),
        // What is typed has one character anyway.
        ...limit('least', minLength === 0 || minLength === 1 ? undefined : minLength),
        ...limit('most', schema['maxLength']),
        ...(typeof pattern === 'string' && pattern ? { pattern } : {}),
      }
    : {
        kind: type === 'integer' ? 'integer' : 'number',
        ...limit('least', schema['minimum']),
        ...limit('most', schema['maximum']),
        ...limit('above', schema['exclusiveMinimum']),
        ...limit('below', schema['exclusiveMaximum']),
        ...limit('multipleOf', schema['multipleOf']),
      };
  return {
    ...(isText ? { kind: 'text' as const } : {}),
    look: {
      options: [],
      allowText: true,
      ...(Object.keys(typed).length > 0 ? { typed } : {}),
      ...(isText && format === 'password' ? { secret: true } : {}),
    },
    read: ({ text }) => (text === undefined ? undefined : typedValue(typed, text)),
  };
}

function controlOf(schema: Schema): Control | undefined {
  const { type } = schema;
  if (type === 'boolean') return yesOrNo;
  const entries = schema['oneOf'] ?? schema['anyOf'] ?? schema['enum'] ?? (schema['const'] === undefined ? undefined : [schema['const']]);
  // The values say by themselves what they are.
  if (type === undefined && entries === undefined) return undefined;
  if (type === undefined || type === 'string' || type === 'number' || type === 'integer') {
    return entries === undefined ? typedText(schema) : PickList.from(entries, schema['enumNames'])?.pickOne();
  }
  if (type !== 'array') return undefined;
  const { oneOf, anyOf = oneOf, enum: plain, enumNames } = asRecord(schema['items']) ?? {};
  const { minItems: least, maxItems: most } = schema;
  return PickList.from(anyOf ?? plain, enumNames)?.pickSeveral(
    typeof least === 'number' ? least : 0,
    typeof most === 'number' ? most : Number.POSITIVE_INFINITY,
  );
}

/** What the chat says about a form that can't be asked, which the program gets no answer to. */
export function unshownQuestionNote(asker: string, message: string, why: string): string {
  const asked = firstChars(message.replace(/\s+/g, ' ').trim(), 300);
  return `${asker} asked you something that can't be shown as a question here${asked ? `: "${asked}"` : '.'} ${why} It was told that no answer comes.`;
}

/** Antigravity numbers its questions (`q1`, `q2`, ...); the schema does not keep them in that order. */
const NUMBERED = /^q(\d+)$/;

/**
 * The text property that only holds what was typed instead of picking from `row`. It is called like
 * the list with `_other` behind it. Antigravity has one for every question, titled "Other"; other
 * agents leave both of the pair optional.
 */
function ownWordsOf(row: Row, rows: ReadonlyMap<string, Row>): Row | undefined {
  if (row.kind !== 'list') return undefined;
  const partner = rows.get(`${row.name}__other`) ?? rows.get(`${row.name}_other`);
  if (partner?.kind !== 'text' || partner.look.typed) return undefined;
  const isAntigravitys = NUMBERED.test(row.name) && partner.title === 'Other';
  const isOptionalPair = !row.look.multiSelect && !row.isDemanded && !partner.isDemanded;
  return isAntigravitys || isOptionalPair ? partner : undefined;
}

/** In a sentence why not, when the form has a property that cannot be asked as a question, or demands one it doesn't describe. */
export function formAsQuestions(requestedSchema: unknown, message: string): ElicitationForm | string {
  const read = readAskedForm(requestedSchema) ?? { schema: {}, mayBeNull: [] };
  const { properties, required: listed } = read.schema;
  const required: readonly unknown[] = Array.isArray(listed) ? listed : [];
  const rows = new Map<string, Row>();
  for (const [name, property] of Object.entries(asRecord(properties) ?? {})) {
    const schema = asRecord(property) ?? {};
    const control = controlOf(schema);
    if (!control) return `What it wants for "${words(schema['title']) ?? name}" is neither a text, a number, a yes or no, nor a choice.`;
    rows.set(name, {
      ...control,
      name,
      title: words(schema['title']),
      explanation: words(schema['description']),
      isDemanded: required.includes(name),
    });
  }
  const unknown = required.find((name) => typeof name === 'string' && !rows.has(name));
  if (unknown !== undefined) return `It wants "${String(unknown)}" without saying what that is.`;

  const ownWords = new Map([...rows.values()].flatMap((row) => {
    const partner = ownWordsOf(row, rows);
    return partner ? [[row, partner] as const] : [];
  }));
  const partners = new Set(ownWords.values());
  const asked = [...rows.values()].filter((row) => !partners.has(row));
  if (asked.every((row) => NUMBERED.test(row.name))) asked.sort((a, b) => Number(a.name.slice(1)) - Number(b.name.slice(1)));

  const onlyWords = asked.length === 1 ? message.trim() : '';
  const questions = asked.map(({ name, title, explanation, look, isDemanded, mayBeEmpty }, position): ApprovalQuestion => ({
    ...look,
    ...(ownWords.has(asked[position]!) && { allowText: true }),
    ...(title !== undefined && explanation !== undefined && { header: title }),
    question: explanation ?? title ?? (onlyWords || name),
    required: isDemanded && !mayBeEmpty,
  }));
  return {
    summary: message.trim() || (questions[0]?.question ?? ''),
    questions,
    content: (answers) => {
      const filledIn = new Map<string, unknown>();
      for (const [position, row] of asked.entries()) {
        const answer = answers[position] ?? { options: [] };
        const value = row.read(answer);
        if (value !== undefined) filledIn.set(row.name, value);
        else if (row.isDemanded) return undefined;
        const partner = ownWords.get(row);
        if (partner && answer.text && (value === undefined || row.look.multiSelect)) filledIn.set(partner.name, answer.text);
      }
      return withNulls(read, Object.fromEntries(filledIn));
    },
  };
}
