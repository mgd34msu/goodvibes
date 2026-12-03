import { collectBranchFiles, type SessionTreeEntry, type SessionTreeFileSummary } from '../sessions/session-tree.js';

export interface BranchSummaryResult {
  readonly summary: string;
  readonly files: SessionTreeFileSummary;
  readonly messageCount: number;
}

export interface SummarizeBranchOptions {
  /** Optional custom summarizer (e.g. from a `Pre:branch` hook or LLM helper). */
  readonly customSummary?: string | undefined;
  /** Maximum characters for the generated fallback summary. */
  readonly maxChars?: number | undefined;
}

function messageSnippet(entry: SessionTreeEntry): string | null {
  if (entry.type === 'branch_summary') return `Prior branch summary: ${entry.summary.trim()}`;
  if (entry.type === 'compaction') return `Compacted context: ${entry.summary.trim()}`;
  if (entry.type !== 'message') return null;
  const msg = entry.message;
  if (msg.role === 'user') {
    const text = typeof msg.content === 'string'
      ? msg.content
      : msg.content.map((p) => (p.type === 'text' ? p.text : '[image]')).join(' ');
    const clean = text.replace(/\s+/g, ' ').trim();
    return clean ? `User: ${clean.slice(0, 180)}` : null;
  }
  if (msg.role === 'assistant') {
    const clean = msg.content.replace(/\s+/g, ' ').trim();
    if (clean) return `Assistant: ${clean.slice(0, 220)}`;
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      return `Assistant tools: ${msg.toolCalls.map((tc) => tc.name).join(', ')}`;
    }
  }
  return null;
}

/**
 * Produce a structured, deterministic summary of an abandoned branch (including
 * cumulative read/modified files) so switching branches preserves relevant work
 * without pulling the full abandoned transcript into the active branch.
 */
export function summarizeAbandonedBranch(
  abandonedEntries: readonly SessionTreeEntry[],
  options: SummarizeBranchOptions = {},
): BranchSummaryResult {
  const files = collectBranchFiles(abandonedEntries);
  const messageCount = abandonedEntries.filter((e) => e.type === 'message').length;
  const maxChars = options.maxChars ?? 1600;

  if (options.customSummary && options.customSummary.trim().length > 0) {
    return {
      summary: options.customSummary.trim().slice(0, maxChars),
      files,
      messageCount,
    };
  }

  const lines: string[] = [];
  const snippets: string[] = [];
  for (const entry of abandonedEntries) {
    const snip = messageSnippet(entry);
    if (snip) snippets.push(snip);
  }

  lines.push(`Summary of previous branch (${messageCount} message${messageCount === 1 ? '' : 's'}):`);
  if (snippets.length <= 6) {
    for (const s of snippets) lines.push(`- ${s}`);
  } else {
    for (const s of snippets.slice(0, 3)) lines.push(`- ${s}`);
    lines.push(`- ... (${snippets.length - 6} intermediate steps omitted)`);
    for (const s of snippets.slice(-3)) lines.push(`- ${s}`);
  }

  if (files.modifiedFiles.length > 0) {
    lines.push(`Modified files: ${files.modifiedFiles.slice(0, 20).join(', ')}`);
  }
  if (files.readFiles.length > 0) {
    lines.push(`Read files: ${files.readFiles.slice(0, 20).join(', ')}`);
  }

  return {
    summary: lines.join('\n').slice(0, maxChars),
    files,
    messageCount,
  };
}
