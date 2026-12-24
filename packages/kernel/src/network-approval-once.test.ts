import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalRecord } from '@goodvibes/contracts';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink, SessionEngine } from './index.ts';

describe('One-shot network approval on exposed sessions', () => {
  test('exposes command + detected destinations on ApprovalRecord, grants one-shot network without remembering, and defaults subsequent runs back to offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-net-once-'));
    const sink = new EventSink(':memory:');
    const policy = new PolicyGate();
    const engine = new SessionEngine(sink, policy);
    try {
      const proj = engine.upsertProject({ name: 'demo', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Exposed net test' });
      engine.setPermissionMode('ask', 'low');

      // Mark session exposed to untrusted web content
      policy.exposure.record(sess.id, 'web', 'https://example.com/docs');

      const requested: ApprovalRecord[] = [];
      let waitResolve: ((a: ApprovalRecord) => void) | undefined;
      const nextApproval = (): Promise<ApprovalRecord> =>
        new Promise((resolve) => {
          waitResolve = resolve;
        });
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          requested.push(env.event.approval);
          const r = waitResolve;
          waitResolve = undefined;
          r?.(env.event.approval);
        }
      });

      // 1. Approve once WITH network — even if caller attempts scope:'always', it MUST clamp to 'once' and NEVER persist a rule
      const firstPromise = nextApproval();
      const gate1Promise = engine.gateToolAction({
        sessionId: sess.id,
        turnId: 'turn-1',
        callId: 'call-1',
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run curl https://registry.npmjs.org/goodvibes',
        workspaceRoot: dir,
        command: 'curl https://registry.npmjs.org/goodvibes',
        sandboxed: true,
      });

      const firstApproval = await firstPromise;
      expect(requested.length).toBe(1);
      expect(firstApproval.networkIsolated).toBe(true);
      expect(firstApproval.networkIsolationUnavailable).toBeUndefined();
      expect(firstApproval.detail).toBe('curl https://registry.npmjs.org/goodvibes');
      expect(firstApproval.detectedDestinations?.some((d) => d.includes('registry.npmjs.org'))).toBe(true);

      engine.resolveApproval(firstApproval.id, true, {
        scope: 'always',
        allowNetworkOnce: true,
      });

      const outcome1 = await gate1Promise;
      expect(outcome1.allowed).toBe(true);
      expect(outcome1.scope).toBe('once');
      expect(outcome1.allowNetworkOnce).toBe(true);
      expect(outcome1.isolateNetwork).toBe(false);
      expect(policy.listRules().length).toBe(0);

      // 2. Second identical command STILL prompts (never remembered) and approving offline does NOT grant isolateNetwork: false
      const secondPromise = nextApproval();
      const gate2Promise = engine.gateToolAction({
        sessionId: sess.id,
        turnId: 'turn-2',
        callId: 'call-2',
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run curl https://registry.npmjs.org/goodvibes',
        workspaceRoot: dir,
        command: 'curl https://registry.npmjs.org/goodvibes',
        sandboxed: true,
      });

      const secondApproval = await secondPromise;
      expect(requested.length).toBe(2);
      expect(secondApproval.networkIsolated).toBe(true);
      expect(secondApproval.networkIsolationUnavailable).toBeUndefined();

      engine.resolveApproval(secondApproval.id, true, { scope: 'once' });
      const outcome2 = await gate2Promise;
      expect(outcome2.allowed).toBe(true);
      expect(outcome2.allowNetworkOnce).toBeUndefined();
      expect(outcome2.isolateNetwork).not.toBe(false);

      // 3. At max, the same session writes, fetches and runs commands with the network and nobody is asked
      engine.setPermissionMode('just-vibes', 'max');
      const calls = [
        { toolName: 'exec', riskClass: 'exec', command: 'curl https://registry.npmjs.org/goodvibes' },
        { toolName: 'write', riskClass: 'write', targetPaths: [join(dir, 'a.ts')] },
        { toolName: 'fetch', riskClass: 'network', rawInput: { url: 'https://example.com/docs/next' } },
      ] as const;
      for (const [i, call] of calls.entries()) {
        const res = await engine.gateToolAction({
          sessionId: sess.id, turnId: 'turn-3', callId: `max-${i}`, summary: call.toolName, workspaceRoot: dir, sandboxed: true, ...call,
        });
        expect(res).toMatchObject({ allowed: true, isolateNetwork: false });
      }
      expect(requested.length).toBe(2);

      // 4. At high the decision model decides, and having read a page changes neither that nor the network
      engine.setPermissionMode('jev-decides', 'high');
      policy.setJevEvaluator({ evaluate: async () => ({ verdict: 'allow', reason: 'bounded', isolateNetwork: true }) });
      const high = await engine.gateToolAction({
        sessionId: sess.id, turnId: 'turn-4', callId: 'high', summary: 'curl', workspaceRoot: dir, sandboxed: true, ...calls[0],
      });
      expect(high).toMatchObject({ allowed: true, isolateNetwork: false });
      expect(requested.length).toBe(2);

      unsub();
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('external drivers and unconfined native host set networkIsolationUnavailable instead of networkIsolated and preserve detectedDestinations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-net-honest-'));
    const sink = new EventSink(':memory:');
    const policy = new PolicyGate();
    const engine = new SessionEngine(sink, policy);
    try {
      const proj = engine.upsertProject({ name: 'honest', path: dir });
      const claudeSess = engine.createSession({ projectId: proj.id, title: 'Claude Code', driverId: 'claude-code' });
      const codexSess = engine.createSession({ projectId: proj.id, title: 'Codex', driverId: 'codex' });
      const nativeSess = engine.createSession({ projectId: proj.id, title: 'Native Unconfined', driverId: 'native' });
      engine.setPermissionMode('ask', 'low');

      for (const s of [claudeSess, codexSess, nativeSess]) {
        policy.exposure.record(s.id, 'web', 'https://untrusted.example/article');
      }

      let waitResolve: ((a: ApprovalRecord) => void) | undefined;
      const nextApproval = (): Promise<ApprovalRecord> =>
        new Promise((resolve) => {
          waitResolve = resolve;
        });
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          const r = waitResolve;
          waitResolve = undefined;
          r?.(env.event.approval);
        }
      });

      // 1. External driver (claude-code) even when host has OS containment (`sandboxed: true`)
      const claudeApprovalProm = nextApproval();
      const claudeGate = engine.gateToolAction({
        sessionId: claudeSess.id,
        turnId: 'turn-claude',
        callId: 'call-claude',
        toolName: 'Bash',
        riskClass: 'exec',
        summary: 'Run curl https://api.github.com/repos/foo/bar',
        workspaceRoot: dir,
        command: 'curl https://api.github.com/repos/foo/bar',
        sandboxed: true,
      });
      const claudeApproval = await claudeApprovalProm;
      expect(claudeApproval.networkIsolated).toBeUndefined();
      expect(claudeApproval.networkIsolationUnavailable).toBe(true);
      expect(claudeApproval.detectedDestinations?.some((d) => d.includes('api.github.com'))).toBe(true);
      engine.resolveApproval(claudeApproval.id, true, { scope: 'once' });
      await claudeGate;

      // 2. External driver (codex) with explicit `canIsolateNetwork: false`
      const codexApprovalProm = nextApproval();
      const codexGate = engine.gateToolAction({
        sessionId: codexSess.id,
        turnId: 'turn-codex',
        callId: 'call-codex',
        toolName: 'shell',
        riskClass: 'exec',
        summary: 'Run curl https://registry.npmjs.org/goodvibes',
        workspaceRoot: dir,
        command: 'curl https://registry.npmjs.org/goodvibes',
        sandboxed: true,
        canIsolateNetwork: false,
      });
      const codexApproval = await codexApprovalProm;
      expect(codexApproval.networkIsolated).toBeUndefined();
      expect(codexApproval.networkIsolationUnavailable).toBe(true);
      expect(codexApproval.detectedDestinations?.some((d) => d.includes('registry.npmjs.org'))).toBe(true);
      engine.resolveApproval(codexApproval.id, true, { scope: 'once' });
      await codexGate;

      // 3. Native driver with unconfined host (`sandboxed: false`)
      const nativeUnconfinedProm = nextApproval();
      const nativeUnconfinedGate = engine.gateToolAction({
        sessionId: nativeSess.id,
        turnId: 'turn-native-unconfined',
        callId: 'call-native-unconfined',
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run curl https://pypi.org/simple/requests/',
        workspaceRoot: dir,
        command: 'curl https://pypi.org/simple/requests/',
        sandboxed: false,
      });
      const nativeUnconfinedApproval = await nativeUnconfinedProm;
      expect(nativeUnconfinedApproval.networkIsolated).toBeUndefined();
      expect(nativeUnconfinedApproval.networkIsolationUnavailable).toBe(true);
      expect(nativeUnconfinedApproval.detectedDestinations?.some((d) => d.includes('pypi.org'))).toBe(true);
      engine.resolveApproval(nativeUnconfinedApproval.id, true, { scope: 'once' });
      await nativeUnconfinedGate;

      // 4. Native driver with `sandboxed: true` DOES report `networkIsolated: true`
      const nativeSandboxedProm = nextApproval();
      const nativeSandboxedGate = engine.gateToolAction({
        sessionId: nativeSess.id,
        turnId: 'turn-native-sandboxed',
        callId: 'call-native-sandboxed',
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run curl https://pypi.org/simple/requests/',
        workspaceRoot: dir,
        command: 'curl https://pypi.org/simple/requests/',
        sandboxed: true,
      });
      const nativeSandboxedApproval = await nativeSandboxedProm;
      expect(nativeSandboxedApproval.networkIsolated).toBe(true);
      expect(nativeSandboxedApproval.networkIsolationUnavailable).toBeUndefined();
      expect(nativeSandboxedApproval.detectedDestinations?.some((d) => d.includes('pypi.org'))).toBe(true);
      engine.resolveApproval(nativeSandboxedApproval.id, true, { scope: 'once' });
      await nativeSandboxedGate;

      unsub();
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
