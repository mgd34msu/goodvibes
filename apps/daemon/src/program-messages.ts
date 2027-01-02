/**
 * What other programs send in their messages, over the OpenAI-compatible API and A2A: text, and pictures and other files,
 * which stand in the message itself or at an address. What can't be taken is left out, and the model is told so where it belongs.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { lastChars, shortTitle, type AttachmentRecord } from '@goodvibes/contracts';
import { answerFormOf, askedLevel, type ReplyWishes } from '@goodvibes/driver-native';
import { fetchPublicFile } from '@goodvibes/sandbox';
import { storedFiles, writeLoose, type LooseFile } from './file-upload-chunks.ts';
import { heldFilePath, keepWholeFile } from './tool-output-files.ts';

type Kind = 'picture' | 'sound' | 'file';

interface SentFile {
  readonly kind: Kind;
  /** The content in Base64 or as a `data:` address, or the address it is at. */
  readonly source: string;
  readonly name?: string | undefined;
  readonly mimeType?: string | undefined;
}

/** A part that can't be taken. The sentence is for the model, and for whoever wrote or uses the program. */
interface LeftOut {
  readonly why: string;
}

type Part = string | SentFile | LeftOut;

/** One message, in the order it was written. */
export interface SentMessage {
  /** Who or what it is from. Missing for the only message of the user. */
  readonly role?: string | undefined;
  readonly parts: readonly Part[];
}

/** Nothing that the program sent can be taken. The sentence is for whoever wrote or uses it. */
export class NotTakenError extends Error {}

type Fields = Readonly<Record<string, unknown>>;

export const fieldsOf = (value: unknown): Fields =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {});

const textIn = (fields: Fields, ...names: readonly string[]): string | undefined => {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
};

/** The content of an empty file, when one of these fields is there and has nothing in it. */
const emptyIn = (fields: Fields, ...names: readonly string[]): '' | undefined =>
  (names.some((name) => typeof fields[name] === 'string') ? '' : undefined);

/** What a model thought, which programs send back with its answers. It is not for the next one. */
const THOUGHTS: ReadonlySet<string> = new Set(['thinking', 'redacted_thinking', 'reasoning', 'reasoning_content']);

const notTaken = (kind: string): LeftOut =>
  ({ why: `GoodVibes can't take a part of ${kind ? `the kind "${shortTitle(kind, 100)}"` : 'an unknown kind'} in a message. It takes text, pictures, sound and other files.` });

const hasNothing = (kind: string): LeftOut => ({ why: `A part of the kind "${kind}" in a message has no content and no address.` });

function openAiPart(value: unknown): Part | undefined {
  if (typeof value === 'string') return value;
  const part = fieldsOf(value);
  const kind = textIn(part, 'type') ?? '';
  switch (kind) {
    case 'image_url':
    case 'input_image': {
      const source = textIn(part, 'image_url') ?? textIn(fieldsOf(part['image_url']), 'url');
      if (source !== undefined) return { kind: 'picture', source };
      break;
    }
    case 'input_audio': {
      const audio = fieldsOf(part['input_audio']);
      const source = textIn(audio, 'data');
      const format = textIn(audio, 'format');
      if (source !== undefined) return { kind: 'sound', source, ...(format ? { mimeType: `audio/${format}` } : {}) };
      break;
    }
    case 'file':
    case 'input_file': {
      const file = kind === 'file' ? fieldsOf(part['file']) : part;
      const source = textIn(file, 'file_data', 'file_url') ?? (textIn(file, 'file_id') ? undefined : emptyIn(file, 'file_data'));
      if (source !== undefined) return { kind: 'file', source, name: textIn(file, 'filename') };
      break;
    }
    default:
      if (typeof part['text'] === 'string') return part['text'];
      if (typeof part['refusal'] === 'string') return part['refusal'];
      if (THOUGHTS.has(kind)) return undefined;
      return notTaken(kind);
  }
  if (textIn(part, 'file_id') ?? textIn(fieldsOf(part['file']), 'file_id')) {
    return { why: 'A message names a file only by a "file_id". GoodVibes keeps no files under such names: send the content of the file, or an address it is at.' };
  }
  return hasNothing(kind);
}

/** What another model called before, as one line. Its answer comes in a message of its own, which names the call by `id`. */
function openAiCall(value: unknown): string | LeftOut {
  const call = fieldsOf(value);
  const called = fieldsOf(call['function'] ?? call['custom'] ?? value);
  const name = textIn(called, 'name');
  if (name === undefined) return { why: 'A message has a tool call without a name.' };
  const id = textIn(call, 'id');
  const input = called['arguments'] ?? called['input'];
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? {});
  return `Called ${name}${id ? ` (${id})` : ''} with ${text}`;
}

/** The messages of a request to `/v1/chat/completions`. */
export function openAiMessages(messages: readonly unknown[]): SentMessage[] {
  return messages.map((value) => {
    const message = fieldsOf(value);
    const role = textIn(message, 'role') ?? 'user';
    const { content, tool_calls: calls, function_call: call } = message;
    const isSoundById = textIn(fieldsOf(message['audio']), 'id') !== undefined;
    const parts = [
      ...(Array.isArray(content) ? content : [content ?? '']).flatMap((part) => openAiPart(part) ?? []),
      ...(isSoundById ? [{ why: 'A message names a sound only by an "id". GoodVibes keeps no sounds under such names: send what is said in it as text.' }] : []),
      ...(Array.isArray(calls) ? calls : []).map(openAiCall),
      ...(call ? [openAiCall(call)] : []),
    ];
    if (messages.length === 1 && role === 'user') return { parts };
    return { role: [role, textIn(message, 'name'), textIn(message, 'tool_call_id')].filter(Boolean).join(' '), parts };
  });
}

/** So many answers at once OpenAI's format allows. */
const MOST_ANSWERS = 128;

/** What a request to `/v1/chat/completions` asks of the reply. A value that asks for nothing, such as 0 tokens, counts as left out. */
export function openAiWishes(body: Fields): ReplyWishes {
  const { stop } = body;
  const number = (name: string, least = -Infinity): number | undefined => {
    const value = body[name];
    return typeof value === 'number' && value >= least && Number.isFinite(value) ? value : undefined;
  };
  const count = (...names: readonly string[]): number | undefined =>
    names.map((name) => body[name]).find((value): value is number => typeof value === 'number' && value >= 1 && value < Infinity);
  const longest = count('max_completion_tokens', 'max_tokens');
  return {
    stop: (Array.isArray(stop) ? stop : [stop]).filter((text): text is string => typeof text === 'string' && text !== ''),
    longest: longest && Math.floor(longest),
    sampling: {
      temperature: number('temperature', 0),
      topP: number('top_p', 0),
      seed: number('seed'),
      presencePenalty: number('presence_penalty'),
      frequencyPenalty: number('frequency_penalty'),
    },
    effort: askedLevel(body['reasoning_effort']),
    form: answerFormOf(body['response_format']),
    answers: Math.min(MOST_ANSWERS, Math.floor(count('n') ?? 1)),
  };
}

function a2aPart(value: unknown): Part {
  const part = fieldsOf(value);
  if (typeof part['text'] === 'string') return part['text'];
  if (part['data'] !== undefined) return JSON.stringify(part['data']);
  // The first versions keep a file in a field of its own, the newer ones in the part itself.
  const file = part['file'] === undefined ? part : fieldsOf(part['file']);
  const source = textIn(file, 'bytes', 'uri', 'raw', 'url') ?? emptyIn(file, 'bytes', 'raw');
  if (source === undefined) {
    const kind = textIn(part, 'kind', 'type') ?? '';
    const isFilePart = file !== part || kind === 'file' || ['raw', 'url', 'filename'].some((name) => name in part);
    return isFilePart ? hasNothing('file') : notTaken(kind);
  }
  const mimeType = textIn(file, 'mimeType', 'mediaType');
  return { kind: 'file', source, name: textIn(file, 'name', 'filename'), mimeType };
}

/** The message of an A2A task. */
export function a2aMessage(value: unknown): SentMessage {
  const message = fieldsOf(value);
  if (typeof message['text'] === 'string') return { parts: [message['text']] };
  return { parts: Array.isArray(message['parts']) ? message['parts'].map(a2aPart) : [] };
}

const ENDINGS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'audio/mpeg': 'mp3',
  'audio/x-wav': 'wav',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

const endingOf = (mimeType: string): string =>
  ENDINGS[mimeType] ?? /^[a-z0-9]+$/.exec(mimeType.split('/')[1] ?? '')?.[0] ?? 'bin';

/** The name of a file at the end of its address, if it has one there. */
function nameAt(address: string): string | undefined {
  const last = new URL(address).pathname.split('/').at(-1) ?? '';
  try {
    const name = decodeURIComponent(last);
    return /[^/\\]\.[a-z0-9]{1,8}$/i.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** A name as it can stand in a message and in a folder. */
export const plainName = (name: string): string => lastChars(name.replace(/[\p{Cc}/\\[\]]+/gu, '_'), 200);

export const plainType = (type = ''): string | undefined => /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/.exec(type.trim().toLowerCase())?.[0];

/** An address as it can stand in a sentence. */
const shortened = (address: string): string => shortTitle(address, 200);

interface Content {
  readonly mimeType: string;
  readonly pieces: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

const PIECE_CHARS = 4 * 1024 * 1024;

/** The bytes of a text in Base64, a piece at a time. */
function* fromBase64(text: string): Generator<Uint8Array> {
  for (let at = 0; at < text.length; at += PIECE_CHARS) yield Buffer.from(text.slice(at, at + PIECE_CHARS), 'base64');
}

function contentOfBase64(text: string, mimeType: string): Content {
  const plain = /\s/.test(text) ? text.replace(/\s+/g, '') : text;
  if (/[^A-Za-z0-9+/_=-]/.test(plain)) throw new Error('Its content is not valid Base64.');
  return { mimeType, pieces: fromBase64(plain) };
}

/** The bytes of a text in which "%" and two digits stand for one. Any other "%" is meant as it is. */
function fromPercents(text: string): Buffer {
  const bytes = Buffer.from(text);
  if (!text.includes('%')) return bytes;
  return Buffer.from(bytes.toString('latin1').replace(/%([0-9a-f]{2})/gi, (_, digits: string) => String.fromCharCode(Number.parseInt(digits, 16))), 'latin1');
}

function contentOfDataAddress(address: string): Content {
  const comma = address.indexOf(',');
  if (comma === -1) throw new Error('Its "data:" address holds no content.');
  const about = address.slice('data:'.length, comma);
  const mimeType = about.split(';', 1)[0]!.trim().toLowerCase();
  const data = address.slice(comma + 1);
  if (!/;\s*base64\s*$/i.test(about)) return { mimeType: mimeType || 'text/plain', pieces: [fromPercents(data)] };
  return contentOfBase64(data.includes('%') ? fromPercents(data).toString('latin1') : data, mimeType);
}

async function contentOf({ kind, source, mimeType = '' }: SentFile, stop: AbortSignal): Promise<Content> {
  if (/^data:/i.test(source)) return contentOfDataAddress(source);
  if (/^https?:\/\//i.test(source)) return fetchPublicFile(source, stop);
  // Only a picture is always named by an address.
  if (kind === 'picture' || /^[a-z][a-z0-9+.-]*:\/\//i.test(source)) throw new Error('It is neither an address on the internet nor the content itself.');
  return contentOfBase64(source, mimeType);
}

export interface ReadyFile extends LooseFile {
  readonly name: string;
  readonly mimeType: string;
}

async function readFile(dataDir: string, file: SentFile, number: number, stop: AbortSignal): Promise<ReadyFile | LeftOut> {
  const isAtAddress = /^https?:\/\//i.test(file.source);
  const place = file.name ?? (isAtAddress ? shortened(file.source) : `${file.kind} ${number}`);
  try {
    const { mimeType: named, pieces } = await contentOf(file, stop);
    const said = plainType(named) ?? plainType(file.mimeType);
    const loose = await writeLoose(dataDir, place, pieces);
    const mimeType = loose.mediaType ?? said ?? 'application/octet-stream';
    if (file.kind === 'picture' && loose.mediaType === undefined && mimeType !== 'image/svg+xml') {
      await rm(loose.path, { force: true });
      throw new Error(said?.startsWith('image/') ? `It came as "${said}", but its content is no picture that GoodVibes knows.`
        : said ? `It is no picture that GoodVibes knows, but "${said}".`
        : 'It is no picture that GoodVibes knows.');
    }
    const name = file.name ?? (isAtAddress ? nameAt(file.source) : undefined) ?? `${file.kind}-${number}.${endingOf(mimeType)}`;
    return { ...loose, name: plainName(name), mimeType };
  } catch (err) {
    if (stop.aborted) throw err;
    return { why: `The ${file.kind} "${place}" can't be taken: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** What a program sent, ready to be given to a conversation. */
export interface ReadyMessage {
  /** The text, which names each file where it belongs when there is more than one message. */
  readonly prompt: string;
  readonly files: readonly ReadyFile[];
}

const isFile = (part: Part): part is SentFile => typeof part !== 'string' && 'source' in part;

/** Gets the files and puts the text together. Ends with an error of its own when nothing of it can be taken. */
export async function readyMessage(dataDir: string, messages: readonly SentMessage[], stop: AbortSignal): Promise<ReadyMessage> {
  const sent = messages.flatMap(({ parts }) => parts.filter(isFile));
  const read = await Promise.allSettled(sent.map((file, i) => readFile(dataDir, file, i + 1, stop)));
  const got = read.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const files = got.filter((one): one is ReadyFile => 'path' in one);
  const failed = read.find((result) => result.status === 'rejected');
  if (failed) {
    await removeFiles(files);
    throw failed.reason;
  }
  const came = new Map(sent.map((file, i) => [file, got[i]!]));
  const isOne = messages.length === 1;
  const missing: string[] = [];
  let hasContent = files.length > 0;
  const lines = messages.flatMap(({ role, parts }) => {
    const text = parts.flatMap((part) => {
      if (typeof part === 'string') {
        hasContent ||= part.trim() !== '';
        return [part];
      }
      const one = isFile(part) ? came.get(part)! : part;
      if ('path' in one) return isOne ? [] : [`[${one.name}]`];
      missing.push(one.why);
      return [`[Missing here: ${one.why}]`];
    }).join('\n').trim();
    return text === '' ? [] : [role === undefined ? text : `[${role}] ${text}`];
  });
  if (!hasContent && missing.length > 0) throw new NotTakenError(missing.join(' '));
  return { prompt: lines.join('\n') || (files.length > 0 ? `Attached ${files.map(({ name }) => name).join(', ')}` : ''), files };
}

/** Gives the files to the conversation the message is for. When that one was closed just then, another one can still get them. */
export async function attachFiles(dataDir: string, sessionId: string, files: readonly ReadyFile[]): Promise<readonly AttachmentRecord[]> {
  const attachments = files.map(({ path, storedAs, name, mimeType }): AttachmentRecord => {
    if (existsSync(path)) keepWholeFile(dataDir, sessionId, path, storedAs);
    else heldFilePath(dataDir, sessionId, storedAs);
    return { id: randomUUID(), name, mimeType, sizeBytes: 0, storedAs };
  });
  return await storedFiles(dataDir, sessionId, attachments, false) ?? [];
}

/** Removes the files that no conversation got. */
export async function removeFiles(files: readonly ReadyFile[]): Promise<void> {
  await Promise.all(files.map(({ path }) => rm(path, { force: true })));
}
