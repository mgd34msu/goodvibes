/** What a service says in an answer that refuses a request, and the sentence made of it. */
import { sentUnreadable } from './no-answer.ts';
import { firstChars, lastChars } from './text-piece.ts';

export const MAX_ERROR_TEXT_CHARS = 400;
/** `error_description` first: beside it `error` is only a code. */
const ERROR_TEXT_FIELDS = ['error_description', 'error', 'message', 'msg', 'err_msg', 'detail', 'details', 'title', 'reason', 'description'];
/** Services behind services: how deep what one of them said is looked for. */
const MAX_DEPTH = 8;

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** The text of a field in an object that was cut off, or that Python printed. */
function fieldIn(object: string, field: string): string | undefined {
  const [, , , said, end] = new RegExp(`(["'])${field}\\1\\s*:\\s*(["'])([^]*?)(?:(\\2)\\s*(?:[,}\\]]|$)|$)`).exec(object) ?? [];
  const text = said?.replace(/\\[nrt]/g, ' ').replace(/\\(.)/g, '$1').trim();
  return text && (end ? text : `${text}…`);
}

/** A proxy hands on as a text what the service behind it said, so that can be JSON or a page once more. */
function sentenceIn(said: string, depth: number): string | undefined {
  const text = said.trim();
  if (depth > MAX_DEPTH) return text || undefined;
  if (/^<(?:[!?]|html|head|body|title|h1|error)/i.test(text)) {
    const page = /<(?:title|message)[^>]{0,200}>([^<]+)</i.exec(text) ?? /<h1[^>]{0,200}>([^<]+)</i.exec(text);
    return page?.[1]?.replace(/\s+/g, ' ').trim() || undefined;
  }
  const whole = /^["[{]/.test(text) ? parsed(text) : undefined;
  if (whole !== undefined) return errorTextIn(whole, depth + 1);
  const start = text.search(/\{\s*["']/);
  if (start < 0) return text || undefined;
  const before = firstChars(text, start).trimEnd().replace(/[\s[(]{1,8}$/, '');
  const object = lastChars(text, text.length - start);
  const inside = parsed(object);
  const sentence = inside === undefined
    ? sentenceIn([fieldIn(object, '(?:message|msg|err_msg|detail|error_description|error)'), fieldIn(object, 'raw')].filter(Boolean).join(': '), depth + 1)
    : errorTextIn(inside, depth + 1);
  if (!sentence) return before ? text : undefined;
  return before ? `${before} ${sentence}` : sentence;
}

export function errorTextIn(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return sentenceIn(value, depth);
  if (depth > MAX_DEPTH || !value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return errorTextIn(value[0], depth + 1);
  const fields = new Map<string, unknown>(Object.entries(value));
  for (const field of ERROR_TEXT_FIELDS) {
    const text = errorTextIn(fields.get(field), depth + 1);
    if (!text) continue;
    // OpenRouter only says that the provider behind it refused, and puts what that one said beside it.
    const behind = errorTextIn(new Map<string, unknown>(Object.entries(fields.get('metadata') ?? {})).get('raw'), depth + 1);
    return behind && !text.includes(behind) ? `${text}: ${behind}` : text;
  }
  return undefined;
}

/** What stands in an answer that has no sentence in it: `code: 42, reason: busy`. */
function valuesIn(value: unknown, depth = 0): string {
  if (value === null || value === undefined || depth > MAX_DEPTH) return '';
  if (typeof value !== 'object') return String(value);
  return Object.entries(value)
    .map(([name, inside]): readonly [string, string] => [name, valuesIn(inside, depth + 1)])
    .filter(([, text]) => text !== '')
    .map(([name, text]) => (Array.isArray(value) ? text : `${name}: ${text}`))
    .join(', ');
}

/** Nothing was entered yet for the provider of a model that is to answer. */
export const noKeyYet = (who: string, model: string, isSignIn: boolean): string =>
  `There is no ${isSignIn ? 'sign-in' : 'API key'} for ${who} yet, so ${model} can't answer. ${isSignIn ? 'Sign in' : 'Enter it'} under Settings → Providers.`;

/** Whether a text is that sentence, for where only the text of an error arrives. */
export const saysNoKeyYet = (text: string): boolean => /^There is no (?:sign-in|API key) for .{1,300} yet, so /.test(text);

/** The password manager `by` keeps the key of the provider of a model that is to answer, and did not give it. */
export const keyNotGiven = (who: string, model: string, by: string, problem: string): string =>
  `${by} did not give the key for ${who}, so ${model} can't answer. ${problem}`;

/** Whether a text is that sentence. */
export const saysKeyNotGiven = (text: string): boolean => /^.{1,60} did not give the key for .{1,300}, so .{1,300} can't answer\. /.test(text);

/**
 * The address of a provider is another one than its key, or the sign-in of a subscription, was saved for. `variable` is
 * the name under which that address was set where GoodVibes was started.
 */
export const keyIsForOther = ({ who, isSignIn, isFor, goesTo, variable }: {
  readonly who: string;
  readonly isSignIn: boolean;
  readonly isFor: string;
  readonly goesTo: string;
  readonly variable: string | undefined;
}): string =>
  `The ${isSignIn ? 'sign-in' : 'key'} for ${who} was saved for ${isFor} and is not sent to ${goesTo}${variable ? ` (${variable})` : ''}: ${isSignIn ? 'sign in once more to use it there' : `enter the one for ${goesTo}`}.`;

/** Whether a text is that sentence. */
export const saysKeyIsForOther = (text: string): boolean => /^The (?:key|sign-in) for .{1,100} was saved for /.test(text);

/** Nothing is set up for what stands before the slash in the name of a model. */
export const noProviderFor = (model: string): string =>
  `${model} belongs to a provider that is not set up here. Choose another model, or add the provider under Settings → Providers.`;

export const saysNoProvider = (text: string): boolean => / belongs to a provider that is not set up here\. /.test(text);

/** What a provider needs beside its key, such as a project, is missing. `what` is a sentence that says so. */
export const settingMissing = (what: string): string => `${what} Enter it in the list of providers.`;

/** The same for one that can't be right. */
export const settingWrong = (what: string): string => `${what} Correct it in the list of providers.`;

/** The provider doesn't let what signs in use this project, or doesn't know the project at all. */
export const projectRefused = (who: string, project: string, status: number, said?: string): string =>
  `${who} refused the request in the project "${project}"${said ? `: ${said.replace(/\.$/, '')}` : ''} (HTTP ${status}). If that is not the right project, correct it in the list of providers.`;

/** Whether a text is one of these three. */
export const saysProviderSetting = (text: string): boolean => / (?:enter|correct) it in the list of providers\./i.test(text);

const TOOLS_FAILED = 'The agent stopped, because every tool it used failed, ';

/** The agent got nowhere. `last` is why the last of its tools failed. */
export const toolsFailed = (times: number | string, last?: string): string => `${TOOLS_FAILED}${times} times in a row.${last ? ` The last time: ${last}` : ''}`;

export const saysToolsFailed = (text: string): boolean => text.startsWith(TOOLS_FAILED);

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

/** The same for the provider of a model, with the number that tells the apps what can be done about it. */
export function providerRefusal(who: string, status: number, said?: string): string {
  const { message } = refusal(who, status, said);
  if (message.includes(`(HTTP ${status})`)) return message;
  return said ? `${message.replace(/\.$/, '')} (HTTP ${status})` : message.replace('. ', ` (HTTP ${status}). `);
}

export const answeredWithError = (who: string, said?: string): string => `${who} answered with an error${said ? `: ${said}` : '.'}`;

export const endedTooSoon = (who: string, why?: string): string => `${who} ended its answer before it was complete${why ? `: ${why}` : '.'}`;

export const wroteNothing = (who: string): string => `${who} says that its answer is finished, but there is nothing in it.`;

/** The model used up the longest answer it may give with its thinking. */
export const nothingFitted = (who: string): string => `${who} reached the longest length of an answer before it wrote anything. A lower thinking level can help.`;

export const saysNothingFitted = (text: string): boolean => text.includes(' reached the longest length of an answer before ');

/** `what` is the answer or already the request. No setting of GoodVibes changes the rules of a provider. */
export const stoppedByRules = (who: string, what: 'stopped this answer' | 'blocked the request', why?: string): string =>
  `${who} ${what} by its own rules${why ? `: ${why}` : '.'}`;

export const saysStoppedByRules = (text: string): boolean => / (?:stopped this answer|blocked the request) by its own rules\b/.test(text);

/** The key would go along to the other address. */
export const leadsElsewhere = (who: string, status: number, to?: string): string =>
  `${who} sends requests on to another address${to ? `, ${to}` : ''} (HTTP ${status}). GoodVibes does not follow, because the key would go there too.`;

/** The same where a sign-in was refused, and no key. */
export const signInRefusal = (who: string, status: number, said?: string): string =>
  `${who} refused the sign-in${said ? `: ${said.replace(/\.$/, '')}` : ''} (HTTP ${status}). Sign in again under Settings → Providers.`;

/** What an error answer says, wherever a proxy puts it: in one of several fields, in an HTML page or as plain text. */
export function readableErrorBody(body: string): string | undefined {
  const written = body.trim();
  const said = sentenceIn(written, 0)
    ?? (/^[[{]/.test(written) ? valuesIn(parsed(written)) || written.replace(/["{}[\]]+/g, ' ').replace(/\s+(?=[:,\s])/g, '').trim() : undefined);
  return firstChars(said ?? '', MAX_ERROR_TEXT_CHARS) || undefined;
}

/** How a provider was called in what 4.4 and older versions stored. */
const FORMER_NAMES: Readonly<Record<string, string>> = {
  'Provider custom': 'The provider',
  'Provider openai': 'OpenAI',
  'Provider openrouter': 'OpenRouter',
  'Provider ollama': 'Ollama',
  'OpenAI Responses': 'OpenAI',
  Gemini: 'Google Gemini',
};
const FORMER_NAME = '(?<=^|[\\s(])(Provider (?:custom|openai|openrouter|ollama)|OpenAI Responses|Gemini|(?:Vertex )?Anthropic|Amazon Bedrock)';
const FORMER_FAILURE = new RegExp(`${FORMER_NAME}(?: HTTP (\\d{3})|(?: stream)? error(?: \\([\\w.-]+\\))?): ([^]*)$`);
const FORMER_BROKEN = new RegExp(`${FORMER_NAME} (?:redirected \\(HTTP (\\d{3})\\) — [^]*|stream (ended) (?:prematurely|without) [^]*|returned (?:invalid JSON|(?:an? |missing |malformed )[^]*))$`);
const FORMER_NO_KEY = /([^\s":;][^":;\n]{0,80}) credentials not configured for "([^"\n]+)"\. Set \S+ via Settings → Providers[^\n]*?CLI harness\)\./g;

/** Why a reply failed, as this version says it, also when an older one stored it: that had the answer of the provider as it came. */
export function failureInWords(stored: string): string {
  const text = stored
    .replace(FORMER_NO_KEY, (_, who: string, model: string) => noKeyYet(who, model, /Copilot|ChatGPT/.test(who)))
    .replace(/No provider endpoint configured for model "([^"\n]+)"/g, (_, model: string) => noProviderFor(model))
    .replace(/OpenAI subscription sign-in has ended \((\d{3})\): (\{[^]*\}|[^(]*)/g, (_, status: string, said: string) => signInRefusal('ChatGPT', Number(status), readableErrorBody(said)))
    .replace(/circuit_breaker: consecutive provider error limit \((\d+)\) reached/, 'No model answered $1 times in a row.')
    .replace(/circuit_breaker: (\d+) consecutive tool rounds failed/, (_, times: string) => toolsFailed(times));
  if (saysToolsFailed(text)) return text;
  const listEnd = text.includes(' (fallbacks failed: ') && text.endsWith(')') ? ')' : '';
  return firstChars(text, text.length - listEnd.length)
    // What each of the models that were tried then said
    .split(/( \(fallbacks failed: |; (?=[^\s;/]+\/[^\s;]+: ))/)
    .map((piece) => piece
      .replace(FORMER_FAILURE, (_, name: string, status: string | undefined, said: string) => {
        const who = FORMER_NAMES[name] ?? name;
        const sentence = readableErrorBody(said);
        return status ? providerRefusal(who, Number(status), sentence) : answeredWithError(who, sentence);
      })
      .replace(FORMER_BROKEN, (_, name: string, movedStatus: string | undefined, ended: string | undefined) => {
        const who = FORMER_NAMES[name] ?? name;
        if (movedStatus) return leadsElsewhere(who, Number(movedStatus));
        return ended ? endedTooSoon(who) : sentUnreadable(who);
      }))
    .join('') + listEnd;
}
