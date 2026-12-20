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
  test('exposed sessions fail CLOSED across exec, bg_exec, and repl when OS containment is unavailable', async () => {
    const ws = makeWorkspace('gv-failclosed-');
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const execTool = reg.get('exec')!;
      const bgTool = reg.get('bg_exec')!;
      const replTool = createReplTool();

      const exposure = new ExposureTracker();
      exposure.record('s-exposed', 'web', 'https://untrusted.example/page');

      const exposedNoBackendCtx: ToolExecutionContext = {
        sessionId: 's-exposed',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        exposure,
        hasOsContainment: () => false,
      };

      // 1. exec MUST fail closed and MUST NOT execute command
      const execRes = await execTool.execute({ command: 'touch pwn-exec.txt' }, exposedNoBackendCtx);
      expect(execRes.ok).toBe(false);
      expect(execRes.error).toMatch(/exposed\/tainted session|OS sandbox containment/i);
      expect(existsSync(join(ws, 'pwn-exec.txt'))).toBe(false);

      // 2. bg_exec MUST fail closed and MUST NOT spawn process
      const bgRes = await bgTool.execute({ action: 'start', command: 'touch pwn-bg.txt' }, exposedNoBackendCtx);
      expect(bgRes.ok).toBe(false);
      expect(bgRes.error).toMatch(/exposed\/tainted session|OS sandbox containment/i);
      expect(existsSync(join(ws, 'pwn-bg.txt'))).toBe(false);

      // 3. repl (JS/TS/Python/SQL) MUST fail closed and MUST NOT evaluate expression
      const replRes = await replTool.execute(
        { mode: 'eval', runtime: 'javascript', expression: '1 + 1' },
        exposedNoBackendCtx,
      );
      expect(replRes.ok).toBe(false);
      expect(replRes.error).toMatch(/exposed\/tainted session|OS sandbox containment/i);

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

      // 4. ManagedPolicy `requireOsContainment: true` fails closed EVEN with `allowUnsafeUncontained: true`
      const managedCtx: ToolExecutionContext = {
        sessionId: 's-clean',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        requireOsContainment: true,
        allowUnsafeUncontained: true,
        hasOsContainment: () => false,
      };
      const managedExecRes = await execTool.execute({ command: 'echo should-not-run' }, managedCtx);
      expect(managedExecRes.ok).toBe(false);
      expect(managedExecRes.error).toMatch(/OS sandbox containment/i);

      const managedBgRes = await bgTool.execute({ action: 'start', command: 'echo should-not-run' }, managedCtx);
      expect(managedBgRes.ok).toBe(false);
      expect(managedBgRes.error).toMatch(/OS sandbox containment/i);

      const managedReplRes = await replTool.execute(
        { mode: 'eval', runtime: 'javascript', expression: '3 + 3' },
        managedCtx,
      );
      expect(managedReplRes.ok).toBe(false);
      expect(managedReplRes.error).toMatch(/OS sandbox containment/i);

      // 5. Non-exposed sessions without requireSandbox/requireOsContainment still run cleanly for dev/unit tests
      const nonExposedNoBackendCtx: ToolExecutionContext = {
        sessionId: 's-non-exposed',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        hasOsContainment: () => false,
      };
      const cleanExecRes = await execTool.execute({ command: 'echo dev-ok' }, nonExposedNoBackendCtx);
      expect(cleanExecRes.ok).toBe(true);
      expect(cleanExecRes.output).toContain('dev-ok');

      // 6. Explicit non-default opt-in `allowUnsafeUncontained: true` allows exposed session only when not overridden by requireSandbox/requireOsContainment
      const unsafeOptInCtx: ToolExecutionContext = {
        sessionId: 's-exposed',
        workspaceRoot: ws,
        signal: new AbortController().signal,
        exposure,
        allowUnsafeUncontained: true,
        hasOsContainment: () => false,
      };
      const optInExecRes = await execTool.execute({ command: 'echo opt-in-ok' }, unsafeOptInCtx);
      expect(optInExecRes.ok).toBe(true);
      expect(optInExecRes.output).toContain('opt-in-ok');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('resolveToolContainment enforces isolateNetwork defaults and prevents model input from weakening policy isolation', () => {
    const exposure = new ExposureTracker();
    exposure.record('s-exp', 'mcp', 'server:docs');

    // Exposed session defaults to requireBoundary=true AND isolateNetwork=true
    const expDefault = resolveToolContainment(
      { sessionId: 's-exp', exposure, hasOsContainment: () => true },
      { isolateNetwork: false },
    );
    expect(expDefault.isExposed).toBe(true);
    expect(expDefault.requireBoundary).toBe(true);
    expect(expDefault.isolateNetwork).toBe(true);
    expect(expDefault.blockedError).toBeUndefined();

    // Policy-approved `ctx.isolateNetwork: false` permits network on exposed session while keeping OS boundary required
    const expNetApproved = resolveToolContainment(
      { sessionId: 's-exp', exposure, isolateNetwork: false, hasOsContainment: () => true },
      {},
    );
    expect(expNetApproved.requireBoundary).toBe(true);
    expect(expNetApproved.isolateNetwork).toBe(false);

    // Policy-mandated `ctx.isolateNetwork: true` CANNOT be weakened by model passing `input.isolateNetwork: false`
    const policyIsolated = resolveToolContainment(
      { sessionId: 's-clean', isolateNetwork: true, hasOsContainment: () => true },
      { isolateNetwork: false },
    );
    expect(policyIsolated.isolateNetwork).toBe(true);

    // `ctx.isolateNetwork: true` without OS containment fails closed
    const policyIsolatedNoBackend = resolveToolContainment(
      { sessionId: 's-clean', isolateNetwork: true, hasOsContainment: () => false },
      {},
    );
    expect(policyIsolatedNoBackend.blockedError).toMatch(/isolateNetwork=true/i);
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
      const exposure = new ExposureTracker();
      exposure.record('s-live-exp', 'web', 'https://untrusted.example');

      // Exec in exposed session runs inside OS sandbox with network isolated (`--unshare-net` on Linux / `(deny network*)` on macOS)
      const execRes = await execTool.execute(
        {
          command: 'echo isolated-exec-ok',
          verbosity: 'verbose',
        },
        {
          sessionId: 's-live-exp',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          exposure,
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
