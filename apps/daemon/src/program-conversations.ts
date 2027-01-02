/**
 * The conversations outside programs keep themselves. The user looks through them, and those that are
 * picked become sessions here that go on in the same conversation of the program.
 */
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  acpModel,
  findAnsweringModel,
  importNoteId,
  PROGRAM_NAMES,
  programKey,
  titleFrom,
  unrefTimer,
  type ConversationImport,
  type ConversationPage,
  type ConversationSource,
  type ListedConversation,
  type MessageRecord,
  type ProgramConversation,
  type ProgramModel,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import {
  AccountUnavailableError,
  CannotListConversationsError,
  ProgramNotInstalledError,
  ProgramSignInNeededError,
  sanitizeDriverErrorText,
  SharedQuestion,
  type AddedMessages,
  type AddedMessagesQuestion,
  type StoredConversation,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { mapLimit } from '@goodvibes/judgment';
import { UNNAMED_SESSION } from '@goodvibes/kernel';
import { Pace, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { removeAttachmentFiles } from './attachment-files.ts';
import { validateWorkspacePath, withKeyedLock } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { keepLargeFiles, removeUnheldFiles } from './tool-output-files.ts';
import { discoverProjectSkills } from './folder-project-lookup.ts';

const PAGE_ROWS = 50;
/** The programs do not all search, so with a search the rows are looked through here. */
const SEARCHED_ROWS = 1_000;
/** After this a request answers with what it has found; the next one goes on from there. */
const LOOK_MS = 15_000;
/** After this it is said that the program has not answered yet. */
const ANSWER_WITHIN_MS = 15_000;
/** A program that was started for its list is probably asked again: for the next page, or for what was picked. */
const KEPT_OPEN_MS = 60_000;
const READS_AT_ONCE = 3;

type Program = Omit<ConversationSource, 'name'>;

interface OpenProgram {
  readonly conversations: Promise<StoredConversations>;
  /** Ends it while it is still starting. */
  readonly stop: AbortController;
  /** What it is being asked for, by folder, search and cursor. */
  readonly pages: Map<string, SharedQuestion<ConversationPage>>;
  /** Undefined while it is still starting. */
  isOver?: () => boolean;
  uses: number;
  closing?: ReturnType<typeof setTimeout> | undefined;
  /** It ends with its last use instead of waiting for another one. */
  endsUnused?: boolean;
}

interface ListRequest {
  readonly cwd?: string | undefined;
  readonly search?: string | undefined;
  readonly cursor?: string | undefined;
}

type Picked = Pick<ProgramConversation, 'id' | 'cwd' | 'additionalFolders' | 'lastUsedAt'> & { readonly title?: string | undefined };

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then((found) => found.isDirectory(), () => false);
}

export class ProgramConversations {
  private readonly open = new Map<string, OpenProgram>();
  private readonly importing = new Map<string, Promise<void>>();

  constructor(private readonly daemon: DaemonContext) {
    daemon.daemonShutdownAbort.signal.addEventListener('abort', () => {
      for (const [key, program] of this.open) this.close(key, program);
    }, { once: true });
    // Imports the service was stopped in the middle of.
    for (const sessionId of daemon.idleDriverSessions.conversations.claimedForNone()) {
      void this.clearImport(sessionId).catch(() => {});
    }
  }

  /** The programs that can be asked for their conversations. None is started to find out. */
  programs(): ConversationSource[] {
    const { drivers, sink, execution, programAccounts } = this.daemon;
    return drivers.list().flatMap((driver): ConversationSource[] => {
      if (!driver.openConversations || !this.isAllowed(driver.id)) return [];
      if (driver.id !== 'acp') return [{ driverId: driver.id, name: PROGRAM_NAMES[driver.id] }];
      execution?.syncAcpRegistryFromSink();
      return sink.listAcpAgents(true)
        .filter(({ id }) => execution?.acpRegistry.getAgent(id))
        .map(({ id, name }) => ({ driverId: 'acp', acpAgentId: id, name }));
    }).filter((program) => programAccounts.isOn(program));
  }

  /**
   * A page of a program's conversations, newest first: those of one folder, or of all. A program has all
   * the time it needs as long as somebody asks again. With `isAnew` it is ended first and started again.
   */
  async list(program: Program, { isAnew, ...wanted }: ListRequest & { readonly isAnew?: boolean | undefined }): Promise<ConversationPage> {
    try {
      this.daemon.assertDriverAllowedByManagedPolicy(program.driverId);
      if (isAnew) this.end(program);
      const [key, entry] = this.opened(program, wanted.cwd);
      const asked = JSON.stringify([wanted.cwd, wanted.search, wanted.cursor]);
      const page = entry.pages.get(asked) ?? new SharedQuestion(async () => this.look(program, await entry.conversations, wanted));
      entry.pages.set(asked, page);
      return await this.use(key, entry, async () => {
        let isAnswered = true;
        try {
          const found = await page.within(ANSWER_WITHIN_MS);
          isAnswered = found !== undefined;
          return found?.answer ?? { conversations: [], isPending: true };
        } finally {
          if (isAnswered) entry.pages.delete(asked);
        }
      });
    } catch (err) {
      return { conversations: [], problem: this.problem(program, err) };
    }
  }

  private async look(program: Program, conversations: StoredConversations, { cwd, search, cursor: from }: ListRequest): Promise<ConversationPage> {
    const until = Date.now() + LOOK_MS;
    const words = search?.trim().toLowerCase();
    const rows: ListedConversation[] = [];
    let cursor = from;
    for (;;) {
      const page = await conversations.list({ cwd, cursor, limit: words ? SEARCHED_ROWS : PAGE_ROWS });
      for (const conversation of page.conversations) {
        const row = this.row(program, conversation);
        if (row && (!words || `${row.title}\n${row.cwd}`.toLowerCase().includes(words))) rows.push(row);
      }
      const isEnd = page.cursor === undefined || page.cursor === cursor;
      cursor = isEnd ? undefined : page.cursor;
      if (isEnd || rows.length >= PAGE_ROWS || Date.now() >= until) break;
    }
    return {
      conversations: await withMissingFolders(rows),
      ...(cursor === undefined ? {} : { cursor }),
      ...(conversations.isWithoutHistory ? { isWithoutHistory: true } : {}),
      ...(conversations.delete ? { canDelete: true } : {}),
    };
  }

  /** Takes over the conversations picked. One that fails does not keep the others from coming. */
  async import(program: Program, picked: readonly Picked[]): Promise<ConversationImport> {
    this.daemon.assertDriverAllowedByManagedPolicy(program.driverId);
    const key = programKey(program.driverId, program.acpAgentId);
    const imported: Array<ConversationImport['imported'][number]> = [];
    const failed: Array<ConversationImport['failed'][number]> = [];
    let models: Promise<readonly ProgramModel[]> | undefined;
    // Agents replay a conversation instead of handing it over, one after the other.
    await mapLimit(picked, program.driverId === 'acp' ? 1 : READS_AT_ONCE, async (conversation) => {
      const { id } = conversation;
      try {
        const sessionId = await withKeyedLock(this.importing, `${key} ${id}`, async () =>
          this.sessionOf(program, id) ?? await this.takeOver(program, conversation, () => (models ??= this.modelsOf(program))));
        imported.push({ id, sessionId });
      } catch (err) {
        const reason = err instanceof ProgramSignInNeededError ? `${this.nameOf(program)} is not signed in.` : sanitizeDriverErrorText(err);
        failed.push({ id, reason: reason || 'The conversation could not be imported.' });
      }
    });
    // An agent has opened what it handed over. It must not hold a conversation that goes on here.
    if (program.driverId === 'acp') this.endUnused(program);
    return { imported, failed };
  }

  /** Deletes a conversation in the program itself. */
  async delete(program: Program, id: string): Promise<void> {
    this.daemon.assertDriverAllowedByManagedPolicy(program.driverId);
    if (this.sessionOf(program, id)) {
      throw new Error('A conversation here goes on in this one. Delete that one first.');
    }
    await this.ask(program, undefined, async (conversations) => {
      if (!conversations.delete) throw new Error(`${this.nameOf(program)} does not delete conversations for other programs.`);
      await conversations.delete({ id });
    });
  }

  // --- The programs --------------------------------------------------------------------------------------

  private isAllowed(driverId: ConversationSource['driverId']): boolean {
    try {
      this.daemon.assertDriverAllowedByManagedPolicy(driverId);
      return true;
    } catch {
      return false;
    }
  }

  nameOf({ driverId, acpAgentId }: Program): string {
    const agent = driverId === 'acp' ? this.daemon.sink.listAcpAgents(true).find(({ id }) => id === acpAgentId) : undefined;
    return agent?.name ?? PROGRAM_NAMES[driverId];
  }

  /** A program that runs with the settings its account had before is not asked again. */
  private openKey(program: Program): string {
    const set = this.daemon.programAccounts.startNow(program);
    return JSON.stringify([programKey(program.driverId, program.acpAgentId), set?.fingerprint]);
  }

  private async ask<T>(
    program: Program,
    cwd: string | undefined,
    request: (conversations: StoredConversations) => Promise<T>,
  ): Promise<T> {
    const [key, entry] = this.opened(program, cwd);
    return this.use(key, entry, async () => request(await entry.conversations));
  }

  /** The program that runs for this, or one that is started now. */
  private opened(program: Program, cwd: string | undefined): readonly [string, OpenProgram] {
    if (this.daemon.live.daemonStopped) throw new Error('GoodVibes is stopping.');
    if (program.driverId === 'acp') this.daemon.execution?.syncAcpRegistryFromSink();
    const refusal = this.daemon.programAccounts.refusal(program, undefined);
    if (refusal) throw new CannotListConversationsError(refusal);
    const key = this.openKey(program);
    const running = this.open.get(key);
    if (running) return [key, running];
    const driver = this.daemon.drivers.get(program.driverId);
    if (!driver?.openConversations) throw new CannotListConversationsError(`${this.nameOf(program)} does not list its conversations.`);
    const stop = new AbortController();
    const entry: OpenProgram = {
      conversations: driver.openConversations({ acpAgentId: program.acpAgentId, cwd, signal: stop.signal }),
      stop,
      pages: new Map(),
      uses: 0,
    };
    entry.conversations.then(
      (conversations) => { entry.isOver = () => conversations.isOver?.() ?? false; },
      () => { entry.isOver = () => true; },
    );
    this.open.set(key, entry);
    return [key, entry];
  }

  private async use<T>(key: string, entry: OpenProgram, work: () => Promise<T>): Promise<T> {
    clearTimeout(entry.closing);
    entry.uses += 1;
    try {
      return await work();
    } finally {
      entry.uses -= 1;
      this.release(key, entry);
    }
  }

  private release(key: string, entry: OpenProgram): void {
    if (entry.isOver?.() || this.daemon.live.daemonStopped) {
      this.close(key, entry);
      return;
    }
    if (entry.uses > 0) return;
    if (entry.endsUnused) {
      this.close(key, entry);
      return;
    }
    entry.closing = setTimeout(() => this.close(key, entry), KEPT_OPEN_MS);
    unrefTimer(entry.closing);
  }

  private endUnused(program: Program): void {
    const key = this.openKey(program);
    const entry = this.open.get(key);
    if (!entry) return;
    entry.endsUnused = true;
    if (entry.uses === 0) this.close(key, entry);
  }

  private end(program: Program): void {
    const key = this.openKey(program);
    const entry = this.open.get(key);
    if (entry) this.close(key, entry);
  }

  private close(key: string, entry: OpenProgram): void {
    clearTimeout(entry.closing);
    if (this.open.get(key) === entry) this.open.delete(key);
    entry.stop.abort();
    void entry.conversations.then((conversations) => conversations.close()).catch(() => {});
  }

  /** Why the program did not say what it was asked. Unless that is `no-answer`, it won't the next time either as things are set. */
  problem(program: Program, err: unknown): NonNullable<ConversationPage['problem']> {
    const name = this.nameOf(program);
    if (err instanceof ProgramNotInstalledError) return { reason: 'not-installed', message: `${name} is not installed.` };
    if (err instanceof ProgramSignInNeededError) return { reason: 'not-signed-in', message: `${name} is not signed in.` };
    if (err instanceof CannotListConversationsError || err instanceof AccountUnavailableError) return { reason: 'cannot-list', message: err.message };
    const detail = sanitizeDriverErrorText(err);
    return { reason: 'no-answer', message: detail ? `${name} gave no list: ${detail}` : `${name} gave no list.` };
  }

  // --- What the list shows -------------------------------------------------------------------------------

  private sessionOf(program: Program, id: string): string | undefined {
    return this.daemon.idleDriverSessions.conversations.sessionOf(programKey(program.driverId, program.acpAgentId), id);
  }

  /** Nothing for a conversation that one of GoodVibes' own agents works in. */
  private row(program: Program, conversation: ProgramConversation): ListedConversation | undefined {
    const sessionId = this.sessionOf(program, conversation.id);
    if (sessionId === undefined) return conversation;
    const { sink } = this.daemon;
    if (sink.isAgentSession(sessionId)) return undefined;
    const title = sink.getSession(sessionId)?.title;
    return { ...conversation, ...(title && title !== UNNAMED_SESSION ? { title } : {}), sessionId };
  }

  // --- Taking one over -----------------------------------------------------------------------------------

  private async takeOver(program: Program, picked: Picked, modelsOf: () => Promise<readonly ProgramModel[]>): Promise<string> {
    const { sink, live, idleDriverSessions, programAccounts } = this.daemon;
    if (!await isFolder(picked.cwd)) throw new Error(`The folder ${picked.cwd} no longer exists.`);
    const { additionalFolders, unusable } = await usableFolders(picked.additionalFolders ?? []);
    const read = await this.ask(program, picked.cwd, (conversations) =>
      conversations.read({ id: picked.id, cwd: picked.cwd, additionalFolders }));
    if (read.messages.length === 0 && !read.isWithoutHistory) throw new Error('Nothing was said in this conversation.');
    const folder = validateWorkspacePath(read.cwd ?? picked.cwd);
    if (!await isFolder(folder)) throw new Error(`The folder ${folder} no longer exists.`);

    const title = titleFrom(read.title || picked.title || read.firstRequest) || UNNAMED_SESSION;
    const { driverId, acpAgentId } = program;
    const offered = read.model ? findAnsweringModel(await modelsOf(), read.model)?.id : undefined;
    const model = acpAgentId ? acpModel(acpAgentId, offered) : offered;
    const now = Date.now();
    const added: ProjectRecord = { id: randomUUID(), name: basename(folder) || folder, path: folder, createdAt: now, updatedAt: now };
    const expected = this.projectAt(folder) ?? added;
    const tellWarnings = await this.daemon.runPreSessionHooks({
      projectId: expected.id,
      title,
      cwd: expected.path,
      driverId,
      ...(model ? { model } : {}),
      source: 'import',
    });

    const sessionId = randomUUID();
    const { conversations } = idleDriverSessions;
    const key = programKey(driverId, acpAgentId);
    let isNewProject: boolean;
    try {
      const { messages, outputs } = await asMessages(this.daemon.dataDir, sessionId, driverId, read);
      const toolOutputs = await mapLimit(outputs, 8, async ({ text, ...call }) => ({ ...call, body: await Bun.zstdCompress(text) }));
      if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
      for (const unfinished of conversations.claimedForNone(key, picked.id)) await this.clearImport(unfinished);
      // From here on until the session is added, a claim for a session that is not there tells what has to be cleared.
      await sink.storeAhead(sessionId, messages, toolOutputs, () => conversations.claim(sessionId, key, picked.id));
      if (live.daemonStopped) throw new Error('GoodVibes is stopping.');
      // Another import may have added the project in the meantime.
      const known = this.projectAt(folder);
      isNewProject = known === undefined;
      const project = known ?? added;
      const startedAt = messages[0]?.createdAt ?? picked.lastUsedAt ?? now;
      const session: SessionRecord = {
        id: sessionId,
        projectId: project.id,
        title,
        driverId,
        ...(model ? { model } : {}),
        workspaceRoots: additionalFolders.filter((path) => path !== folder).map((path) => {
          const projectId = this.projectAt(path)?.id;
          return { path, ...(projectId ? { projectId } : {}), role: 'attached', attachedAt: now };
        }),
        status: 'idle',
        activeTurnId: null,
        createdAt: startedAt,
        updatedAt: messages.at(-1)?.updatedAt ?? startedAt,
      };
      const note = this.whatIsMissing(program, read, unusable);
      sink.importSessions(
        // Taking over a conversation of a folder puts its project back in the list.
        { ...(isNewProject || project.offList ? { project: { ...project, offList: undefined } } : {}), sessions: [{ session }] },
        () => {
          if (note) sink.storeNote({ id: importNoteId(sessionId), sessionId, tone: 'plain', text: note, createdAt: startedAt });
          conversations.takeOver(sessionId, key, {
            place: programAccounts.conversationPlace(program),
            cwd: project.path,
            nativeId: picked.id,
            title,
            lastMessageId: messages.at(-1)?.id,
            known: read.end,
          });
          if (acpAgentId) sink.setSetting(`session.overrides.${sessionId}`, { acpAgentId });
        },
      );
    } catch (err) {
      // When that fails too, as while the service stops, it is done at the next start.
      await this.clearImport(sessionId).catch(() => {});
      throw err;
    }
    tellWarnings(sessionId);
    if (isNewProject) discoverProjectSkills(this.daemon);
    return sessionId;
  }

  /** Takes away the messages and files stored for a session that was never added, and lets go of its conversation. */
  private async clearImport(sessionId: string): Promise<void> {
    const { sink, dataDir, idleDriverSessions } = this.daemon;
    await sink.clearImport(sessionId);
    idleDriverSessions.conversations.unclaim(sessionId);
    await removeAttachmentFiles(dataDir, sessionId).then(() => removeUnheldFiles(dataDir));
  }

  /** What the user has added to a conversation of GoodVibes in the program itself. */
  async readAdded(program: Program, question: AddedMessagesQuestion): Promise<AddedMessages | undefined> {
    this.daemon.assertDriverAllowedByManagedPolicy(program.driverId);
    return this.ask(program, question.cwd, async (conversations) => conversations.readAdded?.(question));
  }

  private projectAt(folder: string): ProjectRecord | undefined {
    const projects = this.daemon.sink.listProjects();
    const real = resolvePathThroughSymlinks(folder);
    return projects.find((project) => resolve(project.path) === folder)
      ?? projects.find((project) => resolvePathThroughSymlinks(resolve(project.path)) === real);
  }

  /** The models last seen, or those the program names now when it was never asked. */
  private async modelsOf({ driverId, acpAgentId }: Program): Promise<readonly ProgramModel[]> {
    const { harnessProviderService } = this.daemon;
    const { models } = harnessProviderService.savedModels(driverId, { acpAgentId });
    if (models.length > 0) return models;
    return harnessProviderService.getModels(driverId, { acpAgentId }).then((list) => list.models, () => []);
  }

  private whatIsMissing(program: Program, read: StoredConversation, folders: readonly string[]): string | undefined {
    const name = this.nameOf(program);
    const missing: string[] = [];
    if (read.isWithoutHistory) {
      missing.push(`${name} knows this conversation, but does not hand over what was said in it. It goes on from there.`);
    } else if (read.leftOut > 0) {
      const count = read.leftOut === 1 ? 'The oldest message is' : `The ${read.leftOut.toLocaleString('en-US')} oldest messages are`;
      missing.push(`${count} not shown here, because the conversation is very long. ${name} still has all of it.`);
    }
    if (folders.length > 0) {
      missing.push(`It also worked in ${folders.join(', ')}. ${folders.length === 1 ? 'That folder no longer exists' : 'Those folders no longer exist'} or cannot be used here.`);
    }
    return missing.join(' ') || undefined;
  }
}

/** The folders a session can have beside its own, and the ones among them that are gone or not permitted. */
async function usableFolders(paths: readonly string[]): Promise<{ readonly additionalFolders: readonly string[]; readonly unusable: readonly string[] }> {
  const additionalFolders = new Set<string>();
  const unusable: string[] = [];
  for (const path of paths) {
    let folder: string | undefined;
    try {
      folder = validateWorkspacePath(path);
    } catch {
      // Not permitted.
    }
    if (folder !== undefined && await isFolder(folder)) additionalFolders.add(folder);
    else unusable.push(path);
  }
  return { additionalFolders: [...additionalFolders], unusable };
}

async function withMissingFolders(rows: readonly ListedConversation[]): Promise<readonly ListedConversation[]> {
  const folders = [...new Set(rows.filter((row) => row.sessionId === undefined).map((row) => row.cwd))];
  const gone = new Set((await Promise.all(folders.map(async (folder) => (await isFolder(folder) ? [] : [folder])))).flat());
  return rows.map((row) => (row.sessionId === undefined && gone.has(row.cwd) ? { ...row, isFolderGone: true } : row));
}

async function asMessages(dataDir: string, sessionId: string, driverId: ConversationSource['driverId'], read: StoredConversation): Promise<{
  readonly messages: readonly MessageRecord[];
  readonly outputs: ReadonlyArray<{ readonly turnId: string; readonly callId: string; readonly text: string }>;
}> {
  const outputs: Array<{ readonly turnId: string; readonly callId: string; readonly text: string }> = [];
  const messages: MessageRecord[] = [];
  const pace = new Pace();
  for (const said of read.messages) {
    if (pace.isDue()) await pace.rest();
    const { role, content, deliveryState } = said;
    const times = { createdAt: said.startedAt, updatedAt: said.endedAt };
    if (role === 'user') {
      const attachments = said.attachments.length > 0 ? { attachments: keepLargeFiles(dataDir, sessionId, said.attachments) } : {};
      messages.push({ id: randomUUID(), sessionId, role, content, deliveryState, ...attachments, ...times });
      continue;
    }
    const turnId = randomUUID();
    outputs.push(...said.outputs.map((output) => ({ turnId, ...output })));
    messages.push({
      id: randomUUID(),
      sessionId,
      turnId,
      role,
      content,
      ...(said.thinking ? { thinking: said.thinking } : {}),
      driverId,
      deliveryState,
      tools: [...said.tools],
      parts: [...said.parts],
      ...(said.model ? { model: said.model } : {}),
      ...(said.error ? { error: said.error } : {}),
      ...times,
    });
  }
  return { messages, outputs };
}
