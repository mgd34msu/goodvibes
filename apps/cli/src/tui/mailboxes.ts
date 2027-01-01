/**
 * The mailboxes the mails come from, as pages of the terminal app: how it stands with each, connecting one, changing its servers or
 * password, and signing in to one again. And the mails the person waits for.
 */
import {
  awaitedMailProblem,
  awaitedMailText,
  connectMailbox,
  EMPTY_MAIL_ACCOUNT,
  forgetAwaitedMail,
  howAwaitedMailStands,
  IMAP_SERVER_HELP,
  loadAwaitedMails,
  loadMailAccounts,
  MAIL_PROVIDERS,
  mailAccountAgain,
  mailAccountProblem,
  mailUserHelp,
  NEW_AWAITED_MAIL,
  passwordHelp,
  REMOVING_MAILBOX,
  SMTP_SERVER_HELP,
  waitForMail,
  whyNotDone,
  whyNotLoaded,
  type AwaitedMail,
  type AwaitedMailDraft,
  type MailAccount,
  type MailAccountDraft,
  type MailAccounts,
} from '@goodvibes/client-runtime';
import { failedNotice } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { tokenRows } from './mail-oauth-rows.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'settings' | 'kind' | 'wait-form' }
  | { readonly at: 'awaited'; readonly mail: AwaitedMail }
  | { readonly at: 'account' | 'remove'; readonly account: MailAccount }
  /** With an account it is changed, or signed in to again. */
  | { readonly at: 'form'; readonly again?: MailAccount | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const PROVIDERS = Object.keys(MAIL_PROVIDERS) as ReadonlyArray<MailAccount['provider']>;
const IN_SETTINGS = 'It is set up in the settings of the service.';

const startOf = (again: MailAccount | undefined): MailAccountDraft => (again ? mailAccountAgain(again) : EMPTY_MAIL_ACCOUNT);

class MailboxesScreen extends PagesScreen<Page> {
  readonly name = 'Mail';
  private mailboxes: MailAccounts | undefined;
  /** Why they could not be loaded. */
  private problem: string | undefined;
  private draft: MailAccountDraft = EMPTY_MAIL_ACCOUNT;
  private awaited: readonly AwaitedMail[] = [];
  /** What was filled in for a mail to wait for. It is kept until it is waited for. */
  private toAwait: AwaitedMailDraft = NEW_AWAITED_MAIL;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly goBack: () => void) {
    super(tui, renderNow, { at: 'list' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  override onChanges(kind?: 'mail' | 'calendar' | 'dates'): void {
    if (kind === undefined || kind === 'mail') void this.load();
  }

  protected leave(): void {
    if (!this.isOver()) this.goBack();
  }

  private async load(): Promise<void> {
    try {
      const [mailboxes, awaited] = await Promise.all([loadMailAccounts(this.client), loadAwaitedMails(this.client)]);
      this.keepingRows(() => {
        this.mailboxes = mailboxes;
        this.awaited = awaited;
        this.problem = undefined;
      });
    } catch (err) {
      this.keepingRows(() => { this.problem = whyNotLoaded(err); });
    }
  }

  private openForm(again?: MailAccount): void {
    this.draft = startOf(again);
    this.open({ at: 'form', again });
  }

  private fill(part: Partial<MailAccountDraft>): void {
    this.draft = { ...this.draft, ...part };
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'form' && !Bun.deepEquals({ ...this.draft, provider: '' }, { ...startOf(page.again), provider: '' });
  }

  private connect(again: MailAccount | undefined): void {
    const { draft } = this;
    const problem = mailAccountProblem(draft, this.mailboxes?.accounts ?? []);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    const back = this.backFromHere(again ? 2 : 1);
    this.work('Connecting', async () => {
      await connectMailbox(this.client, draft);
      await this.load();
      back();
      return `${draft.id ? 'Saved' : again ? 'Signed in again to' : 'Connected'} ${draft.label}. Its mails are being fetched.`;
    });
  }

  private remove({ id, label }: MailAccount): void {
    const back = this.backFromHere(2);
    this.work('Removing', async () => {
      await this.call('email.accounts.remove', { id });
      await this.load();
      back();
      return `Removed ${label}`;
    });
  }

  private wait(): void {
    const { toAwait } = this;
    const problem = awaitedMailProblem(toAwait);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    const back = this.backFromHere();
    this.work('Saving', async () => {
      await waitForMail(this.client, toAwait);
      if (this.toAwait === toAwait) this.toAwait = { ...NEW_AWAITED_MAIL, hours: toAwait.hours };
      await this.load();
      back();
      return `GoodVibes waits for ${toAwait.label.trim()} now`;
    });
  }

  private forget({ id, label }: AwaitedMail): void {
    const back = this.backFromHere();
    this.work('Removing', async () => {
      await forgetAwaitedMail(this.client, id);
      await this.load();
      back();
      return `Removed ${label}`;
    });
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'wait-form': return this.waitFormView();
      case 'awaited': return this.awaitedView(this.awaited.find(({ id }) => id === page.mail.id) ?? page.mail);
      case 'settings': return this.settingsView();
      case 'account': return this.accountView(this.mailboxes?.accounts.find(({ id }) => id === page.account.id) ?? page.account);
      case 'remove': return this.removeView(page.account);
      case 'form': return this.formView(page.again);
      case 'kind': return this.kindView();
    }
  }

  private listView(): View {
    const { problem } = this;
    const { accounts = [], configuredSender } = this.mailboxes ?? {};
    return {
      title: 'Mailboxes',
      lines: problem !== undefined
        ? [{ text: whyNotDone('The mailboxes could not be loaded', problem), isWarning: true }]
        : this.mailboxes ? [] : [{ text: 'Loading…' }],
      rows: [
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
        { id: 'new', label: 'Connect a mailbox', run: () => this.openForm() },
        ...(configuredSender
          ? [{
              id: 'settings',
              label: configuredSender.address ?? 'Mailbox',
              detail: configuredSender.problem ?? 'set up in the settings',
              isDanger: configuredSender.problem !== undefined,
              run: () => this.open({ at: 'settings' }),
            }]
          : []),
        ...accounts.map((account): Row => ({
          id: account.id,
          label: account.label,
          detail: account.problem ?? account.emailAddress,
          isDanger: account.problem !== undefined,
          run: () => this.open({ at: 'account', account }),
        })),
        { id: 'wait', heading: 'Mail you wait for', label: 'Wait for a mail', run: () => this.open({ at: 'wait-form' }) },
        ...this.awaited.map((mail): Row => ({
          id: mail.id,
          label: mail.label,
          detail: awaitedMailText(mail),
          right: howAwaitedMailStands(mail).text,
          run: () => this.open({ at: 'awaited', mail }),
        })),
      ],
    };
  }

  private waitFormView(): View {
    const { toAwait } = this;
    const part = (name: keyof AwaitedMailDraft, label: string, help: string, whenEmpty?: string): Row => this.field(
      { id: name, label, value: toAwait[name], help, whenEmpty },
      (text) => { this.toAwait = { ...this.toAwait, [name]: text }; },
    );
    return {
      title: 'Wait for a mail',
      lines: [{ text: 'When it arrives, it says so here, and your devices with notifications switched on are told.' }],
      rows: [
        part('label', 'Name', 'Such as Receipt for the lamp.'),
        part('sender', 'Sender', 'An address, or example.com.', 'any'),
        part('subject', 'Words in the subject', 'Such as confirmation.', 'any'),
        part('hours', 'Hours to wait', 'Such as 72.'),
        { id: 'save', label: 'Wait for it', run: () => this.wait() },
      ],
    };
  }

  private awaitedView(mail: AwaitedMail): View {
    const { hasArrived, text } = howAwaitedMailStands(mail);
    return {
      title: mail.label,
      lines: [{ text: awaitedMailText(mail) }, { text }],
      rows: [{ id: 'forget', label: hasArrived ? 'Remove it from the list' : 'Stop waiting for it', isDanger: !hasArrived, decides: true, run: () => this.forget(mail) }],
    };
  }

  private settingsView(): View {
    const { address = 'Mailbox', problem } = this.mailboxes?.configuredSender ?? {};
    return { title: address, lines: [{ text: IN_SETTINGS }, ...(problem ? [{ text: problem, isWarning: true }] : [])], rows: [] };
  }

  private accountView(account: MailAccount): View {
    const { label, provider, emailAddress, problem } = account;
    return {
      title: label,
      lines: [
        { text: `${provider === 'imap-smtp' ? 'IMAP' : MAIL_PROVIDERS[provider]}, ${emailAddress}` },
        ...(problem ? [{ text: problem, isWarning: true }] : []),
      ],
      rows: [
        { id: 'again', label: provider === 'imap-smtp' ? 'Change its servers or password' : 'Sign in again', run: () => this.openForm(account) },
        { id: 'remove', label: 'Remove it…', isDanger: true, run: () => this.open({ at: 'remove', account }) },
      ],
    };
  }

  private removeView(account: MailAccount): View {
    return {
      title: `Remove "${account.label}"?`,
      lines: [{ text: REMOVING_MAILBOX }],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'remove', label: 'Remove', isDanger: true, decides: true, run: () => this.remove(account) },
      ],
    };
  }

  private formView(again: MailAccount | undefined): View {
    const { draft } = this;
    const isImap = draft.provider === 'imap-smtp';
    return {
      title: draft.id ? `Change ${draft.label}` : again ? `Sign in again to ${again.label}` : 'Connect a mailbox',
      lines: again ? [{ text: `${isImap ? 'IMAP' : MAIL_PROVIDERS[draft.provider]}, ${draft.address}` }] : [],
      rows: [
        ...(again
          ? []
          : [
              { id: 'kind', label: 'Kind', detail: MAIL_PROVIDERS[draft.provider], run: () => this.open({ at: 'kind' }, PROVIDERS.indexOf(draft.provider)) },
              this.field({ id: 'label', label: 'Name', value: draft.label, help: 'Such as Work.' }, (label) => this.fill({ label })),
              this.field({ id: 'address', label: 'Email address', value: draft.address }, (address) => this.fill({ address })),
            ]),
        ...(isImap
          ? [
              this.field({ id: 'imap', label: 'IMAP server', value: draft.imapHost, help: IMAP_SERVER_HELP }, (imapHost) => this.fill({ imapHost })),
              this.field(
                { id: 'smtp', label: 'SMTP server', value: draft.smtpHost, help: SMTP_SERVER_HELP, whenEmpty: 'to send mails' },
                (smtpHost) => this.fill({ smtpHost }),
              ),
              this.field(
                {
                  id: 'user', label: 'User name', value: draft.user, help: mailUserHelp(draft.id !== undefined),
                  whenEmpty: draft.id ? 'stays' : 'the email address',
                },
                (user) => this.fill({ user }),
              ),
              this.field(
                {
                  id: 'password', label: 'Password or app password', value: draft.password, help: passwordHelp(draft.id !== undefined), isSecret: true,
                  ...(draft.id ? { whenEmpty: 'stays' } : {}),
                },
                (password) => this.fill({ password }),
              ),
            ]
          : tokenRows(this, draft.provider, draft.tokens, (tokens) => this.fill({ tokens }))),
        { id: 'connect', label: draft.id ? 'Save' : again ? 'Sign in' : 'Connect', decides: true, run: () => this.connect(again) },
      ],
    };
  }

  private kindView(): View {
    return {
      title: 'Kind of mailbox',
      lines: [],
      rows: PROVIDERS.map((provider) => ({
        id: provider,
        label: MAIL_PROVIDERS[provider],
        ...(provider === this.draft.provider ? { right: '✓' } : {}),
        run: () => {
          this.fill({ provider });
          this.back();
        },
      })),
    };
  }
}

/** Opens the mailboxes; `goBack` shows again what was open before. */
export function openMailboxes(tui: TuiSessionState, renderNow: () => void, goBack: () => void): void {
  new MailboxesScreen(tui, renderNow, goBack).begin();
}
