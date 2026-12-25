/**
 * What every program has used over time. The programs that keep records of their own are counted from
 * those, GoodVibes' own agent and the ACP agents from what GoodVibes noted of their replies.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DRIVER_IDS, PROGRAM_NAMES, acpSelection, isSwitchOn, programKey, type DriverId } from '@goodvibes/contracts/programs';
import {
  RECORDING_PROGRAMS, sentFigures, sumFigures, usageSwitch,
  type ConversationUsage, type OwnPrice, type RecordingProgram, type UsageAnswer, type UsageConversation, type UsagePrices,
  type UsageProgramState, type UsageProject, type UsageRequest,
} from '@goodvibes/contracts/usage';
import { isDriverAllowedByManagedPolicy } from '@goodvibes/policy';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { UsageHistoryThread, type NotedEntry, type ProgramFolders } from '@goodvibes/usage-history';
import { UsageLedger, type LedgerRow, type ReplyUsage } from '@goodvibes/usage-history/ledger';
import type { DaemonContext } from './daemon-context.ts';
import { programProfileId, sessionProfileId } from './turn-driver.ts';
import { projectOfFolder } from './work-project.ts';

const AFTER_START_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const ROWS_AT_ONCE = 1_000;

const NOTED_DRIVERS = ['native', 'acp'] as const satisfies readonly DriverId[];

/** ACP agents that write the same records as a program whose records are read, and the variable that names another folder for them. */
const ALSO_RECORDED: ReadonlyMap<string, { readonly program: RecordingProgram; readonly folder: string }> = new Map([
  ['claude-code-acp', { program: 'claude-code', folder: 'CLAUDE_CONFIG_DIR' }],
]);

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
  | 'programAccounts' | 'resolveSessionCwd' | 'sink'
> {
  readonly acpAgentName: (agentId: string) => string | undefined;
}

export class DaemonUsageHistory {
  private readonly thread: UsageHistoryThread;
  private readonly ledger: UsageLedger;
  private prices: { readonly text: string; readonly own: readonly OwnPrice[] } = { text: '[]', own: [] };
  private notes: Promise<void> | undefined;
  private projects: { readonly text: string; readonly names: Map<string, string | undefined> } = { text: '', names: new Map() };
  private readAt = 0;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  /** By program, the folders of its accounts when they last changed. */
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

  /** Notes what a reply used. The answer is what `recordCost` takes when its cost comes later. */
  record(used: ReplyUsage): string {
    return (this.host.live.observeService ?? this.ledger).recordUsage(used).id;
  }

  recordCost(id: string, costUsd: number): void {
    (this.host.live.observeService ?? this.ledger).recordCost(id, costUsd);
  }

  /** An account was removed or has another folder: what is new in the one it had is read a last time. */
  accountsChanged(): void {
    const before = this.folders;
    this.folders = this.allFolders();
    for (const [program, folders] of before) {
      const left = folders.filter(({ path }) => !this.folders.get(program)?.some((known) => known.path === path));
      if (left.length > 0 && this.isCounted(program)) void this.thread.ask('readNow', { program, folders: left }).catch(() => {});
    }
  }

  /** With `read`, the records are gone through once more, and the answer says how far that is. */
  async history(request: UsageRequest, { read, known }: { readonly read?: boolean | undefined; readonly known?: string | undefined }): Promise<UsageAnswer> {
    await this.prepare();
    const recorded = RECORDING_PROGRAMS.map((program) => ({ program, isCounted: this.isCounted(program), folders: this.foldersOf(program) }));
    if (read) {
      await this.thread.ask('startReading', recorded.filter(({ isCounted }) => isCounted), request.from);
      // Keeps the thread until the reading is over.
      this.thread.ask('readingEnded').catch(() => {});
    }
    const leftOutModels = this.leftOutModels();
    const leftOutPrograms = recorded.filter(({ isCounted }) => !isCounted).map(({ program }) => program);
    const { figures, mark, reading, isPeriodRead, programs } = await this.thread.ask('history', { request, leftOutModels, leftOutPrograms, known });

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
    const shared = {
      mark, isPeriodRead, programs: [state('native'), ...recordedStates, ...noted.map(state)], ...(reading ? { reading } : {}),
    };
    return figures ? {
      ...request, ...shared, ...figures,
      projects: this.withProjects(figures.projects),
      conversations: this.withSessions(figures.conversations),
      leftOutModels,
    } : { ...shared, unchanged: true };
  }

  async listPrices(): Promise<UsagePrices> {
    await this.prepare();
    return this.thread.ask('prices');
  }

  /** `undefined` takes back what the user said of the model. */
  setPrice(model: string, price: OwnPrice | undefined): Promise<UsagePrices> {
    const others = ownPrices(this.host.sink).filter((own) => own.model !== model);
    this.host.sink.setSetting(OWN_PRICES, price ? [...others, price] : others);
    return this.listPrices();
  }

  /** The models left out of all figures from now on. */
  countModel(model: string, isCounted: boolean): readonly string[] {
    const others = this.leftOutModels().filter((leftOut) => leftOut !== model);
    this.host.sink.setSetting(LEFT_OUT_MODELS, isCounted ? others : [...others, model]);
    return this.leftOutModels();
  }

  /** What a conversation used since it began, and the programs in it whose use is not known. */
  async conversation(sessionId: string): Promise<ConversationUsage> {
    await this.prepare();
    const used = await Promise.all([...this.programsOf(sessionId)].map(async ([program, ids]) => {
      const recording = RECORDING_PROGRAMS.find((id) => id === program);
      if (recording && !this.isCounted(recording)) return { program };
      const folders = recording && { program: recording, folders: this.foldersOfSession(sessionId, recording, ids.size) };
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
    const named = acpSelection(row.model);
    const agent = row.agent ?? named.acpAgentId ?? this.host.engine.getSessionOverrides(sessionId)?.acpAgentId;
    if (agent && ALSO_RECORDED.has(agent)) return [];
    // Without a model of its own, the row has the name of the driver.
    return [{ ...shared, program: programKey('acp', agent), model: named.model === 'acp' ? '' : named.model ?? '' }];
  }

  private isCounted(program: RecordingProgram): boolean {
    const { managedPolicy, sink } = this.host;
    const readUsage = usageSwitch(program);
    return isDriverAllowedByManagedPolicy(program, managedPolicy) && isSwitchOn(readUsage, sink.getSetting<unknown>(readUsage.key, undefined));
  }

  private allFolders(): ReadonlyMap<RecordingProgram, ProgramFolders['folders']> {
    return new Map(RECORDING_PROGRAMS.map((program) => [program, this.foldersOf(program)]));
  }

  /** Each folder with records of a program once, that of the account in use in front. */
  private foldersOf(program: RecordingProgram): ProgramFolders['folders'] {
    const { drivers, harnessProviderService, programAccounts, sink } = this.host;
    const profiles = new Set([programProfileId(sink, program), ...programAccounts.of(program).map(({ profileId }) => profileId)]);
    const found = new Map<string, ProgramFolders['folders'][number]>();
    const others: string[] = [];
    for (const profileId of profiles) {
      const folders = drivers.get(program)?.recordFolders?.({ profileId });
      if (!folders) continue;
      others.push(...folders.others);
      const place = resolvePathThroughSymlinks(folders.account);
      const { path, isSubscription: known } = found.get(place) ?? { path: folders.account };
      const isSubscription = harnessProviderService.isSubscription(program, profileId);
      // In a folder of two accounts nothing says which of them a request was for.
      found.set(place, !found.has(place) || known === isSubscription ? { path, isSubscription } : { path });
    }
    for (const [agent, recorded] of ALSO_RECORDED) {
      if (recorded.program !== program) continue;
      others.push(...programAccounts.of('acp', agent).flatMap((account) => programAccounts.startNow(account, 'acp')?.variables[recorded.folder] ?? []));
    }
    for (const path of others) {
      const place = resolvePathThroughSymlinks(path);
      if (!found.has(place)) found.set(place, { path });
    }
    return [...found.values()];
  }

  /** The folders that can have something new of a session's conversations with a program. */
  private foldersOfSession(sessionId: string, program: RecordingProgram, conversations: number): ProgramFolders['folders'] {
    const { drivers, idleDriverSessions, programAccounts, sink } = this.host;
    const folders = this.foldersOf(program);
    const session = sink.getSession(sessionId);
    if (!session || session.driverId === 'acp') return folders;
    if (programAccounts.of(program).length < 2) return folders.slice(0, 1);
    if (conversations > 1) return folders;
    const { profileId } = idleDriverSessions.conversations.get(sessionId, program) ?? { profileId: sessionProfileId(sink, session, program) };
    const path = drivers.get(program)?.recordFolders?.({ profileId }).account;
    const own = folders.find((folder) => path !== undefined && resolvePathThroughSymlinks(folder.path) === resolvePathThroughSymlinks(path));
    return own ? [own] : folders;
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
      const recording = RECORDING_PROGRAMS.find((id) => id === used) ?? ALSO_RECORDED.get(used.replace(/^acp:/u, ''))?.program;
      const program = recording ?? used;
      const ids = programs.get(program) ?? new Set<string>();
      programs.set(program, ids);
      if (!recording) ids.add(sessionId);
      else if (conversation !== null) ids.add(conversation);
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
    const projects = sink.listProjects();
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
      const sessionId = isRecorded ? this.ledger.sessionOf(id) ?? sessionBefore(id) : id;
      const session = sessionId ? sink.getSession(sessionId) : undefined;
      return session ? { ...conversation, sessionId: session.id, title: session.title } : conversation;
    });
  }
}
