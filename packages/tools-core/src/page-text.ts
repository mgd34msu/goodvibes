/** The text of what an address of the web has given. */
import { readCharacters, readUtf8Or } from '@goodvibes/contracts';
import { webPageText, type WebPageText } from '@goodvibes/documents/html-text';

export interface PageBytes {
  readonly bytes: Uint8Array;
  /** The character set that is said about it. */
  readonly set: string | undefined;
  /** For HTML that is to be read as a page: where it comes from. Anything else is text already. */
  readonly from: string | undefined;
}

/** In steps, for `doInSteps`. */
export function* pageText({ bytes, set, from }: PageBytes): Generator<void, WebPageText> {
  // Many servers name another set than the one of their files, but only UTF-8 looks like UTF-8.
  const written = /^utf-?(?:16|32)/i.test(set ?? '') ? readCharacters(bytes, set) : readUtf8Or(bytes, set);
  return from === undefined ? { title: '', text: written } : yield* webPageText(written, from);
}
