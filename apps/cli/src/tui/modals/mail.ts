/** The mail in the terminal: the mails of a folder, and one of them with its files and its text. */
import { olderMailLines, type MailOnServer, type OlderMailLine } from '@goodvibes/client-runtime';
import { fileSizeText, MAIL_IS_INCOMPLETE, mailTextWithFiles } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import { rowsInView, type RowsView } from '../paged-rows.ts';
import {
  beginModal,
  clipText,
  computeModalFrameLayout,
  drawList,
  drawTabs,
  finishModal,
  fitModalPresetHeight,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';
import { textRows } from './layout.ts';

export const MAIL_FOLDERS = [
  { id: 'inbox', name: 'Inbox', whenEmpty: 'No received mail yet. Email accounts are connected in the web app under Personal, Mail.' },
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

export interface Mail {
  readonly id: string;
  readonly folder: MailFolder;
  readonly fromAddr: string;
  readonly toAddr?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly attachments?: readonly MailFile[] | undefined;
  readonly isIncomplete?: boolean | undefined;
}

export interface OpenedMail {
  mail: Mail;
  /** The whole text is still on its way. */
  isLoading: boolean;
  /** One of its files, shown here as text. */
  readonly shownFile?: { readonly name: string; readonly text: string } | undefined;
  fileIndex: number;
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

export interface MailScreen {
  folder: MailFolder;
  mails: RowsView<Mail, readonly MailOnServer[]>;
  older?: OlderMails | undefined;
  query: string;
  opened: OpenedMail | undefined;
  notice: { readonly text: string; readonly isError?: boolean | undefined } | undefined;
}

interface DrawOptions {
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

const LIST_HINTS: readonly KitHint[] = [['↑↓', 'move'], ['⏎', 'open'], ['tab', 'folder'], ['ctrl+r', 'get new mail'], ['esc', 'close']];

function openedHints({ mail, shownFile }: OpenedMail): readonly KitHint[] {
  const files: readonly KitHint[] = mail.attachments?.length && !shownFile ? [['⏎', 'open file'], ['s', 'save file']] : [];
  return [['↑↓', 'move'], ['PgUp/PgDn', 'scroll'], ...files, ['esc', 'back']];
}

export function dayOrTime(at: number): string {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const noticeRows = ({ notice }: MailScreen, width: number): readonly string[] => (notice ? wrapAnsiLine(oneLine(notice.text), width).slice(0, 5) : []);

/** What stands above the text of an open mail, and which part of the text there is room for. */
function openedParts(screen: MailScreen, opened: OpenedMail, { cols, rows }: DrawOptions) {
  const layout = computeModalFrameLayout(cols, rows, { hints: openedHints(opened), height: fitModalPresetHeight(rows, 'tall'), center: true });
  const { mail, shownFile, isLoading } = opened;
  const body = layout.bottom - layout.top + 1;
  const head = shownFile ? [] : [
    `From: ${oneLine(mail.fromAddr)}`,
    ...(mail.toAddr ? [`To: ${oneLine(mail.toAddr)}`] : []),
    ...(mail.replyTo ? [`Reply to: ${oneLine(mail.replyTo)}`] : []),
    new Date(mail.receivedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
    ...(mail.isIncomplete ? [MAIL_IS_INCOMPLETE] : []),
  ].flatMap((line) => wrapAnsiLine(line, layout.innerWidth).slice(0, 4));
  const files = shownFile ? [] : mail.attachments ?? [];
  // Many files leave room for the text; the list of them scrolls.
  const fileRows = Math.min(files.length, Math.max(2, Math.floor(body / 3)));
  const notices = noticeRows(screen, layout.innerWidth);
  const used = head.length + fileRows + notices.length + (head.length + fileRows > 0 ? 1 : 0);
  const room = Math.max(1, body - used);
  const text = shownFile?.text ?? (isLoading ? 'Loading…' : mail.body.trim() ? mailTextWithFiles(mail.body, files) : 'This mail has no text.');
  const lines = isLoading ? [text] : textRows(shownFile ?? mail, text, layout.innerWidth);
  return { head, files, fileRows, notices, room, lines, maxScroll: Math.max(0, lines.length - room) };
}

export function maxMailScroll(screen: MailScreen, opened: OpenedMail, size: { readonly cols: number; readonly rows: number }): number {
  return openedParts(screen, opened, size).maxScroll;
}

function buildOpenedMail(screen: MailScreen, opened: OpenedMail, options: DrawOptions): SurfaceLayer {
  const tokens = resolveKitTokens(options.tokens, options.isLight);
  const { head, files, fileRows, notices, room, lines, maxScroll } = openedParts(screen, opened, options);
  const frame = beginModal(options.cols, options.rows, {
    title: opened.shownFile?.name ?? (oneLine(opened.mail.subject) || '(no subject)'),
    hints: openedHints(opened),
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
  if (fileRows > 0) {
    const rows: KitRow[] = files.map((file, index) => ({
      label: file.filename,
      right: file.link ? 'kept online' : fileSizeText(file.sizeBytes),
      selected: index === opened.fileIndex,
      hitId: `mail-file:${index}`,
    }));
    drawList(frame.canvas, { rows, top: y, bottom: y + fileRows - 1, x0: frame.l, x1: frame.r });
    y += fileRows;
  }
  for (const line of notices) {
    frame.canvas.put(frame.l, y, line, { fg: screen.notice?.isError ? tokens.error : tokens.success, bold: true });
    y += 1;
  }
  if (head.length + fileRows > 0) y += 1;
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
  const isOwn = folder.id === 'sent' || folder.id === 'drafts';
  let y = frame.top;
  drawTabs(frame.canvas, frame.l, y, MAIL_FOLDERS.map(({ id, name }) => ({ id: `mail:${id}`, label: name, active: id === folder.id })), frame.r);
  y += 1;
  searchRow(frame, y, screen.query, 'Search these mails', mails && (shownQuery ? `${total}${more} found` : `${total}${more} ${total === 1 && !more ? 'mail' : 'mails'}`));
  y += 2;
  const width = frame.r - frame.l + 1;
  for (const line of noticeRows(screen, width)) {
    frame.canvas.put(frame.l, y, line, { fg: screen.notice?.isError ? tokens.error : tokens.success, bold: true });
    y += 1;
  }
  if (problem !== undefined) {
    for (const line of wrapAnsiLine(`This list could not be loaded: ${oneLine(problem)}`, width).slice(0, 5)) {
      frame.canvas.put(frame.l, y, line, { fg: tokens.error, bold: true });
      y += 1;
    }
  }
  const view = rowsInView(screen.mails, Math.max(1, frame.bottom - y + 1));
  const lines = olderLines(screen);
  const linesBefore = (index: number): readonly KitRow[] => lines.filter((line) => line.index === index).flatMap(({ text, isProblem }) => (
    wrapAnsiLine(oneLine(text), width).slice(0, 5).map((label): KitRow => (
      isProblem ? { label, labelFg: tokens.error, hitId: 'mail-older' } : { label, muted: true }
    ))
  ));
  const rows = view.rows.flatMap((mail, at): readonly KitRow[] => {
    const index = view.from + at;
    const files = mail.attachments?.length ?? 0;
    return [...linesBefore(index), {
      label: oneLine(mail.subject) || '(no subject)',
      desc: oneLine(isOwn ? mail.toAddr ?? '' : mail.fromAddr),
      right: [...(files > 0 ? [`${files} ${files === 1 ? 'file' : 'files'}`] : []), dayOrTime(mail.receivedAt)].join(' · '),
      selected: index === selectedIndex,
      hitId: `mail:${index}`,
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
