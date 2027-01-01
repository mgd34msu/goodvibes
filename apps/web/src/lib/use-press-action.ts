import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientCalls, type Notify } from './use-client-calls.ts';

/** For a button whose effect is seen at once, so that only a failure is said. One press at a time. */
export function usePress(client: GoodVibesClient | null, onNotify: Notify): {
  readonly press: (work: (client: GoodVibesClient) => Promise<unknown>) => void;
  readonly isBusy: boolean;
} {
  const [isBusy, setBusy] = useState(false);
  const { run } = useClientCalls(client, onNotify, () => setBusy(false));
  return {
    isBusy,
    press: (work) => {
      if (isBusy) return;
      setBusy(true);
      void run(work).then(() => setBusy(false));
    },
  };
}
