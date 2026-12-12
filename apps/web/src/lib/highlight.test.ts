import { describe, expect, test } from 'bun:test';
import { REGISTERED_LANGUAGES, highlightCodeLines, normalizeLanguage } from './highlight.ts';

describe('highlight.js pure-JS syntax highlighter', () => {
  test('registers 25 explicit languages and normalizes aliases', () => {
    expect(REGISTERED_LANGUAGES.length).toBeGreaterThanOrEqual(25);
    expect(normalizeLanguage('language-tsx')).toBe('typescript');
    expect(normalizeLanguage('py')).toBe('python');
    expect(normalizeLanguage('rs')).toBe('rust');
    expect(normalizeLanguage('yml')).toBe('yaml');
    expect(normalizeLanguage('toml')).toBe('ini');
    expect(normalizeLanguage('unknown-lang-xyz')).toBe('plaintext');
    expect(normalizeLanguage(undefined)).toBe('plaintext');
  });

  test('highlights multiline TypeScript without raw HTML tags or entity leaks', () => {
    const src = [
      '/* block',
      '   comment */',
      'const msg = "<script>&\\"hi\\"</script>";',
      'export function add(a: number, b: number): number { return a + b; }',
    ].join('\n');
    const out = highlightCodeLines(src, 'language-ts');
    expect(out.language).toBe('typescript');
    expect(out.lines.length).toBe(4);

    // Every line reassembles to exact original text (HTML entities decoded cleanly)
    const reconstructed = out.lines.map((line) => line.map((t) => t.text).join('')).join('\n');
    expect(reconstructed).toBe(src);

    // Both block comment lines carry hljs-comment class
    expect(out.lines[0]!.some((t) => t.className?.includes('hljs-comment'))).toBe(true);
    expect(out.lines[1]!.some((t) => t.className?.includes('hljs-comment'))).toBe(true);
    // Keyword token present on export function line
    expect(out.lines[3]!.some((t) => t.className?.includes('hljs-keyword') && t.text === 'export')).toBe(true);
  });

  test('handles empty and plaintext inputs safely', () => {
    expect(highlightCodeLines('', 'ts').lines).toEqual([[]]);
    const plain = highlightCodeLines('hello\nworld', 'txt');
    expect(plain.language).toBe('plaintext');
    expect(plain.lines.length).toBe(2);
    expect(plain.lines[0]![0]?.className).toBeUndefined();
  });
});
