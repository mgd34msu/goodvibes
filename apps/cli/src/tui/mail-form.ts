/**
 * Writing a mail in the terminal: a new one, an answer, or a draft that is gone on with. What is filled in is kept
 * until the mail is sent, saved as a draft or discarded, so that Esc leads back to the mails without losing it.
 */
import { join } from 'node:path';
import {
  deleteDraft, filesOfMail, mailSenders, saveDraft, senderOfAccount, sendMail,
  type GoodVibesClient, type MailAccounts, type MailDraft, type MailFile, type MailHandedIn, type MailSender, type UnsentMail,
} from '@goodvibes/client-runtime';
import { FilesOfMails, type MailInWork } from '@goodvibes/client-runtime/mail-files';
import { fileSizeText } from '@goodvibes/contracts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { failedNotice, failure } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { collapseHome } from './splash.ts';
import { sessionFolderHere, type TuiSessionState } from './tui-state.ts';
import { asTyped, closeFiles, droppedFiles, entriesLike, entriesOf, openFiles, typedPlace, type FolderEntry } from './typed-file.ts';

type Page = { readonly at: 'mail' | 'from' | 'add-file' };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

/** What goes on with the mails in `tui.unsentMails`. */
interface Unsent {
  /** Those that are just being sent or saved. */
  readonly onTheWay: Set<string>;
  /** The drafts that are just being deleted, together with what was typed into them. */
  readonly beingDeleted: Set<string>;
  readonly files: FilesOfMails;
  /** The form that was opened last. It shows how the files change. */
  form?: MailFormScreen | undefined;
}

const unsentOfTerminal = new WeakMap<TuiSessionState, Unsent>();

function unsentOf(tui: TuiSessionState): Unsent {
  const known = unsentOfTerminal.get(tui);
  if (known) return known;
  const unsent: Unsent = {
    onTheWay: new Set(),
    beingDeleted: new Set(),
    files: new FilesOfMails((change) => {
      if (unsent.form) unsent.form.during(change);
      else change();
    }),
  };
  unsentOfTerminal.set(tui, unsent);
  return unsent;
}

/** By the machine they are written on and what they belong to. */
const keptAs = (tui: TuiSessionState, id: string): string => `${tui.deps.getActiveHostSummary?.()?.id ?? ''} ${id}`;

function inWorkOf(tui: TuiSessionState, id: string): MailInWork {
  const key = keptAs(tui, id);
  const { unsentMails } = tui;
  return { key, id, read: () => unsentMails.get(key), keep: (mail) => unsentMails.keep(key, mail), forget: () => unsentMails.forget(key) };
}

/** A new mail is kept under this name, others under the id of the mail or draft. */
export const NEW_MAIL = 'new';

/** What was written for a mail or draft, or as a new mail, and is neither sent nor discarded. */
export const unsentMail = (tui: TuiSessionState, id: string): UnsentMail | undefined => tui.unsentMails.get(keptAs(tui, id));

/** What was typed into a draft and left there isn't lost when that draft is sent or deleted elsewhere. To be called while no form is open. */
export async function keepTypedMails(tui: TuiSessionState, tell: (text: string) => void): Promise<void> {
  const { onTheWay, beingDeleted, files } = unsentOf(tui);
  tui.unsentMails.takeOver();
  const start = keptAs(tui, '');
  const typed = tui.unsentMails.keys()
    .filter((key) => key.startsWith(start) && key !== keptAs(tui, NEW_MAIL) && !onTheWay.has(key) && !beingDeleted.has(key))
    .map((key) => inWorkOf(tui, key.slice(start.length)));
  await files.keepTyped(tui.client, typed, tell);
}

export interface MailFormStart {
  /** The id of the mail that is answered or the draft that is gone on with, or `NEW_MAIL`. */
  readonly id: string;
  readonly mail: UnsentMail;
  /** The account of the answered mail, which the answer goes out from. */
  readonly accountId?: string | undefined;
  /** What to know about the sender before sending an answer. */
  readonly noticeFor?: ((senders: readonly MailSender[]) => string | undefined) | undefined;
  /** The stored draft that is gone on with, with the files it has. */
  readonly draft?: Pick<MailDraft, 'attachments' | 'receivedAt'> | undefined;
  /** Back to the mails. `isDone` when nothing is left to be written. */
  readonly leave: (isDone: boolean) => void;
  /** Says something where the mails are, or below the conversation when they are closed. */
  readonly tell: (text: string, isError?: boolean) => void;
}

class MailFormScreen extends PagesScreen<Page> {
  readonly name = 'Mail';
  private shownText: { readonly text: string } | undefined;
  private senders: readonly MailSender[] | undefined;
  /** The folder a file is chosen in. Its entries come a moment later. */
  private listed: { readonly folder: string; readonly entries?: readonly FolderEntry[]; readonly problem?: string } | undefined;
  private readonly inWork: MailInWork;
  private readonly unsent: Unsent;
  /** The part of the mail that the open input line is for, and what was last typed there without Enter. */
  private typedInto: 'to' | 'subject' | 'body' = 'body';
  private typed: string | undefined;

  constructor(tui: TuiSessionState, renderNow: () => void, private readonly start: MailFormStart) {
    super(tui, renderNow, { at: 'mail' });
    this.inWork = inWorkOf(tui, start.id);
    this.unsent = unsentOf(tui);
  }

  private get key(): string {
    return this.inWork.key;
  }

  private get mail(): UnsentMail {
    return this.inWork.read() ?? this.start.mail;
  }

  /** The same object as long as the text is the same. */
  private get written(): { readonly text: string } | undefined {
    const { body } = this.mail;
    if (this.shownText?.text !== body) this.shownText = { text: body };
    return body.trim() ? this.shownText : undefined;
  }

  begin(): void {
    this.unsent.form = this;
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
    this.inWork.keep({ ...this.mail, ...part });
    this.screen.editor = undefined;
    this.renderNow();
  }

  /** The files of a mail change by themselves while they are on their way. */
  during(change: () => void): void {
    if (this.isOver()) change();
    else this.keepingRows(change);
  }

  private get sender(): MailSender | undefined {
    const { senders = [], mail, start } = this;
    return senders.find(({ id }) => id === mail.from) ?? (start.accountId === undefined ? undefined : senderOfAccount(senders, start.accountId)) ?? senders[0];
  }

  /** Hands the mail to the service. What is written stays when that fails. */
  private hand(done: string, call: (client: GoodVibesClient, mail: UnsentMail, from: MailSender | undefined) => Promise<MailHandedIn>): void {
    const { onTheWay, files } = this.unsent;
    onTheWay.add(this.key);
    this.renderNow();
    const spendAgain = this.tui.onePress.spend();
    void call(this.client, this.mail, this.sender).finally(spendAgain).then(({ remark }) => {
      onTheWay.delete(this.key);
      files.forget(this.inWork);
      this.inWork.forget();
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
    else if (!this.saysAdding()) this.hand(`Sent to ${to.trim()}`, sendMail);
  }

  private keepAsDraft(): void {
    const { to, subject, body } = this.mail;
    if (!`${to}${subject}${body}`.trim() && this.files.length === 0) this.say(failedNotice('Nothing is written yet'));
    else if (!this.saysAdding()) this.hand('Saved in Drafts', saveDraft);
  }

  private discard(): void {
    this.unsent.files.discard(this.client, this.inWork);
    this.inWork.forget();
    this.leave(true);
  }

  private get files(): readonly MailFile[] {
    return filesOfMail(this.mail, this.start.draft);
  }

  private saysAdding(): boolean {
    const [adding] = this.unsent.files.of(this.key).onTheWay;
    if (adding) this.say(failedNotice(`${adding.name} is still being added`));
    return adding !== undefined;
  }

  private chooseFile(): void {
    this.listed = undefined;
    this.open({ at: 'add-file' });
    this.look();
  }

  /** Lists the folder that the typed path leads into. */
  private look(): void {
    if (this.page.at !== 'add-file') return;
    const { folder } = typedPlace(this.screen.search, sessionFolderHere(this.tui));
    if (folder === this.listed?.folder) return;
    const asked = { folder };
    this.listed = asked;
    const show = (found: { readonly entries: readonly FolderEntry[] } | { readonly problem: string }): void => {
      if (this.listed !== asked) return;
      this.listed = { ...asked, ...found };
      if (!this.isOver()) this.renderNow();
    };
    void entriesOf(folder).then((entries) => show({ entries }), (err: unknown) => show({ problem: err instanceof Error ? err.message : String(err) }));
  }

  /** What stands in an input line is part of the mail only with Enter. It is written down all the same, for when the app ends before that. */
  private noteTyped(): void {
    const { editor } = this.screen;
    const typed = editor && editor.text !== editor.before ? editor.text : undefined;
    if (typed === this.typed) return;
    this.typed = typed;
    this.tui.unsentMails.writeDown(this.key, typed === undefined ? undefined : { ...this.mail, [this.typedInto]: typed });
  }

  override press(ev: ModalKeyEvent, nav: ModalNav): void {
    super.press(ev, nav);
    this.look();
    this.noteTyped();
  }

  override type(text: string): void {
    const dropped = this.page.at === 'add-file' ? droppedFiles(text) : [];
    if (dropped.length > 1) return this.addFiles(dropped);
    // A whole path does not go on with the one that is typed already
    if (dropped.length === 1) this.screen.search = '';
    super.type(text);
    this.look();
    this.noteTyped();
  }

  override escape(): void {
    super.escape();
    this.look();
    this.noteTyped();
  }

  private goInto(folder: string): void {
    this.screen.search = asTyped(folder);
    this.screen.selectedIndex = 0;
    this.renderNow();
  }

  private addFiles(paths: readonly string[]): void {
    this.attempt(async () => {
      const files = await openFiles(paths);
      this.inWork.keep(this.mail);
      void this.unsent.files.add(this.client, this.inWork, this.sender?.id || undefined, files).finally(() => closeFiles(files)).catch(() => {});
      if (!this.isOver() && this.page.at === 'add-file') this.back();
    });
  }

  private takeOff(file: MailFile): void {
    this.inWork.keep(this.mail);
    void this.unsent.files.remove(this.client, this.inWork, file);
  }

  private writeMessage(): void {
    this.typedInto = 'body';
    this.write({ label: 'Message', before: this.mail.body, save: (_, body) => this.change({ body }) });
  }

  protected view(page: Page): View {
    if (page.at === 'from') return this.fromView();
    if (this.unsent.onTheWay.has(this.key)) return { title: this.title, lines: [{ text: 'On its way…' }], rows: [] };
    if (page.at === 'add-file') return this.addFileView();
    return this.mailView();
  }

  private get title(): string {
    return this.mail.answers ? 'Reply' : this.mail.draftId ? 'Draft' : 'New mail';
  }

  private mailView(): View {
    const { mail, senders, sender, written, files } = this;
    const { onTheWay, problems } = this.unsent.files.of(this.key);
    const notice = mail.answers && mail.from === undefined && senders ? this.start.noticeFor?.(senders) : undefined;
    const line = (part: 'to' | 'subject', label: string, help?: string): Row => ({
      id: part,
      label,
      detail: mail[part] || 'missing',
      run: () => {
        this.typedInto = part;
        this.edit({ label, help, before: mail[part], save: (_, text) => this.change({ [part]: text.trim() }) });
      },
    });
    return {
      title: this.title,
      lines: [
        ...(mail.answers ? [{ text: `In reply to: ${mail.answers.subject}` }] : []),
        ...problems.map((text) => ({ text, isWarning: true })),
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
        ...files.map((file): Row => ({
          id: `file ${file.id}`,
          label: file.name,
          detail: `${fileSizeText(file.sizeBytes)}, Enter takes it off`,
          decides: true,
          run: () => this.takeOff(file),
        })),
        ...onTheWay.map(({ id, name, sizeBytes, sentBytes, stop }): Row => ({
          id: `file ${id}`,
          label: name,
          detail: `${Math.floor((sentBytes / Math.max(1, sizeBytes)) * 100)}% of ${fileSizeText(sizeBytes)} added, Enter stops it`,
          run: stop,
        })),
        { id: 'add-file', label: 'Add a file…', run: () => this.chooseFile() },
        ...(mail.answers ? [{ id: 'no-reply', label: 'Make it a new mail instead of a reply', run: () => this.change({ answers: undefined }) }] : []),
        { id: 'send', label: 'Send', decides: true, run: () => this.send() },
        { id: 'draft', label: 'Save as a draft', decides: true, run: () => this.keepAsDraft() },
        { id: 'discard', label: mail.draftId ? 'Discard the changes' : 'Discard', isDanger: true, decides: true, run: () => this.discard() },
      ],
      written,
    };
  }

  private addFileView(): View {
    const { search } = this.screen;
    const { folder, start } = typedPlace(search, sessionFolderHere(this.tui));
    const { entries, problem } = this.listed ?? {};
    const found = entriesLike(entries ?? [], start);
    return {
      title: 'Add a file',
      lines: [
        { text: `From ${collapseHome(folder)}. Type the path of another file or folder, such as ~/Downloads/, or drop files here.` },
        ...(problem ? [{ text: problem, isWarning: true }] : []),
        ...(entries && found.length === 0 ? [{ text: start ? `Nothing there begins with "${start}".` : 'There is nothing in this folder.' }] : []),
      ],
      search,
      rows: found.map(({ name, isFolder }) => ({
        id: name,
        label: isFolder ? `${name}/` : name,
        run: () => (isFolder ? this.goInto(join(folder, name)) : this.addFiles([join(folder, name)])),
      })),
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
      const inWork = inWorkOf(this.tui, this.draft.id);
      const { files, beingDeleted } = unsentOf(this.tui);
      beingDeleted.add(inWork.key);
      const remark = await deleteDraft(this.client, this.draft.id).finally(() => beingDeleted.delete(inWork.key));
      files.discard(this.client, inWork);
      inWork.forget();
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
