import { rest } from '@goodvibes/sandbox';
import type { CoreToolDefinition } from './index.ts';
import { foldedPathsOverlap, pathsOnDisk } from './path-overlap.ts';

/** So many calls of one script are at work at once. The next one begins when one of them is over. */
const CALLS_AT_ONCE = 16;

/** What a call does with the files here. */
interface Reach {
  readonly does: 'read' | 'change' | 'command' | 'elsewhere';
  /** Without paths it can be any of them. They are looked up only when it matters, which is never for a call that is alone. */
  readonly paths: () => readonly string[] | undefined;
}

/**
 * Waits until the card of another call of the script is answered. `true` when there was one: that answer can hold for this
 * call too, so it has to be judged anew.
 */
export type CardTurn = () => Promise<boolean>;

/** One call of a script, for the one who runs it. */
export interface ScriptCall {
  /** Waits for the calls made before this one that change what it may use, or that read what it changes. */
  begin(tool: Pick<CoreToolDefinition, 'riskClass'>, targetPaths: readonly string[] | undefined): Promise<void>;
  /** The calls of a script are judged side by side. Only their cards come one after the other. */
  judged<T>(judge: (cardTurn: CardTurn) => Promise<T>): Promise<T>;
}

function reachOf({ riskClass }: Pick<CoreToolDefinition, 'riskClass'>, targetPaths: readonly string[] | undefined, folder: string): Reach {
  let found: { readonly paths: readonly string[] | undefined } | undefined;
  const paths = (): readonly string[] | undefined => {
    found ??= { paths: pathsOnDisk(targetPaths, folder)?.map((path) => path.toLowerCase()) };
    return found.paths;
  };
  if (riskClass === 'exec') return { does: 'command', paths };
  if (riskClass === 'network' && !targetPaths?.length) return { does: 'elsewhere', paths };
  return { does: riskClass === 'read' ? 'read' : 'change', paths };
}

function canMeet(call: Reach, before: Reach): boolean {
  const [a, b] = [call.paths(), before.paths()];
  return !a || !b || a.some((one) => b.some((other) => foldedPathsOverlap(one, other)));
}

/** What two commands do to each other is up to the script, which has started both at once. */
function waitsFor(call: Reach, before: Reach): boolean {
  if (before.does === 'change') return call.does === 'command' || (call.does !== 'elsewhere' && canMeet(call, before));
  // A search through the whole project, or the wait for another agent, holds up no change.
  return before.does === 'read' && call.does === 'change' && before.paths() !== undefined && canMeet(call, before);
}

/** Lets the calls that one script makes at once work side by side, as far as they don't get in each other's way. */
export class ScriptCalls {
  /** In the order in which the script has made them. Which files one uses is known a little later. */
  private readonly atWork = new Set<{ reach?: Reach }>();
  private readonly waiting = new Set<() => void>();
  private wakeUps: (() => void)[] = [];
  private lastCard: Promise<void> | undefined;
  /** Everything else has had its turn since a call last began. */
  private othersHadTurn = true;

  constructor(private readonly folder: string, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => {
      for (const enter of this.waiting) enter();
      this.waiting.clear();
      this.wakeOthers();
    }, { once: true });
  }

  async run<T>(work: (call: ScriptCall) => Promise<T>): Promise<T> {
    this.checkRunning();
    const place: { reach?: Reach } = {};
    if (this.atWork.size < CALLS_AT_ONCE) this.atWork.add(place);
    else await new Promise<void>((go) => {
      this.waiting.add(() => {
        this.atWork.add(place);
        go();
      });
    });
    try {
      // Thousands of short ones can follow one another. Everything else goes on in between.
      if (this.othersHadTurn) {
        this.othersHadTurn = false;
        setImmediate(() => { this.othersHadTurn = true; });
      } else {
        await rest();
      }
      this.checkRunning();
      return await work({
        begin: async (tool, targetPaths) => {
          const reach = reachOf(tool, targetPaths, this.folder);
          place.reach = reach;
          this.wakeOthers();
          while (!this.signal.aborted && this.hasToWait(place, reach)) await new Promise<void>((go) => { this.wakeUps.push(go); });
          this.checkRunning();
        },
        judged: (judge) => this.judged(judge),
      });
    } finally {
      this.atWork.delete(place);
      const [enter] = this.waiting;
      if (enter) {
        this.waiting.delete(enter);
        enter();
      }
      this.wakeOthers();
    }
  }

  private checkRunning(): void {
    if (this.signal.aborted) throw new Error('This call was not made: the script had already been stopped.');
  }

  private wakeOthers(): void {
    for (const go of this.wakeUps.splice(0)) go();
  }

  private hasToWait(place: { reach?: Reach }, reach: Reach): boolean {
    for (const before of this.atWork) {
      if (before === place) return false;
      if (!before.reach || waitsFor(reach, before.reach)) return true;
    }
    return false;
  }

  private async judged<T>(judge: (cardTurn: CardTurn) => Promise<T>): Promise<T> {
    let cardIsGone: (() => void) | undefined;
    try {
      return await judge(async () => {
        const before = this.lastCard;
        const own = new Promise<void>((resolve) => {
          cardIsGone = () => {
            if (this.lastCard === own) this.lastCard = undefined;
            resolve();
          };
        });
        this.lastCard = own;
        await before;
        return before !== undefined;
      });
    } finally {
      cardIsGone?.();
    }
  }
}
