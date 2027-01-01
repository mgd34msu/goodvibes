import { diffOutput, diffText, type ToolOutput } from '@goodvibes/contracts';
import { displayPath, endedWithProgram, type DriverCallOutcome } from '@goodvibes/driver-core';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/** Codex items that are work. The rest are its words, thoughts and bookkeeping. */
const CODEX_WORK_ITEMS: ReadonlySet<string> = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'sleep',
]);
export const isCodexWorkItem = (type: string): boolean => CODEX_WORK_ITEMS.has(type);

interface FileChange {
  readonly path: string;
  readonly kind: string;
  readonly diff: string;
}

function fileChanges(item: Record<string, unknown>, cwd: string): FileChange[] {
  if (!Array.isArray(item['changes'])) return [];
  return item['changes'].flatMap((entry) => {
    const c = asRecord(entry);
    if (typeof c?.['path'] !== 'string') return [];
    return [{
      path: displayPath(c['path'], cwd),
      kind: String(asRecord(c['kind'])?.['type'] ?? c['kind'] ?? 'update'),
      diff: typeof c['diff'] === 'string' ? c['diff'] : '',
    }];
  });
}

/** What a Codex item does, when it says so. */
export function codexItemLabel(item: Record<string, unknown>, cwd: string): string {
  const type = String(item['type'] ?? 'tool');
  if (type === 'fileChange') {
    const [first, ...rest] = fileChanges(item, cwd);
    if (first) return `Editing ${first.path}${rest.length > 0 ? ` and ${rest.length} more` : ''}`;
  }
  if (type === 'mcpToolCall' && typeof item['server'] === 'string' && typeof item['tool'] === 'string') {
    return `MCP ${item['server']}:${item['tool']}`;
  }
  if (type === 'webSearch' && typeof item['query'] === 'string' && item['query'].trim()) {
    return `Searching web: ${item['query'].trim()}`;
  }
  return String(item['command'] ?? item['title'] ?? `Codex ${type}`);
}

/** What a finished Codex item gave back: a command's output, the lines its edits changed, or an MCP tool's text. */
export function codexItemOutput(item: Record<string, unknown>, cwd: string): ToolOutput | undefined {
  if (item['type'] === 'fileChange') {
    return diffOutput(fileChanges(item, cwd).map(({ path, kind, diff }) => ({
      path,
      // Added and deleted files come as their whole text, changed ones as hunks.
      hunks: kind === 'add' ? diffText('', diff) : kind === 'delete' ? diffText(diff, '') : diff,
    })));
  }
  if (typeof item['aggregatedOutput'] === 'string' && item['aggregatedOutput']) {
    return { kind: 'text', text: item['aggregatedOutput'] };
  }
  const parts = asRecord(item['result'])?.['content'] ?? item['contentItems'];
  const text = Array.isArray(parts)
    ? parts.flatMap((p) => { const t = asRecord(p)?.['text']; return typeof t === 'string' ? [t] : []; }).join('\n')
    : '';
  return text ? { kind: 'text', text } : undefined;
}

/** The few words about how a finished Codex item went, and why it failed. */
export function codexItemOutcome(item: Record<string, unknown>): { readonly detail?: string; readonly error?: string } {
  const exit = item['exitCode'];
  if (typeof exit === 'number') return { detail: `exit ${exit}` };
  const message = asRecord(item['error'])?.['message'];
  return typeof message === 'string' && message ? { error: message } : {};
}

export function codexItemResult(item: Record<string, unknown>, cwd: string): DriverCallOutcome {
  const { status } = item;
  if (status === 'declined') return { status: 'cancelled', error: 'Denied.' };
  return { status: status === 'failed' ? 'error' : 'done', ...codexItemOutcome(item), output: codexItemOutput(item, cwd) };
}

export const ENDED_WITH_CODEX = endedWithProgram('Codex');

export const STOPPED_WITH_REPLY: DriverCallOutcome = { status: 'cancelled', detail: 'Stopped with the reply' };

export const stoppedCommandResult = (item: Record<string, unknown>, cwd: string): DriverCallOutcome => (
  { ...STOPPED_WITH_REPLY, output: codexItemOutput(item, cwd) });

/** The exit code of a command that Codex ended itself, as it does with all it runs when it ends. */
export const ENDED_BY_CODEX = -1;

/** How a command went that was left running; `item` is what Codex says or has stored about it. */
export function leftCommandResult(item: Record<string, unknown>, cwd: string, hasCodexEnded: boolean): DriverCallOutcome {
  if (item['status'] !== 'inProgress' && item['exitCode'] !== ENDED_BY_CODEX) return codexItemResult(item, cwd);
  return { ...(hasCodexEnded ? ENDED_WITH_CODEX : { status: 'cancelled', detail: 'Ended by Codex' }), output: codexItemOutput(item, cwd) };
}
