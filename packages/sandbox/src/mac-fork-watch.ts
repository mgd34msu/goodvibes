/**
 * Everything that programs start on macOS, from the moment at which it is started. The system says at once that a process has
 * started another one, and that one can be asked for its number as long as it runs. After that nothing it does hides it: not
 * that its parent ends, nor a session of its own, nor that it closes what it has open.
 *
 * Now and then one starts another and ends before it can be asked. The other has then lost its parent, and nothing says who that
 * was. So everything else in the same job is followed as well, which nothing leaves: when only one program there has started
 * anything meanwhile, that is the one. When there were several, the process ends with the last of them. But when one of them isn't
 * a program that is followed, such as the shell GoodVibes was started in, the process can be the person's own and goes on.
 */
import { dlopen, FFIType } from 'bun:ffi';
import { removeLeft, writeLeft } from './mac-orphan-record.ts';
import { allOnMac, childrenOnMac, jobOnMac, mayLookFor, numbersOnMac, sessionOnMac } from './mac-processes.ts';

/** What has lost its parent gets this one. */
const LAUNCHD = 1;

/** `struct kevent`: a process or a number of ours, the kind of event, what to do with it, what has happened, and an error. */
const EVENT = { bytes: 32, kind: 8, action: 10, what: 12, error: 16 };
const [EVFILT_PROC, EVFILT_USER] = [-5, -10];
const [EV_ADD, EV_CLEAR, EV_RECEIPT] = [0x1, 0x20, 0x40];
const [NOTE_EXIT, NOTE_FORK, NOTE_TRIGGER] = [0x8000_0000, 0x4000_0000, 0x0100_0000];
/** The number of the only event that is ours. */
const CALL = 0;
/** How many events are taken at once. */
const EVENTS = 64;
/** `struct timespec` */
const NO_TIME = new BigInt64Array(2);
/** A signal can end the wait early. When it fails again and again, there is nothing any more to wait for. */
const MAX_FAILURES = 100;

function load() {
  const { i32, ptr } = FFIType;
  return dlopen('/usr/lib/libSystem.B.dylib', {
    kqueue: { args: [], returns: i32 },
    kevent: { args: [i32, ptr, i32, ptr, i32, ptr], returns: i32 },
    close: { args: [i32], returns: i32 },
  }).symbols;
}

let calls: ReturnType<typeof load> | undefined;

/** Changes what the system tells. Whether it does. */
function change(queue: number, number: number, kind: number, action: number, what: number): boolean {
  const event = new Uint8Array(EVENT.bytes);
  const fields = new DataView(event.buffer);
  fields.setBigUint64(0, BigInt(number), true);
  fields.setInt16(EVENT.kind, kind, true);
  fields.setUint16(EVENT.action, action | EV_RECEIPT, true);
  fields.setUint32(EVENT.what, what, true);
  // The answer takes its place.
  return (calls ??= load()).kevent(queue, event, 1, event, 1, null) === 1 && fields.getBigInt64(EVENT.error, true) === 0n;
}

/** From now on the system tells when this process starts another one or ends. False when it has ended. */
const listenTo = (queue: number, pid: number): boolean => change(queue, pid, EVFILT_PROC, EV_ADD | EV_CLEAR, NOTE_FORK | NOTE_EXIT);

/** Ends the wait of the thread that waits at this queue, or its next one. */
export const wake = (queue: number): boolean => change(queue, CALL, EVFILT_USER, 0, NOTE_TRIGGER);

interface Known {
  readonly pid: number;
  /** The number the system has given it, which no other ever gets. */
  readonly own: bigint;
}

/** Where in the memory that both threads see stands how many messages have been sent, and how many times a `ForkWatch` has begun. */
export const [SENT, BEGUN] = [0, 1];

/** What is there before the first program that is followed. */
export interface Beginning {
  /** Where the system tells what processes do. */
  readonly queue: number;
  /** GoodVibes. */
  readonly itself: Known;
  /** All else in the same job. */
  readonly others: readonly Known[];
}

/**
 * For just before a program is started. However late a `ForkWatch` begins with this, the system keeps for it what has happened
 * until then. Undefined when the system tells nothing.
 */
export function begin(): Beginning | undefined {
  try {
    const own = numbersOnMac(process.pid)?.own;
    const queue = own === undefined ? -1 : (calls ??= load()).kqueue();
    if (own === undefined || queue < 0) return undefined;
    if (!change(queue, CALL, EVFILT_USER, EV_ADD | EV_CLEAR, 0) || !listenTo(queue, process.pid)) {
      calls?.close(queue);
      return undefined;
    }
    const job = jobOnMac(process.pid);
    const others = allOnMac().flatMap((pid): Known[] => {
      if (job === undefined || pid === process.pid || jobOnMac(pid) !== job) return [];
      const other = numbersOnMac(pid)?.own;
      return other !== undefined && listenTo(queue, pid) ? [{ pid, own: other }] : [];
    });
    return { queue, itself: { pid: process.pid, own }, others };
  } catch {
    return undefined;
  }
}

/** Whatever descends from the same start by GoodVibes. */
interface Origin {
  /** Of a program that is followed. */
  id: string | undefined;
  /** `ending`: with everything that is known to come from it. */
  state: 'runs' | 'ending' | 'ended';
}

interface Member extends Known {
  /** What has started it, or else what has begun its session. */
  readonly from: Member | undefined;
  /** More than one when it can't be told which of them it is. */
  readonly origins: ReadonlySet<Origin>;
  /** What has started it had ended before it was seen. */
  readonly isLost: boolean;
  /** The process that had begun the session in which it was started. */
  readonly session: number | undefined;
  /** As far as it has been asked. */
  isInSandbox: boolean;
  isRunning: boolean;
}

/** The programs that may have started it. `isOneOf`: nothing else can have. */
function programsOf({ origins }: Member): { readonly ids: readonly string[]; readonly isOneOf: boolean; readonly areEnding: boolean } {
  const possible = [...origins].filter(({ state }) => state !== 'ended');
  const ids = [...new Set(possible.flatMap(({ id }) => id ?? []))];
  return { ids, isOneOf: possible.every(({ id }) => id !== undefined), areEnding: possible.every(({ state }) => state === 'ending') };
}

/** Whatever something in a sandbox starts is in it as well. That can only be asked of one that runs, so also of what has started this one. */
function isInSandbox(one: Member): boolean {
  for (let at: Member | undefined = one; at; at = at.from) {
    // Nothing is told of the session of one that has ended.
    at.isInSandbox ||= !mayLookFor(at.pid) && sessionOnMac(at.pid) !== undefined;
    if (at.isInSandbox) return true;
  }
  return false;
}

/** A process that runs. */
export interface FollowedProcess extends Known {
  /** The programs that may have started it. */
  readonly ids: readonly string[];
  /** Whether it ends with them. If not, something that goes on may have started it as well. */
  readonly isTheirs: boolean;
}

/** Follows programs. */
export class ForkWatch {
  private readonly queue: number;
  private readonly itself: Member;
  /** Of what no program that is followed has started. */
  private readonly otherOrigin: ReadonlySet<Origin> = new Set([{ id: undefined, state: 'runs' }]);
  /** By their ids. The filters of one run of Git, for example, are started one after the other under the same id. */
  private readonly programs = new Map<string, Set<Origin>>();
  /** One that has ended stays as long as something may be left in the session it began. */
  private readonly byNumber = new Map<bigint, Member>();
  private readonly byPid = new Map<number, Member>();
  private readonly job = jobOnMac(process.pid);
  private readonly session = sessionOnMac(process.pid);
  private readonly launchd = numbersOnMac(LAUNCHD)?.own;
  /** Those without their parent that are in other jobs, or have ended. */
  private strangers: ReadonlySet<number> = new Set();
  /** Those that may have started something which was not seen. */
  private starters = new Set<Member>();
  /** By the id of a program, what `writeLeft` was last called with. */
  private readonly noted = new Map<string, string>();
  private failures = 0;
  private readonly events = new Uint8Array(EVENTS * EVENT.bytes);

  constructor({ queue, itself, others }: Beginning) {
    this.queue = queue;
    this.itself = this.keep(itself, { isRunning: true });
    for (const one of others) this.keep(one, { isRunning: true });
    // What these had started before they were listened to.
    for (const one of this.members()) this.addChildren(one);
  }

  /** When nothing is followed any more. */
  end(): void {
    calls?.close(this.queue);
  }

  /** What this process has started, and starts from now on, belongs to the program with this id. */
  follow(id: string, first: Known): void {
    this.listen();
    // It can have ended already.
    const { origins } = this.byNumber.get(first.own) ?? this.add(first, this.itself);
    const started = this.programs.get(id) ?? new Set();
    this.programs.set(id, started);
    for (const origin of origins) {
      origin.id = id;
      started.add(origin);
    }
    this.adoptAll();
  }

  /** GoodVibes itself looks at processes with this one, which starts nothing: whatever has lost its parent meanwhile is of another. */
  noteLook(look: Known): void {
    this.listen();
    const one = this.byNumber.get(look.own) ?? this.add(look, this.itself);
    if (one.from !== this.itself) return;
    for (const origin of one.origins) origin.state = 'ended';
    this.adoptAll();
  }

  forget(id: string): void {
    for (const origin of this.programs.get(id) ?? []) {
      // What a command has left running at its normal end goes on.
      if (origin.state === 'ending') origin.state = 'ended';
      else origin.id = undefined;
    }
    this.programs.delete(id);
    // It can have been written just after the others had been deleted.
    if (this.noted.delete(id)) removeLeft(id);
  }

  /** Waits until something has happened, and takes it in. */
  wait(): void {
    if (this.listen(true)) this.adoptAll();
  }

  /** What runs of the programs that are followed. `ending` are the ids of those that end now. */
  running(ending: readonly string[]): readonly FollowedProcess[] {
    this.listen();
    this.strangers = new Set();
    this.adoptAll();
    for (const id of ending) for (const origin of this.programs.get(id) ?? []) origin.state = 'ending';
    return this.members().flatMap((one) => {
      const { ids, isOneOf, areEnding } = programsOf(one);
      return one.isRunning && ids.length > 0 ? [{ pid: one.pid, own: one.own, ids, isTheirs: isOneOf && (ids.length === 1 || areEnding) }] : [];
    });
  }

  private members(): readonly Member[] {
    return [...this.byNumber.values()];
  }

  /** Whether a process has started another one or has ended. */
  private listen(waits = false): boolean {
    let hasHeard = false;
    let count: number;
    do {
      count = (calls ??= load()).kevent(this.queue, null, 0, this.events, EVENTS, waits ? null : NO_TIME);
      this.failures = count < 0 ? this.failures + 1 : 0;
      if (this.failures > MAX_FAILURES) throw new Error('macOS does not tell any more what programs start');
      const fields = new DataView(this.events.buffer);
      for (let at = 0; at < count * EVENT.bytes; at += EVENT.bytes) {
        if (fields.getInt16(at + EVENT.kind, true) !== EVFILT_PROC) continue;
        this.hear(Number(fields.getBigUint64(at, true)), fields.getUint32(at + EVENT.what, true));
        hasHeard = true;
      }
    } while (count === EVENTS);
    return hasHeard;
  }

  private hear(pid: number, what: number): void {
    const one = this.byPid.get(pid);
    if (!one?.isRunning) return;
    if ((what & NOTE_FORK) !== 0) {
      // GoodVibes itself only starts whole programs, which run long enough to be seen.
      if (one !== this.itself) this.starters.add(one);
      this.addChildren(one);
    }
    if ((what & NOTE_EXIT) !== 0) one.isRunning = false;
  }

  /** `lostTo`: those that may have started it, when it isn't known who has. */
  private add(known: Known, from: Member | undefined, lostTo?: readonly Member[]): Member {
    const one = this.keep(known, { from, lostTo, isRunning: listenTo(this.queue, known.pid) });
    // It may have started others before.
    this.starters.add(one);
    this.addChildren(one);
    return one;
  }

  private addChildren(parent: Member): void {
    for (const pid of childrenOnMac(parent.pid)) {
      const numbers = numbersOnMac(pid);
      // A debugger stands in for the parent of what it looks at.
      if (numbers?.parent === parent.own && !this.byNumber.has(numbers.own)) this.add({ pid, own: numbers.own }, parent);
    }
  }

  /** Nobody gets into the session of another program. Only that of GoodVibes itself says nothing: a program can be in it. */
  private starterOf(pid: number, parent: bigint): Member | undefined {
    const starter = this.byNumber.get(parent);
    const session = sessionOnMac(pid);
    return starter || session === undefined || session === this.session ? starter : this.byPid.get(session);
  }

  private isInJob(pid: number): boolean {
    return this.job !== undefined && jobOnMac(pid) === this.job;
  }

  private adoptAll(): void {
    do this.adopt(); while (this.starters.size > 0);
    const members = this.members();
    const sessions = new Set(members.map(({ isRunning, session }) => (isRunning ? session : undefined)));
    for (const one of members) if (!one.isRunning && !sessions.has(one.pid) && numbersOnMac(one.pid)?.own !== one.own) this.drop(one);
    this.noteLeft();
  }

  /** Takes in what has lost its parent before it was seen itself. */
  private adopt(): void {
    const lost: (Known & { readonly parent: bigint })[] = [];
    const strangers = new Set<number>();
    let hasOneEnded = false;
    const leaveOut = (pid: number): void => {
      if (!this.strangers.has(pid) && sessionOnMac(pid) === undefined) hasOneEnded = true;
      strangers.add(pid);
    };
    for (const pid of childrenOnMac(LAUNCHD)) {
      if (this.byPid.get(pid)?.isRunning) continue;
      const numbers = this.strangers.has(pid) ? undefined : numbersOnMac(pid);
      if (numbers && this.byNumber.has(numbers.own)) continue;
      // What launchd itself has started is in a job of its own.
      const isLost = numbers && numbers.parent !== this.launchd && (this.isInJob(pid) || this.starterOf(pid, numbers.parent));
      if (isLost) lost.push({ pid, ...numbers });
      else leaveOut(pid);
    }
    const before = this.starters;
    this.starters = new Set();
    // Whoever has started one of these has been told about by now.
    if (lost.length > 0) this.listen();
    const starters = [...before, ...this.starters];
    // The numbers go up: nobody was started by one with a higher number.
    for (const { pid, own, parent } of lost.sort((a, b) => (a.own < b.own ? -1 : 1))) {
      if (this.byNumber.has(own)) continue;
      const from = this.starterOf(pid, parent);
      const possible = from ? [] : this.possibleFor(pid, starters.filter((one) => one.own < parent));
      if (from || sessionOnMac(pid) !== undefined) this.add({ pid, own }, from, possible);
      else leaveOut(pid);
    }
    this.strangers = strangers;
    // What that one has started has lost its parent only now.
    if (hasOneEnded) for (const one of starters) this.starters.add(one);
  }

  /** Those of `starters` that can have started this process, as long as it runs. */
  private possibleFor(pid: number, starters: readonly Member[]): readonly Member[] {
    const isAlone = new Set(starters.flatMap(({ origins }) => [...origins])).size < 2;
    return isAlone || !mayLookFor(pid) ? starters : starters.filter((one) => !isInSandbox(one));
  }

  /** Whether it has lost its parent, or something between it and the first process of its program has. */
  private isLeft(one: Member): boolean {
    for (let at: Member | undefined = one; at && at.from !== this.itself; at = at.from) if (at.isLost || !at.from?.isRunning) return true;
    return false;
  }

  /** Should GoodVibes be killed, nobody could say any more whose these are. All programs end then. */
  private noteLeft(): void {
    const left = this.members().filter((one) => one.isRunning && this.isLeft(one)).map((one) => ({ one, ...programsOf(one) })).filter(({ isOneOf }) => isOneOf);
    for (const id of this.programs.keys()) {
      const ofIt = left.filter(({ ids }) => ids.includes(id)).map(({ one }) => one);
      const text = ofIt.map(({ own }) => own).join(' ');
      if (text === (this.noted.get(id) ?? '')) continue;
      this.noted.set(id, text);
      writeLeft(id, ofIt);
    }
  }

  private keep(
    { pid, own }: Known,
    { from, lostTo, isRunning }: { readonly from?: Member | undefined; readonly lostTo?: readonly Member[] | undefined; readonly isRunning: boolean },
  ): Member {
    const isStart = from !== undefined && from === this.itself;
    const possible = new Set<Origin>(isStart ? [{ id: undefined, state: 'runs' }] : lostTo?.flatMap(({ origins }) => [...origins]));
    const origins = possible.size > 0 ? possible : from?.origins ?? this.otherOrigin;
    const one: Member = { pid, own, from, origins, isLost: lostTo !== undefined, session: sessionOnMac(pid), isInSandbox: false, isRunning };
    this.byNumber.set(own, one);
    this.byPid.set(pid, one);
    return one;
  }

  private drop(one: Member): void {
    this.byNumber.delete(one.own);
    if (this.byPid.get(one.pid) === one) this.byPid.delete(one.pid);
  }
}
