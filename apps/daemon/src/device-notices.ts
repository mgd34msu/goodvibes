/**
 * What the user's devices are told: what each notification is about, whether that is still so when it has to be tried
 * again, and where it stands when it did not arrive.
 */
import { z } from 'zod';
import type { EventSink } from '@goodvibes/kernel';
import type { NoticeHooks, UndeliveredNotice } from '@goodvibes/mod-remote-access';
import type { DaemonLiveServices } from './daemon-context.ts';
import type { PhoneCommandStore } from './phone-command-store.ts';

/** Of two about the same, only the later one is still brought to a device that was away. */
export type NoticeAbout =
  | `${'approval' | 'assistant' | 'bank' | 'browser' | 'chat' | 'ci' | 'request' | 'mail' | 'dates'}:${string}`
  | 'memories'
  | 'decisions';

function partsOf(about: string): { readonly kind: string; readonly id: string } {
  const at = about.indexOf(':');
  return { kind: at === -1 ? about : about.slice(0, at), id: about.slice(at + 1) };
}

const UNDELIVERED = 'push.notify';

const UndeliveredSchema = z.object({
  deviceId: z.string(),
  title: z.string(),
  body: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
  about: z.string(),
  scopes: z.array(z.string()),
});

export class DeviceNotices implements NoticeHooks {
  constructor(
    private readonly sink: EventSink,
    private readonly live: Pick<
      DaemonLiveServices, 'remoteAccessService' | 'ciWatchService' | 'dateReminders' | 'activeBrowserHandle' | 'activePaymentsHandle' | 'assistant'
    >,
    private readonly requests: Pick<PhoneCommandStore, 'get'>,
    private readonly now: () => number,
  ) {}

  readonly isStillSo = ({ about, createdAt }: { readonly about: string; readonly createdAt: number }): boolean => {
    const { kind, id } = partsOf(about);
    switch (kind) {
      case 'approval': return this.sink.getApproval(id)?.status === 'pending';
      case 'assistant': return this.live.assistant?.isUnread(id) === true;
      case 'bank': return this.live.activePaymentsHandle?.windows.getWindow(id)?.state === 'awaiting_security_code';
      case 'browser': return this.live.activeBrowserHandle?.views.list()
        .some(({ sessionId, asks, takenOverAt }) => sessionId === id && asks !== undefined && takenOverAt === undefined) === true;
      case 'chat': return this.isLastWord(id, createdAt);
      case 'ci': return this.live.ciWatchService?.get(id)?.lastStatus === 'failing';
      case 'request': return this.requests.get(id, this.now())?.status === 'pending';
      case 'dates': return this.live.dateReminders?.areStillSo(id, createdAt) === true;
      default: return true;
    }
  };

  readonly onArrived = ({ about }: { readonly about: string }): void => {
    const { kind, id } = partsOf(about);
    if (kind === 'dates') this.live.dateReminders?.given(id);
  };

  readonly onUndelivered = ({ reason, attempts, ...notice }: UndeliveredNotice): void => {
    this.sink.addDeadLetter({
      kind: UNDELIVERED,
      payload: { ...notice, text: `${notice.title}\n${notice.body}` },
      error: reason,
      attempts,
      sameIn: 'deviceId',
    });
  };

  /** "Try it again" there. Whether it arrives now shows on the device, or again in that list. */
  readonly tryAgain = {
    kind: UNDELIVERED,
    handler: ({ payload }: { readonly payload: Readonly<Record<string, unknown>> }): void => {
      const remote = this.live.remoteAccessService;
      if (!remote) throw new Error('Reaching this computer from other devices is switched off, and notifications need it.');
      const notice = UndeliveredSchema.parse(payload);
      if (remote.notify(notice) > 0) return;
      throw new Error(remote.isDeviceActive(notice.deviceId)
        ? 'This device takes no notifications any more. Switch them on there again.'
        : 'This device is not paired any more.');
    },
  };

  /** Nothing was written in the chat since, and the agent is not at work in it. */
  private isLastWord(sessionId: string, since: number): boolean {
    const session = this.sink.getSession(sessionId);
    if (!session || session.status === 'closed' || session.activeTurnId) return false;
    return this.sink.db.query("SELECT 1 FROM messages WHERE session_id = ? AND role = 'user' AND created_at > ? LIMIT 1").get(sessionId, since) === null;
  }
}
