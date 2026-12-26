/**
 * Writing a mail in the terminal: a new one, an answer, or a draft that is gone on with. What is filled in is kept
 * until the mail is sent, saved as a draft or discarded, so that Esc leads back to the mails without losing it.
 */
import {
  deleteDraft, mailSenders, saveDraft, senderOfAccount, sendMail, type GoodVibesClient, type MailAccounts, type MailHandedIn, type MailSender, type UnsentMail,
} from '@goodvibes/client-runtime';
import { failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page = { readonly at: 'mail' | 'from' };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

/** Mails that are neither sent nor discarded, by the machine they are written on and what they belong to. */
interface Unsent {
  readonly mails: Map<string, UnsentMail>;
  /** Those that are just being sent or saved. */
  readonly onTheWay: Set<string>;
}

const unsentMails = new WeakMap<TuiSessionState, Unsent>();

function unsentOf(tui: TuiSessionState): Unsent {
  const unsent = unsentMails.get(tui) ?? { mails: new Map(), onTheWay: new Set() };
  unsentMails.set(tui, unsent);
  return unsent;
}

const keptAs = (tui: TuiSessionState, id: string): string => `${tui.deps.getActiveHostSummary?.()?.id ?? ''} ${id}`;

/** A new mail is kept under this name, others under the id of the mail or draft. */
export const NEW_MAIL = 'new';

/** What was written for a mail or draft, or as a new mail, and is neither sent nor discarded. */
export const unsentMail = (tui: TuiSessionState, id: string): UnsentMail | undefined => unsentOf(tui).mails.get(keptAs(tui, id));

export interface MailFormStart {
  /** The id of the mail that is answered or the draft that is gone on with, or `NEW_MAIL`. */
  readonly id: string;
  readonly mail: UnsentMail;
  /** The account of the answered mail, which the answer goes out from. */
  readonly accountId?: string | undefined;
  /** What to know about the sender before sending an answer. */
  readonly noticeFor?: ((senders: readonly MailSender[]) => string | undefined) | undefined;
  /** The names of the files that go along. */
  readonly files?: readonly string[] | undefined;
  /** Back to the mails. `isDone` when nothing is left to be written. */
  readonly leave: (isDone: boolean) => void;
  /** Says something where the mails are, or below the conversation when they are closed. */
  readonly tell: (text: string, isError?: boolean) => void;
}

class MailFormScreen extends PagesScreen<Page> {
  readonly name = 'Mail';
  private mail: UnsentMail;
  private written: { readonly text: string } | undefined;
  private senders: readonly MailSender[] | undefined;
  private readonly key: string;
  private readonly unsent: Unsent;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly start: MailFormStart) {
    super(tui, renderNow, { at: 'mail' });
    this.key = keptAs(tui, start.id);
    this.unsent = unsentOf(tui);
    this.mail = this.unsent.mails.get(this.key) ?? start.mail;
    this.written = writtenIn(this.mail);
  }

  begin(): void {
    this.show();
    // An answer has its address and subject already, so writing begins with the text
    if (this.start.mail.answers?.id && this.mail.answers) {
      this.screen.selectedIndex = this.mailView().rows.findIndex(({ id }) => id === 'message');
      if (!this.mail.body) this.writeMessage();
    }
    this.attempt(async () => {
      const { selectedIndex } = this.screen;
      const selected = this.mailView().rows[selectedIndex]?.id;
      this.senders = mailSenders(await this.client.call<MailAccounts>('email.accounts.list', {}));
      if (this.isOver()) return;
      // The sender comes in above the row that is selected
      if (this.page.at === 'mail' && this.screen.selectedIndex === selectedIndex) {
        this.screen.selectedIndex = Math.max(0, this.mailView().rows.findIndex(({ id }) => id === selected));
      }
      this.renderNow();
    });
  }

  protected leave(isDone = false): void {
    if (!this.isOver()) this.start.leave(isDone);
  }

  private change(part: Partial<UnsentMail>): void {
    this.mail = { ...this.mail, ...part };
    this.written = writtenIn(this.mail);
    this.unsent.mails.set(this.key, this.mail);
    this.screen.editor = undefined;
    this.renderNow();
  }

  private get sender(): MailSender | undefined {
    const { senders = [], mail, start } = this;
    return senders.find(({ id }) => id === mail.from) ?? (start.accountId === undefined ? undefined : senderOfAccount(senders, start.accountId)) ?? senders[0];
  }

  /** Hands the mail to the service. What is written stays when that fails. */
  private hand(done: string, call: (client: GoodVibesClient, mail: UnsentMail, from: MailSender | undefined) => Promise<MailHandedIn>): void {
    const { mails, onTheWay } = this.unsent;
    onTheWay.add(this.key);
    this.renderNow();
    const spendAgain = this.tui.onePress.spend();
    void call(this.client, this.mail, this.sender).finally(spendAgain).then(({ remark }) => {
      onTheWay.delete(this.key);
      mails.delete(this.key);
      this.leave(true);
      this.start.tell(done);
      void remark?.then((text) => {
        if (text) this.start.tell(text);
      });
    }, (err: unknown) => {
      onTheWay.delete(this.key);
      if (this.isOver()) this.start.tell(err instanceof Error ? err.message : String(err), true);
      else this.say(failure(err));
    });
  }

  private send(): void {
    const { to, subject } = this.mail;
    if (!to.trim()) this.say(failedNotice('Fill in who it goes to'));
    else if (!subject.trim()) this.say(failedNotice('Fill in a subject'));
    else this.hand(`Sent to ${to.trim()}`, sendMail);
  }

  private keepAsDraft(): void {
    const { to, subject, body } = this.mail;
    if (`${to}${subject}${body}`.trim()) this.hand('Saved in Drafts', saveDraft);
    else this.say(failedNotice('Nothing is written yet'));
  }

  private discard(): void {
    this.unsent.mails.delete(this.key);
    this.leave(true);
  }

  private writeMessage(): void {
    this.write({ label: 'Message', before: this.mail.body, save: (_, body) => this.change({ body }) });
  }

  protected view(page: Page): View {
    if (page.at === 'from') return this.fromView();
    if (this.unsent.onTheWay.has(this.key)) return { title: this.title, lines: [{ text: 'On its way…' }], rows: [] };
    return this.mailView();
  }

  private get title(): string {
    return this.mail.answers ? 'Reply' : this.mail.draftId ? 'Draft' : 'New mail';
  }

  private mailView(): View {
    const { mail, senders, sender, written } = this;
    const { files = [], noticeFor } = this.start;
    const notice = mail.answers && mail.from === undefined && senders ? noticeFor?.(senders) : undefined;
    const line = (part: 'to' | 'subject', label: string, help?: string): Row => ({
      id: part,
      label,
      detail: mail[part] || 'missing',
      run: () => this.edit({ label, help, before: mail[part], save: (_, text) => this.change({ [part]: text.trim() }) }),
    });
    return {
      title: this.title,
      lines: [
        ...(mail.answers ? [{ text: `In reply to: ${mail.answers.subject}` }] : []),
        ...(files.length > 0 ? [{ text: `Goes along: ${files.join(', ')}` }] : []),
        ...(notice ? [{ text: notice, isWarning: true }] : []),
        ...(senders?.length === 0 ? [{ text: 'No email account that can send is connected. Connect one under Mailboxes, above the mails.', isWarning: true }] : []),
      ],
      rows: [
        ...(sender && senders
          ? [{
              id: 'from',
              label: 'From',
              detail: sender.name,
              ...(senders.length > 1 ? { run: () => this.open({ at: 'from' }, senders.indexOf(sender)) } : {}),
            }]
          : []),
        line('to', 'To', 'Commas go between several addresses.'),
        line('subject', 'Subject'),
        { id: 'message', label: 'Message', detail: written ? 'below' : 'nothing written yet', run: () => this.writeMessage() },
        ...(mail.answers ? [{ id: 'no-reply', label: 'Make it a new mail instead of a reply', run: () => this.change({ answers: undefined }) }] : []),
        { id: 'send', label: 'Send', decides: true, run: () => this.send() },
        { id: 'draft', label: 'Save as a draft', decides: true, run: () => this.keepAsDraft() },
        { id: 'discard', label: mail.draftId ? 'Discard the changes' : 'Discard', isDanger: true, decides: true, run: () => this.discard() },
      ],
      written,
    };
  }

  private fromView(): View {
    const { senders = [], sender } = this;
    return {
      title: 'From',
      lines: [],
      rows: senders.map(({ id, name }) => ({
        id: id || 'settings',
        label: name,
        ...(id === sender?.id ? { right: '✓' } : {}),
        run: () => {
          this.back();
          this.change({ from: id });
        },
      })),
    };
  }
}

const writtenIn = ({ body }: UnsentMail): { readonly text: string } | undefined => (body.trim() ? { text: body } : undefined);

export function openMailForm(tui: TuiSessionState, renderNow: () => void, start: MailFormStart): void {
  if (unsentOf(tui).onTheWay.has(keptAs(tui, start.id))) start.tell('This mail is still on its way');
  else new MailFormScreen(tui, renderNow, start).begin();
}

/** Asks before a stored draft is deleted. */
class DraftDeletion extends PagesScreen<'delete'> {
  readonly name = 'Mail';

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly draft: { readonly id: string; readonly subject: string }, private readonly start: Pick<MailFormStart, 'leave' | 'tell'>) {
    super(tui, renderNow, 'delete');
  }

  protected leave(isDone = false): void {
    if (!this.isOver()) this.start.leave(isDone);
  }

  private remove(): void {
    this.attempt(async () => {
      const remark = await deleteDraft(this.client, this.draft.id);
      unsentOf(this.tui).mails.delete(keptAs(this.tui, this.draft.id));
      this.leave(true);
      this.start.tell(remark ?? 'Deleted the draft');
    });
  }

  protected view(): View {
    return {
      title: `Delete ${this.draft.subject || 'the draft without a subject'}?`,
      lines: [],
      rows: [
        { id: 'keep', label: 'Keep it', run: () => this.back() },
        { id: 'delete', label: 'Delete', isDanger: true, decides: true, run: () => this.remove() },
      ],
    };
  }
}

export function openDraftDeletion(
  tui: TuiSessionState, renderNow: () => void, draft: { readonly id: string; readonly subject: string }, start: Pick<MailFormStart, 'leave' | 'tell'>,
): void {
  new DraftDeletion(tui, renderNow, draft, start).show();
}
