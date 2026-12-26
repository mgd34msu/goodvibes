/**
 * OpenAI's format has two addresses: `/responses`, where all of OpenAI's own models answer, and `/chat/completions`,
 * which most other servers know and which newer models take without tools only. A server that refuses a model at one of
 * them often names the other.
 */
export type Way = 'responses' | 'chat';

export const otherWay = (way: Way): Way => (way === 'chat' ? 'responses' : 'chat');

const NAMES_WAY: Readonly<Record<Way, RegExp>> = {
  responses: /\/responses\b|unsupported_api_for_model|not (?:accessible|supported) (?:via|in) the \S*chat\/completions/i,
  chat: /unsupported_api_for_model|(?<!\bnot (?:supported )?(?:in|at|via|with) (?:the )?\S{0,8})\bchat\/completions/i,
};

/** Whether the server has nothing at all at the address, as opposed to not having what the request names. */
export const isNoSuchAddress = (status: number, said: string): boolean =>
  status === 405 || status === 501 || (status === 404 && !/\b(?:model|deployment|item)s?\b/i.test(said));

/** Whether a refusal at the one address means that the other is to be asked. */
export const sendsTo = (way: Way, status: number, said: string): boolean =>
  isNoSuchAddress(status, said) || ([400, 404, 405, 422].includes(status) && NAMES_WAY[way].test(said));
