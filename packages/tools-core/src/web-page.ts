/** What the agent's tool for the web gives of an address: its text, a piece at a time, however much there is. */
import { fileSizeText } from '@goodvibes/contracts';
import type { WebPageText } from '@goodvibes/documents/html-text';
import { mediaTypeOf } from '@goodvibes/documents/pictures';
import { doInSteps, roomForGrowing } from '@goodvibes/sandbox';
import { textToShow } from './file-text.ts';
import type { ToolRunOutput } from './index.ts';
import { inThread, SMALL_BYTES } from './worker-offload.ts';
import type { CallProgress } from './mcp/progress.ts';
import { pageText } from './page-text.ts';
import { HEAD_BYTES } from './file-read-output.ts';
import { MAX_READ_OUTPUT_CHARS } from './text-lines.ts';

export interface PageInput {
  readonly url: string;
  readonly offset?: number | undefined;
  readonly raw?: boolean | undefined;
}

export interface PageAnswer {
  readonly response: Response;
  /** Where it came from in the end. */
  readonly url: string;
}

interface WebPage {
  readonly url: string;
  readonly status: number;
  readonly isOk: boolean;
  readonly text: string;
  /** Whether that is all. Otherwise nobody has waited for the rest, or `missing` says why there is none. */
  readonly isWhole: boolean;
  readonly missing?: string | undefined;
  /** Whether scripts are to put more into it than it has. */
  readonly isFilledByScripts: boolean;
}

/** The text is first looked at when so much is there, and then each time when it has doubled. */
const FIRST_BYTES = 64 * 1024;
/** A page with less text than this and with scripts is most likely made by them. */
const FEW_CHARS = 200;
/** A piece ends with a line, unless that would leave out more than this. */
const LONGEST_REST = 2_000;
/** How long nothing is said about how much has come. Most pages are there by then. */
const QUIET_MS = 1_000;
/** What is kept of pages that were not shown to their end, so that the next piece comes from the same one. */
const MAX_KEPT_CHARS = 16 * 1024 * 1024;

type Kind = { readonly isHtml: boolean; readonly set: string | undefined } | { readonly isNoText: string };

/** A kind as a server may name it. Those of Office files have up to 73 letters; anything else there could be words for the agent. */
const isKind = (type: string): boolean => type.length <= 75 && /^[a-z]+\/[a-z0-9][a-z0-9.+_-]*$/.test(type);

/** What it is, by its first bytes and by what the server says about it. */
function kindOf(head: Uint8Array, said: string): Kind {
  const type = said.split(';')[0]!.trim().toLowerCase();
  const named = /charset\s*=\s*["']?([^\s"';]+)/i.exec(said)?.[1];
  const mark = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 'utf-8'
    : (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff) ? 'utf-16' : undefined;
  const isWide = /^utf-?(?:16|32)/i.test(mark ?? named ?? '');
  const found = mediaTypeOf(head) ?? (Buffer.from(head).includes('%PDF-') && type === 'application/pdf' ? type : undefined);
  if (found || !(isWide || textToShow(head) !== undefined)) return { isNoText: found ?? (isKind(type) && !type.startsWith('text/') ? type : 'an unknown kind') };
  const start = Buffer.from(head).toString('latin1');
  const isHtml = /^(?:text\/html|application\/xhtml\+xml)$/.test(type) || (type === '' && /^\s*<(?:!doctype html|html|head|body)\b/i.test(start));
  const written = (isHtml ? /<meta[^>]*?\bcharset\s*=\s*["']?([\w:.-]+)/i : /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([\w:.-]+)/i).exec(start)?.[1];
  // Such a sentence could not be read if it were true.
  return { isHtml, set: mark ?? named ?? (written && /^utf-?(?:16|32)/i.test(written) ? 'utf-8' : written) };
}

interface NoText {
  readonly isNoText: string;
  readonly sizeBytes: number;
}

const whyNoText = (url: string, { isNoText, sizeBytes }: NoText): string =>
  `${url} holds no text (${isNoText}${sizeBytes > 0 ? `, ${fileSizeText(sizeBytes)}` : ''}). Save it with a command such as curl. Then "read" shows it, if it is a picture, a PDF or an Office file.`;

const withTitle = ({ title, text }: WebPageText): string => (title ? `${title}\n\n${text}`.trimEnd() : text);

const NOT_RUN = 'Scripts fill this page, and they were not run.';

/** The whole of a page, with its title for itself: what the agent's browser shows when it has no Chromium. Throws when it is no text. */
export async function readWebPage(answer: PageAnswer, stop: AbortSignal): Promise<WebPageText> {
  const page = await load(answer, Infinity, false, undefined, stop, undefined);
  if ('isNoText' in page) throw new Error(whyNoText(answer.url, page));
  const notes = [...(page.missing ? [page.missing] : []), ...(page.isFilledByScripts ? [NOT_RUN] : [])];
  return { title: page.title, text: notes.length > 0 ? `${page.text}\n\n[${notes.join(' ')}]`.trimStart() : page.text };
}

export class WebPages {
  private readonly kept = new Map<string, WebPage>();
  private keptChars = 0;

  /**
   * `get` asks for the page. `limit` stops after the time that the agent has given for it, and `stop` when somebody ends the
   * call. `onRead` hears of everything from there that goes to the agent.
   */
  async show(
    input: PageInput,
    session: string,
    { get, limit, stop, progress, onRead }: {
      readonly get: () => Promise<PageAnswer>;
      readonly limit: AbortSignal | undefined;
      readonly stop: AbortSignal;
      readonly progress: CallProgress | undefined;
      readonly onRead: (url: string, text: string) => void;
    },
  ): Promise<ToolRunOutput> {
    const from = input.offset ?? 0;
    const wanted = from + MAX_READ_OUTPUT_CHARS;
    const key = `${session} ${input.raw ? 'raw' : 'text'} ${input.url}`;
    const known = from > 0 ? this.kept.get(key) : undefined;
    let page: WebPage;
    if (known && (known.isWhole || known.text.length >= wanted)) {
      page = known;
    } else {
      const answer = await get();
      const loaded = await load(answer, wanted, input.raw ?? false, limit, stop, progress);
      if ('isNoText' in loaded) {
        onRead(answer.url, `${answer.url} ${loaded.isNoText}`);
        return { ok: false, output: '', error: whyNoText(answer.url, loaded) };
      }
      page = { ...loaded, text: withTitle(loaded) };
      this.keep(key, page);
    }
    const { text, isWhole, missing } = page;
    if (from > 0 && from >= text.length) {
      onRead(page.url, '');
      return { ok: false, output: '', error: `There are ${isWhole ? 'only' : 'not more than'} ${text.length} characters.${missing ? ` ${missing}` : ''}` };
    }
    const end = pieceEnd(text, from);
    const piece = text.slice(from, end);
    onRead(page.url, piece);
    const notes = [
      ...(from > 0 || end < text.length || !isWhole ? [
        `Characters ${from + 1}-${end} of ${isWhole ? '' : 'more than '}${text.length}.${end < text.length ? ` Pass offset=${end} for the next ones.` : ''}`,
      ] : []),
      ...(missing && end === text.length ? [missing] : []),
      ...(page.isFilledByScripts && !input.raw ? [`${NOT_RUN} Pass raw=true for its HTML.`] : []),
      ...(text === '' && !page.isFilledByScripts ? ['It is empty.'] : []),
    ];
    const output = `${piece}${notes.length > 0 ? `${piece && !piece.endsWith('\n') ? '\n' : ''}[${notes.join(' ')}]` : ''}`;
    const summary = `HTTP ${page.status} (${notes.length > 0 && piece ? `${from + 1}-${end} of ${isWhole ? '' : 'more than '}` : ''}${text.length} characters)`;
    return page.isOk ? { ok: true, output, summary } : { ok: false, output, error: `HTTP ${page.status}` };
  }

  private keep(key: string, page: WebPage): void {
    this.keptChars -= this.kept.get(key)?.text.length ?? 0;
    this.kept.delete(key);
    if (!page.isOk || page.text.length <= MAX_READ_OUTPUT_CHARS || page.text.length > MAX_KEPT_CHARS) return;
    this.kept.set(key, page);
    this.keptChars += page.text.length;
    for (const [oldest, { text }] of this.kept) {
      if (this.keptChars <= MAX_KEPT_CHARS) return;
      this.kept.delete(oldest);
      this.keptChars -= text.length;
    }
  }
}

/** Where a piece that begins at `from` ends: with a line if possible, and never within a letter. */
function pieceEnd(text: string, from: number): number {
  const most = from + MAX_READ_OUTPUT_CHARS;
  if (most >= text.length) return text.length;
  const line = text.lastIndexOf('\n', most - 1) + 1;
  if (line > most - LONGEST_REST) return line;
  return /[\ud800-\udbff]/.test(text[most - 1]!) ? most - 1 : most;
}

/**
 * Reads until so many characters are there. Then it waits for the end only as long again, just to say how much there is: some
 * pages are very large, and some answers never end.
 */
async function load(
  { response, url }: PageAnswer,
  wanted: number,
  isRaw: boolean,
  limit: AbortSignal | undefined,
  stop: AbortSignal,
  progress: CallProgress | undefined,
): Promise<(WebPage & WebPageText) | NoText> {
  const said = response.headers.get('content-type') ?? '';
  const announced = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length') ?? 0);
  const began = performance.now();
  const hasRoom = roomForGrowing();
  const pieces: Uint8Array[] = [];
  let [size, lookedAt, nextLook] = [0, -1, Math.max(FIRST_BYTES, wanted)];
  let page: WebPageText = { title: '', text: '' };
  let [missing, isWhole] = [undefined as string | undefined, false];
  let kind: Kind | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isEnough: Promise<undefined> | undefined;
  const all = (): Buffer => {
    const bytes = Buffer.concat(pieces);
    pieces.splice(0, pieces.length, bytes);
    return bytes;
  };
  const look = async (isHtml: boolean, set: string | undefined): Promise<void> => {
    [lookedAt, nextLook] = [size, size * 2];
    const there = { bytes: all(), set, from: isHtml && !isRaw ? url : undefined };
    // Text that is only decoded is quick.
    if (size <= (there.from === undefined ? 8 : 1) * SMALL_BYTES) {
      page = await doInSteps(pageText(there));
      return;
    }
    const answer = await inThread({ page: there }, stop);
    if ('read' in answer) page = answer.read;
  };
  const reader = response.body?.getReader();
  try {
    while (!isWhole) {
      const next = await Promise.race([reader?.read(), ...(isEnough ? [isEnough] : [])]);
      if (reader && !next) break;
      isWhole = next?.done ?? true;
      if (next?.value) {
        pieces.push(next.value);
        size += next.value.byteLength;
      }
      if (!kind && (isWhole || size >= HEAD_BYTES)) kind = kindOf(all().subarray(0, HEAD_BYTES), said);
      if (kind && 'isNoText' in kind) return { ...kind, sizeBytes: isWhole ? size : announced };
      if (performance.now() - began > QUIET_MS) progress?.said(`Loaded ${fileSizeText(size)}${announced > size ? ` of ${fileSizeText(announced)}` : ''}`);
      if (!isWhole && !hasRoom(size)) {
        missing = 'There is not enough free memory for the rest.';
        break;
      }
      if (kind && !isWhole && !isEnough && size >= nextLook) {
        await look(kind.isHtml, kind.set);
        if (page.text.length > wanted) isEnough = new Promise((resolve) => { timer = setTimeout(resolve, performance.now() - began, undefined); });
      }
    }
  } catch (err) {
    if (size === 0 || stop.aborted) throw err;
    missing = limit?.aborted ? 'That is what came within the time.' : `The connection was lost (${err instanceof Error ? err.message : String(err)}).`;
  } finally {
    clearTimeout(timer);
    reader?.cancel().catch(() => { /* it has ended */ });
  }
  kind ??= kindOf(all(), said);
  if ('isNoText' in kind) return { ...kind, sizeBytes: size };
  if (lookedAt !== size) await look(kind.isHtml, kind.set);
  return {
    url,
    status: response.status,
    isOk: response.ok,
    ...page,
    isWhole,
    missing,
    isFilledByScripts: isWhole && kind.isHtml && !isRaw && withTitle(page).length < FEW_CHARS && all().includes('<script'),
  };
}
