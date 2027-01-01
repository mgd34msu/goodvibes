/**
 * Up to 4.4 what a chat was before it was made shorter was kept in a file for each time, and only the newest 32 of all chats
 * were kept. These go into the database, where they stay as long as their chat. The files stay until this version has
 * proved to work: until then the version before can come back, and it reads them.
 */
import { readdirSync, rmdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompactionSnapshot } from '@goodvibes/driver-native';
import type { EventSink } from '@goodvibes/kernel';
import { rest, withReason } from '@goodvibes/sandbox';
import { addSummary } from './conversation-summary.ts';
import { logProblem } from './log-problem.ts';

const NAME = /^(cmp_[a-z0-9]+_[a-z0-9]+)\.json$/;

/** What the model had. Version 4.4.0 also kept the whole chat, packed, as `transcript`. */
const BEFORE = '\n  "before": [';

interface FormerSummary {
  readonly summary: CompactionSnapshot;
  readonly left: Uint8Array | undefined;
}

export class FormerSummaries {
  private readonly folder: string;
  /** The files of each chat that is there. */
  private readonly files = new Map<string, Set<string>>();
  private readonly stored = new Set<string>();
  private readonly deletedChats = new Set<string>();
  private taken: Promise<void> | undefined;
  private problem: unknown;

  constructor(private readonly sink: EventSink, private readonly dataDir: string) {
    this.folder = join(dataDir, 'compaction-snapshots');
  }

  /** Resolves when all of them that can be read are in the database. The first call begins with it. */
  takeOver(): Promise<void> {
    this.taken ??= this.readAll();
    return this.taken;
  }

  /** For the user: why not all are in the database. */
  whyNotAll(): string | undefined {
    return this.problem === undefined
      ? undefined
      : withReason('The messages from before the chat was shortened could not be read', this.problem, this.dataDir);
  }

  /** The version before cannot come back any more. What could not be taken over stays, and so does what belongs to no chat. */
  async removeFiles(): Promise<void> {
    await this.takeOver();
    for (const name of this.stored) this.remove(name);
    try {
      rmdirSync(this.folder);
    } catch {
      // It is not there, or something is left in it.
    }
  }

  private names(): string[] {
    try {
      return readdirSync(this.folder).filter((name) => NAME.test(name)).sort();
    } catch {
      return [];
    }
  }

  private remove(name: string): void {
    rmSync(join(this.folder, name), { force: true });
  }

  private async readAll(): Promise<void> {
    const names = this.names();
    if (names.length === 0) return;
    // With a chat its files go as well, also those that are not read by then.
    this.sink.subscribe(({ event }) => {
      if (event.type !== 'session.deleted') return;
      this.deletedChats.add(event.sessionId);
      for (const name of this.files.get(event.sessionId) ?? []) this.remove(name);
      this.files.delete(event.sessionId);
    });
    for (const name of names) {
      await rest();
      if (this.sink.isClosed()) return;
      try {
        const former = await this.read(name);
        if (!former) continue;
        await rest();
        if (this.sink.isClosed()) return;
        this.add(name, former);
      } catch (err) {
        this.problem ??= err;
      }
    }
    if (this.problem !== undefined) {
      logProblem('The messages from before chats were shortened are taken over at the next start', this.problem, this.dataDir);
    }
  }

  /** Nothing when it is damaged. */
  private async read(name: string): Promise<FormerSummary | undefined> {
    const text = await readFile(join(this.folder, name), 'utf8');
    // In these files only what belongs to the outermost object begins a line with two spaces. The messages the model had are
    // not parsed: they can be many, and nothing else has its turn meanwhile.
    const begin = text.indexOf(BEFORE);
    const end = begin < 0 ? -1 : text.indexOf('\n  ]', begin);
    if (end < 0) return undefined;
    let read: CompactionSnapshot & { readonly before?: unknown; readonly transcript?: string | undefined };
    try {
      read = JSON.parse(`${text.slice(0, begin)}${BEFORE}${text.slice(end)}`) as typeof read;
    } catch {
      return undefined;
    }
    const { before: _none, transcript, ...summary } = read;
    if (summary.snapshotId !== NAME.exec(name)?.[1] || typeof summary.sessionId !== 'string' || typeof summary.timestamp !== 'number') return undefined;
    // One the agent made by itself took nothing away from the chat.
    const left = summary.trigger !== 'manual' ? undefined
      : transcript !== undefined ? new Uint8Array(Buffer.from(transcript, 'base64'))
        : await Bun.zstdCompress(`{"model":[${text.slice(begin + BEFORE.length, end)}]}`);
    return { summary, left };
  }

  private add(name: string, { summary, left }: FormerSummary): void {
    const { sessionId } = summary;
    if (this.deletedChats.has(sessionId)) {
      this.remove(name);
      return;
    }
    if (!this.sink.getSession(sessionId)) return;
    this.files.set(sessionId, (this.files.get(sessionId) ?? new Set()).add(name));
    this.sink.writeLarge(() => { addSummary(this.sink, summary, left && [left]); });
    this.stored.add(name);
  }
}
