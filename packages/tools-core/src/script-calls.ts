import { rest } from '@goodvibes/sandbox';
import type { CoreToolDefinition } from './index.ts';
import { foldedPathsOverlap, pathsOnDisk } from './path-overlap.ts';

/** So many calls of one script are at work at once. The next one begins when one of them is over. */
const CALLS_AT_ONCE = 16;

type Activity = ReturnType<CoreToolDefinition['describeActivity']>;

/** What a call does, as far as it matters to the other calls of the script. */
interface Reach {
  /**
   * - `read`: it only reads what is here.
   * - `elsewhere`: it only reads what lies on other computers.
   * - `change`: it changes the files it names, and nothing else.
   * - `wait`: it is over once another agent has done its work.
   * - `anything`: a command, a message that is sent, and all else of which it isn't known what it changes.
   */
  readonly does: 'read' | 'elsewhere' | 'change' | 'wait' | 'anything';
  /** Without paths it can be any file. They are looked up only when it matters, which is never for a call that is alone. */
  readonly paths: () => readonly string[] | undefined;
}

/**
 * Waits until the card of another call of the script is answered. `true` when there was one: that answer can hold for this
 * call too, so it has to be judged anew.
 */
export type CardTurn = () => Promise<boolean>;

/** One call of a script, for the one who runs it. */
export interface ScriptCall {
  /**
   * Waits for the calls made before this one that change what it uses, or that use what it changes. `describe` says what the
   * call does, and is asked again when it had to wait: which file a name leads to can be another one then.
   */
  begin(tool: Pick<CoreToolDefinition, 'riskClass' | 'isRepeatable'>, describe: () => Activity): Promise<Activity>;
  /** Calls that work side by side are also judged side by side. Only their cards come one after the other. */
  judged<T>(judge: (cardTurn: CardTurn) => Promise<T>): Promise<T>;
}

function reachOf(
  { riskClass, isRepeatable }: Pick<CoreToolDefinition, 'riskClass' | 'isRepeatable'>,
  { targetPaths, amongOthers }: Activity,
  folder: string,
): Reach {
  let found: { readonly paths: readonly string[] | undefined } | undefined;
  const paths = (): readonly string[] | undefined => {
    found ??= { paths: pathsOnDisk(targetPaths, folder)?.map((path) => path.toLowerCase()) };
    return found.paths;
  };
  const doesWhat = (): Reach['does'] => {
    if (amongOthers) return amongOthers === 'waits' ? 'wait' : 'anything';
    if (riskClass === 'read') return 'read';
    if (riskClass === 'network' && isRepeatable) return 'elsewhere';
    return riskClass === 'write' && targetPaths?.length ? 'change' : 'anything';
  };
  return { does: doesWhat(), paths };
}

/**
 * Whether a call has to wait for one that the script has made before it. What comes of the calls is the same as if each had
 * been made after the one before: a script can start several commits at once, or a command and a read of what it writes.
 */
function waitsFor(call: Reach, before: Reach): boolean {
  if (call.does === 'anything' || before.does === 'anything') return true;
  if (call.does === 'wait' || before.does === 'wait') return call.does !== before.does;
  if (call.does !== 'change' && before.does !== 'change') return false;
  if (call.does === 'elsewhere' || before.does === 'elsewhere') return false;
  const [a, b] = [call.paths(), before.paths()];
  return !a || !b || a.some((one) => b.some((other) => foldedPathsOverlap(one, other)));
}

/** Lets the calls that one script makes at once work side by side, as far as none can tell. The others keep their order. */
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
        begin: async (tool, describe) => {
          for (;;) {
            const activity = describe();
            const reach = reachOf(tool, activity, this.folder);
            place.reach = reach;
            this.wakeOthers();
            let hasWaited = false;
            while (!this.signal.aborted && this.hasToWait(place, reach)) {
              hasWaited = true;
              await new Promise<void>((go) => { this.wakeUps.push(go); });
            }
            this.checkRunning();
            if (!hasWaited) return activity;
          }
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
