export interface ParsedDiffLine {
  readonly kind: 'hunk' | 'add' | 'del' | 'context' | 'meta';
  readonly text: string;
}

export interface ParsedDiffHunk {
  readonly id: string;
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly ParsedDiffLine[];
  readonly patch: string;
}

export interface ParsedDiffFile {
  readonly path: string;
  /** Where a renamed file was before. */
  readonly oldPath?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly ParsedDiffLine[];
  readonly hunks: readonly ParsedDiffHunk[];
}

const QUOTED_NAME = /^"(?:[^"\\]|\\.)*"/;
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A name as Git writes it: in quotes, with bytes as `\303`, when it holds more than plain characters. */
function readGitName(written: string): string {
  // Behind a name with a space in it Git puts a tab.
  const field = written.replace(/\t$/, '');
  if (!QUOTED_NAME.test(field)) return field;
  const bytes: number[] = [];
  for (const piece of field.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []) {
    if (piece.length === 4 && /^\\[0-7]{3}$/.test(piece)) bytes.push(Number.parseInt(piece.slice(1), 8));
    else if (piece.startsWith('\\')) bytes.push(ESCAPES[piece[1]!] ?? piece.charCodeAt(1));
    else bytes.push(...new TextEncoder().encode(piece));
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

/** The file of a `diff --git a/… b/…` line. Files without changed text (binary, mode, empty) have no other line with it. */
function readFileOfHeader(line: string): string {
  const names = line.slice('diff --git '.length);
  const first = QUOTED_NAME.exec(names)?.[0];
  const second = first !== undefined
    ? names.slice(first.length + 1)
    // Both names are the same unless the file was renamed, and then lines of its own say so.
    : names.length % 2 === 1 && names.slice(2, (names.length - 1) / 2) === names.slice((names.length + 5) / 2)
      ? names.slice((names.length + 1) / 2)
      : /^.+? ("?b\/.+)$/.exec(names)?.[1] ?? names;
  return readGitName(second).replace(/^b\//, '');
}

/** Parse a unified git diff string into structured per-file sections and per-hunk patches. */
export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const files: ParsedDiffFile[] = [];
  let currentPath = '';
  let oldPath = '';
  /** In a merge conflict every line has two marks, and none of its parts can be staged or reverted alone. */
  let isConflict = false;
  let oldHeader = '';
  let newHeader = '';
  let currentLines: ParsedDiffLine[] = [];
  let currentHunks: ParsedDiffHunk[] = [];
  let activeHunkHeader = '';
  let activeHunkOldStart = 1;
  let activeHunkNewStart = 1;
  let activeHunkLines: ParsedDiffLine[] = [];
  let additions = 0;
  let deletions = 0;

  const flushHunk = (): void => {
    if (!activeHunkHeader) return;
    const targetPath = currentPath || 'file';
    const patchHeader = [
      oldHeader || `--- a/${targetPath}`,
      newHeader || `+++ b/${targetPath}`,
      activeHunkHeader,
      ...activeHunkLines.map((l) => l.text),
      '',
    ].join('\n');
    currentHunks.push({
      id: `${targetPath}::hunk-${currentHunks.length}`,
      header: activeHunkHeader,
      oldStart: activeHunkOldStart,
      newStart: activeHunkNewStart,
      lines: activeHunkLines,
      patch: patchHeader,
    });
    activeHunkHeader = '';
    activeHunkLines = [];
  };

  const flush = (): void => {
    flushHunk();
    if (currentPath || currentLines.length > 0) {
      files.push({
        path: currentPath || 'Working tree changes',
        ...(oldPath ? { oldPath } : {}),
        additions,
        deletions,
        lines: currentLines,
        hunks: currentHunks,
      });
    }
    currentPath = '';
    oldPath = '';
    isConflict = false;
    oldHeader = '';
    newHeader = '';
    currentLines = [];
    currentHunks = [];
    additions = 0;
    deletions = 0;
  };

  for (const rawLine of diffText.split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      flush();
      currentPath = readFileOfHeader(rawLine);
      continue;
    }
    if (rawLine.startsWith('diff --cc ') || rawLine.startsWith('diff --combined ')) {
      flush();
      currentPath = readGitName(rawLine.slice(rawLine.indexOf(' ', 'diff --'.length) + 1));
      isConflict = true;
      continue;
    }
    if (isConflict) {
      const marks = rawLine.slice(0, 2);
      const kind = rawLine.startsWith('@@@') ? 'hunk' : !/^[ +-]{2}/.test(marks) ? 'context' : marks.includes('+') ? 'add' : marks.includes('-') ? 'del' : 'context';
      // `--- a/x` and `+++ b/x` only name the file again.
      if (/^(?:---|\+\+\+) /.test(rawLine) && !currentLines.some((line) => line.kind === 'hunk')) continue;
      if (kind === 'add') additions += 1;
      if (kind === 'del') deletions += 1;
      currentLines.push({ kind, text: rawLine });
      continue;
    }
    if (!activeHunkHeader && rawLine.startsWith('--- ')) {
      oldHeader = rawLine;
      currentLines.push({ kind: 'meta', text: rawLine });
      continue;
    }
    if (!activeHunkHeader && rawLine.startsWith('+++ ')) {
      newHeader = rawLine;
      const name = readGitName(rawLine.slice(4));
      if (name.startsWith('b/')) currentPath = name.slice(2);
      else currentLines.push({ kind: 'meta', text: rawLine });
      continue;
    }
    if (!activeHunkHeader && rawLine.startsWith('rename from ')) oldPath = readGitName(rawLine.slice('rename from '.length));
    if (!activeHunkHeader && (rawLine.startsWith('rename to ') || rawLine.startsWith('copy to '))) {
      currentPath = readGitName(rawLine.slice(rawLine.indexOf(' to ') + 4));
    }
    if (!activeHunkHeader && (rawLine.startsWith('index ') || rawLine.startsWith('new file') || rawLine.startsWith('deleted file'))) {
      currentLines.push({ kind: 'meta', text: rawLine });
      continue;
    }
    if (rawLine.startsWith('@@')) {
      flushHunk();
      activeHunkHeader = rawLine;
      const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      activeHunkOldStart = hm ? Number.parseInt(hm[1]!, 10) : 1;
      activeHunkNewStart = hm ? Number.parseInt(hm[2]!, 10) : 1;
      currentLines.push({ kind: 'hunk', text: rawLine });
    } else if (rawLine.startsWith('+')) {
      additions += 1;
      const line: ParsedDiffLine = { kind: 'add', text: rawLine };
      currentLines.push(line);
      if (activeHunkHeader) activeHunkLines.push(line);
    } else if (rawLine.startsWith('-')) {
      deletions += 1;
      const line: ParsedDiffLine = { kind: 'del', text: rawLine };
      currentLines.push(line);
      if (activeHunkHeader) activeHunkLines.push(line);
    } else {
      const line: ParsedDiffLine = { kind: 'context', text: rawLine };
      currentLines.push(line);
      if (activeHunkHeader && (rawLine.startsWith(' ') || rawLine.startsWith('\\'))) {
        activeHunkLines.push(line);
      }
    }
  }
  flush();
  return files;
}
