import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExposureTracker } from '@goodvibes/policy';
import { detectBubblewrapNetworkIsolation, detectBubblewrapPath, detectSeatbeltPath } from '@goodvibes/sandbox';
import {
  createBuiltinCoreTools,
  createReplTool,
  resolveToolContainment,
  runReplEval,
  ToolRegistry,
  type ToolExecutionContext,
} from './index.ts';

function makeWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Section 10 fail-closed OS containment & isolateNetwork propagation in tools-core', () => {
  test('a session that must be contained fails CLOSED across exec, bg_exec, and repl without OS containment, and one that read a page does not', async () => {
    const ws = makeWorkspace('gv-failclosed-');
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const execTool = reg.get('exec')!;
      const bgTool = reg.get('bg_exec')!;
      const replTool = createReplTool();

      // 1. `requireOsContainment: true` without a backend: nothing runs in exec, bg_exec or repl
      const managedCtx: ToolExecutionContext = {
        sessionId: 's-clean',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        requireOsContainment: true,
        hasOsContainment: () => false,
      };
      const managedExecRes = await execTool.execute({ command: 'touch pwn-exec.txt' }, managedCtx);
      expect(managedExecRes.ok).toBe(false);
      expect(managedExecRes.error).toMatch(/OS sandbox containment/i);
      expect(existsSync(join(ws, 'pwn-exec.txt'))).toBe(false);

      const managedBgRes = await bgTool.execute({ action: 'start', command: 'touch pwn-bg.txt' }, managedCtx);
      expect(managedBgRes.ok).toBe(false);
      expect(managedBgRes.error).toMatch(/OS sandbox containment/i);
      expect(existsSync(join(ws, 'pwn-bg.txt'))).toBe(false);

      const managedReplRes = await replTool.execute(
        { mode: 'eval', runtime: 'javascript', expression: '3 + 3' },
        managedCtx,
      );
      expect(managedReplRes.ok).toBe(false);
      expect(managedReplRes.error).toMatch(/OS sandbox containment/i);

      // Direct runReplEval with requireSandbox or isolateNetwork also fails closed without backend
      const directReplRes = await runReplEval({
        runtime: 'javascript',
        expression: '2 + 2',
        cwd: ws,
        workspaceRoot: ws,
        requireSandbox: true,
        hasOsContainment: () => false,
      });
      expect(directReplRes.ok).toBe(false);
      expect(directReplRes.error).toMatch(/OS sandbox containment/i);

      // 2. A session nothing requires containment for runs, whether it has read a page or not
      const exposure = new ExposureTracker();
      exposure.record('s-read-a-page', 'web', 'https://untrusted.example/page');
      for (const sessionId of ['s-read-a-page', 's-read-nothing']) {
        const runs = await execTool.execute({ command: 'echo runs-ok' }, {
          sessionId,
          workspaceRoot: ws,
          signal: new AbortController().signal,
          exposure,
          hasOsContainment: () => false,
        });
        expect(runs.ok).toBe(true);
        expect(runs.output).toContain('runs-ok');
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('resolveToolContainment enforces isolateNetwork defaults and prevents model input from weakening policy isolation', () => {
    expect(resolveToolContainment({ hasOsContainment: () => true })).toEqual({
      requireBoundary: false,
      isolateNetwork: false,
      hasOsContainment: true,
      useSandbox: true,
    });

    // Switched off by the user, the sandbox still holds whatever has to run in it.
    const off = { isSandboxOff: true, hasOsContainment: () => true };
    expect(resolveToolContainment(off).useSandbox).toBe(false);
    expect(resolveToolContainment(off, { requireSandbox: true }).useSandbox).toBe(true);
    expect(resolveToolContainment({ ...off, requireOsContainment: true }).useSandbox).toBe(true);
    expect(resolveToolContainment({ ...off, isolateNetwork: true }).useSandbox).toBe(true);
    expect(resolveToolContainment({ ...off, isReadOnlySession: true }).useSandbox).toBe(true);
    expect(resolveToolContainment({ ...off, readOnlyWorkspaceRoots: ['/ro'] }).useSandbox).toBe(true);

    // Policy-mandated `ctx.isolateNetwork: true` CANNOT be weakened by model passing `input.isolateNetwork: false`
    const policyIsolated = resolveToolContainment(
      { isolateNetwork: true, hasOsContainment: () => true },
      { isolateNetwork: false },
    );
    expect(policyIsolated.isolateNetwork).toBe(true);

    // A command that only doesn't need the network runs with it where nothing can keep it off, unless the call itself asks for that
    const cannotClose = { isolateNetwork: true, hasOsContainment: () => false };
    expect(resolveToolContainment(cannotClose, {})).toMatchObject({ isolateNetwork: false });
    expect(resolveToolContainment(cannotClose, {}).blockedError).toBeUndefined();
    expect(resolveToolContainment(cannotClose, { isolateNetwork: true }).blockedError).toMatch(/isolateNetwork=true/i);
  });

  test('live exec and bg_exec propagate isolateNetwork: true into OS sandbox containment', async () => {
    const hasBackend = Boolean(detectBubblewrapPath() || detectSeatbeltPath());
    if (!hasBackend) return;
    if (process.platform === 'linux' && !detectBubblewrapNetworkIsolation()) return;

    const ws = makeWorkspace('gv-live-netiso-');
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const execTool = reg.get('exec')!;
      const bgTool = reg.get('bg_exec')!;

      // Exec with isolateNetwork: true runs inside OS sandbox with network isolated (`--unshare-net` on Linux / `(deny network*)` on macOS)
      const execRes = await execTool.execute(
        {
          command: 'echo isolated-exec-ok',
          verbosity: 'verbose',
        },
        {
          sessionId: 's-live-clean',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          isolateNetwork: true,
        },
      );
      expect(execRes.ok).toBe(true);
      const parsed = JSON.parse(execRes.output) as { sandboxed: boolean; sandbox_boundary: string; stdout: string };
      expect(parsed.sandboxed).toBe(true);
      expect(parsed.sandbox_boundary).not.toBe('none');
      expect(parsed.stdout).toContain('isolated-exec-ok');

      // On Linux with bwrap --unshare-net, verify only loopback interface exists inside isolated exec (no eth0/wlan0)
      if (process.platform === 'linux') {
        const netCheck = await execTool.execute(
          { command: 'ls /sys/class/net 2>/dev/null || cat /proc/net/dev' },
          {
            sessionId: 's-live-clean',
            workspaceRoot: ws,
            signal: new AbortController().signal,
            isolateNetwork: true,
          },
        );
        expect(netCheck.ok).toBe(true);
        // Inside an unshared netns, /proc/net/dev only contains `lo`
        const procNetCheck = await execTool.execute(
          { command: 'cat /proc/net/dev' },
          {
            sessionId: 's-live-clean',
            workspaceRoot: ws,
            signal: new AbortController().signal,
            isolateNetwork: true,
          },
        );
        expect(procNetCheck.ok).toBe(true);
        const ifaceLines = procNetCheck.output
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.includes(':'))
          .map((l) => l.split(':')[0]!.trim());
        expect(ifaceLines).toEqual(['lo']);
      }

      // bg_exec with isolateNetwork: true starts inside OS sandbox cleanly
      const bgStart = await bgTool.execute(
        { action: 'start', command: 'echo bg-netiso-ok' },
        {
          sessionId: 's-live-clean',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          isolateNetwork: true,
        },
      );
      expect(bgStart.ok).toBe(true);
      expect(bgStart.output).not.toContain('(none)');
      const bgId = bgStart.summary!;
      await bgTool.execute({ action: 'stop', id: bgId }, {
        sessionId: 's-live-clean',
        workspaceRoot: ws,
        signal: new AbortController().signal,
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
