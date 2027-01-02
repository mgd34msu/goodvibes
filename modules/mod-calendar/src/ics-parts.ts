import { KeptInMemory, rest } from '@goodvibes/sandbox';
import { FilesTakenOut } from './ics-files.ts';
import { CALENDAR_ZONE_LINE_RE } from './ics-times.ts';

/** What stands for the title of an event that has none. */
export const NO_TITLE = '(no title)';

/** How long the service is kept busy at a stretch by a large calendar. */
const SLICE_MS = 8;
/** An attached file can be folded over a great many lines. */
const FOLDS_AT_A_STRETCH = 1_000;
/** So much text is put together at once. */
export const CHARS_JOINED = 64 * 1024;
/** A file of which nothing came for so long was given up, as with a page that was closed. A slow line takes less for the next part. */
const FORGET_FILE_MS = 3_600_000;

/** Does many writes, one small piece of `writes` after the other, with everything else going on in between. */
export type WriteInSteps = (writes: Iterator<void>) => Promise<void>;

/** Runs one stretch of long work, at once or when its turn has come. */
export type Slice = (run: () => void) => void | Promise<void>;

/**
 * Do long work a few milliseconds at a time and let the service answer others in between. `step` does a little of it and says
 * whether there is more. `slice` runs each stretch, for example in a transaction.
 */
export async function inSlices(step: () => boolean, slice: Slice = (run) => run()): Promise<void> {
  let more = true;
  while (more) {
    await slice(() => {
      const until = performance.now() + SLICE_MS;
      do more = step(); while (more && performance.now() < until);
    });
    if (more) await rest();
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
  /** Those that have their end. */
  readonly events: number;
  /** The UIDs in it, also of events that cannot be read. */
  readonly uids: ReadonlySet<string>;
  /** The lines of its time zones, each zone once, and the one that names the zone of the calendar. */
  readonly zoneLines: readonly string[];
  /** Whether the last calendar in it has its end. Some servers put a line of their own behind it. */
  readonly whole: boolean;
  /** Whether it ends within a calendar or an event. */
  readonly isCutOff: boolean;
}

export async function surveyIcs(pieces: readonly string[]): Promise<IcsSurvey> {
  const lines = unfoldedLines(pieces);
  const uids = new Set<string>();
  const zones = new Set<string>();
  let zone: string[] | undefined;
  let isBegun = false;
  let isOpen = false;
  let hasEvent = false;
  let isInEvent = false;
  let events = 0;
  await inSlices(() => {
    const next = lines.next();
    if (next.done) return false;
    const line = next.value.trim();
    if (!line) return true;
    if (/^BEGIN:VCALENDAR\b/i.test(line)) {
      isBegun = true;
      isOpen = true;
    } else if (/^END:VCALENDAR\b/i.test(line)) {
      isOpen = false;
    }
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
      hasEvent = true;
      isInEvent = true;
    } else if (/^END:VEVENT$/i.test(line)) {
      if (isInEvent) events += 1;
      isInEvent = false;
    } else if (CALENDAR_ZONE_LINE_RE.test(line)) {
      zones.add(line);
    } else {
      const uid = /^UID(?:;[^:]*)?:(.*)$/i.exec(line)?.[1];
      if (uid !== undefined) uids.add(uid.trim());
    }
    return true;
  });
  return {
    isCalendar: isBegun || hasEvent,
    events,
    uids,
    zoneLines: [...zones].flatMap((text) => text.split('\n')),
    whole: isBegun && !isOpen,
    isCutOff: isOpen || isInEvent,
  };
}

/** An iCalendar text that arrives in pieces. The files in it go at once, and only the free memory says how long the rest can be. */
export class ArrivingIcs {
  private readonly pieces: string[] = [];
  /** What stood around the files. Each of them keeps the whole text in memory that it was cut from, until they are joined. */
  private parts: string[] = [];
  private chars = 0;
  private readonly files = new FilesTakenOut('dropped');
  private readonly kept: KeptInMemory;

  /** `what` begins the sentence that says that it is too large. */
  constructor(what: string) {
    this.kept = new KeptInMemory(what);
  }

  take(piece: string): void {
    this.add(this.files.take(piece));
  }

  /** All of it, once its last piece is there. */
  end(): readonly string[] {
    this.add(this.files.end());
    this.join();
    return this.pieces;
  }

  private add(text: string): void {
    this.kept.add(text.length);
    this.parts.push(text);
    this.chars += text.length;
    if (this.chars >= CHARS_JOINED) this.join();
  }

  private join(): void {
    this.pieces.push(this.parts.join(''));
    this.parts = [];
    this.chars = 0;
  }
}

/** Which part of a file a call brings. One call can carry 2 MB, a calendar can be larger. */
export interface IcsFilePart {
  readonly id: string;
  readonly index: number;
  readonly count: number;
}

/** The files that are arriving in parts. */
export class ArrivingFiles {
  private readonly files = new Map<string, { readonly text: ArrivingIcs; parts: number; readonly forget: ReturnType<typeof setTimeout> }>();

  /** Take in the next part of a file. With the last one the whole file is given back, before that nothing. */
  take(part: IcsFilePart, text: string): readonly string[] | undefined {
    let file = this.files.get(part.id);
    if (!file && part.index === 0) {
      const forget = setTimeout(() => this.files.delete(part.id), FORGET_FILE_MS);
      forget.unref();
      file = { text: new ArrivingIcs('This file'), parts: 0, forget };
      this.files.set(part.id, file);
    }
    if (!file || file.parts !== part.index) {
      this.forget(part.id);
      throw new Error('This file did not arrive completely. Nothing was changed. Import it again.');
    }
    try {
      file.text.take(text);
    } catch (err) {
      this.forget(part.id);
      throw err;
    }
    file.parts += 1;
    if (part.index < part.count - 1) {
      file.forget.refresh();
      return undefined;
    }
    this.forget(part.id);
    return file.text.end();
  }

  clear(): void {
    for (const id of [...this.files.keys()]) this.forget(id);
  }

  private forget(id: string): void {
    clearTimeout(this.files.get(id)?.forget);
    this.files.delete(id);
  }
}
