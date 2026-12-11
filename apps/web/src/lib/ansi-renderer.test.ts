import { describe, expect, test } from 'bun:test';
import { parseAnsiSegments } from './ansi-renderer.tsx';

describe('ansi-renderer', () => {
  test('parses 16-color, 256-color, truecolor, styles, and resets cleanly', () => {
    const segs = parseAnsiSegments('\x1b[1;32mPASS\x1b[0m \x1b[38;5;196mERR\x1b[38;2;10;20;30mRGB\x1b[0m');
    expect(segs.length).toBe(4);
    expect(segs[0]).toEqual({ text: 'PASS', bold: true, fg: '#22c55e' });
    expect(segs[1]).toEqual({ text: ' ' });
    expect(segs[2]?.text).toBe('ERR');
    expect(segs[2]?.fg).toBe('rgb(255,0,0)');
    expect(segs[3]?.text).toBe('RGB');
    expect(segs[3]?.fg).toBe('rgb(10,20,30)');
  });

  test('strips OSC window title sequences and cursor control codes safely', () => {
    const segs = parseAnsiSegments('\x1b]0;shell title\x07\x1b[2Khello');
    expect(segs).toEqual([{ text: 'hello' }]);
  });
});
