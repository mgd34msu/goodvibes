import type { PluginLog, PluginLogLine } from '@goodvibes/contracts';

/** Of each plugin, so that one that writes a lot takes nothing away from the others. */
const LINES_KEPT = 200;
const LONGEST_TEXT = 8_192;

function cut(text: string): string {
  return text.length <= LONGEST_TEXT ? text : `${text.slice(0, LONGEST_TEXT)}… (${text.length - LONGEST_TEXT} more characters)`;
}

export class PluginLogs {
  private readonly logs = new Map<string, { readonly lines: PluginLogLine[]; dropped: number }>();
  /** The plugins whose log was read after `onNewLine` was last called for them. */
  private readonly read = new Set<string>();

  /**
   * `onNewLine` is called for the first line after somebody read the log, and not again before it is read again:
   * a screen that shows a log stays current, and a plugin nobody looks at costs nothing, however much it writes.
   */
  constructor(private readonly onNewLine?: ((pluginId: string) => void) | undefined) {}

  add(pluginId: string, level: string, message: string): void {
    let log = this.logs.get(pluginId);
    if (!log) {
      log = { lines: [], dropped: 0 };
      this.logs.set(pluginId, log);
    }
    log.lines.push({ level: cut(level), message: cut(message), timestamp: Date.now() });
    if (log.lines.length > LINES_KEPT) {
      log.lines.shift();
      log.dropped += 1;
    }
    if (!this.read.delete(pluginId)) return;
    try {
      this.onNewLine?.(pluginId);
    } catch {
      // A screen that can't be told must not stop the plugin.
    }
  }

  of(pluginId: string): PluginLog {
    this.read.add(pluginId);
    const log = this.logs.get(pluginId);
    return { lines: [...(log?.lines ?? [])], dropped: log?.dropped ?? 0 };
  }
}
