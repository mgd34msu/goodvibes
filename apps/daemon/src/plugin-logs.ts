import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { firstChars, type PluginLog, type PluginLogLine } from '@goodvibes/contracts';
import { ensurePrivateDir } from '@goodvibes/sandbox';
import { pluginLogFile } from '@goodvibes/tools-core';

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
}

function cut(text: string): string {
  return text.length <= LONGEST_TEXT ? text : `${firstChars(text, LONGEST_TEXT)}… (${text.length - LONGEST_TEXT} more characters)`;
}

function asRow(value: PluginLogLine | Pick<PluginLog, 'dropped'>): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * The last lines of each plugin's log. Each is written to the plugin's file at once, so that those before a
 * crash of the service are there afterwards.
 */
export class PluginLogs {
  private readonly logs = new Map<string, KeptLog>();
  /** The plugins whose log was read after `onNewLine` was last called for them. */
  private readonly read = new Set<string>();
  private isProblemTold = false;

  /**
   * `onNewLine` is called for the first line after somebody read the log, and not again before it is read again:
   * a screen that shows a log stays current, and a plugin nobody looks at costs little, however much it writes.
   */
  constructor(private readonly dataDir: string, private readonly onNewLine?: ((pluginId: string) => void) | undefined) {}

  add(pluginId: string, level: string, message: string): void {
    const log = this.logOf(pluginId);
    const line: PluginLogLine = { level: cut(level), message: cut(message), timestamp: Date.now() };
    log.lines.push(line);
    if (log.lines.length > LINES_KEPT) {
      log.lines.shift();
      log.dropped += 1;
    }
    this.store(pluginId, log, line);
    if (!this.read.delete(pluginId)) return;
    try {
      this.onNewLine?.(pluginId);
    } catch {
      // A screen that can't be told must not stop the plugin.
    }
  }

  of(pluginId: string): PluginLog {
    this.read.add(pluginId);
    const { lines, dropped } = this.logOf(pluginId);
    return { lines: [...lines], dropped };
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

  /** Writes the line that was just added. */
  private store(pluginId: string, log: KeptLog, line: PluginLogLine): void {
    const file = pluginLogFile(this.dataDir, pluginId);
    const row = asRow(line);
    try {
      if (log.fileLines === 0) ensurePrivateDir(dirname(file));
      if (log.fileLines < 2 * LINES_KEPT && log.fileBytes + Buffer.byteLength(row) <= 2 * BYTES_KEPT) {
        appendFileSync(file, row, { mode: 0o600 });
        log.fileLines += 1;
        log.fileBytes += Buffer.byteLength(row);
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
    console.warn(`[goodvibes-daemon] The log of the plugin "${pluginId}" is not kept for the next start: ${err instanceof Error ? err.message : String(err)}`);
  }
}
