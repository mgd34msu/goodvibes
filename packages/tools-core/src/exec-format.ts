/**
 * 4-level `exec` stream shaping (`count_only | minimal | standard | verbose`) with exact
 * `stdout_dropped_lines` / `stderr_dropped_lines` and non-silent omission/overflow markers,
 * lifted from `main@0793f5bee:platform/tools/exec/result-format.ts`.
 */
import type { WholeOutput } from '@goodvibes/sandbox';

export type ExecVerbosity = 'count_only' | 'minimal' | 'standard' | 'verbose';

/**
 * What a model or a script gets to see of a tool that failed: the reason, and what the tool or command had put out.
 * Tools of modules and MCP servers have only one text for both.
 */
export function toolFailureText(name: string, result: { readonly error?: string | undefined; readonly output: string }): string {
  const error = result.error?.trim() ?? '';
  const output = result.output.trimEnd();
  if (!error) return output || `Tool "${name}" failed`;
  return output && output.trim() !== error ? `${error}\n${output}` : error;
}

export const EXEC_LINES_KEPT: Readonly<Record<ExecVerbosity, number | null>> = {
  count_only: 0,
  minimal: 1,
  standard: null,
  verbose: null,
};

export interface ExecSandboxFields {
  readonly sandboxed?: boolean | undefined;
  readonly sandbox_boundary?: string | undefined;
  readonly sandbox_note?: string | undefined;
  readonly sandbox_network?: string | undefined;
  readonly sandbox_escalations?: readonly string[] | undefined;
  readonly captured_exec_availability?: string | undefined;
}

export interface ExecNoticeFields {
  readonly process_id?: string | undefined;
  readonly pid?: number | undefined;
  readonly expectation_error?: string | undefined;
  readonly timed_out?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly retries?: number | undefined;
  readonly progress_file?: string | undefined;
  readonly warnings?: readonly string[] | undefined;
  readonly left_running?: boolean | undefined;
  readonly pending_prompt?: string | undefined;
  readonly prompt_declined?: boolean | undefined;
  readonly prompts_dropped?: number | undefined;
  readonly prompt_dropped_note?: string | undefined;
  readonly tty_note?: string | undefined;
  readonly withheld_env?: readonly string[] | undefined;
}

export interface RawExecCommandResult extends ExecSandboxFields, ExecNoticeFields {
  readonly cmd: string;
  readonly exit_code: number;
  readonly success: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when only the beginning and the end are in `stdout` or `stderr`. */
  readonly stdout_whole?: WholeOutput | undefined;
  readonly stderr_whole?: WholeOutput | undefined;
  readonly duration_ms?: number | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly pty?: boolean | undefined;
  readonly prompts_answered?: number | undefined;
  readonly skipped?: boolean | undefined;
  readonly skipped_reason?: string | undefined;
  readonly denied?: boolean | undefined;
  readonly denial_reason?: string | undefined;
  readonly segments?: readonly string[] | undefined;
  readonly ast_mode?: string | undefined;
}

export interface ShapedStream {
  readonly text: string;
  readonly droppedLines: number;
}

/**
 * Shape a single `stdout` or `stderr` stream to `keptLines`, stripping a single trailing `\n`
 * so it is not double-counted as a blank line, and appending explicit non-silent markers
 * whenever lines are omitted. Of a long output, the text has only the beginning and the end: `whole` is the rest of it.
 */
export function shapeStream(
  text: string,
  stream: 'stdout' | 'stderr',
  keptLines: number | null,
  whole?: WholeOutput | undefined,
): ShapedStream {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body === '' ? [] : body.split('\n');
  const kept = keptLines === null ? lines : lines.slice(0, keptLines);
  const droppedLines = keptLines === null ? 0 : (whole?.lines ?? lines.length) - kept.length;

  const outLines = [...kept];
  if (droppedLines > 0) {
    const plural = droppedLines === 1 ? '' : 's';
    const what = kept.length === 0 ? `${droppedLines} ${stream} line${plural} omitted` : `+${droppedLines} more ${stream} line${plural}`;
    outLines.push(`[${what}, ${whole?.path ? `all of it is in ${whole.path}` : 'raise verbosity or add a filter'}]`);
  } else if (keptLines !== null && whole) {
    outLines.push(`[That is only the beginning of a line of ${whole.bytes} bytes${whole.path ? `, all of it is in ${whole.path}` : ''}]`);
  }
  return {
    text: outLines.join('\n'),
    droppedLines,
  };
}

function pickSandboxFields(r: RawExecCommandResult): ExecSandboxFields {
  return {
    ...(r.sandboxed !== undefined ? { sandboxed: r.sandboxed } : {}),
    ...(r.sandbox_boundary !== undefined ? { sandbox_boundary: r.sandbox_boundary } : {}),
    ...(r.sandbox_note !== undefined ? { sandbox_note: r.sandbox_note } : {}),
    ...(r.sandbox_network !== undefined ? { sandbox_network: r.sandbox_network } : {}),
    ...(r.sandbox_escalations !== undefined ? { sandbox_escalations: r.sandbox_escalations } : {}),
    ...(r.captured_exec_availability !== undefined ? { captured_exec_availability: r.captured_exec_availability } : {}),
  };
}

function pickNoticeFields(r: RawExecCommandResult): ExecNoticeFields {
  return {
    ...(r.process_id !== undefined ? { process_id: r.process_id } : {}),
    ...(r.pid !== undefined ? { pid: r.pid } : {}),
    ...(r.expectation_error !== undefined ? { expectation_error: r.expectation_error } : {}),
    ...(r.timed_out !== undefined ? { timed_out: r.timed_out } : {}),
    ...(r.cancelled !== undefined ? { cancelled: r.cancelled } : {}),
    ...(r.retries !== undefined ? { retries: r.retries } : {}),
    ...(r.progress_file !== undefined ? { progress_file: r.progress_file } : {}),
    ...(r.warnings !== undefined ? { warnings: r.warnings } : {}),
    ...(r.left_running !== undefined ? { left_running: r.left_running } : {}),
    ...(r.pending_prompt !== undefined ? { pending_prompt: r.pending_prompt } : {}),
    ...(r.prompt_declined !== undefined ? { prompt_declined: r.prompt_declined } : {}),
    ...(r.prompts_dropped !== undefined ? { prompts_dropped: r.prompts_dropped } : {}),
    ...(r.prompt_dropped_note !== undefined ? { prompt_dropped_note: r.prompt_dropped_note } : {}),
    ...(r.tty_note !== undefined ? { tty_note: r.tty_note } : {}),
    ...(r.withheld_env !== undefined ? { withheld_env: r.withheld_env } : {}),
  };
}

export interface FormattedExecResult extends ExecSandboxFields, ExecNoticeFields {
  readonly cmd: string;
  readonly exit_code?: number | undefined;
  readonly success: boolean;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly stdout_dropped_lines?: number | undefined;
  readonly stderr_dropped_lines?: number | undefined;
  readonly stdout_whole?: WholeOutput | undefined;
  readonly stderr_whole?: WholeOutput | undefined;
  readonly duration_ms?: number | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly pty?: boolean | undefined;
  readonly prompts_answered?: number | undefined;
  readonly skipped?: boolean | undefined;
  readonly skipped_reason?: string | undefined;
  readonly denied?: boolean | undefined;
  readonly denial_reason?: string | undefined;
  readonly segments?: readonly string[] | undefined;
  readonly ast_mode?: string | undefined;
}

/**
 * Format an `exec` command result at one of the 4 verbosity levels (`count_only | minimal | standard | verbose`).
 * Denied results are NEVER shortened by verbosity.
 */
export function formatExecResult(
  result: RawExecCommandResult,
  verbosity: ExecVerbosity = 'standard',
): FormattedExecResult {
  if (result.skipped) {
    return {
      cmd: result.cmd,
      success: false,
      skipped: true,
      ...(result.skipped_reason !== undefined ? { skipped_reason: result.skipped_reason } : {}),
    };
  }

  const sandboxFields = pickSandboxFields(result);
  const noticeFields = pickNoticeFields(result);

  if (result.denied) {
    return {
      cmd: result.cmd,
      exit_code: result.exit_code,
      success: false,
      denied: true,
      stderr: result.stderr,
      ...(result.denial_reason !== undefined ? { denial_reason: result.denial_reason } : {}),
      ...(result.stdout ? { stdout: result.stdout } : {}),
      ...(result.segments !== undefined ? { segments: result.segments } : {}),
      ...(result.ast_mode !== undefined ? { ast_mode: result.ast_mode } : {}),
      ...sandboxFields,
      ...noticeFields,
    };
  }

  const keptLines = EXEC_LINES_KEPT[verbosity];
  const shapedOut = shapeStream(result.stdout, 'stdout', keptLines, result.stdout_whole);
  const shapedErr = shapeStream(result.stderr, 'stderr', keptLines, result.stderr_whole);
  const whole = {
    ...(result.stdout_whole ? { stdout_whole: result.stdout_whole } : {}),
    ...(result.stderr_whole ? { stderr_whole: result.stderr_whole } : {}),
  };

  if (verbosity === 'count_only') {
    return {
      cmd: result.cmd,
      exit_code: result.exit_code,
      success: result.success,
      ...(shapedOut.text ? { stdout: shapedOut.text } : {}),
      ...(shapedErr.text ? { stderr: shapedErr.text } : {}),
      ...(shapedOut.droppedLines > 0 ? { stdout_dropped_lines: shapedOut.droppedLines } : {}),
      ...(shapedErr.droppedLines > 0 ? { stderr_dropped_lines: shapedErr.droppedLines } : {}),
      ...whole,
      ...sandboxFields,
      ...noticeFields,
    };
  }

  if (verbosity === 'minimal') {
    return {
      cmd: result.cmd,
      exit_code: result.exit_code,
      success: result.success,
      stdout: shapedOut.text,
      stderr: shapedErr.text,
      ...(shapedOut.droppedLines > 0 ? { stdout_dropped_lines: shapedOut.droppedLines } : {}),
      ...(shapedErr.droppedLines > 0 ? { stderr_dropped_lines: shapedErr.droppedLines } : {}),
      ...whole,
      ...sandboxFields,
      ...noticeFields,
    };
  }

  if (verbosity === 'verbose') {
    return {
      ...result,
      stdout: shapedOut.text,
      stderr: shapedErr.text,
      ...sandboxFields,
      ...noticeFields,
    };
  }

  // `standard`
  return {
    cmd: result.cmd,
    exit_code: result.exit_code,
    success: result.success,
    stdout: shapedOut.text,
    stderr: shapedErr.text,
    ...whole,
    ...(result.pty !== undefined ? { pty: result.pty } : {}),
    ...(result.prompts_answered !== undefined ? { prompts_answered: result.prompts_answered } : {}),
    ...sandboxFields,
    ...noticeFields,
  };
}
