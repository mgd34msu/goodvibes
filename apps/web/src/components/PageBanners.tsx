/** What stands above every page once the app has started: the call that goes on elsewhere, and what the user should know. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ClientStore } from '../lib/client-store.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { OngoingCallBar } from './OngoingCallBar.tsx';
import { CopiedHomeBanner } from './ClonedInstall.tsx';
import { DateReminders } from './DateReminders.tsx';

export function PageBanners({ connectionId, shownChatId, onOpenChat, ...props }: {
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
      <OngoingCallBar key={connectionId} store={props.store} shownChatId={shownChatId} onOpen={onOpenChat} />
      <CopiedHomeBanner {...props} />
      <DateReminders {...props} />
    </>
  );
}
