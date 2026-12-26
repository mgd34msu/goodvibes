/** The mailboxes the mails come from, as pages of the terminal app: how it stands with each, connecting one, and signing in to one again. */
import {
  connectMailbox,
  EMPTY_MAIL_ACCOUNT,
  loadMailAccounts,
  MAIL_PROVIDERS,
  mailAccountAgain,
  mailAccountProblem,
  type MailAccount,
  type MailAccountDraft,
  type MailAccounts,
} from '@goodvibes/client-runtime';
import { failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { tokenRows } from './token-rows.ts';
import type { TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'settings' | 'kind' }
  | { readonly at: 'account'; readonly account: MailAccount }
  /** With an account it is signed in to again. */
  | { readonly at: 'form'; readonly again?: MailAccount | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const PROVIDERS = Object.keys(MAIL_PROVIDERS) as ReadonlyArray<MailAccount['provider']>;
const IN_SETTINGS = 'It is set up in the settings of the service.';

const startOf = (again: MailAccount | undefined): MailAccountDraft => (again ? mailAccountAgain(again) : EMPTY_MAIL_ACCOUNT);

class MailboxesScreen extends PagesScreen<Page> {
  readonly name = 'Mail';
  private mailboxes: MailAccounts | undefined;
  private draft: MailAccountDraft = EMPTY_MAIL_ACCOUNT;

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
      const mailboxes = await loadMailAccounts(this.client);
      this.keepingRows(() => { this.mailboxes = mailboxes; });
    } catch (err) {
      this.say(failure(err));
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
    const problem = mailAccountProblem(draft);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    this.work('Connecting', async () => {
      await connectMailbox(this.client, draft);
      await this.load();
      if (this.page.at === 'form') this.back(again ? 2 : 1);
      return `${again ? 'Signed in again to' : 'Connected'} ${draft.label}. Its mails are being fetched.`;
    });
  }

  private disconnect({ id, label }: MailAccount): void {
    this.work('Disconnecting', async () => {
      await this.call('email.accounts.remove', { id });
      await this.load();
      if (this.page.at === 'account') this.back();
      return `Disconnected ${label}`;
    });
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'settings': return this.settingsView();
      case 'account': return this.accountView(this.mailboxes?.accounts.find(({ id }) => id === page.account.id) ?? page.account);
      case 'form': return this.formView(page.again);
      case 'kind': return this.kindView();
    }
  }

  private listView(): View {
    const { accounts = [], configuredSender } = this.mailboxes ?? {};
    return {
      title: 'Mailboxes',
      lines: this.mailboxes ? [] : [{ text: 'Loading…' }],
      rows: [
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
      ],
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
        { id: 'again', label: 'Sign in again', run: () => this.openForm(account) },
        {
          id: 'disconnect',
          label: 'Disconnect',
          detail: 'the mails that came from it stay here',
          isDanger: true,
          decides: true,
          run: () => this.disconnect(account),
        },
      ],
    };
  }

  private formView(again: MailAccount | undefined): View {
    const { draft } = this;
    const isImap = draft.provider === 'imap-smtp';
    return {
      title: again ? `Sign in again to ${again.label}` : 'Connect a mailbox',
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
              this.field({ id: 'imap', label: 'IMAP server', value: draft.imapHost, help: 'Such as imap.example.com.' }, (imapHost) => this.fill({ imapHost })),
              this.field(
                { id: 'smtp', label: 'SMTP server', value: draft.smtpHost, help: 'Such as smtp.example.com.', whenEmpty: 'to send mails' },
                (smtpHost) => this.fill({ smtpHost }),
              ),
              this.field(
                { id: 'password', label: 'Password', value: draft.password, help: 'Or an app password if your provider wants one.', isSecret: true },
                (password) => this.fill({ password }),
              ),
            ]
          : tokenRows(this, draft.provider, draft.tokens, (tokens) => this.fill({ tokens }))),
        { id: 'connect', label: again ? 'Sign in' : 'Connect', run: () => this.connect(again) },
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
