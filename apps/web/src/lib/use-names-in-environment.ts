/** Which keys are taken from the environment GoodVibes was started with, for what stands beside the fields for them. */
import { useEffect, useState } from 'react';
import { readNamesInEnvironment, type GoodVibesClient } from '@goodvibes/client-runtime';

/** Read each time such fields are opened. */
export function useNamesInEnvironment(client: GoodVibesClient | null, isShown: boolean): readonly string[] {
  const [names, setNames] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!client || !isShown) return undefined;
    let isOver = false;
    void readNamesInEnvironment((method, params) => client.call(method, params)).then((read) => { if (!isOver) setNames(read); });
    return () => { isOver = true; };
  }, [client, isShown]);
  return names;
}
