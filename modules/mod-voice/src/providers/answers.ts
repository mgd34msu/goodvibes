import { errorTextIn, readableErrorBody } from '@goodvibes/contracts';
import { readBoundedBytesStrict, readBoundedTextStream } from '@goodvibes/sandbox';

/** Reads what a speech service answers. When it did not do what it was asked, the error is a sentence with its own reason. */

export interface SpokenSound {
  readonly mimeType: string;
  readonly audioBase64: string;
}

const MAX_REASON_BYTES = 64 * 1024;
/** What was understood is never as long, with all that is told about each word. It keeps an answer without an end out of the memory. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** What a browser can play. */
const SOUND_TYPES = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/wave', 'audio/x-wav', 'audio/ogg', 'audio/opus', 'audio/webm', 'audio/flac', 'audio/aac',
  'audio/mp4', 'audio/x-m4a',
]);
/** Sound of 24,000 numbers of two bytes in a second. Every service sends less for a second. */
const BYTES_PER_SECOND = 48_000;

/** Nobody speaks slower than this: a second for each character, and a minute for pauses. More sound never belongs to the text. */
export const roomForSound = (text: string): number => (60 + text.length) * BYTES_PER_SECOND;

/** Some services answer 401 when the money is used up. */
const NOT_THE_KEY = /quota|credit|limit|billing|balance|payment/i;

export function refusal(who: string, status: number, said?: string): Error {
  const because = said ? `: ${said}` : '';
  if (status === 429) return new Error(`${who} takes no more requests at the moment${because || '. Try again later.'}`);
  if (status >= 500) return new Error(`${who} has a fault of its own at the moment${because || ` (HTTP ${status}). Try again later.`}`);
  if ((status === 401 || status === 403) && !NOT_THE_KEY.test(because)) return new Error(`${who} refused the key${because || '. Check the key of this service.'}`);
  return new Error(`${who} refused the request${because || ` (HTTP ${status})`}`);
}

/** The servers of the person's own get no key from GoodVibes. */
export const PIPER = 'The Piper server';
export const WHISPER = 'The Whisper server';

/** Throws the reason when a service refused. */
export async function assertDone(who: string, resp: Response): Promise<void> {
  if (resp.ok) return;
  if ((who === PIPER || who === WHISPER) && (resp.status === 401 || resp.status === 403)) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${who} asks for a key that GoodVibes does not have`);
  }
  const { text } = await readBoundedTextStream(resp, MAX_REASON_BYTES);
  throw refusal(who, resp.status, readableErrorBody(text));
}

const noSound = (who: string, said?: string): Error => new Error(`${who} answered, but not with sound${said ? `: ${said}` : ''}`);

/** What an answer says that counts as a success and isn't one. The rest of a JSON text can be half a sound. */
function reasonIn(written: string): string | undefined {
  if (!/^\s*[{[]/.test(written)) return readableErrorBody(written);
  try {
    return errorTextIn(JSON.parse(written));
  } catch {
    return undefined;
  }
}

/** The answer of a service that sends the sound itself. */
export async function readSound(who: string, resp: Response, fallbackType: 'audio/mpeg' | 'audio/wav', text: string): Promise<SpokenSound> {
  await assertDone(who, resp);
  const type = resp.headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase() ?? '';
  if (/^text\/|[/+](?:json|html|xml)$/.test(type)) throw noSound(who, reasonIn((await readBoundedTextStream(resp, MAX_REASON_BYTES)).text));
  const bytes = await readBoundedBytesStrict(resp, roomForSound(text), `The sound of ${who}`);
  if (bytes.length === 0) throw noSound(who);
  return { mimeType: SOUND_TYPES.has(type) ? type : fallbackType, audioBase64: Buffer.from(bytes).toString('base64') };
}

async function readJson(resp: Response, maxBytes: number, unreadable: (said?: string) => Error): Promise<object> {
  const written = new TextDecoder().decode(await readBoundedBytesStrict(resp, maxBytes));
  try {
    const answer: unknown = JSON.parse(written);
    if (answer && typeof answer === 'object') return answer;
  } catch { /* A page, or nothing at all. */ }
  throw unreadable(reasonIn(written));
}

/** The answer of a service that puts the sound in a JSON text, where `soundIn` finds it. */
export async function readSoundInJson(
  who: string, resp: Response, text: string, soundIn: (answer: object) => unknown,
): Promise<Buffer> {
  await assertDone(who, resp);
  const answer = await readJson(resp, Math.ceil((roomForSound(text) * 4) / 3) + MAX_REASON_BYTES, (said) => noSound(who, said));
  const sound = soundIn(answer);
  const written = typeof sound === 'string' ? sound.replace(/\s+/g, '') : '';
  if (!written || written.length % 4 !== 0 || !BASE64_RE.test(written)) throw noSound(who, errorTextIn(answer));
  return Buffer.from(written, 'base64');
}

/** The answer of a service that writes down what was said. `textIn` finds the text, and gives null where the service says so that it heard nothing. */
export async function readTranscript(who: string, resp: Response, textIn: (answer: object) => unknown): Promise<string> {
  await assertDone(who, resp);
  const noText = (said?: string): Error => new Error(`${who} answered, but not with a text${said ? `: ${said}` : ''}`);
  const answer = await readJson(resp, MAX_TRANSCRIPT_BYTES, noText);
  const text = textIn(answer);
  if (typeof text === 'string') return text;
  // Some send an error as if all had gone well
  const said = errorTextIn(answer);
  if (said || text !== null) throw noText(said);
  return '';
}
