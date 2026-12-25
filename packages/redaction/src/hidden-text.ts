import { hideSecrets } from './index.ts';

/**
 * The model sees `[REDACTED]` where a file holds a secret, and writes that word back when it changes the file. Here
 * each such word gets the value again that stood there. Where that is not clear, nothing is to be saved.
 */

const MARKER_SRC = '\\[REDACTED(?:_[A-Z0-9_]+)?\\]';
const WHOLE_MARKER_RE = new RegExp(`^${MARKER_SRC}$`);

/** One stretch of the text the model sees that takes the place of `text`. */
export interface TextChange {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** A word in the text and the value behind it. The word itself is the value where the file really says `[REDACTED]`. */
interface Place {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly kind: 'hidden' | 'word' | 'unplaced' | 'unclear';
}

/** What tells one place from another. */
interface Surroundings {
  /** The line with every hidden part written alike, and which hidden part of the line this is. */
  readonly line: string;
  /** `password` in `"password": "[REDACTED]"`. */
  readonly name: string;
  /** The lines it stands under (`prod:`, `[database]`). */
  readonly under: string;
  readonly before: string;
  readonly after: string;
}

/** Whether a text the model wrote may hold a word that stands for a hidden value. */
export function mentionsHidden(...texts: readonly (string | undefined)[]): boolean {
  return texts.some((text) => text !== undefined && text.includes('[REDACTED'));
}

const NAME_BEFORE_RE =
  /([A-Za-z_][\w.-]*)["'`\])]*\s*(?:[:=]+>?|\s)\s*(?:\\?["'`])*\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?$/i;
/** `[database]` in a settings file. */
const SECTION_RE = /^\s*\[(?!REDACTED)[^\]]+\]+\s*$/;
const MAX_LINES_ABOVE = 2_000;
const MAX_COMPARISONS = 4_000_000;

const normalName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const normalLine = (line: string): string =>
  line.replace(new RegExp(MARKER_SRC, 'g'), '[REDACTED]').replace(/\s+/g, ' ').trim().replace(/[,;]$/, '');
/** Brackets on their own say nothing about where one is. */
const telling = (line: string): string => (/[A-Za-z0-9]/.test(line) ? normalLine(line) : '');

class Lines {
  private readonly lines: readonly string[];
  private readonly starts: number[] = [];

  constructor(text: string) {
    this.lines = text.split('\n');
    let at = 0;
    for (const line of this.lines) {
      this.starts.push(at);
      at += line.length + 1;
    }
  }

  indexOf(offset: number): number {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  nameAt(offset: number): string {
    const index = this.indexOf(offset);
    return NAME_BEFORE_RE.exec(this.lines[index]!.slice(0, offset - this.starts[index]!))?.[1] ?? '';
  }

  around(offset: number): Surroundings {
    const index = this.indexOf(offset);
    const line = this.lines[index]!;
    const left = line.slice(0, offset - this.starts[index]!);
    const nth = left.split('[REDACTED').length;
    const under: string[] = [];
    let indent = line.search(/\S/);
    for (let i = index - 1; i >= 0 && i > index - MAX_LINES_ABOVE; i -= 1) {
      const above = this.lines[i]!;
      const own = above.search(/\S/);
      if (own === -1) continue;
      if (SECTION_RE.test(above)) {
        under.push(normalLine(above));
        break;
      }
      if (own < indent && telling(above) !== '') {
        under.push(normalLine(above));
        indent = own;
      }
    }
    return {
      line: `${nth} ${normalLine(line)}`,
      name: normalName(this.nameAt(offset)),
      under: under.join('\n'),
      before: this.neighbour(index, -1),
      after: this.neighbour(index, 1),
    };
  }

  /** The next line of the same block that says something. */
  private neighbour(index: number, step: 1 | -1): string {
    const indent = this.lines[index]!.search(/\S/);
    for (let i = index + step; i >= 0 && i < this.lines.length && Math.abs(i - index) < 50; i += step) {
      const line = this.lines[i]!;
      const own = line.search(/\S/);
      if (own === -1) continue;
      if (own < indent || SECTION_RE.test(line)) return '';
      if (telling(line) !== '') return normalLine(line);
    }
    return '';
  }
}

const SAME_LINE = 16;
const SAME_NAME = 8;
const SAME_BLOCK = 4;
const SAME_BEFORE = 2;
const SAME_AFTER = 1;

/** What speaks for the word at `a` being the place at `b`. */
function likeness(a: Surroundings, b: Surroundings): number {
  return (a.line === b.line ? SAME_LINE | SAME_NAME : a.name !== '' && a.name === b.name ? SAME_NAME : 0)
    | (a.under !== '' && a.under === b.under ? SAME_BLOCK : 0)
    | (a.before !== '' && a.before === b.before ? SAME_BEFORE : 0)
    | (a.after !== '' && a.after === b.after ? SAME_AFTER : 0);
}

const sameAround = (a: Surroundings, b: Surroundings): boolean =>
  a.line === b.line && a.under === b.under && a.before === b.before && a.after === b.after;

/** Which place each word stands for: its index in `places`, `undefined` for none, or `'unclear'`. */
function findPlaces(words: readonly Surroundings[], places: readonly Surroundings[], values: readonly string[]): (number | 'unclear' | undefined)[] {
  const found: (number | 'unclear' | undefined)[] = words.map(() => undefined);
  if (words.length === 0 || places.length === 0) return found;
  if (words.length === places.length && words.every((word, i) => sameAround(word, places[i]!))) return words.map((_, i) => i);
  if (words.length * places.length > MAX_COMPARISONS) return words.map(() => 'unclear');

  const alike = new Uint8Array(words.length * places.length);
  const byLikeness = new Map<number, [number, number][]>();
  words.forEach((word, w) => places.forEach((place, p) => {
    const score = likeness(word, place);
    alike[w * places.length + p] = score;
    if (score < SAME_NAME) return;
    const pairs = byLikeness.get(score);
    if (pairs) pairs.push([w, p]);
    else byLikeness.set(score, [[w, p]]);
  }));

  // The most alike first. Words and places that are equally alike belong together in their order, if there are as many of each.
  const taken = new Set<number>();
  /** Another free place is like this word in something that the found ones are not. */
  const speaksForAnother = (w: number, score: number): boolean =>
    places.some((_, p) => !taken.has(p) && alike[w * places.length + p]! >= SAME_NAME && (alike[w * places.length + p]! & ~score) !== 0);
  for (const score of [...byLikeness.keys()].sort((a, b) => b - a)) {
    const placesOf = new Map<number, number[]>();
    const wordsOf = new Map<number, number[]>();
    for (const [w, p] of byLikeness.get(score)!) {
      if (found[w] !== undefined || taken.has(p)) continue;
      placesOf.set(w, [...(placesOf.get(w) ?? []), p]);
      wordsOf.set(p, [...(wordsOf.get(p) ?? []), w]);
    }
    const seen = new Set<number>();
    for (const first of placesOf.keys()) {
      if (seen.has(first)) continue;
      const group = new Set([first]);
      const groupPlaces = new Set<number>();
      for (const w of group) {
        seen.add(w);
        for (const p of placesOf.get(w)!) {
          if (groupPlaces.has(p)) continue;
          groupPlaces.add(p);
          for (const other of wordsOf.get(p)!) group.add(other);
        }
      }
      const ws = [...group].sort((a, b) => a - b);
      const ps = [...groupPlaces].sort((a, b) => a - b);
      const isClear = (ws.length === ps.length || (ws.length < ps.length && ps.every((p) => values[p] === values[ps[0]!])))
        && !ws.some((w) => speaksForAnother(w, score));
      ws.forEach((w, i) => {
        found[w] = isClear ? ps[i]! : 'unclear';
        if (isClear) taken.add(ps[i]!);
      });
    }
  }

  // A renamed setting: one word and one place are left, and something around them is the same.
  const openWords = words.flatMap((_, w) => (found[w] === undefined ? [w] : []));
  const openPlaces = places.flatMap((_, p) => (taken.has(p) ? [] : [p]));
  if (openWords.length === 1 && openPlaces.length === 1) {
    const isOnly = words.length === 1 && places.length === 1;
    if (isOnly || likeness(words[openWords[0]!]!, places[openPlaces[0]!]!) > 0) found[openWords[0]!] = openPlaces[0]!;
  }
  return found;
}

function wordsIn(text: string, offset: number): { readonly start: number; readonly end: number }[] {
  return [...text.matchAll(new RegExp(MARKER_SRC, 'g'))].map((m) => ({ start: offset + m.index, end: offset + m.index + m[0].length }));
}

/** A text as the model sees it. Changes are made to that, and `result` gives the real text. */
export class HiddenText {
  private shown: string;
  private places: Place[];
  /** Places that a change took out: a later one may put them back in elsewhere. */
  private removed: { readonly place: Place; readonly around: Surroundings }[] = [];
  private readonly hiddenNames: ReadonlySet<string>;
  /** The real text says `[REDACTED]` itself, as documents and tests do. */
  private readonly saysWord: boolean;
  private readonly hasWords: boolean;

  /** Without one of the words in `written` there is nothing to put back, and the text is worked on as it is. */
  constructor(raw: string, private readonly secretValues: readonly string[] | undefined, written: readonly (string | undefined)[]) {
    this.hasWords = mentionsHidden(...written);
    if (!this.hasWords) {
      this.shown = raw;
      this.places = [];
      this.hiddenNames = new Set();
      this.saysWord = false;
      return;
    }
    const { shown, hidden } = hideSecrets(raw, secretValues);
    this.shown = shown;
    const words = wordsIn(shown, 0).filter((word) => !hidden.some((part) => word.start < part.end && part.start < word.end));
    this.saysWord = words.length > 0;
    this.places = [
      ...hidden.map((part): Place => ({ ...part, kind: 'hidden' })),
      ...words.map((word): Place => ({ ...word, value: shown.slice(word.start, word.end), kind: 'word' })),
    ].sort((a, b) => a.start - b.start);
    const lines = new Lines(shown);
    this.hiddenNames = new Set(hidden.map((part) => normalName(lines.nameAt(part.start))));
  }

  get text(): string {
    return this.shown;
  }

  /** Makes changes that do not overlap. Gives the reason when one cannot be made. */
  change(changes: readonly TextChange[]): string | undefined {
    const sorted = [...changes].sort((a, b) => a.start - b.start);
    const kept: Place[] = [];
    const oldLines = new Lines(this.shown);
    let next = '';
    let cursor = 0;
    let p = 0;
    const written: { readonly words: readonly { readonly start: number; readonly end: number }[]; readonly replaced: readonly Place[] }[] = [];
    const keepUntil = (end: number): void => {
      for (; p < this.places.length && this.places[p]!.end <= end; p += 1) {
        const place = this.places[p]!;
        const shift = next.length - cursor;
        kept.push({ ...place, start: place.start + shift, end: place.end + shift });
      }
    };
    for (const change of sorted) {
      keepUntil(change.start);
      const replaced: Place[] = [];
      for (; p < this.places.length && this.places[p]!.start < change.end; p += 1) {
        const place = this.places[p]!;
        if (place.start >= change.start && place.end <= change.end) replaced.push(place);
        else if (place.kind === 'hidden') {
          return `Nothing was saved. The text to replace ends inside a hidden value on line ${oldLines.indexOf(place.start) + 1}: take in the whole of it, brackets included.`;
        }
      }
      next += this.shown.slice(cursor, change.start);
      if (this.hasWords) written.push({ words: wordsIn(change.text, next.length), replaced });
      next += change.text;
      cursor = change.end;
    }
    keepUntil(this.shown.length);
    next += this.shown.slice(cursor);
    if (!this.hasWords) {
      this.shown = next;
      return undefined;
    }

    const newLines = new Lines(next);
    const open: { readonly start: number; readonly end: number }[] = [];
    const spare: { readonly place: Place; readonly around: Surroundings }[] = [...this.removed];
    for (const { words, replaced } of written) {
      // Lines hidden as a whole, for their colour codes, are no single word that could be told apart.
      const usable = replaced
        .filter((place) => WHOLE_MARKER_RE.test(this.shown.slice(place.start, place.end)))
        .map((place) => ({ place, around: oldLines.around(place.start) }));
      const found = findPlaces(words.map((word) => newLines.around(word.start)), usable.map((u) => u.around), usable.map((u) => u.place.value));
      const used = new Set<number>();
      words.forEach((word, w) => {
        const index = found[w];
        if (index === undefined) open.push(word);
        else if (index === 'unclear') kept.push({ ...word, value: '', kind: 'unclear' });
        else {
          used.add(index);
          kept.push({ ...word, value: usable[index]!.place.value, kind: usable[index]!.place.kind });
        }
      });
      spare.push(...usable.filter((_, i) => !used.has(i)));
    }
    // A line moved to another part of the file.
    const found = findPlaces(open.map((word) => newLines.around(word.start)), spare.map((s) => s.around), spare.map((s) => s.place.value));
    const usedSpare = new Set<number>();
    open.forEach((word, w) => {
      const index = found[w];
      if (typeof index !== 'number') {
        kept.push({ ...word, value: '', kind: index ?? 'unplaced' });
        return;
      }
      usedSpare.add(index);
      kept.push({ ...word, value: spare[index]!.place.value, kind: spare[index]!.place.kind });
    });
    this.removed = spare.filter((_, i) => !usedSpare.has(i));
    this.places = kept.sort((a, b) => a.start - b.start);
    this.shown = next;
    return undefined;
  }

  /** The line of the first value that `text` no longer hides, as after `password:` was renamed to `note:`. */
  private firstReadable(text: string, values: readonly { readonly start: number; readonly end: number }[]): number | undefined {
    if (values.length === 0) return undefined;
    const { hidden } = hideSecrets(text, this.secretValues);
    let h = 0;
    for (const value of values) {
      while (h < hidden.length && hidden[h]!.rawEnd <= value.start) h += 1;
      if (h >= hidden.length || hidden[h]!.rawStart > value.start || hidden[h]!.rawEnd < value.end) {
        return text.slice(0, value.start).split('\n').length;
      }
    }
    return undefined;
  }

  /**
   * The real text, or why it is not clear. `isRepeated` tells whether this same text was already turned down once:
   * then the word itself is meant.
   */
  result(isRepeated: (text: string) => boolean): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
    let out = '';
    let cursor = 0;
    let lines: Lines | undefined;
    const values: { readonly start: number; readonly end: number }[] = [];
    const unclear: string[] = [];
    let canRepeat = true;
    for (const place of this.places) {
      out += this.shown.slice(cursor, place.start);
      cursor = place.end;
      if (place.kind === 'hidden' || place.kind === 'word') {
        if (place.kind === 'hidden') values.push({ start: out.length, end: out.length + place.value.length });
        out += place.value;
        continue;
      }
      out += this.shown.slice(place.start, place.end);
      lines ??= new Lines(this.shown);
      const name = lines.nameAt(place.start);
      const isKnownName = place.kind === 'unclear' || (name !== '' && this.hiddenNames.has(normalName(name)));
      if (!isKnownName && this.saysWord) continue;
      if (isKnownName) canRepeat = false;
      unclear.push(`line ${lines.indexOf(place.start) + 1}${name ? ` (${name})` : ''}`);
    }
    out += this.shown.slice(cursor);
    if (unclear.length === 0 || (canRepeat && isRepeated(this.shown))) {
      const line = this.firstReadable(out, values);
      return line === undefined ? { ok: true, text: out } : {
        ok: false,
        error: `Nothing was saved. After this change the hidden value on line ${line} could be read. Keep a name in front of it that says what it is, such as password, token or api_key.`,
      };
    }
    const where = unclear.length > 5 ? `${unclear.slice(0, 5).join(', ')} and ${unclear.length - 5} more` : unclear.join(', ');
    return {
      ok: false,
      error: `Nothing was saved. [REDACTED] stands for a value that is hidden from you, and it is not clear which value belongs on ${where}. ${
        canRepeat
          ? 'Write a placeholder or a reference there instead. If the word itself is meant, send the same call again.'
          : 'Leave the lines with hidden values as they are and change only the others with `edit`, or write a placeholder or a reference there.'
      }`,
    };
  }
}

/**
 * Something changed by one who saw only `seen`, which is `given` with its secrets hidden: each hidden part gets its
 * value again. A `[REDACTED]` that stands for none of them was put there on purpose and stays. `undefined` when it is
 * not clear which value belongs where.
 */
export function putBackHidden(
  changed: unknown,
  given: unknown,
  seen: unknown,
  secretValues: readonly string[] | undefined,
): { readonly value: unknown } | undefined {
  if (typeof changed === 'string') {
    if (!mentionsHidden(changed)) return { value: changed };
    if (typeof given !== 'string') return mentionsHidden(JSON.stringify(seen)) ? undefined : { value: changed };
    if (changed === seen) return { value: given };
    if (typeof seen === 'string' && WHOLE_MARKER_RE.test(seen)) return { value: changed.replaceAll(seen, () => given) };
    const text = new HiddenText(given, secretValues, [changed]);
    text.change([{ start: 0, end: text.text.length, text: changed }]);
    const result = text.result(() => true);
    return result.ok ? { value: result.text } : undefined;
  }
  if (changed === null || typeof changed !== 'object') return { value: changed };
  if (Array.isArray(changed)) {
    const givenItems: readonly unknown[] = Array.isArray(given) ? given : [];
    const seenItems: readonly unknown[] = Array.isArray(seen) ? seen : [];
    const seenAs = seenItems.map((item) => JSON.stringify(item));
    const out: unknown[] = [];
    for (const [i, item] of changed.entries()) {
      const same = seenAs[i] === JSON.stringify(item) ? i : seenAs.indexOf(JSON.stringify(item));
      const from = same === -1 ? i : same;
      const put = putBackHidden(item, givenItems[from], seenItems[from] ?? seen, secretValues);
      if (!put) return undefined;
      out.push(put.value);
    }
    return { value: out };
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(changed)) {
    const givenItem = fieldOf(given, key);
    const put = putBackHidden(item, givenItem, givenItem === undefined ? seen : fieldOf(seen, key), secretValues);
    if (!put) return undefined;
    out[key] = put.value;
  }
  return { value: out };
}

function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

const MAX_REMEMBERED_SESSIONS = 128;

/** Remembers for each conversation the text it turned down last. */
export class TurnedDownTexts {
  private readonly last = new Map<string, string>();

  isRepeated(sessionId: string, path: string, text: string): boolean {
    const key = `${path}\n${Bun.hash(text).toString(36)}`;
    if (this.last.get(sessionId) === key) {
      this.last.delete(sessionId);
      return true;
    }
    this.last.delete(sessionId);
    this.last.set(sessionId, key);
    if (this.last.size > MAX_REMEMBERED_SESSIONS) this.last.delete(this.last.keys().next().value!);
    return false;
  }
}
