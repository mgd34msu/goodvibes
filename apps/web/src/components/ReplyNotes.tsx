import type { SessionNote } from '@goodvibes/contracts';

/** What GoodVibes, a rule or a hook had to say while a reply ran, under the message it came after. */
export function ReplyNotes({ notes }: { readonly notes: readonly SessionNote[] | undefined }) {
  return notes?.map(({ id, tone, text }) => <p key={id} className={`gv-reply-note is-${tone}`}>{text}</p>);
}
