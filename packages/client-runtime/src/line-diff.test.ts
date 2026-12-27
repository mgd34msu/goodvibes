import { describe, expect, test } from 'bun:test';
import { computeLineDiff } from './line-diff.ts';

describe('computeLineDiff', () => {
  test('returns zero additions/deletions for identical text', () => {
    const res = computeLineDiff('a\nb\nc', 'a\r\nb\r\nc');
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(0);
    expect(res.rows.every((r) => r.kind === 'same')).toBe(true);
  });

  test('computes minimal line additions, deletions, and preserved context', () => {
    const res = computeLineDiff('alpha\nbeta\ngamma\ndelta', 'alpha\nbeta2\ngamma\nepsilon\ndelta');
    expect(res.deletions).toBe(1);
    expect(res.additions).toBe(2);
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

  test('finds the lines both have in long texts too, also when thousands differ', () => {
    const textOf = (own: string): string => Array.from({ length: 9_000 }, (_, i) => (i % 3 === 0 ? `${own} ${i}` : `both ${i}`)).join('\n');
    const res = computeLineDiff(textOf('left'), textOf('right'));
    expect(res.deletions).toBe(3_000);
    expect(res.additions).toBe(3_000);
    expect(res.rows.filter((r) => r.kind === 'same')).toHaveLength(6_000);

    const other = computeLineDiff('left\n'.repeat(700), 'right\n'.repeat(700));
    expect([other.deletions, other.additions]).toEqual([700, 700]);
  });
});
