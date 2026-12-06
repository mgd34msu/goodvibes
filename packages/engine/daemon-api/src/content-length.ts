/**
 * Parse a request's `Content-Length` strictly as a non-negative base-10 safe integer.
 * Returns `null` when `Transfer-Encoding` is present or when the header is missing,
 * negative, comma-separated, or contains non-digit characters, forcing callers onto
 * the bounded streaming path.
 */
export function parseStrictContentLength(req: Request): number | null {
  if (req.headers.has('transfer-encoding')) return null;
  const raw = req.headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
