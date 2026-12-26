/** What a service says in an answer that refuses a request. */
import { firstChars } from './text-piece.ts';

export const MAX_ERROR_TEXT_CHARS = 400;
const ERROR_TEXT_FIELDS = ['error', 'message', 'msg', 'err_msg', 'detail', 'details', 'error_description', 'title'];

export function errorTextIn(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (depth > 4 || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return errorTextIn(value[0], depth + 1);
  const fields = new Map<string, unknown>(Object.entries(value));
  for (const field of ERROR_TEXT_FIELDS) {
    const text = errorTextIn(fields.get(field), depth + 1);
    if (text) return text;
  }
  return undefined;
}

/** What an error answer says, wherever a proxy puts it: in one of several fields, in an HTML page or as plain text. */
export function readableErrorBody(body: string): string | undefined {
  const written = body.trim();
  if (written.startsWith('<')) {
    const page = /<title[^>]*>([^<]+)</i.exec(written) ?? /<h1[^>]*>([^<]+)</i.exec(written);
    return firstChars(page?.[1]?.replace(/\s+/g, ' ').trim() ?? '', MAX_ERROR_TEXT_CHARS) || undefined;
  }
  let text: string | undefined;
  try {
    const answer: unknown = JSON.parse(written);
    text = errorTextIn(answer);
    if (!text && Object.keys(answer ?? {}).length === 0) return undefined;
  } catch {
    // Plain text
  }
  return firstChars(text ?? written, MAX_ERROR_TEXT_CHARS) || undefined;
}
