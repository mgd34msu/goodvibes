/**
 * The kinds of speech servers somebody can run themselves, behind one interface. Another kind is one more file here, and
 * a line in `SERVER_KINDS`.
 */
import type { SpeechServerKind, SpeechServerSkills, SpeechVoices } from '@goodvibes/contracts';
import type { SpokenSound } from '../providers/speech-response.ts';
import type { TakesPiece } from '../providers/audio-stream.ts';
import { OPENAI_LIKE } from './openai-like.ts';
import { PIPER_SERVER } from './piper.ts';
import type { LiveEar, LiveHearingWanted } from './realtime.ts';
import { WHISPER_SERVER } from './whisper.ts';
import { WHISPER_CPP } from './whisper-cpp.ts';

export interface ServerRequest {
  readonly headers?: Record<string, string> | undefined;
  readonly body?: string | Uint8Array<ArrayBuffer> | undefined;
  readonly formData?: FormData | undefined;
  /** It has nothing to think about before it answers. */
  readonly isShort?: boolean | undefined;
}

/** A server at its address. What it is asked for goes nowhere else. */
export interface ServerAt {
  /** As it is named in what the person reads. */
  readonly who: string;
  readonly url: URL;
  /** Whoever wrote the address means it as it stands. */
  readonly isExact: boolean;
  readonly key?: string | undefined;
  readonly signal: AbortSignal;
  /** Asks it for something below its address, or at a path from its root. It may take as long as the connection stands. */
  readonly ask: (method: 'GET' | 'POST', path: string, request?: ServerRequest) => Promise<Response>;
  readonly openSocket: (path: string) => WebSocket;
}

export interface SoundToWrite {
  readonly sound: Buffer<ArrayBuffer>;
  readonly mimeType: string;
  /** In two letters. Without it the server finds it out. */
  readonly language?: string | undefined;
  readonly model?: string | undefined;
}

export interface TextToRead {
  readonly text: string;
  readonly voice?: string | undefined;
  readonly model?: string | undefined;
  /** Of the text: "de-DE" */
  readonly language?: string | undefined;
  /** Whether the server takes the name of a language. */
  readonly takesLanguage?: boolean | undefined;
  /** Takes the sound while it is still being spoken. Then there is no answer. */
  readonly onPiece?: TakesPiece | undefined;
}

export interface ServerKind {
  /** What a server can do. Nothing when it is of another kind. It throws when nothing answers there. */
  readonly look: (at: ServerAt) => Promise<SpeechServerSkills | undefined>;
  readonly voices?: (at: ServerAt, model: string | undefined) => Promise<SpeechVoices>;
  readonly writeDown?: (at: ServerAt, sound: SoundToWrite) => Promise<string>;
  /** Plain sound is best recorded for it: of other recordings `writeDown` makes WAV only where it can. */
  readonly readsOnlyWav?: boolean;
  readonly readAloud?: (at: ServerAt, text: TextToRead) => Promise<SpokenSound | undefined>;
  readonly hearLive?: (at: ServerAt, wanted: LiveHearingWanted) => LiveEar;
}

/** In the order in which a server is asked whether it is one of them. */
export const SERVER_KINDS: Readonly<Record<SpeechServerKind, ServerKind>> = {
  openai: OPENAI_LIKE,
  'whisper-cpp': WHISPER_CPP,
  piper: PIPER_SERVER,
  whisper: WHISPER_SERVER,
};

/** Asks what a server can do, by trying one kind after the other. */
export async function lookAt(at: ServerAt): Promise<SpeechServerSkills> {
  for (const kind of Object.values(SERVER_KINDS)) {
    const can = await kind.look(at);
    if (can) return can;
  }
  throw new Error(`${at.who} answers, but it is no speech server GoodVibes knows. It has to take one of the interfaces that are described in the docs.`);
}
