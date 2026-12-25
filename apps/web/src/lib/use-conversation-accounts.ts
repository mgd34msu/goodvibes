import { useEffect, useMemo, useState } from 'react';
import {
  accountChoices,
  accountTrouble,
  loadProgramAccounts,
  type AccountChoice,
  type AccountConversation,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { DriverId, SessionRecord } from '@goodvibes/contracts';
import { accountsOf, FIRST_ACCOUNT, type ProgramAccountSettings } from '@goodvibes/contracts/programs';

export interface ConversationAccounts {
  /** The one that answers; before a conversation exists, the one it will begin with. */
  readonly accountId: string | undefined;
  readonly choices: readonly AccountChoice[];
  /** Its name, where the program has more than one. */
  readonly name: string | undefined;
  /** Why it takes no message now. */
  readonly trouble: string | undefined;
}

/** The accounts of the program a conversation is with. */
export function useConversationAccounts(input: {
  readonly client: GoodVibesClient | null;
  /** As the service last sent them, which it does with the first conversation that is opened. */
  readonly live: readonly ProgramAccountSettings[] | undefined;
  readonly session: SessionRecord | undefined;
  readonly driverId: DriverId;
  readonly acpAgentId: string | undefined;
  readonly projectId: string | undefined;
  readonly hasBegun: boolean;
  /** Somebody is about to choose one. */
  readonly isChoosing: boolean;
}): ConversationAccounts {
  const { client, live, session, driverId, acpAgentId, projectId, hasBegun, isChoosing } = input;
  const [read, setRead] = useState<{ readonly client: GoodVibesClient; readonly accounts: readonly ProgramAccountSettings[] }>();
  const isAsking = isChoosing && live === undefined && driverId !== 'native';
  useEffect(() => {
    if (!client || !isAsking) return undefined;
    let isCurrent = true;
    loadProgramAccounts((method, params, options) => client.call(method, params, options)).then(
      ({ accounts }) => { if (isCurrent) setRead({ client, accounts }); },
      // Without them the program is as it is with one account.
      () => {},
    );
    return () => { isCurrent = false; };
  }, [client, isAsking]);

  const accounts = live ?? (read?.client === client ? read?.accounts : undefined);
  const inUse = accountsOf(accounts, driverId, acpAgentId).find(({ isInUse }) => isInUse)?.id;
  const accountId = session ? session.accountId ?? FIRST_ACCOUNT : inUse;
  return useMemo(() => {
    const conversation: AccountConversation = { driverId, acpAgentId, accountId, projectId, hasBegun };
    const choices = driverId === 'native' ? [] : accountChoices(accounts, conversation);
    return {
      accountId,
      choices,
      name: choices.length > 1 ? choices.find(({ isCurrent }) => isCurrent)?.account.name : undefined,
      trouble: session ? accountTrouble(accounts, conversation) : undefined,
    };
  }, [accounts, driverId, acpAgentId, accountId, projectId, hasBegun, session]);
}
