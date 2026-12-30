/**
 * Calls: the person talks with the agent of a chat, and hears its answers. The app sends the sound while the person
 * speaks. At each pause it is written down at once, so that the text is there already when the thought turns out to be
 * over. Then it goes into the chat as a message, and each finished sentence of the answer is read aloud while the rest is
 * still being written.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  LONGEST_PART_MS,
  PART_MAY_END_MS,
  RefusedError,
  isOwnVoice,
  joinSpoken,
  lastChars,
  unrefTimer,
  type BeginCall,
  type CallNews,
  type CallNewsItem,
  type CallNewsWanted,
  type CallSound,
  type CallWords,
  type SessionEvent,
  type TakenSound,
} from '@goodvibes/contracts';
import { PCM_RATE, wavHeader } from '@goodvibes/contracts/wav';
import { CALL_NOTE, cutShortNote, phraseIn, type CallPhrase } from './call-words.ts';
import { Loudness, SILENCE_RMS, samplesOf, type SpeechPart } from './capture/recordings.ts';
import type { SpokenSound } from './providers/answers.ts';
import { NoSpeechServiceError, NoVoiceError } from './providers/voices.ts';
import { TtsTextChunker } from './spoken-turn.ts';

/** After a sentence with an end the thought is over when nobody has spoken for so long. */
const PAUSE_AFTER_SENTENCE_MS = 650;
/** Whoever stops in the middle of a sentence is still thinking about its end. */
const PAUSE_IN_SENTENCE_MS = 1_300;
/** Whoever goes on so soon after the thought was taken for over makes longer pauses than most. */
const WENT_ON_WITHIN_MS = 1_500;
const MOST_PATIENCE = 2.5;
/** From this length on a part is not written down once more when the person goes on after a pause. */
const WHOLE_PART_MS = 15_000;
/** So many pieces are read aloud ahead of the one that is played: enough for no gap, and few for nothing after an interruption. */
const PIECES_AHEAD = 3;
const PIECES_AT_ONCE = 2;
/** When the words of a reply stop for so long after a full stop, the sentence is spoken. The next words may be minutes away. */
const SETTLED_AFTER_MS = 150;
/** So long a question for news waits. The app asks again at once. */
const NEWS_WAIT_MS = 8_000;
/** The app asks all the time. After so long without a question it is gone. */
const GONE_AFTER_MS = 60_000;
/** Silence in which work goes on: after so long the person is told, and then after twice as long every time. */
const STILL_AFTER_MS = 6_000;
const STILL_AGAIN_AFTER_MS = 30_000;
/** So much of what was spoken last tells the language of the next sentence. */
const MESSAGE_CHARS = 2_000;
/** So much of an answer tells the agent where it was interrupted. */
const HEARD_CHARS = 120;

const bytesOf = (ms: number): number => ms * (PCM_RATE / 1000) * 2;
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const callOver = (): RefusedError => new RefusedError('CALL_OVER', 'This call is over');

/** Whether it ends like a whole sentence. Three dots stand for a pause. */
const isSentence = (text: string): boolean => /[.!?؟۔।॥။።。．！？｡]["'”’»」』)\]]*$/u.test(text) && !/\.\.["'”’»)\]]*$/u.test(text);

function loudnessOf(sound: Buffer): Loudness {
  const loudness = new Loudness(PCM_RATE);
  loudness.add(samplesOf(sound));
  return loudness;
}

/** What is done for a call is done as the one who is on it. */
type AsCaller = <T>(work: () => T) => T;

/** The chats, as far as a call needs them. */
export interface ChatsOfCalls {
  /** Sends what was said into the chat. With `isTakenIn` the reply that is being written goes on with it, and isn't stopped for it. */
  readonly send: (sessionId: string, text: string) => Promise<{ readonly isTakenIn: boolean }>;
  /** Tells everything that happens in a chat, the words of its replies as soon as they are there. */
  readonly follow: (sessionId: string, onEvent: (event: SessionEvent) => void) => () => void;
}

export interface CallServices {
  readonly writeDown: (sound: SpeechPart) => Promise<string>;
  readonly readAloud: (piece: Pick<BeginCall, 'language' | 'provider' | 'voice'> & {
    readonly text: string;
    /** What was spoken up to its end. */
    readonly message: string;
    readonly signal: AbortSignal;
  }) => Promise<SpokenSound>;
  /** The language of a text, or the one of the person when it doesn't tell. */
  readonly languageOf: (text: string, ofPerson: string | undefined) => string;
  /** Keeps what was said and could not be written down, or was cut off. */
  readonly keep: (pcm: Buffer, language: string | undefined) => void;
  /** The device whose request is being worked on. */
  readonly device: () => string;
  readonly chats: ChatsOfCalls;
  /** For tests, which do not wait. */
  readonly pauses?: { readonly afterSentence: number; readonly inSentence: number; readonly still: number } | undefined;
}

/** One try to write down what was said up to a pause. */
interface Trial {
  readonly upTo: number;
  readonly text: Promise<string>;
  readonly stop: AbortController;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

/** One thing the person says, from the first word to the pause after the last one. */
interface Utterance {
  readonly index: number;
  readonly isOverSpeech: boolean;
  readonly sound: Buffer[];
  bytes: number;
  /** The texts of its parts that aren't written down again, and where the one after them begins. */
  readonly texts: Promise<string>[];
  from: number;
  trial?: Trial | undefined;
  /** It was over there. */
  endedAt?: number | undefined;
}

/** A sentence to read aloud. */
interface Piece {
  readonly text: string;
  readonly stop: AbortController;
  /** The card that it belongs to. */
  readonly ofCard?: string | undefined;
  isBegun?: boolean;
  made?: { readonly sound?: SpokenSound | undefined; readonly noVoiceFor?: string | undefined } | undefined;
}

/** A reply that is being written. */
interface FollowedReply {
  readonly turnId: string;
  readonly chunker: TtsTextChunker;
  /** So much of its text is here. */
  end: number;
  /** The rest of it isn't said, because the person has spoken. */
  isHushed: boolean;
  /** What comes first is the rest of a sentence nobody has heard the beginning of. */
  unheard: string | undefined;
  /** It has stopped until a time, or until something happens elsewhere. */
  isWaiting?: boolean;
  settles?: ReturnType<typeof setTimeout> | undefined;
}

/** What the agent says of its code itself is enough, so nothing is said in place of it. */
const newChunker = (): TtsTextChunker => new TtsTextChunker('');
const replyFrom = (turnId: string, end = 0): FollowedReply =>
  ({ turnId, chunker: newChunker(), end, isHushed: false, unheard: end > 0 ? '' : undefined });

const wholeText = (text: string): string[] => {
  const chunker = newChunker();
  return [...chunker.push(text), ...chunker.flush()];
};

class SpokenCall {
  private news: CallNews[] = [];
  private lastNews = 0;
  /** Answers the question for news that waits. */
  private answer: (() => void) | undefined;
  private utterance: Utterance | undefined;
  private patience = 1;
  private sentAt = -Infinity;
  /** What was said is with the agent, which has not begun to answer. */
  private isAwaited = false;
  private reply: FollowedReply | undefined;
  /** What is still to be read aloud, in its order. */
  private pieces: Piece[] = [];
  /** What the app was given to say last. */
  private given: { readonly n: number; readonly text: string }[] = [];
  private played = 0;
  /** The speech service failed at this reply. The browser reads the rest of it. */
  private hasFailed = false;
  /** GoodVibes' own voice has come back out of the loudspeaker in this call. */
  private hasHeardItself = false;
  private message = '';
  /** The cards that wait for an answer. */
  private readonly cards = new Set<string>();
  /** The messages the assistant has sent by itself. */
  private readonly unasked = new Set<string>();
  private still: ReturnType<typeof setTimeout> | undefined;
  private stillCount = 0;
  private gone: ReturnType<typeof setTimeout> | undefined;
  /** The end of what was heard of an answer that was interrupted, until the agent is told. */
  private cutShort: string | undefined;
  /** The turn that knows of the call. */
  private toldTurn: string | undefined;
  private asCaller: AsCaller = (work) => work();
  private readonly unfollow: () => void;
  isOver = false;

  constructor(
    readonly begun: BeginCall,
    readonly device: string,
    private readonly services: CallServices,
    private readonly onEnd: () => void,
  ) {
    this.unfollow = services.chats.follow(begun.sessionId, (event) => { if (!this.isOver) this.onEvent(event); });
    this.isThere();
  }

  /** The app has just asked for something. */
  isThere(): void {
    clearTimeout(this.gone);
    if (this.isOver) return;
    const inContext = AsyncLocalStorage.snapshot();
    this.asCaller = (work) => inContext(work);
    this.gone = setTimeout(() => this.end(true), GONE_AFTER_MS);
    unrefTimer(this.gone);
  }

  private tell(item: CallNewsItem): number {
    this.lastNews += 1;
    this.news.push({ ...item, n: this.lastNews });
    this.answer?.();
    return this.lastNews;
  }

  /** What is new for the app. It waits a while when there is nothing. */
  async next({ after, played }: CallNewsWanted, signal?: AbortSignal): Promise<readonly CallNews[]> {
    this.answer?.();
    this.news = this.news.filter(({ n }) => n > after);
    if (played > this.played) {
      this.played = played;
      this.readOn();
    }
    if (this.news.length === 0 && !this.isOver) await this.untilNews(signal);
    return this.news;
  }

  private untilNews(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        if (this.answer === done) this.answer = undefined;
        resolve();
      };
      const timer = setTimeout(done, NEWS_WAIT_MS);
      unrefTimer(timer);
      this.answer = done;
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }

  // What the person says

  takeSound({ utterance: index, offset, dataBase64, quietMs, isOverSpeech }: CallSound): TakenSound {
    const before = this.utterance;
    // One that was over before, sent once more
    if (before && index < before.index) return { received: offset, endedAt: offset };
    if (before?.index !== index) {
      if (offset > 0) return { received: 0 };
      if (before && before.endedAt === undefined) this.finishNow(before);
      this.begins();
      this.utterance = { index, sound: [], bytes: 0, texts: [], from: 0, isOverSpeech: isOverSpeech === true };
    }
    const one = this.utterance!;
    if (one.endedAt !== undefined) return { received: one.endedAt, endedAt: one.endedAt };
    if (offset > one.bytes) return { received: one.bytes };
    const fresh = Buffer.from(dataBase64, 'base64').subarray(one.bytes - offset);
    if (fresh.length > 0) {
      this.goesOn(one);
      one.sound.push(fresh);
      one.bytes += fresh.length;
      this.cutLong(one);
    }
    if (quietMs !== undefined && !one.trial) this.isQuiet(one, Date.now() - quietMs);
    return { received: one.bytes };
  }

  /** The person speaks. When that is right after a thought was taken for over, it was not. */
  private begins(): void {
    this.endSilence();
    if (Date.now() - this.sentAt < WENT_ON_WITHIN_MS && this.given.length === 0) this.patience = Math.min(MOST_PATIENCE, this.patience * 1.4);
  }

  private writeDown(one: Utterance, upTo: number, signal = new AbortController().signal): Promise<string> {
    const sound = Buffer.concat(one.sound).subarray(one.from, upTo);
    // Some services write down words where nobody has said any
    const text = loudnessOf(sound).loudest < SILENCE_RMS ? Promise.resolve('') : this.services.writeDown({
      audioBase64: Buffer.concat([wavHeader(sound.length, PCM_RATE), sound]).toString('base64'),
      mimeType: 'audio/wav',
      language: this.begun.language,
      signal,
    });
    // Whoever waits for it hears of the error
    text.catch(() => {});
    return text;
  }

  /** Some speech services take no more than a minute at once. */
  private cutLong(one: Utterance): void {
    if (one.bytes - one.from < bytesOf(LONGEST_PART_MS)) return;
    const loudness = loudnessOf(Buffer.concat(one.sound).subarray(one.from));
    const upTo = one.from + bytesOf(loudness.quietest(PART_MAY_END_MS / 100, LONGEST_PART_MS / 100) * 100);
    one.texts.push(this.writeDown(one, upTo));
    one.from = upTo;
  }

  /** It was only a pause. */
  private goesOn(one: Utterance): void {
    const { trial } = one;
    if (!trial) return;
    one.trial = undefined;
    clearTimeout(trial.timer);
    if (trial.upTo - one.from >= bytesOf(WHOLE_PART_MS)) {
      one.texts.push(trial.text);
      one.from = trial.upTo;
    } else {
      trial.stop.abort(new Error('The person goes on'));
    }
  }

  private isQuiet(one: Utterance, since: number): void {
    const stop = new AbortController();
    const trial: Trial = { upTo: one.bytes, stop, text: this.writeDown(one, one.bytes, stop.signal) };
    one.trial = trial;
    const isStillIt = (): boolean => one.trial === trial && one.endedAt === undefined;
    void Promise.all([...one.texts, trial.text]).then((texts) => {
      if (!isStillIt()) return;
      const text = joinSpoken(texts);
      const isOwn = one.isOverSpeech && this.isItself(text);
      if (!text || isOwn) {
        this.over(one);
        this.isNothing(one, isOwn);
        return;
      }
      this.tell({ type: 'heard', utterance: one.index, text, isSent: false });
      const { afterSentence, inSentence } = this.services.pauses ?? { afterSentence: PAUSE_AFTER_SENTENCE_MS, inSentence: PAUSE_IN_SENTENCE_MS };
      const pause = (isSentence(text) ? afterSentence : inSentence) * this.patience;
      trial.timer = setTimeout(() => {
        if (!isStillIt()) return;
        this.over(one);
        void this.send(one.index, text);
      }, Math.max(0, since + pause - Date.now()));
    }, (err: unknown) => {
      if (!isStillIt()) return;
      this.over(one);
      this.isLost(one, err);
      this.isNothing(one, false);
    });
  }

  private over(one: Utterance): void {
    clearTimeout(one.trial?.timer);
    one.endedAt = one.trial?.upTo ?? one.bytes;
  }

  private isNothing(one: Utterance, isItsOwn: boolean): void {
    this.hasHeardItself ||= isItsOwn;
    this.tell({ type: 'nothing', utterance: one.index, isOwnVoice: isItsOwn });
    this.readOn();
  }

  private isLost(one: Utterance, err: unknown): void {
    if (!(err instanceof NoSpeechServiceError)) this.asCaller(() => this.services.keep(Buffer.concat(one.sound), this.begun.language));
    this.tell({ type: 'problem', of: 'hearing', text: reasonOf(err) });
  }

  /** Nothing more of it comes, so nothing is waited for. */
  private finishNow(one: Utterance): void {
    one.trial?.stop.abort(new Error('Nothing more comes'));
    one.trial = undefined;
    this.over(one);
    void Promise.all([...one.texts, this.writeDown(one, one.bytes)]).then(async (texts) => {
      const text = joinSpoken(texts);
      if (text && !(one.isOverSpeech && this.isItself(text))) await this.send(one.index, text);
    }).catch((err: unknown) => this.isLost(one, err));
  }

  private isItself(text: string): boolean {
    const spoken = this.given.filter(({ n }) => n >= this.played).map((piece) => piece.text).join(' ');
    return isOwnVoice(text, spoken, this.hasHeardItself);
  }

  /** The browser has understood it itself. */
  takeWords({ utterance: index, text, isOverSpeech }: CallWords): boolean {
    if (this.utterance && index <= this.utterance.index) return true;
    if (isOverSpeech && this.isItself(text)) {
      this.hasHeardItself = true;
      return false;
    }
    this.begins();
    this.utterance = { index, sound: [], bytes: 0, texts: [], from: 0, isOverSpeech: isOverSpeech === true, endedAt: 0 };
    void this.send(index, text.trim());
    return true;
  }

  private async send(utterance: number, text: string): Promise<void> {
    const { reply } = this;
    this.hush(true);
    this.message = text;
    this.sentAt = Date.now();
    this.stillCount = 0;
    this.isAwaited = true;
    this.tell({ type: 'heard', utterance, text, isSent: true });
    try {
      const { isTakenIn } = await this.asCaller(() => this.services.chats.send(this.begun.sessionId, text));
      if (isTakenIn && reply && this.reply === reply) {
        this.isAwaited = false;
        this.reply = replyFrom(reply.turnId, reply.end);
      }
    } catch (err) {
      this.isAwaited = false;
      this.tell({ type: 'problem', of: 'sending', text: reasonOf(err), said: text });
    }
    this.readOn();
  }

  // What the agent says

  private onEvent(event: SessionEvent): void {
    switch (event.type) {
      case 'turn.started':
        this.reply = replyFrom(event.turnId);
        this.isAwaited = false;
        this.hasFailed = false;
        this.readOn();
        return;
      case 'turn.delta': {
        const from = event.offset ?? this.reply?.end ?? 0;
        // One that was begun before the call
        if (this.reply?.turnId !== event.turnId) this.reply = replyFrom(event.turnId, from);
        const { reply } = this;
        const fresh = event.delta.slice(Math.max(0, reply.end - from));
        reply.end = Math.max(reply.end, from + event.delta.length);
        reply.isWaiting = false;
        this.write(reply, fresh);
        return;
      }
      case 'turn.tool_call':
        // What stands before a step is said before it
        if (this.reply?.turnId === event.turnId) this.flush(this.reply);
        return;
      case 'turn.suspended':
        if (!this.reply || (event.turnId !== undefined && this.reply.turnId !== event.turnId)) return;
        this.reply.isWaiting = true;
        this.flush(this.reply);
        this.readOn();
        return;
      case 'turn.resumed':
        if (!this.reply) return;
        this.reply.isWaiting = false;
        this.readOn();
        return;
      case 'turn.completed':
        this.endReply(event.turnId, (reply) => {
          if (reply.end === 0) this.write(reply, event.content);
          this.flush(reply);
        });
        return;
      case 'turn.cancelled':
        // Somebody has pressed Stop, or written something into it
        this.endReply(event.turnId, (reply) => { if (!reply.isHushed) this.hush(false); });
        return;
      case 'turn.failed':
        this.endReply(event.turnId, (reply) => {
          this.flush(reply);
          this.say('failed');
        });
        return;
      case 'message.upserted': {
        // What the assistant says by itself is no reply to anything
        const { id, role, content, unasked } = event.message;
        if (role !== 'assistant' || !unasked || this.unasked.has(id)) return;
        this.unasked.add(id);
        this.add(wholeText(content));
        return;
      }
      case 'approval.requested':
        this.asks(event.approval.id, event.approval.questions?.map(({ question }) => question));
        return;
      case 'approval.resolved':
        this.isAnswered(event.approval.id);
        return;
      case 'secret_prompt.requested':
        this.asks(event.prompt.id);
        return;
      case 'secret_prompt.resolved':
        this.isAnswered(event.promptId);
        return;
      case 'session.deleted':
        this.end(false);
        return;
      default:
    }
  }

  private endReply(turnId: string, last: (reply: FollowedReply) => void): void {
    const { reply } = this;
    if (reply?.turnId !== turnId) return;
    last(reply);
    clearTimeout(reply.settles);
    this.reply = undefined;
    this.readOn();
  }

  /** A card on the screen waits for an answer. Its questions are read out. */
  private asks(card: string, questions: readonly string[] = []): void {
    if (this.cards.has(card)) return;
    this.cards.add(card);
    if (this.reply) this.flush(this.reply);
    this.add(questions.flatMap(wholeText), card);
    this.say('question', card);
  }

  private isAnswered(card: string): void {
    this.cards.delete(card);
    this.drop((piece) => piece.ofCard === card);
    this.readOn();
  }

  private write(reply: FollowedReply, text: string): void {
    if (reply.isHushed || !text) return;
    if (reply.unheard === undefined) {
      this.add(reply.chunker.push(text));
      clearTimeout(reply.settles);
      reply.settles = setTimeout(() => { if (this.reply === reply && !reply.isHushed) this.add(reply.chunker.settle()); }, SETTLED_AFTER_MS);
      unrefTimer(reply.settles);
      return;
    }
    reply.unheard += text;
    const next = /(?:[.!?]\s|[。！？]|\n\s*\n)\s*(\S[^]*)$/u.exec(reply.unheard)?.[1];
    if (next === undefined) return;
    reply.unheard = undefined;
    this.write(reply, next);
  }

  private flush(reply: FollowedReply): void {
    if (!reply.isHushed) this.add(reply.chunker.flush());
  }

  private say(phrase: CallPhrase, ofCard?: string): void {
    const text = phraseIn(this.services.languageOf(this.message, this.begun.language), phrase);
    if (text !== undefined) this.add([text], ofCard);
  }

  private add(texts: readonly string[], ofCard?: string): void {
    this.pieces.push(...texts.map((text) => ({ text, ofCard, stop: new AbortController() })));
    this.readOn();
  }

  private drop(isIt: (piece: Piece) => boolean): void {
    for (const piece of this.pieces) if (isIt(piece)) piece.stop.abort(new Error('Nobody listens to it any more'));
    this.pieces = this.pieces.filter((piece) => !isIt(piece));
  }

  /** Has the next pieces made, and hands over those that are ready, in their order. */
  private readOn(): void {
    if (this.isOver) return;
    const ahead = this.given.filter(({ n }) => n > this.played).length;
    for (const piece of this.pieces.slice(0, Math.max(0, PIECES_AHEAD - ahead))) {
      if (piece.isBegun) continue;
      if (this.pieces.filter(({ isBegun, made }) => isBegun && !made).length >= PIECES_AT_ONCE) break;
      this.make(piece);
    }
    while (this.pieces[0]?.made) {
      const { text, made } = this.pieces.shift()!;
      const n = this.tell({ type: 'speech', text, ...made });
      this.given = [...this.given, { n, text }].slice(-PIECES_AHEAD * 2);
    }
    this.watchSilence();
  }

  private make(piece: Piece): void {
    piece.isBegun = true;
    this.message = lastChars(`${this.message} ${piece.text}`.trimStart(), MESSAGE_CHARS);
    if (this.hasFailed) {
      piece.made = {};
      return;
    }
    const { language, provider, voice } = this.begun;
    const { signal } = piece.stop;
    void this.services.readAloud({ text: piece.text, message: this.message, language, provider, voice, signal }).then((sound) => ({ sound }), (err: unknown) => {
      if (err instanceof NoVoiceError) return { noVoiceFor: err.language };
      if (!(err instanceof NoSpeechServiceError) && !signal.aborted && !this.hasFailed) {
        this.hasFailed = true;
        this.tell({ type: 'problem', of: 'speaking', text: reasonOf(err) });
      }
      return {};
    }).then((made) => {
      if (signal.aborted) return;
      piece.made = made;
      this.readOn();
    });
  }

  private endSilence(): void {
    clearTimeout(this.still);
    this.still = undefined;
  }

  /** Work without a word is told now and then, so that nobody thinks the line is dead. */
  private watchSilence(): void {
    const isWorking = this.isAwaited || (this.reply !== undefined && !this.reply.isHushed && !this.reply.isWaiting);
    const isSpeaking = this.pieces.length > 0 || this.given.some(({ n }) => n > this.played) || (this.utterance && this.utterance.endedAt === undefined);
    if (!isWorking || isSpeaking || this.cards.size > 0) {
      this.endSilence();
      return;
    }
    if (this.still !== undefined) return;
    this.still = setTimeout(() => {
      this.still = undefined;
      this.stillCount += 1;
      this.say('still');
    }, this.stillCount === 0 ? this.services.pauses?.still ?? STILL_AFTER_MS : STILL_AGAIN_AFTER_MS * 2 ** (this.stillCount - 1));
    unrefTimer(this.still);
  }

  /** Falls silent: what was not said yet of the reply isn't said any more. */
  private hush(isInterrupted: boolean): void {
    const [heard, unheard] = [this.given.filter(({ n }) => n <= this.played), this.given.filter(({ n }) => n > this.played)];
    if (isInterrupted && unheard.length + this.pieces.length > 0) {
      const all = [...heard, ...unheard.slice(0, 1)].map(({ text }) => text).join(' ');
      this.cutShort = all.length > HEARD_CHARS ? `…${lastChars(all, HEARD_CHARS).replace(/^\S*\s+/, '')}` : all;
    }
    this.drop(() => true);
    this.given = [];
    this.news = this.news.filter(({ type }) => type !== 'speech');
    if (this.reply) this.reply.isHushed = true;
    this.endSilence();
    this.played = this.tell({ type: 'hush' });
  }

  // The rest

  /** What the agent has to be told in this turn, or nothing when it knows. */
  noteFor(turnId: string): string | undefined {
    const notes = [
      ...(this.toldTurn === turnId ? [] : [CALL_NOTE]),
      ...(this.cutShort === undefined ? [] : [cutShortNote(this.cutShort)]),
    ];
    this.toldTurn = turnId;
    this.cutShort = undefined;
    return notes.length > 0 ? notes.join('\n\n') : undefined;
  }

  move(): void {
    if (this.isOver) return;
    this.tell({ type: 'moved' });
    this.end(false);
  }

  /** @param isCutOff nothing was heard of the app any more, so what was being said is kept and not sent */
  end(isCutOff: boolean): void {
    if (this.isOver) return;
    this.isOver = true;
    clearTimeout(this.gone);
    clearTimeout(this.reply?.settles);
    this.endSilence();
    this.unfollow();
    this.drop(() => true);
    const one = this.utterance;
    if (one && one.endedAt === undefined) {
      if (isCutOff) {
        one.trial?.stop.abort(new Error('The call has ended'));
        this.over(one);
        if (!one.isOverSpeech) this.asCaller(() => this.services.keep(Buffer.concat(one.sound), this.begun.language));
      } else {
        this.finishNow(one);
      }
    }
    this.answer?.();
    this.onEnd();
  }
}

/** The calls that go on. */
export class SpokenCalls {
  private readonly all = new Map<string, SpokenCall>();

  constructor(private readonly services: CallServices) {}

  /** Whether a call is one of this device, or there is none of that name. */
  isFree(callId: string, device: string): boolean {
    const call = this.all.get(callId);
    return call === undefined || call.device === device;
  }

  private find(callId: string): SpokenCall {
    const call = this.all.get(callId);
    if (!call || call.device !== this.services.device()) throw callOver();
    call.isThere();
    return call;
  }

  private findGoing(callId: string): SpokenCall {
    const call = this.find(callId);
    if (call.isOver) throw callOver();
    return call;
  }

  start(begun: BeginCall): void {
    const device = this.services.device();
    if (!this.isFree(begun.callId, device)) throw new Error('There is a call of this name already');
    const known = this.all.get(begun.callId);
    if (known && !known.isOver) {
      known.isThere();
      return;
    }
    const call = new SpokenCall(begun, device, this.services, () => {
      // Until then the app can still ask why
      const timer = setTimeout(() => { if (this.all.get(begun.callId) === call) this.all.delete(begun.callId); }, GONE_AFTER_MS);
      unrefTimer(timer);
    });
    for (const other of this.all.values()) if (other.begun.sessionId === begun.sessionId) other.move();
    this.all.set(begun.callId, call);
  }

  takeSound(sound: CallSound): TakenSound {
    return this.findGoing(sound.callId).takeSound(sound);
  }

  takeWords(words: CallWords): boolean {
    return this.findGoing(words.callId).takeWords(words);
  }

  /** The last news of one that is over are still told. */
  async next(wanted: CallNewsWanted, signal?: AbortSignal): Promise<readonly CallNews[]> {
    const call = this.find(wanted.callId);
    const news = await call.next(wanted, signal);
    if (news.length === 0 && call.isOver) throw callOver();
    return news;
  }

  end(callId: string): boolean {
    const call = this.all.get(callId);
    if (!call || call.isOver || call.device !== this.services.device()) return false;
    call.end(false);
    return true;
  }

  /** What the agent of a chat has to be told in this turn. Nothing when nobody is on a call with it, or it knows. */
  noteFor(sessionId: string, turnId: string): string | undefined {
    for (const call of this.all.values()) if (!call.isOver && call.begun.sessionId === sessionId) return call.noteFor(turnId);
    return undefined;
  }

  dispose(): void {
    for (const call of this.all.values()) call.end(true);
    this.all.clear();
  }
}
