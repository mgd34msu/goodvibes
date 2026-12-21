/**
 * Client-side CSP and size hardening for opaque-origin sandboxed `<iframe srcDoc>` HTML
 * rendered by `McpAppFrame` and `PluginPanelRenderer`.
 *
 * Without an embedded `<meta http-equiv="Content-Security-Policy">`, a `srcDoc` iframe
 * inherits the parent WebUI's CSP (which allows `connect-src 'self' https: wss:` and
 * external media/images). Hardening ensures untrusted HTML rendered via `srcDoc` cannot
 * exfiltrate data, hijack relative URLs via `<base>`, redirect via `<meta http-equiv="refresh">`,
 * or inject weaker/conflicting `<meta http-equiv="...">` directives.
 */

export const MAX_SANDBOXED_HTML_BYTES = 2 * 1024 * 1024;

export interface HardenSandboxedSrcDocOptions {
  readonly allowForms?: boolean | undefined;
  readonly allowInlineScripts?: boolean | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxStripPasses?: number | undefined;
  readonly navigationRevokeToken?: string | undefined;
}

export class SandboxedHtmlTooLargeError extends Error {
  constructor(byteLength: number, maxBytes: number) {
    super(`Sandboxed HTML exceeds safety cap (${byteLength} > ${maxBytes} bytes)`);
    this.name = 'SandboxedHtmlTooLargeError';
  }
}

export class SandboxedHtmlHardeningError extends Error {
  constructor(message = 'Sandboxed HTML failed to converge to a safe state within maximum hardening passes') {
    super(message);
    this.name = 'SandboxedHtmlHardeningError';
  }
}

interface ParsedHtmlAttr {
  readonly name: string;
  readonly value: string;
}

interface ParsedHtmlTag {
  readonly end: number;
  readonly isEndTag: boolean;
  readonly tagName: string;
  readonly selfClosing: boolean;
  readonly attrs: readonly ParsedHtmlAttr[];
}

const LEADING_DOCTYPE_RE = /^[ \t\n\f\r]*(<!doctype\b[^>]*>)/i;
const MAX_STRIP_PASSES = 8;
const MAX_RAWTEXT_NESTING_DEPTH = 64;
const MAX_OPEN_ELEMENT_DEPTH = 2048;
const SAFE_REVOKE_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

interface OpenElementFrame {
  readonly ns: 'html' | 'svg' | 'math';
  readonly tagName: string;
  readonly isHtmlIntegrationPoint: boolean;
  readonly isMathMlTextIntegrationPoint: boolean;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  AMP: '&',
  lt: '<',
  LT: '<',
  gt: '>',
  GT: '>',
  quot: '"',
  QUOT: '"',
  apos: "'",
  hyphen: '-',
  dash: '-',
  minus: '-',
  colon: ':',
  Colon: ':',
  semi: ';',
  tab: '\t',
  Tab: '\t',
  newline: '\n',
  NewLine: '\n',
  nbsp: '\u00a0',
  equals: '=',
  Equal: '=',
  sol: '/',
  bsol: '\\',
  num: '#',
  percnt: '%',
  lpar: '(',
  rpar: ')',
  comma: ',',
  period: '.',
  lowbar: '_',
};

const RAWTEXT_ELEMENTS = new Set([
  'style',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

const RCDATA_ELEMENTS = new Set([
  'textarea',
  'title',
]);

// HTML5 §13.2.6.5 foreign-content breakout start tags (plus `<font>` with color/face/size)
const FOREIGN_BREAKOUT_TAGS = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt',
  'em', 'embed', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li',
  'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span',
  'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
]);

const SVG_HTML_INTEGRATION_POINTS = new Set(['desc', 'foreignobject', 'title']);
const MATHML_TEXT_INTEGRATION_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
const HTML_VOID_ELEMENTS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr',
  'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const HTML_SCOPE_BARRIERS = new Set([
  'applet', 'caption', 'html', 'marquee', 'object', 'table', 'td', 'template', 'th',
]);
// HTML5 §13.2.4.2 special elements (stop HTML "any other end tag" popping)
const HTML_SPECIAL_ELEMENTS = new Set([
  'address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound',
  'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd',
  'details', 'dir', 'div', 'dl', 'dt', 'embed', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head',
  'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link',
  'listing', 'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes',
  'noscript', 'object', 'ol', 'p', 'param', 'plaintext', 'pre', 'script', 'search',
  'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td',
  'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul',
  'wbr', 'xmp',
]);

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
}

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiHexDigitCode(code: number): boolean {
  return (
    isAsciiDigitCode(code)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66)
  );
}

function safeFromCodePoint(codePoint: number): string {
  if (
    !Number.isFinite(codePoint)
    || codePoint <= 0
    || codePoint > 0x10ffff
    || (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return '\uFFFD';
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Decode HTML numeric (`&#...;`, `&#x...;`, with optional trailing `;`) and named
 * character references cleanly in linear time without backtracking.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  const len = input.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const amp = input.indexOf('&', i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);

    if (amp + 1 >= len) {
      out += '&';
      break;
    }

    if (input[amp + 1] === '#') {
      const next = input[amp + 2];
      if (next === 'x' || next === 'X') {
        let j = amp + 3;
        while (j < len && isAsciiHexDigitCode(input.charCodeAt(j))) j += 1;
        if (j > amp + 3) {
          const cp = Number.parseInt(input.slice(amp + 3, j), 16);
          out += safeFromCodePoint(cp);
          i = j < len && input[j] === ';' ? j + 1 : j;
          continue;
        }
      } else {
        let j = amp + 2;
        while (j < len && isAsciiDigitCode(input.charCodeAt(j))) j += 1;
        if (j > amp + 2) {
          const cp = Number.parseInt(input.slice(amp + 2, j), 10);
          out += safeFromCodePoint(cp);
          i = j < len && input[j] === ';' ? j + 1 : j;
          continue;
        }
      }
      out += '&';
      i = amp + 1;
      continue;
    }

    let j = amp + 1;
    while (j < len && (isAsciiAlphaCode(input.charCodeAt(j)) || isAsciiDigitCode(input.charCodeAt(j)))) {
      j += 1;
    }
    if (j > amp + 1 && j < len && input[j] === ';') {
      const entityName = input.slice(amp + 1, j);
      const resolved = NAMED_HTML_ENTITIES[entityName] ?? NAMED_HTML_ENTITIES[entityName.toLowerCase()];
      if (resolved !== undefined) {
        out += resolved;
        i = j + 1;
        continue;
      }
    }

    out += '&';
    i = amp + 1;
  }

  return out;
}

/**
 * HTML5 §13.2.5.43–50 comment state machine: handles abrupt closings (`<!-->`, `<!--->`),
 * standard closings (`-->`), and comment-end-bang closings (`--!>`).
 */
function scanHtmlCommentEnd(html: string, start: number): number {
  const len = html.length;
  let pos = start + 4; // right after '<!--'
  if (pos >= len) return len;

  // Comment start state
  if (html[pos] === '>') return pos + 1;
  let state: 'comment' | 'endDash' | 'end' | 'endBang' = 'comment';
  if (html[pos] === '-') {
    pos += 1;
    if (pos >= len) return len;
    // Comment start dash state
    if (html[pos] === '>') return pos + 1;
    if (html[pos] === '-') {
      pos += 1;
      state = 'end';
    }
  }

  while (pos < len) {
    const ch = html[pos]!;
    if (state === 'comment') {
      if (ch === '-') state = 'endDash';
      pos += 1;
    } else if (state === 'endDash') {
      if (ch === '-') {
        state = 'end';
        pos += 1;
      } else {
        state = 'comment';
        // reconsume
      }
    } else if (state === 'end') {
      if (ch === '>') return pos + 1;
      if (ch === '!') {
        state = 'endBang';
        pos += 1;
      } else if (ch === '-') {
        pos += 1;
      } else {
        state = 'comment';
        // reconsume
      }
    } else {
      // endBang
      if (ch === '>') return pos + 1;
      if (ch === '-') {
        state = 'endDash';
        pos += 1;
      } else {
        state = 'comment';
        // reconsume
      }
    }
  }

  return len;
}

/**
 * HTML5 §13.2.5.8 & §13.2.5.32–40 start/end tag & attribute tokenizer.
 * Crucially, unquoted attribute values end ONLY at ASCII whitespace or `>` (quotes inside
 * unquoted values such as `<meta x=a" http-equiv=refresh>` do NOT open quoted strings).
 */
function parseHtmlTag(html: string, start: number): ParsedHtmlTag {
  const len = html.length;
  let pos = start + 1;
  let isEndTag = false;
  if (pos < len && html[pos] === '/') {
    isEndTag = true;
    pos += 1;
  }

  const nameStart = pos;
  while (pos < len) {
    const ch = html[pos]!;
    if (isAsciiWhitespace(ch) || ch === '/' || ch === '>') break;
    pos += 1;
  }
  const tagName = html.slice(nameStart, pos).toLowerCase();
  const attrs: ParsedHtmlAttr[] = [];
  let selfClosing = false;

  type AttrState =
    | 'beforeName'
    | 'name'
    | 'afterName'
    | 'beforeValue'
    | 'doubleQuoted'
    | 'singleQuoted'
    | 'unquoted'
    | 'afterQuoted'
    | 'selfClosing';

  let state: AttrState = 'beforeName';
  let curName = '';
  let curVal = '';

  const flushAttr = (): void => {
    if (curName.length > 0) {
      attrs.push({ name: curName, value: curVal });
      curName = '';
      curVal = '';
    }
  };

  while (pos < len) {
    const ch = html[pos]!;

    if (state === 'beforeName') {
      if (isAsciiWhitespace(ch)) {
        pos += 1;
      } else if (ch === '/') {
        state = 'selfClosing';
        pos += 1;
      } else if (ch === '>') {
        pos += 1;
        break;
      } else {
        curName = ch;
        curVal = '';
        state = 'name';
        pos += 1;
      }
    } else if (state === 'selfClosing') {
      if (ch === '>') {
        selfClosing = true;
        pos += 1;
        break;
      }
      state = 'beforeName';
      // reconsume
    } else if (state === 'name') {
      if (isAsciiWhitespace(ch)) {
        state = 'afterName';
        pos += 1;
      } else if (ch === '=') {
        state = 'beforeValue';
        pos += 1;
      } else if (ch === '/') {
        flushAttr();
        state = 'selfClosing';
        pos += 1;
      } else if (ch === '>') {
        flushAttr();
        pos += 1;
        break;
      } else {
        curName += ch;
        pos += 1;
      }
    } else if (state === 'afterName') {
      if (isAsciiWhitespace(ch)) {
        pos += 1;
      } else if (ch === '=') {
        state = 'beforeValue';
        pos += 1;
      } else if (ch === '/') {
        flushAttr();
        state = 'selfClosing';
        pos += 1;
      } else if (ch === '>') {
        flushAttr();
        pos += 1;
        break;
      } else {
        flushAttr();
        curName = ch;
        curVal = '';
        state = 'name';
        pos += 1;
      }
    } else if (state === 'beforeValue') {
      if (isAsciiWhitespace(ch)) {
        pos += 1;
      } else if (ch === '"') {
        state = 'doubleQuoted';
        pos += 1;
      } else if (ch === "'") {
        state = 'singleQuoted';
        pos += 1;
      } else if (ch === '>') {
        flushAttr();
        pos += 1;
        break;
      } else {
        curVal = ch;
        state = 'unquoted';
        pos += 1;
      }
    } else if (state === 'doubleQuoted') {
      if (ch === '"') {
        flushAttr();
        state = 'afterQuoted';
        pos += 1;
      } else {
        curVal += ch;
        pos += 1;
      }
    } else if (state === 'singleQuoted') {
      if (ch === "'") {
        flushAttr();
        state = 'afterQuoted';
        pos += 1;
      } else {
        curVal += ch;
        pos += 1;
      }
    } else if (state === 'unquoted') {
      if (isAsciiWhitespace(ch)) {
        flushAttr();
        state = 'beforeName';
        pos += 1;
      } else if (ch === '>') {
        flushAttr();
        pos += 1;
        break;
      } else {
        curVal += ch;
        pos += 1;
      }
    } else {
      // afterQuoted
      if (isAsciiWhitespace(ch)) {
        state = 'beforeName';
        pos += 1;
      } else if (ch === '/') {
        state = 'selfClosing';
        pos += 1;
      } else if (ch === '>') {
        pos += 1;
        break;
      } else {
        state = 'beforeName';
        // reconsume missing-whitespace-between-attributes
      }
    }
  }

  flushAttr();
  return { end: pos, isEndTag, tagName, selfClosing, attrs };
}

function matchesTagDelimiterAt(html: string, idx: number): boolean {
  if (idx >= html.length) return false;
  const ch = html[idx]!;
  return isAsciiWhitespace(ch) || ch === '/' || ch === '>';
}

function matchesAsciiTagNameAt(html: string, idx: number, lowerTagName: string): boolean {
  const n = lowerTagName.length;
  if (idx + n > html.length) return false;
  for (let k = 0; k < n; k += 1) {
    let code = html.charCodeAt(idx + k);
    if (code >= 0x41 && code <= 0x5a) code += 0x20;
    if (code !== lowerTagName.charCodeAt(k)) return false;
  }
  return matchesTagDelimiterAt(html, idx + n);
}

/**
 * Scan RAWTEXT / RCDATA content until the first matching `</tagName>` followed by
 * ASCII whitespace, `/`, or `>` (HTML5 §13.2.5.14–16).
 */
function scanRawTextEnd(
  html: string,
  start: number,
  lowerTagName: string,
): { readonly contentEnd: number; readonly end: number } {
  const len = html.length;
  let pos = start;
  while (pos < len) {
    const lt = html.indexOf('</', pos);
    if (lt === -1) return { contentEnd: len, end: len };
    if (matchesAsciiTagNameAt(html, lt + 2, lowerTagName)) {
      const closeTag = parseHtmlTag(html, lt);
      return { contentEnd: lt, end: closeTag.end };
    }
    pos = lt + 2;
  }
  return { contentEnd: len, end: len };
}

/**
 * HTML5 §13.2.5.17–29 script data / escaped / double-escaped scanner.
 */
function scanScriptDataEnd(
  html: string,
  start: number,
): { readonly contentEnd: number; readonly end: number } {
  const len = html.length;
  let pos = start;
  let mode: 'normal' | 'escaped' | 'doubleEscaped' = 'normal';

  while (pos < len) {
    if (mode === 'normal') {
      const lt = html.indexOf('<', pos);
      if (lt === -1) return { contentEnd: len, end: len };
      if (html.startsWith('<!--', lt)) {
        // HTML5 §13.2.5.21–24: after `<!--`, tokenizer is in script-data-escaped-dash-dash;
        // `<!-->` and `<!--->` return immediately to normal script data state.
        let after = lt + 4;
        while (after < len && html[after] === '-') after += 1;
        if (after < len && html[after] === '>') {
          pos = after + 1;
        } else {
          mode = 'escaped';
          pos = lt + 4;
        }
        continue;
      }
      if (html[lt + 1] === '/' && matchesAsciiTagNameAt(html, lt + 2, 'script')) {
        return { contentEnd: lt, end: parseHtmlTag(html, lt).end };
      }
      pos = lt + 1;
    } else if (mode === 'escaped') {
      const ch = html[pos]!;
      if (ch === '-' && html.startsWith('-->', pos)) {
        mode = 'normal';
        pos += 3;
        continue;
      }
      if (ch === '<') {
        if (html[pos + 1] === '/' && matchesAsciiTagNameAt(html, pos + 2, 'script')) {
          return { contentEnd: pos, end: parseHtmlTag(html, pos).end };
        }
        if (matchesAsciiTagNameAt(html, pos + 1, 'script')) {
          mode = 'doubleEscaped';
          pos += 7;
          continue;
        }
      }
      pos += 1;
    } else {
      // doubleEscaped
      const ch = html[pos]!;
      if (ch === '-' && html.startsWith('-->', pos)) {
        mode = 'normal';
        pos += 3;
        continue;
      }
      if (ch === '<' && html[pos + 1] === '/' && matchesAsciiTagNameAt(html, pos + 2, 'script')) {
        mode = 'escaped';
        pos += 8;
        continue;
      }
      pos += 1;
    }
  }

  return { contentEnd: len, end: len };
}

function isForeignBreakoutStartTag(tag: ParsedHtmlTag): boolean {
  if (FOREIGN_BREAKOUT_TAGS.has(tag.tagName)) return true;
  if (tag.tagName === 'font') {
    return tag.attrs.some((attr) => {
      const lower = attr.name.toLowerCase();
      return lower === 'color' || lower === 'face' || lower === 'size';
    });
  }
  return false;
}

function isHtmlAnnotationXml(attrs: readonly ParsedHtmlAttr[]): boolean {
  for (const attr of attrs) {
    if (attr.name.toLowerCase() === 'encoding') {
      const val = decodeHtmlEntities(attr.value).trim().toLowerCase();
      if (val === 'text/html' || val === 'application/xhtml+xml') return true;
    }
  }
  return false;
}

function hasOpenForeignAncestor(stack: readonly OpenElementFrame[]): boolean {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    if (stack[idx]!.ns !== 'html') return true;
  }
  return false;
}

function shouldProcessStartTagInHtmlMode(stack: readonly OpenElementFrame[], tagName: string): boolean {
  const top = stack[stack.length - 1];
  if (!top || top.ns === 'html') return true;
  if (top.isHtmlIntegrationPoint) return true;
  if (top.isMathMlTextIntegrationPoint && tagName !== 'mglyph' && tagName !== 'malignmark') {
    return true;
  }
  if (top.ns === 'math' && top.tagName === 'annotation-xml' && tagName === 'svg') {
    return true;
  }
  return false;
}

function pushOpenElement(stack: OpenElementFrame[], frame: OpenElementFrame): void {
  if (stack.length >= MAX_OPEN_ELEMENT_DEPTH) {
    throw new SandboxedHtmlHardeningError('Sandboxed HTML exceeded maximum open element nesting depth');
  }
  stack.push(frame);
}

function isInsideSelect(stack: readonly OpenElementFrame[]): boolean {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!;
    if (frame.ns !== 'html') continue;
    if (frame.tagName === 'select') return true;
    if (frame.tagName === 'template') return false;
  }
  return false;
}

function isInsideSelectOrFrameset(stack: readonly OpenElementFrame[]): boolean {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!;
    if (frame.ns !== 'html') continue;
    if (frame.tagName === 'select' || frame.tagName === 'frameset') return true;
    if (frame.tagName === 'template') return false;
  }
  return false;
}

function popHtmlTagFromStack(stack: OpenElementFrame[], startIdx: number, tagName: string): void {
  const isSpecial = HTML_SPECIAL_ELEMENTS.has(tagName);
  for (let h = startIdx; h >= 0; h -= 1) {
    const htmlFrame = stack[h]!;
    if (htmlFrame.tagName === tagName && (!isSpecial || htmlFrame.ns === 'html')) {
      stack.length = h;
      return;
    }
    if (htmlFrame.isHtmlIntegrationPoint || htmlFrame.isMathMlTextIntegrationPoint) {
      return;
    }
    if (htmlFrame.ns === 'html') {
      if (isSpecial) {
        if (HTML_SCOPE_BARRIERS.has(htmlFrame.tagName)) return;
      } else if (HTML_SPECIAL_ELEMENTS.has(htmlFrame.tagName)) {
        return;
      }
    }
  }
}

function popForeignOnEndTag(stack: OpenElementFrame[], tagName: string): void {
  if (stack.length === 0) return;
  const top = stack[stack.length - 1]!;
  // HTML5 §13.2.6.5: `</br>` and `</p>` break out of foreign content back to HTML / integration point
  if (top.ns !== 'html' && (tagName === 'br' || tagName === 'p')) {
    while (stack.length > 0) {
      const cur = stack[stack.length - 1]!;
      if (cur.ns === 'html' || cur.isHtmlIntegrationPoint || cur.isMathMlTextIntegrationPoint) {
        break;
      }
      stack.pop();
    }
    if (tagName === 'p' && stack.length > 0 && stack[stack.length - 1]!.ns === 'html') {
      popHtmlTagFromStack(stack, stack.length - 1, 'p');
    }
    return;
  }
  if (top.ns === 'html') {
    popHtmlTagFromStack(stack, stack.length - 1, tagName);
    return;
  }
  // HTML5 §13.2.6.5 foreign content "Any other end tag"
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!;
    if (frame.ns === 'html') {
      popHtmlTagFromStack(stack, idx, tagName);
      return;
    }
    if (frame.tagName === tagName) {
      stack.length = idx;
      return;
    }
  }
}

function getMetaHttpEquivValue(attrs: readonly ParsedHtmlAttr[]): string | null {
  for (const attr of attrs) {
    const rawLower = attr.name.toLowerCase();
    const decodedName = decodeHtmlEntities(attr.name).trim().toLowerCase();
    if (
      rawLower === 'http-equiv'
      || decodedName === 'http-equiv'
      || decodedName.replace(/[\u0000-\u0020]/g, '') === 'http-equiv'
    ) {
      return decodeHtmlEntities(attr.value).trim().toLowerCase();
    }
  }
  return null;
}

function stripUnsafeTagsOnce(
  html: string,
  depth = 0,
): { readonly output: string; readonly changed: boolean } {
  if (depth > MAX_RAWTEXT_NESTING_DEPTH) {
    throw new SandboxedHtmlHardeningError('Sandboxed HTML exceeded maximum raw-text nesting depth');
  }
  const len = html.length;
  let out = '';
  let changed = false;
  let i = 0;
  const stack: OpenElementFrame[] = [];

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    if (lt > i) {
      out += html.slice(i, lt);
      i = lt;
    }

    if (i + 1 >= len) {
      out += '<';
      break;
    }

    const next = html[i + 1]!;

    // Comment, foreign CDATA section (HTML5 §13.2.5.69), DOCTYPE, or bogus comment
    if (next === '!') {
      if (html.startsWith('<!--', i)) {
        const end = scanHtmlCommentEnd(html, i);
        out += html.slice(i, end);
        i = end;
        continue;
      }
      if (html.startsWith('<![CDATA[', i)) {
        const cdataEnd = html.indexOf(']]>', i + 9);
        if (cdataEnd !== -1) {
          const body = html.slice(i + 9, cdataEnd);
          if (!body.includes('<') && !body.includes('>')) {
            out += html.slice(i, cdataEnd + 3);
            i = cdataEnd + 3;
            continue;
          }
        }
        // Unconditionally neutralize `<![CDATA[` whenever it is unterminated or contains `<` or `>`,
        // eliminating all HTML bogus-comment vs foreign-CDATA parser differentials (including
        // cross-boundary tails like `<meta x="]]>" http-equiv="refresh">`).
        out += ' ';
        changed = true;
        i += 9;
        continue;
      }
      const gt = html.indexOf('>', i + 2);
      const end = gt === -1 ? len : gt + 1;
      out += html.slice(i, end);
      i = end;
      continue;
    }

    // Bogus comment `<?...>`
    if (next === '?') {
      const gt = html.indexOf('>', i + 2);
      const end = gt === -1 ? len : gt + 1;
      out += html.slice(i, end);
      i = end;
      continue;
    }

    // End tag or bogus comment `</...`
    if (next === '/') {
      if (i + 2 < len && isAsciiAlphaCode(html.charCodeAt(i + 2))) {
        const tag = parseHtmlTag(html, i);
        if (tag.tagName === 'base') {
          out += ' ';
          changed = true;
          i = tag.end;
          continue;
        }
        popForeignOnEndTag(stack, tag.tagName);
        out += html.slice(i, tag.end);
        i = tag.end;
        continue;
      }
      const gt = html.indexOf('>', i + 2);
      const end = gt === -1 ? len : gt + 1;
      out += html.slice(i, end);
      i = end;
      continue;
    }

    // Start tag `<[A-Za-z]...`
    if (isAsciiAlphaCode(next.charCodeAt(0))) {
      const tag = parseHtmlTag(html, i);
      if (tag.tagName === 'base') {
        out += ' ';
        changed = true;
        i = tag.end;
        continue;
      }
      if (tag.tagName === 'meta' && getMetaHttpEquivValue(tag.attrs) !== null) {
        // Stripped tag is removed from output; never pop foreign stack for a removed tag.
        out += ' ';
        changed = true;
        i = tag.end;
        continue;
      }

      out += html.slice(i, tag.end);
      i = tag.end;

      let inHtmlMode = shouldProcessStartTagInHtmlMode(stack, tag.tagName);

      if (!inHtmlMode) {
        if (isForeignBreakoutStartTag(tag)) {
          while (stack.length > 0) {
            const top = stack[stack.length - 1]!;
            if (top.ns === 'html' || top.isHtmlIntegrationPoint || top.isMathMlTextIntegrationPoint) {
              break;
            }
            stack.pop();
          }
          inHtmlMode = true;
        } else {
          const top = stack[stack.length - 1]!;
          if (!tag.selfClosing) {
            pushOpenElement(stack, {
              ns: top.ns,
              tagName: tag.tagName,
              isHtmlIntegrationPoint:
                (top.ns === 'svg' && SVG_HTML_INTEGRATION_POINTS.has(tag.tagName))
                || (top.ns === 'math' && tag.tagName === 'annotation-xml' && isHtmlAnnotationXml(tag.attrs)),
              isMathMlTextIntegrationPoint:
                top.ns === 'math' && MATHML_TEXT_INTEGRATION_POINTS.has(tag.tagName),
            });
          }
          continue;
        }
      }

      // HTML mode processing
      if (tag.tagName === 'svg' || tag.tagName === 'math') {
        if (!tag.selfClosing && !isInsideSelectOrFrameset(stack)) {
          pushOpenElement(stack, {
            ns: tag.tagName,
            tagName: tag.tagName,
            isHtmlIntegrationPoint: false,
            isMathMlTextIntegrationPoint: false,
          });
        }
        continue;
      }

      if (isInsideSelect(stack)) {
        if (tag.tagName === 'select') {
          popHtmlTagFromStack(stack, stack.length - 1, 'select');
          continue;
        }
        if (tag.tagName === 'input' || tag.tagName === 'keygen' || tag.tagName === 'textarea') {
          popHtmlTagFromStack(stack, stack.length - 1, 'select');
        }
      }

      if (tag.tagName === 'script') {
        const res = scanScriptDataEnd(html, i);
        if (hasOpenForeignAncestor(stack)) {
          const inner = html.slice(i, res.contentEnd);
          const innerStripped = stripUnsafeTagsOnce(inner, depth + 1);
          if (innerStripped.changed) changed = true;
          out += innerStripped.output;
          out += html.slice(res.contentEnd, res.end);
        } else {
          out += html.slice(i, res.end);
        }
        i = res.end;
        continue;
      }

      if (
        RAWTEXT_ELEMENTS.has(tag.tagName)
        || RCDATA_ELEMENTS.has(tag.tagName)
        || tag.tagName === 'noscript'
      ) {
        // Always scan to the HTML5 RAWTEXT/RCDATA close tag so an unclosed quote inside the body
        // cannot swallow following HTML, AND always recursively strip `<base>` / `<meta http-equiv>`
        // inside the raw body so no foreign-content/integration-point differential can ever leave
        // forbidden tags intact.
        const res = scanRawTextEnd(html, i, tag.tagName);
        const inner = html.slice(i, res.contentEnd);
        const innerStripped = stripUnsafeTagsOnce(inner, depth + 1);
        if (innerStripped.changed) changed = true;
        out += innerStripped.output;
        out += html.slice(res.contentEnd, res.end);
        i = res.end;
        continue;
      }

      if (!HTML_VOID_ELEMENTS.has(tag.tagName)) {
        pushOpenElement(stack, {
          ns: 'html',
          tagName: tag.tagName,
          isHtmlIntegrationPoint: false,
          isMathMlTextIntegrationPoint: false,
        });
      }
      continue;
    }

    // Literal `<` not followed by tag/comment starter
    out += '<';
    i += 1;
  }

  return { output: out, changed };
}

function stripUnsafeSandboxedTags(html: string, maxPasses = MAX_STRIP_PASSES): string {
  const limit = Math.min(MAX_STRIP_PASSES, Math.max(1, Math.floor(maxPasses)));
  let current = html;
  for (let pass = 0; pass < limit; pass += 1) {
    const next = stripUnsafeTagsOnce(current);
    current = next.output;
    if (!next.changed) return current;
  }
  throw new SandboxedHtmlHardeningError();
}

export function buildNavigationRevokeBeaconTag(token: string): string {
  if (!SAFE_REVOKE_TOKEN_RE.test(token)) {
    throw new SandboxedHtmlHardeningError('Invalid navigation revocation token');
  }
  const tokJson = JSON.stringify(token);
  return (
    `<script>(function(){try{`
    + `var blk=function(){throw new DOMException("Blocked in sandboxed frame","SecurityError");};`
    + `var def={value:blk,writable:false,configurable:false};`
    + `var ks=["open","write","writeln"];`
    + `for(var i=0;i<ks.length;i++){`
    + `try{if(typeof Document!=="undefined"&&Document.prototype)Object.defineProperty(Document.prototype,ks[i],def);}catch(_e){}`
    + `try{if(typeof HTMLDocument!=="undefined"&&HTMLDocument.prototype&&HTMLDocument.prototype!==Document.prototype)Object.defineProperty(HTMLDocument.prototype,ks[i],def);}catch(_e){}`
    + `try{if(typeof document!=="undefined"&&document)Object.defineProperty(document,ks[i],def);}catch(_e){}`
    + `}`
    + `var par=window.parent,p=par&&par.postMessage?par.postMessage.bind(par):null;`
    + `var m=Object.freeze({__gvMcpFrameUnloading:${tokJson}}),s=false;`
    + `function r(){if(s||!p)return;s=true;try{p(m,"*");}catch(_e){}}`
    + `window.addEventListener("pagehide",r,true);`
    + `window.addEventListener("beforeunload",r,true);`
    + `if(p&&typeof MessageChannel==="function"){`
    + `var c=new MessageChannel(),pp=c.port1.postMessage.bind(c.port1);`
    + `c.port1.onmessage=function(e){try{if(e&&e.data&&typeof e.data.__gvMcpAlivePing==="string")pp({__gvMcpAlivePong:e.data.__gvMcpAlivePing});}catch(err){}};`
    + `if(c.port1.start)c.port1.start();`
    + `p({__gvMcpAlivePort:${tokJson}},"*",[c.port2]);`
    + `}`
    + `}catch(_e){}})();</script>`
  );
}

export function buildSandboxedSrcDocCsp(options?: {
  readonly allowForms?: boolean | undefined;
  readonly allowInlineScripts?: boolean | undefined;
}): string {
  const allowInlineScripts = options?.allowInlineScripts !== false;
  const formAction = options?.allowForms === true ? "form-action 'self'" : "form-action 'none'";
  const directives: string[] = [
    "default-src 'none'",
    ...(allowInlineScripts ? ["script-src 'unsafe-inline'"] : []),
    "style-src 'unsafe-inline'",
    'img-src data:',
    "connect-src 'none'",
    "frame-src 'none'",
    formAction,
    "base-uri 'none'",
  ];
  return directives.join('; ');
}

/**
 * Enforce the client-side byte cap, strip all untrusted `<base>` / `</base>` tags and all
 * `<meta http-equiv=...>` tags via a deterministic HTML5-compliant scanner, and unconditionally
 * prepend the authoritative strict CSP `<meta>` tag at index 0 (preserving only an optional
 * leading UTF-8 BOM and at most one strict leading `<!doctype...>`).
 */
export function hardenSandboxedSrcDocHtml(
  rawHtml: string,
  options?: HardenSandboxedSrcDocOptions,
): string {
  const maxBytes = options?.maxBytes ?? MAX_SANDBOXED_HTML_BYTES;
  const byteLength = new TextEncoder().encode(rawHtml).byteLength;
  if (byteLength > maxBytes) {
    throw new SandboxedHtmlTooLargeError(byteLength, maxBytes);
  }

  const withoutBom = rawHtml.startsWith('\uFEFF') ? rawHtml.slice(1) : rawHtml;
  const doctypeMatch = LEADING_DOCTYPE_RE.exec(withoutBom);
  const doctype = doctypeMatch?.[1] ?? '';
  const bodyHtml = doctypeMatch ? withoutBom.slice(doctypeMatch[0].length) : withoutBom;

  const stripped = stripUnsafeSandboxedTags(bodyHtml, options?.maxStripPasses);

  const csp = buildSandboxedSrcDocCsp({
    allowForms: options?.allowForms,
    allowInlineScripts: options?.allowInlineScripts,
  });
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const revokeBeacon = options?.navigationRevokeToken !== undefined && options?.allowInlineScripts !== false
    ? buildNavigationRevokeBeaconTag(options.navigationRevokeToken)
    : '';

  return `${doctype}${cspMetaTag}${revokeBeacon}${stripped}`;
}
