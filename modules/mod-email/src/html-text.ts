/** What an HTML mail says, as plain text. */
import { decodeHTML, decodeHTMLAttribute } from 'entities/decode';

/** What stands in them is never shown. */
const HIDDEN = /^(?:script|style|title)$/;
/** They stand on lines of their own. */
const BLOCK = /^(?:address|article|aside|body|center|dd|div|dt|fieldset|figcaption|figure|footer|form|header|hr|li|main|nav|section|table|tr)$/;
/** With an empty line before and behind them. */
const PARAGRAPH = /^(?:p|h[1-6]|ul|ol|dl|blockquote|pre)$/;
/** Nothing stands in them, so they never end. */
const EMPTY = /^(?:area|base|br|col|hr|img|input|link|meta|source|wbr)$/;
const KEEPS_LINES = /white-space\s*:\s*(?:pre|break-spaces)/i;

/** Letters without a look of their own, with which newsletters fill the preview of a mail. */
const UNSEEN = '\\u00ad\\u034f\\u200b-\\u200d\\u2060\\ufeff';
const SPACE = ' \\t\\r\\n\\f\\u00a0\\u2007';
const SPACES = new RegExp(`[${SPACE}]+(?:[${UNSEEN}]+[${SPACE}]+)*`, 'g');
const SEEN = new RegExp(`[^${UNSEEN}${SPACE}]`);

/** Stands for a picture while a page is read. No text can hold it: Unicode keeps this code free for use inside a program. */
const PICTURE = '\ufdd0';
const SAID = new RegExp(`[^${UNSEEN}${SPACE}${PICTURE}]`);

/** The value of `name="value"`, with or without quotes. */
function attribute(tag: string, name: string): string | undefined {
  for (const [, found, a, b, c] of tag.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (found!.toLowerCase() === name) return decodeHTMLAttribute(a ?? b ?? c ?? '');
  }
  return undefined;
}

/** Where the tag that began before `from` ends; -1 when it never does. */
function tagEnd(html: string, from: number): number {
  let before = '';
  for (let i = from; i < html.length; i += 1) {
    const sign = html[i]!;
    if (sign === '>') return i;
    if ((sign === '"' || sign === "'") && before === '=') {
      i = html.indexOf(sign, i + 1);
      if (i === -1) return -1;
    }
    if (sign > ' ') before = sign;
  }
  return -1;
}

/** Where a link goes, as it is shown; undefined for one that leads nowhere outside the mail. */
function shownAddress(href: string): string | undefined {
  const address = href.replace(/[\t\r\n]+/g, '').trim()
    .replace(/[\s<>\0-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (sign) => encodeURIComponent(sign));
  if (/^(?:javascript|vbscript|data|cid|about|blob):/i.test(address)) return undefined;
  if (/^mailto:[^?]+$/i.test(address)) return address.slice('mailto:'.length);
  if (/^[a-z][a-z0-9+.-]*:./i.test(address)) return address;
  if (address.startsWith('//')) return `https:${address}`;
  return /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?:[/?#]|$)/u.test(address) ? address : undefined;
}

/** Whether the text of a link is the address it goes to. */
function saysItself(text: string, address: string): boolean {
  const plain = (raw: string): string => {
    const bare = raw.trim().replace(/^[<(]|[>)]$/g, '').replace(/^(?:https?:\/\/|mailto:|tel:)?(?:www\.)?/i, '').replace(/\/$/, '');
    try {
      return decodeURI(bare).toLowerCase();
    } catch {
      return bare.toLowerCase();
    }
  };
  return plain(text) === plain(address) || (/^tel:/i.test(address) && text.replace(/\D/g, '') === address.replace(/%20|\D/g, ''));
}

/** A text from which marks are taken out, without the empty line or the second space they would leave. */
export class TextWithoutMarks {
  private readonly pieces: string[] = [];
  private last = '\n';
  length = 0;

  /** Add the text up to the next mark. Returns how much of its start was left out. */
  add(text: string, isBehindMark: boolean): number {
    const kept = !isBehindMark ? text
      : this.last === '\n' ? text.trimStart()
      : this.last === ' ' && text.startsWith(' ') ? text.slice(1)
      : text;
    if (kept) this.last = kept.at(-1)!;
    this.pieces.push(kept);
    this.length += kept.length;
    return text.length - kept.length;
  }

  toString(): string {
    return this.pieces.join('').trimEnd();
  }
}

/** Writes text the way a page shows it. */
class Page {
  /** What was written since it was taken last, with a mark for each picture. */
  text = '';
  /** How many lines ended behind the last thing that can be seen. */
  private ends = 2;
  private endsInSpace = true;
  /** The line holds nothing but a space that is there to be seen. */
  private isEmptyLine = false;

  words(raw: string): void {
    const words = raw.replaceAll(PICTURE, '').replace(SPACES, ' ');
    if (!SEEN.test(words)) {
      if (this.ends > 0) this.isEmptyLine ||= raw.includes('\u00a0');
      else if (words.includes(' ')) this.space();
      return;
    }
    this.text += this.endsInSpace ? words.trimStart() : words;
    this.ends = 0;
    this.isEmptyLine = false;
    this.endsInSpace = words.endsWith(' ');
  }

  /** Text whose spaces and lines count. */
  asWritten(raw: string): void {
    const text = raw.replaceAll(PICTURE, '').replaceAll('\u00a0', ' ');
    const said = text.trimEnd().length;
    const ends = text.slice(said).split('\n').length - 1;
    this.text += text;
    this.ends = said > 0 ? ends : this.ends + ends;
    this.endsInSpace = said < text.length;
    this.isEmptyLine = false;
  }

  picture(): void {
    this.text += this.endsInSpace ? `${PICTURE} ` : ` ${PICTURE} `;
    this.ends = 0;
    this.isEmptyLine = false;
    this.endsInSpace = true;
  }

  space(): void {
    if (this.endsInSpace || this.ends > 0) return;
    this.text += ' ';
    this.endsInSpace = true;
  }

  line(): void {
    this.text += '\n';
    this.ends += 1;
    this.endsInSpace = true;
    this.isEmptyLine = false;
  }

  /** Go on in a new line, or behind an empty one. */
  block(ends: 1 | 2): void {
    if (this.isEmptyLine) this.line();
    while (this.ends < ends) this.line();
  }

  /** Put something behind what was written, before the spaces and lines at its end. */
  behind(what: string): void {
    const said = this.text.trimEnd();
    if (said.length === this.text.length) this.endsInSpace = false;
    this.text = `${said} ${what.replaceAll(PICTURE, '')}${this.text.slice(said.length)}`;
  }

  take(): string {
    const { text } = this;
    this.text = '';
    return text;
  }
}

/** A picture of the mail itself that its HTML shows. */
export interface ShownPicture {
  /** `image1@host`, as the HTML writes it. */
  readonly id: string;
  /** Before which character of the text it stands. */
  readonly at: number;
}

export interface PageText {
  readonly text: string;
  /** In their order. */
  readonly pictures: readonly ShownPicture[];
}

function read(
  html: string,
  options: HtmlTextOptions & { readonly showsPictures?: boolean },
  repeated: ReadonlySet<string>,
): PageText & { readonly again: ReadonlySet<string> } {
  const page = new Page();
  const parts: string[] = [];
  const shown: string[] = [];
  /** `alts`: what the pictures in it say for themselves. */
  let link: { readonly address: string; readonly alts: string[] } | undefined;
  const withText = new Set<string>();
  const withoutText = new Set<string>();
  /** Since the link began, only its own text was written. */
  const endLink = (): void => {
    if (!link) return;
    const { address } = link;
    const alt = link.alts.filter(Boolean).join(' ');
    link = undefined;
    const hasText = SAID.test(page.text);
    if (!hasText && !alt) {
      withoutText.add(address);
      if (!repeated.has(address)) page.words(` <${address}> `);
      return;
    }
    if (!hasText) page.words(alt);
    withText.add(address);
    if (!saysItself(page.text.replaceAll(PICTURE, ''), address)) page.behind(`<${address}>`);
  };

  /** The element inside which spaces and lines count, and how many of its name are open. */
  let kept: { readonly name: string; open: number } | undefined = options.keepsLines ? { name: '', open: 1 } : undefined;
  let gap: 1 | 2 = 2;
  let hasOpenTitle = false;
  let at = 0;
  const write = (until: number): void => {
    if (until <= at) return;
    const raw = decodeHTML(html.slice(at, until));
    if (kept) page.asWritten(raw.replace(/\r\n?/g, '\n'));
    else page.words(raw);
  };
  let open = html.indexOf('<');
  while (open !== -1) {
    const next = html[open + 1] ?? '';
    if (!/[a-z/!?]/i.test(next)) {
      open = html.indexOf('<', open + 1);
      continue;
    }
    write(open);
    const isComment = html.startsWith('!--', open + 1);
    const end = isComment ? html.indexOf('-->', open + 2) : tagEnd(html, open + 1);
    at = end === -1 ? html.length : end + (isComment ? 3 : 1);
    const tag = isComment || end === -1 ? '' : html.slice(open + 1, end);
    const isClosing = next === '/';
    const name = /^\/?([a-z][^\s/>]*)/i.exec(tag)?.[1]?.toLowerCase() ?? '';

    if (HIDDEN.test(name) && !isClosing && !(name === 'title' && hasOpenTitle)) {
      const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
      close.lastIndex = at;
      const found = close.exec(html);
      if (found) at = found.index;
      else if (name === 'title') hasOpenTitle = true;
      else at = html.length;
    }
    if (kept?.name === name) {
      kept.open += isClosing ? -1 : 1;
      if (kept.open === 0) kept = undefined;
    } else if (!kept && !isClosing && (name === 'pre' || (KEEPS_LINES.test(tag) && !EMPTY.test(name)))) {
      kept = { name, open: 1 };
    }
    if (name === 'a') {
      endLink();
      const address = isClosing ? undefined : shownAddress(attribute(tag, 'href') ?? '');
      if (address) {
        parts.push(page.take());
        link = { address, alts: [] };
      }
    } else if (name === 'br') {
      page.line();
    } else if (name === 'img') {
      const picture = options.showsPictures ? /^cid:(.*)$/is.exec(attribute(tag, 'src') ?? '')?.[1] : undefined;
      if (picture !== undefined) {
        page.picture();
        shown.push(picture);
      } else {
        link?.alts.push(attribute(tag, 'alt')?.trim() ?? '');
      }
    } else if (name === 'td' || name === 'th') {
      page.space();
    } else if (PARAGRAPH.test(name)) {
      // Outlook writes every line as a paragraph without space around it.
      if (!isClosing) gap = name === 'p' && /\bMso|margin(?:-top|-bottom)?\s*:\s*0/i.test(tag) ? 1 : 2;
      page.block(gap);
    } else if (BLOCK.test(name)) {
      page.block(1);
    }
    open = html.indexOf('<', at);
  }
  write(html.length);
  endLink();
  parts.push(page.take());
  // No spaces at the end of a line, and never more than one empty line
  const marked = parts.join('').replace(/(?<![ \t])[ \t]*\n[ \t\n]*/g, (ends) => {
    const last = ends.lastIndexOf('\n');
    return `${ends.indexOf('\n') === last ? '\n' : '\n\n'}${ends.slice(last + 1)}`;
  }).trim();
  const text = new TextWithoutMarks();
  const places = marked.split(PICTURE).map((piece, i) => {
    text.add(piece, i > 0);
    return text.length;
  });
  const said = text.toString();
  return {
    text: said,
    pictures: shown.map((id, i) => ({ id, at: Math.min(places[i]!, said.length) })),
    again: new Set([...withoutText].filter((address) => withText.has(address) && !repeated.has(address))),
  };
}

export interface HtmlTextOptions {
  /** Lines and spaces are shown as they are written, for a text that isn't only HTML. */
  readonly keepsLines?: boolean;
}

function readPage(html: string, options: Parameters<typeof read>[1]): PageText {
  const page = read(html, options, new Set());
  return page.again.size > 0 ? read(html, options, page.again) : page;
}

/**
 * The text of a page. Where a link goes stands behind its words, `the offer <https://shop.example/offer>`, unless they
 * are the address already. A link that is only a picture is left out when another one goes to the same place.
 */
export function stripHtmlToText(html: string, options: HtmlTextOptions = {}): string {
  return readPage(html, options).text;
}

/** The same for the HTML of a mail, with the places of the pictures that come with the mail. */
export function readHtmlMail(html: string): PageText {
  return readPage(html, { showsPictures: true });
}
