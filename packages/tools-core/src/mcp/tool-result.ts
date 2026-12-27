/**
 * What an MCP tool gives back, for the one who called it: text the model reads, pictures and PDFs it looks at,
 * and the files that are kept in the conversation.
 */
import { isDeepStrictEqual } from 'node:util';
import { fileSizeText, firstChars, MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import { mediaTypeOf } from '@goodvibes/documents/pictures';
import { parseJsonExactly } from '@goodvibes/redaction';
import type { KeptFile, ReadImage, ToolExecutionContext, ToolFile } from '../index.ts';
import { parseMcpReadResourceResult } from './app-resources.ts';

export interface McpToolResult {
  readonly isError: boolean;
  readonly text: string;
  /** Pictures and PDFs, for a model that takes them. */
  readonly images: readonly ReadImage[];
  /** Everything that came as a file, the pictures and PDFs too. */
  readonly files: readonly ToolFile[];
}

const PDF = 'application/pdf';
const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'audio/mpeg': 'mp3',
  'audio/x-wav': 'wav',
  'text/plain': 'txt',
  'application/octet-stream': 'bin',
};

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

const plainMime = (value: unknown): string => textOf(value).split(';', 1)[0]!.trim().toLowerCase();

/** The text of bytes that are one, whatever type the server gave them. */
function textIn(bytes: Buffer): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

/** The last part of an address, as the name of a file. */
function nameIn(uri: string): string {
  const last = uri.split(/[?#]/, 1)[0]!.split('/').filter(Boolean).at(-1) ?? '';
  try {
    return firstChars(decodeURIComponent(last), 200);
  } catch {
    return firstChars(last, 200);
  }
}

/** The JSON of a structured result is often sent as text as well. */
function isSaidAlready(structured: unknown, texts: readonly string[]): boolean {
  return texts.some((text) => {
    if (!/^\s*[[{]/.test(text)) return false;
    try {
      return isDeepStrictEqual(parseJsonExactly(text), structured);
    } catch {
      return false;
    }
  });
}

/** What keeps the files of a result. */
type Keeper = Pick<ToolExecutionContext, 'keepFile'>;

/** Where a file is kept, or why it could not be kept. */
type Kept = Partial<KeptFile> & { readonly problem?: string };

async function keepWith({ keepFile }: Keeper, name: string, bytes: Buffer): Promise<Kept> {
  try {
    return await keepFile?.(name, bytes) ?? {};
  } catch (err) {
    return { problem: err instanceof Error ? err.message : String(err) };
  }
}

/** What is at an address of a server that the agent asked for. */
export async function readMcpResource(address: string, raw: unknown, keeper?: Keeper): Promise<McpToolResult> {
  const { contents } = parseMcpReadResourceResult(address, raw, { allowedSchemes: 'any' });
  const read = await readMcpToolResult('resource', { content: contents.map((resource) => ({ type: 'resource', resource })) }, keeper, address);
  return read.text || read.files.length > 0 ? read : { ...read, text: '[There is nothing in it.]' };
}

/** `address`: what was asked for, when it is what a server has at an address and no tool gave it. */
export async function readMcpToolResult(toolName: string, raw: unknown, keeper: Keeper = {}, address?: string): Promise<McpToolResult> {
  const result = asRecord(raw);
  const texts: string[] = [];
  const images: ReadImage[] = [];
  const files: ToolFile[] = [];

  const newName = (mimeType: string): string => {
    const ending = EXTENSIONS[mimeType] ?? (/^[a-z0-9]+$/.exec(mimeType.split('/')[1] ?? '')?.[0] ?? 'bin');
    return `${toolName}${files.length > 0 ? `-${files.length + 1}` : ''}.${ending}`;
  };
  const addFile = async (kind: 'picture' | 'sound' | 'file', data: string, givenType: string, givenName: string): Promise<void> => {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.byteLength === 0) {
      texts.push(`[The tool gave an empty ${kind}${givenName ? `: ${givenName}` : ''}.]`);
      return;
    }
    // Servers name some kinds wrongly, or not at all.
    const seenType = mediaTypeOf(bytes);
    const picture = seenType === PDF ? undefined : seenType;
    const mimeType = seenType ?? (givenType || 'application/octet-stream');
    const text = picture || kind === 'sound' ? undefined : textIn(bytes);
    const name = givenName || newName(mimeType);
    if (text !== undefined && mimeType !== PDF) {
      // A drawing is read as text and still something to look at.
      if (kind === 'picture') files.push({ name, mimeType, dataBase64: bytes.toString('base64') });
      texts.push(givenName ? `[File: ${givenName}]\n${text}` : text);
      return;
    }
    const what = `${name}, ${mimeType}, ${fileSizeText(bytes.byteLength)}`;
    const isLarge = bytes.byteLength > MAX_ATTACHMENT_BYTES;
    // The model looks at a picture itself.
    const kept: Kept = picture && !isLarge ? {} : await keepWith(keeper, name, bytes);
    const { path, storedAs, problem } = kept;
    const place = path === undefined ? '' : ` Commands find it at "${path}".`;
    if (isLarge && storedAs === undefined) {
      texts.push(`[The tool gave a ${kind}: ${what}. It could not be kept: ${problem ?? 'it is too large'}]`);
      return;
    }
    const about = { name, mimeType, ...(path === undefined ? {} : { path }) };
    if (!isLarge && (picture || mimeType === PDF)) {
      const dataBase64 = bytes.toString('base64');
      files.push({ ...about, dataBase64 });
      images.push({ mimeType, dataBase64, path: name });
      texts.push(`[${picture ? 'Picture' : 'File'}: ${what}${place ? `.${place}` : ''}]`);
      return;
    }
    files.push(storedAs === undefined
      ? { ...about, dataBase64: bytes.toString('base64') }
      : { ...about, storedAs, sizeBytes: bytes.byteLength });
    texts.push(`[The tool gave a ${kind}: ${what}. It is in the conversation for the user.${place || ' You cannot read it.'}]`);
  };

  for (const entry of Array.isArray(result['content']) ? result['content'] : []) {
    const item = asRecord(entry);
    const resource = asRecord(item['resource']);
    const mimeType = plainMime(item['mimeType'] ?? resource['mimeType']);
    switch (item['type']) {
      case 'text':
        texts.push(textOf(item['text']));
        break;
      case 'image':
        await addFile('picture', textOf(item['data']), mimeType, '');
        break;
      case 'audio':
        await addFile('sound', textOf(item['data']), mimeType, '');
        break;
      case 'resource_link': {
        const name = textOf(item['title']) || textOf(item['name']);
        const about = [mimeType, typeof item['size'] === 'number' ? fileSizeText(item['size']) : ''].filter(Boolean).join(', ');
        texts.push(`[Link: ${[name, textOf(item['uri'])].filter(Boolean).join(' ')}${about ? ` (${about})` : ''}]${textOf(item['description']) ? ` ${textOf(item['description'])}` : ''}`);
        break;
      }
      case 'resource': {
        const uri = textOf(resource['uri']);
        // A page of the server's own app is drawn by a screen, its code says nothing to a model that didn't ask for it.
        if (uri.startsWith('ui://') && address === undefined) texts.push(`[Page of the tool: ${uri}]`);
        else if (typeof resource['blob'] === 'string') await addFile('file', resource['blob'], mimeType, nameIn(uri));
        else texts.push(`${uri && uri !== address ? `[File: ${uri}]\n` : ''}${textOf(resource['text'])}`);
        break;
      }
      default:
        // An older kind of content, or one that is newer than this.
        texts.push(textOf(item['text']) || (typeof item['type'] === 'string' ? `[The tool gave something of the kind "${item['type']}", which cannot be shown.]` : ''));
    }
  }
  const structured = result['structuredContent'];
  if (structured !== undefined && structured !== null && !isSaidAlready(structured, texts)) {
    texts.push(JSON.stringify(structured, null, 2));
  }
  return { isError: result['isError'] === true, text: texts.filter(Boolean).join('\n'), images, files };
}
