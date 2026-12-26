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

/** Why the program couldn't get to an address, in the words for a person. */
export function whyNobodyThere(err: unknown): string {
  const code = err instanceof Error && 'code' in err ? String(err.code) : '';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return `its certificate isn't trusted on this computer (${code})`;
  if (/ConnectionRefused|ECONNREFUSED/i.test(code) || (err instanceof Error && err.name === 'TimeoutError')) return 'nothing answers at its address';
  if (/ENOTFOUND|EAI_AGAIN|FailedToOpenSocket/i.test(code)) return "its address isn't known on this network";
  // A browser doesn't tell more than that.
  return 'there is no connection to its address';
}
