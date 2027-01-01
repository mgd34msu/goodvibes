/**
 * A call, on the side of the app: it hears when somebody speaks, sends that on while they do, and plays what the service
 * has read aloud. Loaded with the first one.
 */
import { isRefused, isUnknownMethod, type GoodVibesClient } from '@goodvibes/client-runtime';
import { joinSpoken } from '@goodvibes/contracts/recordings';
import { SPEECH_LANGUAGE_SETTING, speechLanguage } from '@goodvibes/contracts/speech-language';
import { SPOKEN_CALLS, type BegunCall, type CallNews } from '@goodvibes/contracts/spoken-calls';
import type { InsteadOf } from '@goodvibes/contracts/voice-settings';
import { errMsg } from '../../rpc-helpers.ts';
import { unwrapStepUpRawClient } from '../../step-up-rpc.ts';
import type { CallControls, CallPhase, CallState } from '../call-state.ts';
import { callUntilAnswered } from '../recording.ts';
import { hasRecognition, onAndroid, recognize } from '../recognition.ts';
import { beTheOnlyOne, holdDevice } from './device.ts';
import { Ears, FRAME_MS } from './voice-activity.ts';
import { Microphone, noMicrophone } from './microphone.ts';
import { SentSpeech } from './speech-upload.ts';
import { Speaker } from './audio-player.ts';
import { FRAME, VoiceDetector } from './voice-detector.ts';

/** So much from before somebody was noticed belongs to what they say: the first sound of a word is soft. */
const BEFORE_FRAMES = Math.ceil(400 / FRAME_MS);
/** So many frames go to the service at once, and fewer when a server there listens for itself. */
const PIECE_FRAMES = 6;
const LIVE_PIECE_FRAMES = 3;
/** The browser gives a phrase when it is over. So long nobody speaks after it when the thought is over too. */
const AFTER_PHRASE_MS = 500;
/** Whoever switches the microphone off has said all. */
const LONG_QUIET_MS = 10_000;

let detectorNumbers: Promise<ArrayBuffer> | undefined;
async function loadDetector(): Promise<VoiceDetector> {
  detectorNumbers ??= (async () => {
    const { default: url } = await import('./silero-vad-5.f16?url');
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`The numbers of the voice detector could not be loaded: ${answer.status}`);
    return answer.arrayBuffer();
  })();
  try {
    return new VoiceDetector(await detectorNumbers);
  } catch (err) {
    detectorNumbers = undefined;
    throw err;
  }
}

export interface CallBegin {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly context: AudioContext | undefined;
}

export function startCall(begin: CallBegin, show: (state: CallState) => void, state: CallState): CallControls {
  const call = new Call(begin, show, state);
  void call.run();
  return call.controls;
}

type NoteOf = 'hearing' | 'speaking' | 'voice' | 'echo' | 'background' | 'android' | `instead ${string}`;

class Call {
  private readonly client: GoodVibesClient;
  private readonly callId = `call_${crypto.randomUUID()}`;
  private readonly speaker: Speaker | undefined;
  private microphone: Microphone | undefined;
  private isOpening = false;
  private ears = new Ears(undefined);
  private isVoice = false;
  private loudness = 0;
  /** The last sound from before anybody spoke. */
  private recent: Int16Array<ArrayBuffer>[] = [];
  /** Counted up with each thing the person says. */
  private index = -1;
  /** What the person is saying. */
  private open: SentSpeech | undefined;
  /** The service heard nobody in it, so what was held for it goes on. */
  private wasNothing = false;
  /** All the microphone gives, for a server that listens itself. */
  private stream: SentSpeech | undefined;
  private isServerHearing = false;
  /** What the browser has understood of a thought itself. */
  private phrases: string[] = [];
  private hasWords = false;
  private wordsSince = 0;
  private isOverSpeech = false;
  private phraseTimer: ReturnType<typeof setTimeout> | undefined;
  private recognition: AbortController | undefined;
  private begun: BegunCall | undefined;
  /** The last news that is here, and the last sentence that was played. */
  private after = 0;
  private played = 0;
  private asked = 0;
  private isTakingUp = false;
  private isAwaited = false;
  private isConnected: boolean;
  private isTaken = false;
  private wasTakenInBackground = false;
  private isPaused = false;
  private isOver = false;
  private chosenLanguage: string | undefined;
  private readonly notes = new Map<NoteOf, string>();
  private readonly undo: (() => void)[] = [];

  constructor(private readonly at: CallBegin, private readonly show: (state: CallState) => void, private state: CallState) {
    this.client = unwrapStepUpRawClient(at.client);
    this.isConnected = this.client.getState().connection === 'connected';
    this.speaker = at.context && new Speaker(at.context, {
      onSays: (text) => {
        this.update({ says: text ?? '' });
        this.listenBetween();
      },
      onPlayed: (n) => {
        this.played = n;
        void this.ask();
      },
      onProblem: (text) => this.note('voice', text),
      languages: () => [this.chosenLanguage, speechLanguage(navigator.language)].filter((tag) => tag !== undefined),
    });
  }

  readonly controls: CallControls = {
    mute: (isMuted) => this.mute(isMuted),
    hush: () => {
      this.speaker?.drop();
      void this.say('').catch((err: unknown) => this.onError(err));
    },
    end: () => this.end(undefined),
    pause: (isPaused) => this.pause(isPaused),
    settle: () => {
      this.isAwaited = false;
      this.update();
    },
    renew: () => { void this.begin().then((begun) => this.use(begun)).catch((err: unknown) => this.onError(err)); },
    sendAgain: () => {
      const { unsent } = this.state;
      this.update({ unsent: undefined });
      if (unsent) void this.sayAsNext(unsent.text, false).catch((err: unknown) => this.onError(err));
    },
    level: () => (this.state.isMuted ? 0 : Math.min(1, this.loudness * 6)),
  };

  // What is shown

  private get phase(): CallPhase {
    if (this.isOver) return 'over';
    if (!this.isConnected) return 'away';
    if (!this.begun || (!this.microphone && !this.recognition && !this.isOnlyBetween)) return 'starting';
    if (this.isTaken) return 'taken';
    if (this.isHearing) return 'hearing';
    if (this.speaker && !this.speaker.isSilent) return 'speaking';
    return this.isAwaited ? 'thinking' : 'listening';
  }

  private get isHearing(): boolean {
    return this.open !== undefined || this.isServerHearing || this.hasWords;
  }

  private update(changes: Partial<CallState> = {}): void {
    this.state = { ...this.state, ...changes, notes: [...this.notes.values()] };
    this.state = { ...this.state, phase: this.phase };
    this.show(this.state);
  }

  private note(of: NoteOf, text: string | undefined): void {
    if (this.notes.get(of) === text) return;
    if (text === undefined) this.notes.delete(of);
    else this.notes.set(of, text);
    this.update();
  }

  private noteInstead({ of, by, why }: InsteadOf): void {
    this.note(`instead ${of}`, `${by} stands in for ${of} right now: ${why}`);
  }

  // Its course

  run(): Promise<void> {
    return this.start().catch((err: unknown) => this.onError(err));
  }

  private async start(): Promise<void> {
    const { context } = this.at;
    if (!context) {
      this.fail('This browser can\'t play the answers');
      return;
    }
    this.undo.push(
      beTheOnlyOne(() => this.fail('Another window of this browser is on a call now')),
      holdDevice({
        onHangUp: () => this.end(undefined),
        onMute: () => this.mute(!this.state.isMuted),
        onPress: () => (this.speaker && !this.speaker.isSilent ? this.controls.hush() : this.mute(!this.state.isMuted)),
      }),
      this.client.subscribeState(({ connection }) => {
        if (this.isConnected === (connection === 'connected')) return;
        this.isConnected = connection === 'connected';
        this.update();
      }),
      this.listenTo(window, 'pagehide', () => this.end(undefined)),
      this.listenTo(document, 'visibilitychange', () => this.isBack()),
      this.listenTo(context, 'statechange', () => {
        // As during a call on a phone. TypeScript doesn't know this state
        if ((context.state as string) === 'interrupted') this.take(true);
        else if (context.state === 'running') this.take(false);
        else if (!this.isOver) void context.resume().catch(() => {});
      }),
    );
    void loadDetector().then((detector) => { this.better = new Ears(detector); }, () => { /* Then the loudness tells */ });
    this.update();
    const [begun] = await Promise.all([
      this.begin(),
      this.client.call<{ readonly value: unknown }>('settings.get', { key: SPEECH_LANGUAGE_SETTING })
        .then(({ value }) => { this.chosenLanguage = speechLanguage(value); }).catch(() => {}),
    ]);
    if (this.isOver) return;
    this.update({ begunAt: Date.now() });
    await this.use(begun);
    void this.ask();
  }

  private listenTo(target: EventTarget, type: string, run: () => void): () => void {
    target.addEventListener(type, run);
    return () => target.removeEventListener(type, run);
  }

  private begin(): Promise<BegunCall> {
    const { sessionId } = this.at;
    return callUntilAnswered<BegunCall>(this.client, SPOKEN_CALLS.start, { callId: this.callId, sessionId, language: speechLanguage(navigator.language) });
  }

  /** Listens in the way that is possible with the speech services there are. */
  private async use(begun: BegunCall): Promise<void> {
    if (this.isOver) return;
    this.begun = begun;
    if (begun.instead) this.noteInstead(begun.instead);
    this.update({ lacks: { writing: !begun.writesDown, reading: !begun.readsAloud } });
    if (!begun.writesDown) {
      if (!hasRecognition()) {
        this.fail('This browser can\'t write down what you say, so a call needs a speech service.');
        return;
      }
      if (onAndroid()) this.note('android', 'This browser can\'t hear you while it speaks. Tap "Stop Speaking" to say something then.');
      this.listenBetween();
      return;
    }
    this.note('android', undefined);
    this.recognition?.abort();
    this.recognition = undefined;
    if (begun.listens === 'server') this.stream ??= this.speechFrom(0, false, true);
    if (this.microphone || this.isOpening) return;
    const why = noMicrophone();
    if (why !== undefined || !this.at.context) {
      this.fail(why ?? '');
      return;
    }
    this.isOpening = true;
    try {
      const microphone = await Microphone.open(this.at.context, {
        onFrame: (frame) => this.hear(frame),
        onTaken: (isTaken) => this.take(isTaken),
        onGone: (gone) => this.fail(gone),
      });
      if (this.isOver) {
        microphone.close();
        return;
      }
      this.microphone = microphone;
      microphone.set(!this.state.isMuted && !this.isPaused);
    } catch (err) {
      this.fail(errMsg(err));
    } finally {
      this.isOpening = false;
    }
    this.update();
  }

  private onError(err: unknown): void {
    if (this.isOver) return;
    // The service was restarted, or has not heard of this app for a while
    if (isRefused(err, 'CALL_OVER')) void this.takeUpAgain().catch((why: unknown) => this.onError(why));
    else if (isUnknownMethod(err)) this.fail(errMsg(err), true);
    else this.fail(errMsg(err));
  }

  private async takeUpAgain(): Promise<void> {
    if (this.isTakingUp) return;
    this.isTakingUp = true;
    try {
      const begun = await this.begin();
      if (this.isOver) return;
      this.speaker?.drop();
      this.after = this.played = 0;
      this.isServerHearing = false;
      await this.use(begun);
      this.open?.again();
      this.stream?.again();
      void this.ask();
    } finally {
      this.isTakingUp = false;
    }
  }

  private fail(why: string, isOff = false): void {
    this.end(why, isOff);
  }

  private end(why: string | undefined, isOff = false): void {
    if (this.isOver) return;
    this.isOver = true;
    this.state = { ...this.state, why, isOff };
    for (const one of this.undo) one();
    clearTimeout(this.phraseTimer);
    this.recognition?.abort();
    this.microphone?.close();
    this.speaker?.drop();
    this.notes.clear();
    this.update({ says: '' });
    void this.at.context?.close().catch(() => {});
    const { open, stream } = this;
    // What was being said still gets there
    void Promise.all([open?.arrived(), stream?.arrived()]).then(() => {
      open?.end();
      stream?.end();
      return callUntilAnswered(this.client, SPOKEN_CALLS.end, { callId: this.callId });
    }).catch(() => {});
  }

  // What is heard

  /** What notices a voice, once it is loaded. */
  private better: Ears | undefined;

  private hear(frame: Int16Array<ArrayBuffer>): void {
    const { begun, open, speaker, isPaused } = this;
    if (!begun || this.isOver) return;
    const isOff = this.state.isMuted || isPaused;
    const samples = Float32Array.from(frame, (one) => one / 32_768);
    if (begun.listens === 'server') {
      this.loudness = Math.sqrt(samples.reduce((sum, one) => sum + one * one, 0) / samples.length);
      this.stream?.add(isOff ? new Int16Array(FRAME) : frame);
      return;
    }
    if (isOff) return;
    if (this.better && !open) {
      this.ears = this.better;
      this.better = undefined;
    }
    const isOverSpeech = speaker !== undefined && !speaker.isSilent;
    const { isVoice, begins, quietMs, level } = this.ears.next(samples, isOverSpeech);
    this.isVoice = isVoice;
    this.loudness = level;
    if (open) {
      open.add(frame);
      if (isVoice) open.goesOn();
      else if (quietMs >= begun.quietMs) open.quiet(quietMs);
      return;
    }
    this.recent.push(frame);
    if (this.recent.length > BEFORE_FRAMES) this.recent.shift();
    if (begins) this.opens(this.recent.splice(0), isOverSpeech);
  }

  private speechFrom(index: number, isOverSpeech: boolean, isEndless: boolean): SentSpeech {
    const speech: SentSpeech = new SentSpeech(index, isOverSpeech, {
      client: this.client,
      callId: this.callId,
      pieceFrames: isEndless ? LIVE_PIECE_FRAMES : PIECE_FRAMES,
      isEndless,
      onEnded: (at) => this.closes(speech, at),
      onError: (err) => this.onError(err),
    });
    return speech;
  }

  private opens(frames: readonly Int16Array<ArrayBuffer>[], isOverSpeech: boolean): void {
    this.index += 1;
    this.open = this.speechFrom(this.index, isOverSpeech, false);
    for (const frame of frames) this.open.add(frame);
    this.speaker?.hold();
    this.update({ heard: '' });
  }

  /** The service has all of a thought. What was said after it begins the next one. */
  private closes(speech: SentSpeech, at: number): void {
    if (this.open !== speech) return;
    speech.end();
    this.open = undefined;
    const rest = speech.after(at);
    if (this.isVoice) this.opens(rest, this.speaker?.isSpeaking === true);
    else {
      this.recent = rest.slice(-BEFORE_FRAMES);
      if (this.wasNothing) this.speaker?.goOn();
      this.update();
    }
    this.wasNothing = false;
  }

  /** When somebody has gone on speaking meanwhile, the service still says where it ended. */
  private closesBy(utterance: number): void {
    if (this.open?.index === utterance && this.open.isQuiet) this.closes(this.open, this.open.told);
  }

  // What the browser understands itself

  /** On Android the browser can't hear and speak at the same time. */
  private get isOnlyBetween(): boolean {
    return this.begun?.writesDown === false && onAndroid();
  }

  private listenBetween(): void {
    if (this.begun?.writesDown !== false || this.isOver) return;
    const mayListen = !this.state.isMuted && !this.isPaused && !(onAndroid() && this.speaker?.isSpeaking);
    if (!mayListen) {
      this.recognition?.abort();
      this.recognition = undefined;
      return;
    }
    if (this.recognition) return;
    const stopper = new AbortController();
    this.recognition = stopper;
    void recognize({
      language: this.chosenLanguage ?? speechLanguage(navigator.language) ?? 'en-US',
      stop: stopper.signal,
      onSound: () => this.update(),
      onPhrase: (text) => this.hasUnderstood(text),
      onUnfinished: (text) => { if (text) this.hasUnderstood(undefined, text); },
    }).then((end) => {
      if (this.recognition !== stopper || this.isOver) return;
      this.recognition = undefined;
      if (end.is === 'absent') {
        this.update({ lacks: { ...this.state.lacks, writing: true } });
        this.fail('This browser can\'t write down what you say, so a call needs a speech service.');
      } else if (end.is === 'needed') this.fail('The browser needs its speech recognition for something else');
      else if (end.is === 'broken') this.fail(errMsg(end.why));
    });
  }

  /** @param unfinished more of a phrase, which is not complete yet */
  private hasUnderstood(phrase: string | undefined, unfinished = ''): void {
    if (this.isOver) return;
    if (!this.hasWords) {
      this.hasWords = true;
      this.wordsSince = performance.now();
      this.isOverSpeech = this.speaker !== undefined && !this.speaker.isSilent;
      this.speaker?.hold();
    }
    if (phrase !== undefined) this.phrases.push(phrase);
    this.update({ heard: joinSpoken([...this.phrases, unfinished].filter(Boolean)) });
    clearTimeout(this.phraseTimer);
    if (unfinished) return;
    this.phraseTimer = setTimeout(() => {
      const text = joinSpoken(this.phrases);
      this.phrases = [];
      this.hasWords = false;
      this.sayAsNext(text, this.isOverSpeech, Math.round(performance.now() - this.wordsSince)).catch((err: unknown) => this.onError(err));
      this.update();
    }, AFTER_PHRASE_MS);
  }

  private async sayAsNext(text: string, isOverSpeech: boolean, begunMsAgo = 0): Promise<void> {
    this.index += 1;
    // It was only its own voice
    if (!await this.say(text, isOverSpeech, begunMsAgo) && !this.isHearing) this.speaker?.goOn();
  }

  private async say(text: string, isOverSpeech = false, begunMsAgo = 0): Promise<boolean> {
    const { taken } = await callUntilAnswered<{ readonly taken: boolean }>(this.client, SPOKEN_CALLS.say, {
      callId: this.callId, utterance: Math.max(0, this.index), text, begunMsAgo, ...(isOverSpeech ? { isOverSpeech } : {}),
    });
    return taken;
  }

  // What the service tells

  private async ask(): Promise<void> {
    if (this.isOver) return;
    const mine = ++this.asked;
    try {
      const { news } = await callUntilAnswered<{ readonly news: readonly CallNews[] }>(this.client, SPOKEN_CALLS.next, {
        callId: this.callId, after: this.after, played: this.played,
      });
      for (const one of news) {
        if (this.isOver || one.n <= this.after) continue;
        this.after = one.n;
        this.hears(one);
      }
    } catch (err) {
      if (mine === this.asked) this.onError(err);
      return;
    }
    // Another question is on its way when a sentence was played in the meantime
    if (mine === this.asked) void this.ask();
  }

  private hears(one: CallNews): void {
    const { speaker } = this;
    switch (one.type) {
      case 'heard':
        this.notes.delete('hearing');
        if (one.isSent) {
          this.isAwaited = true;
          speaker?.tick();
          this.closesBy(one.utterance);
        }
        // Later news of the service's own counting
        this.index = Math.max(this.index, one.utterance);
        this.update({ heard: one.text });
        return;
      case 'nothing':
        this.closesBy(one.utterance);
        if (one.isOwnVoice) {
          this.ears.wasOwnVoice();
          this.note('echo', 'GoodVibes hears its own voice from the loudspeaker. With a headset it hears you better while it speaks.');
        }
        if (this.isHearing) this.wasNothing = true;
        else speaker?.goOn();
        this.update({ heard: '' });
        return;
      case 'speech':
        this.isAwaited = false;
        if (one.sound) for (const of of ['speaking', 'voice'] as const) this.notes.delete(of);
        if (one.noVoiceFor !== undefined) this.note('voice', `No speech service has a voice for ${one.noVoiceFor}, so the browser reads it.`);
        if (this.isHearing) speaker?.hold();
        speaker?.say(one);
        this.update();
        return;
      case 'more':
        speaker?.more(one);
        return;
      case 'hush':
        speaker?.drop(one.n);
        this.update();
        return;
      case 'hears':
        this.isServerHearing = one.isSpeaking;
        if (one.isSpeaking) speaker?.hold();
        this.update(one.isSpeaking ? { heard: '' } : {});
        return;
      case 'listen':
        if (this.begun) this.begun = { ...this.begun, listens: 'app' };
        this.isServerHearing = false;
        this.stream?.end();
        this.stream = undefined;
        this.note('hearing', `GoodVibes listens itself from now on: ${one.why}`);
        return;
      case 'instead':
        this.noteInstead(one.instead);
        return;
      case 'problem':
        if (one.of === 'sending') {
          this.isAwaited = false;
          this.update({ unsent: { text: one.said ?? '', why: one.text } });
        } else this.note(one.of, one.of === 'hearing' ? `What you said last was not written down, and is kept: ${one.text}` : one.text);
        return;
      case 'moved':
        this.fail('This call goes on in another window or on another device');
        return;
      default:
    }
  }

  // The microphone

  private mute(isMuted: boolean): void {
    this.update({ isMuted });
    this.switchMicrophone();
  }

  private pause(isPaused: boolean): void {
    if (this.isPaused === isPaused || this.isOver) return;
    this.isPaused = isPaused;
    this.switchMicrophone();
    if (isPaused) this.speaker?.hold();
    else if (!this.isHearing) this.speaker?.goOn();
    this.update();
  }

  private switchMicrophone(): void {
    const isOn = !this.state.isMuted && !this.isPaused;
    this.microphone?.set(isOn);
    if (!isOn) this.open?.quiet(LONG_QUIET_MS);
    this.ears.forget();
    this.isVoice = false;
    this.recent = [];
    this.listenBetween();
  }

  private take(isTaken: boolean): void {
    if (this.isTaken === isTaken || this.isOver) return;
    this.isTaken = isTaken;
    if (isTaken && document.visibilityState === 'hidden') this.wasTakenInBackground = true;
    if (isTaken) this.open?.quiet(LONG_QUIET_MS);
    this.update();
  }

  /** The page is seen again. */
  private isBack(): void {
    if (document.visibilityState !== 'visible' || this.isOver) return;
    if (this.at.context?.state !== 'running') void this.at.context?.resume().catch(() => {});
    this.microphone?.check();
    if (this.wasTakenInBackground) this.note('background', 'You weren\'t heard while GoodVibes was in the background: this phone switches the microphone off there.');
    this.wasTakenInBackground = false;
  }
}
