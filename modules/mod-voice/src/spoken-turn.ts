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

  push(chunk: string): string {
    const combined = this.carry + chunk;
    this.carry = '';
    const endsWithNewline = combined.endsWith('\n');
    const lines = combined.split('\n');
    const last = lines.pop() ?? '';
    if (!endsWithNewline && last.trim().startsWith('`') && last.trim().length < 3) {
      this.carry = last;
    } else if (!endsWithNewline) {
      lines.push(last);
    }

    const out: string[] = [];
    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        this.inFence = !this.inFence;
        if (this.inFence) out.push(' (code omitted) ');
        continue;
      }
      if (!this.inFence) out.push(line);
    }
    const joined = out.join('\n');
    return endsWithNewline && joined.length > 0 ? `${joined}\n` : joined;
  }

  flush(): string {
    const rem = this.carry;
    this.carry = '';
    if (!rem || this.inFence || /^\s*```/.test(rem)) return '';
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
    while (true) {
      const match = /[.!?](?:\s+|$)/.exec(this.buffer);
      if (match) {
        const endIdx = match.index + 1;
        const rawSentence = this.buffer.slice(0, endIdx);
        this.buffer = this.buffer.slice(match.index + match[0].length);
        const clean = this.prepareForSpeech(rawSentence);
        if (clean) chunks.push(clean);
        continue;
      }
      if (!final && this.buffer.length >= 220) {
        const cut = this.buffer.lastIndexOf(' ', 200);
        const idx = cut > 40 ? cut : 200;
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

  private prepareForSpeech(raw: string): string {
    const scrubbed = redactLocalText(raw, this.extraSecrets?.());
    return stripMarkdownForSpeech(scrubbed);
  }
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

export class StreamingVoiceSessionManager {
  private readonly sessions = new Map<string, {
    readonly id: string;
    readonly voice?: string | undefined;
    readonly chunker: TtsTextChunker;
    readonly chunks: SpokenAudioChunk[];
    readonly pending: Array<Promise<void>>;
    interrupted: boolean;
    nextIndex: number;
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
      nextIndex: 0,
    });
    return id;
  }

  async pushDelta(sessionId: string, delta: string): Promise<number> {
    const s = this.sessions.get(sessionId);
    if (!s || s.interrupted) return 0;
    const readyTexts = s.chunker.push(delta);
    for (const text of readyTexts) {
      // Bounded 2-slot synthesis concurrency
      while (s.pending.length >= 2) {
        await Promise.race(s.pending);
      }
      if (s.interrupted) break;
      const idx = s.nextIndex++;
      const task = this.synthesizeChunk(text, s.voice)
        .then((res) => {
          if (!s.interrupted) {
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
    try {
      if (!s.interrupted) {
        for (const text of s.chunker.flush()) {
          while (s.pending.length >= 2) {
            await Promise.race(s.pending);
          }
          if (s.interrupted) break;
          const idx = s.nextIndex++;
          const task = this.synthesizeChunk(text, s.voice)
            .then((res) => {
              if (!s.interrupted) {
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
