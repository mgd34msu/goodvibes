/**
 * client-origin-headers.ts — sanitized client-origin provenance headers for
 * daemon HTTP requests (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`,
 * `webui`, and remote CLI/operator callers).
 */

export const CALL_CLIENT_PROGRAM_HEADER = 'x-goodvibes-client-program';
export const CALL_CLIENT_PID_HEADER = 'x-goodvibes-client-pid';
export const CALL_CLIENT_HOST_HEADER = 'x-goodvibes-client-host';
export const CALL_CLIENT_STARTED_AT_HEADER = 'x-goodvibes-client-started-at';

const MAX_PROGRAM_LENGTH = 64;
const MAX_HOST_LENGTH = 253;
const MAX_PID = 4_194_304;
const SAFE_PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9:][A-Za-z0-9._:-]{0,252}$/;

/** Validated raw origin hints parsed from incoming HTTP headers. */
export interface RawClientOriginHeaders {
  readonly program?: string | undefined;
  readonly pid?: number | undefined;
  readonly host?: string | undefined;
  readonly startedAt?: number | undefined;
}

function readSafeHeader(req: Request, name: string, maxLen: number, pattern: RegExp): string | undefined {
  const raw = req.headers.get(name);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen * 3 || trimmed.includes('\0')) return undefined;
  let value = trimmed;
  if (trimmed.includes('%')) {
    try { value = decodeURIComponent(trimmed).trim(); } catch { return undefined; }
  }
  if (!value || value.length > maxLen || value.includes('\0')) return undefined;
  return pattern.test(value) ? value : undefined;
}

function readSafeHostHeader(req: Request): string | undefined {
  const raw = req.headers.get(CALL_CLIENT_HOST_HEADER);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > (MAX_HOST_LENGTH + 2) * 3 || trimmed.includes('\0')) return undefined;
  let value = trimmed;
  if (trimmed.includes('%')) {
    try { value = decodeURIComponent(trimmed).trim(); } catch { return undefined; }
  }
  if (value.startsWith('[') && value.endsWith(']') && value.includes(':')) {
    value = value.slice(1, -1);
  }
  if (!value || value.length > MAX_HOST_LENGTH || value.includes('\0')) return undefined;
  return SAFE_HOST_RE.test(value) ? value : undefined;
}

function readPositiveIntHeader(req: Request, name: string, max: number): number | undefined {
  const raw = req.headers.get(name);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{1,16}$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) return undefined;
  return parsed;
}

/** Parse and sanitize optional `x-goodvibes-client-*` headers from an HTTP request. */
export function readClientOriginHeaders(req: Request): RawClientOriginHeaders | undefined {
  const program = readSafeHeader(req, CALL_CLIENT_PROGRAM_HEADER, MAX_PROGRAM_LENGTH, SAFE_PROGRAM_RE);
  const host = readSafeHostHeader(req);
  const pid = readPositiveIntHeader(req, CALL_CLIENT_PID_HEADER, MAX_PID);
  const startedAt = readPositiveIntHeader(req, CALL_CLIENT_STARTED_AT_HEADER, Number.MAX_SAFE_INTEGER);
  if (program === undefined && host === undefined && pid === undefined && startedAt === undefined) {
    return undefined;
  }
  return {
    ...(program !== undefined ? { program } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}
