/** Whether anything is set up that answers in a chat. */
import { useEffect, useState } from 'react';
import { askCanAnswer, type CanAnswer, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { DriverId } from '@goodvibes/contracts';

/** Undefined until the service has said it, and for a chat with another program or a model of its own. */
export function useCanAnswer({ client, isConnected, driverId, model, sessionId }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly driverId: DriverId;
  readonly model: string | undefined;
  readonly sessionId: string | undefined;
}): CanAnswer | undefined {
  const isOpen = driverId === 'native' && model === undefined;
  const [said, setSaid] = useState<CanAnswer>();
  useEffect(() => {
    setSaid(undefined);
    if (!client || !isConnected || !isOpen) return undefined;
    let last = 0;
    const ask = (): void => {
      const at = ++last;
      void askCanAnswer((method, params) => client.call(method, params), { sessionId, driverId: 'native' }).then((now) => { if (at === last) setSaid(now); }, () => {});
    };
    ask();
    const unsubscribe = client.subscribeEvents?.(({ event }) => {
      if (event.type === 'settings.updated' || event.type === 'turn.failed' || (event.type === 'list.updated' && event.list === 'models')) ask();
    });
    return () => {
      last = -1;
      unsubscribe?.();
    };
  }, [client, isConnected, isOpen, sessionId]);
  return said;
}
