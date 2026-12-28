/** The mail in the terminal: the mails of a folder, and one of them with its files and its text. */
import { olderMailLines, whyNotDone, type MailOnServer, type OlderMailLine } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, fileSizeText, firstChars, mailRemarks, mailTextWithFiles, type MailState } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import { rowsInView, type RowsView } from '../paged-rows.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawTabs,
  finishModal,
  firstLines,
  fitModalPresetHeight,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  titleRoom,
  wrapLines,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { longTextRows } from './long-rows.ts';

export const MAIL_FOLDERS = [
  { id: 'inbox', name: 'Inbox', whenEmpty: 'No received mail yet. Email accounts are connected under Mailboxes.' },
  { id: 'sent', name: 'Sent', whenEmpty: 'No sent mail yet.' },
  { id: 'drafts', name: 'Drafts', whenEmpty: 'No drafts.' },
  { id: 'archive', name: 'Archived', whenEmpty: 'No archived mail.' },
] as const;

export type MailFolder = (typeof MAIL_FOLDERS)[number]['id'];

export interface MailFile {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly textAt?: number | undefined;
  /** Where the file is when it is kept online and the mail only points to it. */
  readonly link?: string | undefined;
}

export interface Mail extends MailState {
  readonly id: string;
  readonly folder: MailFolder;
  readonly fromAddr: string;
  readonly toAddr?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly accountId?: string | undefined;
  /** Of a draft that is an answer. */
  readonly inReplyTo?: string | undefined;
  readonly attachments?: readonly MailFile[] | undefined;
}

export interface OpenedMail {
  mail: Mail;
  /** The whole text is still on its way. */
  isLoading: boolean;
  /** One of its files, shown here as text, or all its addresses. */
  readonly shownFile?: { readonly name: string; readonly text: string } | undefined;
  /** Which of `openedRows` is selected. */
  rowIndex: number;
  scroll: number;
}

/** The older mails of one list, which come from the mail server. */
export interface OlderMails {
  readonly folder: MailFolder;
  readonly query: string;
  /** They were asked for before. */
  wasAsked: boolean;
  /** They are on their way, or will be asked for when nobody types on. */
  isAsking: boolean;
  pause?: ReturnType<typeof setTimeout> | undefined;
  /** Why they could not be asked for. */
  error?: string | undefined;
}

/** The rows above the mails, from the top. */
export const ROWS_ABOVE = ['new', 'mailboxes'] as const;
export type RowAbove = (typeof ROWS_ABOVE)[number];

export interface MailScreen {
  folder: MailFolder;
  mails: RowsView<Mail, readonly MailOnServer[]>;
  older?: OlderMails | undefined;
  query: string;
  /** The row above the mails that is selected instead of a mail. */
  above?: RowAbove | undefined;
  /** How many mailboxes are not read at the moment. */
  mailboxProblems: number;
  opened: OpenedMail | undefined;
  notice: { readonly text: string; readonly isError?: boolean | undefined } | undefined;
  /** What became of texts whose draft is gone. Nobody asked for it, so it stays until something is chosen. */
  saidOfTyped?: readonly string[] | undefined;
  /** Whether something was written for this mail, or without an id as a new one, that is not sent yet. */
  readonly hasUnsent: (mailId?: string) => boolean;
  /** More rows of the text of this mail are there. Says whether it is still open. */
  readonly drawAgain: (mailId: string) => boolean;
}

/** What can be done with an open mail, and its files. */
export type OpenedRow =
  | { readonly does: 'reply' | 'write on' | 'delete' | 'addresses'; readonly label: string }
  | { readonly does: 'open'; readonly file: MailFile };

export function openedRows(
  { hasUnsent }: Pick<MailScreen, 'hasUnsent'>, { mail, shownFile, isLoading }: OpenedMail, size: ScreenSize,
): readonly OpenedRow[] {
  if (shownFile) return [];
  const actions: readonly OpenedRow[] = mail.folder !== 'drafts'
    ? [{ does: 'reply', label: hasUnsent(mail.id) ? 'Go on with your reply' : 'Reply' }]
    // The text of a draft has to be here before it can be gone on with
    : isLoading ? [] : [{ does: 'write on', label: 'Go on writing' }, { does: 'delete', label: 'Delete the draft…' }];
  const addresses: readonly OpenedRow[] = actions.length > 0 && addressLines(mail, widthOf(size)).isCut ? [{ does: 'addresses', label: 'Show all addresses' }] : [];
  return [...actions, ...addresses, ...(mail.attachments ?? []).map((file) => ({ does: 'open', file }) as const)];
}

/** Who the mail is from and who it goes to, each with what stands before them. */
const addressesOf = (mail: Mail): ReadonlyArray<readonly [string, string]> => [
  ['From', oneLine(mail.fromAddr)],
  ...(mail.toAddr ? [['To', oneLine(mail.toAddr)] as const] : []),
  ...(mail.replyTo ? [['Reply to', oneLine(mail.replyTo)] as const] : []),
];

/** So many lines of each stand above the text of a mail. */
const MOST_ADDRESS_LINES = 4;

function addressLines(mail: Mail, width: number): { readonly lines: readonly string[]; readonly isCut: boolean } {
  // More than so many characters can't stand on these lines, and thousands of addresses take a while to put on lines
  const room = width * MOST_ADDRESS_LINES * 2;
  const all = addressesOf(mail).map(([name, some]) => `${name}: ${some}`);
  return {
    lines: all.flatMap((line) => firstLines(firstChars(line, room), width, MOST_ADDRESS_LINES)),
    isCut: all.some((line) => line.length > room || wrapLines(line, width).length > MOST_ADDRESS_LINES),
  };
}

/** All of them, each on a line of its own. */
export const allAddresses = (mail: Mail): string => addressesOf(mail)
  .map(([name, all]) => `${name}:\n${all.replace(/(@[^\s@,;<>"]+>?) ?[,;] ?/g, '$1\n')}`).join('\n\n');

interface ScreenSize {
  readonly cols: number;
  readonly rows: number;
}

/** How wide the text of an open mail is. */
const widthOf = ({ cols, rows }: ScreenSize): number => (
  computeModalFrameLayout(cols, rows, { height: fitModalPresetHeight(rows, 'tall'), center: true }).innerWidth
);

interface DrawOptions extends ScreenSize {
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

const LIST_HINTS: readonly KitHint[] = [['↑↓', 'move'], ['⏎', 'open'], ['tab', 'folder'], ['ctrl+r', 'get new mail'], ['esc', 'close']];

function openedHints(screen: MailScreen, opened: OpenedMail, size: ScreenSize): readonly KitHint[] {
  const row = openedRows(screen, opened, size)[opened.rowIndex];
  const forRow: readonly KitHint[] = !row ? []
    : row.does !== 'open' ? [['⏎', 'choose']]
    : row.file.link ? [['⏎', 'open file']]
    : [['⏎', 'open file'], ['s', 'save file']];
  return [['↑↓', 'move'], ['PgUp/PgDn', 'scroll'], ...forRow, ['esc', 'back']];
}

// Kept, because a list of thousands is made anew for every key press
const TIME = new Intl.DateTimeFormat(DATE_LANGUAGE, { hour: 'numeric', minute: '2-digit' });
const DAY = new Intl.DateTimeFormat(DATE_LANGUAGE, { day: 'numeric', month: 'short' });
const DAY_AND_YEAR = new Intl.DateTimeFormat(DATE_LANGUAGE, { day: 'numeric', month: 'short', year: 'numeric' });

export function dayOrTime(at: number): string {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return TIME.format(date);
  return (date.getFullYear() === now.getFullYear() ? DAY : DAY_AND_YEAR).format(date);
}

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The lines between what can be chosen and the text or the list. What was typed gets at most half of the `body` rows, the newest first. */
function noticeRows({ notice, saidOfTyped = [] }: MailScreen, width: number, body: number): ReadonlyArray<{ readonly text: string; readonly isError: boolean }> {
  const ofTyped = saidOfTyped.toReversed().map(oneLine).join('\n');
  return [
    ...(ofTyped ? firstLines(ofTyped, width, Math.floor(body / 2)).map((text) => ({ text, isError: false })) : []),
    ...(notice ? firstLines(oneLine(notice.text), width, 5).map((text) => ({ text, isError: notice.isError === true })) : []),
  ];
}

/** What stands above the text of an open mail, and which part of the text there is room for. */
function openedParts(screen: MailScreen, opened: OpenedMail, { cols, rows }: DrawOptions) {
  const layout = computeModalFrameLayout(cols, rows, { hints: openedHints(screen, opened, { cols, rows }), height: fitModalPresetHeight(rows, 'tall'), center: true });
  const { mail, shownFile, isLoading } = opened;
  const body = layout.bottom - layout.top + 1;
  const subject = oneLine(mail.subject);
  const head = shownFile ? [] : [
    ...(clipText(subject, titleRoom(layout)) === subject ? [] : firstLines(`Subject: ${subject}`, layout.innerWidth, 8)),
    ...addressLines(mail, layout.innerWidth).lines,
    ...wrapLines(new Date(mail.receivedAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' }), layout.innerWidth),
    ...mailRemarks(mail).flatMap((remark) => firstLines(oneLine(remark), layout.innerWidth, 8)),
  ];
  const choices = openedRows(screen, opened, { cols, rows });
  // Many files leave room for the text; the list of them scrolls.
  const listRows = Math.min(choices.length, Math.max(2, Math.floor(body / 3)));
  const notices = noticeRows(screen, layout.innerWidth, body);
  const used = head.length + listRows + notices.length + (head.length + listRows > 0 ? 1 : 0);
  const room = Math.max(1, body - used);
  const text = (): string => shownFile?.text ?? (/\S/.test(mail.body) ? mailTextWithFiles(mail.body, mail.attachments ?? []) : 'This mail has no text.');
  const lines = isLoading && !shownFile ? ['Loading…'] : longTextRows(shownFile ?? mail, text, layout.innerWidth, () => screen.drawAgain(mail.id));
  return { head, choices, listRows, notices, room, lines, maxScroll: Math.max(0, lines.length - room) };
}

export function maxMailScroll(screen: MailScreen, opened: OpenedMail, size: ScreenSize): number {
  return openedParts(screen, opened, size).maxScroll;
}

function buildOpenedMail(screen: MailScreen, opened: OpenedMail, options: DrawOptions): SurfaceLayer {
  const tokens = resolveKitTokens(options.tokens, options.isLight);
  const { head, choices, listRows, notices, room, lines, maxScroll } = openedParts(screen, opened, options);
  const frame = beginModal(options.cols, options.rows, {
    title: opened.shownFile?.name ?? (oneLine(opened.mail.subject) || '(no subject)'),
    hints: openedHints(screen, opened, options),
    height: fitModalPresetHeight(options.rows, 'tall'),
    center: true,
    tokens,
    isLight: options.isLight,
  });
  const width = frame.r - frame.l + 1;
  let y = frame.top;
  for (const line of head) {
    frame.canvas.put(frame.l, y, clipText(line, width), { fg: tokens.textMuted });
    y += 1;
  }
  if (listRows > 0) {
    const rows: KitRow[] = choices.map((row, index) => ({
      ...(row.does === 'open'
        ? { label: row.file.filename, right: row.file.link ? 'kept online' : fileSizeText(row.file.sizeBytes) }
        : { label: row.label, danger: row.does === 'delete' }),
      selected: index === opened.rowIndex,
      hitId: `mail-row:${index}`,
    }));
    drawList(frame.canvas, { rows, top: y, bottom: y + listRows - 1, x0: frame.l, x1: frame.r });
    y += listRows;
  }
  for (const { text, isError } of notices) {
    frame.canvas.put(frame.l, y, text, { fg: isError ? tokens.error : tokens.success, bold: true });
    y += 1;
  }
  if (head.length + listRows > 0) y += 1;
  const from = Math.min(opened.scroll, maxScroll);
  for (const line of lines.slice(from, from + room)) {
    frame.canvas.put(frame.l, y, line, { fg: tokens.text });
    y += 1;
  }
  frame.hintRight = scrollCountText(from, maxScroll - from);
  return finishModal(frame);
}

/** Where the list lacks mails that are still on their mail server. */
export function olderLines({ folder, mails, older }: MailScreen): readonly OlderMailLine[] {
  const { rows, total, about, shownQuery } = mails;
  if (!rows || !about) return [];
  const failed = older?.folder === folder && older.query === shownQuery ? older.error : undefined;
  return olderMailLines({ mails: rows, total, missing: about, isSearch: shownQuery !== '', failed });
}

export function buildMailModal(screen: MailScreen, options: DrawOptions): SurfaceLayer {
  if (screen.opened) return buildOpenedMail(screen, screen.opened, options);
  const tokens = resolveKitTokens(options.tokens, options.isLight);
  const folder = MAIL_FOLDERS.find(({ id }) => id === screen.folder) ?? MAIL_FOLDERS[0];
  const frame = beginModal(options.cols, options.rows, {
    title: 'Mail',
    hints: LIST_HINTS,
    height: fitModalPresetHeight(options.rows, 'tall'),
    center: true,
    tokens,
    isLight: options.isLight,
  });
  const { rows: mails, total, about, shownQuery, problem, selectedIndex } = screen.mails;
  const more = about?.length ? '+' : '';
  // None so far, and older ones not read yet: that is no number.
  const count = mails && (total > 0 || !more)
    ? shownQuery ? `${total}${more} found` : `${total}${more} ${total === 1 && !more ? 'mail' : 'mails'}`
    : undefined;
  const isOwn = folder.id === 'sent' || folder.id === 'drafts';
  let y = frame.top;
  drawTabs(frame.canvas, frame.l, y, MAIL_FOLDERS.map(({ id, name }) => ({ id: `mail:${id}`, label: name, active: id === folder.id })), frame.r);
  y += 1;
  searchRow(frame, y, screen.query, 'Search these mails', count);
  y += 2;
  const width = frame.r - frame.l + 1;
  for (const { text, isError } of noticeRows(screen, width, frame.bottom - frame.top + 1)) {
    frame.canvas.put(frame.l, y, text, { fg: isError ? tokens.error : tokens.success, bold: true });
    y += 1;
  }
  if (problem !== undefined) {
    for (const line of firstLines(whyNotDone('This list could not be loaded', oneLine(problem)), width, 5)) {
      frame.canvas.put(frame.l, y, line, { fg: tokens.error, bold: true });
      y += 1;
    }
  }
  const { above: selectedAbove, mailboxProblems } = screen;
  const problems = mailboxProblems > 0 ? { right: `${mailboxProblems} with a problem`, danger: true } : {};
  const rowsAbove: Readonly<Record<RowAbove, KitRow>> = {
    new: { label: screen.hasUnsent() ? 'Go on with the new mail' : 'New mail' },
    mailboxes: { label: 'Mailboxes', ...problems },
  };
  drawList(frame.canvas, {
    rows: ROWS_ABOVE.map((id) => ({ ...rowsAbove[id], selected: id === selectedAbove, hitId: `mail-above:${id}` })),
    top: y,
    bottom: y + ROWS_ABOVE.length - 1,
    x0: frame.l,
    x1: frame.r,
  });
  y += ROWS_ABOVE.length;
  const view = rowsInView(screen.mails, Math.max(1, frame.bottom - y + 1));
  const lines = olderLines(screen);
  const linesBefore = (index: number): readonly KitRow[] => lines.filter((line) => line.index === index).flatMap(({ text, isProblem }) => (
    firstLines(oneLine(text), width, 5).map((label): KitRow => (
      isProblem ? { label, labelFg: tokens.error, hitId: 'mail-older' } : { label, muted: true }
    ))
  ));
  const rows = view.rows.flatMap((mail, at): readonly KitRow[] => {
    const index = view.from + at;
    const files = mail.attachments?.length ?? 0;
    return [...linesBefore(index), {
      label: oneLine(mail.subject) || '(no subject)',
      desc: oneLine(isOwn ? mail.toAddr ?? '' : mail.fromAddr),
      // The open mail says it in a whole sentence
      right: [
        ...(mail.mayBeOut ? ['may have gone out'] : []),
        ...(mail.noCopyBecause !== undefined ? ['no copy in the account'] : []),
        ...(files > 0 ? [`${files} ${files === 1 ? 'file' : 'files'}`] : []),
        dayOrTime(mail.receivedAt),
      ].join(' · '),
      selected: index === selectedIndex && selectedAbove === undefined,
      hitId: `mail:${index}`,
      of: mail.id,
    }];
  });
  const end = view.from + view.rows.length;
  if (end === (mails?.length ?? 0)) rows.push(...linesBefore(end));
  if (rows.length === 0 && problem === undefined) {
    rows.push({ label: !mails ? 'Loading…' : shownQuery ? `No mail found for "${shownQuery}".` : folder.whenEmpty, muted: true });
  }
  const { above, rendered } = drawList(frame.canvas, { rows, top: y, bottom: frame.bottom, x0: frame.l, x1: frame.r });
  const mailsIn = (part: readonly KitRow[]): number => part.filter(({ hitId }) => hitId?.startsWith('mail:')).length;
  const hidden = view.from + mailsIn(rows.slice(0, above));
  frame.hintRight = scrollCountText(hidden, total - hidden - mailsIn(rows.slice(above, above + rendered)));
  return finishModal(frame);
}
