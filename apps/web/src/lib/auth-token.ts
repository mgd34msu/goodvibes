/** The sign-in of a connection, for a request that doesn't go through its client. */

/** The token a request goes with: the one it was given, or else that of the client, which has none where a cookie signs in. */
export const resolveClientAuthToken = (
  client: { readonly getAuthToken?: (() => string | undefined) | undefined } | null | undefined,
  explicitToken?: string | undefined,
): string | undefined => explicitToken?.trim() || client?.getAuthToken?.()?.trim() || undefined;

export function normalizeHttpUrlCandidate(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}
