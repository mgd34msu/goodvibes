import { firstChars } from '@goodvibes/contracts';
import type { ReactNode } from 'react';

/** About two hundred lines. */
const BLOCK_CHARS = 20_000;

/** What stands in an element of the class `gv-text-blocks`: a long text in blocks of whole lines. */
export function textBlocks(text: string): ReactNode {
  if (text.length <= 2 * BLOCK_CHARS) return text;
  const blocks = [];
  for (let at = 0; at < text.length;) {
    const rest = text.slice(at, at + 2 * BLOCK_CHARS);
    const lineEnd = rest.indexOf('\n', BLOCK_CHARS);
    // The code in a page can be one line of a megabyte. That goes on in the next line.
    const block = lineEnd === -1 ? firstChars(rest, 2 * BLOCK_CHARS) : rest.slice(0, lineEnd + 1);
    blocks.push(<div key={at}>{block}</div>);
    at += block.length;
  }
  return blocks;
}

/** A text of many MB in blocks of whole lines, so that it takes the browser no more memory and time than what is in view. */
export function TextInBlocks({ text, maxHeight }: { readonly text: string; readonly maxHeight: number }) {
  return <pre className="gv-code gv-text-blocks" style={{ maxHeight, overflow: 'auto', fontSize: 12 }}>{textBlocks(text)}</pre>;
}
