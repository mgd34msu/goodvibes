/** What a person reads when a provider refuses a request, or sends something that is no answer. */
import { answeredWithError, endedTooSoon, leadsElsewhere, projectRefused, providerRefusal, readableErrorBody, refusal, signInRefusal } from '@goodvibes/contracts';
import { sentUnreadable } from '@goodvibes/contracts/connection-failure-text';
import { redactKnownValues } from '@goodvibes/redaction';
import { readBoundedTextStream } from '@goodvibes/sandbox';
import { BrokenOffError, extractErrorCodeFromBody, parseRetryAfterMs, ProviderHttpError, retryDelayIn } from './retry.ts';
import type { NativeProviderEndpoint, NativeProviderKind } from './wire-shared.ts';

/** More than any sentence and code take; the rest of an answer that never ends is not waited for. */
const MAX_HTTP_ERROR_BODY_BYTES = 64 * 1024;

const NAMES: Readonly<Record<NativeProviderKind, string>> = {
  openai: 'OpenAI',
  'openai-responses': 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
  custom: 'The provider',
};

/** What the provider is called in the settings. */
export const providerName = ({ name, kind }: Pick<NativeProviderEndpoint, 'name' | 'kind'>): string => name ?? NAMES[kind];

/** It refused the request by the status of its answer. */
export async function refusedRequest(who: string, resp: Response, secrets: readonly string[]): Promise<ProviderHttpError> {
  const body = redactKnownValues(await readBoundedTextStream(resp, MAX_HTTP_ERROR_BODY_BYTES).then(({ text }) => text).catch(() => ''), secrets);
  return new ProviderHttpError(providerRefusal(who, resp.status, readableErrorBody(body)), {
    statusCode: resp.status,
    body,
    retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')) ?? retryDelayIn(body),
    errorCode: extractErrorCodeFromBody(body),
  });
}

/** Google Vertex refuses a wrong token with 401. With 403 the project is another one, or lacks something. */
export function refusedInProject(who: string, project: string, refused: ProviderHttpError): ProviderHttpError {
  refused.message = projectRefused(who, project, refused.statusCode, readableErrorBody(refused.body));
  return refused;
}

/** It says in what it sent, and not by the status of its answer, that it failed. The status is the one its words stand for. */
export function saidError(
  endpoint: NativeProviderEndpoint,
  said: unknown,
  { secrets, ...status }: { readonly statusCode: number; readonly errorCode?: string | undefined; readonly secrets: readonly string[] },
): ProviderHttpError {
  const who = providerName(endpoint);
  const body = redactKnownValues(JSON.stringify(said) ?? '', secrets);
  const sentence = readableErrorBody(body);
  return new ProviderHttpError(
    status.statusCode >= 500 ? answeredWithError(who, sentence) : refusal(who, status.statusCode, sentence).message,
    { ...status, body, retryAfterMs: retryDelayIn(body) },
  );
}

/** `why` goes on after "can't be read: ". */
export const unreadableAnswer = (who: string, why: string): ProviderHttpError =>
  new ProviderHttpError(sentUnreadable(who, why), { statusCode: 502 });

export const brokenOffAnswer = (endpoint: Pick<NativeProviderEndpoint, 'name' | 'kind'>): BrokenOffError =>
  new BrokenOffError(endedTooSoon(providerName(endpoint)), { statusCode: 502 });

export function sentElsewhere(who: string, resp: Response, url?: string): ProviderHttpError {
  const location = resp.headers.get('location') ?? '';
  const { origin, pathname } = location && URL.canParse(location, url) ? new URL(location, url) : { origin: '', pathname: '' };
  return new ProviderHttpError(leadsElsewhere(who, resp.status, `${origin}${pathname}`), { statusCode: resp.status });
}

/** Like `refusedRequest`, where what was sent is a sign-in and no key. */
export async function refusedSignIn(who: string, resp: Response, secrets: readonly string[]): Promise<ProviderHttpError> {
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    return sentElsewhere(who, resp);
  }
  const refused = await refusedRequest(who, resp, secrets);
  if (refused.statusCode >= 500 || refused.statusCode === 429) return refused;
  refused.message = signInRefusal(who, refused.statusCode, readableErrorBody(refused.body));
  return refused;
}
