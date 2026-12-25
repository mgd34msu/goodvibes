/** Tells the user's devices of a mail they wait for: once, also when several of the user's machines fetch it. */
import { createHash } from 'node:crypto';
import type { ArrivedMessage, MessageSharing, MessageTaker } from '@goodvibes/mod-channels';
import type { EmailAccountRecord, InboundTriageNotice } from '@goodvibes/mod-email';
import type { DaemonContext } from './daemon-context.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';

const TOLD_SETTING = 'email.toldNotices';
const MAX_TOLD = 200;

interface ExpectedMail extends ArrivedMessage {
  /** Only where this machine has fetched the mail itself. */
  readonly notice?: InboundTriageNotice | undefined;
}

export class MailNotices implements MessageTaker {
  /** The address of each connected account, by the account's id. */
  private addresses = new Map<string, string>();

  constructor(
    private readonly sink: DaemonContext['sink'],
    private readonly push: DaemonChannelBridge['dispatchScopedPush'],
    private readonly getSharing: () => MessageSharing | undefined,
  ) {}

  accountsChanged(accounts: readonly EmailAccountRecord[]): void {
    this.addresses = new Map(accounts.map(({ id, emailAddress }) => [id, emailAddress.trim().toLowerCase()]));
    this.getSharing()?.placesChanged();
  }

  async arrived(notice: InboundTriageNotice): Promise<void> {
    const count = notice.matchedExpectationIds.length;
    const mail: ExpectedMail = {
      place: placeOf(this.addresses.get(notice.accountId) ?? notice.accountId),
      id: createHash('sha256').update(notice.messageId ?? `${notice.receivedAt}\0${notice.fromAddr}\0${notice.subject}`).digest('hex').slice(0, 32),
      sender: `${notice.fromAddr} (${count} expectation${count === 1 ? '' : 's'} matched)`.slice(0, 1_000),
      content: notice.subject.slice(0, 100),
      notice,
    };
    const sharing = this.getSharing();
    await (sharing?.isShared(mail.place) ? sharing.settle(mail) : this.take(mail));
  }

  places(): readonly string[] {
    return [...new Set(this.addresses.values())].map(placeOf);
  }

  accepts(): boolean {
    return true;
  }

  /** False when no device can be told from here. */
  async take(mail: ExpectedMail): Promise<boolean> {
    const isTold = await this.push({
      title: `Expected email arrived: ${mail.content}`,
      body: `From ${mail.sender}`.slice(0, 180),
      data: { kind: 'email-triage', ...(mail.notice ? { emailId: mail.notice.emailId, accountId: mail.notice.accountId } : {}) },
      requiredAnyScopes: ['admin'],
    }) > 0;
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
