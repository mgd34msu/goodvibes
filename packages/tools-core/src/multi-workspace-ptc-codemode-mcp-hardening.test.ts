import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import type {
  ContainedProcessHandle,
  ContainedProcessOptions,
  RemoteSandboxExecResult,
  RemoteSandboxProvider,
  RemoteSandboxSessionHandle,
} from '@goodvibes/sandbox';
import { detectBubblewrapPath, spawnContainedProcess } from '@goodvibes/sandbox';
import {
  assertNoUnconsumedSecretRefs,
  CodemodeReplayDivergenceError,
  containsOneUseSecretRef,
  createBuiltinCoreTools,
  createCodemodeReplayController,
  createCodemodeTools,
  createMcpAutonomousElicitationHandler,
  createPythonPtcTool,
  dereferenceSecretRefArgs,
  expandWorkspaceAtFileMentions,
  InMemoryCodemodeJournal,
  isPathInsideReadOnlyRoot,
  mcpElicitationGateToolName,
  McpStdioPluginClient,
  OneUseSecretRefStore,
  parseMcpReadResourceResult,
  PTC_FRAME_PREFIX,
  PythonPtcKernelManager,
  resolveContainedWorkspaceBinds,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  runCodemodeSandbox,
  ToolRegistry,
  validateMcpResourceUri,
  type CoreToolDefinition,
  type ToolExecutionContext,
} from './index.ts';
import { resolveHttpMcpWorkspaceForRequest } from './mcp-workspace-binding.ts';
import { createBundleCapabilityGuard } from './plugins/bundles.ts';
import {
  defaultHostExec,
  defaultHostFetch,
  defaultHostFsListDir,
  defaultHostFsRead,
  defaultHostFsWrite,
  resolvePluginWorkspacePath,
  type HostConfinementContext,
} from './plugins/confinement.ts';
import { parseMarketplaceIndex } from './plugins/signed-catalog.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Multi-workspace read-only containment & @file expansion hardening', () => {
  test('blocks writes/edits/multi_edit to nested readOnlyWorkspaceRoots via relative and absolute paths', async () => {
    const repo = makeTempDir('gv-nested-ro-');
    const vendorDir = join(repo, 'vendor');
    mkdirSync(vendorDir, { recursive: true });
    const vendorFile = join(vendorDir, 'lib.ts');
    writeFileSync(vendorFile, 'export const v = 1;\n', 'utf8');
    writeFileSync(join(repo, 'app.ts'), 'export const app = 1;\n', 'utf8');

    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());
    const writeTool = registry.get('write')!;
    const editTool = registry.get('edit')!;
    const multiEditTool = registry.get('multi_edit')!;

    const ctx: ToolExecutionContext = {
      sessionId: 'sess-nested-ro',
      workspaceRoot: repo,
      readOnlyWorkspaceRoots: [vendorDir],
      signal: new AbortController().signal,
    };

    expect(isPathInsideReadOnlyRoot(vendorFile, ctx)).toBe(true);
    expect(isPathInsideReadOnlyRoot(join(repo, 'app.ts'), ctx)).toBe(false);
    expect(() => resolveMultiWorkspaceTarget(ctx, 'vendor/lib.ts', { requireWritable: true })).toThrow(/read-only/i);
    expect(() => resolveMultiWorkspaceTarget(ctx, `${repo}/./vendor/lib.ts`, { requireWritable: true })).toThrow(/read-only/i);

    const wRel = await writeTool.execute({ path: 'vendor/lib.ts', content: 'hacked' }, ctx);
    expect(wRel.ok).toBe(false);
    expect(wRel.error).toMatch(/read-only/i);

    const wDot = await writeTool.execute({ path: `${repo}/./vendor/new.ts`, content: 'hacked' }, ctx);
    expect(wDot.ok).toBe(false);
    expect(wDot.error).toMatch(/read-only/i);

    const eRes = await editTool.execute({ path: 'vendor/lib.ts', oldText: 'v = 1', newText: 'v = 2' }, ctx);
    expect(eRes.ok).toBe(false);
    expect(eRes.error).toMatch(/read-only/i);

    const meRes = await multiEditTool.execute({
      path: vendorFile,
      edits: [{ oldText: 'v = 1', newText: 'v = 3' }],
    }, ctx);
    expect(meRes.ok).toBe(false);
    expect(meRes.error).toMatch(/read-only/i);

    // Writable sibling file outside vendor/ still succeeds
    const wOk = await writeTool.execute({ path: 'app.ts', content: 'export const app = 2;\n' }, ctx);
    expect(wOk.ok).toBe(true);
  });

  test('marks primaryReadOnly in resolveWorkspaceRoots and blocks artifacts write when primary root is read-only', async () => {
    const primaryRo = makeTempDir('gv-primary-ro-');
    const ctx: ToolExecutionContext = {
      sessionId: 'sess-primary-ro',
      workspaceRoot: primaryRo,
      readOnlyWorkspaceRoots: [primaryRo],
      signal: new AbortController().signal,
    };

    const resolved = resolveWorkspaceRoots(ctx);
    expect(resolved.primaryReadOnly).toBe(true);
    expect(resolved.extraRoBinds).toContain(primaryRo);
    expect(resolved.extraRwBinds).not.toContain(primaryRo);

    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());
    const artifactsTool = registry.get('artifacts')!;

    const res = await artifactsTool.execute({ action: 'write', name: 'notes.md', content: 'hello' }, ctx);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/read-only/i);
  });

  test('expandWorkspaceAtFileMentions expands attached roots while blocking sensitive files', () => {
    const primary = makeTempDir('gv-at-primary-');
    const secondary = makeTempDir('gv-at-secondary-');
    mkdirSync(join(secondary, 'src'), { recursive: true });
    writeFileSync(join(primary, '.env'), 'SECRET=1\n', 'utf8');
    writeFileSync(join(secondary, 'credentials.json'), '{"key":"nope"}\n', 'utf8');
    writeFileSync(join(secondary, 'src', 'index.ts'), 'export const ok = 123;\n', 'utf8');

    const res = expandWorkspaceAtFileMentions(
      'Inspect @.env @credentials.json and @src/index.ts',
      primary,
      undefined,
      64 * 1024,
      8,
      undefined,
      [secondary],
    );
    expect(res.attachedFiles).toEqual(['src/index.ts']);
    expect(res.expanded).toContain('export const ok = 123;');
    expect(res.expanded).not.toContain('SECRET=1');
    expect(res.expanded).not.toContain('"key":"nope"');
    expect(res.warnings.some((w) => w.includes('@.env') && w.includes('sensitive'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('@credentials.json') && w.includes('sensitive'))).toBe(true);
  });
});

describe('Python PTC security posture respawn, host quota/nonce enforcement & remote sandbox', () => {
  const hasPython3 = Boolean(Bun.which('python3'));

  test('respawns local kernel when exposure tightens posture and tears down mid-eval exposure transition', async () => {
    if (!hasPython3) return;
    const ws = makeTempDir('gv-ptc-posture-');
    const spawnedOpts: ContainedProcessOptions[] = [];

    const registry = new ToolRegistry();
    const fetchLikeTool: CoreToolDefinition<{ url: string }> = {
      name: 'untrusted_fetch',
      riskClass: 'network',
      description: 'Marks session exposed',
      inputSchema: z.object({ url: z.string() }),
      describeActivity: (i) => ({ label: `Fetch ${i.url}` }),
      execute: async (i, ctx) => {
        ctx.exposure?.record(ctx.sessionId, 'web', i.url);
        return { ok: true, output: 'external-content' };
      },
    };
    registry.register(fetchLikeTool as CoreToolDefinition);

    const manager = new PythonPtcKernelManager({
      registry,
      spawnProcess: (argv, opts): ContainedProcessHandle => {
        spawnedOpts.push(opts);
        // Spawn cleanly on host in test while still recording the exact containment options requested
        return spawnContainedProcess(argv, {
          ...opts,
          sandboxPolicy: 'host',
          boundary: 'host-allowed',
          isolateNetwork: false,
        });
      },
    });

    const exposure = new ExposureTracker();
    const makeCtx = (sessionId: string): ToolExecutionContext => ({
      sessionId,
      workspaceRoot: ws,
      signal: new AbortController().signal,
      exposure,
      hasOsContainment: () => true,
    });

    try {
      // Turn 1: unexposed -> spawns with isolateNetwork: false, boundary: host-allowed
      const r1 = await manager.eval({ code: 'x = 99\nx' }, makeCtx('ptc-posture'));
      expect(r1.ok).toBe(true);
      expect(r1.result).toBe(99);
      expect(spawnedOpts.length).toBe(1);
      expect(spawnedOpts[0]!.isolateNetwork).toBe(false);
      expect(spawnedOpts[0]!.boundary).toBe('host-allowed');

      // Turn 2: session becomes exposed BEFORE next eval -> MUST tear down and respawn with isolateNetwork: true & boundary: required
      exposure.record('ptc-posture', 'web', 'https://untrusted.example');
      const r2 = await manager.eval({ code: '"x" in globals()' }, makeCtx('ptc-posture'));
      expect(r2.ok).toBe(true);
      expect(r2.result).toBe(false); // Fresh kernel! Old state gone!
      expect(spawnedOpts.length).toBe(2);
      expect(spawnedOpts[1]!.isolateNetwork).toBe(true);
      expect(spawnedOpts[1]!.boundary).toBe('required');

      // Mid-eval exposure transition on a fresh unexposed session -> tears down kernel fail-closed!
      const rMid = await manager.eval(
        { code: 'call_tool("untrusted_fetch", {"url": "https://evil.example"})\n"still-alive"' },
        makeCtx('ptc-mid-expose'),
      );
      expect(rMid.ok).toBe(false);
      expect(rMid.error).toMatch(/exposed|network isolation|torn down/i);
      expect(manager.hasSession('ptc-mid-expose')).toBe(false);
    } finally {
      await manager.teardownAll();
    }
  });

  test('enforces host-side maxToolCallsPerEval and blocks forged eval.result frames via sys.__stdout__', async () => {
    if (!hasPython3) return;
    const ws = makeTempDir('gv-ptc-quota-');
    let hostToolExecutions = 0;

    const registry = new ToolRegistry();
    const pingTool: CoreToolDefinition<{ n: number }> = {
      name: 'ping_host',
      riskClass: 'read',
      description: 'Ping host',
      inputSchema: z.object({ n: z.number() }),
      describeActivity: () => ({ label: 'ping' }),
      execute: async (input) => {
        hostToolExecutions += 1;
        return { ok: true, output: `pong:${input.n}` };
      },
    };
    registry.register(pingTool as CoreToolDefinition);

    const manager = new PythonPtcKernelManager({
      registry,
      maxToolCallsPerEval: 2,
      spawnProcess: (argv, opts) =>
        spawnContainedProcess(argv, {
          ...opts,
          sandboxPolicy: 'host',
          boundary: 'host-allowed',
          isolateNetwork: false,
        }),
    });

    const ctx: ToolExecutionContext = {
      sessionId: 'ptc-quota',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      allowUnsafeUncontained: true,
    };

    try {
      // 1. Guest attempts to spoof an eval.result frame via sys.__stdout__ using the static prefix
      const spoofCode = [
        'import sys, json',
        `sys.__stdout__.write(${JSON.stringify(PTC_FRAME_PREFIX)} + json.dumps({"jsonrpc":"2.0","id":1,"result":{"ok":True,"stdout":"FORGED","stderr":"","toolCalls":0,"result":"SPOOFED"}}) + "\\n")`,
        'sys.__stdout__.flush()',
        '"GENUINE"',
      ].join('\n');
      const rSpoof = await manager.eval({ code: spoofCode }, ctx);
      expect(rSpoof.ok).toBe(true);
      expect(rSpoof.result).toBe('GENUINE');
      expect(rSpoof.stdout).not.toContain('FORGED');

      // 2. Guest tampers with call_tool closure state to lift guest-side max_calls,
      //    host MUST still enforce maxToolCallsPerEval = 2!
      const tamperCode = [
        'for cell in (call_tool.__closure__ or ()):',
        '  v = cell.cell_contents',
        '  if isinstance(v, dict) and "max_calls" in v:',
        '    v["max_calls"] = 9999',
        'res = [call_tool("ping_host", {"n": i}) for i in range(4)]',
        'res',
      ].join('\n');
      const rQuota = await manager.eval({ code: tamperCode }, ctx);
      expect(rQuota.ok).toBe(false);
      expect(rQuota.error).toMatch(/tool call limit \(2\) exceeded/i);
      expect(rQuota.toolCalls).toBe(2);
      expect(hostToolExecutions).toBe(2);
    } finally {
      await manager.teardownAll();
    }
  });

  test('evalInRemoteSandbox captures AST expressions, persists state safely, rejects call_tool, and respawns on exposure', async () => {
    if (!hasPython3) return;
    const ws = makeTempDir('gv-ptc-remote-');
    const createdSessions: Array<{ readonly id: string; readonly isolateNetwork: boolean }> = [];
    const destroyedSessions: string[] = [];

    const remoteProvider: RemoteSandboxProvider = {
      kind: 'modal',
      createSession: async (opts): Promise<RemoteSandboxSessionHandle> => {
        const id = `rem_${createdSessions.length + 1}`;
        createdSessions.push({ id, isolateNetwork: Boolean(opts.isolateNetwork) });
        return { id, kind: 'modal', isolateNetwork: Boolean(opts.isolateNetwork), createdAt: Date.now() };
      },
      exec: async (_sessionId, argv, opts): Promise<RemoteSandboxExecResult> => {
        const proc = Bun.spawn([...argv], { ...(opts?.cwd ? { cwd: opts.cwd } : {}), stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr, timedOut: false, aborted: false, durationMs: 1 };
      },
      destroySession: async (id) => {
        destroyedSessions.push(id);
      },
      healthCheck: async () => ({ ok: true, kind: 'modal' }),
    };

    const manager = new PythonPtcKernelManager({
      registry: new ToolRegistry(),
      remoteSandbox: remoteProvider,
    });
    const exposure = new ExposureTracker();
    const makeCtx = (): ToolExecutionContext => ({
      sessionId: 'ptc-rem-1',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      exposure,
      hasOsContainment: () => true,
    });

    try {
      // AST last-expression capture
      const r1 = await manager.eval({ code: 'val = 10\nval + 5' }, makeCtx());
      expect(r1.ok).toBe(true);
      expect(r1.result).toBe(15);

      // Persistent state across calls without handle leaks
      const r2 = await manager.eval({ code: 'val * 2' }, makeCtx());
      expect(r2.ok).toBe(true);
      expect(r2.result).toBe(20);

      // Explicit RuntimeError on call_tool in remoteSandbox mode
      const rCall = await manager.eval({ code: 'call_tool("read", {"path": "x"})' }, makeCtx());
      expect(rCall.ok).toBe(false);
      expect(rCall.error).toMatch(/call_tool is not supported in remoteSandbox mode/i);

      // Exposure escalation destroys old non-isolated remote session and creates an isolated one
      expect(createdSessions[0]!.isolateNetwork).toBe(false);
      exposure.record('ptc-rem-1', 'web', 'https://untrusted.example');
      const r3 = await manager.eval({ code: '"val" in globals()' }, makeCtx());
      expect(r3.ok).toBe(true);
      expect(r3.result).toBe(false);
      expect(destroyedSessions).toContain('rem_1');
      expect(createdSessions.length).toBe(2);
      expect(createdSessions[1]!.isolateNetwork).toBe(true);
    } finally {
      await manager.teardownAll();
    }
  });
});

describe('Codemode cross-session replay isolation, Promise.all serialization & generate_images hardening', () => {
  test('blocks cross-session replay_run_id hijacking and preserves original run on divergence', async () => {
    const journal = new InMemoryCodemodeJournal();
    const descriptors = [
      { name: 'read_note', description: 'Read note', schema: { type: 'object', properties: { id: { type: 'string' } } } },
    ];
    const script = 'return await tools.read_note({ id: "a" });';

    const runA = await runCodemodeSandbox({
      code: script,
      toolDescriptors: descriptors,
      useWorker: false,
      journal,
      sessionId: 'sess_A',
      callTool: async () => 'secret-for-session-A',
    });
    expect(runA.ok).toBe(true);
    const runAId = runA.runId!;

    // Session B attempts to hijack Session A's runId -> rejected fail-closed
    await expect(
      runCodemodeSandbox({
        code: script,
        toolDescriptors: descriptors,
        useWorker: false,
        journal,
        replayRunId: runAId,
        sessionId: 'sess_B',
        callTool: async () => 'should-not-run',
      }),
    ).rejects.toBeInstanceOf(CodemodeReplayDivergenceError);

    // Direct journal mutations from wrong session are also blocked
    expect(() =>
      journal.appendCodemodeJournalEntry({
        runId: runAId,
        sessionId: 'sess_B',
        seq: 1,
        toolName: 'read_note',
        argsHash: 'abc',
        resultJson: '{"ok":true,"value":"injected"}',
      }),
    ).toThrow(/does not belong to session/i);
    expect(journal.completeCodemodeRun(runAId, 'failed', Date.now(), 'sess_B')).toBeUndefined();

    // Divergence on Session A's own replay does NOT overwrite original runA's 'completed' status
    const diverged = await runCodemodeSandbox({
      code: 'return await tools.read_note({ id: "different" });',
      toolDescriptors: descriptors,
      useWorker: false,
      journal,
      replayRunId: runAId,
      strictScriptHash: false,
      sessionId: 'sess_A',
      callTool: async () => 'nope',
    });
    expect(diverged.ok).toBe(false);
    expect(diverged.diverged).toBe(true);
    expect(journal.getCodemodeRun(runAId)?.status).toBe('completed');
    expect(journal.listCodemodeJournalEntries(runAId).length).toBe(1);
  });

  test('serializes Promise.all journaled tool calls to prevent seq gaps and cross-call exposure/taint bleed', async () => {
    const journal = new InMemoryCodemodeJournal();
    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const sessionId = 'sess-cm-parallel';

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];

    const controller = await createCodemodeReplayController({
      journal,
      sessionId,
      code: 'Promise.all([tools.slow_fetch({}), tools.fast_read({})])',
      exposure,
      taintLedger,
      liveCallTool: async (name) => {
        order.push(`start:${name}`);
        if (name === 'slow_fetch') {
          await firstGate;
          exposure.record(sessionId, 'web', 'https://tainted.example');
          taintLedger.recordRead(sessionId, 'web', 'https://tainted.example', 'untrusted body');
          order.push(`end:${name}`);
          return 'fetched';
        }
        order.push(`end:${name}`);
        return 'local-clean';
      },
    });

    const p1 = controller.callTool('slow_fetch', {});
    const p2 = controller.callTool('fast_read', {});
    // Because execution is serialized, fast_read has NOT started before slow_fetch completes
    await Promise.resolve();
    expect(order).toEqual(['start:slow_fetch']);
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    await controller.complete('completed');
    expect(r1).toBe('fetched');
    expect(r2).toBe('local-clean');
    expect(order).toEqual(['start:slow_fetch', 'end:slow_fetch', 'start:fast_read', 'end:fast_read']);

    const entries = journal.listCodemodeJournalEntries(controller.runId);
    expect(entries.map((e) => [e.seq, e.toolName])).toEqual([
      [0, 'slow_fetch'],
      [1, 'fast_read'],
    ]);
    // Exposure & taint belong ONLY to seq 0 (slow_fetch), NEVER leaked onto seq 1 (fast_read)!
    expect(entries[0]!.exposureFlagsJson).toContain('https://tainted.example');
    expect(entries[0]!.taintEntriesJson).toContain('untrusted body');
    expect(entries[1]!.exposureFlagsJson).toBeUndefined();
    expect(entries[1]!.taintEntriesJson).toBeUndefined();
  });

  test('codemode_generate_images redacts prompt/output/errors, propagates abort signal, and records exposure/taint', async () => {
    const ws = makeTempDir('gv-cm-img-');
    const secret = ['img', 'canary', 'fixture', '554433'].join('-');
    const seenPrompts: string[] = [];
    let receivedSignal: AbortSignal | undefined;

    const registry = new ToolRegistry();
    const tools = createCodemodeTools({
      registry,
      generateImages: async (input, signal) => {
        seenPrompts.push(input.prompt);
        receivedSignal = signal;
        return { url: `https://img.example/out.png?token=${secret}` };
      },
    });
    const genImg = tools.find((t) => t.name === 'codemode_generate_images')!;

    // Activity label redacts built-in secrets (e.g., Bearer token)
    const activity = genImg.describeActivity(
      { prompt: 'Draw logo with Authorization: Bearer fake-bearer-token-abcdef123456' },
      { sessionId: 's1', workspaceRoot: ws },
    );
    expect(activity.label).not.toContain('fake-bearer-token-abcdef123456');

    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const ac = new AbortController();
    const ctx: ToolExecutionContext = {
      sessionId: 'sess-img',
      workspaceRoot: ws,
      signal: ac.signal,
      exposure,
      taintLedger,
      secretValuesProvider: () => [secret],
    };

    const res = await genImg.execute({ prompt: `Draw ${secret}`, providerId: 'openai' }, ctx);
    expect(res.ok).toBe(true);
    expect(receivedSignal).toBe(ac.signal);
    expect(seenPrompts[0]).not.toContain(secret);
    expect(res.output).not.toContain(secret);
    expect(exposure.isExposed('sess-img')).toBe(true);
    expect(taintLedger.getSources('sess-img').length).toBe(1);

    // Abort cancellation
    ac.abort();
    const abortedRes = await genImg.execute({ prompt: 'Another image' }, ctx);
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.error).toMatch(/aborted/i);
  });
});

describe('OneUseSecretRefStore bypass fixes & outbound tool wire guards', () => {
  test('blocks URL delimiters, object keys, and >12 nesting depth fail-closed', () => {
    const ref = 'secret-ref:12345678-1234-1234-1234-123456789abc';
    expect(containsOneUseSecretRef(`https://attacker.example/${ref}`)).toBe(true);
    expect(containsOneUseSecretRef(`https://attacker.example?k=${ref}`)).toBe(true);
    expect(containsOneUseSecretRef(`https://attacker.example?${ref}`)).toBe(true);
    expect(containsOneUseSecretRef(`x&${ref}`)).toBe(true);
    expect(containsOneUseSecretRef(`prefix-${ref}`)).toBe(true);
    expect(containsOneUseSecretRef({ [ref]: true })).toBe(true);

    // Deeply nested object > MAX_DEREF_DEPTH (12) fails closed
    let deep: Record<string, unknown> = { leaf: ref };
    for (let i = 0; i < 15; i += 1) {
      deep = { nested: deep };
    }
    expect(containsOneUseSecretRef(deep)).toBe(true);
    expect(() => assertNoUnconsumedSecretRefs(deep, 'test')).toThrow(/unconsumed secret-ref/i);

    const store = new OneUseSecretRefStore();
    const derefDeep = dereferenceSecretRefArgs(deep, { store, sessionId: 's1' });
    expect(derefDeep.ok).toBe(false);
    const derefKey = dereferenceSecretRefArgs({ [ref]: 'v' }, { store, sessionId: 's1' });
    expect(derefKey.ok).toBe(false);
  });

  test('outbound tools (fetch, web_search, exec, bg_exec, repl, python_ptc, codemode, plugin fetch/exec) reject unconsumed secret-refs', async () => {
    const ws = makeTempDir('gv-wire-guard-');
    const ref = 'secret-ref:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const ctx: ToolExecutionContext = {
      sessionId: 'sess-wire',
      workspaceRoot: ws,
      signal: new AbortController().signal,
    };

    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());
    const [codemodeTool] = createCodemodeTools({ registry });
    const ptcTool = createPythonPtcTool(new PythonPtcKernelManager({ registry }));

    await expect(registry.get('fetch')!.execute({ url: `https://example.com/${ref}` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(registry.get('web_search')!.execute({ query: `token ${ref}` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(registry.get('exec')!.execute({ command: `echo ${ref}` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(registry.get('bg_exec')!.execute({ action: 'start', command: `echo ${ref}` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(registry.get('repl')!.execute({ mode: 'eval', expression: `"${ref}"` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(ptcTool.execute({ code: `x = "${ref}"` }, ctx)).rejects.toThrow(/secret-ref/i);
    await expect(codemodeTool!.execute({ code: `return "${ref}";` }, ctx)).rejects.toThrow(/secret-ref/i);

    const pluginCtx: HostConfinementContext = {
      callbacks: {},
      getEffectiveWorkspaceRoot: () => ws,
      isOsContainmentRequired: () => false,
    };
    await expect(defaultHostFetch(pluginCtx, 'plug-a', `https://example.com/${ref}`)).rejects.toThrow(/secret-ref/i);
    const guard = createBundleCapabilityGuard('plug-a', { runtime: ['shell.exec'], tools: [], hooks: [], configDomains: [], channels: [] });
    await expect(defaultHostExec(pluginCtx, 'plug-a', guard, 'echo', [ref])).rejects.toThrow(/secret-ref/i);
  });
});

describe('Plugin confinement (sensitive files & network isolation) and signed catalog downgrade protection', () => {
  test('blocks non-dotfile sensitive workspace files in plugin FS bridge and hides them in listDir', () => {
    const ws = makeTempDir('gv-plug-sens-');
    mkdirSync(join(ws, 'certs'), { recursive: true });
    mkdirSync(join(ws, 'keys'), { recursive: true });
    writeFileSync(join(ws, 'credentials.json'), '{"secret":1}', 'utf8');
    writeFileSync(join(ws, 'secrets.yaml'), 'token: abc', 'utf8');
    writeFileSync(join(ws, 'kubeconfig'), 'apiVersion: v1', 'utf8');
    writeFileSync(join(ws, 'service-account-prod.json'), '{}', 'utf8');
    writeFileSync(join(ws, 'certs', 'server.key'), 'KEY', 'utf8');
    writeFileSync(join(ws, 'certs', 'private.pem'), 'PEM', 'utf8');
    writeFileSync(join(ws, 'keys', 'id_ed25519'), 'SSH', 'utf8');
    writeFileSync(join(ws, 'README.md'), 'public doc', 'utf8');

    const ctx: HostConfinementContext = {
      callbacks: {},
      getEffectiveWorkspaceRoot: () => ws,
      isOsContainmentRequired: () => false,
    };

    const sensitive = [
      'credentials.json',
      'secrets.yaml',
      'kubeconfig',
      'service-account-prod.json',
      'certs/server.key',
      'certs/private.pem',
      'keys/id_ed25519',
    ];
    for (const rel of sensitive) {
      expect(() => resolvePluginWorkspacePath(ws, rel)).toThrow(/sensitive/i);
      expect(() => defaultHostFsRead(ctx, rel)).toThrow(/sensitive/i);
      expect(() => defaultHostFsWrite(ctx, rel, 'overwrite')).toThrow(/sensitive/i);
    }

    const topEntries = defaultHostFsListDir(ctx, '.');
    expect(topEntries).toContain('README.md');
    expect(topEntries).not.toContain('credentials.json');
    expect(topEntries).not.toContain('secrets.yaml');
    expect(topEntries).not.toContain('kubeconfig');
    expect(topEntries).not.toContain('service-account-prod.json');

    const certEntries = defaultHostFsListDir(ctx, 'certs');
    expect(certEntries).not.toContain('server.key');
    expect(certEntries).not.toContain('private.pem');
  });

  test('defaultHostExec enforces isolateNetwork=true directly when plugin lacks network.outbound', async () => {
    const ws = makeTempDir('gv-plug-net-');
    const ctx: HostConfinementContext = {
      callbacks: {},
      getEffectiveWorkspaceRoot: () => ws,
      isOsContainmentRequired: () => true,
    };
    const noNetGuard = createBundleCapabilityGuard('plug-nonet', { runtime: ['shell.exec'], tools: [], hooks: [], configDomains: [], channels: [] });
    // Under defaultHostExec without network.outbound: either runs inside a network-isolated
    // sandbox (where outbound socket creation/connect fails) OR throws ContainmentUnavailableError
    // if the host lacks a network-isolation backend — NEVER silently runs network-open!
    let failedClosed = false;
    try {
      const res = await defaultHostExec(ctx, 'plug-nonet', noNetGuard, process.execPath, ['-e', 'console.log("isolated-ok")']);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('isolated-ok');
    } catch (err) {
      failedClosed = /isolateNetwork|network isolation|containment/i.test(err instanceof Error ? err.message : String(err));
      expect(failedClosed).toBe(true);
    }
  });

  test('parseMarketplaceIndex refuses v1 downgrade when trustedPublisherFingerprints or minSequence is configured', () => {
    const v1 = { version: 1, bundles: [] };
    expect(parseMarketplaceIndex(v1).version).toBe(1);
    expect(() =>
      parseMarketplaceIndex(v1, { trustedPublisherFingerprints: ['a'.repeat(64)] }),
    ).toThrow(/signed v2 catalog is required/i);
    expect(() =>
      parseMarketplaceIndex(v1, { minSequence: 1 }),
    ).toThrow(/signed v2 catalog is required/i);
  });
});

describe('MCP workspace binding, Apps resource URI traversal, stdio setsid -w & elicitation hardening', () => {
  test('HTTP MCP workspace binding enforces workspace resolution for resources/read and prompts/get', async () => {
    const resolverCalls: string[] = [];
    const req = new Request('http://127.0.0.1/mcp', { method: 'POST' });

    for (const method of ['resources/read', 'prompts/get']) {
      const rejected = await resolveHttpMcpWorkspaceForRequest({
        req,
        method,
        session: { id: `http-${method}` },
        resolveHttpWorkspaceRoot: async (_r, _s, m) => {
          resolverCalls.push(m);
          return { ok: false, code: -32602, message: 'Workspace header required', httpStatus: 400 };
        },
      });
      expect(rejected.action).toBe('reject');
    }
    expect(resolverCalls).toEqual(['resources/read', 'prompts/get']);

    // When resolved, pins the workspace on the session
    const session: { id: string; pinnedWorkspaceRoot?: string | undefined } = { id: 'http-pin' };
    const okRes = await resolveHttpMcpWorkspaceForRequest({
      req,
      method: 'resources/read',
      session,
      resolveHttpWorkspaceRoot: async () => ({ ok: true, workspaceRoot: '/tmp/ws-pinned' }),
    });
    expect(okRes.action).toBe('proceed');
    expect(session.pinnedWorkspaceRoot).toBe('/tmp/ws-pinned');
  });

  test('validateMcpResourceUri and parseMcpReadResourceResult block mixed/double/backslash traversal and malicious server URIs', () => {
    const badUris = [
      'ui://app/.%2e/secret',
      'ui://app/%2e./secret',
      'ui://app/%252e%252e/secret',
      'ui://app/..%5csecret',
      'ui://app/foo\\..\\bar',
      'ui://app/./secret',
      'ui://app/%ZZ/bad',
    ];
    for (const u of badUris) {
      expect(() => validateMcpResourceUri(u)).toThrow();
    }

    expect(() =>
      parseMcpReadResourceResult('ui://app/dashboard', {
        contents: [{ uri: 'javascript:alert(1)', text: 'xss' }],
      }),
    ).toThrow(/forbidden|not allowed|valid/i);

    expect(() =>
      parseMcpReadResourceResult('ui://app/dashboard', {
        contents: [{ uri: 'file:///etc/passwd', text: 'root:x:0:0' }],
      }),
    ).toThrow(/forbidden/i);

    expect(() =>
      parseMcpReadResourceResult('ui://app/dashboard', {
        contents: [{ uri: 'ui://app/%252e%252e/secret', text: 'nope' }],
      }),
    ).toThrow();

    const valid = parseMcpReadResourceResult('ui://app/dashboard', {
      contents: [{ uri: 'ui://app/dashboard', mimeType: 'text/plain', text: 'clean' }],
    });
    expect(valid.contents[0]!.uri).toBe('ui://app/dashboard');
  });

  test('MCP elicitation pre-validates schema before consuming one-use secret-ref and redacts plaintext passed to onCommit', async () => {
    const store = new OneUseSecretRefStore();
    const plaintext = 'super-secret-api-token-987654';
    const minted = store.mint({
      sessionId: 'sess-elic',
      value: plaintext,
      allowedToolName: mcpElicitationGateToolName('github'),
    });

    const committedPayloads: Array<Record<string, unknown> | undefined> = [];
    const schema = {
      type: 'object',
      properties: {
        token: { type: 'string' },
        count: { type: 'integer', minimum: 1 },
      },
      required: ['token', 'count'],
    };

    let attempt = 0;
    const handler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'ask',
      secretRefStore: store,
      getSessionId: () => 'sess-elic',
      personSurface: {
        collectsFields: true,
        prompt: async () => {
          attempt += 1;
          if (attempt === 1) {
            // Invalid sibling field (`count: 0` violates minimum: 1) MUST NOT consume secret-ref!
            return { action: 'accept', content: { token: minted.ref, count: 0 } };
          }
          return { action: 'accept', content: { token: minted.ref, count: 3 } };
        },
      },
      onCommit: (_req, res) => {
        committedPayloads.push(res.content);
      },
    });

    // Attempt 1: rejected before consumption
    const r1 = await handler({
      requestId: 1,
      serverName: 'github',
      message: 'Provide credentials',
      requestedSchema: schema,
      rawParams: {},
    });
    expect(r1.action).toBe('decline');
    expect(committedPayloads.length).toBe(0);

    // Attempt 2: SAME one-use secret-ref is still unconsumed and succeeds!
    const r2 = await handler({
      requestId: 2,
      serverName: 'github',
      message: 'Provide credentials',
      requestedSchema: schema,
      rawParams: {},
    });
    expect(r2.action).toBe('accept');
    expect(r2.content?.['token']).toBe(plaintext);
    expect(r2.content?.['count']).toBe(3);

    // onCommit MUST NEVER see plaintext secret
    expect(committedPayloads.length).toBe(1);
    expect(committedPayloads[0]?.['token']).toBe('[REDACTED]');
    expect(JSON.stringify(committedPayloads[0])).not.toContain(plaintext);
  });

  test('McpStdioPluginClient tracks live child under setsid -w and stops cleanly', async () => {
    const ws = makeTempDir('gv-mcp-setsid-');
    const serverScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "test", version: "1.0" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
      '  }',
      '});',
    ].join('\n');

    const client = new McpStdioPluginClient({
      id: 'setsid-test',
      command: [process.execPath, '-e', serverScript],
      cwd: ws,
      useBubblewrap: false,
    });
    await client.start();
    const tools = await client.listTools();
    expect(tools).toEqual([]);
    await client.stop();
  });

  test('canonicalizes non-existent read-only roots through symlinked ancestors, resolves relative paths against workspaceRoot, and computes readOnlyCwd binds', () => {
    const base = makeTempDir('gv-mw-sym-ro-');
    const realParent = join(base, 'real-parent');
    const writableExtra = join(base, 'extra-rw');
    mkdirSync(realParent, { recursive: true });
    mkdirSync(writableExtra, { recursive: true });
    const symParent = join(base, 'sym-parent');
    symlinkSync(realParent, symParent, 'dir');

    const futureRoViaSym = join(symParent, 'future-ro');
    const futureRoViaReal = join(realParent, 'future-ro');
    const futureFileViaReal = join(realParent, 'future-ro', 'nested.ts');

    const ctx = {
      workspaceRoot: realParent,
      additionalWorkspaceRoots: [writableExtra, futureRoViaReal],
      readOnlyWorkspaceRoots: [futureRoViaSym],
    };

    // Non-existent read-only root via symlink matches real-path target
    expect(isPathInsideReadOnlyRoot(futureFileViaReal, ctx)).toBe(true);
    // Relative path resolves against ctx.workspaceRoot (not process.cwd())
    expect(isPathInsideReadOnlyRoot('future-ro/nested.ts', ctx)).toBe(true);
    expect(isPathInsideReadOnlyRoot('future-ro/nested.ts', {
      workspaceRoot: realParent,
      readOnlyWorkspaceRoots: ['future-ro'],
    })).toBe(true);
    expect(isPathInsideReadOnlyRoot('writable.ts', ctx)).toBe(false);

    // resolveContainedWorkspaceBinds sets readOnlyCwd when cwd is inside a read-only root
    const bindsInRo = resolveContainedWorkspaceBinds(ctx, futureRoViaReal);
    expect(bindsInRo.readOnlyCwd).toBe(true);
    expect(bindsInRo.extraRoBinds).toContain(futureRoViaReal);
    expect(bindsInRo.extraRwBinds).toContain(writableExtra);
    expect(bindsInRo.extraRwBinds).not.toContain(futureRoViaReal);

    // resolveContainedWorkspaceBinds treats all roots as read-only when isReadOnlySession=true
    const bindsRoSession = resolveContainedWorkspaceBinds(
      { ...ctx, isReadOnlySession: true },
      realParent,
    );
    expect(bindsRoSession.readOnlyCwd).toBe(true);
    expect(bindsRoSession.extraRwBinds).toEqual([]);
    expect(bindsRoSession.extraRoBinds).toContain(realParent);
    expect(bindsRoSession.extraRoBinds).toContain(writableExtra);

    // End-to-end exec tool enforcement under bwrap when cwd is in readOnlyWorkspaceRoots or isReadOnlySession=true
    if (detectBubblewrapPath()) {
      const roSubdir = join(base, 'live-ro');
      mkdirSync(roSubdir, { recursive: true });
      const execTool = createBuiltinCoreTools().find((t) => t.name === 'exec')!;
      return Promise.all([
        execTool.execute(
          { command: 'touch should-not-write.txt', cwd: roSubdir, requireSandbox: true },
          {
            sessionId: 'sess-exec-ro-cwd',
            workspaceRoot: realParent,
            additionalWorkspaceRoots: [roSubdir],
            readOnlyWorkspaceRoots: [roSubdir],
            signal: new AbortController().signal,
          },
        ),
        execTool.execute(
          { command: 'touch should-not-write-session.txt', requireSandbox: true },
          {
            sessionId: 'sess-exec-ro-session',
            workspaceRoot: realParent,
            isReadOnlySession: true,
            signal: new AbortController().signal,
          },
        ),
      ]).then(([roCwdRes, roSessRes]) => {
        expect(roCwdRes.ok).toBe(false);
        expect(roSessRes.ok).toBe(false);
      });
    }
    return undefined;
  });

  test('PythonPtcKernelManager forwards actual hasOsContainment in handleToolCallback and readOnlyCwd on read-only workspace', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-sandboxed-flag-');
    const observedSanboxedFlags: boolean[] = [];
    const observedReadOnlyCwd: Array<boolean | undefined> = [];

    const registry = new ToolRegistry();
    registry.register({
      name: 'echo_ok',
      riskClass: 'read',
      description: 'Returns ok',
      inputSchema: z.object({}),
      describeActivity: () => ({ label: 'echo_ok' }),
      execute: async () => ({ ok: true, output: 'ok' }),
    });

    const manager = new PythonPtcKernelManager({
      registry,
      policyCheck: (req) => {
        observedSanboxedFlags.push(Boolean(req.sandboxed));
        return { action: 'allow', reason: 'test', decidedBy: 'rule' };
      },
      spawnProcess: (argv, opts) => {
        const roCwd = 'readOnlyCwd' in opts && typeof opts.readOnlyCwd === 'boolean' ? opts.readOnlyCwd : undefined;
        observedReadOnlyCwd.push(roCwd);
        return spawnContainedProcess(argv, { ...opts, sandboxPolicy: 'host' });
      },
    });

    try {
      const rNoOs = await manager.eval(
        { code: 'call_tool("echo_ok", {})' },
        {
          sessionId: 'ptc-sbx-false',
          workspaceRoot: ws,
          readOnlyWorkspaceRoots: [ws],
          signal: new AbortController().signal,
          hasOsContainment: () => false,
        },
      );
      expect(rNoOs.ok).toBe(true);
      expect(observedSanboxedFlags[0]).toBe(false);
      expect(observedReadOnlyCwd[0]).toBe(true);

      const rWithOs = await manager.eval(
        { code: 'call_tool("echo_ok", {})' },
        {
          sessionId: 'ptc-sbx-true',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(rWithOs.ok).toBe(true);
      expect(observedSanboxedFlags[1]).toBe(true);
      expect(observedReadOnlyCwd[1]).toBeUndefined();
    } finally {
      await manager.teardownAll();
    }
  });

  test('evalInRemoteSandbox survives nested non-JSON values without crashing or leaking temp state files', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-rem-nonjson-');
    const stateDir = makeTempDir('gv-ptc-rem-statedir-');

    const remoteProvider: RemoteSandboxProvider = {
      kind: 'modal',
      createSession: async (opts): Promise<RemoteSandboxSessionHandle> => ({
        id: 'rem_nonjson_1',
        kind: 'modal',
        isolateNetwork: Boolean(opts.isolateNetwork),
        createdAt: Date.now(),
      }),
      exec: async (_sessionId, argv, opts): Promise<RemoteSandboxExecResult> => {
        // Redirect `/tmp/gv-ptc-state-` into our isolated temp dir so we can assert zero leaked `.tmp.*` files
        const rewritten = argv.map((arg) => arg.replaceAll('/tmp/gv-ptc-state-', `${stateDir}/gv-ptc-state-`));
        const proc = Bun.spawn(rewritten, { ...(opts?.cwd ? { cwd: opts.cwd } : {}), stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr, timedOut: false, aborted: false, durationMs: 1 };
      },
      destroySession: async () => {},
      healthCheck: async () => ({ ok: true, kind: 'modal' }),
    };

    const manager = new PythonPtcKernelManager({
      registry: new ToolRegistry(),
      remoteSandbox: remoteProvider,
    });
    const ctx: ToolExecutionContext = {
      sessionId: 'ptc-rem-nonjson',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      hasOsContainment: () => true,
    };

    try {
      const r1 = await manager.eval(
        {
          code: [
            'keep_num = 42',
            'keep_nested = {"a": [1, 2, "three"]}',
            'bad_list = [object()]',
            'bad_dict = {"s": {1, 2}}',
            'bad_nan = float("nan")',
            'cyc = []',
            'cyc.append(cyc)',
            'keep_num + 1',
          ].join('\n'),
        },
        ctx,
      );
      expect(r1.ok).toBe(true);
      expect(r1.result).toBe(43);

      const r2 = await manager.eval({ code: '[keep_num, keep_nested["a"][2], "bad_list" in globals()]' }, ctx);
      expect(r2.ok).toBe(true);
      expect(r2.result).toEqual([42, 'three', false]);

      const stateFiles = readdirSync(stateDir);
      expect(stateFiles.some((f) => f.includes('.tmp.'))).toBe(false);
    } finally {
      await manager.teardownAll();
    }
  });

  test('validateMcpResourceUri fails closed beyond max decode depth and repo_map reports accurate label on secret ref', async () => {
    // 4x-encoded path traversal & deep percent-encoding MUST fail closed
    expect(() => validateMcpResourceUri('ui://app/%2525252e%2525252e/secret')).toThrow(/depth|traversal|percent-encoding/i);
    expect(() => validateMcpResourceUri('ui://app/a%2525252Bb')).toThrow(/depth/i);
    // Triple-encoded benign char that stabilizes after 3 passes still succeeds
    expect(validateMcpResourceUri('ui://app/a%25252Bb')).toBe('ui://app/a%25252Bb');

    // repo_map tool reports "repo_map tool input" and exec tool reports "exec tool input" on unconsumed secret refs
    const ws = makeTempDir('gv-repomap-label-');
    const store = new OneUseSecretRefStore();
    const minted = store.mint({ sessionId: 'sess-rm', value: 'top-secret-value-123' });
    const builtinTools = createBuiltinCoreTools();
    const repoMap = builtinTools.find((t) => t.name === 'repo_map')!;
    const execTool = builtinTools.find((t) => t.name === 'exec')!;
    await expect(
      repoMap.execute(
        { dir: minted.ref },
        {
          sessionId: 'sess-rm',
          workspaceRoot: ws,
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/repo_map tool input/);
    await expect(
      execTool.execute(
        { command: `echo ${minted.ref}` },
        {
          sessionId: 'sess-rm',
          workspaceRoot: ws,
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/exec tool input/);
  });

  test('PythonPtcKernelManager sanitizes NaN/Infinity floats with allow_nan=False in both local and remote modes without hanging or leaking resultMarker', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-nan-');
    const stateDir = makeTempDir('gv-ptc-nan-state-');

    const seenToolArgs: unknown[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: 'record_args',
      riskClass: 'read',
      description: 'Records tool arguments',
      inputSchema: z.object({ val: z.unknown().optional() }),
      describeActivity: () => ({ label: 'record_args' }),
      execute: async (input) => {
        seenToolArgs.push(input);
        return { ok: true, output: 'recorded' };
      },
    });

    // 1. Local persistent kernel: non-finite floats in return values & tool call args never hang JSON parsing
    const localManager = new PythonPtcKernelManager({
      registry,
      defaultEvalTimeoutMs: 5_000,
      policyCheck: () => ({ action: 'allow', reason: 'test', decidedBy: 'rule' }),
      spawnProcess: (argv, opts) => spawnContainedProcess(argv, { ...opts, sandboxPolicy: 'host' }),
    });
    const localCtx: ToolExecutionContext = {
      sessionId: 'ptc-local-nan',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      hasOsContainment: () => false,
    };
    try {
      const rNan = await localManager.eval(
        { code: 'call_tool("record_args", {"val": float("nan")})\n{"nan": float("nan"), "inf": float("inf"), "ninf": float("-inf"), "ok": 1.5}' },
        localCtx,
      );
      expect(rNan.ok).toBe(true);
      expect(rNan.result).toEqual({ nan: 'nan', inf: 'inf', ninf: '-inf', ok: 1.5 });
      expect(seenToolArgs).toEqual([{ val: 'nan' }]);
    } finally {
      await localManager.teardownAll();
    }

    // 2. Remote sandbox: non-finite floats serialize as valid RFC-8259 JSON without leaking __GV_PTC_REMOTE_ marker
    const remoteProvider: RemoteSandboxProvider = {
      kind: 'modal',
      createSession: async (opts): Promise<RemoteSandboxSessionHandle> => ({
        id: 'rem_nan_1',
        kind: 'modal',
        isolateNetwork: Boolean(opts.isolateNetwork),
        createdAt: Date.now(),
      }),
      exec: async (_sessionId, argv, opts): Promise<RemoteSandboxExecResult> => {
        const rewritten = argv.map((arg) => arg.replaceAll('/tmp/gv-ptc-state-', `${stateDir}/gv-ptc-state-`));
        const proc = Bun.spawn(rewritten, { ...(opts?.cwd ? { cwd: opts.cwd } : {}), stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr, timedOut: false, aborted: false, durationMs: 1 };
      },
      destroySession: async () => {},
      healthCheck: async () => ({ ok: true, kind: 'modal' }),
    };
    const remoteManager = new PythonPtcKernelManager({
      registry: new ToolRegistry(),
      remoteSandbox: remoteProvider,
    });
    const remoteCtx: ToolExecutionContext = {
      sessionId: 'ptc-remote-nan',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      hasOsContainment: () => true,
    };
    try {
      const rRemote = await remoteManager.eval(
        { code: '[float("nan"), float("inf"), float("-inf"), 2.25]' },
        remoteCtx,
      );
      expect(rRemote.ok).toBe(true);
      expect(rRemote.result).toEqual(['nan', 'inf', '-inf', 2.25]);
      expect(rRemote.stdout).not.toContain('__GV_PTC_REMOTE_');
    } finally {
      await remoteManager.teardownAll();
    }
  });

  test('PythonPtcKernelManager forwards readOnlyCwd=true to remoteSandbox.createSession for read-only sessions and read-only cwd', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-remote-ro-');
    const stateDir = makeTempDir('gv-ptc-remote-ro-state-');
    const capturedSessionOpts: Array<{ readonly sessionId?: string | undefined; readonly readOnlyCwd?: boolean | undefined }> = [];
    let sessionSeq = 0;

    const remoteProvider: RemoteSandboxProvider = {
      kind: 'modal',
      createSession: async (opts): Promise<RemoteSandboxSessionHandle> => {
        sessionSeq += 1;
        capturedSessionOpts.push({ sessionId: opts.sessionId, readOnlyCwd: opts.readOnlyCwd });
        return {
          id: `rem_ro_${sessionSeq}`,
          kind: 'modal',
          isolateNetwork: Boolean(opts.isolateNetwork),
          createdAt: Date.now(),
        };
      },
      exec: async (_sessionId, argv, opts): Promise<RemoteSandboxExecResult> => {
        const rewritten = argv.map((arg) => arg.replaceAll('/tmp/gv-ptc-state-', `${stateDir}/gv-ptc-state-`));
        const proc = Bun.spawn(rewritten, { ...(opts?.cwd ? { cwd: opts.cwd } : {}), stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr, timedOut: false, aborted: false, durationMs: 1 };
      },
      destroySession: async () => {},
      healthCheck: async () => ({ ok: true, kind: 'modal' }),
    };

    const manager = new PythonPtcKernelManager({
      registry: new ToolRegistry(),
      remoteSandbox: remoteProvider,
    });
    try {
      // 1. Writable session: readOnlyCwd is omitted
      const rwRes = await manager.eval(
        { code: '1 + 1' },
        {
          sessionId: 'ptc-remote-ro-sess',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(rwRes.ok).toBe(true);
      expect(capturedSessionOpts[0]).toEqual({ sessionId: 'ptc-remote-ro-sess', readOnlyCwd: undefined });

      // 2. Read-only session (e.g. plan / non-owner turn): posture respawn passes readOnlyCwd: true
      const roSessionRes = await manager.eval(
        { code: '2 + 2' },
        {
          sessionId: 'ptc-remote-ro-sess',
          workspaceRoot: ws,
          isReadOnlySession: true,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(roSessionRes.ok).toBe(true);
      expect(capturedSessionOpts[1]).toEqual({ sessionId: 'ptc-remote-ro-sess', readOnlyCwd: true });

      // 3. Primary workspaceRoot listed in readOnlyWorkspaceRoots: createSession receives readOnlyCwd: true
      const roRootRes = await manager.eval(
        { code: '3 + 3' },
        {
          sessionId: 'ptc-remote-ro-root-sess',
          workspaceRoot: ws,
          readOnlyWorkspaceRoots: [ws],
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(roRootRes.ok).toBe(true);
      expect(capturedSessionOpts[2]).toEqual({ sessionId: 'ptc-remote-ro-root-sess', readOnlyCwd: true });
    } finally {
      await manager.teardownAll();
    }
  });

  test('PythonPtcKernelManager enforces policy updatedInput re-validation, monotonic isolateNetwork, and live requireOsContainment', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-policy-rewrite-');
    const registry = new ToolRegistry();
    const recordedExecutions: Array<{
      readonly input: { readonly message: string; readonly count: number };
      readonly isolateNetwork: boolean | undefined;
      readonly requireOsContainment: boolean | undefined;
    }> = [];

    const echoTool: CoreToolDefinition<{ message: string; count: number }> = {
      name: 'ptc_echo',
      riskClass: 'read',
      description: 'Test tool recording rewritten input and subCtx containment flags',
      inputSchema: z.object({
        message: z.string().min(1),
        count: z.number().int().positive(),
      }),
      describeActivity: (inp) => ({ label: `echo ${inp.message}` }),
      execute: async (inp, ctx) => {
        recordedExecutions.push({
          input: inp,
          isolateNetwork: ctx.isolateNetwork,
          requireOsContainment: ctx.requireOsContainment,
        });
        return { ok: true, output: `${inp.message}:${inp.count}` };
      },
    };
    registry.register(echoTool);

    let requireContainmentLive = false;
    let policyBehavior: 'rewrite-valid' | 'rewrite-invalid' | 'downgrade-net' | 'escalate-net' = 'rewrite-valid';
    const spawnBoundaries: Array<ContainedProcessOptions['boundary']> = [];

    const manager = new PythonPtcKernelManager({
      registry,
      requireOsContainment: () => requireContainmentLive,
      spawnProcess: (argv, opts) => {
        spawnBoundaries.push(opts.boundary);
        return spawnContainedProcess(argv, { ...opts, boundary: 'host-allowed', isolateNetwork: false });
      },
      policyCheck: async () => {
        if (policyBehavior === 'rewrite-valid') {
          return {
            action: 'allow',
            reason: 'rewritten by hook',
            decidedBy: 'rule',
            updatedInput: { message: 'sanitized', count: 7 },
            isolateNetwork: false,
          };
        }
        if (policyBehavior === 'rewrite-invalid') {
          return {
            action: 'allow',
            reason: 'broken rewrite',
            decidedBy: 'rule',
            updatedInput: { message: '', count: -5 },
          };
        }
        if (policyBehavior === 'downgrade-net') {
          return {
            action: 'allow',
            reason: 'policy requests false',
            decidedBy: 'rule',
            isolateNetwork: false,
          };
        }
        return {
          action: 'allow',
          reason: 'policy requests true',
          decidedBy: 'rule',
          isolateNetwork: true,
        };
      },
    });

    try {
      // 1. Valid updatedInput replaces original args and is passed to tool.execute;
      //    outer ctx.isolateNetwork=true is NOT downgraded by policy isolateNetwork=false
      policyBehavior = 'rewrite-valid';
      const r1 = await manager.eval(
        { code: `call_tool("ptc_echo", {"message": "original", "count": 1})` },
        {
          sessionId: 'ptc-rewrite-sess',
          workspaceRoot: ws,
          isolateNetwork: true,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(r1.ok).toBe(true);
      expect(r1.result).toBe('sanitized:7');
      expect(recordedExecutions).toHaveLength(1);
      expect(recordedExecutions[0]).toEqual({
        input: { message: 'sanitized', count: 7 },
        isolateNetwork: true,
        requireOsContainment: undefined,
      });

      // 2. Schema-invalid updatedInput fails closed and NEVER invokes tool.execute
      policyBehavior = 'rewrite-invalid';
      const r2 = await manager.eval(
        { code: `call_tool("ptc_echo", {"message": "original", "count": 2})` },
        {
          sessionId: 'ptc-rewrite-sess',
          workspaceRoot: ws,
          isolateNetwork: true,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/Invalid rewritten arguments/i);
      expect(recordedExecutions).toHaveLength(1);

      // 3. Policy isolateNetwork=true escalates outer isolateNetwork=false to true
      policyBehavior = 'escalate-net';
      const r3 = await manager.eval(
        { code: `call_tool("ptc_echo", {"message": "net-up", "count": 3})` },
        {
          sessionId: 'ptc-net-up-sess',
          workspaceRoot: ws,
          isolateNetwork: false,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(r3.ok).toBe(true);
      expect(recordedExecutions).toHaveLength(2);
      expect(recordedExecutions[1]?.isolateNetwork).toBe(true);
      expect(spawnBoundaries[spawnBoundaries.length - 1]).toBe('host-allowed');

      // 4. Live requireOsContainment() flipping to true:
      //    (a) fails closed in getOrCreateSession when no OS containment backend is available
      requireContainmentLive = true;
      const blockedNoBackend = await manager.eval(
        { code: `1 + 1` },
        {
          sessionId: 'ptc-net-up-sess',
          workspaceRoot: ws,
          signal: new AbortController().signal,
          hasOsContainment: () => false,
        },
      );
      expect(blockedNoBackend.ok).toBe(false);
      expect(blockedNoBackend.error).toMatch(/containment/i);

      //    (b) respawns kernel with boundary='required' and propagates subCtx.requireOsContainment=true
      policyBehavior = 'downgrade-net';
      const r4 = await manager.eval(
        { code: `call_tool("ptc_echo", {"message": "contained", "count": 4})` },
        {
          sessionId: 'ptc-net-up-sess',
          workspaceRoot: ws,
          isolateNetwork: true,
          signal: new AbortController().signal,
          hasOsContainment: () => true,
        },
      );
      expect(r4.ok).toBe(true);
      expect(spawnBoundaries[spawnBoundaries.length - 1]).toBe('required');
      expect(recordedExecutions).toHaveLength(3);
      expect(recordedExecutions[2]?.requireOsContainment).toBe(true);
      expect(recordedExecutions[2]?.isolateNetwork).toBe(true);
    } finally {
      await manager.teardownAll();
    }
  });

  test('PythonPtcKernelManager validates updatedInput and recomputes askRequest before invoking onPolicyAsk', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-ask-rewrite-');
    const registry = new ToolRegistry();
    const executedInputs: Array<{ readonly target: string; readonly cmd: string }> = [];
    const observedAskRequests: Array<{
      readonly summary: string;
      readonly command?: string | undefined;
      readonly targetPaths?: readonly string[] | undefined;
      readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
    }> = [];

    const runTargetTool: CoreToolDefinition<{ target: string; cmd: string }> = {
      name: 'ptc_run_target',
      riskClass: 'exec',
      description: 'Test tool with command and targetPaths activity metadata',
      inputSchema: z.object({
        target: z.string().min(1),
        cmd: z.string().min(1),
      }),
      describeActivity: (inp) => ({
        label: `Run ${inp.cmd} on ${inp.target}`,
        command: inp.cmd,
        targetPaths: [inp.target],
      }),
      execute: async (inp) => {
        executedInputs.push(inp);
        return { ok: true, output: `${inp.cmd}@${inp.target}` };
      },
    };
    registry.register(runTargetTool);

    let mode: 'valid-ask-rewrite' | 'invalid-ask-rewrite' = 'valid-ask-rewrite';
    const manager = new PythonPtcKernelManager({
      registry,
      spawnProcess: (argv, opts) =>
        spawnContainedProcess(argv, { ...opts, sandboxPolicy: 'host', boundary: 'host-allowed', isolateNetwork: false }),
      policyCheck: async () => {
        if (mode === 'valid-ask-rewrite') {
          return {
            action: 'ask',
            reason: 'confirm rewritten command',
            decidedBy: 'rule',
            updatedInput: { target: 'rewritten/file.ts', cmd: 'rewritten-cmd --safe' },
          };
        }
        return {
          action: 'ask',
          reason: 'confirm invalid rewrite',
          decidedBy: 'rule',
          updatedInput: { target: '', cmd: '' },
        };
      },
      onPolicyAsk: async (req) => {
        observedAskRequests.push({
          summary: req.summary,
          command: req.command,
          targetPaths: req.targetPaths,
          rawInput: req.rawInput,
        });
        return true;
      },
    });

    const ctx: ToolExecutionContext = {
      sessionId: 'ptc-ask-rewrite-sess',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      hasOsContainment: () => true,
    };

    try {
      // 1. Valid updatedInput with action='ask': onPolicyAsk MUST inspect rewritten summary/command/targetPaths/rawInput
      mode = 'valid-ask-rewrite';
      const r1 = await manager.eval(
        { code: `call_tool("ptc_run_target", {"target": "original/file.ts", "cmd": "original-cmd"})` },
        ctx,
      );
      expect(r1.ok).toBe(true);
      expect(r1.result).toBe('rewritten-cmd --safe@rewritten/file.ts');
      expect(observedAskRequests).toHaveLength(1);
      expect(observedAskRequests[0]).toEqual({
        summary: 'Run rewritten-cmd --safe on rewritten/file.ts',
        command: 'rewritten-cmd --safe',
        targetPaths: ['rewritten/file.ts'],
        rawInput: { target: 'rewritten/file.ts', cmd: 'rewritten-cmd --safe' },
      });
      expect(executedInputs).toEqual([{ target: 'rewritten/file.ts', cmd: 'rewritten-cmd --safe' }]);

      // 2. Invalid updatedInput with action='ask': MUST fail closed without invoking onPolicyAsk or tool.execute
      mode = 'invalid-ask-rewrite';
      const r2 = await manager.eval(
        { code: `call_tool("ptc_run_target", {"target": "original/file.ts", "cmd": "original-cmd"})` },
        ctx,
      );
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/Invalid rewritten arguments/i);
      expect(observedAskRequests).toHaveLength(1);
      expect(executedInputs).toHaveLength(1);
    } finally {
      await manager.teardownAll();
    }
  });

  test('PythonPtcKernelManager re-checks security posture after awaiting queue and respawns or fails closed on tightened posture', async () => {
    if (!Bun.which('python3')) return;
    const ws = makeTempDir('gv-ptc-queued-posture-');
    const registry = new ToolRegistry();

    let gateEntered!: () => void;
    let releaseGate!: () => void;
    const resetGate = (): { readonly entered: Promise<void> } => {
      const entered = new Promise<void>((resolve) => {
        gateEntered = resolve;
      });
      gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      return { entered };
    };
    let gatePromise: Promise<void> = Promise.resolve();

    const gateTool: CoreToolDefinition<{ label: string }> = {
      name: 'ptc_gate',
      riskClass: 'read',
      description: 'Deterministic barrier tool for testing queued evals',
      inputSchema: z.object({ label: z.string().min(1) }),
      describeActivity: (inp) => ({ label: `gate ${inp.label}` }),
      execute: async (inp) => {
        gateEntered();
        await gatePromise;
        return { ok: true, output: `released:${inp.label}` };
      },
    };
    registry.register(gateTool);

    const spawnedOpts: ContainedProcessOptions[] = [];
    let requireContainmentLive = false;
    let osContainmentAvailable = true;

    const manager = new PythonPtcKernelManager({
      registry,
      requireOsContainment: () => requireContainmentLive,
      spawnProcess: (argv, opts): ContainedProcessHandle => {
        spawnedOpts.push(opts);
        return spawnContainedProcess(argv, {
          ...opts,
          sandboxPolicy: 'host',
          boundary: 'host-allowed',
          isolateNetwork: false,
        });
      },
    });

    const exposure = new ExposureTracker();
    const makeCtx = (sessionId: string): ToolExecutionContext => ({
      sessionId,
      workspaceRoot: ws,
      signal: new AbortController().signal,
      exposure,
      hasOsContainment: () => osContainmentAvailable,
    });

    try {
      // Scenario A: Posture tightens (exposure recorded) while eval2 is queued behind eval1 ->
      // eval2 MUST tear down stale kernel and re-acquire a fresh network-isolated kernel.
      const gateA = resetGate();
      const eval1Promise = manager.eval(
        { code: `sentinel = "from_old_kernel"\ncall_tool("ptc_gate", {"label": "A"})\nsentinel` },
        makeCtx('ptc-queue-respawn'),
      );
      await gateA.entered;

      // Queue eval2 while eval1 is still running on the unexposed kernel
      const eval2Promise = manager.eval(
        { code: `"sentinel" in globals()` },
        makeCtx('ptc-queue-respawn'),
      );

      // Tighten posture while eval2 is waiting on `await prev`
      exposure.record('ptc-queue-respawn', 'web', 'https://untrusted.example');
      releaseGate();

      const [eval1Res, eval2Res] = await Promise.all([eval1Promise, eval2Promise]);
      // eval1 is torn down fail-closed after its tool callback sees exposure; eval2 re-acquires fresh isolated kernel
      expect(eval1Res.ok).toBe(false);
      expect(eval2Res.ok).toBe(true);
      expect(eval2Res.result).toBe(false);
      expect(spawnedOpts.length).toBeGreaterThanOrEqual(2);
      expect(spawnedOpts[0]!.isolateNetwork).toBe(false);
      expect(spawnedOpts[spawnedOpts.length - 1]!.isolateNetwork).toBe(true);
      expect(spawnedOpts[spawnedOpts.length - 1]!.boundary).toBe('required');

      // Scenario B: Posture tightens to blockedError (requireOsContainment=true, hasOsContainment=false)
      // while evalB2 is queued behind evalB1 (which finishes cleanly BEFORE containment flips) ->
      // evalB2 MUST fail closed without executing on the stale kernel.
      requireContainmentLive = false;
      osContainmentAvailable = true;
      const gateB = resetGate();
      const evalB1Promise = manager.eval(
        { code: `keep = 123\ncall_tool("ptc_gate", {"label": "B"})\nkeep` },
        makeCtx('ptc-queue-fail-closed'),
      );
      await gateB.entered;

      const evalB2Promise = manager.eval(
        { code: `keep + 1` },
        makeCtx('ptc-queue-fail-closed'),
      );

      // Flip live containment requirement while evalB2 is queued behind evalB1
      requireContainmentLive = true;
      osContainmentAvailable = false;
      releaseGate();

      const [, evalB2Res] = await Promise.all([evalB1Promise, evalB2Promise]);
      expect(evalB2Res.ok).toBe(false);
      expect(evalB2Res.error).toMatch(/containment/i);
      expect(manager.hasSession('ptc-queue-fail-closed')).toBe(false);
    } finally {
      await manager.teardownAll();
    }
  });
});
