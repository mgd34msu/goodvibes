import { describe, expect, test } from 'bun:test';
import {
  REGISTERED_LANGUAGES,
  highlightCodeLines,
  highlightCodeLinesAsync,
  isHighlightLanguageLoaded,
  loadHighlightLanguage,
  normalizeLanguage,
} from './highlight.ts';

describe('highlight.js pure-JS syntax highlighter (lazy grammars)', () => {
  test('registers 25 explicit languages and normalizes aliases synchronously without loading grammars', () => {
    expect(REGISTERED_LANGUAGES.length).toBeGreaterThanOrEqual(25);
    expect(normalizeLanguage('language-tsx')).toBe('typescript');
    expect(normalizeLanguage('py')).toBe('python');
    expect(normalizeLanguage('rs')).toBe('rust');
    expect(normalizeLanguage('yml')).toBe('yaml');
    expect(normalizeLanguage('toml')).toBe('ini');
    expect(normalizeLanguage('unknown-lang-xyz')).toBe('plaintext');
    expect(normalizeLanguage(undefined)).toBe('plaintext');
  });

  test('lazily loads TypeScript grammar on demand and highlights multiline code without entity leaks', async () => {
    const src = [
      '/* block',
      '   comment */',
      'const msg = "<script>&\\"hi\\"</script>";',
      'export function add(a: number, b: number): number { return a + b; }',
    ].join('\n');

    // Synchronous call before load returns safe plain lines marked pending (never throws)
    if (!isHighlightLanguageLoaded('typescript')) {
      const pre = highlightCodeLines(src, 'language-ts');
      expect(pre.language).toBe('typescript');
      expect(pre.pending).toBe(true);
      expect(pre.lines.length).toBe(4);
    }

    const out = await highlightCodeLinesAsync(src, 'language-ts');
    expect(out.language).toBe('typescript');
    expect(out.lines.length).toBe(4);
    expect(isHighlightLanguageLoaded('typescript')).toBe(true);

    // Every line reassembles to exact original text (HTML entities decoded cleanly)
    const reconstructed = out.lines.map((line) => line.map((t) => t.text).join('')).join('\n');
    expect(reconstructed).toBe(src);

    // Both block comment lines carry hljs-comment class
    expect(out.lines[0]!.some((t) => t.className?.includes('hljs-comment'))).toBe(true);
    expect(out.lines[1]!.some((t) => t.className?.includes('hljs-comment'))).toBe(true);
    // Keyword token present on export function line
    expect(out.lines[3]!.some((t) => t.className?.includes('hljs-keyword') && t.text === 'export')).toBe(true);

    // Subsequent synchronous calls hit the in-memory grammar cache immediately
    const syncCached = highlightCodeLines(src, 'language-ts');
    expect(syncCached.pending).toBeUndefined();
    expect(syncCached.lines[3]!.some((t) => t.className?.includes('hljs-keyword') && t.text === 'export')).toBe(true);
  });

  test('deduplicates concurrent grammar loads and handles empty/plaintext inputs safely', async () => {
    const [a, b] = await Promise.all([loadHighlightLanguage('rust'), loadHighlightLanguage('rs')]);
    expect(a).toBe(true);
    expect(b).toBe(true);

    expect(highlightCodeLines('', 'ts').lines).toEqual([[]]);
    const plain = highlightCodeLines('hello\nworld', 'txt');
    expect(plain.language).toBe('plaintext');
    expect(plain.lines.length).toBe(2);
    expect(plain.lines[0]![0]?.className).toBeUndefined();
  });
});
