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
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly ParsedDiffLine[];
  readonly hunks: readonly ParsedDiffHunk[];
}

/** Parse a unified git diff string into structured per-file sections and per-hunk patches. */
export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const files: ParsedDiffFile[] = [];
  let currentPath = '';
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
        additions,
        deletions,
        lines: currentLines,
        hunks: currentHunks,
      });
    }
    currentPath = '';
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
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      currentPath = m?.[2] ?? rawLine.slice(11);
      continue;
    }
    if (!activeHunkHeader && rawLine.startsWith('--- ')) {
      oldHeader = rawLine;
      currentLines.push({ kind: 'meta', text: rawLine });
      continue;
    }
    if (!activeHunkHeader && rawLine.startsWith('+++ ')) {
      newHeader = rawLine;
      if (rawLine.startsWith('+++ b/')) currentPath = rawLine.slice(6);
      else currentLines.push({ kind: 'meta', text: rawLine });
      continue;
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
