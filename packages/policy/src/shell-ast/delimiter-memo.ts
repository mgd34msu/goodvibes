/**
 * Shared memoization cache, scan-depth guard, and close-delimiter suffix counters
 * for POSIX shell delimiter scanning.
 */
import type { HeredocEnd, HeredocLines } from './here-documents.ts';

export const MAX_PAREN_SCAN_DEPTH = 32;
export const MAX_PAREN_MEMO_ENTRIES = 16;
/** Together, unless the last one alone has more. What is known of a text takes a dozen times as much memory as the text. */
const MAX_PAREN_MEMO_CHARS = 4 * 1024 * 1024;

export interface ParenMemo {
  readonly input: string;
  readonly arithCloseMemo: Map<number, number>;
  readonly balancedCloseMemo: Map<number, number>;
  readonly paramCloseMemo: Map<number, number>;
  readonly arraySubscriptCloseMemo: Map<number, number>;
  readonly extglobCloseMemo: Map<number, number>;
  closeParensRemaining: Int32Array | null;
  closeBracketsRemaining: Int32Array | null;
  closeBracesRemaining: Int32Array | null;
  arithScanSteps: number;
  arithScanBudgetExceeded: boolean;
  balancedScanSteps: number;
  balancedScanBudgetExceeded: boolean;
  bracketScanSteps: number;
  bracketScanBudgetExceeded: boolean;
  paramScanSteps: number;
  paramScanBudgetExceeded: boolean;
  depthLimitExceeded: boolean;
  /** One of its here-documents or arrays ends elsewhere in bash, or a here-document may do so in ksh alone. */
  endsOtherwise: 'in bash' | 'in ksh' | undefined;
  /** Where other shells end one within a line, while it is read as they do. */
  readonly ends: Set<number>;
  /** For each kind of here-document the last search for its end: where it began, and what was found. */
  readonly heredocEnds: Map<string, { readonly from: number; readonly end: HeredocEnd }>;
  readonly heredocLines: Map<string, HeredocLines>;
  /** How many characters were read for that. */
  heredocSteps: number;
  pins: number;
}


let parenMemoCache = new Map<string, ParenMemo>();
let parenScanDepth = 0;

/** Nothing that is known already is asked in `run`, and nothing of it is known afterwards. */
export function withOwnParenMemos<T>(run: () => T): T {
  const before = parenMemoCache;
  parenMemoCache = new Map();
  try {
    return run();
  } finally {
    parenMemoCache = before;
  }
}

export function isParenScanDepthExceeded(): boolean {
  return parenScanDepth >= MAX_PAREN_SCAN_DEPTH;
}

export function enterParenScan(): void {
  parenScanDepth += 1;
}

export function leaveParenScan(): void {
  parenScanDepth -= 1;
}


function evictUnpinnedParenMemos(): void {
  let chars = 0;
  for (const { length } of parenMemoCache.keys()) chars += length;
  let left = parenMemoCache.size;
  for (const [key, entry] of parenMemoCache) {
    left -= 1;
    const isTooMuch = parenMemoCache.size > MAX_PAREN_MEMO_ENTRIES || (chars > MAX_PAREN_MEMO_CHARS && left > 0);
    if (!isTooMuch) break;
    if (entry.pins > 0) continue;
    parenMemoCache.delete(key);
    chars -= key.length;
  }
}

export function getParenMemo(input: string): ParenMemo {
  const existing = parenMemoCache.get(input);
  if (existing !== undefined) {
    // Refresh LRU position
    parenMemoCache.delete(input);
    parenMemoCache.set(input, existing);
    return existing;
  }
  const created: ParenMemo = {
    input,
    arithCloseMemo: new Map<number, number>(),
    balancedCloseMemo: new Map<number, number>(),
    paramCloseMemo: new Map<number, number>(),
    arraySubscriptCloseMemo: new Map<number, number>(),
    extglobCloseMemo: new Map<number, number>(),
    closeParensRemaining: null,
    closeBracketsRemaining: null,
    closeBracesRemaining: null,
    arithScanSteps: 0,
    arithScanBudgetExceeded: false,
    balancedScanSteps: 0,
    balancedScanBudgetExceeded: false,
    bracketScanSteps: 0,
    bracketScanBudgetExceeded: false,
    paramScanSteps: 0,
    paramScanBudgetExceeded: false,
    depthLimitExceeded: false,
    endsOtherwise: undefined,
    ends: new Set<number>(),
    heredocEnds: new Map(),
    heredocLines: new Map(),
    heredocSteps: 0,
    pins: 0,
  };
  parenMemoCache.set(input, created);
  evictUnpinnedParenMemos();
  return created;
}

export function pinParenMemo(input: string): ParenMemo {
  const memo = getParenMemo(input);
  memo.pins += 1;
  return memo;
}

export function unpinParenMemo(memo: ParenMemo): void {
  if (memo.pins > 0) memo.pins -= 1;
  if (memo.pins === 0 && (memo.input.length > 4096 || parenMemoCache.size > MAX_PAREN_MEMO_ENTRIES)) {
    parenMemoCache.delete(memo.input);
  }
}

export function memoHasBudgetExceeded(memo: ParenMemo): boolean {
  return (
    memo.arithScanBudgetExceeded
    || memo.balancedScanBudgetExceeded
    || memo.bracketScanBudgetExceeded
    || memo.paramScanBudgetExceeded
    || memo.depthLimitExceeded
  );
}

export function getCloseParensRemaining(memo: ParenMemo): Int32Array {
  if (memo.closeParensRemaining !== null) return memo.closeParensRemaining;
  const input = memo.input;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === ')') count += 1;
    arr[idx] = count;
  }
  memo.closeParensRemaining = arr;
  return arr;
}

export function getCloseBracketsRemaining(memo: ParenMemo): Int32Array {
  if (memo.closeBracketsRemaining !== null) return memo.closeBracketsRemaining;
  const input = memo.input;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === ']') count += 1;
    arr[idx] = count;
  }
  memo.closeBracketsRemaining = arr;
  return arr;
}

export function getCloseBracesRemaining(memo: ParenMemo): Int32Array {
  if (memo.closeBracesRemaining !== null) return memo.closeBracesRemaining;
  const input = memo.input;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === '}') count += 1;
    arr[idx] = count;
  }
  memo.closeBracesRemaining = arr;
  return arr;
}
