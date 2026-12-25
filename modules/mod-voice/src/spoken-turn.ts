import { randomUUID } from 'node:crypto';
import { redactLocalText, StreamingSecretScrubber } from '@goodvibes/redaction';

/**
 * Streaming spoken-turn pipeline lifted from v3 `platform/voice/spoken-turn/`:
 * - `StreamingCodeFenceFilter`: strips ``` fenced code blocks across streaming chunk boundaries
 * - `stripMarkdownForSpeech`: turns headings, links, bold/italic, tables, and inline code into natural speech
 * - `TtsTextChunker`: accumulates streaming deltas, flushes clean sentence chunks, and scrubs secrets BEFORE TTS
 * - `StreamingVoiceSessionManager`: bounded 2-slot synthesis pipeline with immediate `interrupt()` (barge-in)
 */

export class StreamingCodeFenceFilter {
  private inFence = false;
  private carry = '';
  private atLineStart = true;

  reset(): void {
    this.inFence = false;
    this.carry = '';
    this.atLineStart = true;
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
        this.atLineStart = true;
        if (wasLineStart && /^[ \t]*```/.test(line)) {
          this.inFence = !this.inFence;
          if (this.inFence) out += ' (code omitted) \n';
          continue;
        }
        if (!this.inFence) {
          out += `${line}\n`;
        }
      } else {
        const rem = combined.slice(cursor);
        cursor = combined.length;
        if (this.atLineStart) {
          if (/^[ \t\r]*$/.test(rem) || /^[ \t]*`{1,2}\r?$/.test(rem) || /^[ \t]*```/.test(rem)) {
            this.carry = rem;
            break;
          }
          this.atLineStart = false;
        }
        if (!this.inFence) {
          out += rem;
        }
      }
    }

    return out;
  }

  flush(): string {
    const rem = this.carry;
    const wasLineStart = this.atLineStart;
    this.carry = '';
    this.atLineStart = true;
    if (!rem || this.inFence) return '';
    if (wasLineStart && /^[ \t]*```/.test(rem)) return '';
    return rem;
  }
}

export function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\[\]\r\n]*)\]\([^()\r\n]+\)/g, '$1')
    .replace(/\[([^\[\]\r\n]+)\]\([^()\r\n]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/(\*\*|__|\*|_)(.*?)\1/g, '$2')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/\s+/g, ' ')
    .trim();
}

export class TtsTextChunker {
  private readonly fenceFilter = new StreamingCodeFenceFilter();
  private readonly scrubber: StreamingSecretScrubber;
  private buffer = '';

  constructor(private readonly extraSecrets?: () => readonly string[]) {
    this.scrubber = new StreamingSecretScrubber({
      ...(extraSecrets ? { getSecretValues: extraSecrets } : {}),
    });
  }

  push(delta: string): string[] {
    const filtered = this.fenceFilter.push(delta);
    if (!filtered) return [];
    const safe = this.scrubber.push(filtered);
    if (!safe) return [];
    this.buffer += safe;
    return this.extractChunks(false);
  }

  flush(): string[] {
    const tail = this.fenceFilter.flush();
    const safeTail = tail ? this.scrubber.push(tail) : '';
    const flushed = this.scrubber.flush();
    this.buffer += safeTail + flushed;
    return this.extractChunks(true);
  }

  private extractChunks(final: boolean): string[] {
    const chunks: string[] = [];
    // `this.buffer` receives only already-scrubbed safe prefixes from `StreamingSecretScrubber`,
    // never mutating incomplete secrets or PEM blocks in place across chunk boundaries.
    const sentenceRe = final ? /[.!?](?:\s+|$)/ : /[.!?]\s+/;
    while (true) {
      const match = sentenceRe.exec(this.buffer);
      if (match) {
        const endIdx = match.index + 1;
        const rawSentence = this.buffer.slice(0, endIdx);
        this.buffer = this.buffer.slice(match.index + match[0].length);
        const clean = this.prepareForSpeech(rawSentence);
        if (clean) chunks.push(clean);
        continue;
      }
      if (!final && this.buffer.length >= 220) {
        const cut = lastWhitespaceIndex(this.buffer, 200);
        let idx = -1;
        if (cut > 40) {
          idx = cut;
        } else {
          // A long non-whitespace token may be straddling index 200; wait until whitespace arrives or the safety cap is hit.
          const nextWs = nextWhitespaceIndex(this.buffer, 200);
          if (nextWs !== -1 && nextWs <= 512) {
            idx = nextWs;
          } else if (this.buffer.length >= 512) {
            idx = 512;
          }
        }
        if (idx === -1) break;
        const rawPart = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx).trimStart();
        const clean = this.prepareForSpeech(rawPart);
        if (clean) chunks.push(clean);
        continue;
      }
      break;
    }
    if (final && this.buffer.trim()) {
      const clean = this.prepareForSpeech(this.buffer);
      this.buffer = '';
      if (clean) chunks.push(clean);
    }
    return chunks;
  }

  private prepareForSpeech(alreadyScrubbed: string): string {
    return redactLocalText(stripMarkdownForSpeech(alreadyScrubbed), this.extraSecrets?.());
  }
}

function lastWhitespaceIndex(s: string, maxIdx: number): number {
  for (let i = Math.min(maxIdx, s.length - 1); i >= 0; i -= 1) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') return i;
  }
  return -1;
}

function nextWhitespaceIndex(s: string, fromIdx: number): number {
  for (let i = Math.max(0, fromIdx); i < s.length; i += 1) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') return i;
  }
  return -1;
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
}

export interface SpokenTurnStatus {
  readonly speaking: boolean;
  readonly turnId: string | null;
  readonly sessionId: string | null;
  readonly interrupted: boolean;
}

export type ChunkSynthesizerFn = (
  text: string,
  voice?: string,
  provider?: string,
  signal?: AbortSignal,
) => Promise<{ readonly mimeType: string; readonly audioBase64: string }>;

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
    private readonly extraSecrets?: () => readonly string[],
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
    voiceOrOptions?: string | { readonly voice?: string | undefined; readonly provider?: string | undefined; readonly turnId?: string | undefined },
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
      chunker: new TtsTextChunker(this.extraSecrets),
      chunks: [],
      pending: [],
      abortController: new AbortController(),
      opQueue: Promise.resolve(),
      interrupted: false,
      finishRequested: false,
      finishing: false,
      nextIndex: 0,
      failedChunks: 0,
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
        const idx = s.nextIndex++;
        queued += 1;
        const task = this.synthesizeChunk(text, s.voice, s.provider, s.abortController.signal)
          .then((res) => {
            this.bufferChunkOrFail(s, idx, text, res);
          })
          .catch(() => { s.failedChunks += 1; })
          .finally(() => {
            const pos = s.pending.indexOf(task);
            if (pos !== -1) s.pending.splice(pos, 1);
          });
        s.pending.push(task);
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
          const idx = s.nextIndex++;
          const task = this.synthesizeChunk(text, s.voice, s.provider, s.abortController.signal)
            .then((res) => {
              this.bufferChunkOrFail(s, idx, text, res);
            })
            .catch(() => { s.failedChunks += 1; })
            .finally(() => {
              const pos = s.pending.indexOf(task);
              if (pos !== -1) s.pending.splice(pos, 1);
            });
          s.pending.push(task);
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
      };
    } finally {
      this.releaseSessionChunks(s);
      this.sessions.delete(sessionId);
    }
  }

  dispose(): void {
    for (const s of this.sessions.values()) this.abortSession(s, 'Voice session manager disposed');
    this.sessions.clear();
    this.totalBufferedAudioBytes = 0;
  }
}
