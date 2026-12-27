/** A dictation. The service keeps it on disk until its text was taken, or until it is thrown away. */
export interface KeptRecording {
  readonly id: string;
  readonly startedAt: number;
  readonly durationMs: number;
  /** It is still being recorded, it is being written down, or nothing goes on with it. */
  readonly state: 'recording' | 'writing' | 'kept';
  /** How much of what was recorded is written down, from 0 to 1. */
  readonly written: number;
  /** Why it is not written down to its end. */
  readonly problem?: string | undefined;
}

/** The problem of one that somebody stopped writing down. */
export const WRITING_STOPPED = 'It was stopped';

/** The event that brings the recordings when they have changed. */
export const RECORDINGS_CHANGED = 'voice.recordings';

/** A piece of a dictation that somebody else than the service records. */
export interface RecordingPiece {
  readonly recordingId: string;
  /** From 0. A part can be played on its own. */
  readonly part: number;
  /** Where in the part the piece begins. */
  readonly offset: number;
  /** `PCM` of `wav.ts` is sound with no file around it. */
  readonly mimeType: string;
  readonly dataBase64: string;
  /** How long the part is up to the end of the piece. */
  readonly durationMs: number;
  readonly language?: string | undefined;
}

/** Some speech services take no more than a minute at once. */
export const LONGEST_PART_MS = 55_000;
/** From here on a part ends at a quiet place. */
export const PART_MAY_END_MS = 40_000;

/**
 * What was understood of the parts. Chinese, Japanese and Thai have no spaces between sentences. Their scripts share some
 * characters, such as the one for a long vowel (`scx`).
 */
export function joinSpoken(texts: readonly string[]): string {
  return texts.map((text) => text.trim()).filter(Boolean).reduce((before, text) =>
    before === '' || /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Thai}\uff01\uff0c\uff1f]$/u.test(before) ? before + text : `${before} ${text}`, '');
}
