/**
 * The screen "Import conversations", as every client shows it: the conversations of all programs in one
 * list, newest first, read page by page from each program by itself.
 */
import {
  conversationSourceName,
  UNTITLED_CONVERSATION,
  type ConversationImport,
  type ConversationPage,
  type ConversationSource,
  type ListedConversation,
} from '@goodvibes/contracts/program-conversations';
import { FIRST_ACCOUNT, programKey } from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';
import { newIdempotencyKey } from './rpc-error.ts';

/** A program may have to start first, and an agent may take a minute for that. */
const LIST_TIMEOUT_MS = 2 * 60_000;
const TYPING_PAUSE_MS = 250;
const MAX_PER_IMPORT = 1_000;

export interface ConversationListChoice {
  /** A folder; without one, the conversations of all folders. */
  readonly cwd?: string | undefined;
  /** The `key` of one of the `choices`; without one, all of them. */
  readonly program?: string | undefined;
  readonly search?: string | undefined;
}

export interface ConversationRow extends ListedConversation {
  readonly key: string;
  readonly source: ConversationSource;
  /** The program, with the account when it has more than one. */
  readonly from: string;
  readonly canDelete: boolean;
  /** What was said in it cannot be shown here; it only goes on. */
  readonly isWithoutHistory: boolean;
}

export interface ConversationProgram {
  readonly key: string;
  readonly name: string;
  readonly isAsking: boolean;
  readonly isNotInstalled: boolean;
  /** Why it has no list; nothing while it is not installed. */
  readonly problem?: string | undefined;
}

/** A program, or one account of a program whose accounts have their conversations apart. */
export type ConversationChoice = Pick<ConversationProgram, 'key' | 'name' | 'isNotInstalled'>;

export interface ConversationListView {
  readonly rows: readonly ConversationRow[];
  /** Everything that can be asked, also what is not chosen: the programs, and their accounts one by one. */
  readonly programs: readonly ConversationProgram[];
  /** What the list can be narrowed to. */
  readonly choices: readonly ConversationChoice[];
  /** The programs could not even be named. */
  readonly problem?: string | undefined;
  readonly isAsking: boolean;
  /** At least one of the programs shown gave its list. */
  readonly isAnswered: boolean;
  readonly hasMore: boolean;
}

export interface ImportOutcome {
  readonly imported: ReadonlyArray<{ readonly row: ConversationRow; readonly sessionId: string }>;
  readonly failed: ReadonlyArray<{ readonly row: ConversationRow; readonly reason: string }>;
}

/** Before the programs have been named. */
export const NO_CONVERSATIONS_YET: ConversationListView = {
  rows: [], programs: [], choices: [], isAsking: true, isAnswered: false, hasMore: false,
};

/** The key that `ConversationListChoice.program` takes for a program with all its accounts. */
export function conversationProgramKey({ driverId, acpAgentId }: Pick<ConversationSource, 'driverId' | 'acpAgentId'>): string {
  return programKey(driverId, acpAgentId);
}

export function conversationTitle({ title }: Pick<ListedConversation, 'title'>): string {
  return title || UNTITLED_CONVERSATION;
}

/** The other folders a conversation works in. They come with it, so the user sees them before picking it. */
export function additionalFoldersText({ additionalFolders = [] }: Pick<ListedConversation, 'additionalFolders'>): string | undefined {
  return additionalFolders.length > 0 ? `Also works in ${additionalFolders.join(', ')}` : undefined;
}

/** What `conversations.import` wants to know of a conversation that was picked. */
export const pickedConversation = ({ id, cwd, additionalFolders, title, lastUsedAt }: ListedConversation) => ({
  id,
  cwd,
  ...(additionalFolders ? { additionalFolders } : {}),
  ...(title ? { title } : {}),
  ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
});

/** When a conversation was used last, short. */
export function lastUsedText(at: number | undefined, now = Date.now()): string {
  if (at === undefined) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  const days = Math.round(minutes / 1_440);
  return days < 14 ? `${days} ${days === 1 ? 'day' : 'days'} ago` : new Date(at).toLocaleDateString();
}

const paramsOf = ({ driverId, acpAgentId, profileId }: ConversationSource) => ({
  driverId,
  ...(acpAgentId ? { acpAgentId } : {}),
  ...(profileId ? { profileId } : {}),
});

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface KeyedSource extends ConversationSource {
  readonly key: string;
}

/** What was read of one program for one folder and one search. */
interface Reading {
  rows: readonly ConversationRow[];
  cursor: string | undefined;
  isRead: boolean;
  isAsking: boolean;
  problem: ConversationPage['problem'];
}

const NOTHING_READ: Reading = { rows: [], cursor: undefined, isRead: false, isAsking: false, problem: undefined };

export class ConversationList {
  private sources: readonly KeyedSource[] | undefined;
  private problem: string | undefined;
  private choice: ConversationListChoice = {};
  private readonly readings = new Map<string, Reading>();
  /** Why a program gave no list. It is not asked for another folder or search until the user wants it. */
  private readonly without = new Map<string, NonNullable<ConversationPage['problem']>>();
  private typing: ReturnType<typeof setTimeout> | undefined;
  private isClosed = false;

  constructor(private readonly call: ProgramRpcCall, private readonly onChange: (view: ConversationListView) => void) {}

  /** Shows what is chosen now. Only the programs that are shown are asked. */
  show(choice: ConversationListChoice): void {
    const isTyped = choice.search !== this.choice.search && choice.search !== undefined;
    this.choice = choice;
    this.isClosed = false;
    clearTimeout(this.typing);
    if (isTyped) this.typing = setTimeout(() => this.askMissing(), TYPING_PAUSE_MS);
    else this.askMissing();
    this.changed();
  }

  /** The next page of the programs that hold the list up. */
  more(): void {
    const shown = this.shown();
    const until = this.shownUntil(shown);
    for (const { source, reading } of shown) {
      if (reading.cursor !== undefined && !reading.problem && !reading.isAsking && (reading.rows.at(-1)?.lastUsedAt ?? 0) >= until) {
        void this.read(source, this.keyOf(source, this.searched(source)), this.searched(source));
      }
    }
  }

  /** Asks a program again that gave no list, or for the programs themselves. */
  again(program?: string): void {
    if (!program) {
      this.problem = undefined;
      if (this.isOff) this.sources = undefined;
      this.askMissing();
    }
    for (const { source, reading } of this.shown()) {
      if (source.key === program && reading.problem) void this.read(source, this.keyOf(source, this.searched(source)), this.searched(source));
    }
    this.changed();
  }

  /** Imports rows of any programs. A program that fails does not keep the others from coming. */
  async import(rows: readonly ConversationRow[]): Promise<ImportOutcome> {
    const imported: Array<ImportOutcome['imported'][number]> = [];
    const failed: Array<ImportOutcome['failed'][number]> = [];
    const parts: Array<{ readonly source: ConversationSource; readonly rows: readonly ConversationRow[] }> = [];
    for (const source of new Set(rows.map((row) => row.source))) {
      const own = rows.filter((row) => row.source === source);
      for (let at = 0; at < own.length; at += MAX_PER_IMPORT) parts.push({ source, rows: own.slice(at, at + MAX_PER_IMPORT) });
    }
    await Promise.all(parts.map(async ({ source, rows: picked }) => {
      try {
        const answer = await this.call('conversations.import', {
          ...paramsOf(source),
          conversations: picked.map(pickedConversation),
        }, { timeoutMs: 0, idempotencyKey: newIdempotencyKey() }) as ConversationImport;
        for (const row of picked) {
          const sessionId = answer.imported.find(({ id }) => id === row.id)?.sessionId;
          if (sessionId) imported.push({ row, sessionId });
          else failed.push({ row, reason: answer.failed.find(({ id }) => id === row.id)?.reason ?? 'The conversation could not be imported.' });
        }
      } catch (err) {
        failed.push(...picked.map((row) => ({ row, reason: reasonOf(err) })));
      }
    }));
    const sessions = new Map(imported.map(({ row, sessionId }) => [row.key, sessionId]));
    this.changeRows((row) => (sessions.has(row.key) ? { ...row, sessionId: sessions.get(row.key) } : row));
    return { imported, failed };
  }

  /** Deletes a conversation in the program that has it. */
  async delete(row: ConversationRow): Promise<void> {
    await this.call('conversations.delete', { ...paramsOf(row.source), id: row.id }, { timeoutMs: LIST_TIMEOUT_MS });
    this.changeRows((known) => (known.key === row.key ? undefined : known));
  }

  close(): void {
    this.isClosed = true;
    clearTimeout(this.typing);
  }

  private get search(): string {
    return this.choice.search?.trim().toLowerCase() ?? '';
  }

  private keyOf(source: { readonly key: string }, search: string): string {
    return JSON.stringify([source.key, this.choice.cwd ?? '', search]);
  }

  /** What a program is asked to search for: nothing while all its conversations are here already. */
  private searched(source: { readonly key: string }): string {
    const whole = this.readings.get(this.keyOf(source, ''));
    return whole?.isRead && whole.cursor === undefined ? '' : this.search;
  }

  private chosen(): readonly KeyedSource[] {
    const { program } = this.choice;
    return (this.sources ?? []).filter((source) => !program || source.key === program || conversationProgramKey(source) === program);
  }

  /** Only what is on is named, and the settings lead here also from a program that is off. */
  private get isOff(): boolean {
    return this.sources !== undefined && this.choice.program !== undefined && this.chosen().length === 0;
  }

  private choices(programs: readonly ConversationProgram[]): readonly ConversationChoice[] {
    const sources = this.sources ?? [];
    return programs.flatMap(({ key, name, isNotInstalled }, at): readonly ConversationChoice[] => {
      const one = { key, name, isNotInstalled };
      const program = conversationProgramKey(sources[at]!);
      if (key === program || sources.findIndex((source) => conversationProgramKey(source) === program) < at) return [one];
      const isNowhere = programs.every((other, index) => other.isNotInstalled || conversationProgramKey(sources[index]!) !== program);
      return [{ key: program, name: `${sources[at]!.name}, all accounts`, isNotInstalled: isNowhere }, one];
    });
  }

  private shown(): ReadonlyArray<{ readonly source: KeyedSource; readonly reading: Reading }> {
    return this.chosen().flatMap((source) => {
      const reading = this.readings.get(this.keyOf(source, this.searched(source)));
      if (reading?.isRead) return [{ source, reading }];
      const problem = this.without.get(source.key);
      const known = this.readings.get(this.keyOf(source, ''));
      // Until the program has searched, what is here already is looked through.
      if (known) return [{ source, reading: { ...known, isAsking: reading?.isAsking ?? !problem, problem } }];
      if (reading) return [{ source, reading }];
      return problem ? [{ source, reading: { ...NOTHING_READ, problem } }] : [];
    });
  }

  /** The list ends where the next page of a program could still bring something newer. */
  private shownUntil(shown: ReturnType<ConversationList['shown']>): number {
    return Math.max(0, ...shown.flatMap(({ reading }) => (reading.cursor === undefined || reading.problem ? [] : reading.rows.at(-1)?.lastUsedAt ?? [])));
  }

  private askMissing(): void {
    if (this.isClosed) return;
    if (!this.sources) {
      if (!this.problem) void this.nameSources();
      return;
    }
    for (const source of this.chosen()) {
      const search = this.searched(source);
      const key = this.keyOf(source, search);
      if (!this.readings.has(key) && !this.without.has(source.key)) void this.read(source, key, search);
    }
  }

  private async nameSources(): Promise<void> {
    try {
      const sources = await this.call('conversations.programs', {}) as readonly ConversationSource[];
      this.sources = sources.map((source) => {
        const program = conversationProgramKey(source);
        const isOnly = sources.filter((other) => conversationProgramKey(other) === program).length === 1;
        return { ...source, key: isOnly ? program : `${program} ${source.profileId ?? FIRST_ACCOUNT}` };
      });
      this.askMissing();
    } catch (err) {
      this.problem = reasonOf(err);
    }
    this.changed();
  }

  private async read(source: KeyedSource, key: string, search: string): Promise<void> {
    const reading = this.readings.get(key) ?? NOTHING_READ;
    if (reading.isAsking) return;
    const { cwd } = this.choice;
    this.without.delete(source.key);
    this.readings.set(key, { ...reading, isAsking: true, problem: undefined });
    this.changed();
    let next: Reading;
    try {
      const page = await this.call('conversations.list', {
        ...paramsOf(source),
        ...(cwd ? { cwd } : {}),
        ...(search ? { search } : {}),
        ...(reading.cursor === undefined ? {} : { cursor: reading.cursor }),
      }, { timeoutMs: LIST_TIMEOUT_MS }) as ConversationPage;
      const known = new Set(reading.rows.map(({ id }) => id));
      next = page.problem ? { ...reading, isAsking: false, problem: page.problem } : {
        rows: [...reading.rows, ...page.conversations.filter(({ id }) => !known.has(id)).map((conversation) => ({
          ...conversation,
          key: `${conversationProgramKey(source)} ${conversation.id}`,
          source,
          from: conversationSourceName(source),
          canDelete: page.canDelete === true,
          isWithoutHistory: page.isWithoutHistory === true,
        }))],
        cursor: page.cursor,
        isRead: true,
        isAsking: false,
        problem: undefined,
      };
    } catch (err) {
      next = { ...reading, isAsking: false, problem: { reason: 'no-answer', message: reasonOf(err) } };
    }
    if (next.problem && !next.isRead) {
      this.readings.delete(key);
      this.without.set(source.key, next.problem);
    } else {
      this.readings.set(key, next);
    }
    if (this.isClosed) return;
    // Nothing found yet is no answer while the program has more to look through.
    const isShown = this.chosen().includes(source) && key === this.keyOf(source, this.searched(source));
    if (isShown && !next.problem && next.rows.length === 0 && next.cursor !== undefined) void this.read(source, key, search);
    this.changed();
  }

  private changeRows(change: (row: ConversationRow) => ConversationRow | undefined): void {
    for (const [key, reading] of this.readings) {
      this.readings.set(key, { ...reading, rows: reading.rows.flatMap((row) => change(row) ?? []) });
    }
    this.changed();
  }

  private changed(): void {
    if (this.isClosed) return;
    const { search } = this;
    const problem = this.problem ?? (this.isOff ? 'This program is off.' : undefined);
    const shown = this.shown();
    const until = this.shownUntil(shown);
    // Two accounts of an agent may both know a conversation.
    const known = new Set<string>();
    const rows = shown
      .flatMap(({ reading }) => reading.rows)
      .filter(({ key }) => !known.has(key) && known.add(key))
      .filter((row) => (row.lastUsedAt ?? 0) >= until && (!search || `${row.title}\n${row.cwd}`.toLowerCase().includes(search)))
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
    const programs = (this.sources ?? []).map((source): ConversationProgram => {
      const { key } = source;
      const { isAsking, problem: why } = shown.find((one) => one.source === source)?.reading ?? { isAsking: false };
      const isNotInstalled = why?.reason === 'not-installed';
      return { key, name: conversationSourceName(source), isAsking, isNotInstalled, ...(why && !isNotInstalled ? { problem: why.message } : {}) };
    });
    this.onChange({
      rows,
      programs,
      choices: this.choices(programs),
      ...(problem ? { problem } : {}),
      isAsking: !this.sources ? !problem : shown.some(({ reading }) => reading.isAsking),
      isAnswered: shown.some(({ reading }) => reading.isRead),
      hasMore: shown.some(({ reading }) => reading.cursor !== undefined && !reading.problem),
    });
  }
}
