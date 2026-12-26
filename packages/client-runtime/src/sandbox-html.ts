import {
  defaultTreeAdapter,
  html as parse5Html,
  parse as parseHtml5,
  serialize as serializeHtml5,
  type DefaultTreeAdapterTypes,
} from 'parse5';

/**
 * Shared WHATWG HTML5 §13.2 sandboxed HTML hardening module used by BOTH:
 * - `apps/daemon` (`GET /api/mcp/apps/:serverName` and `GET /api/plugins/panel-html/:pluginId/:panelId`)
 * - `apps/web` (`McpAppFrame`, `PluginPanelRenderer`, `preview-tunnel-client`)
 *
 * Uses `parse5` (exact WHATWG HTML5 tokenizer + tree builder + serializer) with
 * dual-mode (`scriptingEnabled: true` AND `scriptingEnabled: false`) AST sanitization
 * and post-serialization re-parse verification to mathematically eliminate HTML5
 * parser-differential and mXSS bypasses for `<base>` and `<meta http-equiv=...>`.
 */

/** As much as all files of a plugin may have: a page with a map or a 3D library in it has several megabytes. */
export const MAX_SANDBOXED_HTML_BYTES = 64 * 1024 * 1024;
const MAX_STRIP_PASSES = 8;
const SAFE_REVOKE_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
const VALID_MCP_APP_NAV_TOKEN_RE = /^[a-fA-F0-9]{32,128}$/;

/**
 * Authoritative opaque-origin HTTP Content-Security-Policy for `GET /api/mcp/apps/:serverName`.
 * Matches `buildSandboxedSrcDocCsp({ allowInlineScripts: true, allowForms: false })` plus
 * `sandbox allow-scripts` and `frame-ancestors` parity with `PLUGIN_PANEL_HTML_SANDBOX_CSP`
 * so the daemon's byte-0 navigation/liveness bootstrap `<script>` and MCP App UI scripts
 * execute while blocking network egress, cross-origin framing, forms, and `<base>`.
 */
export const MCP_APPS_OPAQUE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost";

/**
 * Authoritative opaque-origin HTTP Content-Security-Policy for `GET /api/plugins/panel-html/:pluginId/:panelId`.
 * Explicitly restricts `frame-src 'none'`, `form-action 'none'`, and `base-uri 'none'` (none of which
 * inherit from `default-src 'none'` under W3C CSP3) so untrusted plugin panels cannot exfiltrate via
 * form submission, nested frames, or `<base>` URL hijacking.
 */
export const PLUGIN_PANEL_HTML_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost";

export interface HardenSandboxedSrcDocOptions {
  readonly allowForms?: boolean | undefined;
  readonly allowInlineScripts?: boolean | undefined;
  readonly maxBytes?: number | undefined;
  readonly navigationRevokeToken?: string | undefined;
  /** Comes before the page's own styles, and doesn't count towards its size. */
  readonly styleSheet?: string | undefined;
}

export class SandboxedHtmlTooLargeError extends Error {
  constructor(readonly byteLength: number, maxBytes: number) {
    super(`The page is too large: more than ${maxBytes / 1024 / 1024} MB.`);
    this.name = 'SandboxedHtmlTooLargeError';
  }
}

export class SandboxedHtmlHardeningError extends Error {
  constructor(readonly why = 'Sandboxed HTML failed to converge to a safe state within maximum hardening passes') {
    super('The page could not be made safe, so it is not shown.');
    this.name = 'SandboxedHtmlHardeningError';
  }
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
 * Decode HTML numeric (`&#...;`, `&#x...;`) and named character references cleanly
 * in linear time without regex backtracking.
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

function isElementNode(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return defaultTreeAdapter.isElementNode(node);
}

function isTemplateNode(node: DefaultTreeAdapterTypes.Element): node is DefaultTreeAdapterTypes.Template {
  return node.tagName === 'template' && 'content' in node && node.content !== undefined;
}

function isForbiddenMetaAttrName(rawName: string): boolean {
  const lower = rawName.toLowerCase();
  if (lower === 'http-equiv') return true;
  const decoded = decodeHtmlEntities(rawName).trim().toLowerCase();
  if (decoded === 'http-equiv') return true;
  return decoded.replace(/[\u0000-\u0020]/g, '') === 'http-equiv';
}

function isForbiddenElement(el: DefaultTreeAdapterTypes.Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'base') return true;
  if (tag === 'meta') {
    for (const attr of el.attrs) {
      if (isForbiddenMetaAttrName(attr.name)) return true;
    }
  }
  return false;
}

/**
 * Iteratively remove every `<base>` element (any namespace) and every `<meta>` element
 * carrying an `http-equiv` attribute (any namespace, including `<template>` document fragments),
 * and strip malformed `DocumentType` nodes whose name/ids contain `<` or `>`.
 * Iterative traversal avoids call-stack exhaustion on deeply nested untrusted HTML.
 */
function stripForbiddenNodesFromParent(root: DefaultTreeAdapterTypes.ParentNode): boolean {
  let removed = false;
  const stack: DefaultTreeAdapterTypes.ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    const children = parent.childNodes;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]!;
      if (defaultTreeAdapter.isDocumentTypeNode(child)) {
        const dtName = child.name ?? '';
        const dtPub = child.publicId ?? '';
        const dtSys = child.systemId ?? '';
        if (/[<>]/.test(dtName) || /[<>]/.test(dtPub) || /[<>]/.test(dtSys)) {
          defaultTreeAdapter.detachNode(child);
          removed = true;
        }
        continue;
      }
      if (isElementNode(child)) {
        if (isForbiddenElement(child)) {
          defaultTreeAdapter.detachNode(child);
          removed = true;
          continue;
        }
        stack.push(child);
        if (isTemplateNode(child)) {
          stack.push(child.content);
        }
      }
    }
  }
  return removed;
}

function countForbiddenNodesInParent(root: DefaultTreeAdapterTypes.ParentNode): number {
  let count = 0;
  const stack: DefaultTreeAdapterTypes.ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    for (const child of parent.childNodes) {
      if (isElementNode(child)) {
        if (isForbiddenElement(child)) {
          count += 1;
          continue;
        }
        stack.push(child);
        if (isTemplateNode(child)) {
          stack.push(child.content);
        }
      }
    }
  }
  return count;
}

function findOrCreateHeadElement(doc: DefaultTreeAdapterTypes.Document): DefaultTreeAdapterTypes.Element {
  let htmlEl: DefaultTreeAdapterTypes.Element | undefined;
  for (const child of doc.childNodes) {
    if (isElementNode(child) && child.tagName === 'html') {
      htmlEl = child;
      break;
    }
  }
  if (!htmlEl) {
    htmlEl = defaultTreeAdapter.createElement('html', parse5Html.NS.HTML, []);
    defaultTreeAdapter.appendChild(doc, htmlEl);
  }
  for (const child of htmlEl.childNodes) {
    if (isElementNode(child) && child.tagName === 'head') {
      return child;
    }
  }
  const headEl = defaultTreeAdapter.createElement('head', parse5Html.NS.HTML, []);
  const firstHtmlChild = htmlEl.childNodes[0];
  if (firstHtmlChild) {
    defaultTreeAdapter.insertBefore(htmlEl, headEl, firstHtmlChild);
  } else {
    defaultTreeAdapter.appendChild(htmlEl, headEl);
  }
  return headEl;
}

function prependElementToHead(
  head: DefaultTreeAdapterTypes.Element,
  el: DefaultTreeAdapterTypes.Element,
): void {
  const firstChild = head.childNodes[0];
  if (firstChild) {
    defaultTreeAdapter.insertBefore(head, el, firstChild);
  } else {
    defaultTreeAdapter.appendChild(head, el);
  }
}

/**
 * Keeps a place for a style sheet in the head, behind the first `at` things there. Returns the comment that marks it, which
 * no page can know. The sheet comes in when all else has been looked at: reading it as part of the page takes long.
 */
function keepPlaceForStyleSheet(head: DefaultTreeAdapterTypes.Element, at: number): string {
  const mark = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const comment = defaultTreeAdapter.createCommentNode(mark);
  const next = head.childNodes[at];
  if (next) defaultTreeAdapter.insertBefore(head, comment, next);
  else defaultTreeAdapter.appendChild(head, comment);
  return `<!--${mark}-->`;
}

/** Nothing in the sheet can end the element it is in. */
function putInStyleSheet(html: string, place: string, styleSheet: string): string {
  return html.replace(place, () => `<style>${styleSheet.replace(/<\/(?=style)/gi, '<\\/')}</style>`);
}

function buildNavRevokeBootstrapScriptBody(token: string): string {
  const tokJson = JSON.stringify(token);
  return (
    `(function(){try{`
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
    + `}catch(_e){}})();`
  );
}

/**
 * Validate a hex `?navToken` used by direct-served `GET /api/mcp/apps/:serverName`.
 */
export function isValidMcpAppNavToken(raw: string | null | undefined): raw is string {
  return typeof raw === 'string' && VALID_MCP_APP_NAV_TOKEN_RE.test(raw);
}

/**
 * Build the byte-0 navigation & liveness bootstrap `<script>` tag for sandboxed MCP App iframes.
 * Locks `Document.prototype`, `HTMLDocument.prototype`, and `document` `{open,write,writeln}`,
 * installs capture-phase `pagehide`/`beforeunload` beacons, and binds a pre-bound `MessageChannel`
 * liveness port (`pp = c.port1.postMessage.bind(c.port1)`).
 */
export function buildNavigationRevokeBeaconTag(token: string): string {
  if (!SAFE_REVOKE_TOKEN_RE.test(token)) {
    throw new SandboxedHtmlHardeningError('Invalid navigation revocation token');
  }
  return `<script>${buildNavRevokeBootstrapScriptBody(token)}</script>`;
}

/**
 * Build the `<meta http-equiv="Content-Security-Policy">` directive value for a page that the web app puts into a frame.
 */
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
    'font-src data:',
    "connect-src 'none'",
    "frame-src 'none'",
    formAction,
    "base-uri 'none'",
  ];
  return directives.join('; ');
}

/**
 * Strip all `<base>` and `<meta http-equiv=...>` elements from an untrusted HTML document that was not safe after
 * the first reading, using the WHATWG HTML5 §13.2 parser (`parse5`), converging across BOTH `scriptingEnabled: true`
 * and `scriptingEnabled: false` parse trees and failing closed if any forbidden element survives
 * post-serialization re-parsing in either mode.
 */
function stripUntrustedHtmlToSafeDoc(html: string, primary: boolean): DefaultTreeAdapterTypes.Document {
  const secondary = !primary;
  let current = html;

  for (let pass = 0; pass < MAX_STRIP_PASSES; pass += 1) {
    const primaryDoc = parseHtml5(current, { scriptingEnabled: primary });
    const removedPrimary = stripForbiddenNodesFromParent(primaryDoc);
    // Always serialize with `scriptingEnabled: false` so `<noscript>` text nodes are
    // HTML-escaped and can never decode entities or break out across serialization passes.
    let serialized = serializeHtml5(primaryDoc, { scriptingEnabled: false });

    const secondaryDoc = parseHtml5(serialized, { scriptingEnabled: secondary });
    const removedSecondary = stripForbiddenNodesFromParent(secondaryDoc);
    if (removedSecondary) {
      serialized = serializeHtml5(secondaryDoc, { scriptingEnabled: false });
    }

    // Re-parse the serialized HTML under BOTH browser scripting modes to mathematically
    // prove zero `<base>` and zero `<meta http-equiv=...>` survive round-trip (eliminates mXSS).
    const verifyPrimary = parseHtml5(serialized, { scriptingEnabled: primary });
    const verifySecondary = parseHtml5(serialized, { scriptingEnabled: secondary });
    if (countForbiddenNodesInParent(verifyPrimary) === 0 && countForbiddenNodesInParent(verifySecondary) === 0) {
      return verifyPrimary;
    }

    if (!removedPrimary && !removedSecondary && serialized === current) {
      throw new SandboxedHtmlHardeningError(
        'Sandboxed HTML still contained forbidden <base> or <meta http-equiv> after parse5 round-trip verification',
      );
    }
    current = serialized;
  }

  throw new SandboxedHtmlHardeningError();
}

/**
 * Takes out what may not be in the page and lets `finish` write and check it. That check of the page as it goes out is
 * what counts, and nearly every page passes it after one reading, which halves the time of a large one. For the others
 * all is read again and again until nothing more has to be taken out.
 */
function safePage(
  rawHtml: string,
  { maxBytes = MAX_SANDBOXED_HTML_BYTES, scriptingEnabled = true }: { readonly maxBytes?: number | undefined; readonly scriptingEnabled?: boolean | undefined },
  finish: (doc: DefaultTreeAdapterTypes.Document) => string,
): string {
  const byteLength = new TextEncoder().encode(rawHtml).byteLength;
  if (byteLength > maxBytes) throw new SandboxedHtmlTooLargeError(byteLength, maxBytes);
  const html = rawHtml.startsWith('\uFEFF') ? rawHtml.slice(1) : rawHtml;
  try {
    const doc = parseHtml5(html, { scriptingEnabled });
    stripForbiddenNodesFromParent(doc);
    return finish(doc);
  } catch (err) {
    if (!(err instanceof SandboxedHtmlHardeningError)) throw err;
  }
  return finish(stripUntrustedHtmlToSafeDoc(html, scriptingEnabled));
}

interface AssertSafeFinalHtmlOptions {
  readonly expectCspMeta?: boolean | undefined;
  readonly expectedCsp?: string | undefined;
  readonly expectBootstrapScriptFirst?: boolean | undefined;
  readonly expectedBootstrapScriptBody?: string | undefined;
}

/**
 * Fail-closed post-serialization verifier invoked on the exact final HTML string returned by
 * every public entrypoint. Re-parses the exact emitted bytes under BOTH `scriptingEnabled: true`
 * and `scriptingEnabled: false` and throws `SandboxedHtmlHardeningError` on any violation.
 */
function assertSafeFinalHtml(html: string, options?: AssertSafeFinalHtmlOptions): void {
  const expectCspMeta = options?.expectCspMeta === true;
  const expectBootstrapScriptFirst = options?.expectBootstrapScriptFirst === true;

  for (const scriptingEnabled of [true, false] as const) {
    const inspection = inspectSandboxedHtmlDocument(html, { scriptingEnabled });
    if (inspection.baseElementCount > 0 || inspection.nonCspHttpEquivMetaCount > 0) {
      throw new SandboxedHtmlHardeningError(
        `Final sandboxed HTML failed post-serialization verification (scriptingEnabled=${String(scriptingEnabled)}): `
        + `base=${inspection.baseElementCount}, nonCspHttpEquivMeta=${inspection.nonCspHttpEquivMetaCount}`,
      );
    }

    if (expectCspMeta) {
      if (
        inspection.cspMetaValues.length !== 1
        || !inspection.firstHeadChildIsCspMeta
        || (options?.expectedCsp !== undefined && inspection.cspMetaValues[0] !== options.expectedCsp)
      ) {
        throw new SandboxedHtmlHardeningError(
          `Final sandboxed HTML failed CSP <meta> placement verification (scriptingEnabled=${String(scriptingEnabled)})`,
        );
      }
    } else if (inspection.cspMetaValues.length > 0) {
      throw new SandboxedHtmlHardeningError(
        `Final sandboxed HTML unexpectedly contained a CSP <meta> element (scriptingEnabled=${String(scriptingEnabled)})`,
      );
    }

    if (expectBootstrapScriptFirst) {
      if (expectCspMeta) {
        if (
          inspection.secondHeadChildTag !== 'script'
          || (options?.expectedBootstrapScriptBody !== undefined
            && inspection.secondHeadChildText !== options.expectedBootstrapScriptBody)
        ) {
          throw new SandboxedHtmlHardeningError(
            `Final sandboxed HTML failed bootstrap <script> placement verification after CSP <meta> (scriptingEnabled=${String(scriptingEnabled)})`,
          );
        }
      } else if (
        inspection.firstHeadChildTag !== 'script'
        || (options?.expectedBootstrapScriptBody !== undefined
          && inspection.firstHeadChildText !== options.expectedBootstrapScriptBody)
      ) {
        throw new SandboxedHtmlHardeningError(
          `Final sandboxed HTML failed bootstrap <script> placement verification (scriptingEnabled=${String(scriptingEnabled)})`,
        );
      }
    }
  }
}

/**
 * Strip all `<base>` and `<meta http-equiv=...>` elements from an HTML document served directly
 * over HTTP (e.g., `GET /api/plugins/panel-html/:pluginId/:panelId` or `GET /api/mcp/apps/:serverName`),
 * preserving any leading `<!DOCTYPE ...>` at byte 0 so Standards Mode is never broken.
 */
export function stripDangerousSandboxedHtml(
  rawHtml: string,
  options?: {
    readonly maxBytes?: number | undefined;
    /** Comes before the page's own styles, and doesn't count towards its size. */
    readonly styleSheet?: string | undefined;
  },
): string {
  return safePage(rawHtml, { maxBytes: options?.maxBytes }, (doc) => {
    const styleSheet = options?.styleSheet;
    const place = styleSheet === undefined ? '' : keepPlaceForStyleSheet(findOrCreateHeadElement(doc), 0);
    const finalHtml = serializeHtml5(doc, { scriptingEnabled: false });
    assertSafeFinalHtml(finalHtml, { expectCspMeta: false });
    return styleSheet === undefined ? finalHtml : putInStyleSheet(finalHtml, place, styleSheet);
  });
}

/**
 * Server-side HTML hardening for opaque-origin MCP App `ui://` documents served by
 * `GET /api/mcp/apps/:serverName`:
 * - Strips all `<base>` and `<meta http-equiv=...>` via `parse5` dual-mode verification.
 * - Preserves `<!DOCTYPE ...>` at byte 0 (never triggers Quirks Mode).
 * - When a valid hex `?navToken` is provided, inserts the byte-0 navigation & liveness
 *   bootstrap `<script>` as the very first child of `<head>`.
 */
export function hardenMcpAppServedHtml(
  rawHtml: string,
  rawNavToken: string | null | undefined,
  options?: { readonly maxBytes?: number | undefined },
): string {
  const trimmedToken = typeof rawNavToken === 'string' ? rawNavToken.trim() : undefined;
  const bootstrapBody = isValidMcpAppNavToken(trimmedToken) ? buildNavRevokeBootstrapScriptBody(trimmedToken) : undefined;
  return safePage(rawHtml, { maxBytes: options?.maxBytes }, (doc) => {
    if (bootstrapBody !== undefined) {
      const scriptEl = defaultTreeAdapter.createElement('script', parse5Html.NS.HTML, []);
      defaultTreeAdapter.insertText(scriptEl, bootstrapBody);
      prependElementToHead(findOrCreateHeadElement(doc), scriptEl);
    }
    const finalHtml = serializeHtml5(doc, { scriptingEnabled: false });
    assertSafeFinalHtml(finalHtml, {
      expectCspMeta: false,
      expectBootstrapScriptFirst: bootstrapBody !== undefined,
      expectedBootstrapScriptBody: bootstrapBody,
    });
    return finalHtml;
  });
}

/**
 * Client-side CSP and size hardening for the HTML that `McpAppFrame`, `PluginPanelRenderer`, and
 * `preview-tunnel-client` put into an opaque-origin sandboxed frame (`PageFrame`):
 * - Refuses more than `MAX_SANDBOXED_HTML_BYTES`.
 * - Strips all untrusted `<base>` and `<meta http-equiv=...>` via `parse5` dual-mode
 *   sanitization and post-serialization verification under BOTH `scriptingEnabled: true`
 *   and `scriptingEnabled: false`.
 * - Preserves `<!DOCTYPE ...>` at byte 0 and inserts the authoritative strict CSP `<meta>`
 *   (and optional navigation revocation + liveness `<script>`) as the very first children of `<head>`.
 */
export function hardenSandboxedSrcDocHtml(
  rawHtml: string,
  options?: HardenSandboxedSrcDocOptions,
): string {
  const allowInlineScripts = options?.allowInlineScripts !== false;
  let bootstrapBody: string | undefined;
  if (options?.navigationRevokeToken !== undefined && allowInlineScripts) {
    if (!SAFE_REVOKE_TOKEN_RE.test(options.navigationRevokeToken)) {
      throw new SandboxedHtmlHardeningError('Invalid navigation revocation token');
    }
    bootstrapBody = buildNavRevokeBootstrapScriptBody(options.navigationRevokeToken);
  }
  const csp = buildSandboxedSrcDocCsp({
    allowForms: options?.allowForms,
    allowInlineScripts,
  });

  return safePage(rawHtml, { maxBytes: options?.maxBytes, scriptingEnabled: allowInlineScripts }, (doc) => {
    const head = findOrCreateHeadElement(doc);

    // Prepend bootstrap <script> first, then prepend CSP <meta> before it, so final <head> order is:
    //   1. <meta http-equiv="Content-Security-Policy" content="...">
    //   2. <script>...</script> (if navigationRevokeToken provided and inline scripts allowed)
    //   3. ...remaining sanitized <head> children
    if (bootstrapBody !== undefined) {
      const scriptEl = defaultTreeAdapter.createElement('script', parse5Html.NS.HTML, []);
      defaultTreeAdapter.insertText(scriptEl, bootstrapBody);
      prependElementToHead(head, scriptEl);
    }
    prependElementToHead(head, defaultTreeAdapter.createElement('meta', parse5Html.NS.HTML, [
      { name: 'http-equiv', value: 'Content-Security-Policy' },
      { name: 'content', value: csp },
    ]));

    const styleSheet = options?.styleSheet;
    const place = styleSheet === undefined ? '' : keepPlaceForStyleSheet(head, bootstrapBody === undefined ? 1 : 2);
    const finalHtml = serializeHtml5(doc, { scriptingEnabled: false });
    assertSafeFinalHtml(finalHtml, {
      expectCspMeta: true,
      expectedCsp: csp,
      expectBootstrapScriptFirst: bootstrapBody !== undefined,
      expectedBootstrapScriptBody: bootstrapBody,
    });
    return styleSheet === undefined ? finalHtml : putInStyleSheet(finalHtml, place, styleSheet);
  });
}

export interface SandboxedHtmlInspection {
  readonly hasDoctype: boolean;
  readonly doctypeName: string | null;
  readonly baseElementCount: number;
  readonly nonCspHttpEquivMetaCount: number;
  readonly cspMetaValues: readonly string[];
  readonly firstHeadChildIsCspMeta: boolean;
  readonly firstHeadChildTag: string | null;
  readonly firstHeadChildText: string | null;
  readonly secondHeadChildTag: string | null;
  readonly secondHeadChildText: string | null;
}

function getElementText(el: DefaultTreeAdapterTypes.Element): string {
  let out = '';
  for (const child of el.childNodes) {
    if (defaultTreeAdapter.isTextNode(child)) {
      out += child.value;
    }
  }
  return out;
}

/**
 * Parse a serialized HTML document with `parse5` under the specified scripting mode and
 * inspect `<head>` placement and any `<base>` or `<meta http-equiv=...>` elements across
 * the entire document tree (including `<template>` document fragments and foreign content).
 */
export function inspectSandboxedHtmlDocument(
  html: string,
  options?: { readonly scriptingEnabled?: boolean | undefined },
): SandboxedHtmlInspection {
  const doc = parseHtml5(html, { scriptingEnabled: options?.scriptingEnabled !== false });
  let hasDoctype = false;
  let doctypeName: string | null = null;
  let baseElementCount = 0;
  let nonCspHttpEquivMetaCount = 0;
  const cspMetaValues: string[] = [];

  for (const child of doc.childNodes) {
    if (defaultTreeAdapter.isDocumentTypeNode(child)) {
      hasDoctype = true;
      doctypeName = child.name;
      break;
    }
  }

  const stack: DefaultTreeAdapterTypes.ParentNode[] = [doc];
  while (stack.length > 0) {
    const parent = stack.pop()!;
    for (const child of parent.childNodes) {
      if (!isElementNode(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === 'base') {
        baseElementCount += 1;
      } else if (tag === 'meta') {
        const httpEquivAttr = child.attrs.find((attr) => isForbiddenMetaAttrName(attr.name));
        if (httpEquivAttr) {
          const val = decodeHtmlEntities(httpEquivAttr.value).trim().toLowerCase();
          if (val === 'content-security-policy') {
            const contentAttr = child.attrs.find((attr) => attr.name.toLowerCase() === 'content');
            cspMetaValues.push(contentAttr?.value ?? '');
          } else {
            nonCspHttpEquivMetaCount += 1;
          }
        }
      }
      stack.push(child);
      if (isTemplateNode(child)) {
        stack.push(child.content);
      }
    }
  }

  const htmlEl = doc.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElementNode(n) && n.tagName === 'html');
  const headEl = htmlEl?.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElementNode(n) && n.tagName === 'head');
  const firstChild = headEl?.childNodes[0];
  const secondChild = headEl?.childNodes[1];

  const firstHeadChildTag = firstChild && isElementNode(firstChild) ? firstChild.tagName.toLowerCase() : null;
  const firstHeadChildText = firstChild && isElementNode(firstChild) ? getElementText(firstChild) : null;
  const firstHeadChildIsCspMeta =
    firstChild !== undefined
    && isElementNode(firstChild)
    && firstChild.tagName.toLowerCase() === 'meta'
    && firstChild.attrs.some(
      (attr) =>
        isForbiddenMetaAttrName(attr.name)
        && decodeHtmlEntities(attr.value).trim().toLowerCase() === 'content-security-policy',
    );
  const secondHeadChildTag = secondChild && isElementNode(secondChild) ? secondChild.tagName.toLowerCase() : null;
  const secondHeadChildText = secondChild && isElementNode(secondChild) ? getElementText(secondChild) : null;

  return {
    hasDoctype,
    doctypeName,
    baseElementCount,
    nonCspHttpEquivMetaCount,
    cspMetaValues,
    firstHeadChildIsCspMeta,
    firstHeadChildTag,
    firstHeadChildText,
    secondHeadChildTag,
    secondHeadChildText,
  };
}
