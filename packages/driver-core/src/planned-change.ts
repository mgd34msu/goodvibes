/** What a call of a program would change in files, worked out before it runs, for the card that asks the user about it. */
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { diffOutput, diffText, type ToolOutput } from '@goodvibes/contracts';
import { isGoodVibesDatabaseFile, TO_READ } from '@goodvibes/sandbox';
import { displayPath } from './tool-display.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** An agent may leave out the carriage returns of a file that has them. */
export const withPlainLineEnds = (text: string): string => text.replaceAll('\r\n', '\n');

/** What a file holds now. Nothing for one that isn't there, isn't a file or is too large to be compared. */
export function textOfFile(path: string): string | undefined {
  if (isGoodVibesDatabaseFile(path)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, TO_READ);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? withPlainLineEnds(readFileSync(fd, 'utf8')) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface PlannedEdit {
  readonly path: string;
  /** The text that goes. Without it, all that the file holds. */
  readonly before?: string | undefined;
  readonly after: string;
  readonly isEverywhere?: boolean | undefined;
}

/** What a file holds after the edits. Nothing when it isn't known where in it one of them goes. */
function afterEdits(text: string | undefined, edits: readonly PlannedEdit[]): string | undefined {
  let now = text;
  for (const { before, after, isEverywhere } of edits) {
    const [old, put] = [before === undefined ? undefined : withPlainLineEnds(before), withPlainLineEnds(after)];
    if (old === undefined || (old === '' && !now)) now = put;
    else if (old === '' || !now?.includes(old)) return undefined;
    else now = isEverywhere ? now.replaceAll(old, () => put) : now.replace(old, () => put);
  }
  return now;
}

/** The changed lines, with their numbers where the file shows them. */
export function plannedChange(edits: readonly PlannedEdit[], cwd: string): ToolOutput | undefined {
  return diffOutput([...new Set(edits.map(({ path }) => path))].map((path) => {
    const ofFile = edits.filter((edit) => edit.path === path);
    const text = textOfFile(resolve(cwd, path));
    const now = afterEdits(text, ofFile);
    return {
      path: displayPath(path, cwd),
      hunks: now === undefined
        ? ofFile.map(({ before = '', after }) => diffText(withPlainLineEnds(before), withPlainLineEnds(after), 0)).join('\n')
        : diffText(text ?? '', now),
    };
  }));
}
