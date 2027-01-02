/**
 * What every program has used over time. The programs that keep records of their own are counted from
 * those, GoodVibes' own agent and the ACP agents from what GoodVibes noted of their replies. What the
 * user added by hand is counted for all of them.
 */
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { DRIVER_IDS, PROGRAM_NAMES, acpSelection, isSwitchOn, programKey, type DriverId } from '@goodvibes/contracts/programs';
import {
  RECORDING_PROGRAMS, addCosts, sentFigures, sumFigures, usageSwitch,
  type ConversationUsage, type Cost, type OwnPrice, type RecordingProgram, type UsageActivityAnswer, type UsageAnswer, type UsageConversation,
  type UsageHistory, type UsagePrices, type UsageProgramState, type UsageProject, type UsageRequest,
} from '@goodvibes/contracts/usage';
import type { DriverTurnUsage } from '@goodvibes/driver-core';
import { isDriverAllowedByManagedPolicy } from '@goodvibes/policy';
import { harnessProfileOf, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { UsageHistoryThread, type HistoryQuestion, type NotedEntry, type ProgramFolders, type StoredHistory } from '@goodvibes/usage-history';
import { UsageLedger, type LedgerRow, type ReplyUsage, type ReplyWork } from '@goodvibes/usage-history/ledger';
import type { DaemonContext } from './daemon-context.ts';
import { projectOfFolder } from './folder-project-lookup.ts';

const AFTER_START_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const ROWS_AT_ONCE = 1_000;

const NOTED_DRIVERS = ['native', 'acp'] as const satisfies readonly DriverId[];

/** ACP agents that write the same records as a program whose records are read, and the variable that names another folder for them. */
const ALSO_RECORDED: ReadonlyMap<string, { readonly program: RecordingProgram; readonly folder: string }> = new Map([
  ['claude-code-acp', { program: 'claude-code', folder: 'CLAUDE_CONFIG_DIR' }],
]);

/** The program in whose records a program or an ACP agent, named as `programKey` does, writes what it used. */
const recordedIn = (program: string): RecordingProgram | undefined =>
  RECORDING_PROGRAMS.find((id) => id === program) ?? ALSO_RECORDED.get(program.replace(/^acp:/u, ''))?.program;

const RatesSchema = z.object({
  input: z.number().min(0),
  output: z.number().min(0),
  cacheRead: z.number().min(0).optional(),
  cacheWrite: z.number().min(0).optional(),
}).strict();

const ModelNameSchema = z.string().trim().min(1).max(256);

export const OwnPriceSchema = z.union([
  z.object({ model: ModelNameSchema, rates: RatesSchema }).strict(),
  z.object({ model: ModelNameSchema, sameAs: ModelNameSchema }).strict(),
]);

const OWN_PRICES = 'usage.prices';
const LEFT_OUT_MODELS = 'usage.leftOutModels';

export function ownPrices(sink: DaemonContext['sink']): readonly OwnPrice[] {
  const stored = z.array(OwnPriceSchema).safeParse(sink.getSetting<unknown>(OWN_PRICES, []));
  return stored.success ? stored.data : [];
}

export interface UsageHistoryHost extends Pick<
  DaemonContext,
  'dataDir' | 'dbPath' | 'drivers' | 'engine' | 'harnessProviderService' | 'idleDriverSessions' | 'live' | 'managedPolicy' | 'nativeDriver'
  | 'programAccounts' | 'resolveSessionCwd' | 'sink' | 'syncClusterSetting'
> {
  readonly acpAgentName: (agentId: string) => string | undefined;
}

/** Folders with what a program has used. */
export interface ProgramRecords {
  readonly program: RecordingProgram;
  readonly folders: readonly string[];
}

interface RecordedProgram extends ProgramFolders {
  readonly program: RecordingProgram;
  readonly isCounted: boolean;
}

interface HowAsked {
  readonly read?: boolean | undefined;
  readonly known?: string | undefined;
}

/** Where a folder with records really is. In one that GoodVibes keeps, the program can put links from a sandbox: none is followed. */
function placeOf(path: string): string {
  const within = harnessProfileOf(path) ?? path;
  try {
    return join(resolvePathThroughSymlinks(within), relative(within, path));
  } catch {
    // A link that leads to itself.
    return path;
  }
}

export class DaemonUsageHistory {
  private readonly thread: UsageHistoryThread;
  private readonly ledger: UsageLedger;
  private prices: { readonly text: string; readonly own: readonly OwnPrice[] } = { text: '[]', own: [] };
  private notes: Promise<void> | undefined;
  private projects: { readonly text: string; readonly names: Map<string, string | undefined> } = { text: '', names: new Map() };
  private readAt = 0;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  /** The folders of each program when they last changed. */
  private folders: ReadonlyMap<RecordingProgram, ProgramFolders['folders']>;

  constructor(private readonly host: UsageHistoryHost) {
    const { dataDir, dbPath, sink } = host;
    this.folders = this.allFolders();
    const isStored = dbPath !== ':memory:';
    this.thread = new UsageHistoryThread(isStored ? join(dataDir, 'usage.db') : dbPath);
    this.ledger = new UsageLedger(sink.db);
    if (isStored) {
      this.timers.push(setTimeout(() => this.readOnceADay(), AFTER_START_MS), setInterval(() => this.readOnceADay(), HOUR_MS));
      for (const timer of this.timers) timer.unref();
    }
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.thread.close();
  }

  /** Notes what a reply used. The answer is what `recordCost` takes when the program says the cost later. */
  record(used: ReplyUsage): string {
    return (this.host.live.observeService ?? this.ledger).recordUsage(used).id;
  }

  recordCost(id: string, costUsd: number): void {
    (this.host.live.observeService ?? this.ledger).recordCost(id, costUsd);
  }

  recordReply(work: ReplyWork): void {
    this.ledger.recordReply(work);
  }

  /** What a chat has cost here, as far as it is known. */
  spentIn(sessionId: string): number {
    return this.ledger.spentIn(sessionId);
  }

  /** Those of these chats in which a reply was given here, also when they have been deleted since. */
  withReplies(sessionIds: readonly string[]): readonly string[] {
    return this.ledger.withReplies(sessionIds);
  }

  /** What a program said it cost, and the rest at the prices of its models. */
  costOf({ costUsd, costIs, withoutCost = [] }: Pick<DriverTurnUsage, 'costUsd' | 'costIs' | 'withoutCost'>): Cost {
    if (withoutCost.length === 0) return addCosts({ costUsd, costIs });
    const rest = this.host.nativeDriver?.costOfRequests(withoutCost) ?? {};
    return addCosts({ costUsd, costIs: rest.costUsd === undefined ? 'incomplete' : costIs }, rest);
  }

  /** A program may have another folder now: what is new in the one it had is read a last time. */
  foldersChanged(): void {
    const before = this.folders;
    this.folders = this.allFolders();
    for (const [program, folders] of before) {
      void this.readLast({ program, folders: folders.map(({ path }) => path) }).catch(() => {});
    }
  }

  /** What is new in folders that will not be read again. */
  async readLast({ program, folders }: ProgramRecords): Promise<void> {
    const known = new Set((this.folders.get(program) ?? []).map(({ path }) => placeOf(path)));
    const left = folders.filter((path) => !known.has(placeOf(path)));
    if (left.length === 0 || !this.isCounted(program)) return;
    await this.thread.ask('readNow', { program, folders: left.map((path) => ({ path, within: harnessProfileOf(path) })) });
  }

  /** With `read`, the records are gone through once more, and the answer says how far that is. */
  async history(request: UsageRequest, { read, known }: HowAsked): Promise<UsageAnswer> {
    const recorded = await this.recorded(read, request.from);
    const { figures, ...answer } = await this.thread.ask('history', { request, ...this.leftOut(recorded), known });
    const shared = this.withPrograms(answer, recorded);
    return figures ? {
      ...request, ...shared, ...figures,
      projects: this.withProjects(figures.projects),
      conversations: this.withSessions(figures.conversations),
      leftOutModels: this.leftOutModels(),
    } : { ...shared, unchanged: true };
  }

  /** Everything that was used since the first record, by day, and what the replies here come to. */
  async activity(timeZone: string, { read, known }: HowAsked): Promise<UsageActivityAnswer> {
    const recorded = await this.recorded(read, 0);
    const { days, ...answer } = await this.thread.ask('days', { timeZone, ...this.leftOut(recorded), known });
    const shared = { ...this.withPrograms(answer, recorded), replies: this.ledger.replies() };
    return days ? { ...shared, timeZone, days } : { ...shared, unchanged: true };
  }

  /** The programs with records of their own. With `isAnew`, those since `from` are gone through once more. */
  private async recorded(isAnew: boolean | undefined, from: number): Promise<readonly RecordedProgram[]> {
    await this.prepare();
    const recorded = RECORDING_PROGRAMS.map((program) => ({ program, isCounted: this.isCounted(program), folders: this.foldersOf(program) }));
    if (isAnew) {
      await this.thread.ask('startReading', recorded.filter(({ isCounted }) => isCounted), from);
      // Keeps the thread until the reading is over.
      this.thread.ask('readingEnded').catch(() => {});
    }
    return recorded;
  }

  private leftOut(recorded: readonly RecordedProgram[]): Pick<HistoryQuestion, 'leftOutModels' | 'leftOutPrograms'> {
    return {
      leftOutModels: this.leftOutModels(),
      leftOutPrograms: recorded.filter(({ isCounted }) => !isCounted).map(({ program }) => program),
    };
  }

  private withPrograms(
    { mark, reading, isPeriodRead, programs }: Omit<StoredHistory, 'figures'>,
    recorded: readonly RecordedProgram[],
  ): Pick<UsageHistory, 'mark' | 'programs' | 'reading' | 'isPeriodRead'> {
    const states = new Map(programs.map((state) => [state.program, state]));
    const state = (program: string): UsageProgramState => ({
      ...states.get(program) ?? { program, status: 'none', unreadFiles: 0, unreadLines: 0 },
      name: this.programName(program),
      folders: [],
    });
    const recordedStates = recorded.map(({ program, isCounted, folders }): UsageProgramState => {
      const paths = folders.map(({ path }) => path);
      const present = paths.filter((path) => existsSync(path));
      return { ...state(program), ...(isCounted ? {} : { status: 'off' }), folders: present.length > 0 ? present : paths.slice(0, 1) };
    });
    const noted = [...states.keys()].filter((program) => program.startsWith('acp'));
    return { mark, isPeriodRead, programs: [state('native'), ...recordedStates, ...noted.map(state)], ...(reading ? { reading } : {}) };
  }

  async listPrices(): Promise<UsagePrices> {
    await this.prepare();
    return this.thread.ask('prices');
  }

  /** `undefined` takes back what the user said of the model. */
  setPrice(model: string, price: OwnPrice | undefined): Promise<UsagePrices> {
    const others = ownPrices(this.host.sink).filter((own) => own.model !== model);
    this.keep(OWN_PRICES, price ? [...others, price] : others);
    return this.listPrices();
  }

  private keep(setting: string, value: unknown): void {
    this.host.sink.setSetting(setting, value);
    this.host.syncClusterSetting(setting, value);
  }

  /** The models left out of all figures from now on. */
  countModel(model: string, isCounted: boolean): readonly string[] {
    const others = this.leftOutModels().filter((leftOut) => leftOut !== model);
    this.keep(LEFT_OUT_MODELS, isCounted ? others : [...others, model]);
    return this.leftOutModels();
  }

  /** What a conversation used since it began, and the programs in it whose use is not known. */
  async conversation(sessionId: string): Promise<ConversationUsage> {
    await this.prepare();
    const used = await Promise.all([...this.programsOf(sessionId)].map(async ([program, ids]) => {
      const recording = RECORDING_PROGRAMS.find((id) => id === program);
      if (recording && !this.isCounted(recording)) return { program };
      const folders = recording && { program: recording, folders: this.foldersOfSession(sessionId, recording) };
      return { program, figures: await this.thread.ask('conversation', program, [...ids], folders) };
    }));
    return {
      figures: sentFigures(sumFigures(used.flatMap(({ figures }) => figures ?? []))),
      uncounted: used.filter(({ figures }) => !figures).map(({ program }) => this.programName(program)),
    };
  }

  private readOnceADay(): void {
    if (Date.now() - this.readAt < DAY_MS) return;
    this.readAt = Date.now();
    this.readAll().catch((err: unknown) => {
      console.warn(`[goodvibes-daemon] Could not read what the programs used: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private async readAll(): Promise<void> {
    if (process.env['GOODVIBES_TEST_ISOLATED'] !== '1') await this.host.nativeDriver?.modelCatalog.refreshModelsDev().catch(() => {});
    await this.prepare();
    const programs = RECORDING_PROGRAMS.filter((program) => this.isCounted(program));
    await this.thread.ask('startReading', programs.map((program) => ({ program, folders: this.foldersOf(program) })), this.readAt - DAY_MS);
    await this.thread.ask('readingEnded');
  }

  /** Hands on the prices, and the replies noted since the last time. */
  private async prepare(): Promise<void> {
    const own = ownPrices(this.host.sink);
    const text = JSON.stringify(own);
    if (text !== this.prices.text) this.prices = { text, own };
    this.thread.usePrices(this.prices.own, this.host.nativeDriver?.modelCatalog.priceList());
    this.notes ??= this.handOnNotes().finally(() => { this.notes = undefined; });
    await this.notes;
  }

  private async handOnNotes(): Promise<void> {
    let place = await this.thread.ask('notedUpTo');
    // The notes come from an older backup than the history.
    if (place > this.ledger.lastPlace()) place = 0;
    for (;;) {
      const rows = this.ledger.rowsAfter(place, NOTED_DRIVERS, ROWS_AT_ONCE);
      const last = rows.at(-1);
      if (!last) return;
      place = last.place;
      await this.thread.ask('addNoted', rows.flatMap((row) => this.entryOf(row)), place);
    }
  }

  private entryOf(row: LedgerRow): NotedEntry[] {
    const { sessionId, inputTokens, cacheReadTokens, cacheWriteTokens } = row;
    const shared = {
      key: row.id,
      at: row.recordedAt,
      conversation: sessionId,
      folder: row.folder ?? this.host.resolveSessionCwd(sessionId),
      input: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      cacheWriteLong: 0,
      output: row.outputTokens,
      thinking: row.thinkingTokens,
      cost: row.costUsd ?? undefined,
      speed: 'standard',
    } as const;
    if (row.driverId === 'native') {
      const used = this.host.nativeDriver?.usedModel(row.model);
      return [{
        ...shared, program: 'native', model: used?.name ?? row.model, provider: used?.provider,
        isSubscription: used?.isSubscription ?? false, ...(used?.isLocal ? { cost: 0 } : {}),
      }];
    }
    const isAcp = row.driverId === 'acp';
    const named: ReturnType<typeof acpSelection> = isAcp ? acpSelection(row.model) : { model: row.model };
    const program = isAcp ? programKey('acp', row.agent ?? named.acpAgentId ?? this.host.engine.getSessionOverrides(sessionId)?.acpAgentId) : row.driverId;
    // Without a model of its own, the row has the name of the driver.
    const entry = { ...shared, program, model: named.model === row.driverId ? '' : named.model ?? '' };
    const recording = recordedIn(program);
    if (!recording) return [entry];
    // Its replies are in the records of the program. What the user added is not.
    return row.isByHand ? [{
      ...entry,
      program: recording,
      conversation: this.ledger.lastConversation(sessionId, row.driverId) ?? sessionId,
      isSubscription: this.host.harnessProviderService.isSubscription(recording),
    }] : [];
  }

  private isCounted(program: RecordingProgram): boolean {
    const { managedPolicy, sink } = this.host;
    const readUsage = usageSwitch(program);
    return isDriverAllowedByManagedPolicy(program, managedPolicy) && isSwitchOn(readUsage, sink.getSetting<unknown>(readUsage.key, undefined));
  }

  private allFolders(): ReadonlyMap<RecordingProgram, ProgramFolders['folders']> {
    return new Map(RECORDING_PROGRAMS.map((program) => [program, this.foldersOf(program)]));
  }

  /** Each folder with records of a program once, the one it uses now in front. */
  private foldersOf(program: RecordingProgram): ProgramFolders['folders'] {
    const { drivers, harnessProviderService, programAccounts } = this.host;
    const folders = drivers.get(program)?.recordFolders?.();
    const found = new Map<string, ProgramFolders['folders'][number]>();
    if (folders) {
      const { account } = folders;
      found.set(placeOf(account), { path: account, within: harnessProfileOf(account), isSubscription: harnessProviderService.isSubscription(program) });
    }
    const ofAgents = [...ALSO_RECORDED].flatMap(([acpAgentId, recorded]) =>
      recorded.program === program ? programAccounts.startNow({ driverId: 'acp', acpAgentId })?.variables[recorded.folder] ?? [] : []);
    for (const path of [...folders?.others ?? [], ...ofAgents]) {
      const place = placeOf(path);
      if (!found.has(place)) found.set(place, { path, within: harnessProfileOf(path) });
    }
    return [...found.values()];
  }

  /** The folders that can have something new of a session's conversations with a program. */
  private foldersOfSession(sessionId: string, program: RecordingProgram): ProgramFolders['folders'] {
    const folders = this.foldersOf(program);
    const session = this.host.sink.getSession(sessionId);
    return !session || session.driverId === 'acp' ? folders : folders.slice(0, 1);
  }

  private leftOutModels(): readonly string[] {
    const stored = z.array(ModelNameSchema).safeParse(this.host.sink.getSetting<unknown>(LEFT_OUT_MODELS, []));
    return stored.success ? stored.data : [];
  }

  private programName(program: string): string {
    if (program.startsWith('acp:')) {
      const agent = program.slice('acp:'.length);
      return this.host.acpAgentName(agent) ?? agent;
    }
    const driverId = DRIVER_IDS.find((id) => id === program);
    return !driverId ? program : driverId === 'acp' ? 'ACP agent' : PROGRAM_NAMES[driverId];
  }

  /** The programs a session has used, each with the names its conversations with them have in the history. */
  private programsOf(sessionId: string): ReadonlyMap<string, ReadonlySet<string>> {
    const { engine, idleDriverSessions } = this.host;
    const programs = new Map<string, Set<string>>();
    const add = (used: string, conversation: string | null): void => {
      const recording = recordedIn(used);
      const program = recording ?? used;
      // What the user added to a session has its id where the program had no conversation in it yet.
      const ids = programs.get(program) ?? new Set([sessionId]);
      programs.set(program, ids);
      if (recording && conversation !== null) ids.add(conversation);
    };
    for (const { driverId, agent, conversation } of this.ledger.programsOf(sessionId)) {
      const name = agent ?? engine.getSessionOverrides(sessionId)?.acpAgentId;
      add(driverId === 'acp' ? programKey('acp', name) : driverId, conversation);
    }
    for (const { program, conversation } of idleDriverSessions.conversations.programIds(sessionId)) add(program, conversation);
    return programs;
  }

  private withProjects(found: readonly UsageProject[]): UsageProject[] {
    const { sink } = this.host;
    const projects = sink.allProjects();
    const text = JSON.stringify(projects.map(({ id, name, path }) => [id, name, path]));
    if (text !== this.projects.text) this.projects = { text, names: new Map() };
    const { names } = this.projects;
    const added = [...new Set(found.map(({ folder }) => folder))].filter((folder) => folder !== undefined && !names.has(folder));
    const sessions = added.length > 0 ? sink.listSessions() : [];
    for (const folder of added) names.set(folder!, projectOfFolder(folder!, projects, sessions)?.name);
    return found.map((project) => {
      const name = names.get(project.folder ?? '');
      return name ? { ...project, name } : project;
    });
  }

  private withSessions(found: readonly UsageConversation[]): UsageConversation[] {
    const { idleDriverSessions, sink } = this.host;
    let reopenable: ReadonlyMap<string | null, string> | undefined;
    // For replies from before the ledger noted what the programs call their conversations.
    const sessionBefore = (id: string): string | undefined => {
      reopenable ??= new Map(idleDriverSessions.conversations.programIds().map((known) => [known.conversation, known.sessionId]));
      return reopenable.get(id);
    };
    return found.map((conversation) => {
      const { id, program } = conversation;
      const isRecorded = RECORDING_PROGRAMS.some((recording) => recording === program);
      const sessionId = (isRecorded ? this.ledger.sessionOf(id) ?? sessionBefore(id) : undefined) ?? id;
      const session = sessionId ? sink.getSession(sessionId) : undefined;
      return session ? { ...conversation, sessionId: session.id, title: session.title } : conversation;
    });
  }
}
