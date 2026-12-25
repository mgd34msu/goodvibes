/** What a mail says, in the order in which it says it: its texts as one, and where its files stand between them. */
import { stripHtmlToText } from './html-text.ts';
import { MAX_TEXT_BYTES, noteMissing, type MissingText } from './mail-text.ts';

/** A part of a mail. Each mail service adds what is needed to fetch it there. */
export interface MailPart {
  /** `text/plain`, in small letters. */
  readonly type: string;
  readonly filename?: string | undefined;
  /** Sent as a file to keep, whatever is in it. */
  readonly isAttached?: boolean | undefined;
  /** The name by which the HTML of the mail shows it, as `<image1@host>`. */
  readonly contentId?: string | undefined;
  /** What the part consists of, when it is not a text or a file itself. */
  readonly parts?: readonly this[] | undefined;
}

export interface PlacedFile<P> {
  readonly part: P;
  /** Before which character of the text it stands. */
  readonly at: number;
}

export interface MailContent<P> {
  readonly text: string;
  readonly files: ReadonlyArray<PlacedFile<P>>;
  /** Whether anything of the text could be read; `text` can also say only that it is missing. */
  readonly hasText: boolean;
  /** Whether a text could not be read at all. */
  readonly isUnread: boolean;
  /** Why texts are cut. */
  readonly missing: readonly MissingText[];
}

/** A text as it is written in the mail. */
export interface WrittenText {
  readonly text: string;
  readonly missing?: MissingText | undefined;
}

const EMPTY = { text: '', files: [], hasText: false, isUnread: false, missing: [] } as const;

const isNamed = (part: MailPart): boolean => Boolean(part.isAttached || part.filename);
/** Parts that only programs need: the looks of the HTML, and a form for some web mailers. */
const isForPrograms = (part: MailPart): boolean => !isNamed(part) && /^text\/(?:css|x-amp-html)$/.test(part.type);
const isShownText = (part: MailPart): boolean => (
  !part.parts && !isNamed(part) && /^text\/(?:plain|html|enriched|richtext|(?:x-)?markdown|rfc822-headers)$/.test(part.type)
);

/** The files in a form of the text that is not shown. Its texts say what the shown one says. */
function filesIn<P extends MailPart>(form: P): P[] {
  if (form.parts) return form.parts.flatMap((part) => filesIn(part));
  return !isNamed(form) && form.type.startsWith('text/') && form.type !== 'text/calendar' ? [] : [form];
}

/** Whether a mail is nothing but one text, perhaps in several forms. */
export function isOnlyText(mail: MailPart): boolean {
  return mail.type === 'multipart/alternative' && mail.parts ? mail.parts.every(isShownText) : isShownText(mail);
}

/** Plain text comes before HTML, and HTML before everything else. */
function rank(form: MailPart): number {
  const firstText = (part: MailPart): MailPart | undefined => (
    part.parts ? part.parts.map(firstText).find(Boolean) : isShownText(part) ? part : undefined
  );
  const type = firstText(form)?.type;
  return type === 'text/plain' ? 0 : type === 'text/html' ? 1 : 2;
}

/** `[cid:image1@host]` in the plain text of Outlook, `[image: name.png]` in that of Gmail; one from HTML has a mark in front. */
const PLACE = /(\ufffc?)\[(?:cid:([^\]\s]+)|image: ([^\]\n]+))\]/g;

/** `text/enriched` of RFC 1896 as HTML: one line end is a space there, and each further one ends a line. */
function enrichedAsHtml(written: string): string {
  return written
    .replace(/<param>[^<]*<\/param>/gi, '')
    .replace(/&/g, '&amp;')
    .replace(/<</g, '&lt;')
    .replace(/(?:\r?\n)+/g, (ends) => '<br>'.repeat(ends.split('\n').length - 2) || ' ')
    .replace(/<nl>/gi, '<br>');
}

function readableText(type: string, written: string): string {
  if (/html/.test(type)) return stripHtmlToText(written, { showsPictures: true });
  if (/enriched|richtext/.test(type)) return stripHtmlToText(enrichedAsHtml(written));
  return written.replace(/\r\n/g, '\n').trim();
}

function isSameName(a: string | undefined, b: string): boolean {
  const plain = (name: string): string => {
    const id = name.trim().replace(/^<|>$/g, '').toLowerCase();
    try {
      return decodeURIComponent(id);
    } catch {
      return id;
    }
  };
  return a !== undefined && plain(a) === plain(b);
}

/** Put each picture where the text names it, and take the name out of the text. */
function placePictures<P extends MailPart>(content: MailContent<P>): MailContent<P> {
  const { text, files } = content;
  const placed = new Map<P, number>();
  const cuts: Array<{ readonly from: number; readonly length: number }> = [];
  let out = '';
  let from = 0;
  for (const mark of text.matchAll(PLACE)) {
    const [all, isFromHtml, id, name] = mark;
    // Outlook makes the name it shows a picture by out of the name of the file: `image001.png@01DC71A2.3B4C5D60`.
    const file = files.find(({ part }) => !placed.has(part) && (
      id ? isSameName(part.contentId ?? part.filename, part.contentId ? id : id.replace(/@.*$/, '')) : isSameName(part.filename, name!)
    ));
    if (!file && !isFromHtml) continue;
    out += text.slice(from, mark.index);
    from = mark.index + all.length;
    // The empty line it would leave goes too.
    const spare = out === '' || out.endsWith('\n') ? /^\s*/ : out.endsWith(' ') ? /^ / : undefined;
    const length = spare?.exec(text.slice(from, from + 200))?.[0].length ?? 0;
    cuts.push({ from: mark.index, length: all.length + length });
    from += length;
    if (file) placed.set(file.part, out.length);
  }
  if (cuts.length === 0) return content;
  out = (out + text.slice(from)).trimEnd();
  const moved = (at: number): number => at - cuts.reduce((sum, cut) => sum + Math.min(cut.length, Math.max(0, at - cut.from)), 0);
  return {
    ...content,
    text: out,
    files: files.map(({ part, at }) => ({ part, at: Math.min(out.length, placed.get(part) ?? moved(at)) })),
  };
}

/** The words of a text without the addresses its links go to, which not every form of a mail has. */
function wordsOf(text: string): Array<{ readonly word: string; readonly at: number; readonly end: number }> {
  const said = text.replace(/<[^\s<>]+[:@][^\s<>]+>/g, (address) => ' '.repeat(address.length));
  return [...said.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ word: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));
}

/** So many words on each side are enough to tell a place from others like it. */
const WORDS_COMPARED = 12;

/** Where the place `at` in one text lies in another that says the same with other lines and signs; its end when nothing is alike. */
function samePlace(from: string, at: number, text: string): number {
  const there = wordsOf(from);
  const here = wordsOf(text);
  const next = there.findIndex((w) => w.at >= at);
  const n = next === -1 ? there.length : next;
  let best = { alike: 0, at: here.length };
  for (let i = 0; i <= here.length; i += 1) {
    let before = 0;
    while (before < WORDS_COMPARED && here[i - 1 - before] && here[i - 1 - before]!.word === there[n - 1 - before]?.word) before += 1;
    let after = 0;
    while (after < WORDS_COMPARED && here[i + after] && here[i + after]!.word === there[n + after]?.word) after += 1;
    const alike = before + after;
    if (alike > best.alike || (alike > 0 && alike === best.alike && Math.abs(i - n) < Math.abs(best.at - n))) best = { alike, at: i };
  }
  if (best.alike === 0) return text.length;
  // Between the two words, at the end of the line if there is one
  const start = here[best.at - 1]?.end ?? 0;
  const end = here[best.at]?.at ?? text.length;
  const lineEnd = text.indexOf('\n', start);
  return lineEnd !== -1 && lineEnd < end ? lineEnd : end;
}

function join<P>(pieces: ReadonlyArray<MailContent<P>>): MailContent<P> {
  let text = '';
  const files: Array<PlacedFile<P>> = [];
  for (const piece of pieces) {
    if (text && piece.text) text += '\n\n';
    const start = text.length;
    text += piece.text;
    for (const { part, at } of piece.files) files.push({ part, at: start + at });
  }
  return {
    text,
    files,
    hasText: pieces.some((p) => p.hasText),
    isUnread: pieces.some((p) => p.isUnread),
    missing: pieces.flatMap((p) => p.missing),
  };
}

/**
 * All texts of a mail in their order, joined by an empty line, and its files where they stand between them. Of the forms
 * in which a mail offers the same text only one is taken; the files of the others stand where they do there. `load`
 * returns undefined for a text that cannot be read.
 */
export async function readMailContent<P extends MailPart>(
  mail: P,
  load: (part: P) => Promise<WrittenText | undefined>,
): Promise<MailContent<P>> {
  let length = 0;

  const readText = async (part: P): Promise<MailContent<P>> => {
    const written = length < MAX_TEXT_BYTES ? await load(part) : { text: '', missing: 'too-long' as const };
    const text = readableText(part.type, written?.text ?? '');
    length += text.length;
    const missing = written ? written.missing : 'refused';
    return { text: noteMissing(text, missing), files: [], hasText: text !== '', isUnread: !written, missing: written?.missing ? [written.missing] : [] };
  };

  const readForms = async (forms: readonly P[]): Promise<MailContent<P>> => {
    const ranked = [...forms].sort((a, b) => rank(a) - rank(b));
    const tried: Array<MailContent<P>> = [];
    let shown: MailContent<P> | undefined;
    for (let i = 0; i < ranked.length && !shown; i += 1) {
      const content = await read(ranked[i]!);
      if (content.hasText) shown = content;
      else tried.push(content);
    }
    if (!shown) return join(tried);
    const { text } = shown;
    const atEnd = (part: P): PlacedFile<P> => ({ part, at: text.length });
    const files = [...shown.files, ...tried.flatMap((form) => form.files.map(({ part }) => atEnd(part)))];
    for (const other of ranked.slice(tried.length + 1)) {
      const added = filesIn(other);
      if (added.length === 0) continue;
      const isNamedInText = [...text.matchAll(PLACE)].length >= added.length;
      const there = isNamedInText || rank(other) > 1 ? undefined : placePictures(await read(other));
      files.push(...(there?.hasText
        ? there.files.map(({ part, at }) => ({ part, at: samePlace(there.text, at, text) }))
        : added.map(atEnd)));
    }
    return { ...shown, files };
  };

  const read = async (part: P): Promise<MailContent<P>> => {
    if (part.parts) {
      if (part.type === 'multipart/alternative') return readForms(part.parts);
      const pieces: Array<MailContent<P>> = [];
      for (const child of part.parts) pieces.push(await read(child));
      return join(pieces);
    }
    if (isShownText(part)) return readText(part);
    return isForPrograms(part) ? EMPTY : { ...EMPTY, files: [{ part, at: 0 }] };
  };

  if (!mail.parts && mail.type.startsWith('text/') && mail.type !== 'text/calendar') {
    // A mail that is one text shows it, whatever it is called.
    const content = await readText(mail);
    return isNamed(mail) ? { ...content, files: [{ part: mail, at: content.text.length }] } : content;
  }
  const content = placePictures(await read(mail));
  // An invitation comes as a file and once more as a form of the text.
  const hasInvitation = content.files.some(({ part }) => isNamed(part) && (/\bcalendar\b|\bics\b/.test(part.type) || /\.ics$/i.test(part.filename ?? '')));
  return {
    ...content,
    files: content.files
      .filter(({ part }) => !hasInvitation || isNamed(part) || part.type !== 'text/calendar')
      .sort((a, b) => a.at - b.at),
  };
}
