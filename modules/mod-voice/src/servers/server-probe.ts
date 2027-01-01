/** What all kinds of speech servers are asked in the same way. */
import { readBoundedTextStream } from '@goodvibes/sandbox';
import { wavHeader } from '@goodvibes/contracts/wav';
import { asksForKey } from '../providers/speech-response.ts';
import type { ServerAt, ServerRequest } from './server-kinds.ts';

/** Model servers can have hundreds of models with all that is told about each. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

export interface ShortAnswer {
  readonly status: number;
  readonly isOk: boolean;
  /** What it says, without the path it was asked at. */
  readonly text: string;
  /** The same, when it is JSON. */
  readonly said: unknown;
}

/** Asks and reads a short answer. When the server wants a key, or another one, that ends the looking. */
export async function askShort(at: ServerAt, method: 'GET' | 'POST', path: string, request?: ServerRequest): Promise<ShortAnswer> {
  const resp = await at.ask(method, path, { ...request, isShort: true });
  if (resp.status === 401 || resp.status === 403) {
    await resp.body?.cancel().catch(() => {});
    throw asksForKey(at.who, at.key !== undefined);
  }
  const { text } = await readBoundedTextStream(resp, MAX_ANSWER_BYTES);
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch { /* A page, a sound, or nothing at all */ }
  return { status: resp.status, isOk: resp.ok, text: path ? text.replaceAll(path, '') : text, said };
}

/** What a server answers where it has nothing. It complains in another way when a question only lacks something. */
export const askNowhere = (at: ServerAt, below: string): Promise<ShortAnswer> => askShort(at, 'POST', `${below}/there-is-nothing-here`);

export const isThere = ({ status, text }: ShortAnswer, nowhere: ShortAnswer): boolean =>
  status !== 405 && status !== 501 && (status !== nowhere.status || text !== nowhere.text);

/** A moment in which nobody speaks, as a file. */
export function silentWav(): Buffer<ArrayBuffer> {
  const sound = Buffer.alloc(16_000);
  return Buffer.concat([wavHeader(sound.length, 16_000), sound]);
}
