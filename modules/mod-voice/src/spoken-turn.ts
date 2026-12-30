import { randomUUID } from 'node:crypto';
import { codeFence, cutAt, endOfSentence, endOfWords, endsCode, lastChars, mayEndCode, spokenText, type CodeFence } from '@goodvibes/contracts';
import type { InsteadOf } from '@goodvibes/contracts/speech-servers';
import { NoSpeechServiceError, NoVoiceError } from './providers/voices.ts';

/** Reading a reply aloud while it is still being written, sentence by sentence. */

/** What may stand on its line in front of a block of code: the signs of quotes, and then those of lists. */
const FIRST_QUOTE = / {0,3}>/y;
const NEXT_QUOTE = / {0,4}>/y;
const LIST_SIGN = /[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t])/y;
/** What stands behind these as long as the line may still become one that begins a block of code. */
const MAY_BEGIN_CODE = /[ \t]*(?:[-*+]?|\d{1,9}[.)]?|`{1,2}|`{3,}[^`]*|~{1,2}|~{3,}.*)\r?$/y;

/** Leaves blocks of code out of a text that comes in pieces. */
export class StreamingCodeFenceFilter {
  /** @param instead what is said in place of a block of code */
  constructor(private readonly instead = '(code omitted)') {}

  private fence: CodeFence | undefined;
  private carry = '';
  private atLineStart = true;
  /** How far the signs of quotes and lists have been read on the line in `carry`: with very many of them they aren't read again with each piece. */
  private signs = { end: 0, areOfList: false };

  reset(): void {
    this.fence = undefined;
    this.carry = '';
    this.beginLine();
  }

  private beginLine(): void {
    this.atLineStart = true;
    this.signs = { end: 0, areOfList: false };
  }

  /** What is said of a line. */
  private takeLine(line: string): string {
    if (this.fence) {
      const end = endsCode(line, this.fence);
      if (end) this.fence = undefined;
      if (end !== 'before') return '';
    }
    this.fence = codeFence(line);
    return this.fence ? `${this.fence.lead} ${this.instead} \n` : `${line}\n`;
  }

  /** Whether the line has to be there as a whole before it is known what it is. */
  private isHeld(start: string): boolean {
    if (this.fence) return this.fence.quotes > 0 || !start.trim() || mayEndCode(start, this.fence);
    const { signs } = this;
    const passes = (sign: RegExp): boolean => {
      sign.lastIndex = signs.end;
      const isThere = sign.test(start);
      if (isThere) signs.end = sign.lastIndex;
      return isThere;
    };
    while (!signs.areOfList && passes(signs.end === 0 ? FIRST_QUOTE : NEXT_QUOTE)) { /* the next one */ }
    while (passes(LIST_SIGN)) signs.areOfList = true;
    MAY_BEGIN_CODE.lastIndex = signs.end;
    return MAY_BEGIN_CODE.test(start);
  }

  push(chunk: string): string {
    if (!chunk) return '';
    const combined = this.carry + chunk;
    this.carry = '';
    let out = '';
    let cursor = 0;

    while (cursor < combined.length) {
      const nlIdx = combined.indexOf('\n', cursor);
      if (nlIdx !== -1) {
        const line = combined.slice(cursor, nlIdx);
        cursor = nlIdx + 1;
        const wasLineStart = this.atLineStart;
        this.beginLine();
        if (wasLineStart) out += this.takeLine(line);
        else if (!this.fence) out += `${line}\n`;
      } else {
        const rem = combined.slice(cursor);
        cursor = combined.length;
        if (this.atLineStart) {
          if (this.isHeld(rem)) {
            this.carry = rem;
            break;
          }
          this.atLineStart = false;
        }
        if (!this.fence) out += rem;
      }
    }

    return out;
  }

  flush(): string {
    const rem = this.carry;
    this.carry = '';
    this.beginLine();
    if (!rem || codeFence(rem) || (this.fence && endsCode(rem, this.fence) !== 'before')) return '';
    return rem;
  }
}

/** The words of one piece of text, in one line. */
export const stripMarkdownForSpeech = (raw: string): string => spokenText(raw).replace(/\s+/g, ' ').trim();

export class TtsTextChunker {
  private readonly fenceFilter: StreamingCodeFenceFilter;
  private buffer = '';

  /** @param isQuick the first piece may already end at a comma, for whoever waits for the first sound */
  constructor(insteadOfCode?: string, private isQuick = false) {
    this.fenceFilter = new StreamingCodeFenceFilter(insteadOfCode);
  }

  push(delta: string): string[] {
    const filtered = this.fenceFilter.push(delta);
    if (!filtered) return [];
    this.buffer += filtered;
    return this.extractChunks(false);
  }

  /** Nothing more has come for a moment, so a sentence that looks whole is taken for whole. */
  settle(): string[] {
    const text = this.buffer.replace(/["'”’»)\]*_]+$/u, '');
    return text && endOfSentence(`${text} `) === text.length ? this.extractChunks(true) : [];
  }

  flush(): string[] {
    this.buffer += this.fenceFilter.flush();
    return this.extractChunks(true);
  }

  private extractChunks(final: boolean): string[] {
    const chunks: string[] = [];
    while (this.buffer) {
      let end = endOfSentence(this.buffer);
      // What closes a quotation or a bold passage may still come.
      if (!final && end === this.buffer.length && !/\s$/.test(this.buffer)) end = 0;
      if (end === 0 && !final && this.isQuick) end = endAtComma(this.buffer);
      if (end === 0 && !final && this.buffer.length >= LONG_SENTENCE) end = endInLongSentence(this.buffer);
      if (end === 0) {
        if (!final) break;
        end = this.buffer.length;
      }
      const clean = stripMarkdownForSpeech(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(end).trimStart();
      if (!clean) continue;
      this.isQuick = false;
      chunks.push(clean);
    }
    return chunks;
  }
}

export const VOICE_SWITCHED_OFF = 'Voice was switched off in GoodVibes meanwhile, or GoodVibes stopped.';

/** Fewer characters are too short to be spoken by themselves. */
const QUICK_CHARS = 25;

/** Where a sentence can be cut at a comma; 0 when there is none yet. */
function endAtComma(text: string): number {
  for (const { 0: comma, index } of text.matchAll(/[,;:](?=\s)|[，、；：]/g)) if (index >= QUICK_CHARS) return index + comma.length;
  return 0;
}

/** A sentence that is this long already is not waited for to its end. */
const LONG_SENTENCE = 220;
/** Nor is a word that is as long as this. */
const LONG_WORD = 512;

/** Where to begin with a long sentence of which the end has not come yet; 0 to wait for the end of a long word. */
function endInLongSentence(text: string): number {
  const end = endOfWords(text, LONG_SENTENCE - 20);
  // A word that begins soon and has no end yet stays whole.
  if (end > 40 && end <= LONG_WORD) return end;
  return text.length > LONG_WORD ? cutAt(text, LONG_WORD) : 0;
}

export interface SpokenAudioChunk {
  readonly index: number;
  readonly text: string;
  readonly mimeType: string;
  readonly audioBase64: string;
}

export interface StreamingVoiceSession {
  readonly id: string;
  readonly interrupted: boolean;
  readonly chunks: readonly SpokenAudioChunk[];
  /** Pieces of the text the speech service failed at. They are missing in `chunks`. */
  readonly failedChunks: number;
  /** Why the first of them failed. Not given when there is no speech service at all. */
  readonly failure?: string | undefined;
  /** Pieces in a language no speech service that is set up has a voice for. They are missing in `chunks` as well. */
  readonly withoutVoice: readonly UnspokenPiece[];
  /** Another service spoke than the one that was chosen, and why. */
  readonly instead?: InsteadOf | undefined;
}

export interface UnspokenPiece {
  readonly index: number;
  readonly text: string;
  /** By its name: "Persian". */
  readonly language: string;
}

export interface SpokenTurnStatus {
  readonly speaking: boolean;
  readonly turnId: string | null;
  readonly sessionId: string | null;
  readonly interrupted: boolean;
}

/**
 * `message` is what is spoken up to the end of this piece, which alone may not tell its language. `language` is that of
 * the listener, and `chatId` the chat it is from, which may have a voice of its own.
 */
export type ChunkSynthesizerFn = (
  text: string,
  voice?: string,
  provider?: string,
  signal?: AbortSignal,
  about?: { readonly message: string; readonly language?: string | undefined; readonly chatId?: string | undefined },
) => Promise<{ readonly mimeType: string; readonly audioBase64: string; readonly instead?: InsteadOf | undefined }>;

/** So much of what was spoken last is kept to tell the language. */
const MAX_MESSAGE_CHARS = 2_000;

export const MAX_SPOKEN_DELTA_CHARS = 8_192;
export const MAX_SPOKEN_SESSION_CHARS = 65_536;
export const MAX_SPOKEN_SESSION_CHUNKS = 64;
export const MAX_SPOKEN_SESSION_AUDIO_BYTES = 16 * 1024 * 1024;
export const MAX_SPOKEN_TOTAL_AUDIO_BYTES = 64 * 1024 * 1024;
export const SPOKEN_SESSION_IDLE_TTL_MS = 5 * 60_000;

interface InternalSpokenSession {
  readonly id: string;
  readonly turnId: string;
  readonly voice?: string | undefined;
  readonly provider?: string | undefined;
  readonly language?: string | undefined;
  readonly chatId?: string | undefined;
  instead?: InsteadOf | undefined;
  message: string;
  readonly chunker: TtsTextChunker;
  readonly chunks: SpokenAudioChunk[];
  readonly pending: Array<Promise<void>>;
  readonly abortController: AbortController;
  opQueue: Promise<void>;
  interrupted: boolean;
  finishRequested: boolean;
  finishing: boolean;
  nextIndex: number;
  failedChunks: number;
  failure?: string | undefined;
  readonly withoutVoice: UnspokenPiece[];
  totalChars: number;
  bufferedAudioBytes: number;
  lastActivityAt: number;
  bufferError?: Error | undefined;
}

export class StreamingVoiceSessionManager {
  private readonly sessions = new Map<string, InternalSpokenSession>();
  private totalBufferedAudioBytes = 0;

  private releaseSessionChunks(s: InternalSpokenSession): void {
    if (s.bufferedAudioBytes > 0) {
      this.totalBufferedAudioBytes = Math.max(0, this.totalBufferedAudioBytes - s.bufferedAudioBytes);
      s.bufferedAudioBytes = 0;
    }
    if (s.chunks.length > 0) {
      s.chunks.length = 0;
    }
  }

  private abortSession(s: InternalSpokenSession, reason: string): void {
    s.interrupted = true;
    this.releaseSessionChunks(s);
    try {
      if (!s.abortController.signal.aborted) {
        s.abortController.abort(new Error(reason));
      }
    } catch { /* ignore */ }
  }

  private idleTtlMs(): number {
    const configured = this.hooks?.idleTtlMs;
    return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : SPOKEN_SESSION_IDLE_TTL_MS;
  }

  /** Evict idle/abandoned spoken sessions past the idle TTL and release their buffered audio. */
  pruneIdleSessions(nowMs = Date.now()): number {
    const ttlMs = this.idleTtlMs();
    let evicted = 0;
    for (const [id, s] of this.sessions.entries()) {
      if (s.finishing) continue;
      if (nowMs - s.lastActivityAt > ttlMs) {
        this.abortSession(s, 'Voice session expired due to inactivity');
        this.sessions.delete(id);
        evicted += 1;
      }
    }
    return evicted;
  }

  constructor(
    private readonly synthesizeChunk: ChunkSynthesizerFn,
    private readonly hooks?: {
      readonly assertActive?: (() => void) | undefined;
      readonly validateProvider?: ((provider: string | undefined) => string | undefined) | undefined;
      readonly idleTtlMs?: number | undefined;
      readonly nowFn?: (() => number) | undefined;
    },
  ) {}

  private nowMs(): number {
    return this.hooks?.nowFn ? this.hooks.nowFn() : Date.now();
  }

  start(
    voiceOrOptions?: string | {
      readonly voice?: string | undefined;
      readonly provider?: string | undefined;
      readonly turnId?: string | undefined;
      readonly language?: string | undefined;
      readonly chatId?: string | undefined;
    },
    providerArg?: string,
  ): string {
    this.hooks?.assertActive?.();
    const now = this.nowMs();
    this.pruneIdleSessions(now);
    const voice = typeof voiceOrOptions === 'string' ? voiceOrOptions : voiceOrOptions?.voice;
    const rawProvider = typeof voiceOrOptions === 'string'
      ? providerArg
      : (voiceOrOptions?.provider ?? providerArg);
    const requestedTurnId = typeof voiceOrOptions === 'object' ? voiceOrOptions?.turnId?.trim() : undefined;
    const provider = this.hooks?.validateProvider ? this.hooks.validateProvider(rawProvider) : rawProvider;
    if (this.sessions.size >= 64) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) {
        const prev = this.sessions.get(oldest);
        if (prev) this.abortSession(prev, 'Voice session evicted');
        this.sessions.delete(oldest);
      }
    }
    const id = `vsess_${randomUUID().slice(0, 10)}`;
    this.sessions.set(id, {
      id,
      turnId: requestedTurnId || id,
      ...(voice ? { voice } : {}),
      ...(provider ? { provider } : {}),
      language: typeof voiceOrOptions === 'object' ? voiceOrOptions.language : undefined,
      chatId: typeof voiceOrOptions === 'object' ? voiceOrOptions.chatId : undefined,
      message: '',
      chunker: new TtsTextChunker(),
      chunks: [],
      pending: [],
      abortController: new AbortController(),
      opQueue: Promise.resolve(),
      interrupted: false,
      finishRequested: false,
      finishing: false,
      nextIndex: 0,
      failedChunks: 0,
      withoutVoice: [],
      totalChars: 0,
      bufferedAudioBytes: 0,
      lastActivityAt: now,
    });
    return id;
  }

  getStatus(sessionId?: string): SpokenTurnStatus {
    this.pruneIdleSessions(this.nowMs());
    if (sessionId !== undefined) {
      const s = this.sessions.get(sessionId);
      if (!s) {
        return { speaking: false, turnId: null, sessionId: null, interrupted: false };
      }
      return {
        speaking: !s.interrupted && !s.finishing,
        turnId: s.turnId,
        sessionId: s.id,
        interrupted: s.interrupted,
      };
    }
    let active: InternalSpokenSession | undefined;
    let latest: InternalSpokenSession | undefined;
    for (const s of this.sessions.values()) {
      latest = s;
      if (!s.interrupted && !s.finishing) {
        active = s;
      }
    }
    const chosen = active ?? latest;
    if (!chosen) {
      return { speaking: false, turnId: null, sessionId: null, interrupted: false };
    }
    return {
      speaking: !chosen.interrupted && !chosen.finishing,
      turnId: chosen.turnId,
      sessionId: chosen.id,
      interrupted: chosen.interrupted,
    };
  }

  private bufferChunkOrFail(s: InternalSpokenSession, idx: number, text: string, res: { readonly mimeType: string; readonly audioBase64: string }): void {
    if (s.interrupted || s.bufferError) return;
    const chunkBytes = Buffer.byteLength(res.audioBase64, 'utf8');
    if (s.bufferedAudioBytes + chunkBytes > MAX_SPOKEN_SESSION_AUDIO_BYTES) {
      const err = new Error(
        `Voice session "${s.id}" exceeded maximum buffered audio size (${MAX_SPOKEN_SESSION_AUDIO_BYTES} bytes).`,
      );
      s.bufferError = err;
      this.abortSession(s, err.message);
      return;
    }
    if (this.totalBufferedAudioBytes + chunkBytes > MAX_SPOKEN_TOTAL_AUDIO_BYTES) {
      this.pruneIdleSessions(this.nowMs());
    }
    if (this.totalBufferedAudioBytes + chunkBytes > MAX_SPOKEN_TOTAL_AUDIO_BYTES) {
      const err = new Error(
        `Voice session manager exceeded global buffered audio cap (${MAX_SPOKEN_TOTAL_AUDIO_BYTES} bytes).`,
      );
      s.bufferError = err;
      this.abortSession(s, err.message);
      return;
    }
    s.bufferedAudioBytes += chunkBytes;
    this.totalBufferedAudioBytes += chunkBytes;
    s.chunks.push({ index: idx, text, mimeType: res.mimeType, audioBase64: res.audioBase64 });
    s.chunks.sort((a, b) => a.index - b.index);
  }

  private queuePiece(s: InternalSpokenSession, text: string): void {
    const index = s.nextIndex++;
    // The reply is made again without the gap. Until then a service that is down would hold up every piece in turn.
    if (s.failedChunks > 0) {
      s.failedChunks += 1;
      return;
    }
    s.message = lastChars(`${s.message} ${text}`.trimStart(), MAX_MESSAGE_CHARS);
    const task = this.synthesizeChunk(text, s.voice, s.provider, s.abortController.signal, { message: s.message, language: s.language, chatId: s.chatId })
      .then((res) => {
        s.instead ??= res.instead;
        this.bufferChunkOrFail(s, index, text, res);
      })
      .catch((err: unknown) => {
        if (err instanceof NoVoiceError) {
          s.withoutVoice.push({ index, text, language: err.language });
          return;
        }
        s.failedChunks += 1;
        if (!(err instanceof NoSpeechServiceError)) s.failure ??= err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        const pos = s.pending.indexOf(task);
        if (pos !== -1) s.pending.splice(pos, 1);
      });
    s.pending.push(task);
  }

  async pushDelta(sessionId: string, delta: string): Promise<number> {
    this.hooks?.assertActive?.();
    const now = this.nowMs();
    this.pruneIdleSessions(now);
    if (delta.length > MAX_SPOKEN_DELTA_CHARS) {
      throw new Error(`Voice spoken delta exceeds maximum length (${MAX_SPOKEN_DELTA_CHARS} chars).`);
    }
    const s = this.sessions.get(sessionId);
    if (!s) return 0;
    s.lastActivityAt = now;
    if (s.bufferError) throw s.bufferError;
    if (s.interrupted || s.finishRequested || s.finishing) return 0;

    const run = async (): Promise<number> => {
      this.hooks?.assertActive?.();
      s.lastActivityAt = this.nowMs();
      if (s.bufferError) throw s.bufferError;
      if (s.interrupted || s.finishing) return 0;
      if (s.totalChars + delta.length > MAX_SPOKEN_SESSION_CHARS) {
        const err = new Error(
          `Voice session "${sessionId}" exceeded maximum cumulative text length (${MAX_SPOKEN_SESSION_CHARS} chars).`,
        );
        s.bufferError = err;
        this.abortSession(s, err.message);
        throw err;
      }
      s.totalChars += delta.length;
      const readyTexts = s.chunker.push(delta);
      let queued = 0;
      for (const text of readyTexts) {
        // Bounded 2-slot synthesis concurrency
        while (s.pending.length >= 2 && !s.interrupted && !s.bufferError) {
          await Promise.race(s.pending);
        }
        if (s.bufferError) throw s.bufferError;
        if (s.interrupted) break;
        if (s.nextIndex >= MAX_SPOKEN_SESSION_CHUNKS) {
          const err = new Error(
            `Voice session "${sessionId}" exceeded maximum buffered audio chunks (${MAX_SPOKEN_SESSION_CHUNKS}).`,
          );
          s.bufferError = err;
          this.abortSession(s, err.message);
          throw err;
        }
        queued += 1;
        this.queuePiece(s, text);
      }
      if (s.bufferError) throw s.bufferError;
      return queued;
    };

    const prev = s.opQueue;
    const resultPromise = prev.then(run, run);
    s.opQueue = resultPromise.then(() => undefined, () => undefined);
    return resultPromise;
  }

  interrupt(sessionId: string): boolean {
    this.pruneIdleSessions(this.nowMs());
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.lastActivityAt = this.nowMs();
    this.abortSession(s, 'Voice session interrupted');
    return true;
  }

  async finish(sessionId: string): Promise<StreamingVoiceSession> {
    this.pruneIdleSessions(this.nowMs());
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Unknown voice session: ${sessionId}`);
    if (s.finishRequested || s.finishing) throw new Error(`Voice session "${sessionId}" is already finishing`);
    s.finishRequested = true;
    s.lastActivityAt = this.nowMs();
    const waitForPrior = s.opQueue;
    try {
      await waitForPrior;
      s.finishing = true;
      if (s.bufferError) {
        await Promise.allSettled(s.pending);
        throw s.bufferError;
      }
      if (!s.interrupted) {
        for (const text of s.chunker.flush()) {
          while (s.pending.length >= 2 && !s.interrupted && !s.bufferError) {
            await Promise.race(s.pending);
          }
          if (s.bufferError) break;
          if (s.interrupted) break;
          if (s.nextIndex >= MAX_SPOKEN_SESSION_CHUNKS) {
            const err = new Error(
              `Voice session "${sessionId}" exceeded maximum buffered audio chunks (${MAX_SPOKEN_SESSION_CHUNKS}).`,
            );
            s.bufferError = err;
            this.abortSession(s, err.message);
            break;
          }
          this.queuePiece(s, text);
        }
      }
      await Promise.allSettled(s.pending);
      if (s.bufferError) throw s.bufferError;
      s.chunks.sort((a, b) => a.index - b.index);
      return {
        id: s.id,
        interrupted: s.interrupted,
        chunks: [...s.chunks],
        failedChunks: s.failedChunks,
        failure: s.failure,
        withoutVoice: s.withoutVoice.sort((a, b) => a.index - b.index),
        instead: s.instead,
      };
    } finally {
      this.releaseSessionChunks(s);
      this.sessions.delete(sessionId);
    }
  }

  dispose(): void {
    for (const s of this.sessions.values()) this.abortSession(s, VOICE_SWITCHED_OFF);
    this.sessions.clear();
    this.totalBufferedAudioBytes = 0;
  }
}
