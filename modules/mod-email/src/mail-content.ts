/** What a mail says, in the order in which it says it: its texts as one, and where its files stand between them. */
import { htmlMailText, TextWithoutMarks, type PageText, type ShownPicture } from '@goodvibes/documents/html-text';
import { changedInSteps, doInSteps, textPieces } from '@goodvibes/sandbox';
import { noteMissing, type MissingText } from './mail-text.ts';

/**
 * So deep parts can lie in each other, as each level is a call within a call. A mail that was forwarded inside of others
 * again and again has two levels for each time.
 */
export const DEEPEST_PART = 400;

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

/** A part of the mail as it was read, before the pictures its text shows are put in their places. */
interface ReadPart<P> extends MailContent<P> {
  readonly pictures: readonly ShownPicture[];
}

const EMPTY = { text: '', files: [], pictures: [], hasText: false, isUnread: false, missing: [] } as const;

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

/**
 * `[cid:image1@host]` in the plain text of Outlook, `[image: photo [1].png]` in that of Gmail. A bracket that never ends
 * ends the search at the next one, so that a text full of them is still read in one go.
 */
const NAMED = /\[(?:cid:(?!\])([^[\]\s]*(?:\[[^[\]\s]*\][^[\]\s]*)*)|image: (?!\])([^[\]\n]*(?:\[[^[\]\n]*\][^[\]\n]*)*))\]/g;

/** `text/enriched` of RFC 1896 as HTML: one line end is a space there, and each further one ends a line. */
function enrichedAsHtml(written: string): string {
  return written
    .replace(/<param>[^<]*<\/param>/gi, '')
    .replace(/&/g, '&amp;')
    .replace(/<</g, '&lt;')
    .replace(/(?:\r?\n)+/g, (ends) => '<br>'.repeat(ends.split('\n').length - 2) || ' ')
    .replace(/<nl>/gi, '<br>');
}

/** In steps, for `doInSteps`. */
function* readableText(type: string, written: string): Generator<void, PageText> {
  if (/html/.test(type)) return yield* htmlMailText(written);
  if (/enriched|richtext/.test(type)) return yield* htmlMailText(enrichedAsHtml(written));
  const text = yield* changedInSteps(written, (piece) => piece.replaceAll('\r\n', '\n'));
  return { text: text.trim(), pictures: [] };
}

/** A name as it is compared: without the brackets around it, in small letters, and with the letters `%C3%A9` stands for. */
function plainName(name: string): string {
  const plain = name.trim().replace(/^<|>$/g, '').toLowerCase();
  try {
    return decodeURIComponent(plain);
  } catch {
    return plain;
  }
}

/** Finds the files of a mail by the names its texts have for them, each file once. */
class FilesByName {
  private readonly byId = new Map<string, number[]>();
  private readonly byFilename = new Map<string, number[]>();
  /** Those without a Content-ID. */
  private readonly byFilenameOnly = new Map<string, number[]>();
  private readonly found = new Set<number>();

  constructor(files: ReadonlyArray<PlacedFile<MailPart>>) {
    const add = (names: Map<string, number[]>, name: string, i: number): void => {
      const known = names.get(plainName(name));
      if (known) known.push(i);
      else names.set(plainName(name), [i]);
    };
    // The last one first, so that the next one to be found is always at the end of the list
    for (let i = files.length - 1; i >= 0; i -= 1) {
      const { contentId, filename } = files[i]!.part;
      if (contentId) add(this.byId, contentId, i);
      if (filename === undefined) continue;
      add(this.byFilename, filename, i);
      if (!contentId) add(this.byFilenameOnly, filename, i);
    }
  }

  private next(names: Map<string, number[]>, name: string): number {
    const list = names.get(plainName(name)) ?? [];
    while (list.length > 0 && this.found.has(list.at(-1)!)) list.pop();
    return list.at(-1) ?? Infinity;
  }

  /** Which file is meant; undefined when there is none, or each one was found before. */
  find(mark: Mark): number | undefined {
    // Outlook makes the name it shows a picture by out of the name of the file: `image001.png@01DC71A2.3B4C5D60`.
    const i = mark.id === undefined
      ? this.next(this.byFilename, mark.name ?? '')
      : Math.min(this.next(this.byId, mark.id), this.next(this.byFilenameOnly, mark.id.split('@', 1)[0]!));
    if (i === Infinity) return undefined;
    this.found.add(i);
    return i;
  }
}

/** Where a text shows a picture. */
interface Mark {
  readonly at: number;
  /** How long its name in the text is; 0 for one in HTML. */
  readonly length: number;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
}

/** The pictures of a text in their order: those its HTML shows, and those it names itself. */
function* marksOf(text: string, pictures: readonly ShownPicture[]): Generator<Mark, void> {
  let next = 0;
  for (const { index, 0: all, 1: id, 2: name } of text.matchAll(NAMED)) {
    for (; next < pictures.length && pictures[next]!.at <= index; next += 1) yield { ...pictures[next]!, length: 0 };
    yield { at: index, length: all.length, id, name };
  }
  for (; next < pictures.length; next += 1) yield { ...pictures[next]!, length: 0 };
}

/** Put each picture where the text shows it, and take its name out of the text. */
function placePictures<P extends MailPart>({ pictures, ...content }: ReadPart<P>): MailContent<P> {
  const { text, files } = content;
  if (files.length === 0) return content;
  const names = new FilesByName(files);
  const places = files.map(({ at }) => at);
  const cuts: Array<{ readonly from: number; length: number }> = [];
  const rest = new TextWithoutMarks();
  let from = 0;
  const keep = (until: number): void => {
    const spare = rest.add(text.slice(from, until), cuts.length > 0);
    if (spare > 0) cuts.at(-1)!.length += spare;
  };
  for (const mark of marksOf(text, pictures)) {
    const file = names.find(mark);
    if (file === undefined) continue;
    places[file] = mark.at;
    if (mark.length === 0) continue;
    keep(mark.at);
    cuts.push({ from: mark.at, length: mark.length });
    from = mark.at + mark.length;
  }
  if (cuts.length > 0) keep(text.length);
  const left = cuts.length > 0 ? rest.toString() : text;
  // The places move by what was cut out in front of them.
  let cut = 0;
  let before = 0;
  for (const i of [...places.keys()].sort((a, b) => places[a]! - places[b]!)) {
    const at = places[i]!;
    for (; cut < cuts.length && cuts[cut]!.from + cuts[cut]!.length <= at; cut += 1) before += cuts[cut]!.length;
    places[i] = Math.min(left.length, at - before - Math.max(0, at - (cuts[cut]?.from ?? at)));
  }
  return { ...content, text: left, files: files.map(({ part }, i) => ({ part, at: places[i]! })) };
}

/** So many characters are looked through for words in one go, which takes a few milliseconds. */
const CHARS_AT_ONCE = 64 * 1024;

/** Where the words of a text begin and end, without the addresses its links go to, which not every form of a mail has. */
interface Words {
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

function* wordsOf(text: string): Generator<void, Words> {
  const starts: number[] = [];
  const ends: number[] = [];
  let from = 0;
  for (const piece of textPieces(text, CHARS_AT_ONCE)) {
    const said = piece.replace(/<[^\s<>]+>/g, (link) => (/[:@]/.test(link.slice(2, -2)) ? ' '.repeat(link.length) : link));
    for (const { index, 0: word } of said.matchAll(/[\p{L}\p{N}]+/gu)) {
      starts.push(from + index);
      ends.push(from + index + word.length);
    }
    from += piece.length;
    yield;
  }
  return { starts, ends };
}

/** So many words on each side are enough to tell a place from others like it. */
const WORDS_COMPARED = 12;
/** So many words of a text are compared for all its files together: a mail with many files must not keep the service busy. */
const MAX_COMPARISONS = 20_000_000;
/** After so many words, something else has its turn. */
const WORDS_AT_ONCE = 10_000;

/** Finds places of other texts in this one, which says the same with other lines and signs. All of it is work in steps. */
class SamePlaces {
  /** Each different word has its number. */
  private readonly numbers = new Map<string, number>();
  private readonly here: number[] = [];
  private left = MAX_COMPARISONS;

  private constructor(private readonly text: string, private readonly words: Words) {}

  static* in(text: string): Generator<void, SamePlaces> {
    const places = new SamePlaces(text, yield* wordsOf(text));
    yield* places.number();
    return places;
  }

  private* number(): Generator<void> {
    const { here, numbers, text, words: { starts, ends } } = this;
    for (const [i, start] of starts.entries()) {
      const word = text.slice(start, ends[i]).toLowerCase();
      const number = numbers.get(word) ?? numbers.size;
      if (number === numbers.size) numbers.set(word, number);
      here.push(number);
      if (i % WORDS_AT_ONCE === 0) yield;
    }
  }

  /** The end of this text stands for a place that has nothing like it here. */
  * of(from: string, places: readonly number[]): Generator<void, number[]> {
    const { starts, ends } = yield* wordsOf(from);
    const found: number[] = [];
    for (const at of places) {
      // The first word behind the place
      let n = 0;
      for (let end = starts.length; n < end;) {
        const middle = (n + end) >> 1;
        if (starts[middle]! < at) n = middle + 1;
        else end = middle;
      }
      const number = (i: number): number => (i < 0 || i >= starts.length ? -2 : this.numbers.get(from.slice(starts[i], ends[i]).toLowerCase()) ?? -1);
      found.push(yield* this.find(
        Array.from({ length: Math.min(WORDS_COMPARED, n) }, (_, i) => number(n - 1 - i)),
        Array.from({ length: Math.min(WORDS_COMPARED, starts.length - n) }, (_, i) => number(n + i)),
        n,
      ));
    }
    return found;
  }

  /** The place with the most of these words in front of it and behind it; of several the one nearest to the word `n`. */
  private* find(before: readonly number[], behind: readonly number[], n: number): Generator<void, number> {
    const { here, text } = this;
    let best = { alike: 0, at: here.length };
    const look = (i: number): void => {
      if (i < 0 || i > here.length) return;
      let front = 0;
      while (front < before.length && here[i - 1 - front] === before[front]) front += 1;
      let back = 0;
      while (back < behind.length && here[i + back] === behind[back]) back += 1;
      this.left -= 1 + front + back;
      if (front + back > best.alike) best = { alike: front + back, at: i };
    };
    const most = before.length + behind.length;
    const last = Math.max(n, here.length - n);
    for (let away = Math.max(0, n - here.length); away <= last && best.alike < most && this.left > 0; away += 1) {
      look(n - away);
      if (away > 0) look(n + away);
      if (away % WORDS_AT_ONCE === 0) yield;
    }
    if (best.alike === 0) return text.length;
    // Between the two words, at the end of the line if there is one
    const start = this.words.ends[best.at - 1] ?? 0;
    const end = this.words.starts[best.at] ?? text.length;
    const lineEnd = text.slice(start, end).indexOf('\n');
    return lineEnd === -1 ? end : start + lineEnd;
  }
}

function join<P>(pieces: ReadonlyArray<ReadPart<P>>): ReadPart<P> {
  let text = '';
  const files: Array<PlacedFile<P>> = [];
  const pictures: ShownPicture[] = [];
  for (const piece of pieces) {
    if (text && piece.text) text += '\n\n';
    const start = text.length;
    text += piece.text;
    for (const { part, at } of piece.files) files.push({ part, at: start + at });
    for (const { id, at } of piece.pictures) pictures.push({ id, at: start + at });
  }
  return {
    text,
    files,
    pictures,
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
  const readText = async (part: P): Promise<ReadPart<P>> => {
    const written = await load(part);
    const { text, pictures } = await doInSteps(readableText(part.type, written?.text ?? ''));
    const missing = written ? written.missing : 'refused';
    return {
      text: noteMissing(text, missing),
      files: [],
      pictures,
      hasText: text !== '' || pictures.length > 0,
      isUnread: !written,
      missing: written?.missing ? [written.missing] : [],
    };
  };

  const readForms = async (forms: readonly P[]): Promise<ReadPart<P>> => {
    const ranked = [...forms].sort((a, b) => rank(a) - rank(b));
    const tried: Array<ReadPart<P>> = [];
    let shown: ReadPart<P> | undefined;
    for (let i = 0; i < ranked.length && !shown; i += 1) {
      const content = await read(ranked[i]!);
      if (content.hasText) shown = content;
      else tried.push(content);
    }
    if (!shown) return join(tried);
    const { text, pictures } = shown;
    const atEnd = (part: P): PlacedFile<P> => ({ part, at: text.length });
    const files = [...shown.files, ...tried.flatMap((form) => form.files.map(({ part }) => atEnd(part)))];
    let shownPictures: number | undefined;
    let samePlaces: SamePlaces | undefined;
    for (const other of ranked.slice(tried.length + 1)) {
      const added = filesIn(other);
      if (added.length === 0) continue;
      shownPictures ??= [...marksOf(text, pictures)].length;
      const there = shownPictures >= added.length || rank(other) > 1 ? undefined : placePictures(await read(other));
      if (!there?.hasText) {
        for (const part of added) files.push(atEnd(part));
        continue;
      }
      samePlaces ??= await doInSteps(SamePlaces.in(text));
      const places = await doInSteps(samePlaces.of(there.text, there.files.map(({ at }) => at)));
      there.files.forEach(({ part }, i) => files.push({ part, at: places[i]! }));
    }
    return { ...shown, files };
  };

  const read = async (part: P): Promise<ReadPart<P>> => {
    if (part.parts) {
      if (part.type === 'multipart/alternative') return readForms(part.parts);
      const pieces: Array<ReadPart<P>> = [];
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
