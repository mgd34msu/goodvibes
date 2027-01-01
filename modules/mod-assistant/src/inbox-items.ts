/** What comes in from the user's mail, calendar, dates, checks and schedules, until the assistant has looked at it. */
import { firstChars, type AssistantLooksAt, type AssistantSource } from '@goodvibes/contracts';
import { CALL_LIMIT_MS, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { newThingBattery } from './batteries.ts';
import type { OutsideSource } from './external-text.ts';

/** How much of a text the decision model gets. */
const SORTED_CHARS = 2_000;

/** Something new, as it is handed to the assistant. */
export interface NewThing {
  readonly source: AssistantSource;
  /** The same for the same thing on each of the user's machines, so that it is looked at once. */
  readonly key: string;
  /** Its id in the module it comes from, for the control that opens it. */
  readonly id?: string | undefined;
  readonly title: string;
  readonly text: string;
  /** When it came, if that was before now. */
  readonly at?: number | undefined;
  /** Which way the text came and who wrote it, when that is somebody outside. */
  readonly from?: OutsideSource | undefined;
  /** For a text that an agent wrote: what that agent had read from outside. */
  readonly readFrom?: readonly OutsideSource[] | undefined;
}

export interface Thing extends Omit<NewThing, 'key' | 'at'> {
  readonly at: number;
  readonly state:
    | 'new'
    /** The decision model hasn't said what to do with it: it is looked at with all others like it. */
    | 'unsorted'
    | 'look'
    | 'briefing'
    /** A look is at it. */
    | 'inLook';
}

/** Where a thing comes from outside. */
export const outsideOf = ({ from, readFrom = [] }: Thing): OutsideSource[] => [...(from ? [from] : []), ...readFrom];

const SWITCH_OF: Partial<Record<AssistantSource, keyof AssistantLooksAt>> = {
  mail: 'mail', calendar: 'calendar', date: 'dates', check: 'checks', automation: 'automation',
};

export function isLookedAt(source: AssistantSource, looksAt: AssistantLooksAt): boolean {
  const name = SWITCH_OF[source];
  return name === undefined || looksAt[name];
}

/** What becomes of a new thing. Without an answer of the decision model it is `unsorted`; where the model isn't sure, it is kept. */
export async function sortThing(
  port: JudgmentPort | undefined,
  { source, from, title, text }: Thing,
  { now, list }: { readonly now: string; readonly list: readonly string[] },
  stop: AbortSignal,
): Promise<'look' | 'briefing' | 'nothing' | 'unsorted'> {
  if (!port) return 'unsorted';
  try {
    const { readings } = await withCallLimit(port, CALL_LIMIT_MS, stop, (signal) => newThingBattery.run(port, {
      now,
      list: [...list],
      thing: { kind: source, ...(from ? { from: from.origin } : {}), title, text: firstChars(text, SORTED_CHARS) },
    }, { site: 'mod-assistant.new-thing', signal }));
    const { outcome, choice } = readings.now;
    return outcome === 'act' ? choice : 'briefing';
  } catch {
    // The error shows where every failure of the decision model does.
    return 'unsorted';
  }
}
