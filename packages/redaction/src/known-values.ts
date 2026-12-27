import { applySpans, mergeSpans, type RedactionSpan } from './spans.ts';

/** Stands among known values in front of a server whose name may be read. It is in no text, so by itself it hides nothing. */
const READABLE = '\0readable:';
/** `https://`, `user:password@`, `git.example.com:8443` and `/path?query#fragment`, or only the name of a computer. */
const ADDRESS_RE = /^((?:[a-z][a-z0-9+.-]*:\/\/)?)((?:[^\s/?#]*@)?)([^\s/?#@]+)((?:[/?#]\S*)?)$/i;

interface AddressParts {
  /** The name of the server as it is written, with the scheme and the port. */
  readonly server: string;
  readonly scheme: string;
  readonly login: string;
  readonly host: string;
  readonly rest: string;
}

function partsOf(address: string): AddressParts | undefined {
  const found = ADDRESS_RE.exec(address);
  if (!found) return undefined;
  const [, scheme = '', login = '', host = '', rest = ''] = found;
  return { server: scheme + host, scheme, login, host, rest };
}

/** An address of which only the name of the server may be read, for a list of known values. */
export function readableAddress(address: string): string[] {
  const asWritten = address.trim();
  // As a failed request says it: `HTTPS://Git.Example.com` is `https://git.example.com/` there.
  const asRequested = asWritten.includes('://') && URL.canParse(asWritten) ? new URL(asWritten).href : asWritten;
  return [asWritten, asRequested].flatMap((text) => {
    const parts = partsOf(text);
    if (!parts) return [text];
    const { server, scheme, login, host } = parts;
    // Paths are joined to it without the last slash.
    const rest = parts.rest.replace(/\/+$/, '');
    const isMore = rest.length > 1;
    return [READABLE + server, ...(isMore ? [server + rest] : []), ...(login ? [scheme + login + host + (isMore ? rest : '')] : [])];
  });
}

/** Which parts of a known value are hidden: all of it, or in the address of a readable server all but that. */
function hiddenIn(value: string, readable: ReadonlySet<string>): readonly { readonly from: number; readonly to: number }[] {
  const parts = readable.size > 0 ? partsOf(value) : undefined;
  if (!parts || !readable.has(parts.server)) return [{ from: 0, to: value.length }];
  const { scheme, login, host } = parts;
  const afterHost = scheme.length + login.length + host.length;
  return [
    ...(login ? [{ from: scheme.length, to: scheme.length + login.length - 1 }] : []),
    // The `/` stays, so that it still reads as an address.
    ...(value.length > afterHost + 1 ? [{ from: afterHost + 1, to: value.length }] : []),
  ];
}

export function findKnownValues(text: string, values: readonly string[]): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  const readable = new Set(values.flatMap((value) => (value.startsWith(READABLE) ? [value.slice(READABLE.length)] : [])));
  const known = [...new Set(values)].filter((s) => s.length >= 4 && !s.startsWith(READABLE)).sort((a, b) => b.length - a.length);
  for (const value of known) {
    let at = text.indexOf(value);
    if (at === -1) continue;
    const hidden = hiddenIn(value, readable);
    for (; at !== -1; at = text.indexOf(value, at + value.length)) {
      for (const { from, to } of hidden) spans.push({ start: at + from, end: at + to, replacement: '[REDACTED]', priority: 10 });
    }
  }
  return spans;
}

/**
 * Hides just the given values: for an answer of a service that may repeat the key GoodVibes itself
 * called it with, where everything else is the real text.
 */
export function redactKnownValues(text: string, values: readonly (string | undefined)[]): string {
  return applySpans(text, mergeSpans(text, findKnownValues(text, values.filter((v) => v !== undefined))));
}
