export interface LineDiffRow {
  readonly kind: 'same' | 'add' | 'del';
  readonly leftLine?: number | undefined;
  readonly rightLine?: number | undefined;
  readonly text: string;
}

export interface LineDiffResult {
  readonly rows: readonly LineDiffRow[];
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
}

const MAX_LCS_CELLS = 400_000;

/**
 * Computes a deterministic line-by-line diff between two strings.
 * Uses exact LCS when within matrix bounds, falling back to anchored prefix/suffix diff on huge inputs.
 */
export function computeLineDiff(leftText: string, rightText: string): LineDiffResult {
  const left = leftText === '' ? [] : leftText.replace(/\r\n/g, '\n').split('\n');
  const right = rightText === '' ? [] : rightText.replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  const minLen = Math.min(left.length, right.length);
  while (prefix < minLen && left[prefix] === right[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rows: LineDiffRow[] = [];
  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: 'same', leftLine: i + 1, rightLine: i + 1, text: left[i]! });
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);
  let additions = 0;
  let deletions = 0;
  let truncated = false;

  if (midLeft.length * midRight.length > MAX_LCS_CELLS) {
    truncated = true;
    for (let i = 0; i < midLeft.length; i += 1) {
      rows.push({ kind: 'del', leftLine: prefix + i + 1, text: midLeft[i]! });
      deletions += 1;
    }
    for (let j = 0; j < midRight.length; j += 1) {
      rows.push({ kind: 'add', rightLine: prefix + j + 1, text: midRight[j]! });
      additions += 1;
    }
  } else {
    const m = midLeft.length;
    const n = midRight.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midLeft[i] === midRight[j]) {
          dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
        } else {
          const down = dp[(i + 1) * stride + j] ?? 0;
          const across = dp[i * stride + (j + 1)] ?? 0;
          dp[i * stride + j] = down >= across ? down : across;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        rows.push({
          kind: 'same',
          leftLine: prefix + i + 1,
          rightLine: prefix + j + 1,
          text: midLeft[i]!,
        });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
        rows.push({ kind: 'del', leftLine: prefix + i + 1, text: midLeft[i]! });
        deletions += 1;
        i += 1;
      } else {
        rows.push({ kind: 'add', rightLine: prefix + j + 1, text: midRight[j]! });
        additions += 1;
        j += 1;
      }
    }
    while (i < m) {
      rows.push({ kind: 'del', leftLine: prefix + i + 1, text: midLeft[i]! });
      deletions += 1;
      i += 1;
    }
    while (j < n) {
      rows.push({ kind: 'add', rightLine: prefix + j + 1, text: midRight[j]! });
      additions += 1;
      j += 1;
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const lIdx = left.length - suffix + s;
    const rIdx = right.length - suffix + s;
    rows.push({ kind: 'same', leftLine: lIdx + 1, rightLine: rIdx + 1, text: left[lIdx]! });
  }

  return { rows, additions, deletions, truncated };
}
