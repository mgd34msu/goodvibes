import { useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientCalls, useWhyFailed, type Notify } from './use-client-calls.ts';
import { useIsThere } from './use-on-change.ts';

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
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setBusy(false);
    onReset?.();
  });
  const whyFailed = useWhyFailed();
  const isThere = useIsThere();
  const clientNow = useRef(client);
  clientNow.current = client;
  const act: Act = async (work) => {
    if (isBusy) return false;
    setBusy(true);
    const isDone = await run(() => work().catch((err: unknown) => {
      const why = whyFailed(err);
      if (why && !isThere.current && clientNow.current === client) tellError(why);
      throw err;
    }), (done) => {
      const { said, modelFailed, isPartly }: Exclude<Done, string> = typeof done === 'string' ? { said: done } : done;
      onNotify(said, modelFailed || isPartly ? 'error' : 'success');
    });
    setBusy(false);
    return isDone;
  };
  return { act, isBusy: isBusy || !client };
}
