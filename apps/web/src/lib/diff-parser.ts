export interface ParsedDiffLine {
  readonly kind: 'hunk' | 'add' | 'del' | 'context' | 'meta';
  readonly text: string;
}

export interface ParsedDiffFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly ParsedDiffLine[];
}

/** Parse a unified git diff string into structured per-file sections with line counts. */
export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText.trim()) return [];
  const files: ParsedDiffFile[] = [];
  let currentPath = '';
  let currentLines: ParsedDiffLine[] = [];
  let additions = 0;
  let deletions = 0;

  const flush = (): void => {
    if (currentPath || currentLines.length > 0) {
      files.push({
        path: currentPath || 'Working tree changes',
        additions,
        deletions,
        lines: currentLines,
      });
    }
    currentPath = '';
    currentLines = [];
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
    if (rawLine.startsWith('+++ b/')) {
      currentPath = rawLine.slice(6);
      continue;
    }
    if (rawLine.startsWith('+++ ') || rawLine.startsWith('--- ') || rawLine.startsWith('index ') || rawLine.startsWith('new file') || rawLine.startsWith('deleted file')) {
      currentLines.push({ kind: 'meta', text: rawLine });
      continue;
    }
    if (rawLine.startsWith('@@')) {
      currentLines.push({ kind: 'hunk', text: rawLine });
    } else if (rawLine.startsWith('+')) {
      additions += 1;
      currentLines.push({ kind: 'add', text: rawLine });
    } else if (rawLine.startsWith('-')) {
      deletions += 1;
      currentLines.push({ kind: 'del', text: rawLine });
    } else {
      currentLines.push({ kind: 'context', text: rawLine });
    }
  }
  flush();
  return files;
}
