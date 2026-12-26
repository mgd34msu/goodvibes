import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { conversationTotal } from '@goodvibes/client-runtime/usage-history';
import type { ConversationUsage } from '@goodvibes/contracts/usage';

/** What a conversation used since it began. Asked for when it is shown, and again when `state` is another one. */
function useConversationTotal(client: GoodVibesClient | null, sessionId: string | undefined, state: string, isAtRest: boolean): ReturnType<typeof conversationTotal> {
  const [known, setKnown] = useState<{ readonly sessionId: string; readonly usage: ConversationUsage }>();

  useEffect(() => {
    if (!client || !sessionId || !isAtRest) return;
    let isGone = false;
    // Without an answer there is nothing to show here; the usage page tells what is wrong.
    void client.call<ConversationUsage>('usage.conversation', { sessionId })
      .then((usage) => { if (!isGone) setKnown({ sessionId, usage }); })
      .catch(() => {});
    return () => { isGone = true; };
  }, [client, sessionId, state, isAtRest]);

  return known && known.sessionId === sessionId ? conversationTotal(known.usage) : undefined;
}

/** What the open conversation used since it began, asked for when it is opened and after every reply. */
export function ConversationTotal({ client, sessionId, isAnswering, onNotify }: {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly isAnswering: boolean;
  readonly onNotify: (message: string) => void;
}) {
  const total = useConversationTotal(client, sessionId, '', !isAnswering);
  return total && (
    <button type="button" className="gv-pill" title={total.long} style={{ cursor: 'pointer', font: 'inherit', fontSize: 'var(--text-xs)' }} onClick={() => onNotify(total.long)}>
      {total.short}
    </button>
  );
}

/** The tokens and the cost of an attempt at a contract, which works in a conversation of its own. */
export function AttemptTotal({ client, sessionId, state }: {
  readonly client: GoodVibesClient | null;
  readonly sessionId: string | undefined;
  readonly state: string;
}) {
  const total = useConversationTotal(client, sessionId, state, true);
  return total && <span title={total.long}>{total.both}</span>;
}
