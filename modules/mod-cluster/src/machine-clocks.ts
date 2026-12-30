/**
 * What the clocks of the machines say, and which of them is wrong. A clock is right when most of the machines that are on
 * agree with it. Where there is no such most, as with two machines, nobody can know it: the one counts that goes with the
 * time the group has had so far, and of the others is said how far they are from that one.
 */
import { CLOCKS_AGREE_MS, type GroupTime } from '@goodvibes/kernel';
import type { GroupRows } from './group-rows.ts';

export const CLOCK_KIND = 'machine.clock';

export interface ClockOff {
  /** By how many milliseconds it is ahead, or behind below 0. */
  readonly by: number;
  /** The machine whose clock it was compared with, when it can't be known which of them is wrong. */
  readonly than?: string | undefined;
}

export interface MachineClocksPort {
  readonly nodeId: string;
  readonly rows: GroupRows;
  readonly time: GroupTime;
  isInGroup(): boolean;
  /** The others of the group that are on. */
  others(): readonly string[];
  nameOf(nodeId: string): string;
}

interface Clock {
  readonly nodeId: string;
  /** By how much it is ahead of the group's time. */
  readonly ahead: number;
}

const agree = (ahead: number, other: number): boolean => Math.abs(ahead - other) <= CLOCKS_AGREE_MS;

export class MachineClocks {
  private readonly listeners = new Set<() => void>();
  private told: number;

  constructor(private readonly port: MachineClocksPort) {
    port.rows.onTaken(CLOCK_KIND, () => this.look());
    this.told = this.ahead();
  }

  /** Tells the machines that are on what the clock of this one says, when that is different from before. */
  tell(): void {
    const { port } = this;
    if (port.isInGroup() && port.others().length > 0) port.rows.put(CLOCK_KIND, port.nodeId, port.time.ahead());
    this.look();
  }

  /** By how much the clock of this machine is ahead of that one's; undefined while that one hasn't told. */
  aheadOf(nodeId: string): number | undefined {
    const [there] = this.toldBy([nodeId]);
    return there && this.port.time.ahead() - there.ahead;
  }

  /** By how much a clock that is right is ahead of the group's time. It is the one of this machine, unless that is wrong. */
  ahead(): number {
    const own = this.port.time.ahead();
    const right = this.right();
    return agree(own, right.ahead) ? own : right.ahead;
  }

  /** How wrong the clock of a machine is; undefined when it is right, or the machine is off. */
  offOf(nodeId: string): ClockOff | undefined {
    const { all, isOfMost, ...right } = this.right();
    const clock = nodeId === this.port.nodeId || this.port.others().includes(nodeId) ? all.find((one) => one.nodeId === nodeId) : undefined;
    if (!clock || agree(clock.ahead, right.ahead)) return undefined;
    return { by: clock.ahead - right.ahead, ...(isOfMost ? {} : { than: this.port.nameOf(right.nodeId) }) };
  }

  /** Called when another clock is right than before, or this one has been set. Gives the way to stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Another machine may have come on or gone off. */
  look(): void {
    const ahead = this.ahead();
    if (ahead === this.told) return;
    this.told = ahead;
    for (const listener of [...this.listeners]) listener();
  }

  private toldBy(nodeIds: readonly string[]): Clock[] {
    return nodeIds.flatMap((nodeId): Clock[] => {
      const ahead = this.port.rows.get(CLOCK_KIND, nodeId)?.value;
      return typeof ahead === 'number' ? [{ nodeId, ahead }] : [];
    });
  }

  /** Those to compare the clock of this machine with. */
  private others(): Clock[] {
    const { port } = this;
    if (!port.isInGroup()) return [];
    const others = port.others();
    if (others.length > 0) return this.toldBy(others);
    // It is alone, and its clock hasn't been set since it last wasn't: that is as right or wrong as it was then.
    const [own] = this.toldBy([port.nodeId]);
    if (!own || !agree(own.ahead, port.time.ahead())) return [];
    return this.toldBy(port.rows.list(CLOCK_KIND).flatMap(({ id }) => (id === port.nodeId ? [] : [id])));
  }

  private right(): Clock & { readonly isOfMost: boolean; readonly all: readonly Clock[] } {
    const { nodeId, time } = this.port;
    const all = [{ nodeId, ahead: time.ahead() }, ...this.others()];
    const agreeing = ({ ahead }: Clock): number => all.filter((other) => agree(other.ahead, ahead)).length;
    const right = all.reduce((one, other) => {
      const more = agreeing(other) - agreeing(one);
      return more > 0 || (more === 0 && Math.abs(other.ahead) < Math.abs(one.ahead)) ? other : one;
    });
    return { ...right, isOfMost: 2 * agreeing(right) > all.length, all };
  }
}
