/** Reads the texts of mails, however long they are, with everything else going on in between. */
import { boundedPieces, KeptInMemory, Pace, TooLargeError } from '@goodvibes/sandbox';

/** On a slow line the mails that came in this time are kept and shown before the next ones are fetched. */
export const KEEP_AFTER_MS = 20_000;

/** Why a text is not all there. Another try can still bring it. */
export type MissingText = 'no-room' | 'refused';
/** In the note of every text that is not all there. */
export const SAYS_MISSING = ' is missing: the ';
const MISSING_TEXT_NOTE: Readonly<Record<MissingText, string>> = {
  'no-room': `${SAYS_MISSING}free memory of this computer has no room for it.`,
  refused: `${SAYS_MISSING}mail server did not send it.`,
};

/** A text that is not all there says so at its end. */
export function noteMissing(text: string, missing: MissingText | undefined): string {
  if (!missing) return text;
  const why = MISSING_TEXT_NOTE[missing];
  return text.trim() ? `${text.trimEnd()}\n\n[The rest of this text${why}]` : `[A text in this mail${why}]`;
}

/** The text of a mail could not be read whole. */
export class MailTextError extends Error {
  constructor(
    readonly missing: MissingText,
    /** It can come when it is asked for again at once. */
    readonly mayPass: boolean,
  ) {
    super(`The text of the mail could not be read (${missing})`);
  }
}

/** An answer that breaks off before this is a short one, and is simply fetched again with the next sync. */
const SHORT_ANSWER_BYTES = 512 * 1024;
/** So much of an answer is read in one go. */
const BYTES_AT_ONCE = 64 * 1024;

/** The JSON that a mail service answers with. Long texts in it are read while they arrive. */
export async function readLongTextJson(resp: Response, who: string): Promise<unknown> {
  const kept = new KeptInMemory(`The answer of ${who}`);
  const decoder = new TextDecoder();
  const json = new JsonWithLongTexts();
  const pace = new Pace();
  let received = 0;
  try {
    for await (const piece of boundedPieces(resp, Infinity, who)) {
      kept.add(piece.byteLength);
      received += piece.byteLength;
      for (let at = 0; at < piece.byteLength; at += BYTES_AT_ONCE) {
        json.add(decoder.decode(piece.subarray(at, at + BYTES_AT_ONCE), { stream: true }));
        if (pace.isDue()) await pace.rest();
      }
    }
    json.add(decoder.decode());
    return json.end();
  } catch (err) {
    await resp.body?.cancel().catch(() => {});
    if (err instanceof TooLargeError) throw new MailTextError('no-room', false);
    if (err instanceof SyntaxError) throw new MailTextError('refused', false);
    if (received <= SHORT_ANSWER_BYTES) throw err;
    throw new MailTextError('refused', true);
  }
}

/** A text in JSON that is longer than this is read in pieces. */
const LONG_CHARS = 64 * 1024;
/** `\u00e4` */
const ESCAPE_CHARS = 6;
/** Stands in the JSON for a long text, as `{"goodvibes-long-text":3}`. */
const LONG_TEXT = 'goodvibes-long-text';

/** JSON that comes in pieces. What it holds of long texts is read at once, so that little is left to be read at its end. */
class JsonWithLongTexts {
  private json = '';
  private readonly longTexts: string[] = [];
  private isInText = false;
  /** What came of the open text and is not read yet, as it is written. */
  private written = '';
  /** Where in it the last sign begins that is written with a backslash. */
  private escapeAt = -ESCAPE_CHARS;
  /** The last thing that came was the backslash of such a sign. */
  private isEscaped = false;
  /** What was read of the open text, once it is a long one. */
  private read: string[] | undefined;

  add(piece: string): void {
    for (let at = 0; at < piece.length;) {
      const quote = this.isInText ? this.endOfText(piece, at) : piece.indexOf('"', at);
      const until = quote === -1 ? piece.length : quote;
      if (this.isInText) this.written += piece.slice(at, until);
      else this.json += piece.slice(at, until);
      if (quote === -1) break;
      if (this.isInText) this.endText();
      this.isInText = !this.isInText;
      at = quote + 1;
    }
    if (this.written.length >= LONG_CHARS) this.readWritten(false);
  }

  /** The quote that ends the open text, or -1. */
  private endOfText(piece: string, from: number): number {
    let at = from;
    if (this.isEscaped) at += 1;
    this.isEscaped = false;
    let quote = piece.indexOf('"', at);
    for (;;) {
      const escape = piece.indexOf('\\', at);
      if (escape === -1 || (quote !== -1 && quote < escape)) return quote;
      this.escapeAt = this.written.length + escape - from;
      if (escape + 1 === piece.length) {
        this.isEscaped = true;
        return -1;
      }
      at = escape + 2;
      if (quote !== -1 && quote < at) quote = piece.indexOf('"', at);
    }
  }

  /** Reads what came of a long text, without a sign at its end that may not be all there. */
  private readWritten(isAll: boolean): void {
    const { written, escapeAt } = this;
    const end = !isAll && written.length - escapeAt < ESCAPE_CHARS ? escapeAt : written.length;
    this.read ??= [];
    this.read.push(JSON.parse(`"${written.slice(0, end)}"`) as string);
    this.written = written.slice(end);
    this.escapeAt -= end;
  }

  private endText(): void {
    if (this.read) {
      this.readWritten(true);
      this.json += `{"${LONG_TEXT}":${this.longTexts.length}}`;
      this.longTexts.push(this.read.join(''));
    } else {
      this.json += `"${this.written}"`;
    }
    this.read = undefined;
    this.written = '';
    this.escapeAt = -ESCAPE_CHARS;
  }

  end(): unknown {
    const { json, longTexts } = this;
    if (this.isInText) throw new SyntaxError('The text does not end');
    if (!json.trim()) return {};
    if (longTexts.length === 0) return JSON.parse(json) as unknown;
    return JSON.parse(json, (_name, value: { readonly [LONG_TEXT]?: number } | null) => longTexts[value?.[LONG_TEXT] ?? -1] ?? value) as unknown;
  }
}
