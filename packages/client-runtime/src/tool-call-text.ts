/**
 * What a tool call says on its row: a readable name and argument, a short result, and a time.
 * The words come from the label the tool gave its call; agents that only send a tool's name get
 * plain words for the common ones.
 */

import { agentNameIn, firstChars, isBackgroundCheck, isWaitForAgent, type ToolActivitySummary, type ToolOutputInfo } from '@goodvibes/contracts';

export type ToolGroup = 'read' | 'search' | 'check';

export interface ToolWords {
  /** While it runs: "Reading". */
  readonly doing: string;
  /** Once it ended: "Read". */
  readonly done: string;
  /** For one that waits for an answer, or was denied: "Write". */
  readonly todo: string;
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
const LABEL_WORDS: ReadonlyArray<readonly [prefix: string, doing: string, done: string, todo: string]> = [
  ['Starting background: ', 'Starting', 'Started', 'Start'],
  ['Searching web: ', 'Searching the web', 'Searched the web', 'Search the web'],
  ['Searching codebase: ', 'Searching', 'Searched', 'Search'],
  ['Undoing edit on ', 'Undoing edit', 'Undid edit', 'Undo edit'],
  ['Generating image: ', 'Generating image', 'Generated image', 'Generate image'],
  ['Asking you ', 'Asking you', 'Asked you', 'Ask you'],
  ['Home Assistant ', 'Home Assistant', 'Home Assistant', 'Home Assistant'],
  ['Keeping an eye on: ','Keeping an eye on', 'Keeping an eye on', 'Keep an eye on'],
  ['Choose or take back ', 'Choosing or taking back', 'Chose or took back', 'Choose or take back'],
  ['Codemode: ', 'Running code', 'Ran code', 'Run code'],
  ['Python PTC: ', 'Running Python', 'Ran Python', 'Run Python'],
  ['REPL (javascript): ', 'Running JavaScript', 'Ran JavaScript', 'Run JavaScript'],
  ['REPL (typescript): ', 'Running TypeScript', 'Ran TypeScript', 'Run TypeScript'],
  ['REPL (python): ', 'Running Python', 'Ran Python', 'Run Python'],
  ['REPL (sql): ', 'Running SQL', 'Ran SQL', 'Run SQL'],
  ['REPL (graphql): ', 'Checking GraphQL', 'Checked GraphQL', 'Check GraphQL'],
];

/** The first words of all other labels of GoodVibes' own tools. */
const VERBS: ReadonlyArray<readonly [doing: string, done: string, todo: string]> = [
  ['Reading', 'Read', 'Read'],
  ['Writing', 'Wrote', 'Write'],
  ['Undoing', 'Undid', 'Undo'],
  ['Running', 'Ran', 'Run'],
  ['Finding', 'Found', 'Find'],
  ['Building', 'Built', 'Build'],
  ['Bringing', 'Brought', 'Bring'],
  ['Telling', 'Told', 'Tell'],
  ['Stopping', 'Stopped', 'Stop'],
  ['Mapping', 'Mapped', 'Map'],
  ['Setting', 'Set', 'Set'],
  ['Sending', 'Sent', 'Send'],
  ['Choosing', 'Chose', 'Choose'],
  ['Leaving', 'Left', 'Leave'],
  ...('Add Answer Ask Change Check Classify Click Close Compare Create Delete Edit Empty Fetch Fill List Load Look Open Paste Press Query '
    + 'Remove Resolve Save Schedule Scroll Search Settle Show Stay Turn Type Update Verify').split(' ').map((todo) => {
    const stem = todo.replace(/e$/, '');
    return [`${stem}ing`, `${stem.replace(/([^aeiou])y$/, '$1i')}ed`, todo] as const;
  }),
];

/** Common tool names, spelled without `_`, `-` or capitals; the last word stands in when no argument is known. */
const TOOL_WORDS: Readonly<Record<string, readonly [doing: string, done: string, todo: string, what: string]>> = {
  read: ['Reading', 'Read', 'Read', 'a file'],
  write: ['Writing', 'Wrote', 'Write', 'a file'],
  edit: ['Editing', 'Edited', 'Edit', 'a file'],
  multiedit: ['Editing', 'Edited', 'Edit', 'a file'],
  filechange: ['Editing', 'Edited', 'Edit', 'files'],
  notebookedit: ['Editing', 'Edited', 'Edit', 'a notebook'],
  bash: ['Running', 'Ran', 'Run', 'a command'],
  exec: ['Running', 'Ran', 'Run', 'a command'],
  execute: ['Running', 'Ran', 'Run', 'a command'],
  commandexecution: ['Running', 'Ran', 'Run', 'a command'],
  grep: ['Searching', 'Searched', 'Search', 'the files'],
  search: ['Searching', 'Searched', 'Search', 'the files'],
  glob: ['Finding', 'Found', 'Find', 'files'],
  fetch: ['Fetching', 'Fetched', 'Fetch', 'a page'],
  webfetch: ['Fetching', 'Fetched', 'Fetch', 'a page'],
  websearch: ['Searching', 'Searched', 'Search', 'the web'],
  task: ['Delegating', 'Delegated', 'Delegate', 'a task'],
  agent: ['Delegating', 'Delegated', 'Delegate', 'a task'],
  delegate: ['Delegating', 'Delegated', 'Delegate', 'a task'],
  todowrite: ['Updating', 'Updated', 'Update', 'the plan'],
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

const WAITING = { doing: 'Waiting for', done: 'Waited for', todo: 'Wait for', arg: 'an agent' };

/** Labels that say what they do in a way of their own. */
const WHOLE_LABELS: ReadonlyArray<readonly [label: RegExp, words: ToolWords]> = [
  [/^Updating plan \(\d+ items\)$/, { doing: 'Updating', done: 'Updated', todo: 'Update', arg: 'the plan' }],
  [/^Reading work plan$/, { doing: 'Reading', done: 'Read', todo: 'Read', arg: 'the plan' }],
  [/^Background process: list$/, { doing: 'Listing', done: 'Listed', todo: 'List', arg: 'background commands' }],
  [/^Background process: output$/, { doing: 'Checking', done: 'Checked', todo: 'Check', arg: 'a background command' }],
  [/^Background process: stop$/, { doing: 'Stopping', done: 'Stopped', todo: 'Stop', arg: 'a background command' }],
];

export const startsInBackground = (label: string): boolean => label.trim().startsWith('Starting background: ');

export function describeTool(toolName: string, label: string): ToolWords {
  const text = label.trim();
  const whole = WHOLE_LABELS.find(([pattern]) => pattern.test(text));
  if (whole) return whole[1];
  if (isWaitForAgent(text)) return { ...WAITING, arg: agentNameIn(text) ?? WAITING.arg };
  const first = text.slice(0, text.indexOf(' ') + 1);
  // The steps on a page say what to do, as their cards do: Click "Buy".
  const verb = VERBS.find(([doing, , todo]) => first === `${doing} ` || (first === `${todo} ` && toolName.startsWith('browser_')));
  const words = LABEL_WORDS.find(([prefix]) => text.startsWith(prefix)) ?? (verb && [first, ...verb] as const);
  if (words) {
    const [prefix, doing, done, todo] = words;
    // The number of hunks is part of the result, not of what was edited.
    return { doing, done, todo, arg: text.slice(prefix.length).replace(/ \(\d+ hunks\)$/, '') };
  }
  const always = (says: string, arg: string): ToolWords => ({ doing: says, done: says, todo: says, arg });
  const mcp = /^MCP ([^:]+):(.+)$/.exec(text);
  if (mcp) return always(spellOut(mcp[2]!), mcp[1]!);
  const plugin = /^Plugin ([^:]+): (.+)$/.exec(text);
  if (plugin) return always(spellOut(plugin[2]!), `Plugin ${plugin[1]!}`);
  // These labels are whole sentences already.
  if (toolName === 'sandbox_warning' || toolName === 'wait' || /^(?:Invalid|Unknown|Blocked|Truncated) /.test(text)) return always(text, '');

  // Some agents send no more than "Claude running Bash".
  const bare = /^(?:Claude running|OpenCode|Codex) (\S+)$/.exec(text)?.[1];
  const name = bare ?? toolName;
  const known = TOOL_WORDS[toolKey(name)];
  const arg = bare !== undefined || text === toolName ? '' : text;
  if (!known) {
    const spelled = spellOut(name);
    const hasName = arg.toLowerCase().startsWith(`${spelled.toLowerCase()} `);
    return always(spelled, hasName ? arg.slice(spelled.length + 1) : arg);
  }
  const [doing, done, todo, what] = known;
  const lower = arg.toLowerCase();
  const said = [doing, done].find((w) => lower.startsWith(`${w.toLowerCase()} `));
  return { doing, done, todo, arg: said ? arg.slice(said.length + 1) : arg || what };
}

/** The row of a call as one line: its own words while it runs, then what it did, or would do for as long as it may not. */
export function callLine(toolName: string, label: string, state: 'running' | 'over' | 'not begun'): string {
  if (state === 'running') return label;
  const { done, todo, arg } = describeTool(toolName, label);
  const hunks = / \(\d+ hunks\)$/.exec(label)?.[0] ?? '';
  return [state === 'over' ? done : todo, `${arg}${hunks}`].filter(Boolean).join(' ');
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

/** Whether a call did not do what it was to: it could not be made, was denied or was cut off. A command that ran and failed has run. */
export const didNotHappen = ({ status, detail = '' }: Pick<ToolActivitySummary, 'status' | 'detail'>): boolean =>
  status === 'cancelled' || (status === 'error' && failedExit(detail) === undefined);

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
  status: 'done' | 'error' | 'cancelled' | 'cut off' | 'denied',
  detail: string,
  error: string,
  output?: ToolOutputInfo,
): readonly ResultPart[] {
  if (status === 'cancelled' || status === 'cut off' || status === 'denied') return [{ text: status, tone: 'plain' }];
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
