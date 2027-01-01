/** The assistant as this window knows it, for every part of the page that shows it. `AssistantStateSync.tsx` reads it. */
import { useSyncExternalStore } from 'react';
import type { AssistantAbout, AssistantLook, AssistantSettings, AssistantState } from '@goodvibes/contracts';
import type { Reading } from './use-readings.ts';

export interface AssistantHere {
  /** Missing until it was read, and while the assistant is switched off. */
  readonly state: AssistantState | undefined;
  /** What it is called, also while the rest isn't known. */
  readonly name: string;
  /** Missing as long as it isn't known how it looks. */
  readonly look: AssistantLook | undefined;
  /** Its picture as a data address, when it has one and that is loaded. */
  readonly picture: string | undefined;
  readonly reading: Reading | undefined;
  /** There was never one here, and its part of GoodVibes is off like everything optional, or being switched on. */
  readonly begins: 'new' | 'switchingOn' | undefined;
  /** Changes its settings. They show at once, and are as they were again when the service refuses that. Gives whether they are saved. */
  readonly change: (settings: Partial<AssistantSettings>) => Promise<boolean>;
  /** Shows what another call has answered, before the service tells of it. */
  readonly put: (state: AssistantState) => void;
  /** Reads it again after a press. */
  readonly load: () => void;
  /** Its chat, or the page to set it up while there is none. */
  readonly open: () => void;
  /** Opens its chat and calls it. */
  readonly call: () => void;
  /** Its list, or the same page. */
  readonly openList: () => void;
  readonly openSettings: () => void;
  readonly openMemory: () => void;
  readonly openChannels: () => void;
  /** Shows the mail, the event and so on that something of the assistant is about. */
  readonly openAbout: (about: AssistantAbout) => void;
}

let here: AssistantHere | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Nothing when this window has none, as on a device that may not do everything. */
export function showAssistant(next: AssistantHere | undefined): void {
  here = next;
  for (const listener of listeners) listener();
}

/** Whether somebody has the end of its chat in sight. The chat knows it, while it is open. */
let seesEnd: (() => boolean) | undefined;
export function tellAssistantEnd(isSeen: () => boolean): () => void {
  seesEnd = isSeen;
  return () => { if (seesEnd === isSeen) seesEnd = undefined; };
}
/** So many of its messages nobody has seen. What comes at the end of the chat while that is in sight is read as it comes. */
export const unseenOf = (state: AssistantState | undefined): number => (state && state.unread > 0 && !seesEnd?.() ? state.unread : 0);

/** For something that is pressed. */
export const assistantNow = (): AssistantHere | undefined => here;

export const useAssistant = (): AssistantHere | undefined => useSyncExternalStore(subscribe, () => here, () => undefined);
