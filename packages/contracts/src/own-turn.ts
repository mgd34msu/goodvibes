/**
 * A turn nobody asked for in GoodVibes: the outside program went on by itself. In the place of a
 * message it has the reason. Without zod, so the web app's first load stays small; the schemas are in
 * `core-records.ts`.
 */
import { withoutFileTexts } from './message-files.ts';

/** What made the program go on: one of its helpers, a command, a watcher, other work, or itself. */
export const OWN_TURN_KINDS = ['helper', 'command', 'monitor', 'task', 'program'] as const;
export type OwnTurnKind = (typeof OWN_TURN_KINDS)[number];

/** `update`: it goes on and has said something. */
export const OWN_TURN_RESULTS = ['finished', 'failed', 'cancelled', 'update', 'unknown'] as const;
export type OwnTurnResult = (typeof OWN_TURN_RESULTS)[number];

export interface OwnTurnCause {
  readonly kind: OwnTurnKind;
  readonly result: OwnTurnResult;
  /** The first line of the command or task, cut to a line's length. */
  readonly name?: string | undefined;
  /** The whole of what `name` leaves out something of. */
  readonly fullName?: string | undefined;
  readonly exitCode?: number | undefined;
  /** The call that started a helper, which the earlier reply shows with the helper's work. */
  readonly callId?: string | undefined;
}

export interface OwnTurnReason {
  /** The program already does the turn and is sent nothing. Otherwise GoodVibes tells it what has ended. */
  readonly isHeld: boolean;
  readonly causes: readonly OwnTurnCause[];
}

/** How the id of a note begins that says that such a turn, or what the program did in it, is missing. */
export const MISSING_OWN_TURN_NOTE = 'own-turn-';

const MAX_NAME_CHARS = 80;
const MAX_NAMED_CAUSES = 3;

/** The two forms of a name: what stands in the line, and all of it when that is more. */
export function ownTurnName(text: string | undefined): Pick<OwnTurnCause, 'name' | 'fullName'> {
  const whole = text?.trim();
  if (!whole) return {};
  const line = whole.split('\n', 1)[0]!.trimEnd();
  const characters = [...line];
  const name = characters.length > MAX_NAME_CHARS ? `${characters.slice(0, MAX_NAME_CHARS - 1).join('').trimEnd()}…` : line;
  return { name, ...(name === whole ? {} : { fullName: whole }) };
}

/** How it went as a whole: the worst that happened, and finished only when everything has. */
export function ownTurnResult(causes: readonly OwnTurnCause[]): OwnTurnResult {
  const results = new Set(causes.map(({ result }) => result));
  const worst = (['failed', 'cancelled'] as const).find((result) => results.has(result));
  if (worst) return worst;
  if (results.size === 1 && results.has('finished')) return 'finished';
  return results.has('update') ? 'update' : 'unknown';
}

const KIND_NAMES: Record<Exclude<OwnTurnKind, 'program'>, readonly [one: string, many: string]> = {
  helper: ['Helper', 'helpers'],
  command: ['Command', 'commands'],
  monitor: ['Monitor', 'monitors'],
  task: ['Background task', 'background tasks'],
};

const RESULT_WORDS: Record<OwnTurnResult, string> = {
  finished: 'finished',
  failed: 'failed',
  cancelled: 'was stopped',
  update: 'has news',
  unknown: 'ended',
};

function causeText({ kind, result, name, exitCode }: OwnTurnCause, program: string): string {
  const what = kind === 'program' ? `${program} went on by itself` : `${KIND_NAMES[kind][0]} ${RESULT_WORDS[result]}`;
  const code = exitCode === undefined ? '' : ` (exit code ${exitCode})`;
  return `${what}${code}${name ? `: ${name}` : ''}`;
}

/** The line that stands where a message would. `program` is what people call it. */
export function ownTurnText({ causes }: OwnTurnReason, program: string): string {
  const [first] = causes;
  if (first && causes.length === 1) return causeText(first, program);
  if (causes.length <= MAX_NAMED_CAUSES && causes.every(({ name }) => name)) {
    return causes.map((cause) => causeText(cause, program)).join(' · ');
  }
  const kinds = new Set(causes.map(({ kind }) => kind));
  const kind = first && kinds.size === 1 && first.kind !== 'program' ? KIND_NAMES[first.kind][1] : KIND_NAMES.task[1];
  const counts = OWN_TURN_RESULTS.flatMap((result) => {
    const count = causes.filter((cause) => cause.result === result).length;
    if (count === 0) return [];
    const word = result === 'cancelled' ? 'stopped' : result === 'update' ? 'with news' : result === 'unknown' ? 'ended' : result;
    return [`${count} ${word}`];
  });
  return `${causes.length} ${kind}: ${counts.join(', ')}`;
}

/**
 * What people read of a stored message: of their own what they wrote, without the texts of the files it names, and of an own
 * turn its line, not what the program was sent.
 */
export function shownMessage({ role = 'user', content, ownTurn }: {
  /** Missing for a message that waits to be sent. */
  readonly role?: string | undefined;
  readonly content: string;
  readonly ownTurn?: OwnTurnReason | undefined;
}): string {
  if (ownTurn && !ownTurn.isHeld) return ownTurnText(ownTurn, 'The program');
  return role === 'user' ? withoutFileTexts(content).text : content;
}

/** The names the line leaves something out of, whole. */
export function ownTurnDetail({ causes }: OwnTurnReason): string | undefined {
  const isCounted = causes.length > MAX_NAMED_CAUSES || (causes.length > 1 && causes.some(({ name }) => !name));
  const lines = causes.flatMap(({ name, fullName }) => fullName ?? (isCounted ? name : undefined) ?? []);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
