/**
 * What stands in a sent message beside the words that were written. The output of commands typed with `!` is at its
 * beginning. The files it names with an `@` are behind the words, and in the messages of services up to 4.4.0 before all
 * of it. The web app loads this with the first chat.
 */
import type { AttachmentRecord, MessageRecord } from './core-records.ts';
import { mentionsIn } from './mentions.ts';
import { ownTurnText, type OwnTurnReason } from './unprompted-turn.ts';
import { foldSearchText, holdsEveryTerm } from './search-text.ts';

export interface FileInMessage {
  readonly name: string;
  /** Only its beginning is in the message. */
  readonly isCut: boolean;
  /** It is attached as the file it is, because it is a picture, a PDF or an Office file. */
  readonly isAttached: boolean;
  /** Why it is not in the message, in a few words. */
  readonly missing?: string | undefined;
  /** As it stands in the message. */
  readonly block: string;
}

export interface OutputInMessage {
  readonly command: string;
  /** The exit code, or how else it ended. */
  readonly exit: string;
  readonly output: string;
  /** As it stands in the message. */
  readonly block: string;
}

export interface SentParts {
  /** What was written. */
  readonly text: string;
  readonly files: readonly FileInMessage[];
  readonly outputs: readonly OutputInMessage[];
}

const inAttribute = (text: string): string => text
  .replace(/&/g, '&amp;')
  .replace(/"/g, '&quot;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/\n/g, '&#10;')
  .replace(/\r/g, '&#13;');

const onOneLine = (text: string): string => text.replace(/[\r\n]+/g, ' ');

const fromAttribute = (text: string): string => text
  .replace(/&#13;/g, '\r')
  .replace(/&#10;/g, '\n')
  .replace(/&gt;/g, '>')
  .replace(/&lt;/g, '<')
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&');

const BEGIN = '<file path="';
const BLOCK = /<file path="([^"\n]*)"(?: missing="([^"\n]*)"\/>|( attached="true")\/>|( truncated="true")?>\n)/y;
const TEXT_END = '\n</file>';
const BETWEEN = '\n\n';
const OUTPUT = /<shell_context command="([^"\n]*)" exitCode="([^"\n]*)">\n([^]*?)\n<\/shell_context>(?:\n\n|$)/y;

/** How a file stands in a message. */
export const fileInMessage = (name: string, text: string, isCut = false): string =>
  `${BEGIN}${inAttribute(name)}"${isCut ? ' truncated="true"' : ''}>\n${text.replace(/<\/file>/gi, '<\\/file>')}${TEXT_END}`;

/** The same for one that is attached as it is. */
export const fileAttached = (name: string): string => `${BEGIN}${inAttribute(name)}" attached="true"/>`;

/** The same for one that is only named. */
export const fileLeftOut = (name: string, why: string): string => `${BEGIN}${inAttribute(name)}" missing="${inAttribute(onOneLine(why))}"/>`;

/** How the output of a command stands in a message. */
export const outputInMessage = (command: string, exit: string, output: string): string =>
  `<shell_context command="${inAttribute(onOneLine(command))}" exitCode="${inAttribute(onOneLine(exit))}">\n${output.replace(/<\/shell_context>/gi, '<\\/shell_context>')}\n</shell_context>`;

/** The id of an attachment begins like this when an `@` in its message names the file. */
export const NAMED_FILE = 'named-';

interface Block extends FileInMessage {
  readonly start: number;
  readonly end: number;
}

/** The files that stand one after the other from this place on. */
function blocksFrom(content: string, start: number): readonly Block[] {
  const blocks: Block[] = [];
  for (let at = start; ; at += BETWEEN.length) {
    BLOCK.lastIndex = at;
    const [, name, missing, attached, truncated] = BLOCK.exec(content) ?? [];
    if (name === undefined) return blocks;
    let end = BLOCK.lastIndex;
    if (missing === undefined && attached === undefined) {
      const textEnd = content.indexOf(TEXT_END, end);
      if (textEnd < 0) return blocks;
      end = textEnd + TEXT_END.length;
    }
    blocks.push({
      name: fromAttribute(name),
      isCut: truncated !== undefined,
      isAttached: attached !== undefined,
      missing: missing === undefined ? undefined : fromAttribute(missing),
      block: content.slice(at, end),
      start: at,
      end,
    });
    at = end;
    if (!content.startsWith(BETWEEN, at)) return blocks;
  }
}

/** What somebody pasted can look the same, but is not named in the message. */
function isNamedIn(text: string): (file: FileInMessage) => boolean {
  let named: ReadonlySet<string> | undefined;
  return ({ name }) => text.includes(`@${name}`) || (named ??= new Set(mentionsIn(text).flat())).has(name);
}

/** The files behind a text, up to its end. */
function filesBehind(content: string): readonly Block[] {
  if (!content.endsWith(TEXT_END) && !content.endsWith('"/>')) return [];
  for (let at = content.indexOf(BETWEEN + BEGIN); at >= 0; at = content.indexOf(BETWEEN + BEGIN, at)) {
    const blocks = blocksFrom(content, at + BETWEEN.length);
    const end = blocks.at(-1)?.end;
    if (end === content.length) {
      const isNamed = isNamedIn(content.slice(0, at));
      return blocks.slice(blocks.findLastIndex((file) => !isNamed(file)) + 1);
    }
    at = end ?? at + 1;
  }
  return [];
}

/** The files before a text. */
function filesBefore(content: string): readonly Block[] {
  if (!content.startsWith(BEGIN)) return [];
  const blocks = blocksFrom(content, 0);
  const isNamed = isNamedIn(content.slice(blocks.at(-1)?.end ?? 0));
  const other = blocks.findIndex((file) => !isNamed(file));
  return other < 0 ? blocks : blocks.slice(0, other);
}

/** What was written in a message, and what came with it. */
export function sentParts(content: string): SentParts {
  const outputs: OutputInMessage[] = [];
  let text = content;
  const takeOutputs = (): void => {
    let end = 0;
    for (;;) {
      OUTPUT.lastIndex = end;
      const [all, command, exit, output] = OUTPUT.exec(text) ?? [];
      if (all === undefined || command === undefined || exit === undefined || output === undefined) break;
      outputs.push({ command: fromAttribute(command), exit: fromAttribute(exit), output, block: all.trimEnd() });
      end += all.length;
    }
    text = text.slice(end);
  };
  takeOutputs();
  const behind = filesBehind(text);
  if (behind[0]) text = text.slice(0, behind[0].start - BETWEEN.length);
  const before = filesBefore(text);
  const last = before.at(-1);
  if (last) {
    text = text.slice(last.end + BETWEEN.length);
    takeOutputs();
  }
  return { text, outputs, files: [...before, ...behind].map(({ start: _start, end: _end, ...file }) => file) };
}

/**
 * Another text for a message, with the outputs of the old one and the files of it that it still names. For those that only
 * stood there by name the service looks anew.
 */
export function withOtherText(content: string, text: string): string {
  const [old, now] = [sentParts(content), sentParts(text)];
  const files = new Map([...old.files.filter(isNamedIn(now.text)), ...now.files]
    .flatMap(({ name, missing, block }): [string, string][] => (missing === undefined ? [[name, block]] : [])));
  return [...[...old.outputs, ...now.outputs].map(({ block }) => block), now.text, ...files.values()].join(BETWEEN);
}

/** The messages of one turn as one, with the files of each of them. */
export function asOneMessage(
  messages: ReadonlyArray<{ readonly content: string; readonly attachments?: readonly AttachmentRecord[] | undefined }>,
): { readonly content: string; readonly attachments: readonly AttachmentRecord[] } {
  const parts = messages.map(({ content }) => sentParts(content));
  // Two of them can name the same file.
  const named = new Map(parts.flatMap(({ files }) => files.map(({ name, block }) => [name, block] as const)));
  const attachments = new Map(messages.flatMap(({ attachments: files = [] }) => files.map((file) => {
    if (file.id.startsWith(NAMED_FILE)) return [`${NAMED_FILE}${file.name}`, file] as const;
    // Pictures of two messages can have the same id.
    const id = crypto.randomUUID();
    return [id, { ...file, id }] as const;
  })));
  return {
    content: [...parts.flatMap(({ outputs }) => outputs.map(({ block }) => block)), ...parts.map(({ text }) => text), ...named.values()].join(BETWEEN),
    attachments: [...attachments.values()],
  };
}

/** Whether the model has it as a message of the conversation. A note of GoodVibes itself is none. */
export const isInConversation = ({ role, isSummary }: { readonly role: string; readonly isSummary?: boolean | undefined }): boolean =>
  role !== 'system' || isSummary === true;

/** The line for a summary, whose text is written for the model. */
export const SUMMARY_LINE = 'Shortened for the model up to here';

/**
 * What people read of a stored message: of their own what they wrote, and of an own turn, of what has happened or of a summary
 * its line, not what the program or the model was sent.
 */
export function shownMessage({ role = 'user', content, ownTurn, happened, isSummary }: {
  /** Missing for a message that waits to be sent. */
  readonly role?: string | undefined;
  readonly content: string;
  readonly ownTurn?: OwnTurnReason | undefined;
  readonly happened?: MessageRecord['happened'];
  readonly isSummary?: boolean | undefined;
}): string {
  if (isSummary) return SUMMARY_LINE;
  if (happened) return happened.text;
  if (ownTurn && !ownTurn.isHeld) return ownTurnText(ownTurn, 'The program');
  return role === 'user' ? sentParts(content).text : content;
}

/** Whether the user wrote a message. A turn that a program began by itself, and what has happened, are nobody's. */
export const isWrittenByUser = ({ role, ownTurn, happened }: Pick<MessageRecord, 'role' | 'ownTurn' | 'happened'>): boolean =>
  role === 'user' && !ownTurn && !happened;

/** Whether the reply to a message is one that can be asked for again: the user wrote it, or it only has the reply before go on. */
export const isAskedFor = (message: Pick<MessageRecord, 'role' | 'ownTurn' | 'happened'>): boolean =>
  isWrittenByUser(message) || message.happened?.goesOn === true;

/**
 * The message with which the newest reply can be asked for again; none when nobody has asked for it. What the assistant was
 * told of during the reply comes after that message.
 */
export function newestAsked(messages: readonly MessageRecord[]): MessageRecord | undefined {
  const newest = messages.findLast(({ role }) => role === 'user');
  if (!newest || isAskedFor(newest)) return newest;
  return newest.turnId === undefined ? undefined : messages.findLast((message) => message.turnId === newest.turnId && isAskedFor(message));
}

/** Who wrote a message, for a list that shows it as one line. */
export const whoWrote = (message: Pick<MessageRecord, 'role' | 'ownTurn' | 'happened'>): 'You' | 'GoodVibes' | 'Note' =>
  (message.role === 'assistant' ? 'GoodVibes' : isWrittenByUser(message) ? 'You' : 'Note');

/** Where the first of the terms that the text holds stands in it, or 0. */
function firstTermAt(text: string, terms: readonly string[]): number {
  const folded = foldSearchText(text);
  const term = terms.find((one) => folded.includes(one));
  if (term === undefined) return 0;
  // Folding can change the length, and a term has no space in it
  if (folded.length === text.length) return folded.indexOf(term);
  for (const word of text.matchAll(/\S+/g)) if (foldSearchText(word[0]).includes(term)) return word.index;
  return 0;
}

/** The piece of a message around the first word that was searched for, on one line. Only words that nobody wrote in it are shown in its files and outputs. */
export function textAroundTerm(content: string, terms: readonly string[], chars = 160): string {
  const { text: written } = sentParts(content);
  const text = written === content || holdsEveryTerm(foldSearchText(written), terms) ? written : content;
  // The words between signs too, which a search for words finds one by one
  const at = firstTermAt(text, [...terms, ...terms.flatMap((term) => term.split(/[^\p{L}\p{N}]+/u)).filter(Boolean)]);
  const before = text.slice(Math.max(0, at - Math.floor(chars / 4)), at);
  const isFromStart = before.length === at;
  // Begins with a whole word where there is one, and never with half a character
  const begin = isFromStart ? 0 : at - before.replace(/^\S*\s|^[\udc00-\udfff]/u, '').length;
  const near = text.slice(begin, begin + chars * 2);
  const piece = [...near.replace(/\s+/g, ' ').trim()];
  const isToEnd = piece.length <= chars && begin + near.length >= text.length;
  return `${isFromStart ? '' : '…'}${piece.slice(0, chars).join('')}${isToEnd ? '' : '…'}`;
}
