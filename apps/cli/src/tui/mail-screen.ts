/** The mail in the terminal: what it asks for, and what its keys and clicks do. */
import { basename, dirname } from 'node:path';
import {
  draftToWrite,
  loadMailAccounts,
  MAIL_SEARCH_PAUSE_MS,
  openMail,
  otherSenderNotice,
  readMailFile,
  replyStart,
  type MailOnServer,
} from '@goodvibes/client-runtime';
import { fileText, firstChars } from '@goodvibes/contracts';
import { openWithDesktop } from './table-export.ts';
import { keepTypedMails, NEW_MAIL, openDraftDeletion, openMailForm, unsentMail, type MailFormStart } from './mail-form.ts';
import { openMailboxes } from './mailboxes.ts';
import { callAutoEnableRpc, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import {
  allAddresses,
  MAIL_FOLDERS,
  maxMailScroll,
  olderLines,
  oneLine,
  openedRows,
  ROWS_ABOVE,
  type Mail,
  type MailFile,
  type MailFolder,
  type OlderMails,
  type OpenedMail,
} from './modals/mail.ts';
import { keepRows } from './modals/large-text-rows.ts';
import { saysAway } from './modals/notice.ts';
import { PagedRows, READ_AHEAD } from './paged-list.ts';
import { FOR_THE_DESKTOP, MAX_TEXT_CHARS, placeToOpen, saveToDownloads } from './file-downloads.ts';
import { collapseHome } from './splash.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

type MailModal = Extract<ActiveWorkspaceModal, { kind: 'mail' }>;

/** The list shows no texts; they come with opening a mail. */
const MAIL_PREVIEW_CHARS = 0;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function draw(actions: TuiSessionActions, screen: MailModal): void {
  screen.change += 1;
  actions.renderNow();
}

/** Say something in the window, or below the conversation when it has been closed. */
function say(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, text: string, isError = false): void {
  if (tui.closed) return;
  if (tui.activeWorkspaceModal !== screen) {
    actions.setTransientStatus(text);
    return;
  }
  screen.notice = { text, isError };
  draw(actions, screen);
}

/** The mails of a folder. They are read while the screen shows them. */
function mailsOf(tui: TuiSessionState, actions: TuiSessionActions, folder: MailFolder, query: string, screen: () => MailModal): MailModal['mails'] {
  const mails: MailModal['mails'] = new PagedRows<Mail, readonly MailOnServer[]>(async (page) => {
    const { messages, total, missing } = await callAutoEnableRpc<{ messages: Mail[]; total: number; missing: readonly MailOnServer[] }>(
      tui, 'mod-email', 'email.list', { folder, previewChars: MAIL_PREVIEW_CHARS, ...page },
    );
    return { items: messages, total, about: missing };
  }, () => {
    if (tui.closed || tui.activeWorkspaceModal !== screen() || screen().mails !== mails) return false;
    draw(actions, screen());
    fetchOlder(tui, actions, screen());
    return true;
  }, query);
  return mails;
}

/**
 * Goes on with what the mail server has once the selected mail comes near the place where some are missing. Mails that
 * did not come are asked for again only with `isRetry`.
 */
function fetchOlder(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, isRetry = false): void {
  const { folder, mails } = screen;
  const query = mails.shownQuery;
  const isSameList = screen.older?.folder === folder && screen.older.query === query;
  const older: OlderMails = isSameList ? screen.older! : { folder, query, wasAsked: false, isAsking: false };
  if (!isSameList) clearTimeout(screen.older?.pause);
  screen.older = older;
  const isNear = olderLines(screen).some(({ index, isProblem }) => (isRetry || !isProblem) && index <= mails.selectedIndex + READ_AHEAD);
  if (older.isAsking || !isNear) return;
  const isShown = (): boolean => !tui.closed && tui.activeWorkspaceModal === screen && screen.older === older;
  const ask = async (): Promise<void> => {
    if (isShown()) {
      older.wasAsked = true;
      try {
        await tui.client.call('email.older', { folder, query, retry: isRetry }, { isShown: true });
        older.error = undefined;
        if (isShown()) await mails.reloadFrom(Math.min(mails.rows?.length ?? 0, ...olderLines(screen).map(({ index }) => index)));
      } catch (err) {
        older.error = messageOf(err);
      }
    }
    older.isAsking = false;
    if (!isShown()) return;
    draw(actions, screen);
    fetchOlder(tui, actions, screen);
  };
  older.isAsking = true;
  // What is typed is looked for on the mail server once nobody types on
  if (query && !older.wasAsked) older.pause = setTimeout(() => void ask(), MAIL_SEARCH_PAUSE_MS);
  else void ask();
}

/** What became of an own mail shows by itself while it stands open. */
async function readOpenedAgain(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal): Promise<void> {
  const { opened } = screen;
  if (!opened || opened.isLoading || (opened.mail.folder !== 'drafts' && opened.mail.folder !== 'sent')) return;
  // One that is not here any more stays open until it is left
  const mail = await tui.client.call<Mail>('email.read', { id: opened.mail.id }, { isShown: true }).catch(() => undefined);
  if (!mail || screen.opened?.mail.id !== mail.id) return;
  if (mail.body === screen.opened.mail.body) keepRows(screen.opened.mail, mail);
  screen.opened.mail = mail;
  if (!tui.closed && tui.activeWorkspaceModal === screen) draw(actions, screen);
}

/** Reads the mails that are shown, and how it stands with the mailboxes they come from. */
async function readMails(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal): Promise<void> {
  void readOpenedAgain(tui, actions, screen);
  void keepTypedMails(tui, (text) => {
    // Also on these mails when something stands over them
    screen.saidOfTyped = [...screen.saidOfTyped ?? [], text];
    if (tui.closed) return;
    if (tui.activeWorkspaceModal === screen) draw(actions, screen);
    else actions.setTransientStatus(text);
  });
  await screen.mails.reload();
  // The list says why it could not be read; the mailboxes can't be asked for the same reason.
  const { accounts, configuredSender } = await loadMailAccounts(tui.client).catch(() => ({ accounts: [], configuredSender: undefined }));
  screen.mailboxProblems = [...accounts, ...(configuredSender ? [configuredSender] : [])].filter(({ problem }) => problem !== undefined).length;
  if (!tui.closed && tui.activeWorkspaceModal === screen) draw(actions, screen);
}

/** Shows the inbox, or the mail with this id above it. With `goBack` it leads back to where it was opened from. */
export function openMailScreen(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  { mailId, goBack }: { readonly mailId?: string | undefined; readonly goBack?: (() => void) | undefined } = {},
): void {
  const screen: MailModal = {
    kind: 'mail', change: 0, isSyncing: false, filesOnTheWay: new Set(), goBack,
    folder: 'inbox', mails: mailsOf(tui, actions, 'inbox', '', () => screen), query: '', mailboxProblems: 0, opened: undefined, notice: undefined,
    hasUnsent: (mailId = NEW_MAIL) => unsentMail(tui, mailId) !== undefined,
    drawAgain: (mailId) => {
      const isOpen = !tui.closed && tui.activeWorkspaceModal === screen && screen.opened?.mail.id === mailId;
      if (isOpen) draw(actions, screen);
      return isOpen;
    },
  };
  tui.activeWorkspaceModal = screen;
  draw(actions, screen);
  void readMails(tui, actions, screen);
  if (mailId !== undefined) void showMailById(tui, actions, screen, mailId);
}

/** One that need not be in the list that is shown. */
async function showMailById(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, id: string): Promise<void> {
  const isWaitedFor = (): boolean => !tui.closed && tui.activeWorkspaceModal === screen && !screen.opened;
  try {
    const mail = await tui.client.call<Mail>('email.read', { id });
    if (isWaitedFor()) await showMail(tui, actions, screen, mail);
  } catch (err) {
    if (isWaitedFor()) say(tui, actions, screen, messageOf(err), true);
  }
}

/** Reads the open list again after mails changed or the service was away. */
export function refreshMails(tui: TuiSessionState, actions: TuiSessionActions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'mail') return;
  if (screen.older) screen.older.error = undefined;
  if (saysAway(screen.notice?.text)) screen.notice = undefined;
  void readMails(tui, actions, screen);
}

function showFolder(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, folder: MailFolder): void {
  Object.assign(screen, { folder, mails: mailsOf(tui, actions, folder, screen.query.trim(), () => screen), above: undefined, notice: undefined });
  draw(actions, screen);
  void screen.mails.reload();
}

async function getNewMail(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal): Promise<void> {
  if (screen.isSyncing) return;
  screen.isSyncing = true;
  say(tui, actions, screen, 'Getting new mail…');
  try {
    const { synced, mailboxes, failed, goesOn } = await tui.client.call<{
      synced: number; mailboxes: number; failed: ReadonlyArray<{ mailbox: string; error: string }>; goesOn: boolean;
    }>('email.sync', { limit: 15 });
    await screen.mails.reload();
    fetchOlder(tui, actions, screen, true);
    const news = `${synced} new mail${synced === 1 ? '' : 's'}`;
    say(tui, actions, screen, [
      mailboxes === 0 ? 'No email account is connected. Connect one under Mailboxes'
        : goesOn ? `${news}, and more are on their way` : synced === 0 ? 'No new mail' : news,
      ...failed.map(({ mailbox, error }) => `Could not fetch mail for ${mailbox}: ${error}`),
    ].join('. '), failed.length > 0);
  } catch (err) {
    say(tui, actions, screen, messageOf(err), true);
  } finally {
    screen.isSyncing = false;
  }
}

/** Shows the mails again as they were left, and reads them again. */
function showAgain(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal): void {
  tui.activeWorkspaceModal = screen;
  screen.notice = undefined;
  draw(actions, screen);
  void readMails(tui, actions, screen);
}

/** Where writing a mail leads back to. */
function backToMails(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, onDone?: () => void): Pick<MailFormStart, 'leave' | 'tell'> {
  return {
    leave: (isDone) => {
      if (isDone) onDone?.();
      showAgain(tui, actions, screen);
    },
    tell: (text, isError) => say(tui, actions, screen, text, isError),
  };
}

function writeNewMail(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal): void {
  openMailForm(tui, actions.renderNow, { ...backToMails(tui, actions, screen), id: NEW_MAIL, mail: { to: '', subject: '', body: '' } });
}

function reply(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, mail: Mail): void {
  openMailForm(tui, actions.renderNow, {
    ...backToMails(tui, actions, screen),
    id: mail.id,
    mail: { ...replyStart(mail), body: '', answers: { id: mail.id, subject: oneLine(mail.subject) || '(no subject)' } },
    accountId: mail.accountId ?? 'default',
    noticeFor: (senders) => otherSenderNotice(senders, mail),
  });
}

function writeOn(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, draft: Mail): void {
  openMailForm(tui, actions.renderNow, {
    ...backToMails(tui, actions, screen, () => { screen.opened = undefined; }),
    id: draft.id,
    mail: draftToWrite(draft),
    draft,
  });
}

async function showMail(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, listed: Mail): Promise<void> {
  screen.opened = { mail: listed, isLoading: true, rowIndex: 0, scroll: 0 };
  screen.notice = undefined;
  draw(actions, screen);
  const isOpen = (): boolean => screen.opened?.mail.id === listed.id;
  try {
    await openMail<Mail>(tui.client, listed.id, (mail) => {
      if (!isOpen()) return;
      Object.assign(screen.opened!, { mail, isLoading: false });
      draw(actions, screen);
    });
  } catch (err) {
    if (!isOpen()) return;
    if (screen.opened!.isLoading) screen.opened = undefined;
    say(tui, actions, screen, messageOf(err), true);
  }
}

/** Do something with a file of a mail, once at a time for each. */
async function withFile(
  tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, file: MailFile,
  use: (read: () => Promise<Uint8Array>) => Promise<string | undefined>,
): Promise<void> {
  if (screen.filesOnTheWay.has(file.id)) return;
  screen.filesOnTheWay.add(file.id);
  let fetching: MailModal['notice'];
  try {
    const said = await use(() => {
      say(tui, actions, screen, `Fetching ${file.filename}…`);
      fetching = screen.notice;
      return readMailFile(tui.client, file.id);
    });
    if (said !== undefined) say(tui, actions, screen, said);
    else if (fetching && screen.notice === fetching) {
      screen.notice = undefined;
      draw(actions, screen);
    }
  } catch (err) {
    say(tui, actions, screen, messageOf(err), true);
  } finally {
    screen.filesOnTheWay.delete(file.id);
  }
}

function openFile(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, mail: OpenedMail, file: MailFile): void {
  if (file.link) {
    if (tui.deps.openFile?.(file.link) ?? openWithDesktop(file.link, tui.cwd)) return say(tui, actions, screen, `Opened ${file.filename}`);
    screen.opened = { ...mail, scroll: 0, shownFile: { name: file.filename, text: `This file is kept online:\n\n${file.link}` } };
    screen.notice = undefined;
    return draw(actions, screen);
  }
  void withFile(tui, actions, screen, file, async (read) => {
    /** The mail as it stands open now: its text may have come since. Undefined when it was closed. */
    const stillOpen = (): OpenedMail | undefined =>
      (tui.activeWorkspaceModal === screen && screen.opened?.mail.id === mail.mail.id ? screen.opened : undefined);
    if (FOR_THE_DESKTOP.test(file.filename)) {
      const path = await placeToOpen(tui.dataDir, file, async (write) => write(await read()));
      if (!stillOpen()) return undefined;
      return tui.deps.openFile?.(path) ?? openWithDesktop(path, tui.cwd)
        ? `Opened ${file.filename}`
        : `There is no desktop here to open ${file.filename}. Press s to save it.`;
    }
    const bytes = await read();
    const open = stillOpen();
    if (!open) return undefined;
    const text = fileText(bytes, file.contentType);
    if (text === undefined) return `${file.filename} holds no text that can be shown. Press s to save it.`;
    screen.opened = {
      ...open,
      scroll: 0,
      shownFile: {
        name: file.filename,
        text: text.length > MAX_TEXT_CHARS ? `${firstChars(text, MAX_TEXT_CHARS)}\n\n[The file goes on. Save it to read the rest.]` : text,
      },
    };
    screen.notice = undefined;
    draw(actions, screen);
    return undefined;
  });
}

function handleOpenedKey(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, opened: OpenedMail, ev: ModalKeyEvent, nav: ModalNav): void {
  const rows = openedRows(screen, opened, tui.getSize());
  const row = rows[opened.rowIndex];
  if ((nav === 'choose' || ev.name === 'return') && row) {
    screen.saidOfTyped = undefined;
    if (row.does === 'open') openFile(tui, actions, screen, opened, row.file);
    else if (row.does === 'reply') reply(tui, actions, screen, opened.mail);
    else if (row.does === 'write on') writeOn(tui, actions, screen, opened.mail);
    else if (row.does === 'addresses') {
      screen.opened = { ...opened, scroll: 0, shownFile: { name: 'Addresses', text: allAddresses(opened.mail) } };
      screen.notice = undefined;
      draw(actions, screen);
    } else openDraftDeletion(tui, actions.renderNow, opened.mail, backToMails(tui, actions, screen, () => { screen.opened = undefined; }));
    return;
  }
  if (ev.char === 's' && !ev.ctrl && !ev.alt && row?.does === 'open' && !row.file.link) {
    const { file } = row;
    void withFile(tui, actions, screen, file, async (read) => {
      const path = await saveToDownloads(file.filename, await read());
      return `Saved as ${basename(path)} in ${collapseHome(dirname(path))}`;
    });
    return;
  }
  const maxScroll = maxMailScroll(screen, opened, tui.getSize());
  const from = Math.min(opened.scroll, maxScroll);
  // Up and down go through the rows first and then through the text.
  if (nav === 'move-up' && from === 0) opened.rowIndex = Math.max(0, opened.rowIndex - 1);
  else if (nav === 'move-up') opened.scroll = from - 1;
  else if (nav === 'move-down' && opened.rowIndex < rows.length - 1) opened.rowIndex += 1;
  else if (nav === 'move-down') opened.scroll = Math.min(maxScroll, from + 1);
  else if (ev.name === 'pageup') opened.scroll = Math.max(0, from - 10);
  else if (ev.name === 'pagedown') opened.scroll = Math.min(maxScroll, from + 10);
  else if (ev.name === 'home') opened.scroll = 0;
  // The end of a very long text comes a little later
  else if (ev.name === 'end') opened.scroll = Infinity;
  else return;
  draw(actions, screen);
}

export function searchMails(actions: TuiSessionActions, screen: MailModal, query: string): void {
  Object.assign(screen, { query, above: undefined, notice: undefined });
  screen.mails.search(query);
  draw(actions, screen);
}

export function handleMailKey(tui: TuiSessionState, actions: TuiSessionActions, screen: MailModal, ev: ModalKeyEvent, nav: ModalNav): void {
  if (screen.opened) return handleOpenedKey(tui, actions, screen, screen.opened, ev, nav);
  const { mails, above } = screen;
  /** The rows above the mails are those before 0. */
  const at = above ? ROWS_ABOVE.indexOf(above) - ROWS_ABOVE.length : mails.selectedIndex;
  const move = (index: number): void => {
    screen.above = index < 0 ? ROWS_ABOVE[Math.max(0, ROWS_ABOVE.length + index)] : undefined;
    mails.select(index);
    screen.notice = undefined;
    draw(actions, screen);
    fetchOlder(tui, actions, screen);
  };
  if (nav === 'move-up') return move(at - 1);
  if (nav === 'move-down') return move(at + 1);
  if (ev.name === 'pageup') return move(at - 10);
  if (ev.name === 'pagedown') return move(at + 10);
  if (ev.name === 'home') return move(-ROWS_ABOVE.length);
  if (ev.name === 'end') return move(Math.max(0, mails.total - 1));
  if (ev.name === 'tab') {
    const at = MAIL_FOLDERS.findIndex(({ id }) => id === screen.folder) + (ev.shift ? -1 : 1);
    return showFolder(tui, actions, screen, MAIL_FOLDERS.at(at % MAIL_FOLDERS.length)!.id);
  }
  if (ev.ctrl && ev.name === 'r') return void getNewMail(tui, actions, screen);
  if (ev.ctrl && ev.name === 'u') return searchMails(actions, screen, '');
  if (nav === 'choose' || ev.name === 'return') {
    screen.saidOfTyped = undefined;
    if (above === 'new') writeNewMail(tui, actions, screen);
    else if (above === 'mailboxes') openMailboxes(tui, actions.renderNow, () => showAgain(tui, actions, screen));
    else if (mails.selected) void showMail(tui, actions, screen, mails.selected);
  } else if (ev.name === 'backspace') searchMails(actions, screen, deleteLastCodePoint(screen.query));
  else if (ev.char && !ev.ctrl && !ev.alt) searchMails(actions, screen, screen.query + ev.char);
}

/** Back from a file to its mail, from a mail to the list, and from a search to all mails. */
export function leaveMailPart(actions: TuiSessionActions, screen: MailModal): boolean {
  if (screen.opened?.shownFile) screen.opened = { ...screen.opened, shownFile: undefined, scroll: 0 };
  else if (screen.opened) screen.opened = undefined;
  else if (screen.query) searchMails(actions, screen, '');
  else if (screen.goBack) {
    screen.goBack();
    return true;
  } else return false;
  screen.notice = undefined;
  draw(actions, screen);
  return true;
}

export function handleMailHit(tui: TuiSessionState, actions: TuiSessionActions, hitId: string): boolean {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'mail') return false;
  const folder = MAIL_FOLDERS.find(({ id }) => hitId === `tab:mail:${id}`);
  if (folder) {
    showFolder(tui, actions, screen, folder.id);
    return true;
  }
  if (hitId === 'mail-older') {
    fetchOlder(tui, actions, screen, true);
    return true;
  }
  const [what, at] = hitId.split(':');
  const index = Number(at);
  const choose = (): void => handleMailKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
  if (what === 'mail' || what === 'mail-above') {
    screen.above = ROWS_ABOVE.find((id) => what === 'mail-above' && id === at);
    if (what === 'mail') screen.mails.select(index);
    choose();
    return true;
  }
  const { opened } = screen;
  if (what !== 'mail-row' || !opened) return false;
  // The first click on a file chooses it, the next one opens it.
  const isChosen = opened.rowIndex === index || openedRows(screen, opened, tui.getSize())[index]?.does !== 'open';
  opened.rowIndex = index;
  if (isChosen) choose();
  else draw(actions, screen);
  return true;
}
