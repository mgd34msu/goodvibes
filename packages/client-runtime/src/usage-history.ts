/** What the programs used over time, asked of several machines and added up, as every client shows it. */
import {
  addFigures, NO_USAGE, usageSlots,
  type UsageActivity, type UsageConversation, type UsageFigures, type UsageHistory, type UsageOwner,
  type UsageProgramState, type UsageProject, type UsageReadingProgress, type UsageRequest, type UsageRow, type UsageSpeed,
} from '@goodvibes/contracts/usage';
import { isUnknownMethod } from './rpc-error.ts';
import type { UsageClient, UsageMachine } from './usage-machines.ts';
import { usageAmount, type UsageMeasure } from './usage-words.ts';

export type { UsageClient, UsageMachine } from './usage-machines.ts';
export * from './usage-prices.ts';
export * from './usage-words.ts';

/** While a machine reads, it is asked again after this long, and each time after twice as long. */
const FIRST_LOOK_MS = 250;
const LAST_LOOK_MS = 2_000;
const KEPT_PERIODS = 8;

export type UsageMachineStatus = 'asking' | 'firstReading' | 'refreshing' | 'done' | 'unreachable' | 'tooOld' | 'failed';

/** What every answer says of the records it comes from. */
type AsRead = Pick<UsageHistory, 'mark' | 'programs' | 'reading' | 'isPeriodRead'>;

export interface UsageMachineState<Answer = UsageHistory> {
  readonly id: string;
  readonly name: string;
  readonly status: UsageMachineStatus;
  readonly reading?: UsageReadingProgress | undefined;
  readonly error?: string | undefined;
  /** For the period asked for or, until its figures are there, for the one shown before. */
  readonly history?: Answer | undefined;
}

const requestKey = ({ from, to, timeZone, by }: UsageRequest): string => [from, to, timeZone, by].join(' ');

export function isSameUsageRequest(a: UsageRequest, b: UsageRequest): boolean {
  return requestKey(a) === requestKey(b);
}

/** Asks machines for what was used and goes on asking while they read. What they answered is kept for the next visit. */
class UsageReadings<Request extends object, Answer extends Request & AsRead> {
  private visit = 0;
  private current: readonly UsageMachineState<Answer>[] = [];
  private readonly listeners = new Set<() => void>();
  /** By machine and request, the latest last. */
  private readonly kept = new WeakMap<UsageClient, Map<string, Answer>>();
  /** What was shown last of each machine. */
  private readonly lastShown = new WeakMap<UsageClient, Answer>();

  constructor(private readonly method: string, private readonly keyOf: (request: Request) => string) {}

  readonly states = (): readonly UsageMachineState<Answer>[] => this.current;

  readonly subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Asks the machines, which go through the programs' records once more. */
  show(machines: readonly UsageMachine[], request: Request): void {
    this.visit += 1;
    const { visit } = this;
    this.set(machines.map(({ id, name, client, isReachable }) => ({
      id,
      name,
      status: isReachable ? 'asking' : 'unreachable',
      history: this.kept.get(client)?.get(this.keyOf(request)) ?? this.lastShown.get(client),
    })));
    for (const { id, client, isReachable } of machines) {
      if (isReachable) void this.follow(id, client, request, () => visit !== this.visit);
    }
  }

  /** Nobody looks any more. */
  close(): void {
    this.visit += 1;
  }

  private async follow(id: string, client: UsageClient, request: Request, isOver: () => boolean): Promise<void> {
    for (let wait = 0; ; wait = Math.min(wait * 2 || FIRST_LOOK_MS, LAST_LOOK_MS)) {
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (isOver()) return;
      const known = this.kept.get(client)?.get(this.keyOf(request));
      let answer: Answer | (AsRead & { readonly unchanged: true });
      try {
        answer = await client.call(this.method, {
          ...request, ...(known ? { known: known.mark } : {}), ...(wait === 0 ? { read: true } : {}),
        }) as typeof answer;
      } catch (err) {
        if (isOver()) return;
        const isTooOld = isUnknownMethod(err);
        this.change(id, {
          status: isTooOld ? 'tooOld' : 'failed', reading: undefined, error: isTooOld ? undefined : err instanceof Error ? err.message : String(err),
        });
        return;
      }
      const history = 'unchanged' in answer ? known && { ...known, ...answer } : answer;
      if (history) this.keep(client, history);
      if (isOver()) return;
      const { reading, programs } = answer;
      this.change(id, {
        status: !reading ? 'done' : programs.some(({ readAt }) => readAt !== undefined) ? 'refreshing' : 'firstReading',
        reading,
        error: undefined,
        ...(history ? { history } : {}),
      });
      if (!reading) return;
    }
  }

  private keep(client: UsageClient, history: Answer): void {
    const periods = this.kept.get(client) ?? new Map<string, Answer>();
    this.kept.set(client, periods);
    this.lastShown.set(client, history);
    periods.delete(this.keyOf(history));
    periods.set(this.keyOf(history), history);
    for (const key of periods.keys()) {
      if (periods.size <= KEPT_PERIODS) break;
      periods.delete(key);
    }
  }

  private change(id: string, change: Partial<UsageMachineState<Answer>>): void {
    this.set(this.current.map((state) => state.id === id ? { ...state, ...change } : state));
  }

  private set(states: readonly UsageMachineState<Answer>[]): void {
    this.current = states;
    for (const listener of this.listeners) listener();
  }
}

/** What was used in a period. */
export class UsageHistories extends UsageReadings<UsageRequest, UsageHistory> {
  constructor() {
    super('usage.history', requestKey);
  }
}

/** What was used on every day so far. */
export class UsageActivities extends UsageReadings<Pick<UsageActivity, 'timeZone'>, UsageActivity> {
  constructor() {
    super('usage.activity', ({ timeZone }) => timeZone);
  }
}

/** A program on one machine, with how its records were read there. */
export interface UsageProgramSource extends UsageProgramState {
  readonly machineId: string;
  readonly machine: string;
}

export interface JoinedUsage {
  readonly request: UsageRequest;
  readonly slots: readonly number[];
  readonly rows: readonly UsageRow[];
  readonly projects: readonly UsageProject[];
  readonly conversations: ReadonlyArray<UsageConversation & { readonly machineId: string }>;
  /** By program. */
  readonly conversationCounts: ReadonlyMap<string, number>;
  readonly names: ReadonlyMap<string, string>;
  readonly sources: readonly UsageProgramSource[];
  /** Programs whose records more than one of the machines reads; they are counted once. */
  readonly countedOnce: readonly string[];
  readonly leftOutModels: readonly string[];
}

interface AnsweredBy<Answer> {
  readonly id: string;
  readonly name: string;
  readonly history: Answer;
}

export interface UsedOnce<Answer> {
  /** Every entry nobody else has, and of those that several have the one of the first in line. */
  readonly pick: <T extends UsageOwner>(entriesOf: (history: Answer) => readonly T[], placeOf: (entry: T) => string) => (T & { readonly machineId: string })[];
  /** Programs whose records more than one of the machines reads. */
  readonly countedOnce: readonly string[];
  readonly names: ReadonlyMap<string, string>;
  readonly sources: readonly UsageProgramSource[];
}

/**
 * For adding machines up. Records that several of them read are taken from the newest whole reading; the others only fill its
 * gaps. `ownersOf` has every owner of an answer, each as often as it likes.
 */
export function usedOnce<Answer extends AsRead>(
  machines: readonly AnsweredBy<Answer>[],
  ownersOf: (history: Answer) => readonly UsageOwner[],
): UsedOnce<Answer> {
  const readers = new Map<string, Set<Answer>>();
  const ownerKey = ({ program, source }: UsageOwner): string => `${program} ${source}`;
  for (const { history } of machines) {
    for (const owner of ownersOf(history)) {
      if (owner.source === undefined) continue;
      const known = readers.get(ownerKey(owner));
      if (known) known.add(history);
      else readers.set(ownerKey(owner), new Set([history]));
    }
  }
  const newestFirst = (program: string, histories: readonly Answer[]): Answer[] => {
    const rank = (history: Answer): readonly [number, number] => {
      const state = history.programs.find((known) => known.program === program);
      const isWhole = history.isPeriodRead && state?.status === 'read' && state.unreadFiles + state.unreadLines === 0;
      return [isWhole ? 1 : 0, state?.readAt ?? 0];
    };
    return histories.map((history) => ({ history, rank: rank(history) }))
      .sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1]).map(({ history }) => history);
  };
  const shared = new Map([...readers].filter(([, histories]) => histories.size > 1)
    .map(([key, histories]) => [key, newestFirst(key.slice(0, key.indexOf(' ')), [...histories])]));

  const pick = <T extends UsageOwner>(
    entriesOf: (history: Answer) => readonly T[], placeOf: (entry: T) => string,
  ): (T & { readonly machineId: string })[] => {
    const taken = new Map<string, Answer>();
    for (const [key, histories] of shared) {
      for (const history of histories) {
        for (const entry of entriesOf(history)) {
          const place = `${key} ${placeOf(entry)}`;
          if (ownerKey(entry) === key && !taken.has(place)) taken.set(place, history);
        }
      }
    }
    return machines.flatMap(({ id, history }) => entriesOf(history).filter((entry) => {
      const key = ownerKey(entry);
      return !shared.has(key) || taken.get(`${key} ${placeOf(entry)}`) === history;
    }).map((entry) => ({ ...entry, machineId: id })));
  };

  const sources = machines.flatMap(({ id, name, history }) => history.programs.map((state) => ({ ...state, machineId: id, machine: name })));
  return {
    pick,
    countedOnce: [...new Set([...shared.keys()].map((key) => key.slice(0, key.indexOf(' '))))],
    names: new Map(sources.map(({ program, name }) => [program, name])),
    sources,
  };
}

/** Adds machines up. */
export function joinUsage(states: readonly UsageMachineState[], request: UsageRequest): JoinedUsage | undefined {
  const all = states.flatMap(({ id, name, history }) => history ? [{ id, name, history }] : []);
  const isAnswered = all.some(({ history }) => isSameUsageRequest(history, request));
  const shown = isAnswered ? request : all.at(-1)?.history;
  if (!shown) return undefined;
  const machines = all.filter(({ history }) => isSameUsageRequest(history, shown));
  const { pick, countedOnce, names, sources } = usedOnce(machines, ({ counts }) => counts);

  const conversationCounts = new Map<string, number>();
  for (const { program, conversations } of pick(({ counts }) => counts, () => '')) {
    conversationCounts.set(program, (conversationCounts.get(program) ?? 0) + conversations);
  }
  return {
    request: shown,
    slots: usageSlots(shown),
    rows: pick(({ rows }) => rows, ({ at }) => String(at)),
    projects: pick(({ projects }) => projects, ({ folder }) => folder ?? ''),
    conversations: pick(({ conversations }) => conversations, ({ id }) => id),
    conversationCounts,
    names,
    sources,
    countedOnce,
    leftOutModels: [...new Set(machines.flatMap(({ history }) => history.leftOutModels))],
  };
}

/** Figures by some name; adding to one that is not there begins it. */
class Sums<K> {
  readonly all = new Map<K, UsageFigures>();

  add(key: K, figures: Partial<UsageFigures>): void {
    this.all.set(key, addFigures(this.all.get(key) ?? NO_USAGE, figures));
  }

  of(key: K): UsageFigures {
    return this.all.get(key) ?? NO_USAGE;
  }
}

export interface UsageProgramSum {
  readonly program: string;
  readonly name: string;
  readonly conversations: number;
  readonly figures: UsageFigures;
  readonly isHidden: boolean;
  /** False when its records could not be read, so that nothing is known of its use. */
  readonly isCounted: boolean;
}

export interface UsageSlotSum {
  readonly at: number;
  readonly figures: UsageFigures;
  readonly byProgram: ReadonlyMap<string, UsageFigures>;
}

export interface UsageModelSum {
  /** Empty when the program did not name one. */
  readonly model: string;
  readonly programs: readonly string[];
  readonly figures: UsageFigures;
}

export interface UsageProjectSum {
  readonly key: string;
  /** What GoodVibes or the folder calls it; missing when the records name none. */
  readonly name?: string | undefined;
  readonly folders: readonly string[];
  readonly conversations: number;
  readonly figures: UsageFigures;
}

export interface UsageConversationSum extends Omit<UsageConversation, keyof UsageFigures> {
  readonly machineId: string;
  /** Its title, else its folder, else its id. */
  readonly name: string;
  readonly figures: UsageFigures;
}

export interface UsageView {
  readonly total: UsageFigures;
  readonly conversationCount: number;
  /** Every program that used something or could not be counted, also hidden ones; the one that used most first. */
  readonly programs: readonly UsageProgramSum[];
  readonly slots: readonly UsageSlotSum[];
  readonly speeds: ReadonlyMap<UsageSpeed, UsageFigures>;
  readonly models: readonly UsageModelSum[];
  readonly projects: readonly UsageProjectSum[];
  readonly conversations: readonly UsageConversationSum[];
}

/** By cost, and by tokens where that is equal, as it is for everything without a price. */
function mostFirst(measure: UsageMeasure): (a: { readonly figures: UsageFigures }, b: { readonly figures: UsageFigures }) => number {
  const other = measure === 'cost' ? 'tokens' : 'cost';
  return (a, b) => usageAmount(measure, b.figures) - usageAmount(measure, a.figures) || usageAmount(other, b.figures) - usageAmount(other, a.figures);
}

function slotSums(slots: readonly number[], rows: Iterable<UsageRow>): UsageSlotSum[] {
  const bySlot = new Map(slots.map((at) => [at, new Sums<string>()]));
  for (const row of rows) bySlot.get(row.at)?.add(row.program, row);
  return slots.map((at) => {
    const byProgram = bySlot.get(at)!.all;
    return { at, byProgram, figures: [...byProgram.values()].reduce(addFigures, NO_USAGE) };
  });
}

const folderName = (folder: string): string => folder.split(/[/\\]/u).filter(Boolean).at(-1) ?? folder;

export function usageView(usage: JoinedUsage, measure: UsageMeasure, hidden: ReadonlySet<string>): UsageView {
  const isShown = ({ program }: UsageOwner): boolean => !hidden.has(program);
  const order = mostFirst(measure);
  const rows = usage.rows.filter(isShown);

  const byProgram = new Sums<string>();
  for (const row of usage.rows) byProgram.add(row.program, row);
  const programs = [...new Set([...byProgram.all.keys(), ...usage.sources.filter(({ status }) => status !== 'none').map(({ program }) => program)])]
    .map((program): UsageProgramSum => ({
      program,
      name: usage.names.get(program) ?? program,
      conversations: usage.conversationCounts.get(program) ?? 0,
      figures: byProgram.of(program),
      isHidden: hidden.has(program),
      isCounted: byProgram.all.has(program) || usage.sources.some((source) => source.program === program && source.status === 'read'),
    })).sort(order);

  const speeds = new Sums<UsageSpeed>();
  const models = new Sums<string>();
  const usedBy = new Map<string, Set<string>>();
  for (const row of rows) {
    speeds.add(row.speed, row);
    models.add(row.model, row);
    usedBy.set(row.model, (usedBy.get(row.model) ?? new Set()).add(row.program));
  }

  const projects = new Map<string, UsageProjectSum>();
  for (const { folder, name, conversations, ...figures } of usage.projects.filter(isShown)) {
    const key = name ?? folder ?? '';
    const known = projects.get(key);
    projects.set(key, {
      key,
      ...(folder !== undefined ? { name: name ?? folderName(folder) } : {}),
      folders: [...new Set([...known?.folders ?? [], ...(folder !== undefined ? [folder] : [])])],
      conversations: (known?.conversations ?? 0) + conversations,
      figures: addFigures(known?.figures ?? NO_USAGE, figures),
    });
  }

  const shownPrograms = programs.filter(({ isHidden }) => !isHidden);
  return {
    total: shownPrograms.map(({ figures }) => figures).reduce(addFigures, NO_USAGE),
    conversationCount: shownPrograms.reduce((sum, { conversations }) => sum + conversations, 0),
    programs,
    slots: slotSums(usage.slots, rows),
    speeds: speeds.all,
    models: [...models.all].map(([model, figures]) => ({ model, figures, programs: [...usedBy.get(model)!] })).sort(order),
    projects: [...projects.values()].sort(order),
    conversations: usage.conversations.filter(isShown).map((conversation) => ({
      ...conversation,
      name: conversation.title ?? (conversation.folder !== undefined ? folderName(conversation.folder) : conversation.id),
      figures: addFigures(NO_USAGE, conversation),
    })).sort(order),
  };
}

export interface UsageModelView {
  readonly figures: UsageFigures;
  readonly slots: readonly UsageSlotSum[];
  readonly speeds: ReadonlyMap<UsageSpeed, UsageFigures>;
}

export function usageOfModel(usage: JoinedUsage, model: string, hidden: ReadonlySet<string>): UsageModelView {
  const rows = usage.rows.filter((row) => row.model === model && !hidden.has(row.program));
  const speeds = new Sums<UsageSpeed>();
  for (const row of rows) speeds.add(row.speed, row);
  return { figures: rows.reduce<UsageFigures>(addFigures, NO_USAGE), slots: slotSums(usage.slots, rows), speeds: speeds.all };
}
