/**
 * Server-side HTML hardening for opaque-origin MCP App `ui://` documents served by
 * `GET /api/mcp/apps/:serverName`:
 * - Strips `<base>` / `</base>` and `<meta http-equiv=...>` tags iteratively until fixed point
 *   using a linear-time quote-aware scanner (preventing `<meta http-equiv="refresh">` or `<base>`
 *   URL hijacking and nested tag reconstruction).
 * - When a valid hex `?navToken` is provided, prepends the byte-0 navigation & liveness bootstrap
 *   `<script>` that locks `document.{open,write,writeln}`, reports `pagehide`/`beforeunload`, and
 *   transfers a `MessageChannel` liveness port to `window.parent`.
 */

const VALID_MCP_APP_NAV_TOKEN_RE = /^[a-fA-F0-9]{32,128}$/;
const MAX_STRIP_PASSES = 8;

function isAsciiWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2d
  );
}

function scanTagEnd(html: string, start: number): number {
  const len = html.length;
  let i = start + 1;
  let quote: '"' | "'" | null = null;
  while (i < len) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '>') return i + 1;
    i += 1;
  }
  return len;
}

function hasHttpEquivAttr(tagBody: string): boolean {
  const len = tagBody.length;
  let i = 0;
  while (i < len) {
    while (i < len && (isAsciiWs(tagBody[i]!) || tagBody[i] === '/')) i += 1;
    if (i >= len || tagBody[i] === '>') break;
    const nameStart = i;
    while (
      i < len
      && !isAsciiWs(tagBody[i]!)
      && tagBody[i] !== '='
      && tagBody[i] !== '/'
      && tagBody[i] !== '>'
    ) {
      i += 1;
    }
    const attrName = tagBody.slice(nameStart, i).toLowerCase();
    if (attrName === 'http-equiv') return true;
    while (i < len && isAsciiWs(tagBody[i]!)) i += 1;
    if (i < len && tagBody[i] === '=') {
      i += 1;
      while (i < len && isAsciiWs(tagBody[i]!)) i += 1;
      if (i < len && (tagBody[i] === '"' || tagBody[i] === "'")) {
        const q = tagBody[i]!;
        i += 1;
        while (i < len && tagBody[i] !== q) i += 1;
        if (i < len && tagBody[i] === q) i += 1;
      } else {
        while (i < len && !isAsciiWs(tagBody[i]!) && tagBody[i] !== '>') i += 1;
      }
    }
  }
  return false;
}

function stripDangerousTagsOnce(html: string): { readonly output: string; readonly changed: boolean } {
  const len = html.length;
  let out = '';
  let i = 0;
  let changed = false;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    let pos = lt + 1;
    const isEnd = pos < len && html[pos] === '/';
    if (isEnd) pos += 1;
    const nameStart = pos;
    while (pos < len && isTagNameChar(html.charCodeAt(pos))) pos += 1;
    const tagName = html.slice(nameStart, pos).toLowerCase();
    const afterName = pos < len ? html[pos]! : '';
    const validBoundary =
      tagName.length > 0
      && (pos >= len || isAsciiWs(afterName) || afterName === '>' || afterName === '/');

    if (validBoundary && (tagName === 'base' || (!isEnd && tagName === 'meta'))) {
      const end = scanTagEnd(html, lt);
      if (tagName === 'base' || hasHttpEquivAttr(html.slice(pos, end))) {
        changed = true;
        i = end;
        continue;
      }
    }
    out += '<';
    i = lt + 1;
  }
  return { output: out, changed };
}

export function stripDangerousMcpAppHtmlTags(html: string): string {
  let current = html.startsWith('\uFEFF') ? html.slice(1) : html;
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const next = stripDangerousTagsOnce(current);
    current = next.output;
    if (!next.changed) return current;
  }
  // Fail closed if nested reconstruction does not converge within bounded passes.
  return current.replace(/<\/?base\b/gi, '&lt;base').replace(/<meta\b/gi, '&lt;meta');
}

export function isValidMcpAppNavToken(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && VALID_MCP_APP_NAV_TOKEN_RE.test(raw);
}

export function buildMcpAppNavBootstrapScript(navToken: string): string {
  if (!isValidMcpAppNavToken(navToken)) return '';
  const tok = JSON.stringify(navToken);
  return `<script>(function(){try{var b=function(){throw new DOMException('Blocked in sandboxed frame','SecurityError');},d={value:b,writable:false,configurable:false},k=['open','write','writeln'],i,n;for(i=0;i<k.length;i++){n=k[i];try{Object.defineProperty(Document.prototype,n,d);}catch(e){}try{Object.defineProperty(document,n,d);}catch(e){}}var p=window.parent.postMessage.bind(window.parent),t=${tok},s=0,r=function(){if(s)return;s=1;try{p({__gvMcpFrameUnloading:t},'*');}catch(e){}};window.addEventListener('pagehide',r,true);window.addEventListener('beforeunload',r,true);var c=new MessageChannel();c.port1.onmessage=function(e){try{if(e&&e.data&&typeof e.data.__gvMcpAlivePing==='string')c.port1.postMessage({__gvMcpAlivePong:e.data.__gvMcpAlivePing});}catch(err){}};c.port1.start&&c.port1.start();try{p({__gvMcpAlivePort:t},'*',[c.port2]);}catch(e){}}catch(e){}})();</script>`;
}

export function hardenMcpAppServedHtml(rawHtml: string, rawNavToken: string | null | undefined): string {
  const stripped = stripDangerousMcpAppHtmlTags(rawHtml);
  const trimmedToken = typeof rawNavToken === 'string' ? rawNavToken.trim() : undefined;
  const bootstrap = isValidMcpAppNavToken(trimmedToken)
    ? buildMcpAppNavBootstrapScript(trimmedToken)
    : '';
  return `${bootstrap}${stripped}`;
}
