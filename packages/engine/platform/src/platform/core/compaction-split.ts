import type { ProviderMessage } from '../providers/interface.js';
import { estimateTokens } from './compaction-types.js';
import { extractText } from './compaction-sections.js';

export interface CumulativeTrackedFiles {
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
}

export interface SplitTurnPartition {
  readonly historyMessages: readonly ProviderMessage[];
  readonly turnPrefixMessages: readonly ProviderMessage[];
  readonly keptTailMessages: readonly ProviderMessage[];
  readonly wasSplit: boolean;
}

const READ_TOOLS = new Set(['read', 'inspect', 'find', 'analyze', 'repo_map']);
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'notebook_edit']);

function collectPathsFromArgs(args: Record<string, unknown>, out: Set<string>): void {
  for (const key of ['path', 'file', 'filePath', 'file_path', 'target', 'targetPath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) out.add(val.trim());
  }
  for (const listKey of ['files', 'edits', 'paths']) {
    const list = args[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim().length > 0) {
        out.add(item.trim());
      } else if (item && typeof item === 'object') {
        collectPathsFromArgs(item as Record<string, unknown>, out);
      }
    }
  }
}

function parseTrackedFilesFromHandoff(text: string, readSet: Set<string>, modSet: Set<string>): void {
  const sectionIdx = text.indexOf('## Tracked Files');
  if (sectionIdx < 0) return;
  const slice = text.slice(sectionIdx);
  const nextHeading = slice.indexOf('\n## ', 4);
  const block = nextHeading > 0 ? slice.slice(0, nextHeading) : slice;
  let mode: 'none' | 'read' | 'mod' = 'none';
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('Modified:') || line.startsWith('### Modified')) {
      mode = 'mod';
      continue;
    }
    if (line.startsWith('Read:') || line.startsWith('### Read')) {
      mode = 'read';
      continue;
    }
    if (line.startsWith('- ')) {
      const file = line.slice(2).trim();
      if (!file) continue;
      if (mode === 'mod') modSet.add(file);
      else if (mode === 'read') readSet.add(file);
    }
  }
}

/**
 * Extract cumulative read and modified file paths across all messages, prior
 * compaction handoff blocks, and any explicitly supplied tracker state.
 */
export function extractCumulativeTrackedFiles(
  messages: readonly ProviderMessage[],
  prior?: CumulativeTrackedFiles | undefined,
): CumulativeTrackedFiles {
  const readSet = new Set<string>(prior?.readFiles ?? []);
  const modSet = new Set<string>(prior?.modifiedFiles ?? []);

  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = extractText(msg.content);
      if (text.includes('## Tracked Files')) {
        parseTrackedFilesFromHandoff(text, readSet, modSet);
      }
    } else if (msg.role === 'assistant' && msg.toolCalls?.length) {
      for (const tc of msg.toolCalls) {
        const lower = tc.name.toLowerCase();
        if (WRITE_TOOLS.has(lower)) {
          collectPathsFromArgs(tc.arguments, modSet);
        } else if (READ_TOOLS.has(lower)) {
          collectPathsFromArgs(tc.arguments, readSet);
        }
      }
    }
  }

  // Keep modified files separate from read-only files for clarity.
  for (const mod of modSet) readSet.delete(mod);

  return {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modSet].sort(),
  };
}

/** Format a compact markdown section for cumulative tracked files, or null if empty. */
export function formatTrackedFilesSection(files: CumulativeTrackedFiles): string | null {
  if (files.readFiles.length === 0 && files.modifiedFiles.length === 0) return null;
  const lines: string[] = [];
  if (files.modifiedFiles.length > 0) {
    lines.push('Modified:');
    for (const f of files.modifiedFiles.slice(0, 60)) lines.push(`- ${f}`);
  }
  if (files.readFiles.length > 0) {
    lines.push('Read:');
    for (const f of files.readFiles.slice(0, 60)) lines.push(`- ${f}`);
  }
  return lines.join('\n');
}

function estimateMsgTokens(msg: ProviderMessage): number {
  const text = extractText(msg.content);
  const toolsChars = msg.role === 'assistant' && msg.toolCalls ? JSON.stringify(msg.toolCalls).length : 0;
  return Math.max(4, estimateTokens(text) + Math.ceil(toolsChars / 4));
}

/**
 * True when any `role: 'tool'` message in `slice` lacks a preceding
 * `role: 'assistant'` message in `slice` declaring its `callId` in `toolCalls`.
 */
export function hasOrphanToolResult(slice: readonly ProviderMessage[]): boolean {
  const declaredCallIds = new Set<string>();
  for (const msg of slice) {
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      for (const tc of msg.toolCalls) declaredCallIds.add(tc.id);
    } else if (msg.role === 'tool') {
      if (!declaredCallIds.has(msg.callId)) return true;
    }
  }
  return false;
}

/**
 * Trim oldest atomic message units from the front of `keptTail` until
 * `[...summaryMessages, ...(assistant bridge if needed), ...tail]` fits within
 * `maxTotalTokens` and contains no orphaned `role: 'tool'` results.
 */
export function trimKeptTailToBudget(
  summaryMessages: readonly ProviderMessage[],
  keptTail: readonly ProviderMessage[],
  maxTotalTokens: number,
  estimateMessageListTokens: (messages: ProviderMessage[]) => number,
): ProviderMessage[] {
  const tail = [...keptTail];
  const lastSummaryRole = summaryMessages[summaryMessages.length - 1]?.role;
  const withBridge = (candidate: readonly ProviderMessage[]): ProviderMessage[] => {
    if (candidate.length === 0) return [...summaryMessages];
    const first = candidate[0];
    const bridge: ProviderMessage[] = first && first.role === 'user' && lastSummaryRole === 'user'
      ? [{ role: 'assistant', content: 'Understood. Continuing with the active turn context.' }]
      : [];
    return [...summaryMessages, ...bridge, ...candidate];
  };

  while (tail.length > 0 && (tail[0]!.role === 'tool' || hasOrphanToolResult(tail) || estimateMessageListTokens(withBridge(tail)) > maxTotalTokens)) {
    const first = tail[0]!;
    let dropCount = 1;
    if (first.role === 'assistant' && first.toolCalls?.length) {
      const droppedIds = new Set(first.toolCalls.map((tc) => tc.id));
      while (dropCount < tail.length) {
        const next = tail[dropCount]!;
        if (next.role === 'tool' && droppedIds.has(next.callId)) {
          dropCount++;
        } else {
          break;
        }
      }
    }
    tail.splice(0, dropCount);
    while (tail.length > 0 && tail[0]!.role === 'tool') {
      tail.shift();
    }
  }

  return tail;
}

/**
 * Partition messages for compaction while supporting oversized single-turn splits.
 *
 * If the final turn (starting at the last user message) alone exceeds `keepTailTokens`,
 * split inside that turn on an assistant boundary (never separating an assistant tool_call
 * from its matching tool results, and never exceeding `keepTailTokens`) so the earlier
 * turn prefix can be summarized separately from older history while keeping a clean tail.
 */
export function splitOversizedTurn(
  messages: readonly ProviderMessage[],
  keepTailTokens: number,
): SplitTurnPartition {
  const effectiveBudget = Math.max(0, keepTailTokens);
  if (messages.length <= 2) {
    const totalTokens = messages.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    if (totalTokens <= effectiveBudget && !hasOrphanToolResult(messages)) {
      return {
        historyMessages: [],
        turnPrefixMessages: [],
        keptTailMessages: [...messages],
        wasSplit: false,
      };
    }
    return {
      historyMessages: [...messages],
      turnPrefixMessages: [],
      keptTailMessages: [],
      wasSplit: false,
    };
  }

  // Find the start of the most recent user turn.
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx < 0) {
    return {
      historyMessages: [...messages],
      turnPrefixMessages: [],
      keptTailMessages: [],
      wasSplit: false,
    };
  }

  const lastTurn = messages.slice(lastUserIdx);
  const lastTurnTokens = lastTurn.reduce((sum, m) => sum + estimateMsgTokens(m), 0);

  if (lastTurnTokens <= effectiveBudget && !hasOrphanToolResult(lastTurn)) {
    return {
      historyMessages: messages.slice(0, lastUserIdx),
      turnPrefixMessages: [],
      keptTailMessages: lastTurn,
      wasSplit: false,
    };
  }

  // Walk backwards from the end of `lastTurn` collecting complete assistant(+tool) units
  // until we hit `effectiveBudget`. Never cut between an assistant message and its tool
  // results, never keep an orphan tool result, and never exceed `effectiveBudget`.
  let keptTokens = 0;
  let cutIndexInTurn = lastTurn.length;
  let i = lastTurn.length - 1;
  while (i > 0) {
    const neededCallIds = new Set<string>();
    let groupStart = i;
    while (groupStart >= 1) {
      const msg = lastTurn[groupStart]!;
      if (msg.role === 'tool') {
        neededCallIds.add(msg.callId);
        groupStart--;
        continue;
      }
      if (msg.role === 'assistant' && msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) neededCallIds.delete(tc.id);
        if (neededCallIds.size === 0) break;
        groupStart--;
        continue;
      }
      if (neededCallIds.size > 0) {
        groupStart = -1;
      }
      break;
    }
    if (neededCallIds.size > 0 || groupStart < 1) {
      break;
    }
    const groupSlice = lastTurn.slice(groupStart, i + 1);
    if (groupSlice[0]?.role === 'tool' || hasOrphanToolResult(groupSlice)) {
      break;
    }
    const groupTokens = groupSlice.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
    if (keptTokens + groupTokens > effectiveBudget) {
      break;
    }
    keptTokens += groupTokens;
    cutIndexInTurn = groupStart;
    i = groupStart - 1;
  }

  const keptTailMessages = lastTurn.slice(cutIndexInTurn);
  if (
    cutIndexInTurn >= lastTurn.length
    || keptTailMessages.length === 0
    || keptTailMessages[0]?.role === 'tool'
    || hasOrphanToolResult(keptTailMessages)
    || keptTokens > effectiveBudget
  ) {
    return {
      historyMessages: [...messages],
      turnPrefixMessages: [],
      keptTailMessages: [],
      wasSplit: false,
    };
  }

  return {
    historyMessages: messages.slice(0, lastUserIdx),
    turnPrefixMessages: lastTurn.slice(0, cutIndexInTurn),
    keptTailMessages,
    wasSplit: true,
  };
}

/** Build a concise deterministic summary of an oversized turn's earlier prefix. */
export function summarizeSplitTurnPrefix(turnPrefixMessages: readonly ProviderMessage[]): string {
  const lines: string[] = [];
  const toolCounts = new Map<string, number>();
  let userGoal = '';
  for (const msg of turnPrefixMessages) {
    if (msg.role === 'user' && !userGoal) {
      userGoal = extractText(msg.content).trim().slice(0, 300);
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) {
          toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + 1);
        }
      }
      const snippet = extractText(msg.content).trim();
      if (snippet && lines.length < 6) {
        lines.push(`- Assistant progress: ${snippet.slice(0, 180).replace(/\s+/g, ' ')}`);
      }
    }
  }
  const out: string[] = [];
  if (userGoal) out.push(`Turn request: ${userGoal}`);
  if (toolCounts.size > 0) {
    const summary = [...toolCounts.entries()].map(([name, count]) => `${name}×${count}`).join(', ');
    out.push(`Earlier tool steps in this turn: ${summary}`);
  }
  out.push(...lines);
  return out.join('\n').trim() || 'Earlier steps of the active turn were compacted to fit the context window.';
}
