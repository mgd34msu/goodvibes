/**
 * Which messages of a conversation in OpenCode GoodVibes knows. The user can write in the same conversation in OpenCode,
 * and what they wrote there stands nowhere else.
 */
import { readDataUrl, type DriverTypedMessage } from '@goodvibes/driver-core';

type Fields = Readonly<Record<string, unknown>>;
type TypedFile = DriverTypedMessage['files'][number];

const MARK = 'goodvibes';

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** What GoodVibes sends along with its messages. OpenCode keeps it and does not show it to the model. */
export const markOf = (sessionId: string): Fields => ({ [MARK]: sessionId });

/** Whether a message, or a part of one, was sent by GoodVibes for this session. */
export const isMarked = ({ metadata }: Fields, sessionId: string): boolean => record(metadata)[MARK] === sessionId;

/** Whether a part shows that OpenCode 1 wrote the message to shorten the conversation. */
export const isOfCompaction = ({ type, metadata }: Fields): boolean =>
  type === 'compaction' || record(metadata)['compaction_continue'] === true;

/** Whether a message is the one that tells the model in OpenCode 2 that its conversation is a copy. */
export const isCopyNotice = ({ type, text }: Fields): boolean =>
  type === 'synthetic' && typeof text === 'string' && text.startsWith('<fork-notice>');

/** Whether a part shows that OpenCode 1 wrote the message to tell what a helper has done. */
export const isHelperReport = ({ type, synthetic, text }: Fields): boolean =>
  type === 'text' && synthetic === true && typeof text === 'string' && text.startsWith('<task id="');

const withFile = (name: unknown, url: unknown): TypedFile | undefined => {
  const read = readDataUrl(String(url ?? ''));
  return read && { name: words(name) ?? 'file', ...read };
};

/** What the user wrote in a message of OpenCode 1. What OpenCode added itself, such as the content of a named file, is marked. */
export function writtenIn(parts: readonly Fields[]): Omit<DriverTypedMessage, 'id'> {
  return {
    text: parts.flatMap((part) => {
      if (part['type'] === 'subtask') return words(part['command']) ? `/${String(part['command'])}` : words(part['prompt']) ?? [];
      return part['type'] === 'text' && part['synthetic'] !== true && part['ignored'] !== true ? words(part['text']) ?? [] : [];
    }).join('\n'),
    files: parts.flatMap(({ type, filename, url }) => (type === 'file' ? withFile(filename, url) ?? [] : [])),
  };
}

/** The same for a message of OpenCode 2. A file of the user's folder they only named has its content there as well. */
export function writtenInV2(message: Fields): Omit<DriverTypedMessage, 'id'> {
  const { text, files } = message['payload'] === undefined ? message : record(message['payload']);
  return {
    text: words(text) ?? '',
    files: (Array.isArray(files) ? files : []).map(record).flatMap(({ name, uri, data, mime, source }) => {
      if (uri !== undefined) return withFile(name, uri) ?? [];
      const isNamed = record(source)['type'] === 'uri' && !String(mime).startsWith('image/');
      return words(data) && words(mime) && !isNamed ? [{ name: words(name) ?? 'file', mimeType: String(mime), dataBase64: String(data) }] : [];
    }),
  };
}

/** Undefined when nothing of it could be shown. */
export const typedMessage = (id: string, written: Omit<DriverTypedMessage, 'id'>): DriverTypedMessage | undefined =>
  (written.text || written.files.length > 0 ? { id, ...written } : undefined);

/** A message of OpenCode 1, when the user wrote it there. */
export const typedIn = (id: string, parts: readonly Fields[], sessionId: string): DriverTypedMessage | undefined =>
  (parts.some((part) => isMarked(part, sessionId) || isHelperReport(part) || isOfCompaction(part)) ? undefined : typedMessage(id, writtenIn(parts)));

/**
 * Finds what the user writes in OpenCode 1 while a reply runs. A message comes there in parts, and is known when
 * something else comes.
 */
export class TypedMessages {
  private current: { readonly id: string; readonly parts: Map<unknown, Fields> } | undefined;
  /** Those of which nothing says yet that GoodVibes did not send them: an old OpenCode does not keep the marks. */
  private unsure: DriverTypedMessage[] = [];
  private keepsMarks = false;
  /** To make room OpenCode can put the newest message into the conversation a second time. */
  private hasMadeRoom = false;
  private newest: DriverTypedMessage | undefined;

  constructor(private readonly sessionId: string) {}

  begin(id: string): void {
    this.current = { id, parts: new Map() };
  }

  isAbout(messageId: string | undefined): boolean {
    return this.current !== undefined && this.current.id === messageId;
  }

  addPart(part: Fields): void {
    this.current?.parts.set(part['id'], part);
  }

  noteCompaction(): void {
    this.hasMadeRoom = true;
  }

  /** The messages that are known now. `isSure` when GoodVibes has sent none; `isOwn` tells the one it sent without a mark. */
  take(isSure: boolean, isOwn: (id: string) => boolean): ReadonlyArray<{ readonly message: DriverTypedMessage; readonly isAgain: boolean }> {
    const { current } = this;
    if (!current && this.unsure.length === 0) return [];
    this.current = undefined;
    if (current && !isOwn(current.id)) {
      const parts = [...current.parts.values()];
      const message = typedIn(current.id, parts, this.sessionId);
      if (message) this.unsure.push(message);
      else this.keepsMarks ||= parts.some((part) => isMarked(part, this.sessionId));
    }
    if (!isSure && !this.keepsMarks) return [];
    return this.unsure.splice(0).map((message) => {
      const isAgain = this.hasMadeRoom && this.newest?.text === message.text && this.newest.files.length === message.files.length;
      this.newest = message;
      this.hasMadeRoom = false;
      return { message, isAgain };
    });
  }

  /** The reply is over: what is unsure still stays so. */
  forget(): void {
    this.current = undefined;
    this.unsure = [];
    this.newest = undefined;
    this.hasMadeRoom = false;
  }
}
