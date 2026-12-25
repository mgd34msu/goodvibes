import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { conversationTotal } from '@goodvibes/client-runtime/usage-history';
import type { ConversationUsage } from '@goodvibes/contracts/usage';

/** What the open conversation used since it began, asked for when it is opened and after every reply. */
export function ConversationTotal({ client, sessionId, isAnswering, onNotify }: {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly isAnswering: boolean;
  readonly onNotify: (message: string) => void;
}) {
  const [known, setKnown] = useState<{ readonly sessionId: string; readonly usage: ConversationUsage }>();

  useEffect(() => {
    if (isAnswering) return;
    let isGone = false;
    // Without an answer there is nothing to show here; the usage page tells what is wrong.
    void client.call<ConversationUsage>('usage.conversation', { sessionId })
      .then((usage) => { if (!isGone) setKnown({ sessionId, usage }); })
      .catch(() => {});
    return () => { isGone = true; };
  }, [client, sessionId, isAnswering]);

  const total = known?.sessionId === sessionId ? conversationTotal(known.usage) : undefined;
  return total && (
    <button type="button" className="gv-pill" title={total.long} style={{ cursor: 'pointer', font: 'inherit', fontSize: 'var(--text-xs)' }} onClick={() => onNotify(total.long)}>
      {total.short}
    </button>
  );
}
