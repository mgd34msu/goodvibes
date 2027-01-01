import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { GroupTime, moveOf, setForwardBy } from './group-clock.ts';

const SECOND = 1_000;
const YEAR = 365 * 24 * 60 * 60 * SECOND;
/** What the clocks say that are right. */
let now = 1_800_000_000_000;
const passes = (ms: number): void => { now += ms; };

/** A computer with GoodVibes on it, whose clock is `off` by so much. */
class Computer {
  private readonly db = new Database(':memory:');
  private startedAt = now - 100 * SECOND;
  off = 0;
  time!: GroupTime;
  readonly noted: { at: number; readonly by: string; readonly what: string }[] = [];

  constructor(readonly name: string) {
    this.startGoodVibes();
  }

  startGoodVibes(): void {
    this.time = new GroupTime(this.db, { now: () => now + this.off, elapsed: () => now - this.startedAt });
    this.time.isCalled(this.name, true);
    this.time.hold('rows', (change) => { for (const one of this.noted) one.at += moveOf(change, one.by, one.at); });
  }

  startAnew(off: number): void {
    this.startedAt = now;
    this.off = off;
    this.startGoodVibes();
  }

  note(what: string): void {
    passes(2 * SECOND);
    this.noted.push({ at: this.time.stamp(), by: this.name, what });
  }

  last(): string {
    return this.noted.toSorted((a, b) => b.at - a.at)[0]!.what;
  }
}

function meet(one: Computer, other: Computer): void {
  const [ofOne, ofOther] = [one, other].map(({ time }) => ({ at: time.now(), told: time.tell() }));
  one.time.settle(ofOther!.at, ofOther!.told);
  other.time.settle(ofOne!.at, ofOne!.told);
  for (const [to, from] of [[one, other], [other, one]] as const) {
    to.noted.push(...from.noted.filter((each) => !to.noted.some(({ what }) => what === each.what)).map((each) => ({ ...each })));
  }
}

test('the change made last counts, whatever was done to the clocks while the machines were apart', () => {
  const [laptop, desktop] = [new Computer('laptop'), new Computer('desktop')];
  laptop.time.found('mine');
  desktop.off = -3 * YEAR;
  desktop.time.isIn('mine');
  meet(laptop, desktop);

  // Its clock is set while it runs.
  laptop.note('one');
  desktop.off = 600 * SECOND;
  desktop.note('two');
  meet(laptop, desktop);
  expect([laptop.last(), desktop.last()]).toEqual(['two', 'two']);

  // The computer starts with an empty battery, and once with a clock that is ahead.
  for (const off of [-YEAR, YEAR]) {
    desktop.note(`before ${off}`);
    desktop.startAnew(off);
    desktop.note(`after ${off}`);
    laptop.note(`last ${off}`);
    meet(laptop, desktop);
    expect([laptop.last(), desktop.last()]).toEqual([`last ${off}`, `last ${off}`]);
    expect(Math.abs(laptop.time.now() - desktop.time.now())).toBeLessThan(SECOND);
    expect(laptop.noted.toSorted((a, b) => a.at - b.at).slice(-3).map(({ what }) => what)).toEqual([`before ${off}`, `after ${off}`, `last ${off}`]);
  }
});

test('what was switched off while the clock was set is told of it all once it is on, and only once', () => {
  const db = new Database(':memory:');
  let [off, isRunning] = [0, 0];
  const start = (): GroupTime => new GroupTime(db, { now: () => now + off, elapsed: () => now - isRunning });
  isRunning = now - SECOND;
  let time = start();
  time.found('mine');
  for (const set of [60, 600, -4_000]) {
    passes(SECOND);
    off = set * SECOND;
    time.look();
  }
  const heard: number[] = [];
  for (let i = 0; i < 2; i += 1) {
    time = start();
    time.hold('chat', (change) => heard.push(setForwardBy(change)));
  }
  expect(heard).toEqual([-4_000 * SECOND]);
});
