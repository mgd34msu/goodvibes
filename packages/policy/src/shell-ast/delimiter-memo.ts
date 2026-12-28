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

/** How many of them there are from each place on. By its code, as a character of a text that isn't plain ASCII takes six times as long. */
function countRemaining(input: string, close: string): Int32Array {
  const remaining = new Int32Array(input.length + 1);
  const code = close.charCodeAt(0);
  let count = 0;
  for (let at = input.length - 1; at >= 0; at -= 1) {
    if (input.charCodeAt(at) === code) count += 1;
    remaining[at] = count;
  }
  return remaining;
}

export const getCloseParensRemaining = (memo: ParenMemo): Int32Array => (memo.closeParensRemaining ??= countRemaining(memo.input, ')'));

export const getCloseBracketsRemaining = (memo: ParenMemo): Int32Array => (memo.closeBracketsRemaining ??= countRemaining(memo.input, ']'));

export const getCloseBracesRemaining = (memo: ParenMemo): Int32Array => (memo.closeBracesRemaining ??= countRemaining(memo.input, '}'));
