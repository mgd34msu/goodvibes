import { firstChars, ServiceRefusedError } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from './ssrf.ts';

const MAX_REFUSAL_BYTES = 64 * 1024;
const MAX_REASON_CHARS = 300;

/** Where the number alone doesn't say it: what is wrong with a search, or why there can't be such a pull request. */
const SAYS_WHY: ReadonlySet<number> = new Set([400, 409, 422]);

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
  const said = reasonIn(await readBoundedJsonStrict(resp, MAX_REFUSAL_BYTES, `${service} refusal`).catch(() => undefined));
  // A token that is cut would not be found any more.
  return said && firstChars(redact(said), MAX_REASON_CHARS);
}

/** What to throw when a service refuses. */
export async function serviceRefusal(service: string, resp: Response, redact: (text: string) => string): Promise<ServiceRefusedError> {
  const said = SAYS_WHY.has(resp.status) ? await reasonGiven(service, resp, redact) : undefined;
  if (!resp.bodyUsed) await resp.body?.cancel().catch(() => {});
  return new ServiceRefusedError(service, resp.status, said);
}
