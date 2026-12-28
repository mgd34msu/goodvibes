/**
 * The screen "Import conversations", as every client shows it: the conversations of all programs in one
 * list, newest first, read page by page from each program by itself.
 */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import {
  UNTITLED_CONVERSATION,
  type ConversationImport,
  type ConversationPage,
  type ConversationSource,
  type ListedConversation,
} from '@goodvibes/contracts/program-conversations';
import { programKey, type ProgramRef } from '@goodvibes/contracts/programs';
import { programParams, type ProgramRpcCall } from './program-models.ts';
import { newIdempotencyKey } from './rpc-error.ts';

const TYPING_PAUSE_MS = 250;
const MAX_PER_IMPORT = 1_000;

export interface ConversationListChoice {
  /** A folder; without one, the conversations of all folders. */
  readonly cwd?: string | undefined;
  /** The `key` of one of the `programs`; without one, all of them. */
  readonly program?: string | undefined;
  readonly search?: string | undefined;
}

export interface ConversationRow extends ListedConversation {
  readonly key: string;
  readonly source: ConversationSource;
  /** The name of the program. */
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
  /** Why it has no list, or has none yet; nothing while it is not installed. */
  readonly problem?: string | undefined;
}

export interface ConversationListView {
  readonly rows: readonly ConversationRow[];
  /** All that can be asked, also those that are not chosen. */
  readonly programs: readonly ConversationProgram[];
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
  rows: [], programs: [], isAsking: true, isAnswered: false, hasMore: false,
};

/** The key that `ConversationListChoice.program` takes for a program. */
export function conversationProgramKey({ driverId, acpAgentId }: ProgramRef): string {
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
  return days < 14 ? `${days} ${days === 1 ? 'day' : 'days'} ago` : new Date(at).toLocaleDateString(DATE_LANGUAGE);
}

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
  /** The readings that are being asked for, each with its own asking. */
  private readonly asking = new Map<string, { readonly source: KeyedSource }>();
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

  /** Asks a program again that gave no list or has not answered yet, or for the programs themselves. */
  again(program?: string): void {
    if (!program) {
      this.problem = undefined;
      if (this.isOff || this.sources?.length === 0) this.sources = undefined;
      this.askMissing();
    }
    for (const { source, reading } of this.shown()) {
      if (source.key !== program || !reading.problem) continue;
      if (reading.isAsking) this.giveUp(source);
      void this.read(source, this.keyOf(source, this.searched(source)), this.searched(source), reading.isAsking);
    }
    this.changed();
  }

  /** What a program has not answered yet is no longer waited for. */
  private giveUp(source: KeyedSource): void {
    for (const [key, asked] of this.asking) {
      if (asked.source !== source) continue;
      this.asking.delete(key);
      const { isRead, ...known } = this.readings.get(key) ?? NOTHING_READ;
      if (isRead) this.readings.set(key, { ...known, isRead, isAsking: false, problem: undefined });
      else this.readings.delete(key);
    }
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
          ...programParams(source),
          conversations: picked.map(pickedConversation),
        }, { idempotencyKey: newIdempotencyKey() }) as ConversationImport;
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
    await this.call('conversations.delete', { ...programParams(row.source), id: row.id });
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
    return (this.sources ?? []).filter((source) => !program || source.key === program);
  }

  /** Only what is on is named, and the settings lead here also from a program that is off. */
  private get isOff(): boolean {
    return this.sources !== undefined && this.choice.program !== undefined && this.chosen().length === 0;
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
      this.sources = sources.map((source) => ({ ...source, key: conversationProgramKey(source) }));
      this.askMissing();
    } catch (err) {
      this.problem = reasonOf(err);
    }
    this.changed();
  }

  /** `isAnew` starts the program again, instead of waiting on for one that says nothing. */
  private async read(source: KeyedSource, key: string, search: string, isAnew = false): Promise<void> {
    const reading = this.readings.get(key) ?? NOTHING_READ;
    if (reading.isAsking) return;
    const { cwd } = this.choice;
    const asked = { source };
    this.asking.set(key, asked);
    this.without.delete(source.key);
    this.readings.set(key, { ...reading, isAsking: true, problem: undefined });
    this.changed();
    const params = {
      ...programParams(source),
      ...(cwd ? { cwd } : {}),
      ...(search ? { search } : {}),
      ...(reading.cursor === undefined ? {} : { cursor: reading.cursor }),
    };
    let next: Reading;
    try {
      let page = await this.call('conversations.list', { ...params, ...(isAnew ? { isAnew } : {}) }, { isShown: true }) as ConversationPage;
      while (page.isPending) {
        if (this.asking.get(key) !== asked) return;
        if (this.isClosed) return this.giveUp(source);
        this.readings.set(key, { ...reading, isAsking: true, problem: { reason: 'no-answer', message: `${source.name} has not answered yet.` } });
        this.changed();
        page = await this.call('conversations.list', params, { isShown: true }) as ConversationPage;
      }
      const known = new Set(reading.rows.map(({ id }) => id));
      next = page.problem ? { ...reading, isAsking: false, problem: page.problem } : {
        rows: [...reading.rows, ...page.conversations.filter(({ id }) => !known.has(id)).map((conversation) => ({
          ...conversation,
          key: `${source.key} ${conversation.id}`,
          source,
          from: source.name,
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
    if (this.asking.get(key) !== asked) return;
    this.asking.delete(key);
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
    const problem = this.problem
      ?? (this.sources?.length === 0 ? 'No other program is on.' : this.isOff ? 'This program is off.' : undefined);
    const shown = this.shown();
    const until = this.shownUntil(shown);
    const rows = shown
      .flatMap(({ reading }) => reading.rows)
      .filter((row) => (row.lastUsedAt ?? 0) >= until && (!search || `${row.title}\n${row.cwd}`.toLowerCase().includes(search)))
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
    const programs = (this.sources ?? []).map((source): ConversationProgram => {
      const { key, name } = source;
      const { isAsking, problem: why } = shown.find((one) => one.source === source)?.reading ?? { isAsking: false };
      const isNotInstalled = why?.reason === 'not-installed';
      return { key, name, isAsking, isNotInstalled, ...(why && !isNotInstalled ? { problem: why.message } : {}) };
    });
    this.onChange({
      rows,
      programs,
      ...(problem ? { problem } : {}),
      isAsking: !this.sources ? !problem : shown.some(({ reading }) => reading.isAsking),
      isAnswered: shown.some(({ reading }) => reading.isRead),
      hasMore: shown.some(({ reading }) => reading.cursor !== undefined && !reading.problem),
    });
  }
}
