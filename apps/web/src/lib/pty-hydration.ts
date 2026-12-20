export interface PendingPtyChunk {
  readonly chunk: string;
  readonly offset?: number | undefined;
}

export interface PtyWriteTarget {
  reset(): void;
  write(data: string, callback?: () => void): void;
}

const TERMINAL_DEVICE_QUERY_RE = new RegExp(
  [
    // Primary / Secondary / Tertiary Device Attributes (DA1/DA2/DA3)
    '(?:\\u001b\\[|\\u009b)[>=]?[0-9;]*c',
    // Legacy 7-bit DECID
    '\\u001bZ',
    // Device Status Report / Cursor Position Report (DSR/CPR)
    '(?:\\u001b\\[|\\u009b)\\??[0-9;]*n',
    // Request Mode (DECRQM)
    '(?:\\u001b\\[|\\u009b)\\??[0-9;]*\\$p',
    // XTVERSION query
    '(?:\\u001b\\[|\\u009b)>[0-9;]*q',
    // Kitty keyboard protocol query
    '(?:\\u001b\\[|\\u009b)\\?u',
    // XTWINOPS terminal report queries
    '(?:\\u001b\\[|\\u009b)(?:11|13|14|15|16|18|19|20|21)(?:;[0-9]*)?t',
    // Request Terminal Parameters (DECREQTPARM)
    '(?:\\u001b\\[|\\u009b)[01]?x',
    // OSC palette / dynamic color queries (OSC 4, 10..19 with '?')
    // Exclude 8-bit C1 control introducers (\u009d, \u0090) alongside BEL/ESC/ST to prevent
    // quadratic backtracking on repeated unterminated C1 sequences.
    '(?:\\u001b\\]|\\u009d)(?:4|1[0-9]);[^\\u0007\\u001b\\u009c\\u009d\\u0090]*\\?(?:\\u0007|\\u001b\\\\|\\u009c)',
    // DCS DECRQSS / XTGETTCAP queries
    '(?:\\u001bP|\\u0090)[$+][qQ][^\\u001b\\u009c\\u0090\\u009d]*(?:\\u001b\\\\|\\u009c)',
  ].join('|'),
  'g',
);

/**
 * Strip terminal device/status query escape sequences (DA, DSR/CPR, DECRQM, XTVERSION,
 * XTWINOPS, OSC color queries, DCS DECRQSS/XTGETTCAP) from historical PTY buffer replays
 * so replaying scrollback into xterm.js cannot trigger synthetic replies into live PTY stdin.
 */
export function stripTerminalDeviceQueries(data: string): string {
  if (!data) return data;
  return data.replace(TERMINAL_DEVICE_QUERY_RE, '');
}

/**
 * Pure, testable PTY buffer hydration & offset deduplication engine used by `XtermTerminal`.
 * - Strips terminal device-query sequences from the historical `buffer` snapshot before `write()`.
 * - Writes the hydrated `buffer` snapshot after `reset()`.
 * - For queued chunks WITH `offset`, deduplicates any prefix already covered by `totalChars` / `lastWrittenOffset`.
 * - For queued chunks WITHOUT `offset`, preserves and writes them instead of dropping them.
 */
export class PtyStreamWriter {
  private lastWrittenOffset = 0;

  constructor(private readonly target: PtyWriteTarget) {}

  getLastWrittenOffset(): number {
    return this.lastWrittenOffset;
  }

  writeChunk(item: PendingPtyChunk): void {
    if (!item.chunk) return;
    if (item.offset !== undefined) {
      const startOffset = item.offset - item.chunk.length;
      if (item.offset <= this.lastWrittenOffset) return;
      const sliceStart = Math.max(0, this.lastWrittenOffset - startOffset);
      const tail = sliceStart > 0 ? item.chunk.slice(sliceStart) : item.chunk;
      if (tail) this.target.write(tail);
      this.lastWrittenOffset = item.offset;
    } else {
      this.target.write(item.chunk);
    }
  }

  hydrate(
    buffer: string,
    totalChars: number | undefined,
    pendingChunks: readonly PendingPtyChunk[],
    onBufferReplayed?: () => void,
  ): void {
    this.lastWrittenOffset = typeof totalChars === 'number' ? totalChars : buffer.length;
    const safeBuffer = stripTerminalDeviceQueries(buffer);
    this.target.reset();
    if (safeBuffer) {
      if (onBufferReplayed) {
        this.target.write(safeBuffer, onBufferReplayed);
      } else {
        this.target.write(safeBuffer);
      }
    } else if (onBufferReplayed) {
      onBufferReplayed();
    }
    for (const item of pendingChunks) {
      this.writeChunk(item);
    }
  }
}
