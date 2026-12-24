/**
 * What a tool call says on its row: a readable name and argument, a short result, and a time.
 * The words come from the label the tool gave its call; agents that only send a tool's name get
 * plain words for the common ones.
 */

import type { ToolOutputInfo } from '@goodvibes/contracts';

export type ToolGroup = 'read' | 'search';

export interface ToolWords {
  /** While it runs: "Reading". */
  readonly doing: string;
  /** Once it ended: "Read". */
  readonly done: string;
  readonly arg: string;
}

export interface ResultPart {
  readonly text: string;
  readonly tone: 'plain' | 'added' | 'removed' | 'warn' | 'error';
}

const MAX_RESULT_CHARS = 48;

/** How a label begins, longest first, and the words for it. */
const LABEL_WORDS: ReadonlyArray<readonly [prefix: string, doing: string, done: string]> = [
  ['Searching web: ', 'Searching the web', 'Searched the web'],
  ['Searching codebase: ', 'Searching', 'Searched'],
  ['Undoing edit on ', 'Undoing edit', 'Undid edit'],
  ['Generating image: ', 'Generating image', 'Generated image'],
  ['Reading ', 'Reading', 'Read'],
  ['Writing ', 'Writing', 'Wrote'],
  ['Editing ', 'Editing', 'Edited'],
  ['Undoing ', 'Undoing', 'Undid'],
  ['Running ', 'Running', 'Ran'],
  ['Finding ', 'Finding', 'Found'],
  ['Searching ', 'Searching', 'Searched'],
  ['Fetching ', 'Fetching', 'Fetched'],
  ['Updating ', 'Updating', 'Updated'],
  ['Building ', 'Building', 'Built'],
  ['Checking ', 'Checking', 'Checked'],
  ['Mapping ', 'Mapping', 'Mapped'],
  ['Setting ', 'Setting', 'Set'],
  ['Classifying ', 'Classifying', 'Classified'],
];

/** Common tool names, spelled without `_`, `-` or capitals; the last word stands in when no argument is known. */
const TOOL_WORDS: Readonly<Record<string, readonly [doing: string, done: string, what: string]>> = {
  read: ['Reading', 'Read', 'a file'],
  write: ['Writing', 'Wrote', 'a file'],
  edit: ['Editing', 'Edited', 'a file'],
  multiedit: ['Editing', 'Edited', 'a file'],
  filechange: ['Editing', 'Edited', 'files'],
  notebookedit: ['Editing', 'Edited', 'a notebook'],
  bash: ['Running', 'Ran', 'a command'],
  exec: ['Running', 'Ran', 'a command'],
  execute: ['Running', 'Ran', 'a command'],
  commandexecution: ['Running', 'Ran', 'a command'],
  grep: ['Searching', 'Searched', 'the files'],
  search: ['Searching', 'Searched', 'the files'],
  glob: ['Finding', 'Found', 'files'],
  fetch: ['Fetching', 'Fetched', 'a page'],
  webfetch: ['Fetching', 'Fetched', 'a page'],
  websearch: ['Searching', 'Searched', 'the web'],
  task: ['Delegating', 'Delegated', 'a task'],
  agent: ['Delegating', 'Delegated', 'a task'],
  delegate: ['Delegating', 'Delegated', 'a task'],
  todowrite: ['Updating', 'Updated', 'the plan'],
};

const GROUPS: Readonly<Record<string, ToolGroup>> = {
  read: 'read',
  grep: 'search',
  glob: 'search',
  search: 'search',
  codebasesearch: 'search',
};

const toolKey = (name: string): string => name.replace(/[_\-\s]/g, '').toLowerCase();

/** `delegate_wait` or `fileChange` as words. */
function spellOut(name: string): string {
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : name;
}

export function toolGroup(toolName: string): ToolGroup | undefined {
  return GROUPS[toolKey(toolName)];
}

export function describeTool(toolName: string, label: string): ToolWords {
  const text = label.trim();
  for (const [prefix, doing, done] of LABEL_WORDS) {
    // The number of hunks is part of the result, not of what was edited.
    if (text.startsWith(prefix)) return { doing, done, arg: text.slice(prefix.length).replace(/ \(\d+ hunks\)$/, '') };
  }
  const mcp = /^MCP ([^:]+):(.+)$/.exec(text);
  if (mcp) return { doing: spellOut(mcp[2]!), done: spellOut(mcp[2]!), arg: mcp[1]! };
  // These labels are whole sentences already.
  if (toolName === 'sandbox_warning' || /^(?:Invalid|Unknown|Blocked|Truncated) /.test(text)) return { doing: text, done: text, arg: '' };

  // Some agents send no more than "Claude running Bash".
  const bare = /^(?:Claude running|OpenCode|Codex) (\S+)$/.exec(text)?.[1];
  const name = bare ?? toolName;
  const known = TOOL_WORDS[toolKey(name)];
  const arg = bare !== undefined || text === toolName ? '' : text;
  if (!known) return { doing: spellOut(name), done: spellOut(name), arg };
  const [doing, done, what] = known;
  const lower = arg.toLowerCase();
  const said = [doing, done].find((w) => lower.startsWith(`${w.toLowerCase()} `));
  return { doing, done, arg: said ? arg.slice(said.length + 1) : arg || what };
}

const group3 = (n: number): string => n.toLocaleString('en-US');

export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${group3(n)} ${n === 1 ? one : many}`;
}

/** Lines read or matches found, when the tool's summary says how many. */
export function resultCount(group: ToolGroup, detail: string): number | undefined {
  const m = group === 'read' ? /\((\d+)\/\d+ lines\)/.exec(detail) : /^(\d+)\+? (?:matches|files|\w+ hits?|hits?)\b/.exec(detail);
  return m ? Number(m[1]) : undefined;
}

/** `exit 3` from a command that ran and reported a failure of its own, unlike a call that could not run. */
export function failedExit(detail: string): string | undefined {
  const code = /^(?:exit|Exit code) (?!0\b)(-?\d+)/.exec(detail)?.[1];
  return code && `exit ${code}`;
}

/** Whether a row has room for all of this. */
export const fitsOnRow = (text: string): boolean => text.length <= MAX_RESULT_CHARS && !text.includes('\n');

function shorten(text: string): string {
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS - 1).trimEnd()}…`;
}

/** Some agents send the start of an output as its summary, cut at this length. */
const CUT_DETAIL_CHARS = 200;

/** The few words at the right of a finished call. */
export function describeResult(
  toolName: string,
  arg: string,
  status: 'done' | 'error' | 'cancelled',
  detail: string,
  error: string,
  output?: ToolOutputInfo,
): readonly ResultPart[] {
  if (status === 'cancelled') return [{ text: 'cancelled', tone: 'plain' }];
  if (status === 'error') {
    const exit = failedExit(detail);
    if (exit) return [{ text: exit, tone: 'warn' }];
    const why = (error || detail).split('\n').find((l) => l.trim())?.trim() ?? 'failed';
    return [{ text: shorten(why), tone: 'error' }];
  }
  const lines = detail.split('\n').filter((l) => l.trim());
  const isFileText = output?.kind === 'code' && output.lines > 0;
  if (isFileText || lines.length > 1 || (output && output.lines > 1 && detail.length >= CUT_DETAIL_CHARS)) {
    return [{ text: countOf(output?.lines || lines.length, 'line'), tone: 'plain' }];
  }
  if (lines.length === 0) return [];
  const read = toolGroup(toolName) === 'read' ? resultCount('read', detail) : undefined;
  if (read !== undefined) return [{ text: countOf(read, 'line'), tone: 'plain' }];
  let text = lines[0]!.trim();
  // The path is already on the row, and a command that worked has its mark.
  const path = arg.replace(/:\d+(?:-\d+)?$/, '');
  if (path && text.startsWith(path)) text = text.slice(path.length).trim().replace(/^\((.*)\)$/, '$1');
  text = text.replace(/^exit 0\b\s*/, '').replace(/^\((.*)\)$/, '$1').replace(/\b\d{4,}\b/g, (n) => group3(Number(n)));
  return text ? [{ text: shorten(text), tone: 'plain' }] : [];
}

/** `48ms`, `0.2s`, `12.4s`, `2m 14s`, `1h 3m`. */
export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 100) return `${Math.round(safe)}ms`;
  const seconds = safe / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  if (whole < 3600) return `${Math.floor(whole / 60)}m ${whole % 60}s`;
  return `${Math.floor(whole / 3600)}h ${Math.floor((whole % 3600) / 60)}m`;
}
