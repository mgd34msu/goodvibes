/**
 * The address of a page of GoodVibes, as it goes into a pairing link and as a passkey is made at it: `http:` or `https:`,
 * without a password, a query or a fragment.
 */
export function validateHttpBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`baseUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in baseUrl');
  }
  if (parsed.search !== '' || parsed.hash !== '' || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Query strings and fragments are not allowed in baseUrl');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}
