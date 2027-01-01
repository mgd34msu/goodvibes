/**
 * Hearing live over `/realtime`, for writing down only: the sound goes to the server as it comes, and the server says when
 * somebody begins and stops to speak, and what was said. Looked up on 2026-12-29:
 *
 * OpenAI (developers.openai.com/api/docs/guides/realtime-transcription, and the lists of its events): a session of the type
 *   `transcription`, everything below `audio.input`, plain numbers, 24,000 in a second.
 * Speaches (src/speaches/types/realtime.py): the older form with everything beside each other, the same sound. It says
 *   `intent=transcription` in the address, wants every field of `turn_detection`, and writes down when somebody has stopped.
 * speech-to-speech of Hugging Face (src/speech_to_speech/api/openai_realtime/README.md): the form of OpenAI, but only for
 *   whole conversations. What its own model answers is cancelled.
 *
 * The first thing a server says, `session.created`, shows which form it takes.
 */
import { errorTextIn, unrefTimer } from '@goodvibes/contracts';
import { PCM_RATE } from '@goodvibes/contracts/wav';
import { SILENCE_MS } from '@goodvibes/sandbox';
import { listIn } from '../providers/voice-lists.ts';
import { belowVersion } from './openai-like.ts';
import type { ServerAt } from './server-kinds.ts';

const SENT_RATE = 24_000;
/** From how sure it has to be that it hears a voice, and how much from before the first word belongs to it: what OpenAI takes when nothing is said. */
const THRESHOLD = 0.5;
const BEFORE_MS = 300;
/** The name of what cancels the answer of the server's own model. A server says it with the problem it has with that. */
const CANCEL = 'cancel';

export interface LiveHearingWanted {
  readonly model?: string | undefined;
  /** In two letters. */
  readonly language?: string | undefined;
  /** The server tells of a silence of this length. */
  readonly silenceMs: number;
  /** With the name the server has for what is said now. */
  readonly onSpeech: (isSpeaking: boolean, id: string | undefined) => void;
  /** What was said from one time somebody began to the next time they stopped. Without `isWhole` it is only the beginning. */
  readonly onText: (text: string, isWhole: boolean, id: string | undefined) => void;
  /** It couldn't write that down. */
  readonly onUnwritten: (why: Error, id: string | undefined) => void;
  /** The connection is gone, or the server doesn't do this. */
  readonly onLost: (why: Error) => void;
}

export interface LiveEar {
  /** 16-bit numbers, `PCM_RATE` in a second. */
  readonly push: (sound: Buffer) => void;
  readonly close: () => void;
}

const pathOf = (at: ServerAt, model: string | undefined): string =>
  belowVersion(at, `/realtime?intent=transcription${model ? `&model=${encodeURIComponent(model)}` : ''}`);

function readEvent(data: unknown): object | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const event: unknown = JSON.parse(data);
    return event && typeof event === 'object' ? event : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a server greets whoever wants to be heard live. */
export function whetherHearsLive(at: ServerAt, model: string | undefined): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = at.openSocket(pathOf(at, model));
    const end = (hears: boolean): void => {
      clearTimeout(silence);
      at.signal.removeEventListener('abort', stop);
      socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      resolve(hears);
    };
    const stop = (): void => {
      end(false);
      reject(at.signal.reason);
    };
    const silence = setTimeout(() => end(false), SILENCE_MS);
    unrefTimer(silence);
    socket.onmessage = ({ data }: MessageEvent<unknown>) => end(listIn(readEvent(data), 'type') === 'session.created');
    socket.onerror = socket.onclose = () => end(false);
    at.signal.addEventListener('abort', stop, { once: true });
    if (at.signal.aborted) stop();
  });
}

/** Makes three numbers of two, across the ends of the pieces. */
class Raise {
  private last = 0;
  private hasHalf = false;

  next(sound: Buffer): Buffer {
    const samples = Math.floor(sound.length / 2);
    const out = Buffer.alloc(Math.ceil(((samples + 1) * SENT_RATE) / PCM_RATE) * 2 + 2);
    let at = 0;
    const put = (value: number): void => { at = out.writeInt16LE(Math.round(value), at); };
    for (let i = 0; i < samples; i += 1) {
      const now = sound.readInt16LE(i * 2);
      // At 0, 2/3 and 4/3 of each two numbers
      if (this.hasHalf) put(this.last + (now - this.last) / 3);
      else {
        put(this.last);
        put(this.last + ((now - this.last) * 2) / 3);
      }
      this.hasHalf = !this.hasHalf;
      this.last = now;
    }
    return out.subarray(0, at);
  }
}

/** What the session has to be, in the form of the server. */
function sessionFor(created: unknown, { model, language, silenceMs }: LiveHearingWanted): object {
  const turns = { type: 'server_vad', threshold: THRESHOLD, prefix_padding_ms: BEFORE_MS, silence_duration_ms: silenceMs };
  const transcription = { ...(model ? { model } : {}), ...(language ? { language } : {}) };
  if (listIn(created, 'audio') === undefined && listIn(created, 'type') === undefined) {
    return { input_audio_format: 'pcm16', input_audio_transcription: transcription, turn_detection: { ...turns, create_response: false } };
  }
  const isConversation = listIn(created, 'type') === 'realtime';
  return {
    type: isConversation ? 'realtime' : 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: SENT_RATE },
        transcription,
        turn_detection: isConversation ? { ...turns, create_response: false, interrupt_response: false } : turns,
      },
    },
  };
}

export function hearLive(at: ServerAt, wanted: LiveHearingWanted): LiveEar {
  const socket = at.openSocket(pathOf(at, wanted.model));
  const raise = new Raise();
  /** What was said before the server was ready. */
  let early: Buffer[] = [];
  let isReady = false;
  let isOver = false;
  /** The beginning of what is being written down, and what the server calls that. */
  let begun = '';
  let begunId: string | undefined;
  const send = (event: object): void => { if (socket.readyState === 1) socket.send(JSON.stringify(event)); };
  const append = (sound: Buffer): void => {
    const audio = raise.next(sound);
    if (audio.length > 0) send({ type: 'input_audio_buffer.append', audio: audio.toString('base64') });
  };
  const close = (): void => {
    if (isOver) return;
    isOver = true;
    clearTimeout(silence);
    at.signal.removeEventListener('abort', close);
    socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  };
  const lost = (why: Error): void => {
    if (isOver) return;
    close();
    wanted.onLost(why);
  };
  const silence = setTimeout(() => lost(new Error(`${at.who} did not answer for a minute`)), SILENCE_MS);
  unrefTimer(silence);
  const ready = (): void => {
    if (isReady) return;
    isReady = true;
    clearTimeout(silence);
    for (const sound of early) append(sound);
    early = [];
  };

  socket.onmessage = ({ data }: MessageEvent<unknown>) => {
    const event = readEvent(data);
    const itemId = listIn(event, 'item_id');
    const id = typeof itemId === 'string' ? itemId : undefined;
    switch (listIn(event, 'type')) {
      case 'session.created':
        send({ type: 'session.update', session: sessionFor(listIn(event, 'session'), wanted) });
        return;
      case 'session.updated':
        ready();
        return;
      case 'input_audio_buffer.speech_started':
        wanted.onSpeech(true, id);
        return;
      case 'input_audio_buffer.speech_stopped':
        wanted.onSpeech(false, id);
        return;
      case 'conversation.item.input_audio_transcription.delta': {
        const more = listIn(event, 'delta');
        if (typeof more !== 'string') return;
        begun = id === begunId ? begun + more : more;
        begunId = id;
        wanted.onText(begun, false, id);
        return;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const text = listIn(event, 'transcript');
        begun = '';
        wanted.onText(typeof text === 'string' ? text : '', true, id);
        return;
      }
      case 'conversation.item.input_audio_transcription.failed':
        begun = '';
        wanted.onUnwritten(new Error(`${at.who} could not write it down${reasonIn(event)}`), id);
        return;
      case 'response.created':
        // The agent of the chat answers
        send({ type: 'response.cancel', event_id: CANCEL });
        return;
      case 'error': {
        // That answer was over already
        if (listIn(listIn(event, 'error'), 'event_id') === CANCEL) return;
        const why = new Error(`${at.who} reports a problem${reasonIn(event)}`);
        if (isReady) wanted.onUnwritten(why, undefined);
        else lost(why);
        return;
      }
      default:
    }
  };
  const isGone = (): void => lost(new Error(isReady ? `The connection to ${at.who} broke off` : `${at.who} can't be reached to hear live`));
  socket.onerror = isGone;
  socket.onclose = isGone;
  at.signal.addEventListener('abort', close, { once: true });
  if (at.signal.aborted) close();

  return {
    push: (sound) => {
      if (isOver) return;
      if (isReady) append(sound);
      else early.push(sound);
    },
    close,
  };
}

function reasonIn(event: unknown): string {
  const said = errorTextIn(listIn(event, 'error'));
  return said ? `: ${said}` : '';
}
