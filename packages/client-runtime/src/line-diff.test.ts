import { describe, expect, test } from 'bun:test';
import { computeLineDiff } from './line-diff.ts';

describe('computeLineDiff', () => {
  test('returns zero additions/deletions for identical text', () => {
    const res = computeLineDiff('a\nb\nc', 'a\r\nb\r\nc');
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(0);
    expect(res.truncated).toBe(false);
    expect(res.rows.every((r) => r.kind === 'same')).toBe(true);
  });

  test('computes minimal line additions, deletions, and preserved context', () => {
    const res = computeLineDiff('alpha\nbeta\ngamma\ndelta', 'alpha\nbeta2\ngamma\nepsilon\ndelta');
    expect(res.deletions).toBe(1);
    expect(res.additions).toBe(2);
    expect(res.truncated).toBe(false);
    expect(res.rows.filter((r) => r.kind === 'del').map((r) => r.text)).toEqual(['beta']);
    expect(res.rows.filter((r) => r.kind === 'add').map((r) => r.text)).toEqual(['beta2', 'epsilon']);
  });

  test('handles empty left or right text cleanly', () => {
    const onlyAdd = computeLineDiff('', 'one\ntwo');
    expect(onlyAdd.additions).toBe(2);
    expect(onlyAdd.deletions).toBe(0);

    const onlyDel = computeLineDiff('one\ntwo', '');
    expect(onlyDel.additions).toBe(0);
    expect(onlyDel.deletions).toBe(2);
  });

  test('falls back cleanly with truncated=true when matrix exceeds cell bound', () => {
    const bigA = Array.from({ length: 700 }, (_, i) => `left-${i}`).join('\n');
    const bigB = Array.from({ length: 700 }, (_, i) => `right-${i}`).join('\n');
    const res = computeLineDiff(bigA, bigB);
    expect(res.truncated).toBe(true);
    expect(res.deletions).toBe(700);
    expect(res.additions).toBe(700);
  });
});
