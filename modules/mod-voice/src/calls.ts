/**
 * Calls: the person talks with the agent of a chat, and hears its answers. What they say goes into the chat as a message
 * when the thought is over, and each finished sentence of the answer is read aloud while the rest is still being written.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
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
  type InsteadOf,
  type MessageRecord,
  type SessionEvent,
  type TakenSound,
} from '@goodvibes/contracts';
import { CALL_NOTE, cutShortNote } from '@goodvibes/contracts/call-notes';
import { GivenText } from '@goodvibes/contracts/partial-answer-text';
import { Aloud } from './speech-queue.ts';
import { endingOf, phraseIn, type CallPhrase } from './call-phrases.ts';
import type { SpeechPart } from './capture/recordings.ts';
import { Hearing, type Ear, type Listener } from './speech-capture.ts';
import { LiveHearing, type ServerEar } from './realtime-transcription.ts';
import type { SpokenSound } from './providers/speech-response.ts';
import { NoSpeechServiceError } from './providers/voices.ts';
import { TtsTextChunker } from './reply-speech.ts';

/** So long nobody has spoken when a thought is over, by how it ends. Without a full stop it may only be a service that never writes one. */
const PAUSES = { question: 320, sentence: 500, untold: 700, open: 1_000 } as const;
/** The app tells of a silence of this length, so that the text is there when the thought is over. */
const QUIET_MS = 200;
/** The same when the answer is begun already then. */
const QUIET_AHEAD_MS = 128;
/** Whoever goes on so soon after the thought was taken for over makes longer pauses than most. */
const WENT_ON_WITHIN_MS = 1_500;
const MOST_PATIENCE = 2;
/** An answer can be there for so long before somebody who only paused hears or sees that it has begun. */
const HARDLY_NOTICED_MS = 800;
/** When the words of a reply stop for so long after a full stop, the sentence is spoken. The next words may be minutes away. */
const SETTLED_AFTER_MS = 150;
/** So long a question for news waits. The app asks again at once. */
const NEWS_WAIT_MS = 8_000;
/** The app asks all the time. After so long without a question it is gone. */
const GONE_AFTER_MS = 60_000;
/** Silence in which work goes on: after so long the person is told, and then after twice as long every time. */
const STILL_AFTER_MS = 6_000;
const STILL_AGAIN_AFTER_MS = 30_000;
/** So much of a reply tells whether another text goes on with it. */
const LAST_CHARS = 32;
/** So much of an answer tells the agent where it was interrupted. */
const HEARD_CHARS = 120;

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const callOver = (): RefusedError => new RefusedError('CALL_OVER', 'This call is over');

/** What is done for a call is done as the one who is on it. */
type AsCaller = <T>(work: () => T) => T;

/** What reads the answers of a chat aloud. */
export interface VoiceOfChat {
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly voice?: string | undefined;
  /** 1 is as the voice speaks. */
  readonly speed?: number | undefined;
}

/** A message that was sent out of a call. */
export interface SentThought {
  readonly messageId: string;
  readonly text: string;
}

/** The chats, as far as a call needs them. */
export interface ChatsOfCalls {
  /**
   * Sends what was said into the chat, and gives the message it stands in there. With `goesOn` it is the second half of that
   * one, and both become one. With `isTakenIn` the reply that is being written goes on with it, and isn't stopped for it.
   */
  readonly send: (sessionId: string, text: string, goesOn?: SentThought) => Promise<SentThought & { readonly isTakenIn: boolean }>;
  /** Whether a message can have a second half: only its own reply was written after it, and no other work ends with that. */
  readonly canGoOn: (sessionId: string, messageId: string) => boolean;
  /**
   * Begins the answer to what was said, which is perhaps not over yet. Nothing of it is shown or done until that is sent,
   * and another text takes its place.
   */
  readonly beginAhead: (sessionId: string, text: string) => void;
  /** The person goes on, or says nothing after all. */
  readonly dropAhead: (sessionId: string) => void;
  /** Tells everything that happens in a chat, the words of its replies as soon as they are there. */
  readonly follow: (sessionId: string, onEvent: (event: SessionEvent) => void) => () => void;
  /** The voice that was chosen for this one chat, such as the assistant's. */
  readonly ownVoiceOf: (sessionId: string) => VoiceOfChat | undefined;
}

/** Hears that another service does it than the one that was chosen, and why. */
type OnInstead = (instead: InsteadOf) => void;

export interface CallServices {
  readonly writeDown: (sound: SpeechPart, onInstead: OnInstead) => Promise<string>;
  /**
   * Reads aloud. What the service sends in pieces goes to `onPiece`, and then nothing is given back. Those that have
   * failed are put into `without` with the reason, and aren't asked while they are in it.
   */
  readonly readAloud: (sentence: {
    readonly without: Map<string, Error>;
    readonly voice: VoiceOfChat;
    readonly language: string | undefined;
    readonly text: string;
    /** What was spoken up to its end. */
    readonly message: string;
    readonly signal: AbortSignal;
    readonly onPiece: (piece: SpokenSound) => void;
    readonly onInstead: OnInstead;
  }) => Promise<SpokenSound | undefined>;
  /** What reads the answers of a chat aloud right now. */
  readonly voiceOf: (sessionId: string) => VoiceOfChat;
  /** The language of a text, or the one of the person when it doesn't tell. */
  readonly languageOf: (text: string, ofPerson: string | undefined) => string;
  /** Whether an answer is begun in every pause, before it is known that the thought is over. */
  readonly isAhead: () => boolean;
  /** Keeps what was said and could not be written down, or was cut off. */
  readonly keep: (pcm: Buffer, language: string | undefined) => void;
  /** The device whose request is being worked on. */
  readonly device: () => string;
  readonly chats: ChatsOfCalls;
  /** For tests, which do not wait. */
  readonly waits?: { readonly pause: number; readonly still: number } | undefined;
}

/** What was said last, as it went to the agent. */
interface Thought {
  text: string;
  /** It goes on with this one. */
  readonly first: Thought | undefined;
  /** Missing until the chat has it. */
  messageId?: string | undefined;
  /** The first of an answer was there then, to be heard or to be read. */
  answeredAt?: number | undefined;
  /** The answer was whole then, or it was said that none comes. */
  answeredInFullAt?: number | undefined;
  /** The agent has done something for it, which saying more can't take back. */
  isActedOn?: boolean;
}

/** A reply that is being written. */
interface FollowedReply {
  readonly turnId: string;
  /** The message it is written in: another one after each message that was said into it. */
  readonly messageId: string;
  chunker: TtsTextChunker;
  /** The text of it. Not known of one that was begun before the call. */
  readonly given: GivenText | undefined;
  /** So many sentences of it were to be said. */
  sentences: number;
  /** So much of its text is here, and this is the end of that. */
  end: number;
  last: string;
  /** The rest of it isn't said, because the person has spoken. */
  isHushed: boolean;
  /** What comes first is the rest of a sentence nobody has heard the beginning of. */
  unheard: string | undefined;
  /** It has stopped until a time, or until something happens elsewhere. */
  isWaiting?: boolean;
  /** That it got no answer from the model was said. */
  hasFailed?: boolean;
  settles?: ReturnType<typeof setTimeout> | undefined;
}

/** What the agent says of its code itself is enough, so nothing is said in place of it. */
const newChunker = (): TtsTextChunker => new TtsTextChunker('', true);
const replyFrom = (turnId: string, messageId: string, end = 0): FollowedReply =>
  ({ turnId, messageId, chunker: newChunker(), given: end > 0 ? undefined : new GivenText(), sentences: 0, end, last: '', isHushed: false, unheard: end > 0 ? '' : undefined });

const wholeText = (text: string): string[] => {
  const chunker = newChunker();
  return [...chunker.push(text), ...chunker.flush()];
};

class SpokenCall {
  private news: CallNews[] = [];
  private lastNews = 0;
  /** Answers the question for news that waits. */
  private answer: (() => void) | undefined;
  private hearing: Ear;
  /** What was told already of what was replaced. */
  private readonly toldInstead = new Set<string>();
  private readonly aloud: Aloud;
  /** The services that have failed in this answer, and why, so that it doesn't go to and fro between two voices. */
  private readonly without = new Map<string, Error>();
  private patience = 1;
  private sentAt = -Infinity;
  /** The service writes full stops, so a text without one is not finished. */
  private hasFullStops = false;
  private lastThought: Thought | undefined;
  /** What is being said goes on with that one: the person had only paused. */
  private goesOn: Thought | undefined;
  /** One thought goes into the chat after the other. */
  private sending: Promise<void> = Promise.resolve();
  /** What was said is with the agent, which has not begun to answer. */
  private isAwaited = false;
  private reply: FollowedReply | undefined;
  private readonly startedAt = Date.now();
  /** The replies that have ended in this call. */
  private readonly past = new Map<string, FollowedReply>();
  /** The computer with the chat can't be reached, and whether that was said. */
  private away: 'unsaid' | 'said' | undefined;
  /** The other computer that has the chat. */
  private on: string | undefined;
  /** In the middle of a reply it goes on with the chat that the agent has on another one, where the messages have other names. */
  private hasMoved = false;
  /** GoodVibes' own voice has come back out of the loudspeaker in this call. */
  private hasHeardItself = false;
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
    server?: ServerEar,
  ) {
    const { sessionId, language } = begun;
    const onInstead = (instead: InsteadOf): void => this.tellInstead(instead);
    const writeDown = (sound: SpeechPart): Promise<string> => services.writeDown(sound, onInstead);
    const listener: Listener = {
      begins: () => this.begins(),
      isItself: (text) => isOwnVoice(text, this.aloud.heardNow, this.hasHeardItself),
      isUnderstood: (utterance, text) => this.isUnderstood(utterance, text),
      goesOn: () => services.chats.dropAhead(sessionId),
      isOver: (utterance, text) => this.send(utterance, text),
      isNothing: (utterance, isItself) => {
        services.chats.dropAhead(sessionId);
        this.goesOn = undefined;
        this.hasHeardItself ||= isItself;
        this.tell({ type: 'nothing', utterance, isOwnVoice: isItself });
        this.watchSilence();
      },
      isLost: (sound, err) => {
        if (!(err instanceof NoSpeechServiceError)) this.keep(sound);
        this.tell({ type: 'problem', of: 'hearing', text: reasonOf(err) });
      },
    };
    this.hearing = server ? new LiveHearing(server, services.isAhead() ? QUIET_AHEAD_MS : QUIET_MS, language, writeDown, {
      ...listener,
      hears: (isSpeaking) => { this.tell({ type: 'hears', isSpeaking }); },
      isBegun: (utterance, text) => { this.tell({ type: 'heard', utterance, text: this.wholeOf(text), isSent: false }); },
      pauseAfter: (text) => this.pauseAfter(text),
      isSpeaking: () => this.aloud.isSpeaking,
      onLost: (why) => {
        if (this.isOver) return;
        const before = this.hearing;
        this.hearing = new Hearing(language, writeDown, listener);
        before.finish(false);
        this.tell({ type: 'listen', why: why.message });
      },
    }) : new Hearing(language, writeDown, listener);
    this.aloud = new Aloud({
      make: (sentence) => services.readAloud({ ...sentence, voice: services.voiceOf(sessionId), language, without: this.without, onInstead }),
      tell: (item) => {
        if (item.type !== 'speech') return this.tell(item);
        this.answerIsThere();
        const { speed } = services.voiceOf(sessionId);
        return this.tell({ ...item, ...(speed === undefined ? {} : { speed }) });
      },
      onChange: () => this.watchSilence(),
    });
    this.unfollow = services.chats.follow(sessionId, (event) => { if (!this.isOver) this.onEvent(event); });
    this.isThere();
  }

  get isHeardByServer(): boolean {
    return this.hearing instanceof LiveHearing;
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

  /** Something chosen can't do its part right now. The same is told once. */
  tellInstead(instead: InsteadOf): void {
    const { of, by, why } = instead;
    if (this.toldInstead.size === this.toldInstead.add(`${of}\n${by}\n${why}`).size) return;
    this.tell({ type: 'instead', instead });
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
    if (!this.isOver) this.aloud.played(played);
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

  takeSound(sound: CallSound): TakenSound {
    return this.hearing.take(sound);
  }

  /** The browser has understood it itself. */
  takeWords({ utterance, text, isOverSpeech, begunMsAgo = 0 }: CallWords): boolean {
    const said = text.trim();
    if (!said) {
      // Whoever wants to hear no more of the answer is done with it, and what they say next is something of its own
      this.lastThought = undefined;
      this.hush();
      return true;
    }
    if (isOverSpeech && isOwnVoice(said, this.aloud.heardNow, this.hasHeardItself)) {
      this.hasHeardItself = true;
      return false;
    }
    if (!this.hearing.takeWords(utterance)) return true;
    this.begins(Date.now() - begunMsAgo);
    this.send(utterance, said);
    return true;
  }

  /** The person speaks. When that is before they can have noticed an answer, the thought was not over. */
  private begins(at = Date.now()): void {
    this.endSilence();
    const { lastThought } = this;
    const { answeredAt = at, answeredInFullAt = Infinity } = lastThought ?? {};
    this.goesOn = at - answeredAt < HARDLY_NOTICED_MS && at < answeredInFullAt ? lastThought : undefined;
    if (this.goesOn && at - this.sentAt < WENT_ON_WITHIN_MS) this.patience = Math.min(MOST_PATIENCE, this.patience * 1.25);
  }

  /** There is something of an answer to what was said last, or all of it. */
  private answerIsThere(isInFull = false): void {
    if (!this.lastThought) return;
    this.lastThought.answeredAt ??= Date.now();
    if (isInFull) this.lastThought.answeredInFullAt ??= Date.now();
  }

  /** What it goes on with. Nothing when the agent has done something for that meanwhile, or something else was written after it. */
  private firstHalf(): Thought | undefined {
    const { goesOn } = this;
    if (!goesOn || goesOn !== this.lastThought || goesOn.isActedOn) return undefined;
    const { messageId } = goesOn;
    return messageId === undefined || this.services.chats.canGoOn(this.begun.sessionId, messageId) ? goesOn : undefined;
  }

  private wholeOf(text: string): string {
    const first = this.firstHalf();
    return first ? joinSpoken([first.text, text]) : text;
  }

  private isUnderstood(utterance: number, text: string): number {
    this.tell({ type: 'heard', utterance, text: this.wholeOf(text), isSent: false });
    // With the reply to its first half in the way there is nothing to begin yet
    if (this.services.isAhead() && !this.firstHalf()) this.services.chats.beginAhead(this.begun.sessionId, text);
    return this.pauseAfter(text);
  }

  private pauseAfter(text: string): number {
    const ending = endingOf(text, this.services.languageOf(text, this.begun.language));
    this.hasFullStops ||= ending === 'question' || ending === 'sentence';
    return (this.services.waits?.pause ?? PAUSES[ending === 'untold' && this.hasFullStops ? 'open' : ending]) * this.patience;
  }

  private send(utterance: number, said: string): void {
    const first = this.firstHalf();
    const { reply } = this;
    const thought: Thought = { text: this.wholeOf(said), first };
    this.lastThought = thought;
    this.goesOn = undefined;
    this.hush(first !== undefined);
    this.aloud.message = thought.text;
    this.tryAgain();
    this.sentAt = Date.now();
    this.stillCount = 0;
    this.isAwaited = true;
    this.tell({ type: 'heard', utterance, text: thought.text, isSent: true });
    this.watchSilence();
    this.sending = this.sending.then(async () => {
      // Its first half may not have got there, and goes along then
      const goesOn = first?.messageId === undefined ? undefined : { messageId: first.messageId, text: first.text };
      const content = goesOn ? said : thought.text;
      try {
        const { isTakenIn, messageId, text } = await this.asCaller(() => this.services.chats.send(this.begun.sessionId, content, goesOn));
        thought.messageId = messageId;
        thought.text = text;
        if (isTakenIn && reply && this.reply === reply) {
          this.isAwaited = false;
          this.reply = replyFrom(reply.turnId, reply.messageId, reply.end);
        }
      } catch (err) {
        this.services.chats.dropAhead(this.begun.sessionId);
        if (this.lastThought?.first === thought) return;
        if (this.lastThought === thought) {
          this.isAwaited = false;
          // The person sends it once more, or lets it go
          this.lastThought = undefined;
        }
        this.tell({ type: 'problem', of: 'sending', text: reasonOf(err), said: content });
      }
      this.watchSilence();
    });
  }

  /** Every service may read the next answer. */
  private tryAgain(): void {
    this.without.clear();
    this.aloud.tryAgain();
  }

  private keep(sound: Buffer): void {
    this.asCaller(() => this.services.keep(sound, this.begun.language));
  }

  // What the agent says

  private onEvent(event: SessionEvent): void {
    switch (event.type) {
      case 'session.updated': {
        const { id, machine } = event.session;
        if (id !== this.begun.sessionId) return;
        if (this.reply && this.on !== undefined && machine?.nodeId !== this.on) this.hasMoved = true;
        this.on = machine?.nodeId;
        if (!machine?.isAway) this.away = undefined;
        else this.away ??= 'unsaid';
        this.watchSilence();
        return;
      }
      case 'turn.started':
        clearTimeout(this.reply?.settles);
        this.reply = this.startedAgain(event.turnId, event.assistantMessageId) ?? replyFrom(event.turnId, event.assistantMessageId);
        this.hasMoved = false;
        this.isAwaited = false;
        this.tryAgain();
        this.watchSilence();
        return;
      case 'turn.delta': {
        const { turnId, assistantMessageId } = event;
        const from = event.offset ?? this.reply?.end ?? 0;
        // One that was begun before the call
        this.reply = this.reply?.turnId === turnId ? this.followIn(this.reply, assistantMessageId) : replyFrom(turnId, assistantMessageId, from);
        const { reply } = this;
        reply.isWaiting = false;
        const fresh = event.delta.slice(Math.max(0, reply.end - from));
        reply.end = Math.max(reply.end, from);
        this.take(reply, fresh);
        return;
      }
      case 'turn.tool_call':
        if (this.reply?.turnId !== event.turnId) return;
        if (this.lastThought) this.lastThought.isActedOn = true;
        // What stands before a step is said before it
        this.flush(this.reply);
        return;
      case 'turn.suspended':
        if (!this.reply || (event.turnId !== undefined && this.reply.turnId !== event.turnId)) return;
        this.reply.isWaiting = true;
        this.flush(this.reply);
        this.watchSilence();
        return;
      case 'turn.resumed':
        if (!this.reply) return;
        this.reply.isWaiting = false;
        this.watchSilence();
        return;
      case 'turn.completed':
        if (this.reply?.turnId === event.turnId) this.reply = this.followIn(this.reply, event.assistantMessageId);
        this.endReply(event.turnId, (reply) => {
          this.catchUp(reply, event.content);
          this.flush(reply);
          if (!reply.isHushed) this.answerIsThere(true);
        });
        return;
      case 'turn.cancelled':
        // Somebody has pressed Stop, or written something into it. It ends as well for what is being said, before that has got there
        if (this.reply?.isHushed !== true && this.lastThought?.messageId !== undefined) this.lastThought = undefined;
        this.endReply(event.turnId, (reply) => { if (!reply.isHushed) this.hush(true); });
        return;
      case 'turn.failed':
        this.endReply(event.turnId, (reply) => { this.sayFailed(reply); });
        return;
      case 'message.upserted': {
        const { id, role, content, unasked, turnId, deliveryState } = event.message;
        if (role !== 'assistant') return;
        if (turnId !== undefined && this.hasBegunUnheard(event.message)) {
          this.reply = replyFrom(turnId, id);
          this.isAwaited = false;
        }
        if (turnId !== undefined && this.reply?.turnId === turnId) {
          if (deliveryState === 'streaming') this.reply = this.followIn(this.reply, id);
          // One that has failed ends with the reason. The reply can go on in another message.
          if (this.reply.messageId === id && deliveryState === 'failed') this.sayFailed(this.reply);
          else if (this.reply.messageId === id) this.catchUp(this.reply, content);
        }
        // What the assistant says by itself is no reply to anything
        if (!unasked || this.unasked.has(id)) return;
        this.unasked.add(id);
        this.aloud.add(wholeText(content));
        return;
      }
      case 'message.moved':
        // Nothing had been said yet, and now the answer to what was said meanwhile begins
        if (this.reply?.messageId === event.messageId) this.reply = this.beginAnew(this.reply, event.messageId);
        return;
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

  private followIn(reply: FollowedReply, messageId: string): FollowedReply {
    if (reply.messageId === messageId) return reply;
    return this.hasMoved ? this.goesOnThere(reply, messageId) : this.beginAnew(reply, messageId);
  }

  /** The other computer tells all of the reply once more. What was given of it already isn't said again. */
  private goesOnThere(reply: FollowedReply, messageId: string): FollowedReply {
    this.hasMoved = false;
    return { ...(reply.given ? this.beginsAnew(reply) : reply), messageId };
  }

  /** A reply on another computer that began in this call while that one, or the one before it, couldn't be reached. */
  private hasBegunUnheard({ turnId = '', createdAt, unasked, deliveryState }: MessageRecord): boolean {
    return this.on !== undefined && !this.reply && !unasked && deliveryState !== 'cancelled' && createdAt > this.startedAt && !this.past.has(turnId);
  }

  /** A reply that was heard of before. */
  private startedAgain(turnId: string, messageId: string): FollowedReply | undefined {
    const reply = this.reply?.turnId === turnId ? this.reply : this.past.get(turnId);
    if (!reply) return undefined;
    if (reply.messageId === messageId) return this.beginsAnew(reply);
    return this.hasMoved || reply !== this.reply ? this.goesOnThere(reply, messageId) : undefined;
  }

  /** The agent has read what was said into the reply, and what comes now is for that. */
  private beginAnew(reply: FollowedReply, messageId: string): FollowedReply {
    this.flush(reply);
    clearTimeout(reply.settles);
    this.isAwaited = false;
    return replyFrom(reply.turnId, messageId);
  }

  /** The model was lost in the middle of its answer. What comes now is another one, or the same once more. */
  private beginsAnew(reply: FollowedReply): FollowedReply {
    if (!reply.given) {
      this.saysAnew(reply);
      return { ...replyFrom(reply.turnId, reply.messageId), isHushed: reply.isHushed };
    }
    reply.given.beginsAnew();
    reply.end = 0;
    reply.last = '';
    return reply;
  }

  /** What was not said yet of the answer that broke off isn't said any more. */
  private saysAnew(reply: FollowedReply): void {
    clearTimeout(reply.settles);
    reply.chunker = newChunker();
    const isBegun = reply.sentences > this.aloud.drop((of) => of === reply.messageId);
    if (isBegun && !reply.isHushed) this.say('again');
    reply.sentences = 0;
  }

  private sayOf(reply: FollowedReply, sentences: readonly string[]): void {
    reply.sentences += sentences.length;
    this.aloud.add(sentences, reply.messageId);
  }

  private sayFailed(reply: FollowedReply): void {
    if (reply.hasFailed) return;
    reply.hasFailed = true;
    this.flush(reply);
    if (!reply.isHushed) this.answerIsThere(true);
    this.say('failed');
  }

  private endReply(turnId: string, last: (reply: FollowedReply) => void): void {
    const { reply } = this;
    if (reply?.turnId !== turnId) return;
    last(reply);
    clearTimeout(reply.settles);
    this.past.set(turnId, reply);
    this.reply = undefined;
    this.hasMoved = false;
    this.watchSilence();
  }

  /** A card on the screen waits for an answer. Its questions are read out. */
  private asks(card: string, questions: readonly string[] = []): void {
    if (this.cards.has(card)) return;
    this.cards.add(card);
    if (this.lastThought) this.lastThought.isActedOn = true;
    if (this.reply) this.flush(this.reply);
    this.aloud.add(questions.flatMap(wholeText), card);
    this.say('question', card);
  }

  private isAnswered(card: string): void {
    this.cards.delete(card);
    this.aloud.drop((of) => of === card);
    this.watchSilence();
  }

  /** A reply of another machine doesn't come word by word: its text can be ahead of the pieces of it. */
  private catchUp(reply: FollowedReply, content: string): void {
    if (content.length > reply.end && content.slice(0, reply.end).endsWith(reply.last)) this.take(reply, content.slice(reply.end));
  }

  private take(reply: FollowedReply, fresh: string): void {
    reply.end += fresh.length;
    if (fresh) reply.last = lastChars(fresh, LAST_CHARS);
    if (!reply.isHushed && fresh.trim()) this.answerIsThere();
    const { text, isAnew } = reply.given?.next(fresh) ?? { text: fresh, isAnew: false };
    if (isAnew) this.saysAnew(reply);
    this.write(reply, text);
  }

  private write(reply: FollowedReply, text: string): void {
    if (reply.isHushed || !text) return;
    if (reply.unheard === undefined) {
      this.sayOf(reply, reply.chunker.push(text));
      clearTimeout(reply.settles);
      reply.settles = setTimeout(() => { if (this.reply === reply && !reply.isHushed) this.sayOf(reply, reply.chunker.settle()); }, SETTLED_AFTER_MS);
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
    if (!reply.isHushed) this.sayOf(reply, reply.chunker.flush());
  }

  private say(phrase: CallPhrase, ofCard?: string): void {
    const text = phraseIn(this.services.languageOf(this.aloud.message, this.begun.language), phrase);
    if (text !== undefined) this.aloud.add([text], ofCard);
  }

  private endSilence(): void {
    clearTimeout(this.still);
    this.still = undefined;
  }

  /** Work without a word is told now and then, so that nobody thinks the line is dead. */
  private watchSilence(): void {
    if (this.isOver) return;
    const isWorking = this.away !== 'said' && (this.isAwaited || (this.reply !== undefined && !this.reply.isHushed && !this.reply.isWaiting));
    if (!isWorking || this.aloud.isSpeaking || this.hearing.isAtIt || this.cards.size > 0) {
      this.endSilence();
      return;
    }
    if (this.still !== undefined) return;
    this.still = setTimeout(() => {
      this.still = undefined;
      if (this.away) {
        this.away = 'said';
        this.say('failed');
        return;
      }
      this.stillCount += 1;
      this.say('still');
    }, this.stillCount === 0 ? this.services.waits?.still ?? STILL_AFTER_MS : STILL_AGAIN_AFTER_MS * 2 ** (this.stillCount - 1));
    unrefTimer(this.still);
  }

  /** Falls silent: what was not said yet of the reply isn't said any more. @param isQuietly the agent need not know of it */
  private hush(isQuietly = false): void {
    const heard = this.aloud.hush();
    if (heard !== undefined && !isQuietly) {
      this.cutShort = heard.length > HEARD_CHARS ? `…${lastChars(heard, HEARD_CHARS).replace(/^\S*\s+/, '')}` : heard;
    }
    this.news = this.news.filter(({ type }) => type !== 'speech' && type !== 'more');
    if (this.reply) this.reply.isHushed = true;
    this.endSilence();
  }

  // The rest

  /** The end of what was heard of the answer that was interrupted, for the agent on another machine. Nothing when it knows. */
  heardOf(isAhead: boolean): string | undefined {
    const { cutShort } = this;
    if (!isAhead) this.cutShort = undefined;
    return cutShort;
  }

  /** What the agent has to be told in this turn, or nothing when it knows. */
  noteFor(turnId: string, isAhead: boolean): string | undefined {
    const notes = [
      ...(this.toldTurn === turnId ? [] : [CALL_NOTE]),
      ...(this.cutShort === undefined ? [] : [cutShortNote(this.cutShort)]),
    ];
    if (!isAhead) {
      this.toldTurn = turnId;
      this.cutShort = undefined;
    }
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
    this.aloud.end();
    this.services.chats.dropAhead(this.begun.sessionId);
    const unsent = this.hearing.finish(isCutOff);
    if (unsent) this.keep(unsent);
    this.answer?.();
    this.onEnd();
  }
}

/** The calls that go on. */
export class SpokenCalls {
  /** For `BegunCall`. */
  get quietMs(): number {
    return this.services.isAhead() ? QUIET_AHEAD_MS : QUIET_MS;
  }
  private readonly all = new Map<string, SpokenCall>();

  constructor(private readonly services: CallServices) {}

  /** Whether a call that goes on already is heard by a server. Nothing when there is none of that name. */
  isHeardByServer(callId: string): boolean | undefined {
    const call = this.all.get(callId);
    return call && !call.isOver ? call.isHeardByServer : undefined;
  }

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

  start(begun: BeginCall, server?: ServerEar): void {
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
    }, server);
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

  /**
   * What the agent of a chat has to be told in this turn. Nothing when nobody is on a call with it, or it knows.
   * @param isAhead the turn may never come, so it isn't told yet
   */
  noteFor(sessionId: string, turnId: string, isAhead = false): string | undefined {
    return this.ofChat(sessionId)?.noteFor(turnId, isAhead);
  }

  /** As `noteFor`, when the agent of the chat works on another machine, which tells it all the rest. */
  heardOf(sessionId: string, isAhead: boolean): string | undefined {
    return this.ofChat(sessionId)?.heardOf(isAhead);
  }

  /** Another model answers than the one that was chosen for calls. */
  tellInstead(sessionId: string, instead: InsteadOf): void {
    this.ofChat(sessionId)?.tellInstead(instead);
  }

  private ofChat(sessionId: string): SpokenCall | undefined {
    for (const call of this.all.values()) if (!call.isOver && call.begun.sessionId === sessionId) return call;
    return undefined;
  }

  dispose(): void {
    for (const call of this.all.values()) call.end(true);
    this.all.clear();
  }
}
