import { CALENDAR_ZONE_LINE_RE } from './ics-times.ts';

/** The largest calendar that is read from a feed or a file. */
export const MAX_CALENDAR_BYTES = 32 * 1024 * 1024;
export const MAX_CALENDAR_EVENTS = 100_000;

/** What stands for the title of an event that has none. */
export const NO_TITLE = '(no title)';

/** How long the service is kept busy at a stretch by a large calendar. */
const SLICE_MS = 8;
/** An attached file can be folded over a great many lines. */
const FOLDS_AT_A_STRETCH = 1_000;
/** A file that stops arriving is forgotten after this time. */
const FORGET_FILE_MS = 120_000;
const MAX_ARRIVING_FILES = 4;

/** A size in MB, rounded up: a little over the limit must not read like the limit. */
export function inMegabytes(bytes: number): string {
  return `${(Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toLocaleString('en-US')} MB`;
}

/** `what` was not read because of its size. `moreThan` says that its end was not reached. */
export function tooLargeError(what: string, bytes: number, moreThan = false): Error {
  return new Error(
    `${what} was not read: it is ${moreThan ? 'more than ' : ''}${inMegabytes(bytes)}, and a calendar can be up to ${inMegabytes(MAX_CALENDAR_BYTES)}. Nothing was changed.`,
  );
}

export function tooManyEventsError(what: string, events: number): Error {
  return new Error(
    `${what} was not read: it has ${events.toLocaleString('en-US')} events, and a calendar can have up to ${MAX_CALENDAR_EVENTS.toLocaleString('en-US')}. Nothing was changed.`,
  );
}

/**
 * Do long work a few milliseconds at a time and let the service answer others in between. `step` does a little of it and says
 * whether there is more. `slice` runs each stretch, for example in a transaction.
 */
export async function inSlices(step: () => boolean, slice: (run: () => void) => void = (run) => run()): Promise<void> {
  let more = true;
  while (more) {
    slice(() => {
      const until = performance.now() + SLICE_MS;
      do more = step(); while (more && performance.now() < until);
    });
    if (more) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * The lines of an iCalendar text that is there in pieces, each put together again where the file folded it. Attached files are
 * left out: nothing reads them. Now and then an empty line comes in between, so that a long fold does not hold up the reader.
 */
export function* unfoldedLines(pieces: readonly string[]): Generator<string, void, undefined> {
  let line: string | undefined;
  let isAttachment = false;
  let folds = 0;
  let unfinished = '';
  for (let p = 0; p <= pieces.length; p += 1) {
    const isEnd = p === pieces.length;
    const piece = isEnd ? '\n' : pieces[p]!;
    let from = 0;
    for (let end = piece.indexOf('\n'); end >= 0; end = piece.indexOf('\n', from)) {
      let part = piece.slice(from, end);
      from = end + 1;
      if (unfinished) {
        part = unfinished + part;
        unfinished = '';
      }
      if (part.endsWith('\r')) part = part.slice(0, -1);
      if (line !== undefined && (part.startsWith(' ') || part.startsWith('\t'))) {
        if (!isAttachment) line += part.slice(1);
        folds += 1;
        if (folds % FOLDS_AT_A_STRETCH === 0) yield '';
        continue;
      }
      if (line !== undefined) yield line;
      line = part;
      isAttachment = /^ATTACH[;:]/i.test(part);
    }
    unfinished += piece.slice(from);
  }
  if (line !== undefined) yield line;
}

/** What a first look through a calendar tells, before anything of it is stored. */
export interface IcsSurvey {
  /** A server can also give a web page, as to sign in. */
  readonly isCalendar: boolean;
  readonly events: number;
  /** The UIDs in it, also of events that cannot be read. */
  readonly uids: ReadonlySet<string>;
  /** The lines of its time zones, each zone once, and the one that names the zone of the calendar. */
  readonly zoneLines: readonly string[];
  /** Whether it is there from its first line to its last. */
  readonly whole: boolean;
}

export async function surveyIcs(pieces: readonly string[]): Promise<IcsSurvey> {
  const lines = unfoldedLines(pieces);
  const uids = new Set<string>();
  const zones = new Set<string>();
  let zone: string[] | undefined;
  let isBegun = false;
  let events = 0;
  let first: string | undefined;
  let last = '';
  await inSlices(() => {
    const next = lines.next();
    if (next.done) return false;
    const line = next.value.trim();
    if (!line) return true;
    first ??= line;
    last = line;
    if (/^BEGIN:VTIMEZONE$/i.test(line)) zone = [];
    if (zone) {
      zone.push(line);
      if (/^END:VTIMEZONE$/i.test(line)) {
        // A file made from many others repeats its zones. Of two with one name the later one counts.
        const text = zone.join('\n');
        zones.delete(text);
        zones.add(text);
        zone = undefined;
      }
    } else if (/^BEGIN:VEVENT$/i.test(line)) {
      events += 1;
    } else if (/^BEGIN:VCALENDAR$/i.test(line)) {
      isBegun = true;
    } else if (CALENDAR_ZONE_LINE_RE.test(line)) {
      zones.add(line);
    } else {
      const uid = /^UID(?:;[^:]*)?:(.*)$/i.exec(line)?.[1];
      if (uid !== undefined) uids.add(uid.trim());
    }
    return true;
  });
  return {
    isCalendar: isBegun || events > 0,
    events,
    uids,
    zoneLines: [...zones].flatMap((text) => text.split('\n')),
    whole: /^BEGIN:VCALENDAR$/i.test(first ?? '') && /^END:VCALENDAR$/i.test(last),
  };
}

/** Which part of a file a call brings. One call can carry 2 MB, a calendar can be larger. */
export interface IcsFilePart {
  readonly id: string;
  readonly index: number;
  readonly count: number;
  /** The size of the whole file. */
  readonly totalBytes: number;
}

/** The files that are arriving in parts. */
export class ArrivingFiles {
  private readonly files = new Map<string, { readonly pieces: string[]; chars: number; readonly forget: ReturnType<typeof setTimeout> }>();

  /** Take in the next part of a file. With the last one the whole file is given back, before that nothing. */
  take(part: IcsFilePart, text: string): readonly string[] | undefined {
    if (part.totalBytes > MAX_CALENDAR_BYTES) throw tooLargeError('This file', part.totalBytes);
    let file = this.files.get(part.id);
    if (!file && part.index === 0) {
      const oldest = this.files.keys().next();
      if (this.files.size >= MAX_ARRIVING_FILES && !oldest.done) this.forget(oldest.value);
      const forget = setTimeout(() => this.files.delete(part.id), FORGET_FILE_MS);
      forget.unref();
      file = { pieces: [], chars: 0, forget };
      this.files.set(part.id, file);
    }
    if (!file || file.pieces.length !== part.index) {
      this.forget(part.id);
      throw new Error('This file did not arrive completely. Nothing was changed. Import it again.');
    }
    file.chars += text.length;
    if (file.chars > MAX_CALENDAR_BYTES) {
      this.forget(part.id);
      throw tooLargeError('This file', file.chars, true);
    }
    file.pieces.push(text);
    if (part.index < part.count - 1) {
      file.forget.refresh();
      return undefined;
    }
    this.forget(part.id);
    return file.pieces;
  }

  clear(): void {
    for (const id of [...this.files.keys()]) this.forget(id);
  }

  private forget(id: string): void {
    clearTimeout(this.files.get(id)?.forget);
    this.files.delete(id);
  }
}
