/**
 * A call: the person talks with the agent of a chat, and hears its answers. The app listens and plays, the service writes
 * down what was said, sends it into the chat and has the answer read aloud while it is still being written.
 */

export const SPOKEN_CALLS = {
  /** `BeginCall` → `BegunCall`. There is one call for a chat: where it was made before, it is over. */
  start: 'voice.call.start',
  /** `CallSound` → `TakenSound` */
  sound: 'voice.call.sound',
  /** `CallWords` → `{ taken: boolean }`, for a browser that understands speech itself. False for GoodVibes' own voice. */
  say: 'voice.call.say',
  /** `CallNewsWanted` → `{ news: CallNews[] }`. Waits a while when there are none. */
  next: 'voice.call.next',
  /** `{ callId }` → `{ ended: boolean }` */
  end: 'voice.call.end',
} as const;

export interface BeginCall {
  /** Named by the app, which takes it up again under this name when the service was restarted. */
  readonly callId: string;
  readonly sessionId: string;
  /** What the person speaks, such as "de-DE". */
  readonly language?: string | undefined;
  /** The service that reads aloud, and its voice. */
  readonly provider?: string | undefined;
  readonly voice?: string | undefined;
}

export interface BegunCall {
  /** A speech service writes down what is said. Without one the browser has to understand it. */
  readonly writesDown: boolean;
  /** A speech service reads aloud. Without one the browser has to. */
  readonly readsAloud: boolean;
}

/** A piece of what the person says, as `PCM`. */
export interface CallSound {
  readonly callId: string;
  /** Counted up with each thing the person says. */
  readonly utterance: number;
  /** Where in it the piece begins, in bytes. */
  readonly offset: number;
  readonly dataBase64: string;
  /** Nobody has spoken for so long at the end of it. */
  readonly quietMs?: number | undefined;
  /** It was begun while GoodVibes spoke, so it may be GoodVibes' own voice out of the loudspeaker. */
  readonly isOverSpeech?: boolean | undefined;
}

export interface TakenSound {
  /** So many bytes of it are here. */
  readonly received: number;
  /** It was over at this place already. What was said after that is the next thing. */
  readonly endedAt?: number | undefined;
}

export interface CallWords {
  readonly callId: string;
  readonly utterance: number;
  readonly text: string;
  readonly isOverSpeech?: boolean | undefined;
}

export interface CallNewsWanted {
  readonly callId: string;
  /** The last one that is here. */
  readonly after: number;
  /** The last piece of speech that was played to its end. The service makes only a few more than that. */
  readonly played: number;
}

export type CallNewsItem =
  /** What was understood so far. With `isSent` the thought was over, and it is on its way to the agent. */
  | { readonly type: 'heard'; readonly utterance: number; readonly text: string; readonly isSent: boolean }
  /** Nobody spoke, or only GoodVibes itself. */
  | { readonly type: 'nothing'; readonly utterance: number; readonly isOwnVoice: boolean }
  /** The next thing to say. Without a sound the voice of the browser says it. */
  | {
    readonly type: 'speech';
    readonly text: string;
    readonly sound?: { readonly mimeType: string; readonly audioBase64: string } | undefined;
    /** By its name, "Persian", when no speech service has a voice for it. */
    readonly noVoiceFor?: string | undefined;
  }
  /** What was not said yet is not to be said any more. */
  | { readonly type: 'hush' }
  | {
    readonly type: 'problem';
    readonly of: 'hearing' | 'speaking' | 'sending';
    readonly text: string;
    /** What was said, when it did not get into the chat. */
    readonly said?: string | undefined;
  }
  /** The call goes on in another window or on another device. */
  | { readonly type: 'moved' };

/** Numbered from 1. */
export type CallNews = CallNewsItem & { readonly n: number };

/** Its words. Scripts that write without spaces are taken sign by sign. */
const wordsOf = (text: string): string[] =>
  text.normalize('NFKC').toLowerCase().match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}])[\p{L}\p{M}\p{N}'’])+/gu) ?? [];

/** So many of the words stand in the others, in the same order. */
function inOrder(words: readonly string[], others: readonly string[]): number {
  let row = new Array<number>(others.length + 1).fill(0);
  for (const word of words) {
    const next = [0];
    for (const [i, other] of others.entries()) next.push(word === other ? row[i]! + 1 : Math.max(row[i + 1]!, next[i]!));
    row = next;
  }
  return row[others.length]!;
}

/**
 * Whether what was heard is only GoodVibes' own voice out of the loudspeaker: its words stand in what was being said, near
 * each other and in the same order. One or two words don't tell, because an answer repeats a word of the question:
 * those count as its own only with `isLikely`, when its voice was heard before in this call.
 */
export function isOwnVoice(heard: string, spoken: string, isLikely: boolean): boolean {
  const words = wordsOf(heard);
  const others = wordsOf(spoken);
  if (words.length === 0 || others.length === 0 || (words.length < 3 && !isLikely)) return false;
  const width = Math.ceil(words.length * 1.5) + 2;
  const needed = words.length * 0.75;
  for (let from = 0; from < others.length; from += Math.floor(width / 3)) {
    if (inOrder(words, others.slice(from, from + width)) >= needed) return true;
  }
  return false;
}
