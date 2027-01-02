/** Tells the user's devices of a mail they wait for: once, also when several of the user's machines fetch it. */
import { createHash } from 'node:crypto';
import { firstChars } from '@goodvibes/contracts';
import type { ArrivedMessage, MessageSharing, MessageTaker } from '@goodvibes/mod-channels';
import type { EmailAccountRecord, InboundTriageNotice } from '@goodvibes/mod-email';
import type { DaemonContext } from './daemon-context.ts';
import type { DaemonChannelBridge, DeviceNews } from './daemon-channel-bridge.ts';

const TOLD_SETTING = 'email.toldNotices';
const MAX_TOLD = 200;

interface ExpectedMail extends ArrivedMessage {
  /** Only where this machine has fetched the mail itself. */
  readonly notice?: InboundTriageNotice | undefined;
}

export class MailNotices implements MessageTaker {
  /** The address of each connected account, by the account's id. `default` is the mailbox set up in the settings. */
  private addresses = new Map<string, string>();

  constructor(
    private readonly sink: DaemonContext['sink'],
    private readonly devices: Pick<DaemonChannelBridge, 'dispatchScopedPush' | 'tellDevicesOnce'>,
    private readonly getSharing: () => MessageSharing | undefined,
  ) {}

  accountsChanged(accounts: readonly EmailAccountRecord[], inSettings: string | undefined): void {
    this.addresses = new Map([
      ...(inSettings === undefined ? [] : [['default', inSettings] as const]),
      ...accounts.map(({ id, emailAddress }) => [id, emailAddress.trim().toLowerCase()] as const),
    ]);
    this.getSharing()?.placesChanged();
  }

  async arrived(notice: InboundTriageNotice): Promise<void> {
    const mail: ExpectedMail = {
      place: placeOf(this.addresses.get(notice.accountId) ?? notice.accountId),
      id: createHash('sha256').update(notice.messageId ?? `${notice.receivedAt}\0${notice.fromAddr}\0${notice.subject}`).digest('hex').slice(0, 32),
      sender: firstChars(notice.fromAddr, 1_000),
      content: firstChars(notice.subject, 100),
      notice,
    };
    const sharing = this.getSharing();
    await (sharing?.isShared(mail.place) ? sharing.settle(mail) : this.take(mail, true));
  }

  places(): readonly string[] {
    return [...new Set(this.addresses.values())].map(placeOf);
  }

  accepts(): boolean {
    return true;
  }

  /** False when no device can be told from here. With `isLast`, no other machine can either, and it is tried for longer. */
  async take(mail: ExpectedMail, isLast = false): Promise<boolean> {
    const news: DeviceNews = {
      title: `Expected email arrived: ${mail.content}`,
      body: `From ${mail.sender}`,
      data: { kind: 'email-triage', ...(mail.notice ? { emailId: mail.notice.emailId, accountId: mail.notice.accountId } : {}) },
      about: `mail:${mail.id}`,
      requiredAnyScopes: ['admin'],
    };
    const isTold = (isLast ? this.devices.dispatchScopedPush(news) : await this.devices.tellDevicesOnce(news)) > 0;
    if (isTold) this.noteTaken(mail);
    return isTold;
  }

  isTaken({ id }: Pick<ArrivedMessage, 'id'>): boolean {
    return this.told().includes(id);
  }

  noteTaken({ id }: Pick<ArrivedMessage, 'id'>): void {
    const told = this.told();
    if (!told.includes(id)) this.sink.setSetting(TOLD_SETTING, [...told, id].slice(-MAX_TOLD));
  }

  private told(): readonly string[] {
    const told = this.sink.getSetting<unknown>(TOLD_SETTING, []);
    return Array.isArray(told) ? told.filter((id): id is string => typeof id === 'string') : [];
  }
}

function placeOf(address: string): string {
  return `mail:${address}`;
}
