import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { launchDetachedCommand } from '@goodvibes/sandbox';
import { ensurePrivateStateDir, writePrivateTextAtomic } from '../private-state-file.ts';
import type { FullTable } from './cell-grid.ts';

/**
 * The whole of a table that has more columns than the terminal can hold: written to a temporary
 * Markdown file when its link is opened, and handed to whatever opens Markdown on this computer.
 */

let tablesDir: string | undefined;

/** Write the table's file, again if temporary space was cleared since, and return its path. */
export function writeFullTable(table: FullTable): string {
  tablesDir ??= mkdtempSync(join(tmpdir(), 'goodvibes-tables-'));
  ensurePrivateStateDir(tablesDir, 'tables');
  const path = join(tablesDir, `table-${table.id}.md`);
  writePrivateTextAtomic(path, `${redactLocalText(table.markdown)}\n`, 'full table');
  return path;
}

/** Whether a file opened here appears in front of the person: not over SSH, and not without a desktop. */
function hasDesktop(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env['SSH_CONNECTION'] || env['SSH_TTY'] || env['GOODVIBES_TEST_ISOLATED'] === '1') return false;
  return process.platform === 'darwin' || Boolean(env['WAYLAND_DISPLAY'] || env['DISPLAY']);
}

/** Open a file with the desktop's own app for it. False when there is none to open it with. */
export function openWithDesktop(path: string, cwd: string): boolean {
  if (!hasDesktop()) return false;
  try {
    launchDetachedCommand([process.platform === 'darwin' ? 'open' : 'xdg-open', path], { cwd });
    return true;
  } catch {
    return false;
  }
}
