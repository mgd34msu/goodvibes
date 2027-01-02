/** Has a provider make pictures from a description. */
import { errorTextIn, firstChars } from '@goodvibes/contracts';
import { pictureTypeOf } from '@goodvibes/documents/pictures';
import { modelKey } from '@goodvibes/driver-core/price-list';
import { redactKnownValues } from '@goodvibes/redaction';
import { openSafePublic } from '@goodvibes/sandbox';
import type { ImageWish } from '@goodvibes/tools-core';
import { providerName } from './provider-error.ts';
import { ProviderHttpError } from './retry.ts';
import { isAboutField } from './sampling-options.ts';
import { requestInit } from './wire-openai-chat.ts';
import {
  asRecord,
  collectEndpointSecrets,
  fetchProviderOnce,
  nonNegativeFiniteNumber,
  readWireJsonResponse,
  setHeaderCaseInsensitive,
  type FetchLike,
  type NativeProviderEndpoint,
} from './wire-shared.ts';

export interface MadePictures {
  readonly pictures: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }>;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd?: number | undefined };
  /** What was wished for and the provider doesn't take. */
  readonly without: readonly string[];
}

export interface PicturesRequest {
  readonly endpoint: NativeProviderEndpoint;
  /** As the provider names it. */
  readonly model: string;
  readonly wish: Pick<ImageWish, 'prompt' | 'size' | 'aspectRatio'>;
  readonly signal: AbortSignal;
  readonly fetchImpl: FetchLike;
  readonly secretValues: readonly string[];
}

type Json = Record<string, unknown>;

/** The pixels of a picture from OpenAI without another size. */
const USUAL_PIXELS = 1024 * 1024;
/** What Google takes. */
const GOOGLE_RATIOS = ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'];

/** Width by height, out of `16:9` or `1536x1024`. */
function ratioOf(said: string | undefined): number | undefined {
  const [, width, height] = /^\s*(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)\s*$/iu.exec(said ?? '') ?? [];
  const ratio = Number(width) / Number(height);
  return Number.isFinite(ratio) && ratio > 0 ? ratio : undefined;
}

/** OpenAI's models take no ratio but a size, with sides that 16 divides. */
function sizeForRatio(ratio: number): string {
  if (Math.abs(ratio - 1.5) < 0.01) return '1536x1024';
  if (Math.abs(ratio - 1 / 1.5) < 0.01) return '1024x1536';
  const side = (length: number): number => Math.max(16, Math.round(length / 16) * 16);
  return `${side(Math.sqrt(USUAL_PIXELS * ratio))}x${side(Math.sqrt(USUAL_PIXELS / ratio))}`;
}

const nearestRatio = (ratio: number): string =>
  GOOGLE_RATIOS.toSorted((a, b) => Math.abs(Math.log(ratioOf(a)! / ratio)) - Math.abs(Math.log(ratioOf(b)! / ratio)))[0]!;

async function ask({ endpoint, signal, fetchImpl, secretValues }: PicturesRequest, path: string, body: Json): Promise<Json> {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...endpoint.headers };
  if (endpoint.kind === 'google') {
    if (endpoint.apiKey) setHeaderCaseInsensitive(headers, 'x-goog-api-key', endpoint.apiKey);
  } else if (endpoint.apiKey && !endpoint.awsSigV4) {
    setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${endpoint.apiKey}`);
  }
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}${path}`;
  const secrets = collectEndpointSecrets(endpoint, secretValues);
  const resp = await fetchProviderOnce(fetchImpl, url, requestInit(endpoint, url, headers, JSON.stringify(body), signal), {
    label: providerName(endpoint),
    secretValues: secrets,
    ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
  });
  const answer = asRecord(await readWireJsonResponse(resp, endpoint)) ?? {};
  // Some send an error as a success.
  const problem = errorTextIn({ error: answer['error'] });
  if (problem) throw new Error(`${providerName(endpoint)} made no picture: ${redactKnownValues(problem, secrets)}`);
  return answer;
}

const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asRecord).filter((one): one is Json => Boolean(one)) : []);

/** A picture as it came: its content, or the address where it lies. */
async function pictureFrom(given: unknown, signal: AbortSignal): Promise<MadePictures['pictures'][number] | undefined> {
  if (typeof given !== 'string' || !given) return undefined;
  let bytes: Buffer;
  if (/^https?:/iu.test(given)) {
    const { response } = await openSafePublic(given, { signal });
    if (!response.ok) throw new Error(`The picture is made, but its address answers with the status ${response.status}.`);
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    bytes = Buffer.from(given.replace(/^data:[^,]*,/u, ''), 'base64');
  }
  const svg = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--.*?-->\s*)*<svg\b/su.test(bytes.subarray(0, 1_000).toString('utf8'));
  const mimeType = svg ? 'image/svg+xml' : pictureTypeOf(bytes);
  return mimeType === undefined ? undefined : { mimeType, dataBase64: bytes.toString('base64') };
}

async function made(request: PicturesRequest, given: readonly unknown[], said: string, usage: MadePictures['usage'], without: readonly string[]): Promise<MadePictures> {
  const pictures = (await Promise.all(given.map((one) => pictureFrom(one, request.signal)))).filter((one) => one !== undefined);
  if (pictures.length > 0) return { pictures, usage, without };
  throw new Error(`${providerName(request.endpoint)} made no picture${said.trim() ? `. It says: ${firstChars(said.trim(), 500)}` : ', and does not say why.'}`);
}

function usageIn(answer: Json): MadePictures['usage'] {
  const usage = asRecord(answer['usage']) ?? {};
  const costUsd = nonNegativeFiniteNumber(usage['cost']);
  return {
    inputTokens: nonNegativeFiniteNumber(usage['input_tokens'] ?? usage['prompt_tokens']) ?? 0,
    outputTokens: nonNegativeFiniteNumber(usage['output_tokens'] ?? usage['completion_tokens']) ?? 0,
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

async function fromGoogle(request: PicturesRequest): Promise<MadePictures> {
  const { model, wish } = request;
  const ratio = ratioOf(wish.aspectRatio) ?? ratioOf(wish.size);
  const imageSize = /^\s*(\d(?:\.\d)?k)\s*$/iu.exec(wish.size ?? '')?.[1]?.toUpperCase();
  const imageConfig = { ...(ratio === undefined ? {} : { aspectRatio: nearestRatio(ratio) }), ...(imageSize ? { imageSize } : {}) };
  const answer = await ask(request, `/models/${encodeURIComponent(model.replace(/^models\//iu, ''))}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: wish.prompt }] }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'], ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}) },
  });
  const [candidate = {}] = listOf(answer['candidates']);
  const parts = listOf(asRecord(candidate['content'])?.['parts']).filter((part) => part['thought'] !== true);
  const counted = asRecord(answer['usageMetadata']) ?? {};
  const whyNot = candidate['finishMessage'] ?? asRecord(answer['promptFeedback'])?.['blockReason'] ?? candidate['finishReason'];
  const said = parts.map(({ text }) => (typeof text === 'string' ? text : '')).join('') || (typeof whyNot === 'string' && whyNot !== 'STOP' ? whyNot : '');
  return made(request, parts.map((part) => asRecord(part['inlineData'])?.['data']), said, {
    inputTokens: nonNegativeFiniteNumber(counted['promptTokenCount']) ?? 0,
    // What the model thinks costs as much as what it says, and is counted beside it.
    outputTokens: (nonNegativeFiniteNumber(counted['candidatesTokenCount']) ?? 0) + (nonNegativeFiniteNumber(counted['thoughtsTokenCount']) ?? 0),
  }, []);
}

/** The address of its own that OpenAI has for pictures, and most who speak its language. */
async function fromPictureAddress(request: PicturesRequest): Promise<MadePictures> {
  const { model, wish } = request;
  const isOfOpenAi = modelKey(model).startsWith('gpt-image');
  const ratio = ratioOf(wish.aspectRatio);
  const size = wish.size?.trim() || (isOfOpenAi && ratio !== undefined ? sizeForRatio(ratio) : undefined);
  const body: Json = {
    model,
    prompt: wish.prompt,
    ...(size ? { size } : {}),
    ...(!isOfOpenAi && wish.aspectRatio?.trim() ? { aspect_ratio: wish.aspectRatio.trim() } : {}),
    // OpenAI's own models always send the picture itself, and refuse the question.
    ...(isOfOpenAi ? {} : { response_format: 'b64_json' }),
  };
  const without: string[] = [];
  for (;;) {
    try {
      const answer = await ask(request, '/images/generations', body);
      return await made(request, listOf(answer['data']).map((one) => one['b64_json'] ?? one['url']), '', usageIn(answer), without);
    } catch (err) {
      const refused = ['size', 'aspect_ratio', 'response_format'].find((field) => body[field] !== undefined && isAboutField(err, field));
      if (!refused) throw err;
      delete body[refused];
      if (refused !== 'response_format') without.push(refused === 'size' ? 'size' : 'aspectRatio');
    }
  }
}

/** Some give the pictures of a model that also writes only in a conversation. */
async function fromConversation(request: PicturesRequest): Promise<MadePictures> {
  const { model, wish } = request;
  const answer = await ask(request, '/chat/completions', {
    model,
    messages: [{ role: 'user', content: wish.prompt }],
    modalities: ['image', 'text'],
    ...(wish.aspectRatio?.trim() ? { image_config: { aspect_ratio: wish.aspectRatio.trim() } } : {}),
  });
  const message = asRecord(listOf(answer['choices'])[0]?.['message']) ?? {};
  const said = message['refusal'] ?? message['content'];
  return made(
    request, listOf(message['images']).map((one) => asRecord(one['image_url'])?.['url']), typeof said === 'string' ? said : '',
    usageIn(answer), wish.size ? ['size'] : [],
  );
}

/** Whether the provider has nothing at this address, or not this model there. */
export const isNotThere = (err: unknown): boolean => err instanceof ProviderHttpError
  && (err.statusCode === 404 || err.statusCode === 405 || err.errorCode === 'model_not_found');

export async function askForPictures(request: PicturesRequest): Promise<MadePictures> {
  if (request.endpoint.kind === 'google') return fromGoogle(request);
  try {
    return await fromPictureAddress(request);
  } catch (err) {
    if (!isNotThere(err) || modelKey(request.model).startsWith('gpt-image')) throw err;
    try {
      return await fromConversation(request);
    } catch (second) {
      if (request.signal.aborted || !(second instanceof ProviderHttpError)) throw second;
      throw err;
    }
  }
}
