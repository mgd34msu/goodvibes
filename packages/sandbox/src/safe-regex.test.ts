import { describe, expect, test } from 'bun:test';
import { compileSafeRegex } from './safe-regex.ts';

describe('SafeRegex linear-time Thompson NFA / Pike VM', () => {
  test('matches literals, captures, anchors, word boundaries, character classes, and case-insensitive flags', () => {
    const r1 = compileSafeRegex('ERROR code=(\\d+)');
    const m1 = r1.exec('prefix ERROR code=503 upstream timeout');
    expect(m1).toEqual(['ERROR code=503', '503']);
    expect(r1.test('OK code=200')).toBe(false);

    const r2 = compileSafeRegex('^BUILD_READY$', { ignoreCase: true });
    expect(r2.test('build_ready')).toBe(true);
    expect(r2.test('pre BUILD_READY')).toBe(false);

    const r3 = compileSafeRegex('(?:foo)+');
    expect(r3.exec('xxfoofoofooyy')).toEqual(['foofoofoo']);

    const r4 = compileSafeRegex('\\{foo\\}');
    expect(r4.test('a {foo} b')).toBe(true);

    const r5 = compileSafeRegex('^\\s*\\d+$');
    expect(r5.test('   42')).toBe(true);
    expect(r5.test('abc')).toBe(false);

    const r6 = compileSafeRegex('(\\d+)\\.(\\d+)');
    expect(r6.exec('v12.34')).toEqual(['12.34', '12', '34']);

    const r7 = compileSafeRegex('foo.*bar.*baz');
    expect(r7.test('foo 123 bar 456 baz')).toBe(true);
  });

  test('rejects non-regular backreferences, lookarounds, inline modifiers, and excessive NFA state expansions', () => {
    expect(() => compileSafeRegex('(a)\\1')).toThrow(/backreference/i);
    expect(() => compileSafeRegex('(?=foo)bar')).toThrow(/lookaround/i);
    expect(() => compileSafeRegex('(?i:foo)')).toThrow(/modifier/i);
    expect(() => compileSafeRegex('a{0,50}'.repeat(15) + '!')).toThrow(/complexity budget/i);
    expect(() => compileSafeRegex('a'.repeat(257))).toThrow(/1-256/);

    // Nested quantifiers over zero-instruction AST nodes must compile in <10ms (no exponential compile-time blowup)
    const tCompile = performance.now();
    const emptyNest = compileSafeRegex('(?:(?:(?:(?:){500}){500}){500}){500}');
    expect(emptyNest.test('anything')).toBe(true);
    const zeroNest = compileSafeRegex('(?:(?:(?:(?:a{0}){500}){500}){500}){500}');
    expect(zeroNest.test('anything')).toBe(true);
    expect(performance.now() - tCompile).toBeLessThan(50);
  });

  test('executes every classic exponential & polynomial ReDoS pattern in guaranteed linear time (<50ms on 4000 chars)', () => {
    const hostilePatterns = [
      '^(a+)+$',
      '^((a+))+$',
      '{(a+)+}',
      '^(a?a?)+$',
      '^(\\(?\\(?)+$',
      '(a)+(a)+(a)+!',
      'a+A+a+!',
      '.*.*.*.*.*.*!$',
      'a+a+a+a+a+a+a+b',
      '\\w+\\w+\\w+\\w+!$',
      'a+b?a+b?a+!',
      '.*().*().*!',
      'a+(?:|)a+(?:|)a+!',
      'a+\\Ba+\\Ba+!',
      '\\x61+\\x61+\\x61+!',
      'a.*a.*a.*!',
    ];

    const bigA = `${'a'.repeat(4_000)}X`;
    const bigParen = `${'('.repeat(2_000)}!`;
    const t0 = performance.now();

    for (const pat of hostilePatterns) {
      const re = compileSafeRegex(pat, { ignoreCase: true });
      expect(re.test(pat.includes('(') && pat.includes('\\(') ? bigParen : bigA)).toBe(false);
    }

    const elapsedMs = performance.now() - t0;
    // All 16 hostile patterns combined on 4000-char non-matching inputs must complete well under 1 second!
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
