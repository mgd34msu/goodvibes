/** The forms of OpenCode 2, in which its agent and its tools ask the user, as cards with questions. */
import type { ApprovalAnswer, ApprovalQuestion } from '@goodvibes/contracts';
import { answerValues } from '@goodvibes/driver-core';

type Fields = Readonly<Record<string, unknown>>;

export interface OpenCodeFormCard {
  readonly questions: readonly ApprovalQuestion[];
  /** The body of the reply to the form. */
  readonly reply: (answers: readonly ApprovalAnswer[]) => { readonly answer: Readonly<Record<string, string | readonly string[]>> };
}

interface FormField {
  readonly key: string;
  readonly isList: boolean;
  /** What OpenCode calls the choices, in the order they are shown. */
  readonly values: readonly string[];
  readonly question: ApprovalQuestion;
}

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

const words = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** Undefined when the form has a field that a card has no place for. */
export function openCodeFormCard(form: Fields): OpenCodeFormCard | undefined {
  const listed: readonly unknown[] = Array.isArray(form['fields']) ? form['fields'] : [];
  const fields = listed.map((field) => formField(record(field)));
  if (fields.length === 0 || !fields.every((field) => field !== undefined)) return undefined;
  return {
    questions: fields.map(({ question }) => question),
    reply: (answers) => ({
      answer: Object.fromEntries(fields.flatMap(({ key, isList, values }, index) => {
        const chosen = answerValues(values, answers[index]);
        const last = chosen.at(-1);
        // A question that was left open is left out; OpenCode says so when it needs an answer.
        return last === undefined ? [] : [[key, isList ? chosen : last] as const];
      })),
    }),
  };
}

function formField(field: Fields): FormField | undefined {
  const key = words(field['key']);
  const isList = field['type'] === 'multiselect';
  const dependsOn: unknown = field['when'];
  if (!key || (!isList && field['type'] !== 'string') || field['hidden'] === true) return undefined;
  if (Array.isArray(dependsOn) ? dependsOn.length > 0 : Boolean(dependsOn)) return undefined;

  const listed: readonly unknown[] = Array.isArray(field['options']) ? field['options'] : [];
  const options = listed.map(record).flatMap(({ value, label, description }) => {
    if (typeof value !== 'string') return [];
    const about = words(description);
    return [{ value, shown: { label: words(label) ?? value, ...(about ? { description: about } : {}) } }];
  });
  const title = words(field['title']);
  const description = words(field['description']);
  return {
    key,
    isList,
    values: options.map(({ value }) => value),
    question: {
      ...(title && description ? { header: title } : {}),
      question: description ?? title ?? key,
      options: options.map(({ shown }) => shown),
      multiSelect: isList,
      allowText: field['custom'] === true || options.length === 0,
      required: field['required'] === true,
      ...selections('minSelections', field['minItems']),
      ...selections('maxSelections', field['maxItems']),
    },
  };
}

function selections(name: 'minSelections' | 'maxSelections', count: unknown): Partial<ApprovalQuestion> {
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? { [name]: count } : {};
}
