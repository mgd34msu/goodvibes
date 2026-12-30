/** What stands above every page once the app has started: the call that goes on elsewhere, and what the user should know. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ClientStore } from '../lib/client-store.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { CallElsewhere } from './CallElsewhere.tsx';
import { CopiedHomeBanner } from './CopiedHome.tsx';
import { DateReminders } from './DateReminders.tsx';

export function AbovePage({ connectionId, shownChatId, onOpenChat, ...props }: {
  /** Another one for each computer that is opened. */
  readonly connectionId: string;
  readonly shownChatId: string | undefined;
  readonly onOpenChat: (sessionId: string) => void;
  readonly client: GoodVibesClient | null;
  readonly store: ClientStore;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  return (
    <>
      <CallElsewhere key={connectionId} store={props.store} shownChatId={shownChatId} onOpen={onOpenChat} />
      <CopiedHomeBanner {...props} />
      <DateReminders {...props} />
    </>
  );
}
