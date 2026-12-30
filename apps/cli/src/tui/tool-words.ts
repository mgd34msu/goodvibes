/**
 * What a tool call says on its row: a readable name and argument, a short result, and a time.
 * The words come from the label the tool gave its call; agents that only send a tool's name get
 * plain words for the common ones.
 */

import { agentNameIn, firstChars, isBackgroundCheck, isWaitForAgent, type ToolOutputInfo } from '@goodvibes/contracts';

export type ToolGroup = 'read' | 'search' | 'check';

export interface ToolWords {
  /** While it runs: "Reading". */
  readonly doing: string;
  /** Once it ended: "Read". */
  readonly done: string;
  readonly arg: string;
}

export interface ResultPart {
  readonly text: string;
  /** `live` is the colour of the lane it happens on. */
  readonly tone: 'plain' | 'good' | 'added' | 'removed' | 'warn' | 'error' | 'live';
}

/** Longer than any result column; rows cut to the room they have. */
const MAX_RESULT_CHARS = 48;

/** How a label begins, longest first, and the words for it. */
const LABEL_WORDS: ReadonlyArray<readonly [prefix: string, doing: string, done: string]> = [
  ['Starting background: ', 'Starting', 'Started'],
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
  ['Telling ', 'Telling', 'Told'],
  ['Stopping ', 'Stopping', 'Stopped'],
  ['Mapping ', 'Mapping', 'Mapped'],
  ['Setting ', 'Setting', 'Set'],
  ['Classifying ', 'Classifying', 'Classified'],
  ['Opening ', 'Opening', 'Opened'],
  ['Clicking ', 'Clicking', 'Clicked'],
  ['Typing ', 'Typing', 'Typed'],
  ['Asking you ', 'Asking you', 'Asked you'],
  ['Codemode: ', 'Running code', 'Ran code'],
  ['Python PTC: ', 'Running Python', 'Ran Python'],
  ['REPL (javascript): ', 'Running JavaScript', 'Ran JavaScript'],
  ['REPL (typescript): ', 'Running TypeScript', 'Ran TypeScript'],
  ['REPL (python): ', 'Running Python', 'Ran Python'],
  ['REPL (sql): ', 'Running SQL', 'Ran SQL'],
  ['REPL (graphql): ', 'Checking GraphQL', 'Checked GraphQL'],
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

export function toolGroup(toolName: string, label = ''): ToolGroup | undefined {
  return isBackgroundCheck(label) ? 'check' : GROUPS[toolKey(toolName)];
}

const WAITING = { doing: 'Waiting for', done: 'Waited for', arg: 'an agent' };

/** Labels that say what they do in a way of their own. */
const WHOLE_LABELS: ReadonlyArray<readonly [label: RegExp, words: ToolWords]> = [
  [/^Updating plan \(\d+ items\)$/, { doing: 'Updating', done: 'Updated', arg: 'the plan' }],
  [/^Reading work plan$/, { doing: 'Reading', done: 'Read', arg: 'the plan' }],
  [/^Background process: list$/, { doing: 'Listing', done: 'Listed', arg: 'background commands' }],
  [/^Background process: output$/, { doing: 'Checking', done: 'Checked', arg: 'a background command' }],
  [/^Background process: stop$/, { doing: 'Stopping', done: 'Stopped', arg: 'a background command' }],
];

export const startsInBackground = (label: string): boolean => label.trim().startsWith('Starting background: ');

export function describeTool(toolName: string, label: string): ToolWords {
  const text = label.trim();
  const whole = WHOLE_LABELS.find(([pattern]) => pattern.test(text));
  if (whole) return whole[1];
  if (isWaitForAgent(text)) return { ...WAITING, arg: agentNameIn(text) ?? WAITING.arg };
  for (const [prefix, doing, done] of LABEL_WORDS) {
    // The number of hunks is part of the result, not of what was edited.
    if (text.startsWith(prefix)) return { doing, done, arg: text.slice(prefix.length).replace(/ \(\d+ hunks\)$/, '') };
  }
  const mcp = /^MCP ([^:]+):(.+)$/.exec(text);
  if (mcp) return { doing: spellOut(mcp[2]!), done: spellOut(mcp[2]!), arg: mcp[1]! };
  const plugin = /^Plugin ([^:]+): (.+)$/.exec(text);
  if (plugin) return { doing: spellOut(plugin[2]!), done: spellOut(plugin[2]!), arg: `Plugin ${plugin[1]!}` };
  // These labels are whole sentences already.
  if (toolName === 'sandbox_warning' || toolName === 'wait' || /^(?:Invalid|Unknown|Blocked|Truncated) /.test(text)) return { doing: text, done: text, arg: '' };

  // Some agents send no more than "Claude running Bash".
  const bare = /^(?:Claude running|OpenCode|Codex) (\S+)$/.exec(text)?.[1];
  const name = bare ?? toolName;
  const known = TOOL_WORDS[toolKey(name)];
  const arg = bare !== undefined || text === toolName ? '' : text;
  if (!known) {
    const spelled = spellOut(name);
    const hasName = arg.toLowerCase().startsWith(`${spelled.toLowerCase()} `);
    return { doing: spelled, done: spelled, arg: hasName ? arg.slice(spelled.length + 1) : arg };
  }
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
  if (group === 'check') return undefined;
  const m = group === 'read' ? /\((\d+)\/\d+ lines\)/.exec(detail) : /^(\d+)\+? (?:matches|files|\w+ hits?|hits?)\b/.exec(detail);
  return m ? Number(m[1]) : undefined;
}

/** `exit 3` from a command that ran and reported a failure of its own, unlike a call that could not run. */
export function failedExit(detail: string): string | undefined {
  const code = /^(?:exit|Exit code) (?!0\b)(-?\d+)/.exec(detail)?.[1];
  return code && `exit ${code}`;
}

const HTTP_WORDS: Readonly<Record<string, string>> = {
  400: 'bad request', 401: 'not signed in', 403: 'forbidden', 404: 'not found', 408: 'timed out', 410: 'gone', 429: 'too many requests',
  500: 'server error', 502: 'bad gateway', 503: 'unavailable', 504: 'timed out',
};

/** What went wrong in a few words, for errors that come up often. */
const REASONS: ReadonlyArray<readonly [error: RegExp, reason: string]> = [
  [/string to replace not found|target (?:was )?not found|text to replace (?:is|was) not/i, 'text not found'],
  [/matched \d+ times/i, 'text found more than once'],
  [/file not found|no such file|\bENOENT\b|does not exist/i, 'file not found'],
  [/\bis a directory\b|\bEISDIR\b/i, 'a folder, not a file'],
  [/symbolic link/i, 'a symbolic link'],
  [/outside (?:of )?the (?:workspace|project)|escapes (?:the )?workspace/i, 'outside the project'],
  [/timed out|timeout|\bETIMEDOUT\b|:\/\/\S+ did not answer\.|^no full answer from /i, 'timed out'],
  [/\bECONNREFUSED\b|connection refused|refused the connection/i, 'connection refused'],
  [/\bENOTFOUND\b|could not resolve host|getaddrinfo|^the address \S+ was not found/i, 'host not found'],
  [/^the name \S+ could not be looked up|can't be reached from this computer/i, 'not reachable'],
  [/broke the connection off/i, 'connection lost'],
  [/^the certificate of /i, 'bad certificate'],
  [/is not a web server/i, 'not a web server'],
  [/\bEACCES\b|permission denied/i, 'no permission'],
  [/^denied\b|denied by (?:the )?(?:owner|user)|user (?:denied|rejected)/i, 'denied'],
  [/^blocked\b|blocked by/i, 'blocked'],
  [/changed concurrently|modified since/i, 'changed since it was read'],
  [/exceeds .*limit|too large/i, 'too large'],
  [/invalid .*(?:regular expression|regex|glob)/i, 'invalid pattern'],
];

/** Why a call failed, in the few words its row has room for. */
export function shortReason(error: string): string {
  const first = error.split('\n').find((l) => l.trim())?.trim() ?? 'failed';
  const http = /\b(?:HTTP|status(?: code)?|answered)[ :]+([45]\d\d)\b/i.exec(first)?.[1];
  if (http) return `${http} ${HTTP_WORDS[http] ?? 'error'}`;
  const known = REASONS.find(([pattern]) => pattern.test(first));
  return known ? known[1] : shorten(first);
}

function shorten(text: string): string {
  return text.length <= MAX_RESULT_CHARS ? text : `${firstChars(text, MAX_RESULT_CHARS - 1).trimEnd()}…`;
}

/** Some agents send the start of an output as its summary, cut at this length. */
const CUT_DETAIL_CHARS = 200;

/** Numbers of something, as in `1234 of 5678 files`. The others are years, ports or ids of an output and stay as they are. */
const COUNTED = /(?<![\d.,:/-])\d{4,}(?=(?: of \d+)? (?:bytes|chars|characters|chunks|edits|entries|files|hits|lines|matches|messages|results|rows|tokens)\b)/g;

/** The few words at the right of a finished call. */
export function describeResult(
  toolName: string,
  arg: string,
  status: 'done' | 'error' | 'cancelled' | 'cut off',
  detail: string,
  error: string,
  output?: ToolOutputInfo,
): readonly ResultPart[] {
  if (status === 'cancelled' || status === 'cut off') return [{ text: status, tone: 'plain' }];
  // How an agent did is on its own row.
  if (status === 'done' && toolKey(toolName) === 'delegatewait') return [];
  // The id of a background command that was stopped says nothing.
  if (status === 'done' && toolKey(toolName) === 'bgexec' && /^bg[-_][\w-]+$/.test(detail.trim())) return [];
  if (status === 'error') {
    const exit = failedExit(detail);
    if (exit) return [{ text: exit, tone: 'warn' }];
    return [{ text: shortReason(error || detail), tone: 'error' }];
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
  if (path && `${text} `.startsWith(`${path} `)) text = text.slice(path.length).trim().replace(/^\((.*)\)$/, '$1');
  text = text.replace(/^exit 0\b\s*/, '').replace(/^\((.*)\)$/, '$1').replace(COUNTED, (n) => group3(Number(n)));
  return text ? [{ text: shorten(text), tone: 'plain' }] : [];
}

/** `$0.41`, `$12.30`, and `<$0.01` rather than nothing. */
export function formatCost(usd: number): string {
  return usd > 0 && usd < 0.005 ? '<$0.01' : `$${usd.toFixed(2)}`;
}
