import { diffOutput, diffText, firstChars, MAX_TOOL_OUTPUT_KEPT_CHARS, type ToolOutput } from '@goodvibes/contracts';
import { displayPath, plannedChange, type DriverCallOutcome, type PlannedEdit } from '@goodvibes/driver-core';
import { extractCommandCandidatesFromRawInput } from '@goodvibes/policy';
import { linesOfEdits, type Edit } from './edit-lines.ts';
import { asRecord, extractAcpPlainText } from './protocol.ts';
import { joinWriteTargets, writeTargets, type WriteTargets } from './write-targets.ts';

/** What is known of a tool call so far. An ACP update only repeats the fields that changed. */
export interface AcpToolCallState {
  /** As the agent sent it; `undefined` while no report has given it. */
  readonly title: string | undefined;
  /** The title as the step list shows it, made when the title arrived. */
  readonly label: string;
  readonly kind: string | undefined;
  readonly startedAt: number;
  readonly rawInput: unknown;
  readonly locations: unknown;
  readonly content: unknown;
  readonly rawOutput: unknown;
  readonly status: string;
  /** Every file the reports of the call say it writes to. */
  readonly writes: WriteTargets;
  /** Whether it stands in the step list; an update that names nothing has nothing true to show. */
  readonly shown: boolean;
}

function saysNothing(input: unknown): boolean {
  const record = asRecord(input);
  return input === undefined || input === null || (record !== null && Object.keys(record).length === 0);
}

/**
 * The tool call of a permission request. ACP lets a request name its call by id only: what it leaves
 * out is taken from the earlier reports of that call.
 */
export function acpRequestToolCall(
  request: Readonly<Record<string, unknown>> | null,
  runsCommand: boolean,
  reported: AcpToolCallState | undefined,
): Readonly<Record<string, unknown>> | null {
  if (!request || !reported) return request;
  const filled: Record<string, unknown> = { ...request };
  if (request['title'] === undefined && reported.title !== undefined) filled['title'] = reported.title;
  // A request to run a command takes no other kind from the report.
  if ((request['kind'] ?? undefined) === undefined && (!runsCommand || reported.kind === 'execute')) filled['kind'] = reported.kind;
  if (saysNothing(request['rawInput']) && !saysNothing(reported.rawInput)) filled['rawInput'] = reported.rawInput;
  if (request['locations'] === undefined && Array.isArray(reported.locations) && reported.locations.length > 0) {
    filled['locations'] = reported.locations;
  }
  if (request['content'] === undefined && Array.isArray(reported.content)) filled['content'] = reported.content;
  return filled;
}

/** The first of these fields of an input that says something. */
function field(input: Readonly<Record<string, unknown>> | null, names: readonly string[]): string | undefined {
  return names.map((name) => input?.[name]).find((value): value is string => typeof value === 'string' && value.trim() !== '');
}

/** What Antigravity's own tools call the command, the folder it runs in and the file they are about. */
export function antigravityInput(rawInput: unknown): {
  readonly command: string | undefined;
  readonly folder: string | undefined;
  readonly file: string | undefined;
} {
  const input = asRecord(rawInput);
  return {
    command: field(input, ['CommandLine', 'command_line', 'commandLine', 'command']),
    folder: field(input, ['Cwd', 'cwd', 'WorkingDirectory', 'working_dir', 'workingDir']),
    file: field(input, ['TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'Path', 'File', 'DirectoryPath']),
  };
}

/** A title may hold the command an execute tool runs, in backticks. */
export function commandInTitle(title: string, kind: string | undefined): string | undefined {
  const command = kind === 'execute' ? /`([^`]+)`/.exec(title)?.[1] : undefined;
  return command?.trim() ? command : undefined;
}

/** The command of a call, as far as the agent says it: in its input, as one text or word by word, or in the title. */
export function commandOf({ rawInput, title, kind }: AcpToolCallState): string | undefined {
  const { command, cmd, argv, args } = asRecord(rawInput) ?? {};
  // The second one is for a line that has more arguments beside it.
  const [asWords, asLine] = extractCommandCandidatesFromRawInput({ command: command ?? cmd ?? argv, args });
  return asLine ?? asWords ?? antigravityInput(rawInput).command ?? commandInTitle(title ?? '', kind);
}

/** All that a call has given back as text. What is shown of it can be cut. */
export function writtenBy({ content, rawOutput }: AcpToolCallState): string {
  return extractAcpPlainText(content, Number.POSITIVE_INFINITY) || extractAcpPlainText(rawOutput, Number.POSITIVE_INFINITY);
}

/** How a finished step went; `undefined` while it is still running. */
export function acpFinalStatus(status: string): 'done' | 'error' | 'cancelled' | undefined {
  if (status === 'completed') return 'done';
  if (status === 'failed' || status === 'error') return 'error';
  if (status === 'cancelled' || status === 'canceled' || status === 'declined' || status === 'aborted') return 'cancelled';
  return undefined;
}

export function acpToolResultChanged(prev: AcpToolCallState, next: AcpToolCallState): boolean {
  return JSON.stringify([prev.content, prev.rawOutput]) !== JSON.stringify([next.content, next.rawOutput]);
}

export function mergeAcpToolCall(prev: AcpToolCallState | undefined, update: Record<string, unknown>): AcpToolCallState {
  const title = typeof update['title'] === 'string' ? update['title'].trim() : '';
  const sent = typeof update['status'] === 'string' ? update['status'].trim().toLowerCase() : '';
  // A finished step stays finished.
  const reopens = prev !== undefined && acpFinalStatus(prev.status) !== undefined && acpFinalStatus(sent) === undefined;
  const kind = typeof update['kind'] === 'string' && update['kind'] ? update['kind'] : prev?.kind;
  return {
    status: reopens ? prev.status : sent || (prev?.status ?? 'in_progress'),
    title: title || prev?.title,
    label: title && title !== prev?.title ? firstChars(title, 200) : prev?.label ?? 'Tool activity',
    kind,
    startedAt: prev?.startedAt ?? Date.now(),
    rawInput: saysNothing(update['rawInput']) ? prev?.rawInput : update['rawInput'],
    locations: update['locations'] ?? prev?.locations,
    content: update['content'] ?? prev?.content,
    rawOutput: update['rawOutput'] ?? prev?.rawOutput,
    writes: joinWriteTargets(prev?.writes, writeTargets(update)),
    shown: prev?.shown === true || (update['sessionUpdate'] ?? update['type']) === 'tool_call' || title !== '' || kind !== undefined,
  };
}

/** What the row of a call says that has ended. `error`: what its last report gives as the reason. */
export function acpCallOutcome(
  call: AcpToolCallState,
  status: DriverCallOutcome['status'],
  error: unknown,
  cwd: string,
  textBefore?: (path: string) => string | undefined,
): DriverCallOutcome {
  const said = firstChars(extractAcpPlainText(error) || extractAcpPlainText(call.content) || extractAcpPlainText(call.rawOutput), 200);
  const detail = said || call.label;
  if (status === 'cancelled') return { status, detail };
  return {
    status,
    detail,
    ...(status === 'error' ? { error: said || 'Tool failed' } : {}),
    output: acpToolOutput(call, cwd, textBefore),
  };
}

/** The files a step that has not run yet is about to change. */
export function filesToEdit(call: AcpToolCallState): ReadonlySet<string> {
  const { file } = antigravityInput(call.rawInput);
  return new Set(call.kind === 'edit' ? [...call.writes.paths, ...(file ? [file] : [])] : []);
}

/** The changes of version 2 of the protocol come as the text `git diff` writes, with full paths. */
function filesOfPatch(patch: string, cwd: string): readonly { readonly path: string; readonly hunks: string }[] {
  return patch.split(/^(?=diff --git )/m).flatMap((section) => {
    const [, removed, added] = /^--- (.+?)\t?\n\+\+\+ (.+?)\t?$/m.exec(section) ?? [];
    const path = added === '/dev/null' ? removed : added;
    return path ? [{ path: displayPath(path.replace(/^"(.*)"$/, '$1'), cwd), hunks: section.trimEnd() }] : [];
  });
}

/** What a call that hasn't run yet would change in files, as far as its agent says it. */
export function acpPlannedChange(toolCall: Readonly<Record<string, unknown>> | null, cwd: string): ToolOutput | undefined {
  const diffs = (Array.isArray(toolCall?.['content']) ? toolCall['content'] : []).map(asRecord).filter((entry) => entry?.['type'] === 'diff');
  const edits = diffs.flatMap((diff): PlannedEdit[] => {
    const { path, oldText, newText } = diff ?? {};
    return typeof path === 'string' && typeof newText === 'string' ? [{ path, before: typeof oldText === 'string' ? oldText : undefined, after: newText }] : [];
  });
  if (edits.length > 0) return plannedChange(edits, cwd);
  return diffOutput(diffs.flatMap((diff) => {
    const patch = asRecord(diff?.['patch'])?.['text'];
    return typeof patch === 'string' ? filesOfPatch(patch, cwd) : [];
  }));
}

/**
 * What is shown under a finished call: what has changed in the files, or else what it answered. Of a
 * failed one only the answer is shown. `textBefore` looks up what was in a file before the call.
 */
export function acpToolOutput(
  call: AcpToolCallState,
  cwd: string,
  textBefore: (path: string) => string | undefined = () => undefined,
): ToolOutput | undefined {
  const text = extractAcpPlainText(call.content, MAX_TOOL_OUTPUT_KEPT_CHARS) || extractAcpPlainText(call.rawOutput, MAX_TOOL_OUTPUT_KEPT_CHARS);
  if (acpFinalStatus(call.status) === 'error') return text ? { kind: 'text', text } : undefined;
  const diffs = (Array.isArray(call.content) ? call.content : []).map(asRecord).filter((entry) => entry?.['type'] === 'diff');
  const edits = diffs.flatMap((diff): Edit[] => {
    const { path, oldText, newText } = diff ?? {};
    if (typeof path !== 'string' || typeof newText !== 'string') return [];
    return [{ path, before: typeof oldText === 'string' ? oldText : '', after: newText }];
  });
  const lines = linesOfEdits(edits, cwd, call.rawInput, textBefore);
  const changed = diffOutput([
    ...edits.map(({ path, before, after }, i) => ({
      path: displayPath(path, cwd),
      hunks: (lines[i]!.length > 0 ? lines[i]! : [0]).map((line) => diffText(before, after, line)).join('\n'),
    })),
    ...diffs.flatMap((diff) => {
      const patch = asRecord(diff?.['patch'])?.['text'];
      return typeof patch === 'string' ? filesOfPatch(patch, cwd) : [];
    }),
  ]);
  if (changed) return changed;
  if (text) return { kind: 'text', text };
  return call.kind === 'edit' && acpFinalStatus(call.status) === 'done'
    ? { kind: 'text', text: 'The agent did not say what it changed.' }
    : undefined;
}
