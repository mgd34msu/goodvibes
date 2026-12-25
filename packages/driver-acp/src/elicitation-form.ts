/**
 * An agent can send a form (`elicitation/create`). GoodVibes has no form screen: every property of the
 * form's schema becomes one question on the card, and the answers go back as the form's content.
 */
import type { ApprovalAnswer, ApprovalQuestion } from '@goodvibes/contracts';
import { asRecord } from './protocol.ts';

export interface ElicitationForm {
  /** None when the form has no properties: the agent only wants it approved or declined. */
  readonly questions: readonly ApprovalQuestion[];
  /** What the agent gets back, or nothing when something it demands is missing or not allowed. */
  readonly content: (answers: readonly ApprovalAnswer[]) => Readonly<Record<string, unknown>> | undefined;
}

type Schema = Readonly<Record<string, unknown>>;

/** How one property is asked, and what an answer to it means. */
interface Control {
  readonly look: Pick<ApprovalQuestion, 'options' | 'multiSelect' | 'minSelections' | 'maxSelections' | 'allowText'>;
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

/** The entries of a list to pick from: bare strings, or objects with a `const` and how to show it. */
class PickList {
  private constructor(
    readonly values: readonly string[],
    readonly options: ApprovalQuestion['options'],
  ) {}

  static from(entries: unknown): PickList | undefined {
    if (!Array.isArray(entries) || !entries.length) return undefined;
    const shown = new Map<string, number>();
    const rows = entries.map((entry) => {
      const { const: value = entry, title, description } = asRecord(entry) ?? {};
      const label = words(title) ?? words(value) ?? JSON.stringify(value);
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
    return values.every((value) => typeof value === 'string') ? new PickList(values, rows.map((row) => row.option)) : undefined;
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

const freeText: Control = { kind: 'text', look: { options: [], allowText: true }, read: ({ text }) => text };

const yesOrNo: Control = {
  look: { options: [{ label: 'Yes' }, { label: 'No' }] },
  read: ({ options: [first] }) => (first === undefined ? undefined : first === 0),
};

const typedNumber = (isAllowed: (value: number) => boolean): Control => ({
  look: { options: [], allowText: true },
  read: ({ text }) => {
    const value = words(text) === undefined ? Number.NaN : Number(text);
    return isAllowed(value) ? value : undefined;
  },
});

function controlOf(schema: Schema): Control | undefined {
  const { type } = schema;
  if (type === 'boolean') return yesOrNo;
  if (type === 'number') return typedNumber(Number.isFinite);
  // Past the safe integers the agent would get another number than the one typed.
  if (type === 'integer') return typedNumber(Number.isSafeInteger);
  if (type === 'string') {
    const entries = schema['oneOf'] ?? schema['enum'] ?? undefined;
    return entries === undefined ? freeText : PickList.from(entries)?.pickOne();
  }
  if (type !== 'array') return undefined;
  const { anyOf, enum: plain } = asRecord(schema['items']) ?? {};
  const { minItems: least, maxItems: most } = schema;
  return PickList.from(anyOf ?? plain)?.pickSeveral(
    typeof least === 'number' ? least : 0,
    typeof most === 'number' ? most : Number.POSITIVE_INFINITY,
  );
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
  if (partner?.kind !== 'text') return undefined;
  const isAntigravitys = NUMBERED.test(row.name) && partner.title === 'Other';
  const isOptionalPair = !row.look.multiSelect && !row.isDemanded && !partner.isDemanded;
  return isAntigravitys || isOptionalPair ? partner : undefined;
}

/** Nothing when the form has a property that cannot be asked as a question. */
export function formAsQuestions(requestedSchema: unknown, message: string): ElicitationForm | undefined {
  const { properties, required } = asRecord(requestedSchema) ?? {};
  const rows = new Map<string, Row>();
  for (const [name, property] of Object.entries(asRecord(properties) ?? {})) {
    const schema = asRecord(property) ?? {};
    const control = controlOf(schema);
    if (!control) return undefined;
    rows.set(name, {
      ...control,
      name,
      title: words(schema['title']),
      explanation: words(schema['description']),
      isDemanded: Array.isArray(required) && required.includes(name),
    });
  }

  const ownWords = new Map([...rows.values()].flatMap((row) => {
    const partner = ownWordsOf(row, rows);
    return partner ? [[row, partner] as const] : [];
  }));
  const partners = new Set(ownWords.values());
  const asked = [...rows.values()].filter((row) => !partners.has(row));
  const isNumbered = asked.every((row) => NUMBERED.test(row.name));
  if (isNumbered) asked.sort((a, b) => Number(a.name.slice(1)) - Number(b.name.slice(1)));

  return {
    questions: asked.map((row, position) => {
      // Antigravity puts the question itself into the title.
      const isTitleTheQuestion = isNumbered && row.explanation === undefined && row.title !== undefined;
      return {
        ...row.look,
        ...(ownWords.has(row) && { allowText: true }),
        header: (isTitleTheQuestion ? undefined : row.title) ?? `Question ${position + 1}`,
        question: (isTitleTheQuestion ? row.title : row.explanation) ?? (message || row.name),
        required: row.isDemanded && !row.mayBeEmpty,
      };
    }),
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
      return Object.fromEntries(filledIn);
    },
  };
}
