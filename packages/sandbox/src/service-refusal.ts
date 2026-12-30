import { createHash } from 'node:crypto';
import { AskedTooOftenError, askedTooOften, firstChars, type RefusedError, ServiceRefusedError } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from './ssrf.ts';

const MAX_REFUSAL_BYTES = 64 * 1024;
const MAX_REASON_CHARS = 300;

/** Where the number alone doesn't say it: what is wrong with a search, why there can't be such a pull request, or that issues are switched off. */
const SAYS_WHY: ReadonlySet<number> = new Set([400, 409, 410, 422]);

/** All texts in a part of an answer, which can be one, several, or one for each field. */
function textsIn(part: unknown): readonly string[] {
  if (typeof part === 'string') return part.trim() === '' ? [] : [part.trim()];
  if (part === null || typeof part !== 'object') return [];
  // Of an error with a text it is only that, and not its other fields.
  if (!Array.isArray(part) && 'message' in part && typeof part.message === 'string') return textsIn(part.message);
  return Object.values(part).flatMap(textsIn);
}

/** Each service has its own place for the reason. The one that says most comes first. */
function reasonIn(answer: unknown): string | undefined {
  if (answer === null || typeof answer !== 'object') return undefined;
  const { errorMessages, errors, error, message } = answer as Readonly<Record<string, unknown>>;
  const [said] = [[...textsIn(errorMessages), ...textsIn(errors)], textsIn(error), textsIn(message)].filter(({ length }) => length > 0);
  return said?.join(' ');
}

/** Why a service can't do what is asked, in its own words. `redact` takes the token out of them. */
export async function reasonGiven(service: string, resp: Response, redact: (text: string) => string): Promise<string | undefined> {
  const said = reasonIn(await readBoundedJsonStrict(resp, MAX_REFUSAL_BYTES, service).catch(() => undefined));
  // A token that is cut would not be found any more.
  return said && firstChars(redact(said), MAX_REASON_CHARS);
}

/** A number so high is a time, in seconds since 1970, and a lower one is how many seconds to wait. */
const FIRST_TIME = 1_000_000_000;

/** How long a service says to wait before it answers again: `retry-after`, or when its count of the requests begins anew. */
export function waitSaid(headers: Headers): number | undefined {
  // The clock of the service can go differently from the one here.
  const now = Date.parse(headers.get('date') ?? '') || Date.now();
  const waitOf = (said: string | null | undefined): number => {
    const number = said && /^\s*\d+\s*$/.test(said) ? Number(said) : undefined;
    if (number === undefined) return Date.parse(said ?? '') - now;
    return number < FIRST_TIME ? number * 1000 : number * 1000 - now;
  };
  const resets = ['x-ratelimit', 'ratelimit'].map((count) => (/^0*$/.test(headers.get(`${count}-remaining`) ?? '') ? headers.get(`${count}-reset`) : null));
  const longest = Math.max(0, ...[headers.get('retry-after'), ...resets].map(waitOf).filter(Number.isFinite));
  return longest > 0 ? longest : undefined;
}

/** Stands for a token at a server, whose requests are counted together there. */
export const askerAt = (address: string, token: string | undefined): string =>
  createHash('sha256').update(JSON.stringify([address, token])).digest('base64url');

/** What to throw when a service refuses. */
export async function serviceRefusal(service: string, resp: Response, redact: (text: string) => string): Promise<RefusedError> {
  const said = SAYS_WHY.has(resp.status) ? await reasonGiven(service, resp, redact) : undefined;
  if (!resp.bodyUsed) await resp.body?.cancel().catch(() => {});
  return resp.status === 429
    ? new AskedTooOftenError(askedTooOften(service), waitSaid(resp.headers))
    : new ServiceRefusedError(service, resp.status, said);
}
