import type { ShorterState } from '@goodvibes/judgment';
import { attemptText } from './earlier-failures.ts';
import { headAndTail } from './evidence.ts';
import type { ContractAttemptRecord } from './types.ts';

/** What the Judge reads about a deliverable. */
export interface JudgedDeliverable {
  readonly summary: string;
  readonly evidence: string;
  readonly observedToolResults: readonly string[];
  readonly finalAnswer: string;
}

/** An attempt with all it said at the end, not only the start of it, and what it changed. */
export function deliverableOf(attempt: ContractAttemptRecord): JudgedDeliverable {
  // What the last verdict was says nothing about the work.
  const finalAnswer = attemptText(attempt.criteriaCheck === 'unmet' ? { ...attempt, failureReason: undefined } : attempt);
  const changes = [attempt.diffStat, attempt.unifiedDiff].filter((text) => text?.trim()).join('\n\n');
  const evidence = [
    `${attempt.label} (${attempt.driverId}${attempt.model === undefined ? '' : ` / ${attempt.model}`}): ${finalAnswer}`,
    ...(changes ? [`What it changed in the files of the project:\n${changes}`] : []),
  ].join('\n\n');
  return { summary: attempt.summary, evidence, observedToolResults: [evidence], finalAnswer };
}

type Texts = Readonly<Record<string, string | readonly string[]>>;

/** Texts shorter than this are not worth a reference to where they stand already. */
const WORTH_A_REFERENCE = 200;

function eachTextOnce(texts: Texts): Texts {
  const shown: { readonly name: string; readonly text: string }[] = [];
  const once = (name: string, text: string): string => {
    const first = text.length < WORTH_A_REFERENCE ? undefined : shown.find((one) => one.text.includes(text));
    if (first !== undefined) return `This is the text that stands in \`${first.name}\`.`;
    shown.push({ name, text });
    return text;
  };
  return Object.fromEntries(Object.entries(texts).map(([name, value]) => [
    name,
    typeof value === 'string' ? once(name, value) : value.map((text) => once(name, text)),
  ]));
}

/** The longest a text may be so that all of them together have `chars` characters: short ones stay whole. */
function longestOf(lengths: readonly number[], chars: number): number {
  let room = chars;
  let left = lengths.length;
  for (const length of [...lengths].sort((a, b) => a - b)) {
    if (length > room / left) return Math.floor(room / left);
    room -= length;
    left -= 1;
  }
  return Infinity;
}

/**
 * A question's state for the Judge, whole and in the forms it takes for a decision model that can't read all of it at once:
 * with each text only once, then with the beginning and the end of the long ones.
 */
export function judgedState(criteria: readonly string[] | undefined, texts: Texts): {
  readonly state: Record<string, string | string[]>;
  readonly shorter: ShorterState;
  /** How many characters the Judge did not get. */
  readonly leftOut: () => number;
} {
  const withCriteria = (values: Texts): Record<string, string | string[]> => ({
    ...(criteria === undefined ? {} : { acceptanceCriteria: [...criteria] }),
    ...Object.fromEntries(Object.entries(values).map(([name, value]) => [name, typeof value === 'string' ? value : [...value]])),
  });
  const once = eachTextOnce(texts);
  const lengths = Object.values(once).flat().map((text) => text.length);
  const all = lengths.reduce((sum, length) => sum + length, 0);
  let leftOut = 0;
  return {
    state: withCriteria(texts),
    leftOut: () => leftOut,
    shorter: {
      chars: all,
      state: (chars) => {
        const longest = longestOf(lengths, chars);
        const notes: string[] = [];
        leftOut = 0;
        const shown = (name: string, text: string): string => {
          if (text.length <= longest) return text;
          const missing = text.length - longest;
          leftOut += missing;
          notes.push(`\`${name}\` has ${text.length} characters. Here are its beginning and its end; the ${missing} characters between them don't fit into this request. They exist, so don't count them as missing work.`);
          return headAndTail(text, longest).text;
        };
        const values = Object.fromEntries(Object.entries(once).map(([name, value]) => [
          name,
          typeof value === 'string' ? shown(name, value) : value.map((text) => shown(name, text)),
        ]));
        return { ...withCriteria(values), ...(notes.length > 0 ? { leftOut: notes } : {}) };
      },
    },
  };
}
