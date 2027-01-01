import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { OnePress } from './keypress-guard.ts';

afterEach(() => {
  setSystemTime();
});

test('a key that is held down answers one question, and pressed again it answers the next', () => {
  const press = new OnePress();
  let now = 1_000_000;
  let answered = 0;
  const answer = (): void => {
    answered += 1;
    press.spend();
  };
  const y = (after: number): void => {
    now += after;
    setSystemTime(now);
    if (press.admits('y', answer)) answer();
  };

  y(0);
  // It comes again after a while, then many times a second, and now and then a little late.
  y(500);
  for (let i = 0; i < 100; i += 1) y(i % 10 === 9 ? 90 : 30);
  expect(answered).toBe(1);

  // Let go and pressed again. Nothing follows it, so it was a press of its own; the next key doesn't wait for that.
  y(800);
  now += 200;
  setSystemTime(now);
  press.begin('n');
  expect(answered).toBe(2);
});
