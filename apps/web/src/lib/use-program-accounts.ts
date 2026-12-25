import { useCallback, useEffect, useRef, useState } from 'react';
import { loadProgramAccounts, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { ProgramAccountList, ProgramAccountSettings } from '@goodvibes/contracts/programs';
import { errMsg } from './rpc-helpers.ts';

export interface KnownProgramAccounts {
  readonly accounts: readonly ProgramAccountSettings[] | undefined;
  readonly shortening: ProgramAccountList['shortening'];
  readonly machine: string | undefined;
  readonly problem: string | undefined;
  /** `true`: also try the references into a password manager once more. Returns the accounts as they are now. */
  readonly read: (again?: boolean) => Promise<readonly ProgramAccountSettings[] | undefined>;
}

/** The accounts of the outside programs: read when a view opens, then as the service sends them (`live`). */
export function useProgramAccounts(client: GoodVibesClient, live: readonly ProgramAccountSettings[] | undefined): KnownProgramAccounts {
  const [answer, setAnswer] = useState<{ readonly list: ProgramAccountList; readonly live: typeof live }>();
  const [problem, setProblem] = useState<string>();
  const shownClient = useRef<GoodVibesClient | undefined>(undefined);
  const latest = useRef(live);
  latest.current = live;

  const read = useCallback(async (again = false): Promise<readonly ProgramAccountSettings[] | undefined> => {
    try {
      const list = await loadProgramAccounts((method, params, options) => client.call(method, params, options), again);
      if (shownClient.current !== client) return undefined;
      setAnswer({ list, live: latest.current });
      setProblem(undefined);
      return list.accounts;
    } catch (err) {
      if (shownClient.current === client) setProblem(errMsg(err));
      return undefined;
    }
  }, [client]);

  useEffect(() => {
    shownClient.current = client;
    void read();
    return () => { shownClient.current = undefined; };
  }, [client, read]);

  return {
    // What the service has sent since is newer than the answer.
    accounts: answer && (live === undefined || answer.live === live) ? answer.list.accounts : live,
    shortening: answer?.list.shortening ?? {},
    machine: answer?.list.machine,
    problem,
    read,
  };
}
