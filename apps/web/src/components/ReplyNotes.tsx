import type { SessionNote } from '@goodvibes/contracts';
import { plainNote } from '../lib/ansi-renderer.tsx';

/**
 * What GoodVibes, a rule or a hook had to say while a reply ran, and what the terminal app showed there, such as the
 * output of a `!` command, under the message it came after.
 */
export function ReplyNotes({ notes }: { readonly notes: readonly SessionNote[] | undefined }) {
  return notes?.map(({ id, tone, text }) => {
    const plain = plainNote(text);
    if (!plain) return null;
    return plain.includes('\n')
      ? <pre key={id} className={`gv-code gv-reply-note is-${tone}`}>{plain}</pre>
      : <p key={id} className={`gv-reply-note is-${tone}`}>{plain}</p>;
  });
}
