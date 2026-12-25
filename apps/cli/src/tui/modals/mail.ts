/** The mail in the terminal: the mails of a folder, and one of them with its files and its text. */
import { fileSizeText, mailTextWithFiles } from '@goodvibes/contracts';
import { stripAllAnsi } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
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
}

export interface OpenedMail {
  readonly mail: Mail;
  /** The whole text is still on its way. */
  readonly isLoading: boolean;
  /** One of its files, shown here as text. */
  readonly shownFile?: { readonly name: string; readonly text: string } | undefined;
  fileIndex: number;
  scroll: number;
}

export interface MailScreen {
  folder: MailFolder;
  /** Missing until they are read. */
  mails: readonly Mail[] | undefined;
  query: string;
  selectedIndex: number;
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

export function shownMails({ mails, query }: MailScreen): readonly Mail[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted || !mails) return mails ?? [];
  return mails.filter((mail) => [mail.subject, mail.fromAddr, mail.toAddr ?? '', mail.body, ...(mail.attachments ?? []).map((file) => file.filename)]
    .some((text) => text.toLowerCase().includes(wanted)));
}

function dayOrTime(at: number): string {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

const wrapped = new WeakMap<object, { readonly width: number; readonly lines: readonly string[] }>();

/** The rows a text takes. They are kept, for scrolling asks for them with every step. */
function textRows(owner: Mail | NonNullable<OpenedMail['shownFile']>, text: string, width: number): readonly string[] {
  const known = wrapped.get(owner);
  if (known?.width === width) return known.lines;
  const plain = stripAllAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .trimEnd();
  const lines = plain.split('\n').flatMap((line) => wrapAnsiLine(line, width));
  wrapped.set(owner, { width, lines });
  return lines;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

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
  const mails = shownMails(screen);
  const isOwn = folder.id === 'sent' || folder.id === 'drafts';
  let y = frame.top;
  drawTabs(frame.canvas, frame.l, y, MAIL_FOLDERS.map(({ id, name }) => ({ id: `mail:${id}`, label: name, active: id === folder.id })), frame.r);
  y += 1;
  searchRow(frame, y, screen.query, 'Search these mails', screen.mails ? `${mails.length} shown` : undefined);
  y += 2;
  for (const line of noticeRows(screen, frame.r - frame.l + 1)) {
    frame.canvas.put(frame.l, y, line, { fg: screen.notice?.isError ? tokens.error : tokens.success, bold: true });
    y += 1;
  }
  const rows: KitRow[] = mails.map((mail, index) => {
    const files = mail.attachments?.length ?? 0;
    return {
      label: oneLine(mail.subject) || '(no subject)',
      desc: oneLine(isOwn ? mail.toAddr ?? '' : mail.fromAddr),
      right: [...(files > 0 ? [`${files} ${files === 1 ? 'file' : 'files'}`] : []), dayOrTime(mail.receivedAt)].join(' · '),
      selected: index === screen.selectedIndex,
      hitId: `mail:${index}`,
    };
  });
  if (rows.length === 0) {
    rows.push({ label: screen.mails === undefined ? 'Loading…' : screen.query.trim() ? `No mail matching "${screen.query.trim()}".` : folder.whenEmpty, muted: true });
  }
  const shown = drawList(frame.canvas, { rows, top: y, bottom: frame.bottom, x0: frame.l, x1: frame.r });
  frame.hintRight = scrollCountText(shown.above, shown.below);
  return finishModal(frame);
}
