/**
 * What the user sets up on one machine is there on all machines of the group: keys, mailboxes, calendars, cards, channels,
 * paired devices. Each of these lists stays where it is, in the store of its module, and tells what it has. A key is never
 * in what the machines keep of each other: a machine that lacks it asks one that has it, and gets it sealed for itself.
 */
import type { SharedList, SharedListHandle, SharedPut } from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';

const ASK_CALL = 'shared';
/** What was asked for before this machine had it is there now. */
const HAVE_CALL = 'shared.have';
/** The lists of which the group knows what was here before. */
const BEGUN = 'shared.begun';

/** The mark of what this machine never gives away, such as an address that leads to itself. What the others have, they keep. */
export const STAYS = 'stays';
/** The same for a key that belongs to something on this machine alone. When it was given away before, the others drop it. */
export const ONLY_HERE = 'only here';
const isKept = (mark: string | undefined): boolean => mark === STAYS || mark === ONLY_HERE;

export interface MarkedList {
  readonly name: string;
  /** What is here, by its id, each with a mark that is another one after every change. Undefined when that can't be read now. */
  here(): ReadonlyMap<string, string> | undefined;
  markOf(id: string): string | undefined;
  read(id: string): unknown;
  /** Stores what other machines have, all of it or, when it fails, nothing. What isn't answered for was put. */
  put(values: ReadonlyMap<string, unknown>): Promise<ReadonlyMap<string, SharedPut>>;
  remove(ids: readonly string[]): Promise<void>;
  /** The others are only told that it is there, and what it is goes sealed to each of them. */
  readonly isSealed?: true;
  /** It is in a file of its own. When nothing of it is there at the start, that was lost, and all comes back from the others. */
  readonly mayBeLost?: true;
  readonly changedAt?: SharedList['changedAt'];
  readonly isOnlyHere?: SharedList['isOnlyHere'];
  readonly ofKey?: SharedList['ofKey'];
  /** Whether nobody can say yet where it belongs. Until then the others don't hear of it. */
  readonly isUnclear?: ((id: string) => boolean) | undefined;
  readonly onPut?: SharedList['onPut'];
}

const RowSchema = z.object({
  value: z.unknown(),
  /** The machine had it before it came into the group. */
  isFormer: z.boolean().optional(),
});
const MarkSchema = z.object({
  /** The row this machine went by last. */
  row: z.string().optional(),
  /** What was here then: its mark, and unless the list is sealed, the thing itself. */
  here: z.string().optional(),
  was: z.unknown().optional(),
  /** That is something of its own, not what the row says. */
  isOwn: z.boolean().optional(),
  /** What the group has now can't be put here yet. */
  isWaiting: z.boolean().optional(),
  /** This machine had it before it came into the group, which hasn't been told of it yet. */
  isFormer: z.boolean().optional(),
});
type Mark = z.infer<typeof MarkSchema>;

const WantedSchema = z.object({ kind: z.string().min(1), rows: z.array(z.object({ id: z.string(), row: z.string() })) });
const GivenSchema = z.array(z.object({ id: z.string(), sealed: z.unknown() }));

type Rows = ClusterService['rows'];
type Row = ReturnType<Rows['list']>[number];
type Failed = (what: string, err: unknown) => void;

const NOT_STORED = 'What another machine of the group has could not be stored here';

const kindOf = ({ name }: Pick<MarkedList, 'name'>): string => `shared.${name}`;
const stateOf = ({ rev, origin }: Pick<Row, 'rev' | 'origin'>): string => `${rev} ${origin}`;
const valueOf = (row: Row): unknown => RowSchema.parse(row.value).value;
/** A key that comes or goes is told of with the keys, and is no change of what it belongs to. */
const hashOf = (value: unknown): string => Bun.hash(JSON.stringify(value, (name, part: unknown) => (name === 'hasKey' ? undefined : part))).toString(36);

export function markedList(list: SharedList, failed: Failed): MarkedList {
  return {
    name: list.name,
    here: () => new Map([...list.all()].map(([id, value]) => [id, hashOf(value)])),
    markOf: (id) => {
      const value = list.get(id);
      return value !== undefined ? hashOf(value) : list.isOnlyHere?.(id) ? STAYS : undefined;
    },
    read: (id) => list.get(id),
    put: async (values) => {
      const answers = new Map<string, SharedPut>();
      for (const [id, value] of values) {
        try {
          answers.set(id, await list.put(id, value));
        } catch (err) {
          failed(NOT_STORED, err);
          answers.set(id, 'later');
        }
      }
      return answers;
    },
    remove: async (ids) => { for (const id of ids) await list.remove(id); },
    ...(list.isSealed ? { isSealed: true } : {}),
    changedAt: list.changedAt,
    isOnlyHere: list.isOnlyHere,
    ofKey: list.ofKey,
    onPut: list.onPut,
  };
}

export class SharedLists {
  private svc: ClusterService | undefined;
  private readonly lists = new Map<string, MarkedList>();
  private readonly stops: (() => void)[] = [];
  /** The lists that were looked at since GoodVibes started. */
  private readonly looked = new Set<MarkedList>();
  /** What is being put into its list right now, which is no change of the user. */
  private readonly putting = new Set<string>();
  private readonly toLook = new Set<MarkedList>();
  private readonly toTake = new Set<MarkedList>();
  private isTaking = false;
  /** Who asked for what this machine didn't have yet, by kind. */
  private readonly askers = new Map<string, Set<string>>();

  constructor(readonly failed: Failed) {}

  /** From now on the other machines get what this list has, and it gets what they have. */
  share(list: MarkedList): SharedListHandle {
    const kind = kindOf(list);
    this.lists.set(kind, list);
    this.begin(list);
    return {
      changed: () => {
        if (this.toLook.has(list)) return;
        this.toLook.add(list);
        // Often several change at once, or in the middle of a write.
        queueMicrotask(() => {
          this.toLook.delete(list);
          if (this.lists.get(kind) !== list) return;
          this.look(list);
          this.lookAtKeysOf(list);
          // What was missing for something from another machine may be here now.
          if (this.svc && [...this.marksOf(this.svc.rows, kind).values()].some(({ isWaiting }) => isWaiting)) this.take(list);
        });
      },
      stop: () => { if (this.lists.get(kind) === list) this.lists.delete(kind); },
    };
  }

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.askers.clear();
    this.svc = svc ?? undefined;
    if (!svc) return;
    const members = (): void => this.noticeMembers(svc);
    svc.onMembers.add(members);
    this.stops.push(
      () => { svc.onMembers.delete(members); },
      svc.calls.handle(ASK_CALL, async (raw, nodeId) => this.give(svc, WantedSchema.parse(raw), nodeId)),
      svc.calls.handle(HAVE_CALL, async (raw) => { this.take(this.lists.get(z.string().parse(raw))); }),
      // That machine may have what couldn't be had so far.
      svc.known.onMet(() => { for (const list of this.lists.values()) this.take(list); }),
      svc.rows.onAnyTaken((kind) => this.take(this.lists.get(kind))),
    );
    this.noticeMembers(svc);
  }

  private noticeMembers(svc: ClusterService): void {
    if (svc.group.isInGroup()) {
      for (const list of this.lists.values()) this.begin(list);
      return;
    }
    // What it has stays with it. Should it come into a group again, that is what it had before.
    for (const kind of svc.rows.marks(BEGUN).keys()) {
      svc.rows.forgetKind(kind);
      svc.rows.mark(BEGUN, kind, undefined);
    }
  }

  private begin(list: MarkedList): void {
    this.look(list);
    this.lookAtKeysOf(list);
    this.take(list);
  }

  /**
   * Where the key of an entry belongs: with it on all machines, only here, or, when the others have the entry too and only
   * the one here leads to this computer, on each of them for itself. Undefined when no list that is on has that entry.
   */
  readonly placeOfKey = (name: string): 'everywhere' | typeof STAYS | typeof ONLY_HERE | undefined => {
    for (const [kind, { ofKey, isOnlyHere }] of this.lists) {
      const id = ofKey?.(name);
      if (id === undefined) continue;
      if (!isOnlyHere?.(id)) return 'everywhere';
      return this.svc?.rows.get(kind, id)?.value === undefined ? ONLY_HERE : STAYS;
    }
    return undefined;
  };

  /** Where an entry is: on this machine alone, on all of them, or not here at all. Undefined while its list is off. */
  placeOf(name: string, id: string): 'here' | 'everywhere' | 'nowhere' | undefined {
    const list = this.lists.get(kindOf({ name }));
    if (!list) return undefined;
    const mark = list.markOf(id);
    return mark === undefined ? 'nowhere' : isKept(mark) ? 'here' : 'everywhere';
  }

  /** Its entries say where their keys belong, so with them the keys may go to the others, or come back from there. */
  private lookAtKeysOf({ ofKey }: MarkedList): void {
    if (ofKey) for (const list of this.lists.values()) if (list.isUnclear) this.look(list);
  }

  private marksOf(rows: Rows, kind: string): Map<string, Mark> {
    return new Map([...rows.marks(kind)].map(([id, mark]) => [id, MarkSchema.parse(JSON.parse(mark))]));
  }

  private mark(rows: Rows, kind: string, id: string, mark: Mark): void {
    rows.mark(kind, id, JSON.stringify(mark));
  }

  /** Tells the group what has changed on this machine. */
  private look(list: MarkedList): void {
    const { svc } = this;
    if (!svc?.group.isInGroup()) return;
    try {
      const here = list.here();
      if (here) svc.rows.together(() => this.compare(svc, list, here));
    } catch (err) {
      this.failed('What was changed here could not be told to the other machines of the group', err);
    }
  }

  private compare({ rows, group: { time } }: ClusterService, list: MarkedList, here: ReadonlyMap<string, string>): void {
    const kind = kindOf(list);
    const marks = this.marksOf(rows, kind);
    const isFirst = !rows.marks(BEGUN).has(kind);
    const isPutting = (id: string): boolean => this.putting.has(`${kind}\0${id}`);
    /** It leads to this computer now. The others keep what they have, and this machine doesn't follow what they do with that. */
    const keepToItself = (id: string, mark: Mark | undefined): void => {
      if (mark?.here === undefined || mark.isOwn || isPutting(id)) return;
      this.mark(rows, kind, id, { ...(mark.row === undefined ? {} : { row: mark.row }), here: STAYS, isOwn: true });
    };
    for (const [id, now] of here) {
      const mark = marks.get(id);
      if (now === ONLY_HERE && mark?.here !== undefined && !mark.isOwn && !isPutting(id)) {
        rows.delete(kind, id);
        this.mark(rows, kind, id, { row: stateOf(rows.get(kind, id)!) });
      } else if (now === STAYS) {
        keepToItself(id, mark);
      }
      if (isKept(now) || mark?.here === now || mark?.isWaiting || isPutting(id)) continue;
      if (mark?.here === undefined && list.isUnclear?.(id)) {
        if (isFirst) this.mark(rows, kind, id, { ...mark, isFormer: true });
        continue;
      }
      const isFormer = isFirst || mark?.isFormer === true;
      if (isFirst && list.changedAt) {
        const [at, value, known] = [time.fromHere(list.changedAt(id)), list.read(id), rows.get(kind, id)];
        // A machine that joins brings what the group has none of, also when there was one before.
        const isLast = known?.value === undefined || known.rev < at;
        if (isLast) rows.put(kind, id, { value }, Math.max(at, known ? known.rev + 1 : 0));
        this.mark(rows, kind, id, { ...(isLast ? { row: stateOf(rows.get(kind, id)!) } : {}), here: now, was: value });
        continue;
      }
      // The group has one under this id already. This machine keeps what it had, until the user changes one of them.
      if (isFormer && rows.get(kind, id)?.value !== undefined) {
        this.mark(rows, kind, id, { here: now, isOwn: true });
        continue;
      }
      if (list.isSealed) {
        rows.put(kind, id, { value: now, ...(isFormer ? { isFormer: true } : {}) });
        this.mark(rows, kind, id, { row: stateOf(rows.get(kind, id)!), here: now });
        continue;
      }
      const value = list.read(id);
      const was = mark?.isOwn || mark?.was === undefined ? undefined : { value: mark.was, isFormer: true };
      rows.putParts(kind, id, { value, ...(isFirst ? { isFormer: true } : {}) }, was);
      const row = rows.get(kind, id)!;
      // Something else of it was changed on another machine meanwhile, and that comes in here too.
      const isAll = Bun.deepEquals(valueOf(row), value);
      this.mark(rows, kind, id, { ...(isAll ? { row: stateOf(row) } : {}), here: now, was: value });
      if (!isAll) this.take(list);
    }
    if (isFirst) rows.mark(BEGUN, kind, 'yes');
    const isLost = list.mayBeLost && !this.looked.has(list) && [...marks.keys()].every((id) => !here.has(id));
    this.looked.add(list);
    for (const [id, mark] of marks) {
      if (mark.here === undefined || here.has(id) || isPutting(id)) continue;
      if (list.isOnlyHere?.(id)) {
        keepToItself(id, mark);
        continue;
      }
      if (isLost) {
        rows.mark(kind, id, undefined);
        continue;
      }
      if (!mark.isOwn) rows.delete(kind, id);
      const row = mark.isOwn ? mark.row : stateOf(rows.get(kind, id)!);
      this.mark(rows, kind, id, { ...(row === undefined ? {} : { row }) });
    }
  }

  /** Puts what came from the other machines into its list, one list after the other, and the keys first: the others need them. */
  private take(list: MarkedList | undefined): void {
    if (!list || !this.svc?.group.isInGroup()) return;
    this.toTake.add(list);
    if (this.isTaking) return;
    this.isTaking = true;
    queueMicrotask(() => void this.takeLists());
  }

  private async takeLists(): Promise<void> {
    for (;;) {
      const next = [...this.toTake].find(({ isSealed }) => isSealed) ?? [...this.toTake][0];
      if (!next) break;
      this.toTake.delete(next);
      const { svc } = this;
      if (!svc?.group.isInGroup() || this.lists.get(kindOf(next)) !== next) continue;
      try {
        await this.takeOne(svc, next);
        // Changed by the user meanwhile.
        this.look(next);
      } catch (err) {
        this.failed(NOT_STORED, err);
      }
    }
    this.isTaking = false;
  }

  private async takeOne(svc: ClusterService, list: MarkedList): Promise<void> {
    const { rows } = svc;
    const kind = kindOf(list);
    this.look(list);
    const here = list.here();
    if (!here) return;
    const marks = this.marksOf(rows, kind);
    const news = rows.list(kind, true).filter((row) => marks.get(row.id)?.row !== stateOf(row));
    if (news.length === 0) return;
    const gone = news.filter(({ value }) => value === undefined);
    const toRemove = gone.flatMap(({ id }) => {
      const mark = marks.get(id);
      return mark?.here !== undefined && !mark.isOwn && here.has(id) ? [id] : [];
    });
    await this.changing(kind, toRemove, async () => {
      if (toRemove.length > 0) await list.remove(toRemove);
      for (const row of gone) {
        const mark = marks.get(row.id);
        this.mark(rows, kind, row.id, { row: stateOf(row), ...(mark?.isOwn ? { here: mark.here, isOwn: true } : {}) });
      }
    });

    const there = news.filter(({ value }) => value !== undefined);
    const values = list.isSealed
      ? await this.ask(svc, kind, there)
      : new Map(there.map((row) => [row.id, valueOf(row)]));
    const ready = there.filter((row) => {
      const { id } = row;
      // No machine that has it is on, or it has changed again.
      if (!values.has(id) || stateOf(rows.get(kind, id) ?? row) !== stateOf(row)) return false;
      // The user has just changed it here. That counts.
      const now = list.markOf(id);
      const mark = marks.get(id);
      return isKept(now) || mark?.isWaiting || now === mark?.here;
    });
    const toPut = new Map<string, unknown>();
    const isOwn = new Set<string>();
    for (const { id, value: row } of ready) {
      const now = list.markOf(id);
      const mark = marks.get(id);
      if (now !== undefined && !isKept(now) && Bun.deepEquals(list.read(id), values.get(id))) continue;
      const wasBoth = !mark?.isWaiting && ((mark?.isOwn && mark.row === undefined) || RowSchema.parse(row).isFormer);
      if (isKept(now) || (now !== undefined && wasBoth)) isOwn.add(id);
      else toPut.set(id, values.get(id));
    }
    const declined: string[] = [];
    await this.changing(kind, [...toPut.keys()], async () => {
      const answers: ReadonlyMap<string, SharedPut> = toPut.size > 0 ? await list.put(toPut) : new Map();
      for (const row of ready) {
        const { id } = row;
        const answer = answers.get(id) ?? 'put';
        if (answer !== 'put') declined.push(id);
        if (answer === 'later') {
          this.mark(rows, kind, id, { ...marks.get(id), isWaiting: true });
          continue;
        }
        const now = list.markOf(id);
        this.mark(rows, kind, id, {
          row: stateOf(row),
          ...(now === undefined ? {} : { here: now, ...(list.isSealed ? {} : { was: list.read(id) }) }),
          ...(isOwn.has(id) ? { isOwn: true } : {}),
        });
      }
    });

    const changed = [...toRemove, ...[...toPut.keys()].filter((id) => !declined.includes(id))];
    if (changed.length === 0) return;
    list.onPut?.(changed);
    if (!list.isSealed) return;
    // Some of the other lists wait for a key.
    for (const other of this.lists.values()) if (!other.isSealed) this.toTake.add(other);
    const askers = this.askers.get(kind) ?? [];
    this.askers.delete(kind);
    for (const nodeId of askers) void svc.calls.call(nodeId, HAVE_CALL, kind).catch(() => { /* It asks again once it is linked. */ });
  }

  private async changing(kind: string, ids: readonly string[], run: () => Promise<void>): Promise<void> {
    const keys = ids.map((id) => `${kind}\0${id}`);
    for (const key of keys) this.putting.add(key);
    try {
      await run();
    } finally {
      for (const key of keys) this.putting.delete(key);
    }
  }

  /** Has the linked machines give what these rows stand for. */
  private async ask(svc: ClusterService, kind: string, wanted: readonly Row[]): Promise<Map<string, unknown>> {
    const found = new Map<string, unknown>();
    for (const nodeId of svc.connectedPeerIds()) {
      const rows = wanted.filter(({ id }) => !found.has(id)).map((row) => ({ id: row.id, row: stateOf(row) }));
      if (rows.length === 0) break;
      const missing = new Set(rows.map(({ id }) => id));
      const answer = GivenSchema.safeParse(await svc.calls.call(nodeId, ASK_CALL, { kind, rows }).catch(() => []));
      for (const { id, sealed } of answer.data ?? []) {
        if (missing.has(id)) found.set(id, JSON.parse(svc.group.openSealed(sealed, `${kind} ${id}`)));
      }
    }
    return found;
  }

  private give(svc: ClusterService, { kind, rows }: z.infer<typeof WantedSchema>, nodeId: string): z.infer<typeof GivenSchema> {
    const list = this.lists.get(kind);
    if (!list?.isSealed) return [];
    const marks = this.marksOf(svc.rows, kind);
    const given = rows.flatMap(({ id, row }) => {
      const mark = marks.get(id);
      const now = list.markOf(id);
      if (mark?.row !== row || mark.isOwn || now === undefined || isKept(now) || now !== mark.here) return [];
      return [{ id, sealed: svc.group.sealFor(nodeId, JSON.stringify(list.read(id)), `${kind} ${id}`) }];
    });
    // It hears of the rest once this machine has it.
    if (given.length < rows.length) this.askers.set(kind, (this.askers.get(kind) ?? new Set<string>()).add(nodeId));
    return given;
  }
}
