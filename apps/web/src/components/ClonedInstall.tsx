/** What runs by itself in an installation that was copied, and whether it does so here too. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { COPIED_HOME_SAID, copiedHomeText, type CopiedHome } from '@goodvibes/contracts/cloned-install';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { WithFullRights } from '../lib/rights.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';

/** The sentence, a button that stops all of it here, and one that lets both run. Settings has it as long as there is a choice. */
export function CopiedHomeChoice({ client, copiedHome, isConnected, later = '', onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly copiedHome: CopiedHome;
  readonly isConnected: boolean;
  /** Where it can be changed again, said once it is done. */
  readonly later?: string | undefined;
  readonly onNotify: Notify;
}) {
  const [isSending, setIsSending] = useState(false);
  const { run } = useClientCalls(client, onNotify, () => setIsSending(false));
  const { running, stopped, isOpen } = copiedHome;
  const decide = async (runsHere: boolean): Promise<void> => {
    setIsSending(true);
    await run((c) => c.call('daemon.copy.decide', { runsHere }), () => {
      onNotify(`${COPIED_HOME_SAID[runsHere ? 'run' : 'stop']}.${later}`, 'success');
    });
    setIsSending(false);
  };
  const isOff = !isConnected || isSending;
  return (
    <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
      <span style={{ flex: '1 1 260px' }}>{copiedHomeText(copiedHome)}</span>
      <WithFullRights><span className="gv-row" style={{ flexWrap: 'wrap' }}>
        {running.length > 0 && (
          <button type="button" className="gv-btn" disabled={isOff} onClick={() => void decide(false)}>Stop Here</button>
        )}
        {(isOpen || stopped.length > 0) && (
          <button type="button" className="gv-btn" disabled={isOff} onClick={() => void decide(true)}>{isOpen ? 'Let Both Run' : 'Start Here'}</button>
        )}
      </span></WithFullRights>
    </div>
  );
}

/** Stands on every page until the user has said how it should be. */
export function CopiedHomeBanner({ client, store, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly store: ClientStore;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const copiedHome = useClientStore(store, (state) => state.copiedHome);
  if (!copiedHome?.isOpen) return null;
  return (
    <div className="gv-card gv-reminders" role="status" aria-label="This is a copy">
      <CopiedHomeChoice
        client={client} copiedHome={copiedHome} isConnected={isConnected} onNotify={onNotify}
        later=" You can change that in Settings under Diagnostics."
      />
    </div>
  );
}
