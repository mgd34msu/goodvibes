/**
 * What GoodVibes puts in front of a message of the user for the agent, and how the message alone is found again
 * in what a program has stored. Every note begins with one of the headings here.
 */

export const RECALL_HEADING = '[Turn Recall — Memory & Knowledge]';
export const SKILLS_HEADING = '[Triggered Active Skills — call `skills_read` to load full instructions]';
export const SKILLS_CHANGE_TAG = 'skills_delta';
export const ON_A_CALL_HEADING = '[On a Call]';
export const INTERRUPTED_HEADING = '[Interrupted]';
/** Behind it stand messages of the user that were sent before, without an answer. */
export const UNDELIVERED_HEADING = '[Earlier messages that did not reach you]';
/** What GoodVibes has to say itself, with the rest of it on the line or below. */
export const FROM_GOODVIBES = '[From GoodVibes';
export const FROM_A_PAGE = '[From the page ';
/** What the assistant's model is told of a message that the assistant wrote by itself. */
export const WRITTEN_UNASKED = '[Nobody asked for this. You had looked at something by yourself and then wrote it to the user.]';
export const READ_ONLY_FOLDERS = 'The user marked these folders read-only; do not change files in them: ';

const USER_REQUEST = '[User Request]';

/** A message with its notes, and where the user's own words begin. */
export function withNotes(notes: readonly string[], message: string): string {
  return notes.length === 0 ? message : [...notes, `${USER_REQUEST}\n${message}`].join('\n\n');
}

const HEADINGS = [
  RECALL_HEADING,
  SKILLS_HEADING,
  ON_A_CALL_HEADING,
  INTERRUPTED_HEADING,
  UNDELIVERED_HEADING,
  FROM_GOODVIBES,
  FROM_A_PAGE,
  WRITTEN_UNASKED,
  USER_REQUEST,
];
const SECTION_TAGS = ['system_context', 'prior_conversation_handoff', 'goodvibes_level', SKILLS_CHANGE_TAG];

/** Notes that end by themselves: a section with a tag, a line with the list below it, and the folders. */
const WHOLE_NOTES = [
  new RegExp(`^\\s*<(${SECTION_TAGS.join('|')})>\\n[\\s\\S]*?\\n</\\1>\\s*`),
  /^\s*\[From GoodVibes: [^\n]*\](?:\n- [^\n]*)*(?:\n\s*\n|\s*$)/,
  new RegExp(`^\\s*${READ_ONLY_FOLDERS}[^\\n]*(?:\\n\\s*\\n|\\s*$)`),
];

/** Where a part with this heading stands, when it begins the text or a paragraph. */
function headingAt(text: string, heading: string): number {
  if (text.startsWith(`${heading}\n`)) return 0;
  const at = text.indexOf(`\n\n${heading}\n`);
  return at < 0 ? -1 : at + 2;
}

/** A message as the user wrote it. */
export function withoutNotes(message: string): string {
  let words = message;
  for (let before = ''; before !== words;) {
    before = words;
    for (const note of WHOLE_NOTES) words = words.replace(note, '');
  }
  if (!beginsWithNote(words)) return words;
  const at = headingAt(words, USER_REQUEST);
  if (at < 0) return words;
  const request = words.slice(at + USER_REQUEST.length + 1);
  const notes = words.slice(0, at);
  const earlier = headingAt(notes, UNDELIVERED_HEADING);
  return earlier < 0 ? request : `${notes.slice(earlier + UNDELIVERED_HEADING.length + 1).trimEnd()}\n\n${request}`;
}

/** Whether a text that can be cut short begins with what GoodVibes said, and so tells nothing of the message. */
export function beginsWithNote(text: string): boolean {
  const words = text.trimStart();
  return HEADINGS.some((heading) => words.startsWith(heading))
    || SECTION_TAGS.some((tag) => words.startsWith(`<${tag}>`))
    || words.startsWith(READ_ONLY_FOLDERS);
}
