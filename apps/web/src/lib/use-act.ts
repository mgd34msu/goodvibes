import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientCalls, type Notify } from './use-client-calls.ts';

/**
 * What was done, in a sentence. `modelFailed`: without the decision model that is set, since that gave no answer.
 * `isPartly`: a part of it was not done, and the sentence says which.
 */
type Done = string | { readonly said: string; readonly modelFailed?: boolean; readonly isPartly?: boolean };

/** Does something and gives a sentence that says what was done. False when it failed. */
export type Act = (run: () => Promise<Done>) => Promise<boolean>;

/** What a part of a screen does for the person, one thing at a time. What was done is said, or why it was not. */
export function useAct(client: GoodVibesClient | null, onNotify: Notify, onReset?: () => void): {
  readonly act: Act;
  readonly isBusy: boolean;
} {
  const [isBusy, setBusy] = useState(false);
  const { run } = useClientCalls(client, onNotify, () => {
    setBusy(false);
    onReset?.();
  });
  const act: Act = async (work) => {
    if (isBusy) return false;
    setBusy(true);
    const isDone = await run(work, (done) => {
      const { said, modelFailed, isPartly }: Exclude<Done, string> = typeof done === 'string' ? { said: done } : done;
      onNotify(said, modelFailed || isPartly ? 'error' : 'success');
    });
    setBusy(false);
    return isDone;
  };
  return { act, isBusy: isBusy || !client };
}
