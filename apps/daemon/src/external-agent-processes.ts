/** The agent programs that run on this computer outside GoodVibes. */
import { readdirSync, readFileSync } from 'node:fs';
import { unrefTimer } from '@goodvibes/contracts';
import { detectObservedExternalProcesses, type ObservedExternalProcess, type RunningProgram } from '@goodvibes/fleet';
import { Pace } from '@goodvibes/sandbox';

/** So long after a look the next one begins, while an app shows its agents. */
const BETWEEN_LOOKS_MS = 2_000;

/** Reads what runs on this computer, in small steps: there can be thousands of processes. */
async function findOutsidePrograms(): Promise<readonly ObservedExternalProcess[]> {
  const running: RunningProgram[] = [];
  const parents = new Map<number, number>();
  const pace = new Pace();
  for (const entry of readdirSync('/proc')) {
    const pid = /^\d+$/.test(entry) ? Number(entry) : 0;
    if (pid <= 0 || pid === process.pid) continue;
    if (pace.isDue()) await pace.rest();
    try {
      // The parent is the second field after the process name, which is in parentheses.
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const parent = Number.parseInt(stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[1] ?? '', 10);
      if (Number.isFinite(parent)) parents.set(pid, parent);
      running.push({ pid, parent, args: readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0') });
    } catch {
      // It has ended meanwhile, or can't be read
    }
  }
  // Programs GoodVibes started, directly or through others, are not running elsewhere.
  const own = new Set([process.pid]);
  for (const pid of parents.keys()) {
    const chain = new Set<number>();
    let current: number | undefined = pid;
    while (current !== undefined && !own.has(current) && !chain.has(current)) {
      chain.add(current);
      current = parents.get(current);
    }
    if (current !== undefined && own.has(current)) {
      for (const member of chain) own.add(member);
    }
  }
  return detectObservedExternalProcesses(running, own);
}

/** Waits for `ms`, or until one of the signals is aborted. */
const pause = (ms: number, signals: readonly AbortSignal[]): Promise<void> => new Promise((resolve) => {
  const end = (): void => {
    clearTimeout(timer);
    for (const signal of signals) signal.removeEventListener('abort', end);
    resolve();
  };
  const timer = setTimeout(end, ms);
  unrefTimer(timer);
  for (const signal of signals) signal.addEventListener('abort', end, { once: true });
  if (signals.some(({ aborted }) => aborted)) end();
});

/** Looks for them while an app shows its agents, once for all apps. While none does, nothing is looked for. */
export class OutsidePrograms {
  /** How many apps show their agents now. */
  private shownBy = 0;
  private looking: Promise<void> | undefined;
  private lookedAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** @param onFound Gets all that run. It is not called any more once `ended` is aborted. */
  constructor(
    private readonly onFound: (programs: readonly ObservedExternalProcess[]) => void,
    private readonly ended: AbortSignal,
  ) {}

  /** Other systems have no list of what runs that can be read like this. */
  readonly canLook = process.platform === 'linux' && process.env['GOODVIBES_TEST_ISOLATED'] !== '1';

  /** Looks once, also for everybody else who asks for it meanwhile. */
  look(): Promise<void> {
    if (!this.canLook || this.ended.aborted) return Promise.resolve();
    this.looking ??= findOutsidePrograms()
      .then((programs) => { if (!this.ended.aborted) this.onFound(programs); })
      .catch(() => {})
      .finally(() => {
        this.looking = undefined;
        this.lookedAt = performance.now();
        this.goOn();
      });
    return this.looking;
  }

  /** For a request of the list, which gets what is known at once. What has begun or ended meanwhile is there for the next one. */
  lookBeside(): void {
    if (performance.now() >= this.lookedAt + BETWEEN_LOOKS_MS) void this.look();
  }

  /** Looks for as long as an app shows its agents: until `signal`, or for `ms`, and is asked again then. */
  async watch(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (!this.canLook || this.ended.aborted) return;
    this.shownBy += 1;
    try {
      this.goOn();
      await pause(ms, signal ? [this.ended, signal] : [this.ended]);
    } finally {
      this.shownBy -= 1;
      if (this.shownBy === 0) clearTimeout(this.timer);
    }
  }

  private goOn(): void {
    clearTimeout(this.timer);
    if (this.shownBy === 0 || this.looking) return;
    const waitMs = this.lookedAt + BETWEEN_LOOKS_MS - performance.now();
    if (waitMs <= 0) {
      void this.look();
      return;
    }
    this.timer = setTimeout(() => { void this.look(); }, waitMs);
    unrefTimer(this.timer);
  }
}
