import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContainedRunResult } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, type ToolExecutionContext } from './index.ts';

function makeContext(workspaceRoot: string): ToolExecutionContext {
  return {
    sessionId: 'sess_unconfined_test',
    workspaceRoot,
    signal: new AbortController().signal,
    hasOsContainment: () => false,
  };
}

describe('exec tool unconfined-host containment warning', () => {
  test('surfaces containmentWarning in tool output across verbosities, empty stdout, and non-zero exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-exec-unconfined-'));
    let nextResult: ContainedRunResult = {
      exitCode: 0,
      stdout: 'hello from host\n',
      stderr: '',
      timedOut: false,
      aborted: false,
      truncated: false,
      durationMs: 5,
      sandboxedWithBwrap: false,
      sandboxBackend: 'none',
      containmentStatus: 'unavailable',
      containmentWarning: 'OS containment was requested but is unavailable on linux (bwrap missing); running on host with sanitized environment.',
    };

    try {
      const tools = createBuiltinCoreTools({
        runContainedImpl: async () => nextResult,
      });
      const execTool = tools.find((t) => t.name === 'exec')!;
      const ctx = makeContext(dir);

      // 1. Standard verbosity includes warning banner + stdout + summary indicator
      const stdRes = await execTool.execute({ command: 'echo hello' }, ctx);
      expect(stdRes.ok).toBe(true);
      expect(stdRes.output).toContain('[warning: unconfined host]');
      expect(stdRes.output).toContain('OS containment was requested but is unavailable on linux');
      expect(stdRes.output).toContain('hello from host');
      expect(stdRes.summary).toContain('unconfined host');

      // 2. count_only verbosity still preserves the unconfined warning banner
      const countRes = await execTool.execute({ command: 'echo hello', verbosity: 'count_only' }, ctx);
      expect(countRes.ok).toBe(true);
      expect(countRes.output).toContain('[warning: unconfined host]');
      expect(countRes.output).toContain('bwrap missing');

      // 3. verbose JSON includes sandboxed=false, sandbox_boundary='none', sandbox_note, and warnings
      const verboseRes = await execTool.execute({ command: 'echo hello', verbosity: 'verbose' }, ctx);
      expect(verboseRes.ok).toBe(true);
      const parsed = JSON.parse(verboseRes.output) as {
        sandboxed: boolean;
        sandbox_boundary: string;
        sandbox_note?: string;
        warnings?: string[];
      };
      expect(parsed.sandboxed).toBe(false);
      expect(parsed.sandbox_boundary).toBe('none');
      expect(parsed.sandbox_note).toContain('bwrap missing');
      expect(parsed.warnings?.[0]).toContain('bwrap missing');

      // 4. Empty stdout does NOT replace the warning with "(no output)"
      nextResult = { ...nextResult, stdout: '' };
      const emptyRes = await execTool.execute({ command: 'true' }, ctx);
      expect(emptyRes.ok).toBe(true);
      expect(emptyRes.output).toContain('[warning: unconfined host]');
      expect(emptyRes.output).not.toBe('(no output)');

      // 5. Non-zero exit code still surfaces the warning in output and summary
      nextResult = { ...nextResult, exitCode: 2, stderr: 'boom\n' };
      const failRes = await execTool.execute({ command: 'false' }, ctx);
      expect(failRes.ok).toBe(false);
      expect(failRes.output).toContain('[warning: unconfined host]');
      expect(failRes.output).toContain('boom');
      expect(failRes.summary).toContain('unconfined host');

      // 6. sandboxBackend='none' without explicit containmentWarning still emits fallback unconfined warning
      nextResult = {
        exitCode: 0,
        stdout: 'fallback-ok\n',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 3,
        sandboxedWithBwrap: false,
        sandboxBackend: 'none',
      };
      const fallbackRes = await execTool.execute({ command: 'echo fallback-ok' }, ctx);
      expect(fallbackRes.ok).toBe(true);
      expect(fallbackRes.output).toContain('[warning: unconfined host]');
      expect(fallbackRes.output).toContain('bwrap, Seatbelt, or Landlock');

      // 7. Sandboxed execution (bwrap) emits NO unconfined warning
      nextResult = {
        exitCode: 0,
        stdout: 'sandboxed-ok\n',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 4,
        sandboxedWithBwrap: true,
        sandboxBackend: 'bwrap',
        containmentStatus: 'active',
      };
      const sandboxedRes = await execTool.execute({ command: 'echo sandboxed-ok' }, ctx);
      expect(sandboxedRes.ok).toBe(true);
      expect(sandboxedRes.output).toBe('sandboxed-ok');
      expect(sandboxedRes.output).not.toContain('unconfined host');
      expect(sandboxedRes.summary).toBe('exit 0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
