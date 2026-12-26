/** Of a longer text only this much is kept. */
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;

/** On a slow line the mails that came in this time are kept and shown before the next ones are fetched. */
export const KEEP_AFTER_MS = 20_000;

/** A page of a list of mails is much shorter; an answer that never ends stops here. */
export const MAX_LIST_BYTES = 32 * 1024 * 1024;

/** Why a text is not all there. */
export type MissingText = 'too-long' | 'refused';
/** In the note of every text that another try can still bring. */
export const SAYS_MISSING = ' is missing: the mail server ';
const MISSING_TEXT_NOTE: Readonly<Record<MissingText, string>> = {
  'too-long': ' is not shown: of a mail up to 4 MB of text are kept.',
  refused: `${SAYS_MISSING}did not send it.`,
};

/** A text that is not all there says so at its end. */
export function noteMissing(text: string, missing: MissingText | undefined): string {
  if (!missing) return text;
  const why = MISSING_TEXT_NOTE[missing];
  return text.trim() ? `${text.trimEnd()}\n\n[The rest of this text${why}]` : `[A text in this mail${why}]`;
}

/** The first 4 MB of a text, cut between two characters. */
export function cutText(raw: string | Buffer): { readonly text: string; readonly missing?: MissingText } {
  if (Buffer.byteLength(raw) <= MAX_TEXT_BYTES) return { text: raw.toString() };
  const bytes = typeof raw === 'string' ? Buffer.from(raw) : raw;
  let end = MAX_TEXT_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: bytes.toString('utf8', 0, end), missing: 'too-long' };
}

/** The text of a mail could not be read whole. */
export class MailTextError extends Error {
  constructor(
    readonly missing: MissingText,
    /** Another try can bring it. */
    readonly mayPass: boolean,
  ) {
    super(`The text of the mail could not be read (${missing})`);
  }
}

/** An answer that breaks off before this is a short one, and is simply fetched again with the next sync. */
const SHORT_ANSWER_BYTES = 512 * 1024;
/** Enough for several parts of the greatest length. */
const MAX_KEPT_BYTES = 32 * 1024 * 1024;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LETTER_U = 0x75;

/**
 * Read a JSON answer in which single strings can be huge. Of each string only the first `maxStringBytes` are kept, so
 * that a mail of any size can be read without filling the memory.
 */
export async function readLongTextJson(resp: Response, maxStringBytes: number): Promise<unknown> {
  if (!resp.body) return {};
  const kept: Uint8Array[] = [];
  let keptBytes = 0;
  const keep = (bytes: Uint8Array): void => {
    keptBytes += bytes.byteLength;
    if (keptBytes > MAX_KEPT_BYTES) throw new MailTextError('too-long', false);
    kept.push(bytes);
  };
  let received = 0;
  let inString = false;
  let stringBytes = 0;
  /** Bytes still to come of an escape sequence; it is never cut in two. */
  let escape = 0;
  let isDropping = false;
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      let from = 0;
      for (let i = 0; i < value.byteLength; i += 1) {
        const byte = value[i]!;
        if (!inString) {
          if (byte === QUOTE) {
            inString = true;
            stringBytes = 0;
          }
          continue;
        }
        if (escape > 0) {
          escape = escape === 1 && byte === LETTER_U ? 4 : escape - 1;
        } else if (byte === QUOTE) {
          inString = false;
          if (isDropping) from = i;
          isDropping = false;
          continue;
        } else {
          if (!isDropping && stringBytes >= maxStringBytes && (byte & 0xc0) !== 0x80) {
            isDropping = true;
            keep(value.subarray(from, i));
          }
          if (byte === BACKSLASH) escape = 1;
        }
        stringBytes += 1;
      }
      if (!isDropping) keep(value.subarray(from));
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof MailTextError || received <= SHORT_ANSWER_BYTES) throw err;
    throw new MailTextError('refused', true);
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(Buffer.concat(kept));
  try {
    return text.trim() ? (JSON.parse(text) as unknown) : {};
  } catch {
    throw new MailTextError('refused', false);
  }
}
