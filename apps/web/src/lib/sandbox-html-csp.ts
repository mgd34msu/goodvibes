/**
 * Client-side CSP and size hardening for opaque-origin sandboxed `<iframe srcDoc>` HTML
 * rendered by `McpAppFrame` and `PluginPanelRenderer`.
 *
 * Without an embedded `<meta http-equiv="Content-Security-Policy">`, a `srcDoc` iframe
 * inherits the parent WebUI's CSP (which allows `connect-src 'self' https: wss:` and
 * external media/images). Hardening ensures untrusted HTML rendered via `srcDoc` cannot
 * exfiltrate data, hijack relative URLs via `<base>`, or inject weaker CSP `<meta>` tags.
 */

export const MAX_SANDBOXED_HTML_BYTES = 2 * 1024 * 1024;

export interface HardenSandboxedSrcDocOptions {
  readonly allowForms?: boolean | undefined;
  readonly allowInlineScripts?: boolean | undefined;
  readonly maxBytes?: number | undefined;
}

export class SandboxedHtmlTooLargeError extends Error {
  constructor(byteLength: number, maxBytes: number) {
    super(`Sandboxed HTML exceeds safety cap (${byteLength} > ${maxBytes} bytes)`);
    this.name = 'SandboxedHtmlTooLargeError';
  }
}

const META_TAG_RE = /<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const META_CSP_HTTP_EQUIV_RE =
  /\bhttp-equiv\s*=\s*(?:"[^"]*content-security-policy[^"]*"|'[^']*content-security-policy[^']*'|content-security-policy(?:-report-only)?(?=\s|\/|>|$))/i;
const BASE_TAG_RE = /<\/?base\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

const LEADING_WS_OR_COMMENT_RE = /^(?:\s+|<!--[\s\S]*?-->)+/;
const DOCTYPE_RE = /^<!doctype\b[^>]*>/i;
const HTML_OPEN_RE = /^<html\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const HEAD_OPEN_RE = /^<head\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;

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

function advanceLeadingTrivia(html: string, start: number): number {
  const slice = html.slice(start);
  const match = LEADING_WS_OR_COMMENT_RE.exec(slice);
  return match ? start + match[0].length : start;
}

/**
 * Enforce the client-side byte cap, strip any untrusted `<meta http-equiv="content-security-policy">`
 * and `<base>` tags, and prepend the authoritative strict CSP `<meta>` tag as the very first
 * element inside `<head>` (or at the document prologue if no `<head>` exists).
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

  const stripped = rawHtml
    .replace(META_TAG_RE, (tag) => (META_CSP_HTTP_EQUIV_RE.test(tag) ? '' : tag))
    .replace(BASE_TAG_RE, '');

  const csp = buildSandboxedSrcDocCsp({
    allowForms: options?.allowForms,
    allowInlineScripts: options?.allowInlineScripts,
  });
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

  let cursor = advanceLeadingTrivia(stripped, 0);
  const doctypeMatch = DOCTYPE_RE.exec(stripped.slice(cursor));
  if (doctypeMatch) {
    cursor += doctypeMatch[0].length;
    cursor = advanceLeadingTrivia(stripped, cursor);
  }
  const htmlMatch = HTML_OPEN_RE.exec(stripped.slice(cursor));
  if (htmlMatch) {
    cursor += htmlMatch[0].length;
    cursor = advanceLeadingTrivia(stripped, cursor);
  }
  const headMatch = HEAD_OPEN_RE.exec(stripped.slice(cursor));
  if (headMatch) {
    const insertAt = cursor + headMatch[0].length;
    return `${stripped.slice(0, insertAt)}${cspMetaTag}${stripped.slice(insertAt)}`;
  }

  return `${stripped.slice(0, cursor)}${cspMetaTag}${stripped.slice(cursor)}`;
}
