/**
 * What the helpers of a conversation have run. Muse doesn't report it, but keeps a record of each helper in
 * `subagent/<id>/session.jsonl`, beside the one of the conversation.
 */
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { GrowingRecord, writtenAt, type RanCommand } from '@goodvibes/driver-core';
import { TO_READ } from '@goodvibes/sandbox';
import { record, records, words, type Json } from './fields.ts';
import { argumentsOf, parsed, SHELLS } from './tool-calls.ts';

/** Helpers of helpers of helpers are looked at, no deeper. */
const MAX_DEPTH = 4;
/** One of these stands in every line that is worth reading. */
const MARKS = ['"tool_calls"', '"results"', '"workspace_root"'] as const;

class HelperRecord {
  private readonly file = new GrowingRecord();
  private readonly running = new Map<string, RanCommand>();
  private ended: RanCommand[] = [];
  /** Where the helper works. */
  private folder: string | undefined;

  async read(path: string): Promise<void> {
    const fd = openSync(path, TO_READ | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fstatSync(fd).isFile()) await this.file.read(fd, (line) => { this.take(line); });
    } finally {
      closeSync(fd);
    }
  }

  /** Gives each that has ended once, and one that still runs every time. */
  taken(): readonly RanCommand[] {
    const { ended } = this;
    this.ended = [];
    return [...ended, ...this.running.values()];
  }

  private take(line: Buffer): void {
    if (!MARKS.some((mark) => line.includes(mark))) return;
    const { recorded_at: at, payload } = parsed(line.toString('utf8'));
    const { event, record: about } = record(payload);
    this.folder = words(record(about)['workspace_root']) ?? this.folder;
    const { tool_calls: calls, results } = record(event);
    for (const call of records(calls)) {
      const { command, workdir }: Json = SHELLS.has(String(call['name'])) ? argumentsOf(call) : {};
      const text = words(command);
      const folder = words(workdir);
      if (!text) continue;
      this.running.set(String(call['call_id']), {
        text,
        folder: this.folder === undefined ? folder : resolve(this.folder, folder ?? '.'),
        // Muse counts microseconds.
        startedAt: Number(at) / 1_000 || 0,
        isDone: false,
      });
    }
    for (const { tool_call_id: id, text } of records(results)) {
      const command = this.running.get(String(id));
      if (command && this.running.delete(String(id))) this.ended.push({ ...command, isDone: parsed(String(text))['exit_code'] === 0 });
    }
  }
}

export class HelperCommands {
  private readonly helpers = new Map<string, HelperRecord>();
  /** What was run before this Muse was told of then. */
  private readonly begunAt = Date.now();
  private record: string | undefined;
  private reading: Promise<unknown> = Promise.resolve();

  /** `findRecord` gives the path of the conversation's own record. */
  constructor(private readonly findRecord: () => Promise<string | undefined>) {}

  /** What all of them have run since the last time: one that has ended can have started others. */
  read(): Promise<readonly RanCommand[]> {
    const read = this.reading.then(async () => {
      this.record ??= await this.findRecord();
      return this.record === undefined ? [] : this.readBelow(dirname(this.record), 1);
    });
    this.reading = read.catch(() => {});
    return read;
  }

  private async readBelow(folder: string, depth: number): Promise<readonly RanCommand[]> {
    const found: RanCommand[] = [];
    for (const { name } of await readdir(join(folder, 'subagent'), { withFileTypes: true }).catch(() => [])) {
      const own = join(folder, 'subagent', name);
      const path = join(own, 'session.jsonl');
      if ((await writtenAt(path) ?? 0) < this.begunAt) continue;
      const helper = this.helpers.get(path) ?? new HelperRecord();
      this.helpers.set(path, helper);
      try {
        await helper.read(path);
      } catch {
        // The others are read all the same.
      }
      found.push(...helper.taken().filter(({ startedAt }) => startedAt >= this.begunAt));
      if (depth < MAX_DEPTH) found.push(...await this.readBelow(own, depth + 1));
    }
    return found;
  }
}
