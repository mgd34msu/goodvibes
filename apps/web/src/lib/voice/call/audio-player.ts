/**
 * Plays what is said in a call, one sentence right after the other, and each from its first piece on. It can hold on in
 * the middle of a word and go on from there, and fall silent at once.
 */
import { splitForSpeech } from '@goodvibes/contracts/speech-segments';
import { rateOfRawSpeech, type CallNewsItem, type CallSpeech } from '@goodvibes/contracts/spoken-calls';
import { decodeBase64Bytes } from '../../file-bytes.ts';
import { PIECE_CHARS, speakWithBrowserVoices } from '../browser-voice.ts';
import { joined, Stretch } from './time-stretch.ts';

type SpeechNews = Extract<CallNewsItem, { readonly type: 'speech' }> & { readonly n: number };
type MoreNews = Extract<CallNewsItem, { readonly type: 'more' }>;

/** So much of a sentence is there before it begins, so that the next piece may take a moment. */
const AHEAD_S = 0.1;
/** Where the pieces came too late, more has to be there each time, up to this. */
const MOST_AHEAD_S = 1;
/** Whoever hears it go on after a pause hears so much of it once more. */
const BACK_S = 0.25;
/** A sound that ends at once cracks. */
const FADE_S = 0.02;
/** So long before its time a piece is handed to the sound card. */
const SOON_S = 0.02;

interface Piece {
  readonly sound: Float32Array<ArrayBuffer>;
  readonly rate: number;
  /** Where in the sentence it begins, in seconds. */
  readonly at: number;
  readonly length: number;
}

interface Sentence {
  readonly n: number;
  readonly text: string;
  readonly speed: number;
  readonly pieces: Piece[];
  /** In seconds, as far as it is there. */
  length: number;
  isWhole: boolean;
  /** The browser says it with a voice of its own. */
  isForBrowser: boolean;
  stretch?: { readonly rate: number; readonly it: Stretch } | undefined;
  /** What stands before that was handed to the sound card. */
  given: number;
}

interface Playing {
  readonly sentence: Sentence;
  readonly source: AudioBufferSourceNode;
  readonly from: number;
  readonly begins: number;
  readonly ends: number;
}

export interface SpeakerUse {
  /** What is being said now. Nothing when it is silent. */
  readonly onSays: (text: string | undefined) => void;
  /** A sentence was said to its end. */
  readonly onPlayed: (n: number) => void;
  readonly onProblem: (text: string) => void;
  /** The languages of the person, the chosen one first. */
  readonly languages: () => readonly string[];
}

export class Speaker {
  private readonly out: GainNode;
  private sentences: Sentence[] = [];
  private playing: Playing[] = [];
  /** Where on the clock of the sound card the next piece goes. */
  private next = 0;
  private ahead = AHEAD_S;
  /** It was silenced in the middle, so nothing came too late. */
  private wasCut = false;
  private isHeld = false;
  private says: Sentence | undefined;
  /** What the browser says itself. Counted up when that ends. */
  private spoken = 0;
  private isBrowserAtIt = false;
  /** Chrome forgets a text nothing refers to before it is spoken. */
  private readonly utterances = new Set<SpeechSynthesisUtterance>();
  private before = '';

  constructor(private readonly context: AudioContext, private readonly use: SpeakerUse) {
    this.out = context.createGain();
    this.out.connect(context.destination);
  }

  /** Something is being said, or would be if nobody spoke. */
  get isSpeaking(): boolean {
    return this.sentences.length > 0;
  }

  get isSilent(): boolean {
    return this.isHeld || !this.isSpeaking;
  }

  say({ n, text, sound, isUnfinished, speed = 1 }: SpeechNews): void {
    const sentence: Sentence = {
      n, text, speed, pieces: [], length: 0, given: 0, isWhole: false, isForBrowser: sound === undefined,
    };
    this.sentences.push(sentence);
    if (sound) this.add(sentence, sound, isUnfinished !== true);
    this.goAhead();
  }

  more({ of, sound, isLast }: MoreNews): void {
    const sentence = this.sentences.find(({ n }) => n === of);
    if (sentence) this.add(sentence, sound, isLast);
  }

  private add(sentence: Sentence, sound: CallSpeech | undefined, isLast: boolean): void {
    const rate = sound && rateOfRawSpeech(sound.mimeType);
    const bytes = sound && decodeBase64Bytes(sound.audioBase64);
    if (sound && rate === undefined) {
      void this.context.decodeAudioData((bytes ?? new Uint8Array()).buffer as ArrayBuffer).then((whole) => {
        const channels = Array.from({ length: whole.numberOfChannels }, (_, i) => whole.getChannelData(i));
        this.put(sentence, channels.length < 2 ? channels[0]! : channels[0]!.map((_, i) => channels.reduce((sum, one) => sum + one[i]!, 0) / channels.length), whole.sampleRate);
        this.finish(sentence);
      }, () => {
        // The browser can't play that, but it can perhaps say it
        sentence.isForBrowser = true;
        this.goAhead();
      });
      return;
    }
    if (bytes && rate !== undefined) {
      const numbers = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
      this.put(sentence, Float32Array.from(numbers, (one) => one / 32_768), rate);
    }
    if (isLast) this.finish(sentence);
    else this.goAhead();
  }

  private put(sentence: Sentence, sound: Float32Array, rate: number): void {
    if (sentence.speed !== 1) sentence.stretch ??= { rate, it: new Stretch(rate, sentence.speed) };
    this.lay(sentence, sentence.stretch ? sentence.stretch.it.push(sound) : joined([sound]), rate);
  }

  private lay(sentence: Sentence, sound: Float32Array, rate: number): void {
    if (sound.length === 0) return;
    const length = sound.length / rate;
    sentence.pieces.push({ sound: joined([sound]), rate, at: sentence.length, length });
    sentence.length += length;
  }

  private finish(sentence: Sentence): void {
    if (sentence.stretch) this.lay(sentence, sentence.stretch.it.end(), sentence.stretch.rate);
    sentence.stretch = undefined;
    sentence.isWhole = true;
    this.goAhead();
  }

  /** Hands on what can be played. */
  private goAhead(): void {
    const [first] = this.sentences;
    if (first !== this.says) {
      this.says = first;
      this.use.onSays(first?.text);
    }
    if (this.isHeld || !first) return;
    const { context } = this;
    if (context.state !== 'running') void context.resume().catch(() => {});
    for (const sentence of this.sentences) {
      if (sentence.isForBrowser) {
        // What stands before it has to be over
        if (sentence === first && !this.isBrowserAtIt) void this.sayWithBrowser(sentence);
        return;
      }
      const isDry = this.next < context.currentTime + 0.001;
      if (isDry && !sentence.isWhole && sentence.length - sentence.given < this.ahead) return;
      if (isDry && !this.wasCut && sentence.given > 0 && sentence.given < sentence.length) this.ahead = Math.min(MOST_AHEAD_S, this.ahead * 2);
      this.wasCut = false;
      for (const piece of sentence.pieces) if (piece.at + piece.length > sentence.given) this.play(sentence, piece);
      if (!sentence.isWhole) return;
    }
    this.lookForEnd();
  }

  private play(sentence: Sentence, { sound, rate, at, length }: Piece): void {
    const { context } = this;
    const buffer = context.createBuffer(1, sound.length, rate);
    buffer.copyToChannel(sound, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.out);
    const from = Math.max(at, sentence.given);
    const begins = Math.max(this.next, context.currentTime + SOON_S);
    source.start(begins, from - at);
    this.next = begins + at + length - from;
    sentence.given = at + length;
    const one: Playing = { sentence, source, from, begins, ends: this.next };
    this.playing.push(one);
    source.onended = () => {
      this.playing = this.playing.filter((other) => other !== one);
      this.lookForEnd();
    };
  }

  /** What was said to its end is over. */
  private lookForEnd(): void {
    const [first] = this.sentences;
    if (this.isHeld || !first || first.isForBrowser || !first.isWhole || first.given < first.length || this.playing.some(({ sentence }) => sentence === first)) return;
    this.isOver(first);
  }

  private isOver(sentence: Sentence): void {
    this.sentences = this.sentences.filter((one) => one !== sentence);
    this.before = sentence.text;
    this.use.onPlayed(sentence.n);
    this.goAhead();
  }

  private async sayWithBrowser(sentence: Sentence): Promise<void> {
    if (!('speechSynthesis' in window)) {
      this.use.onProblem('This browser has no voice of its own. Set up a speech service to hear the answers.');
      this.isOver(sentence);
      return;
    }
    const mine = ++this.spoken;
    const isCurrent = (): boolean => this.spoken === mine;
    this.isBrowserAtIt = true;
    const isSaid = await speakWithBrowserVoices({
      sentences: splitForSpeech(sentence.text, PIECE_CHARS, 1),
      before: this.before,
      ofPerson: this.use.languages(),
      isCurrent,
      onSpeak: (utterance) => {
        utterance.rate = sentence.speed;
        this.utterances.clear();
        this.utterances.add(utterance);
      },
      onNoVoice: (language) => this.use.onProblem(`No voice for ${language} was found, so text in it is not read aloud`),
    });
    if (!isCurrent()) return;
    this.isBrowserAtIt = false;
    if (!isSaid) this.use.onProblem('This browser can\'t read the answer aloud');
    this.isOver(sentence);
  }

  private silence(): void {
    const now = this.context.currentTime;
    for (const { sentence, from, begins, ends } of this.playing) {
      // Where the ear was when it stopped
      if (ends > now) sentence.given = Math.min(sentence.given, begins <= now ? Math.max(0, from + now - begins - BACK_S) : from);
    }
    this.out.gain.cancelScheduledValues(now);
    this.out.gain.setTargetAtTime(0, now, FADE_S / 4);
    for (const { source } of this.playing) {
      source.onended = null;
      source.stop(now + FADE_S);
    }
    this.playing = [];
    this.next = 0;
    this.wasCut = true;
    this.spoken += 1;
    if (this.isBrowserAtIt) window.speechSynthesis.cancel();
    this.isBrowserAtIt = false;
  }

  /** Is silent at once, until `goOn`. */
  hold(): void {
    if (this.isHeld) return;
    this.isHeld = true;
    this.silence();
  }

  goOn(): void {
    if (!this.isHeld) return;
    this.isHeld = false;
    this.loud();
    this.goAhead();
  }

  private loud(): void {
    const now = this.context.currentTime;
    this.out.gain.cancelScheduledValues(now);
    this.out.gain.setTargetAtTime(1, now + FADE_S, FADE_S / 4);
  }

  /** What was to be said up to there isn't said any more. */
  drop(upTo = Infinity): void {
    const rest = this.sentences.filter(({ n }) => n > upTo);
    if (rest.length < this.sentences.length) this.silence();
    this.sentences = rest;
    this.isHeld = false;
    this.loud();
    this.goAhead();
  }

  /** A short soft tone: what was said has arrived. */
  tick(): void {
    const { context } = this;
    const at = context.currentTime + SOON_S;
    const tone = context.createOscillator();
    const level = context.createGain();
    tone.frequency.setValueAtTime(880, at);
    level.gain.setValueAtTime(0, at);
    level.gain.linearRampToValueAtTime(0.05, at + 0.015);
    level.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
    tone.connect(level).connect(context.destination);
    tone.start(at);
    tone.stop(at + 0.13);
  }
}
