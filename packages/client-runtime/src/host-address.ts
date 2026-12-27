export function isLoopbackHostName(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isPlaintextRemoteDaemonUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    return (proto === 'http:' || proto === 'ws:') && Boolean(parsed.hostname) && !isLoopbackHostName(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalize an `http://`, `https://`, `ws://`, or `wss://` daemon URL into canonical
 * WebSocket (`/ws`) and HTTP base URLs. Rejects embedded credentials, unsupported protocols,
 * and plaintext `http://` / `ws://` URLs targeting non-loopback hosts.
 */
export function normalizeDaemonWsUrl(
  rawUrl: string,
): { readonly wsUrl: string; readonly httpBaseUrl: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if ((proto === 'http:' || proto === 'ws:') && !isLoopbackHostName(parsed.hostname)) {
    return null;
  }
  const wsParsed = new URL(parsed.toString());
  if (wsParsed.protocol === 'http:') wsParsed.protocol = 'ws:';
  else if (wsParsed.protocol === 'https:') wsParsed.protocol = 'wss:';
  wsParsed.search = '';
  wsParsed.hash = '';
  const cleanWsPath = wsParsed.pathname.replace(/\/+$/, '');
  if (cleanWsPath === '') {
    wsParsed.pathname = '/ws';
  } else if (cleanWsPath.endsWith('/ws')) {
    wsParsed.pathname = cleanWsPath;
  } else {
    wsParsed.pathname = `${cleanWsPath}/ws`;
  }

  const httpParsed = new URL(parsed.toString());
  if (httpParsed.protocol === 'ws:') httpParsed.protocol = 'http:';
  else if (httpParsed.protocol === 'wss:') httpParsed.protocol = 'https:';
  httpParsed.search = '';
  httpParsed.hash = '';
  httpParsed.pathname = httpParsed.pathname.replace(/\/ws\/?$/, '').replace(/\/+$/, '');

  return {
    wsUrl: wsParsed.toString(),
    httpBaseUrl: httpParsed.toString().replace(/\/+$/, ''),
  };
}

export function sameEndpointUrl(a: string, b: string): boolean {
  const na = normalizeDaemonWsUrl(a);
  const nb = normalizeDaemonWsUrl(b);
  if (na && nb) {
    return na.wsUrl.toLowerCase() === nb.wsUrl.toLowerCase();
  }
  return a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase();
}

const RELAY_REASONS: readonly (readonly [RegExp, string])[] = [
  [/daemon-(?:offline|disconnected|stopped|closed|replaced)/, "it isn't connected to its relay right now"],
  [/Relay error \((?:pipe-limit|capacity|rate-limited)\)/, 'its relay has too much to do right now'],
  [/Relay error \(protocol-version\)/, "the version of its relay doesn't fit this GoodVibes"],
  [/Relay WebSocket (?:failed|closed before open)/, 'there is no connection to its relay'],
  [/Relay tunnel handshake timed out/, "it hasn't answered over its relay"],
  [/Relay tunnel closed/, 'the connection over its relay broke'],
];
/** What the program says to itself about such a connection. */
const RELAY_DETAIL = /^(?:Relay|Tunnel|Unexpected|Malformed|Invalid|Incoming|Decrypted|Truncated|Missing|Unsupported)\b|^RelaySecureChannel/;

/** Why there is no connection to a computer over its relay, in the words for a person. One that has them already stays. */
export function whyNotOverRelay(said: string): string {
  const alone = said.replace(/^All configured routes failed: relay\([^)]*\): /, '');
  const known = RELAY_REASONS.find(([pattern]) => pattern.test(alone))?.[1];
  return known ?? (RELAY_DETAIL.test(alone) ? `the connection over its relay failed (${alone})` : alone);
}

/** Why the program couldn't get to an address, in the words for a person. */
export function whyNobodyThere(err: unknown): string {
  const code = err instanceof Error && 'code' in err ? String(err.code) : '';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return `its certificate isn't trusted on this computer (${code})`;
  if (/ConnectionRefused|ECONNREFUSED/i.test(code) || (err instanceof Error && err.name === 'TimeoutError')) return 'nothing answers at its address';
  if (/ENOTFOUND|EAI_AGAIN|FailedToOpenSocket/i.test(code)) return "its address isn't known on this network";
  // A browser doesn't tell more than that.
  return 'there is no connection to its address';
}
