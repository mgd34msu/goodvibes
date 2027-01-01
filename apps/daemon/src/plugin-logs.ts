import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { firstChars, pluginLogName, type PluginLog, type PluginLogLine } from '@goodvibes/contracts';
import { ensurePrivateDir } from '@goodvibes/sandbox';
import { pluginLogFile, type InstalledBundleReceipt } from '@goodvibes/tools-core';
import { logProblem } from './log-problem.ts';

/** Of each plugin, so that one that writes a lot takes nothing away from the others. */
const LINES_KEPT = 200;
const LONGEST_TEXT = 8_192;
/** Of each plugin on disk. A file grows to twice as many lines or bytes before the older ones are taken out of it. */
const BYTES_KEPT = 256 * 1024;

interface KeptLog {
  readonly lines: PluginLogLine[];
  dropped: number;
  /** What is in its file. */
  fileLines: number;
  fileBytes: number;
  /** What came after the last line that was written, as it came. The next turn of the service takes it all at once. */
  waiting?: NewLine[] | undefined;
}

interface NewLine extends PluginLogLine {
  /** How many characters of it didn't come, because it is very long. */
  readonly leftOut: number;
}

function cut(text: string, leftOut = 0): string {
  return text.length <= LONGEST_TEXT ? text : `${firstChars(text, LONGEST_TEXT)}… (${text.length - LONGEST_TEXT + leftOut} more characters)`;
}

/** Up to 4.7.1 the log of a pack was kept under its bare ID. It stays the log of a plugin that has the same. */
export function keepLogsOfPacks(dataDir: string, installed: readonly Pick<InstalledBundleReceipt, 'id' | 'kind'>[]): void {
  for (const { id, kind } of installed) {
    if (kind === 'plugin' || installed.some((other) => other.kind === 'plugin' && other.id === id)) continue;
    const earlier = pluginLogFile(dataDir, id);
    const own = pluginLogFile(dataDir, pluginLogName(id, kind));
    try {
      if (existsSync(earlier) && !existsSync(own)) renameSync(earlier, own);
    } catch (err) {
      logProblem(`The earlier log of "${id}" can't be read`, err, dataDir);
    }
  }
}

function asRow(value: PluginLogLine | Pick<PluginLog, 'dropped'>): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * The last lines of each log, of a plugin or a pack, by the name that `pluginLogName` gives. They are written to its
 * file at once, so that those before a crash of the service are there afterwards. Of the many that come in one turn of
 * the service, only the first is written alone, and those that would be left out again anyway cost nothing but their number.
 */
export class PluginLogs {
  private readonly logs = new Map<string, KeptLog>();
  /** The plugins whose log was read after `onNewLine` was last called for them. */
  private readonly read = new Set<string>();
  private isProblemTold = false;

  /**
   * `clean` takes keys and passwords out of a line that is kept. `onNewLine` is called for the first line after somebody
   * read the log, and not again before it is read again: a screen that shows a log stays current, and a plugin nobody
   * looks at costs little, however much it writes.
   */
  constructor(
    private readonly dataDir: string,
    private readonly clean: (text: string) => string,
    private readonly onNewLine?: ((pluginId: string) => void) | undefined,
  ) {}

  add(pluginId: string, level: string, message: string, leftOut = 0): void {
    const log = this.logOf(pluginId);
    const line: NewLine = { level, message, timestamp: Date.now(), leftOut };
    if (log.waiting) {
      log.waiting.push(line);
      if (log.waiting.length > LINES_KEPT) {
        log.waiting.shift();
        log.dropped += 1;
      }
      return;
    }
    log.waiting = [];
    setImmediate(() => {
      this.takeWaiting(pluginId, log);
      log.waiting = undefined;
    });
    this.take(pluginId, log, [line]);
  }

  of(pluginId: string): PluginLog {
    const log = this.logOf(pluginId);
    this.takeWaiting(pluginId, log);
    this.read.add(pluginId);
    return { lines: [...log.lines], dropped: log.dropped };
  }

  private takeWaiting(pluginId: string, log: KeptLog): void {
    // It can have been removed in between.
    if (!log.waiting?.length || this.logs.get(pluginId) !== log) return;
    this.take(pluginId, log, log.waiting.splice(0));
  }

  private take(pluginId: string, log: KeptLog, lines: readonly NewLine[]): void {
    const fresh = lines.map(({ level, message, timestamp, leftOut }) => ({ level: cut(level), message: cut(this.clean(message), leftOut), timestamp }));
    log.lines.push(...fresh);
    log.dropped += log.lines.splice(0, Math.max(0, log.lines.length - LINES_KEPT)).length;
    this.store(pluginId, log, fresh);
    if (!this.read.delete(pluginId)) return;
    try {
      this.onNewLine?.(pluginId);
    } catch {
      // A screen that can't be told must not stop the plugin.
    }
  }

  clear(pluginId: string): void {
    this.logs.delete(pluginId);
    rmSync(pluginLogFile(this.dataDir, pluginId), { force: true });
  }

  private logOf(pluginId: string): KeptLog {
    let log = this.logs.get(pluginId);
    if (!log) {
      log = this.readFile(pluginId);
      this.logs.set(pluginId, log);
    }
    return log;
  }

  private readFile(pluginId: string): KeptLog {
    let text = '';
    try {
      text = readFileSync(pluginLogFile(this.dataDir, pluginId), 'utf8');
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) this.tell(pluginId, err);
    }
    const lines: PluginLogLine[] = [];
    let dropped = 0;
    for (const row of text.split('\n')) {
      try {
        const { level, message, timestamp, ...rest } = JSON.parse(row) as Partial<PluginLogLine & Pick<PluginLog, 'dropped'>>;
        if (typeof rest.dropped === 'number') dropped = rest.dropped;
        else if (typeof level === 'string' && typeof message === 'string' && typeof timestamp === 'number') lines.push({ level, message, timestamp });
      } catch {
        // The end of the file, or a line that was not written to its end.
      }
    }
    // Nothing goes behind half a line: the file is written anew with the next one.
    const fileLines = text === '' || text.endsWith('\n') ? lines.length : Number.POSITIVE_INFINITY;
    dropped += lines.splice(0, Math.max(0, lines.length - LINES_KEPT)).length;
    return { lines, dropped, fileLines, fileBytes: Buffer.byteLength(text) };
  }

  /** Writes the lines that were just added. When they are all there is, how many are left out is written with them. */
  private store(pluginId: string, log: KeptLog, fresh: readonly PluginLogLine[]): void {
    const file = pluginLogFile(this.dataDir, pluginId);
    const added = fresh.map(asRow).join('');
    const addedBytes = Buffer.byteLength(added);
    try {
      if (log.fileLines === 0) ensurePrivateDir(dirname(file));
      if (fresh.length < LINES_KEPT && log.fileLines + fresh.length <= 2 * LINES_KEPT && log.fileBytes + addedBytes <= 2 * BYTES_KEPT) {
        appendFileSync(file, added, { mode: 0o600 });
        log.fileLines += fresh.length;
        log.fileBytes += addedBytes;
        return;
      }
      const rows: string[] = [];
      let bytes = 0;
      for (const kept of log.lines.toReversed()) {
        const older = asRow(kept);
        bytes += Buffer.byteLength(older);
        if (rows.length > 0 && bytes > BYTES_KEPT) break;
        rows.unshift(older);
      }
      const text = asRow({ dropped: log.dropped + log.lines.length - rows.length }) + rows.join('');
      writeFileSync(`${file}.new`, text, { mode: 0o600 });
      renameSync(`${file}.new`, file);
      log.fileLines = rows.length;
      log.fileBytes = Buffer.byteLength(text);
    } catch (err) {
      this.tell(pluginId, err);
    }
  }

  private tell(pluginId: string, err: unknown): void {
    if (this.isProblemTold) return;
    this.isProblemTold = true;
    logProblem(`The log of the plugin "${pluginId}" is not kept for the next start`, err, this.dataDir);
  }
}
