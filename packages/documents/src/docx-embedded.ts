/** The documents that stand as a whole in a Word text: other Word files, pages of the web and plain texts. */
import { fileText } from '@goodvibes/contracts/file-text';
import { DamagedDocument, isArchive, type Archive } from './archive.ts';
import type { DocxBlock } from './docx-blocks.ts';
import { webPageText } from './html-text.ts';
import { noteText, WordFile } from './office.ts';
import { attribute, elementsIn } from './xml.ts';

const PAGE = /^(?:text\/html|application\/xhtml\+xml)\b/i;
const SAVED_PAGE = /^(?:message\/rfc822|multipart\/related|application\/x-mimearchive)\b/i;
const PLAIN = /^text\/plain\b/i;
/** What a file is that the archive says nothing of. */
const TYPES: Readonly<Record<string, string>> = {
  htm: 'text/html', html: 'text/html', xhtml: 'application/xhtml+xml', mht: 'message/rfc822', mhtml: 'message/rfc822',
  txt: 'text/plain', rtf: 'application/rtf', xml: 'application/xml', doc: 'application/msword',
};
/** How the kinds are called that are not read. */
const NAMES: ReadonlyArray<readonly [RegExp, string]> = [[/\brtf\b/i, 'RTF'], [/\bxml\b/i, 'XML'], [/\bmsword\b/i, 'DOC']];

/** Where a page says how its letters are written. */
const HEAD_BYTES = 4_096;
/** Far more parts than a saved page has in each other. */
const DEEPEST_PART = 10;
const LINES_AT_ONCE = 1_000;

/** What the files in an archive are: by `/name`, or by the end of the name. */
const typesIn = new WeakMap<Archive, Promise<ReadonlyMap<string, string>>>();

async function readTypes(archive: Archive): Promise<ReadonlyMap<string, string>> {
  const types = new Map<string, string>();
  for (const { name, tag } of elementsIn(await archive.text('[Content_Types].xml'), 'Default', 'Override')) {
    const of = attribute(tag, name === 'Default' ? 'Extension' : 'PartName');
    if (of !== undefined) types.set(of.toLowerCase(), attribute(tag, 'ContentType') ?? '');
  }
  return types;
}

async function typeOf(archive: Archive, path: string): Promise<string> {
  let types = typesIn.get(archive);
  if (!types) typesIn.set(archive, types = readTypes(archive));
  const ending = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
  const said = (await types).get(`/${path.toLowerCase()}`) ?? (await types).get(ending);
  return said && !/octet-stream/i.test(said) ? said : TYPES[ending] ?? 'unknown';
}

/** The page in a file that a browser saved, which is written like a mail: its pictures and so on are further parts. */
function savedPage(file: Uint8Array): { readonly bytes: Uint8Array; readonly type: string } | undefined {
  /** With a sign for each byte. */
  const signs: string[] = [];
  for (let at = 0; at < file.length; at += HEAD_BYTES) signs.push(String.fromCharCode(...file.subarray(at, at + HEAD_BYTES)));
  let part = signs.join('');
  for (let depth = 0; depth < DEEPEST_PART; depth += 1) {
    const headEnd = Math.max(0, part.search(/\n\r?\n/));
    const head = part.slice(0, headEnd).replace(/\r?\n[ \t]+/g, ' ');
    const said = (name: string): string => new RegExp(`^${name}:(.*)$`, 'im').exec(head)?.[1]?.trim() ?? '';
    const type = said('content-type');
    const body = part.slice(headEnd);
    if (PAGE.test(type)) {
      const encoding = said('content-transfer-encoding').toLowerCase();
      const text = encoding === 'base64' ? atob(body.replace(/\s+/g, ''))
        : encoding !== 'quoted-printable' ? body
        : body.replace(/=\r?\n/g, '').replace(/=([\da-f]{2})/gi, (_whole, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
      return { bytes: Uint8Array.from(text, (sign) => sign.charCodeAt(0)), type };
    }
    const [, quoted, plain] = /\bboundary=(?:"([^"]+)"|([^\s;"]+))/i.exec(type) ?? [];
    const border = `\n--${quoted ?? plain ?? ''}`;
    let inner: string | undefined;
    for (let at = quoted ?? plain ? body.indexOf(border) : -1; at >= 0 && inner === undefined;) {
      const from = body.indexOf('\n', at + border.length) + 1;
      const to = body.indexOf(border, at + border.length);
      const next = from > 0 ? body.slice(from, to < 0 ? undefined : to) : '';
      if (/^content-type:\s*(?:text\/html|application\/xhtml\+xml|multipart\/)/im.test(next.slice(0, Math.max(0, next.search(/\n\r?\n/))))) inner = next;
      at = to;
    }
    if (inner === undefined) return undefined;
    part = inner;
  }
  return undefined;
}

async function pageText(archive: Archive, bytes: Uint8Array, type: string): Promise<string | undefined> {
  const written = /<meta[^>]*?\bcharset\s*=\s*["']?([\w:.-]+)/i.exec(new TextDecoder('windows-1252').decode(bytes.subarray(0, HEAD_BYTES)))?.[1];
  // It could not be read if it were true that each letter has several bytes.
  const html = fileText(bytes, written === undefined || /charset=/i.test(type) || /^utf-?(?:16|32)/i.test(written) ? type : `${type};charset=${written}`);
  if (html === undefined) return undefined;
  const work = webPageText(html, 'about:blank');
  for (;;) {
    const step = work.next();
    if (step.done) return step.value.text;
    await archive.rest();
  }
}

/** The paragraphs of a text, between which are empty lines. `hasHeadings`: they begin with `#`. */
async function paragraphsOf(archive: Archive, text: string, hasHeadings: boolean): Promise<readonly DocxBlock[]> {
  const blocks: DocxBlock[] = [];
  let lines: string[] = [];
  const end = (): void => {
    if (lines.length > 0) blocks.push({ kind: 'paragraph', text: lines.join('\n') });
    lines = [];
  };
  for (const [i, line] of text.split(/\r\n?|\n/).entries()) {
    const [, signs, heading] = (hasHeadings ? /^(#{1,6}) (.+)$/.exec(line) : null) ?? [];
    if (signs !== undefined && heading !== undefined) {
      end();
      blocks.push({ kind: 'heading', level: signs.length, text: heading });
    } else if (line.trim() === '') end();
    else lines.push(line.trimEnd());
    if (i % LINES_AT_ONCE === 0) await archive.rest();
  }
  end();
  return blocks;
}

/** What a document says that stands as a file of its own in the archive of another one. */
export async function embeddedBlocks(archive: Archive, path: string): Promise<readonly DocxBlock[]> {
  if (!archive.has(path)) throw new DamagedDocument('It is missing.');
  if (isArchive(await archive.head(path))) {
    const file = await WordFile.open(await archive.inner(await archive.bytes(path)));
    const blocks = await file.allBlocks();
    return [...blocks, ...(await file.allNotes()).map((note) => ({ kind: 'paragraph', text: noteText(note) }) as const)];
  }
  const type = await typeOf(archive, path);
  const isPage = PAGE.test(type) || SAVED_PAGE.test(type);
  if (!isPage && !PLAIN.test(type)) {
    const kind = NAMES.find(([names]) => names.test(type))?.[1] ?? type;
    return [{ kind: 'paragraph', text: `[A part of this text is a file of its own in the document, "${path}" (${kind}), which is not read here.]` }];
  }
  const bytes = await archive.bytes(path);
  const page = SAVED_PAGE.test(type) ? savedPage(bytes) : { bytes, type };
  const text = page && (isPage ? await pageText(archive, page.bytes, page.type) : fileText(page.bytes, page.type));
  if (text === undefined) throw new DamagedDocument('It holds no text.');
  return paragraphsOf(archive, text, isPage);
}
