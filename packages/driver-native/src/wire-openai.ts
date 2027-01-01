/** Asks a model in OpenAI's format, at the one of its two addresses where the model answers. */
import { forgetRefusedMarks } from './chat-cache-marks.ts';
import { forgetRefusedReasoning } from './chat-reasoning-replay.ts';
import { isNoSuchAddress, otherWay, sendsTo, type Way } from './openai-endpoints.ts';
import type { AskedLevel, ListedThinking } from './thinking-capabilities.ts';
import { providerName } from './provider-error.ts';
import { ProviderHttpError } from './retry.ts';
import { forgetTakenLevels, levelFor, noteOnLevel } from './thinking-levels.ts';
import { callOpenAiCompatible, forgetStreamOptions } from './wire-openai-chat.ts';
import { callOpenAiResponses, forgetRefusedParts, type ResponsesOptions } from './wire-openai-responses.ts';
import { forgetRefusalsOfTools, withoutFinder } from './tools-on-demand.ts';
import { stripProviderPrefix, type ParsedLlmResponse } from './wire-shared.ts';
import { forgetRefusedWishes } from './sampling-options.ts';

type Request = Parameters<typeof callOpenAiResponses>;

export interface OpenAiCall extends Omit<ResponsesOptions, 'isLevelUnsure' | 'onTaken' | 'isAskedElsewhere'> {
  /** What the list of all models says of how it thinks. */
  readonly thinking?: ListedThinking | undefined;
  /** Where the model answers, as the list of its server says. */
  readonly endpoints?: readonly string[] | undefined;
  /** Gets what the user is to know of the thinking level. */
  readonly onNote?: ((note: string) => void) | undefined;
}

/** Where a model answers, by the address of its server and its name, when that is not where it was asked first. */
const OTHER_WAY = new Map<string, Way>();
/** Those whose servers have only one of the two. */
const ONE_WAY = new Set<string>();

/** The user saved or tested a connection: its server may have been changed too. */
export function forgetRefusals(): void {
  OTHER_WAY.clear();
  ONE_WAY.clear();
  forgetTakenLevels();
  forgetStreamOptions();
  forgetRefusedMarks();
  forgetRefusedParts();
  forgetRefusedReasoning();
  forgetRefusedWishes();
  forgetRefusalsOfTools();
}

const HAS_NO_SUCH_ADDRESS: ReadonlySet<number> = new Set([403, 404, 405, 410, 501]);

export async function callOpenAi(
  endpoint: Request[0],
  model: Request[1],
  messages: Request[2],
  tools: Request[3],
  callbacks: Request[4],
  signal: Request[5],
  fetchImpl: Request[6],
  chosen: AskedLevel | undefined,
  retryOpts: Request[8],
  { thinking, endpoints, onNote, ...options }: OpenAiCall,
  secretValues: Request[10],
): Promise<ParsedLlmResponse> {
  const name = stripProviderPrefix(model, options.customProviderIds);
  const at = `${endpoint.baseUrl} ${name}`;
  const first = levelFor(chosen, thinking);
  const isSentTo = (way: Way, refusal: unknown): refusal is ProviderHttpError => {
    if (!(refusal instanceof ProviderHttpError)) return false;
    const { statusCode, body } = refusal;
    // OpenAI's own servers have both.
    return sendsTo(way, statusCode, body) && !(endpoint.kind === 'openai-responses' && isNoSuchAddress(statusCode, body));
  };
  const ask = (way: Way, isOnlyWay: boolean): Promise<ParsedLlmResponse> => {
    const onTaken = (sent: AskedLevel | undefined): void => {
      const note = noteOnLevel(name, providerName(endpoint), { chosen, sent, listed: thinking, isRefused: sent !== first });
      if (note) onNote?.(note);
    };
    const all = { ...options, isLevelUnsure: !thinking, onTaken, isAskedElsewhere: (refusal: unknown): boolean => !isOnlyWay && isSentTo(otherWay(way), refusal) };
    return (way === 'responses' ? callOpenAiResponses : callOpenAiCompatible)(
      endpoint, model, messages, way === 'responses' ? tools : withoutFinder(tools), callbacks, signal, fetchImpl, first, retryOpts, all, secretValues,
    );
  };
  // Only there a request can be read without an answer.
  if (options.isOnlyRead) return ask('responses', true);
  const isAtResponses = endpoint.kind === 'openai-responses' || endpoints?.some((path) => /^(?!ws).*\/responses$/.test(path));
  const way = OTHER_WAY.get(at) ?? (isAtResponses ? 'responses' : 'chat');
  const isOnlyWay = ONE_WAY.has(at);
  try {
    return await ask(way, isOnlyWay);
  } catch (refusal) {
    if (isOnlyWay || !isSentTo(otherWay(way), refusal)) throw refusal;
    try {
      const answer = await ask(otherWay(way), true);
      OTHER_WAY.set(at, otherWay(way));
      return answer;
    } catch (error) {
      if (!(error instanceof ProviderHttpError) || !HAS_NO_SUCH_ADDRESS.has(error.statusCode)) throw error;
      // It has neither.
      if (isNoSuchAddress(refusal.statusCode, refusal.body)) throw refusal;
      const answer = await ask(way, true);
      ONE_WAY.add(at);
      return answer;
    }
  }
}
