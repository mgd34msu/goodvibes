/** The call this window is on, for every part of the page that shows it. `call-launcher.ts` begins one. */
import { useSyncExternalStore } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

export type CallPhase =
  | 'starting'
  /** It hears, and nobody speaks. */
  | 'listening'
  /** The person speaks. */
  | 'hearing'
  /** What was said is with the agent, which has not begun to answer. */
  | 'thinking'
  | 'speaking'
  /** Something else has the microphone, such as a call on the phone. */
  | 'taken'
  /** The service isn't reached. It goes on by itself. */
  | 'away'
  | 'over';

/** What was said and did not get into the chat. */
export interface UnsentWords {
  readonly text: string;
  readonly why: string;
}

export interface CallState {
  readonly phase: CallPhase;
  readonly isMuted: boolean;
  /** What the person says, or said last. */
  readonly heard: string;
  /** What the agent is saying. */
  readonly says: string;
  /** What doesn't work, and why, or what does it instead. */
  readonly notes: readonly string[];
  /** The speech services that are missing. The browser does it then, as far as it can. */
  readonly lacks: { readonly writing: boolean; readonly reading: boolean };
  /** It began at that time, by `Date.now()`. */
  readonly begunAt?: number | undefined;
  readonly unsent?: UnsentWords | undefined;
  /** Why it is over, when the person didn't end it. */
  readonly why?: string | undefined;
  /** Voice is switched off in GoodVibes. */
  readonly isOff?: boolean | undefined;
}

/** What can be done with it. */
export interface CallControls {
  readonly mute: (isMuted: boolean) => void;
  /** Says no more of this answer. */
  readonly hush: () => void;
  readonly end: () => void;
  /** Holds it while something else has the microphone or speaks, such as a dictation. */
  readonly pause: (isPaused: boolean) => void;
  /** The agent has nothing more to say. */
  readonly settle: () => void;
  /** Uses a speech service that was set up in the meantime. */
  readonly renew: () => void;
  readonly sendAgain: () => void;
  /** How loud the microphone is, from 0 to 1. */
  readonly level: () => number;
}

export interface CallNow extends CallState, CallControls {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  /** Once it is over: the same again. */
  readonly again: () => void;
  /** Once it is over: it isn't shown any more. */
  readonly close: () => void;
}

let now: CallNow | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** Of a call itself. */
export function showCall(next: CallNow | undefined): void {
  now = next;
  for (const listener of listeners) listener();
}

export const useCallNow = (): CallNow | undefined => useSyncExternalStore(subscribe, () => now, () => undefined);
export const callNow = (): CallNow | undefined => now;
