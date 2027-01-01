/** The service goes on after an error that nobody in it has handled. Here it is written down, for the log and for Diagnostics. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import type { UnexpectedError } from '@goodvibes/contracts/unexpected-errors';
import { cleanForLog } from '@goodvibes/redaction';
import { writeFileAtomic } from '@goodvibes/sandbox';
import { z } from 'zod';

const FILE = 'unexpected-errors.json';
const FileSchema = z.object({
  /** An update may have repaired what went wrong before it. */
  version: z.string(),
  errors: z.array(z.object({
    message: z.string(), trace: z.string().optional(), count: z.number(), firstAt: z.number(), lastAt: z.number(),
  })),
});

/** Of errors that differ. The same one again only counts. */
const ERRORS_KEPT = 100;
const MESSAGE_CHARS = 2_000;
const TRACE_LINES = 12;

/** What this version has written down, also while the service doesn't run. The newest comes first. */
export function readUnexpectedErrors(dataDir: string, version: string): UnexpectedError[] {
  try {
    const kept = FileSchema.safeParse(JSON.parse(readFileSync(join(dataDir, FILE), 'utf8')));
    return kept.success && kept.data.version === version ? kept.data.errors : [];
  } catch {
    return [];
  }
}

function asText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { message, name, cause } = err;
  return `${message || name}${cause instanceof Error && !message.includes(cause.message) ? ` (${cause.message})` : ''}`;
}

const traceOf = (err: unknown): string | undefined =>
  (err instanceof Error ? err.stack?.split('\n').filter((line) => /^\s*at /.test(line)).slice(0, TRACE_LINES).map((line) => line.trim()).join('\n') : '') || undefined;

/** Two errors are the same when they came the same way and say the same, apart from numbers and ids. */
const keyOf = ({ message, trace }: Pick<UnexpectedError, 'message' | 'trace'>): string =>
  `${message.replace(/[\da-f-]*\d[\da-f-]*/gi, '#')}\n${trace}`;

/** 1 to 10, then 20, 30 and so on to 100, then 200: one that comes all the time fills neither the log nor the disk. */
const isSaid = (count: number): boolean => count % 10 ** Math.floor(Math.log10(count)) === 0;

export class UnexpectedErrors {
  /** The newest comes last. */
  private readonly kept: Map<string, UnexpectedError>;
  private isUnwritten = false;

  constructor(private readonly dataDir: string, private readonly version: string, private readonly onChange: () => void) {
    this.kept = new Map(readUnexpectedErrors(dataDir, version).reverse().map((error) => [keyOf(error), error]));
  }

  /** The newest comes first. */
  list(): UnexpectedError[] {
    return [...this.kept.values()].reverse();
  }

  note(err: unknown): void {
    const message = firstChars(cleanForLog(asText(err)), MESSAGE_CHARS);
    const trace = traceOf(err);
    const found = { message, ...(trace === undefined ? {} : { trace: cleanForLog(trace) }) };
    const key = keyOf(found);
    const before = this.kept.get(key);
    const count = (before?.count ?? 0) + 1;
    const now = Date.now();
    this.kept.delete(key);
    this.kept.set(key, { ...found, count, firstAt: before?.firstAt ?? now, lastAt: now });
    const [oldest] = this.kept.keys();
    if (this.kept.size > ERRORS_KEPT && oldest !== undefined) this.kept.delete(oldest);
    this.isUnwritten = true;
    if (!isSaid(count)) return;
    if (count === 1) console.error('[goodvibes-daemon] An error that nothing was ready for. GoodVibes goes on after it:', err);
    else console.error(`[goodvibes-daemon] The same error came again, ${count} times by now. GoodVibes goes on after it: ${message}`);
    this.write();
    this.onChange();
  }

  /** What could not be written by now, or only counts, is written before the service ends. */
  close(): void {
    if (this.isUnwritten) this.write();
  }

  private write(): void {
    try {
      writeFileAtomic(join(this.dataDir, FILE), JSON.stringify({ version: this.version, errors: this.list() }, null, 2));
      this.isUnwritten = false;
    } catch {
      // It stands in the log, and on a full disk there is no room for more.
    }
  }
}
