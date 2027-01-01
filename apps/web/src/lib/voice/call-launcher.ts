/** Begins a call with the agent of a chat. What makes it is only loaded with the first one. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { loadPart } from '../lazy-part.ts';
import { errMsg } from '../rpc-helpers.ts';
import { callNow, showCall, type CallControls, type CallNow, type CallState } from './call-state.ts';

const AT_FIRST: CallState = { phase: 'starting', isMuted: false, heard: '', says: '', notes: [], lacks: { writing: false, reading: false } };

/** What plays the answers. To be made by a press, before anything is waited for: else some browsers neither play nor listen. */
export function callSound(): AudioContext | undefined {
  const context = typeof AudioContext === 'undefined' ? undefined : new AudioContext({ latencyHint: 'interactive' });
  void context?.resume().catch(() => {});
  return context;
}

export interface CallWith {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
}

/** Calls the agent of a chat, and ends a call with another one. */
export function beginCall({ client, sessionId }: CallWith, context = callSound()): void {
  const leave = (): void => { void context?.close().catch(() => {}); };
  const before = callNow();
  if (before && before.phase !== 'over') {
    if (before.sessionId === sessionId && before.client === client) {
      leave();
      return;
    }
    before.end();
  }
  const again = (): void => beginCall({ client, sessionId });
  /** What is shown, as long as that is this call. */
  const mine = (): CallNow | undefined => {
    const now = callNow();
    return now?.again === again ? now : undefined;
  };
  const change = (state: Partial<CallNow>): void => {
    const now = mine();
    if (now) showCall({ ...now, ...state });
  };
  const close = (): void => { if (mine()) showCall(undefined); };
  const nothing = (): void => {};
  const loading: CallControls = {
    mute: (isMuted) => change({ isMuted }),
    end: () => {
      leave();
      close();
    },
    hush: nothing, pause: nothing, settle: nothing, renew: nothing, sendAgain: nothing, level: () => 0,
  };
  showCall({ ...AT_FIRST, ...loading, client, sessionId, again, close });
  void loadPart(() => import('./call/call.ts')).then(({ startCall }) => {
    const now = mine();
    if (!now) return;
    change(startCall({ client, sessionId, context }, (state) => {
      // Whoever ended it knows that it is over
      if (state.phase === 'over' && state.why === undefined) close();
      else change(state);
    }, { ...AT_FIRST, isMuted: now.isMuted }));
  }).catch((err: unknown) => change({ phase: 'over', why: errMsg(err) }));
}
