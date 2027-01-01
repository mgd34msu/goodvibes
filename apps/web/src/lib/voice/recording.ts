/**
 * Recording with the microphone of this browser for as long as it takes. The sound goes to the service while it is
 * recorded, in parts that each speech service takes, so nothing of it is lost with this page. Loaded with the first
 * recording.
 */
import { LostAnswerError, type GoodVibesClient } from '@goodvibes/client-runtime';
import { LONGEST_PART_MS, PART_MAY_END_MS, joinSpoken, type RecordingPiece } from '@goodvibes/contracts/recordings';
import { PCM, PCM_RATE, wavHeader } from '@goodvibes/contracts/wav';
import { blobAsBase64 } from '../file-bytes.ts';
import { isRpcNotFound } from '../rpc-helpers.ts';
import { StepUpCancelledError, isStepUpCancelledError, isStepUpRequiredError, unwrapStepUpRawClient } from '../step-up-rpc.ts';
import { selectSupportedAudioMimeType } from './wake-settings.ts';

/** So often the browser hands over what it has recorded. */
const PIECE_MS = 250;
/** Of the sound goes into one call at most. */
const PIECE_BYTES = 1_000_000;
/**
 * Pieces don't wait for the answer to the one before: what was said last would be lost with a page that is closed on a
 * slow line. After 8 s without an answer the line may be gone, and what comes then goes as one piece.
 */
const MOST_ON_THE_WAY = 8_000 / PIECE_MS;
/** Enough for speech, and small on the line. */
const BITS_PER_SECOND = 64_000;
/** Quieter than this is no speech, in a sound from 0 to 1. */
const SILENCE = 0.015;
/** After this much quiet a spoken command is over. */
const QUIET_MS = 1_300;
/** So long the loudest moment counts for what is quiet. */
const REMEMBERED_MS = 10_000;
/** Speech has pauses in this time. What sounds the same all through it is a fan or an engine. */
const STEADY_MS = 3_000;
/** For whoever thinks before the first word. */
const FIRST_WORD_MS = 10_000;
/** So long the microphone may still hear the sound that answers the wake phrase. */
const CHIME_MS = 500;

const readsSound = (): boolean => typeof AudioContext !== 'undefined' && 'audioWorklet' in AudioContext.prototype;

export const canRecord = (): boolean => selectSupportedAudioMimeType() !== undefined || readsSound();

/** What hands the sound of the microphone to the page. */
export const soundReaderUrl = async (): Promise<string> => (await import('./sound-reader.worklet.ts?worker&url')).default;

/** What is said after a wake phrase follows it at once, so what records it is here before. */
export const fetchSoundReader = (): void => { if (readsSound()) void soundReaderUrl().then((url) => fetch(url)).catch(() => {}); };

if (selectSupportedAudioMimeType() === undefined) fetchSoundReader();

/** Waits for the connection, however long it is gone, or until `stop`. */
export const untilConnected = (client: GoodVibesClient, stop?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const look = (): void => {
    if (client.getState().connection !== 'connected' && !stop?.aborted) return;
    drop();
    stop?.removeEventListener('abort', look);
    resolve();
  };
  const drop = client.subscribeState(look);
  stop?.addEventListener('abort', look);
  look();
});

/** Makes a call until it is answered, however long the connection is gone. Who calls shows that it goes on. */
export async function callUntilAnswered<T>(client: GoodVibesClient, method: string, params: object): Promise<T> {
  for (;;) {
    try {
      return await client.call<T>(method, params, { isRepeatable: true, isShown: true });
    } catch (err) {
      if (!(err instanceof LostAnswerError)) throw err;
      await untilConnected(client);
    }
  }
}

/** Whether somebody has just pressed something, and can be asked for the passkey. Not any more once the line was lost. */
export class Attention {
  private isThere: boolean;
  /** Nobody is waited for any longer. */
  readonly end: () => void;

  constructor(private readonly client: GoodVibesClient, hasPressed: boolean) {
    this.isThere = hasPressed && client.getState().connection === 'connected';
    this.end = client.subscribeState(({ connection }) => { if (connection !== 'connected') this.isThere = false; });
  }

  /** Has sound written down. Where the passkey is needed and nobody can be asked, a recording stays with the service. */
  async writeDown(params: { readonly recordingId: string; readonly language: string } | { readonly audioBase64: string; readonly mimeType: string; readonly language: string }): Promise<string> {
    try {
      return (await callUntilAnswered<{ readonly text?: string }>(unwrapStepUpRawClient(this.client), 'voice.transcribe', params)).text ?? '';
    } catch (err) {
      if (!isStepUpRequiredError(err)) throw err;
      if (!this.isThere) throw new StepUpCancelledError();
      return (await this.client.call<{ readonly text?: string }>('voice.transcribe', params, { isShown: true })).text ?? '';
    }
  }
}

/** Whether somebody has stopped speaking, by how loud it is and was. */
export class Quiet {
  private heard: { readonly level: number; readonly at: number }[] = [];
  private now = 0;
  private quietMs = 0;
  private hasSpoken = false;

  /** @param level of the last `ms`, undefined when the browser doesn't tell */
  isOver(level: number | undefined, ms: number): boolean {
    this.now += ms;
    if (level === undefined) {
      this.heard = [];
      this.quietMs = 0;
      return false;
    }
    if (this.now <= CHIME_MS) return false;
    this.heard = [...this.heard.filter(({ at }) => at > this.now - REMEMBERED_MS), { level, at: this.now }];
    const levels = this.heard.map((one) => one.level);
    const loudest = Math.max(...levels);
    this.quietMs = level < Math.max(SILENCE, loudest * 0.2) ? this.quietMs + ms : 0;
    // Speech is louder than what was before it or comes after it, and a fan never is
    this.hasSpoken ||= loudest >= SILENCE && loudest > Math.min(...levels) * 2;
    if (!this.hasSpoken && this.now < FIRST_WORD_MS) return false;
    if (this.quietMs >= QUIET_MS) return true;
    if (this.heard[0]!.at > this.now - STEADY_MS) return false;
    const lately = this.heard.filter(({ at }) => at >= this.now - STEADY_MS).map((one) => one.level);
    return Math.max(...lately) <= Math.min(...lately) * 1.5;
  }
}

/** How loud it is right now. Undefined where the browser doesn't tell, or not yet. */
function levelOf(stream: MediaStream): { readonly now: () => number | undefined; readonly close: () => void } {
  try {
    const context = new AudioContext();
    if (context.state !== 'running') void context.resume().catch(() => {});
    const analyser = context.createAnalyser();
    // A third of a second: all that came since the last piece
    analyser.fftSize = 16_384;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    return {
      now: () => {
        if (context.state !== 'running') return undefined;
        analyser.getFloatTimeDomainData(samples);
        return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
      },
      close: () => { void context.close().catch(() => {}); },
    };
  } catch {
    return { now: () => undefined, close: () => {} };
  }
}

/** Whether a part may end now. The longer it is, the less quiet it has to be. */
function mayEnd(ms: number, level: number | undefined, levels: readonly number[]): boolean {
  if (ms >= LONGEST_PART_MS - PIECE_MS) return true;
  if (ms < PART_MAY_END_MS || level === undefined) return false;
  const rank = 0.1 + 0.9 * ((ms - PART_MAY_END_MS) / (LONGEST_PART_MS - PART_MAY_END_MS));
  return level <= [...levels].sort((a, b) => a - b)[Math.min(levels.length - 1, Math.floor(rank * levels.length))]!;
}

interface SoundPart {
  pieces: Blob[];
  durationMs: number;
  mimeType: string;
  isOver: boolean;
}

/** What of a part is on its way to the service. */
interface Way {
  /** So many have no answer yet. */
  pieces: number;
  /** So many bytes are there. */
  received: number;
  /** One came before the one it follows, so the service has not taken it. */
  isPieceMissing: boolean;
  failure: { readonly why: unknown } | undefined;
}

/** A recording on its way to the service. */
export class SentRecording {
  readonly id = `dict_${crypto.randomUUID()}`;
  private readonly parts: SoundPart[] = [];
  private isOver = false;
  private wake: () => void = () => {};
  /** A service up to 4.4.0 keeps no recordings: it gets the parts when somebody wants the text. */
  private isKept = true;
  private isOff = false;
  private isAnythingSent = false;
  private readonly sent: Promise<void>;

  /** @param onProblem the service takes no more, and why */
  constructor(private readonly client: GoodVibesClient, private readonly language: string, onProblem: (err: unknown) => void) {
    this.sent = this.send().catch(async (err: unknown) => {
      if (!isRpcNotFound(err)) {
        onProblem(err);
        return;
      }
      this.isKept = false;
      await callUntilAnswered(client, 'voice.providers', {}).catch((none: unknown) => {
        if (!isRpcNotFound(none)) return;
        this.isOff = true;
        onProblem(new Error('Voice is not switched on in GoodVibes\' settings'));
      });
    });
  }

  begin(): SoundPart {
    const part: SoundPart = { pieces: [], durationMs: 0, mimeType: '', isOver: false };
    this.parts.push(part);
    return part;
  }

  /** Something has changed: there is more, or a part is over. */
  more(): void {
    this.wake();
  }

  end(): void {
    this.isOver = true;
    this.wake();
  }

  private async send(): Promise<void> {
    for (let index = 0; ; index += 1) {
      let offset = 0;
      const way: Way = { pieces: 0, received: 0, isPieceMissing: false, failure: undefined };
      for (;;) {
        if (way.failure) throw way.failure.why;
        if (way.isPieceMissing && way.pieces === 0) {
          offset = way.received;
          way.isPieceMissing = false;
        }
        const part = this.parts[index];
        const sound = new Blob(part?.pieces);
        if (part && sound.size > offset && !way.isPieceMissing && way.pieces < MOST_ON_THE_WAY) {
          const end = Math.min(sound.size, offset + PIECE_BYTES);
          this.sendPiece(way, end, {
            recordingId: this.id,
            part: index,
            offset,
            mimeType: part.mimeType,
            dataBase64: await blobAsBase64(sound.slice(offset, end), 'The recording'),
            durationMs: Math.round(part.durationMs),
            language: this.language,
          });
          offset = end;
        } else if (way.pieces === 0 && part?.isOver) {
          part.pieces = [];
          break;
        } else if (way.pieces === 0 && this.isOver) {
          return;
        } else {
          await new Promise<void>((resolve) => { this.wake = resolve; });
        }
      }
    }
  }

  private sendPiece(way: Way, end: number, piece: RecordingPiece): void {
    way.pieces += 1;
    // The first piece begins the recording. One that comes before it is refused, and goes again.
    const isAhead = !this.isAnythingSent && piece.offset > 0;
    void callUntilAnswered<{ readonly received: number }>(this.client, 'voice.recordings.add', piece).then(({ received }) => {
      this.isAnythingSent = true;
      way.received = Math.max(way.received, received);
      if (received < end) way.isPieceMissing = true;
    }, (why: unknown) => {
      if (isAhead) way.isPieceMissing = true;
      else way.failure ??= { why };
    }).finally(() => {
      way.pieces -= 1;
      this.wake();
    });
  }

  /**
   * What was said, once the recording is over. The service keeps the sound until `drop`.
   * @param hasPressed the person has just ended it
   */
  async text(hasPressed: boolean): Promise<string> {
    const attention = new Attention(this.client, hasPressed);
    try {
      await this.sent;
      if (this.isKept) {
        if (!this.isAnythingSent) return '';
        try {
          return (await attention.writeDown({ recordingId: this.id, language: this.language })).trim();
        } catch (err) {
          // Without the passkey the service hasn't heard yet that nothing more comes
          if (isStepUpCancelledError(err)) void untilConnected(this.client).then(() => this.leave());
          throw err;
        }
      }
      if (this.isOff) return '';
      const texts: string[] = [];
      for (const { pieces, mimeType } of this.parts) {
        if (pieces.length === 0) continue;
        const sound = new Blob(pieces);
        const isPcm = mimeType === PCM;
        const audioBase64 = await blobAsBase64(isPcm ? new Blob([wavHeader(sound.size, PCM_RATE), sound]) : sound, 'The recording');
        texts.push(await attention.writeDown({ audioBase64, mimeType: isPcm ? 'audio/wav' : mimeType, language: this.language }));
      }
      return joinSpoken(texts);
    } finally {
      attention.end();
    }
  }

  /** The text has got where it belongs. */
  drop(): void {
    if (this.isKept && this.isAnythingSent) void callUntilAnswered(this.client, 'voice.recordings.discard', { recordingId: this.id }).catch(() => {});
  }

  /** Nothing more comes from this page. Without this the service waits a while for it. */
  leave(): void {
    if (this.isKept && this.isAnythingSent) void this.client.call('voice.recordings.stop', { recordingId: this.id }).catch(() => {});
  }
}

interface Task {
  readonly stream: MediaStream;
  readonly stop: AbortSignal;
  /** The first of the sound is there. */
  readonly onBegun: () => void;
  /** It also ends when nothing more is said. */
  readonly untilQuiet: boolean;
  /** What writes it down reads no files of a browser. */
  readonly isPlain: boolean;
}

/** Records until `stop`. Gives back why it ended before that, if it did. Throws when it can't begin. */
export function recordInto(sent: SentRecording, task: Task): Promise<string | undefined> {
  const wanted = task.isPlain && readsSound() ? undefined : selectSupportedAudioMimeType();
  return wanted === undefined ? recordSound(sent, task) : recordFiles(sent, task, wanted);
}

/**
 * For a speech service that reads only that, and for a browser that records neither WebM nor Ogg: what it makes instead
 * some services can't read, but plain sound they all do.
 */
async function recordSound(sent: SentRecording, { stream, stop, onBegun, untilQuiet }: Task): Promise<string | undefined> {
  let context: AudioContext | undefined;
  const letGo = (): void => {
    for (const track of stream.getTracks()) track.stop();
    void context?.close().catch(() => {});
    sent.end();
  };
  let reader: AudioWorkletNode;
  try {
    // At the rate of the sound card, as Firefox takes no microphone for another one. The reader makes `PCM_RATE` of it
    const opened = new AudioContext();
    context = opened;
    await opened.audioWorklet.addModule(await soundReaderUrl());
    reader = new AudioWorkletNode(opened, 'sound-reader', { channelCount: 1, channelCountMode: 'explicit' });
    // Some browsers only run what leads to the speakers. It gives them silence
    opened.createMediaStreamSource(stream).connect(reader).connect(opened.destination);
    const goOn = (): void => { if (opened.state !== 'running' && opened.state !== 'closed') void opened.resume().catch(() => {}); };
    goOn();
    // As after a call on a phone
    opened.onstatechange = goOn;
  } catch (err) {
    letGo();
    throw err;
  }

  return new Promise((resolve) => {
    const quiet = untilQuiet ? new Quiet() : undefined;
    const beginPart = (): SoundPart => Object.assign(sent.begin(), { mimeType: PCM });
    let part = beginPart();
    let levels: number[] = [];
    let waiting: Int16Array<ArrayBuffer>[] = [];
    let isOver = false;

    const handOver = (): void => {
      const samples = waiting.reduce((sum, piece) => sum + piece.length, 0);
      if (samples === 0) return;
      const power = waiting.reduce((sum, piece) => piece.reduce((of, sample) => of + (sample / 32_768) ** 2, sum), 0);
      const level = Math.sqrt(power / samples);
      const ms = samples / (PCM_RATE / 1000);
      part.pieces.push(new Blob(waiting));
      part.durationMs += ms;
      waiting = [];
      levels.push(level);
      sent.more();
      if (isOver) return;
      if (quiet?.isOver(level, ms)) end();
      else if (mayEnd(part.durationMs, level, levels)) {
        part.isOver = true;
        sent.more();
        part = beginPart();
        levels = [];
      }
    };
    const end = (why?: string): void => {
      if (isOver) return;
      isOver = true;
      window.removeEventListener('pagehide', leave);
      handOver();
      part.isOver = true;
      letGo();
      resolve(why);
    };
    const leave = (): void => {
      end('The page was closed');
      sent.leave();
    };
    let hasBegun = false;
    reader.port.onmessage = ({ data }: MessageEvent<Int16Array<ArrayBuffer>>) => {
      if (isOver) return;
      if (!hasBegun) onBegun();
      hasBegun = true;
      waiting.push(data);
      if (waiting.length * data.length >= PIECE_MS * (PCM_RATE / 1000)) handOver();
    };
    reader.onprocessorerror = () => end('The browser could not go on recording');
    for (const track of stream.getTracks()) track.addEventListener('ended', () => end('The microphone is not there any more'));
    window.addEventListener('pagehide', leave);
    if (stop.aborted) end();
    else stop.addEventListener('abort', () => end(), { once: true });
  });
}

/** Records with the recorder of the browser, a file for each part. */
function recordFiles(sent: SentRecording, { stream, stop, onBegun, untilQuiet }: Task, mimeType: string): Promise<string | undefined> {
  const meter = levelOf(stream);
  return new Promise<string | undefined>((resolve, reject) => {
    let current: MediaRecorder | undefined;
    let isEnding = false;
    let why: string | undefined;
    const quiet = untilQuiet ? new Quiet() : undefined;

    const letGo = (): void => {
      window.removeEventListener('pagehide', leave);
      for (const track of stream.getTracks()) track.stop();
      meter.close();
      sent.end();
    };
    const end = (reason?: string): void => {
      if (isEnding) return;
      isEnding = true;
      why = reason;
      if (current && current.state !== 'inactive') current.stop();
    };
    const leave = (): void => {
      end('The page was closed');
      sent.leave();
    };
    const next = (): void => {
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: BITS_PER_SECOND });
      const before = current;
      const part = sent.begin();
      const levels: number[] = [];
      const begunAt = performance.now();
      let lastAt = begunAt;
      recorder.ondataavailable = ({ data }) => {
        const now = performance.now();
        if (data.size > 0) {
          part.pieces.push(data);
          part.durationMs = now - begunAt;
          part.mimeType = mimeType;
          sent.more();
        }
        const level = meter.now();
        const ms = now - lastAt;
        lastAt = now;
        if (level !== undefined) levels.push(level);
        if (recorder !== current || isEnding) return;
        if (quiet?.isOver(level, ms)) end();
        else if (mayEnd(now - begunAt, level, levels)) goOn();
      };
      // It ends by itself after this, with what it has
      recorder.onerror = () => { why ??= 'The browser could not go on recording'; };
      recorder.onstop = () => {
        part.isOver = true;
        sent.more();
        if (recorder !== current) return;
        if (!isEnding) why ??= stream.active ? 'The browser has ended the recording' : 'The microphone is not there any more';
        isEnding = true;
        letGo();
        resolve(why);
      };
      // For a moment both of them record, so that nothing is lost between two parts
      recorder.onstart = () => { if (before && before.state !== 'inactive') before.stop(); };
      recorder.start(PIECE_MS);
      current = recorder;
    };
    const goOn = (): void => {
      try {
        next();
      } catch {
        end('The browser could not go on recording');
      }
    };

    try {
      next();
    } catch (err) {
      letGo();
      reject(err);
      return;
    }
    onBegun();
    window.addEventListener('pagehide', leave);
    if (stop.aborted) end();
    else stop.addEventListener('abort', () => end(), { once: true });
  });
}
