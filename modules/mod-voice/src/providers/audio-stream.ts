/** Sound that a service sends while it is still speaking, handed on as it comes. */
import { errorTextIn, rateOfRawSpeech, rawSpeech } from '@goodvibes/contracts';
import { wavHeader } from '@goodvibes/contracts/wav';
import { assertSound, roomForSound, SOUND_TYPES, type SpokenSound } from './speech-response.ts';
import { listIn } from './voice-lists.ts';

export type TakesPiece = (piece: SpokenSound) => void;

/** The first piece is short, so that the voice begins soon. The ones after it are not, so that few have to be sent. */
const FIRST_MS = 40;
const PIECE_MS = 120;

/** Joins what comes over the network in any length into pieces that are worth sending. */
export class PiecesOfSound {
  private waiting: Buffer[] = [];
  private bytes = 0;
  private least: number;

  constructor(private readonly rate: number, private readonly onPiece: TakesPiece) {
    this.least = this.bytesOf(FIRST_MS);
  }

  private bytesOf(ms: number): number {
    return Math.round((this.rate * ms) / 1000) * 2;
  }

  push(sound: Uint8Array): void {
    this.waiting.push(Buffer.from(sound));
    this.bytes += sound.length;
    if (this.bytes >= this.least) this.handOn(this.bytes - (this.bytes % 2));
  }

  end(): void {
    if (this.bytes > 1) this.handOn(this.bytes - (this.bytes % 2));
  }

  private handOn(bytes: number): void {
    const all = Buffer.concat(this.waiting);
    this.onPiece({ mimeType: rawSpeech(this.rate), audioBase64: all.toString('base64', 0, bytes) });
    this.waiting = bytes < all.length ? [all.subarray(bytes)] : [];
    this.bytes = all.length - bytes;
    this.least = this.bytesOf(PIECE_MS);
  }
}

/** Where the numbers begin in a WAV file, and how many of them there are in a second. Nothing when it isn't one the apps can play in pieces. */
function wavStart(head: Buffer): { readonly from: number; readonly rate: number } | 'too short' | undefined {
  if (head.length < 12) return 'too short';
  if (head.toString('latin1', 8, 12) !== 'WAVE') return undefined;
  let rate: number | undefined;
  for (let at = 12; ;) {
    if (at + 8 > head.length) return 'too short';
    const name = head.toString('latin1', at, at + 4);
    const size = head.readUInt32LE(at + 4);
    if (name === 'data') return rate === undefined ? undefined : { from: at + 8, rate };
    if (name === 'fmt ') {
      if (at + 24 > head.length) return 'too short';
      const [format, channels, bits] = [head.readUInt16LE(at + 8), head.readUInt16LE(at + 10), head.readUInt16LE(at + 22)];
      if ((format !== 1 && format !== 0xfffe) || channels !== 1 || bits !== 16) return undefined;
      rate = head.readUInt32LE(at + 12);
    }
    at += 8 + size + (size % 2);
  }
}

/** What a file begins with that is no plain sound: MP3, Ogg, FLAC and MP4. */
function fileTypeOf(head: Buffer): string | undefined {
  const four = head.toString('latin1', 0, 4);
  if (four === 'OggS') return 'audio/ogg';
  if (four === 'fLaC') return 'audio/flac';
  if (head.toString('latin1', 4, 8) === 'ftyp') return 'audio/mp4';
  // As plain numbers the second one would be a loud crack, which no voice begins with
  return four.startsWith('ID3') || (head[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2].includes(head[1] ?? 0)) ? 'audio/mpeg' : undefined;
}

/** How many numbers there are in a second, when the service says so. */
function rateIn({ headers }: Response): number | undefined {
  const said = headers.get('x-audio-sample-rate') ?? headers.get('x-sample-rate') ?? /(?:rate|samplerate)\s*=\s*(\d+)/i.exec(headers.get('content-type') ?? '')?.[1];
  const rate = Number(said);
  return Number.isInteger(rate) && rate >= 8_000 && rate <= 96_000 ? rate : undefined;
}

/** What came is no sound for the text. The connection had nothing to do with it. */
class BadSoundError extends Error {}

/** The connection is let go of when nobody wants the rest. */
async function* piecesOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** The sound in the events of a server that sends them instead: `{ "type": "speech.audio.delta", "audio": "…" }` */
async function* soundOfEvents(who: string, body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  let rest = '';
  const decoder = new TextDecoder();
  for await (const piece of piecesOf(body)) {
    const lines = (rest + decoder.decode(piece, { stream: true })).split(/\r\n|\n|\r/);
    rest = lines.pop() ?? '';
    for (const line of lines) {
      const event = /^data:\s*(\{.*)$/.exec(line)?.[1];
      if (event === undefined) continue;
      let said: unknown;
      try {
        said = JSON.parse(event);
      } catch {
        throw new BadSoundError(`${who} answered, but not with sound`);
      }
      const audio = listIn(said, 'audio') ?? listIn(said, 'delta');
      if (typeof audio === 'string') yield Buffer.from(audio, 'base64');
      const reason = listIn(said, 'type') === 'error' || listIn(said, 'error') ? errorTextIn(said) : undefined;
      if (reason) throw new BadSoundError(`${who} reports a problem: ${reason}`);
    }
  }
}

/**
 * The answer of a service that was asked for plain numbers of 16 bits: they go to `onPiece` as they come. One that sends
 * a whole file all the same gets it handed back, once the whole of it is there.
 */
export async function readSoundInPieces(
  who: string,
  resp: Response,
  { text, rate: usual, onPiece }: { readonly text: string; readonly rate: number; readonly onPiece: TakesPiece },
): Promise<SpokenSound | undefined> {
  const isInEvents = resp.ok && /^text\/event-stream\b/i.test(resp.headers.get('content-type') ?? '');
  const type = isInEvents ? '' : await assertSound(who, resp);
  const said = rateIn(resp);
  let bytes = 0;
  let head = Buffer.alloc(0);
  let pieces: PiecesOfSound | undefined;
  let file: Buffer[] | undefined;
  const sound = resp.body && (isInEvents ? soundOfEvents(who, resp.body) : piecesOf(resp.body));
  try {
    for await (const value of sound ?? []) {
      bytes += value.length;
      if (bytes > roomForSound(text)) throw new BadSoundError(`${who} said much more than the text`);
      if (pieces) pieces.push(value);
      else if (file) file.push(Buffer.from(value));
      else {
        head = Buffer.concat([head, value]);
        if (head.length < 12) continue;
        const isWav = head.toString('latin1', 0, 4) === 'RIFF';
        const start = isWav ? wavStart(head) : { from: 0, rate: said ?? usual };
        if (start === 'too short') continue;
        if (!start || fileTypeOf(head) !== undefined || (!isWav && SOUND_TYPES.has(type) && !/wav/.test(type))) file = [head];
        else {
          pieces = new PiecesOfSound(start.rate, onPiece);
          pieces.push(head.subarray(start.from));
        }
      }
    }
  } catch (err) {
    if (err instanceof BadSoundError || bytes === 0) throw err;
    throw new Error(`${who} broke off before the text was read to its end`);
  }
  if (bytes < 2) throw new Error(`${who} answered, but not with sound`);
  if (pieces) {
    pieces.end();
    return undefined;
  }
  const whole = file ? Buffer.concat(file) : head;
  return { mimeType: fileTypeOf(whole) ?? (SOUND_TYPES.has(type) ? type : 'audio/wav'), audioBase64: whole.toString('base64') };
}

/** The same for whoever wants to have it all at once, as a file that a browser can play. */
export async function readWholeSound(who: string, resp: Response, { text, rate: usual }: { readonly text: string; readonly rate: number }): Promise<SpokenSound> {
  const pieces: Buffer[] = [];
  let rate = usual;
  const file = await readSoundInPieces(who, resp, { text, rate, onPiece: ({ mimeType, audioBase64 }) => {
    rate = rateOfRawSpeech(mimeType) ?? rate;
    pieces.push(Buffer.from(audioBase64, 'base64'));
  } });
  if (file) return file;
  const sound = Buffer.concat(pieces);
  return { mimeType: 'audio/wav', audioBase64: Buffer.concat([wavHeader(sound.length, rate), sound]).toString('base64') };
}
