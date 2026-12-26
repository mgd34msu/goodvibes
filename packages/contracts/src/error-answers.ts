/** What a service says in an answer that refuses a request, and the sentence made of it. */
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

/** Nothing was entered yet for the provider of a model that is to answer. */
export const noKeyYet = (who: string, model: string, isSignIn: boolean): string =>
  `There is no ${isSignIn ? 'sign-in' : 'API key'} for ${who} yet, so ${model} can't answer. ${isSignIn ? 'Sign in' : 'Enter it'} under Settings → Providers.`;

/** Whether a text is that sentence, for where only the text of an error arrives. */
export const saysNoKeyYet = (text: string): boolean => /^There is no (?:sign-in|API key) for .{1,300} yet, so /.test(text);

/** Some services answer 401 when the money is used up. */
const NOT_THE_KEY = /quota|credit|limit|billing|balance|payment/i;

/** Why `who` refused a request that was made with a key. `said` is the reason it gives itself. */
export function refusal(who: string, status: number, said?: string): Error {
  const because = said ? `: ${said}` : '';
  if (status === 429) return new Error(`${who} takes no more requests at the moment${because || '. Try again later.'}`);
  if (status >= 500) return new Error(`${who} has a fault of its own at the moment${because || ` (HTTP ${status}). Try again later.`}`);
  if ((status === 401 || status === 403) && !NOT_THE_KEY.test(because)) return new Error(`${who} refused the key${because || '. Check the key of this service.'}`);
  return new Error(`${who} refused the request${because || ` (HTTP ${status})`}`);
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
