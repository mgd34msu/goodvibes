import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_WAKE_PHRASES,
  matchWakePhrase,
  normalizeWakeText,
  selectSupportedAudioMimeType,
} from './wake-runtime.ts';

describe('wake-word phrase matcher & audio MIME negotiation', () => {
  test('selects Safari/iOS audio/mp4 fallback and returns undefined if none supported', () => {
    expect(selectSupportedAudioMimeType((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(selectSupportedAudioMimeType((m) => m === 'audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus');
    expect(selectSupportedAudioMimeType(() => false)).toBeUndefined();
  });
  test('normalizes punctuation, casing, and whitespace', () => {
    expect(normalizeWakeText('  Hey, GoodVibes!!  Run tests. ')).toBe('hey goodvibes run tests');
  });

  test('matches default and custom wake phrases and extracts trailing command', () => {
    const direct = matchWakePhrase('Hey GoodVibes, check git status', DEFAULT_WAKE_PHRASES);
    expect(direct.matched).toBe(true);
    expect(direct.phrase).toBe('hey goodvibes');
    expect(direct.remainder).toBe('check git status');

    const bare = matchWakePhrase('Okay GoodVibes!');
    expect(bare.matched).toBe(true);
    expect(bare.remainder).toBe('');

    const custom = matchWakePhrase('Yo computer open terminal', ['yo computer']);
    expect(custom.matched).toBe(true);
    expect(custom.remainder).toBe('open terminal');

    const miss = matchWakePhrase('hello world nothing to see');
    expect(miss.matched).toBe(false);
    expect(miss.remainder).toBe('');
  });
});
