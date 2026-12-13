import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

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
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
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
  private buffer = '';

  constructor(private readonly extraSecrets?: () => readonly string[]) {}

  push(delta: string): string[] {
    const filtered = this.fenceFilter.push(delta);
    if (!filtered) return [];
    this.buffer += filtered;
    return this.extractChunks(false);
  }

  flush(): string[] {
    this.buffer += this.fenceFilter.flush();
    return this.extractChunks(true);
  }

  private extractChunks(final: boolean): string[] {
    const chunks: string[] = [];
    // Redact the complete accumulated buffer BEFORE cutting chunks so split credentials
    // (built-in patterns or extraSecrets) can never leak in plaintext halves.
    this.buffer = redactLocalText(this.buffer, this.extraSecrets?.());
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
          // A long non-whitespace token (e.g., an in-flight API key or JWT) may be
          // straddling index 200; wait until whitespace arrives or the safety cap is hit.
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

  private prepareForSpeech(alreadyRedacted: string): string {
    return stripMarkdownForSpeech(alreadyRedacted);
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
}

export type ChunkSynthesizerFn = (text: string, voice?: string) => Promise<{ readonly mimeType: string; readonly audioBase64: string }>;

export const MAX_SPOKEN_DELTA_CHARS = 8_192;
export const MAX_SPOKEN_SESSION_CHARS = 65_536;
export const MAX_SPOKEN_SESSION_CHUNKS = 64;
export const MAX_SPOKEN_SESSION_AUDIO_BYTES = 16 * 1024 * 1024;

export class StreamingVoiceSessionManager {
  private readonly sessions = new Map<string, {
    readonly id: string;
    readonly voice?: string | undefined;
    readonly chunker: TtsTextChunker;
    readonly chunks: SpokenAudioChunk[];
    readonly pending: Array<Promise<void>>;
    interrupted: boolean;
    finishing: boolean;
    nextIndex: number;
    totalChars: number;
    bufferedAudioBytes: number;
    bufferError?: Error | undefined;
  }>();

  constructor(
    private readonly synthesizeChunk: ChunkSynthesizerFn,
    private readonly extraSecrets?: () => readonly string[],
  ) {}

  start(voice?: string): string {
    if (this.sessions.size >= 64) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) {
        const prev = this.sessions.get(oldest);
        if (prev) prev.interrupted = true;
        this.sessions.delete(oldest);
      }
    }
    const id = `vsess_${randomUUID().slice(0, 10)}`;
    this.sessions.set(id, {
      id,
      ...(voice ? { voice } : {}),
      chunker: new TtsTextChunker(this.extraSecrets),
      chunks: [],
      pending: [],
      interrupted: false,
      finishing: false,
      nextIndex: 0,
      totalChars: 0,
      bufferedAudioBytes: 0,
    });
    return id;
  }

  async pushDelta(sessionId: string, delta: string): Promise<number> {
    if (delta.length > MAX_SPOKEN_DELTA_CHARS) {
      throw new Error(`Voice spoken delta exceeds maximum length (${MAX_SPOKEN_DELTA_CHARS} chars).`);
    }
    const s = this.sessions.get(sessionId);
    if (!s) return 0;
    if (s.bufferError) throw s.bufferError;
    if (s.interrupted || s.finishing) return 0;
    if (s.totalChars + delta.length > MAX_SPOKEN_SESSION_CHARS) {
      throw new Error(
        `Voice session "${sessionId}" exceeded maximum cumulative text length (${MAX_SPOKEN_SESSION_CHARS} chars).`,
      );
    }
    s.totalChars += delta.length;
    const readyTexts = s.chunker.push(delta);
    for (const text of readyTexts) {
      // Bounded 2-slot synthesis concurrency
      while (s.pending.length >= 2 && !s.interrupted && !s.finishing && !s.bufferError) {
        await Promise.race(s.pending);
      }
      if (s.bufferError) throw s.bufferError;
      if (s.interrupted || s.finishing) break;
      if (s.nextIndex >= MAX_SPOKEN_SESSION_CHUNKS) {
        const err = new Error(
          `Voice session "${sessionId}" exceeded maximum buffered audio chunks (${MAX_SPOKEN_SESSION_CHUNKS}).`,
        );
        s.bufferError = err;
        s.interrupted = true;
        throw err;
      }
      const idx = s.nextIndex++;
      const task = this.synthesizeChunk(text, s.voice)
        .then((res) => {
          if (!s.interrupted && !s.bufferError) {
            const chunkBytes = Buffer.byteLength(res.audioBase64, 'utf8');
            if (s.bufferedAudioBytes + chunkBytes > MAX_SPOKEN_SESSION_AUDIO_BYTES) {
              s.bufferError = new Error(
                `Voice session "${sessionId}" exceeded maximum buffered audio size (${MAX_SPOKEN_SESSION_AUDIO_BYTES} bytes).`,
              );
              s.interrupted = true;
              return;
            }
            s.bufferedAudioBytes += chunkBytes;
            s.chunks.push({ index: idx, text, mimeType: res.mimeType, audioBase64: res.audioBase64 });
            s.chunks.sort((a, b) => a.index - b.index);
          }
        })
        .catch(() => { /* drop failed chunk gracefully without crashing turn */ })
        .finally(() => {
          const pos = s.pending.indexOf(task);
          if (pos !== -1) s.pending.splice(pos, 1);
        });
      s.pending.push(task);
    }
    if (s.bufferError) throw s.bufferError;
    return readyTexts.length;
  }

  interrupt(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.interrupted = true;
    return true;
  }

  async finish(sessionId: string): Promise<StreamingVoiceSession> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Unknown voice session: ${sessionId}`);
    if (s.finishing) throw new Error(`Voice session "${sessionId}" is already finishing`);
    s.finishing = true;
    try {
      if (s.bufferError) {
        await Promise.allSettled(s.pending);
        throw s.bufferError;
      }
      if (!s.interrupted) {
        for (const text of s.chunker.flush()) {
          while (s.pending.length >= 2 && !s.bufferError) {
            await Promise.race(s.pending);
          }
          if (s.bufferError) break;
          if (s.interrupted) break;
          if (s.nextIndex >= MAX_SPOKEN_SESSION_CHUNKS) {
            s.bufferError = new Error(
              `Voice session "${sessionId}" exceeded maximum buffered audio chunks (${MAX_SPOKEN_SESSION_CHUNKS}).`,
            );
            s.interrupted = true;
            break;
          }
          const idx = s.nextIndex++;
          const task = this.synthesizeChunk(text, s.voice)
            .then((res) => {
              if (!s.interrupted && !s.bufferError) {
                const chunkBytes = Buffer.byteLength(res.audioBase64, 'utf8');
                if (s.bufferedAudioBytes + chunkBytes > MAX_SPOKEN_SESSION_AUDIO_BYTES) {
                  s.bufferError = new Error(
                    `Voice session "${sessionId}" exceeded maximum buffered audio size (${MAX_SPOKEN_SESSION_AUDIO_BYTES} bytes).`,
                  );
                  s.interrupted = true;
                  return;
                }
                s.bufferedAudioBytes += chunkBytes;
                s.chunks.push({ index: idx, text, mimeType: res.mimeType, audioBase64: res.audioBase64 });
              }
            })
            .catch(() => { /* drop failed trailing chunk gracefully */ })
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
      };
    } finally {
      this.sessions.delete(sessionId);
    }
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.interrupted = true;
    this.sessions.clear();
  }
}
