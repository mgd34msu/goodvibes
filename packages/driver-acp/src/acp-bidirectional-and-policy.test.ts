import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpAgentDriver,
  AcpHostService,
  AcpManager,
  AcpPermissionWire,
  acpChildEnvironment,
  acpConnectionParty,
  createAcpStdioHost,
  parseAcpAgentCommandEnv,
  PERMISSION_OPTIONS,
  permissionOutcomeFor,
  registerSelfAcpAgentCommand,
  getDefaultAcpAgentCommand,
  runnerCeilingRefusal,
  wellFormedPermissionOptions,
  type AcpSubprocessLike,
} from './index.ts';

function createPipeSubprocess(hostHandler: Parameters<typeof createAcpStdioHost>[0]): {
  readonly proc: AcpSubprocessLike;
  readonly host: ReturnType<typeof createAcpStdioHost>;
  readonly receivedLines: string[];
} {
  let outController!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(c) { outController = c; },
  });
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => { resolveExit = r; });
  let closed = false;
  const receivedLines: string[] = [];

  const host = createAcpStdioHost(hostHandler, {
    writeLine: (line) => {
      receivedLines.push(line);
      if (!closed) {
        try { outController.enqueue(encoder.encode(`${line}\n`)); } catch { /* closed */ }
      }
    },
  });

  const proc: AcpSubprocessLike = {
    stdin: {
      write(data: string | Uint8Array) {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of text.split('\n')) {
          if (line.trim()) void host.handleLine(line);
        }
        return text.length;
      },
      end() {
        if (!closed) {
          closed = true;
          try { outController.close(); } catch { /* ignore */ }
          resolveExit(0);
        }
      },
    },
    stdout,
    exited,
    kill() {
      if (!closed) {
        closed = true;
        try { outController.close(); } catch { /* ignore */ }
        resolveExit(0);
      }
    },
  };
  return { proc, host, receivedLines };
}

describe('Full Bidirectional ACP, Permission Wire, Runner Ceiling & Connection Party', () => {
  test('wellFormedPermissionOptions and permissionOutcomeFor never widen one-shot approvals and fail closed on ambiguity', () => {
    expect(wellFormedPermissionOptions([])).toBeNull();
    expect(wellFormedPermissionOptions([{ optionId: 'dup', kind: 'allow_once' }, { optionId: 'dup', kind: 'reject_once' }])).toBeNull();
    expect(wellFormedPermissionOptions([{ optionId: 'bad', kind: 'invalid_kind' }])).toBeNull();

    const opts = wellFormedPermissionOptions(PERMISSION_OPTIONS)!;
    expect(opts.length).toBe(4);
    expect(permissionOutcomeFor(opts, { approved: true, scope: 'once' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    // H7: Even for session/workspace/always scopes, external ACP agents MUST ONLY receive `allow_once`
    expect(permissionOutcomeFor(opts, { approved: true, scope: 'session' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    expect(permissionOutcomeFor(opts, { approved: false, scope: 'once' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' },
    });
    expect(permissionOutcomeFor(opts, { approved: false, scope: 'always' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-always' },
    });

    // One-shot approval MUST NOT widen to allow_always when allow_once is missing
    const onlyAlways = wellFormedPermissionOptions([
      { optionId: 'a1', name: 'Always', kind: 'allow_always' },
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
    ])!;
    expect(permissionOutcomeFor(onlyAlways, { approved: true, scope: 'once' })).toEqual({
      outcome: { outcome: 'cancelled' },
    });

    // Ambiguous duplicate kind -> cancelled
    const dupKinds = wellFormedPermissionOptions([
      { optionId: 'a1', name: 'A1', kind: 'allow_once' },
      { optionId: 'a2', name: 'A2', kind: 'allow_once' },
    ])!;
    expect(permissionOutcomeFor(dupKinds, { approved: true, scope: 'once' })).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  test('AcpPermissionWire enforces synchronous pre-write fence, replay protection, superseding invalidation & capacity cap', () => {
    const refused: string[] = [];
    const wire = new AcpPermissionWire({ maxPending: 2, onRefused: (r) => refused.push(r) });

    // Duplicate rpcId invalidates BOTH prior AND colliding ask (fail-closed against ask-swap races!)
    const handle1 = wire.observeIncoming('req-1', 'tc-1');
    expect(handle1.signal.aborted).toBe(false);
    const handle1Dup = wire.observeIncoming('req-1', 'tc-1b');
    expect(handle1.signal.aborted).toBe(true);
    expect(handle1Dup.signal.aborted).toBe(true);
    expect(wire.pendingCount).toBe(0);

    const frames: Record<string, unknown>[] = [];
    const staleResp = { outcome: { outcome: 'selected' as const, optionId: 'allow-always' } };
    handle1.bindDecision(staleResp);
    const staleWrite = handle1.write((f) => frames.push(f), staleResp);
    expect(staleWrite.sent).toBe(false);
    expect(staleWrite.cancelledByFence).toBe(true);
    expect(frames.length).toBe(0);

    // Colliding ask #2 emits cancelled rather than allowing selected
    const dupWrite = handle1Dup.write((f) => frames.push(f), { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(dupWrite.sent).toBe(true);
    expect(dupWrite.cancelledByFence).toBe(true);

    // Duplicate toolCallId with distinct rpcId also invalidates BOTH & evicts byId slot (no capacity leak!)
    const hToolA = wire.observeIncoming('req-ta', 'shared-tc');
    const hToolB = wire.observeIncoming('req-tb', 'shared-tc');
    expect(hToolA.signal.aborted).toBe(true);
    expect(hToolB.signal.aborted).toBe(true);
    expect(wire.pendingCount).toBe(0);

    // Valid bound decision on a clean handle writes cleanly, replay is blocked
    const hClean = wire.observeIncoming('req-clean', 'tc-clean');
    const resp = { outcome: { outcome: 'selected' as const, optionId: 'allow-once' } };
    hClean.bindDecision(resp, () => true);
    const w1 = hClean.write((f) => frames.push(f), resp);
    expect(w1).toEqual({ sent: true, cancelledByFence: false });
    expect(frames.length).toBe(2);
    const replay = hClean.write((f) => frames.push(f), resp);
    expect(replay.sent).toBe(false);

    // Unbound / mismatched object gets replaced with cancelled
    const h2 = wire.observeIncoming('req-2', 'tc-2');
    const bound = { outcome: { outcome: 'selected' as const, optionId: 'allow-once' } };
    const spoofed = { outcome: { outcome: 'selected' as const, optionId: 'allow-always' } };
    h2.bindDecision(bound);
    const wSpoof = h2.write((f) => frames.push(f), spoofed);
    expect(wSpoof.cancelledByFence).toBe(true);
    expect(frames[2]).toEqual({ jsonrpc: '2.0', id: 'req-2', result: { outcome: { outcome: 'cancelled' } } });

    // Capacity cap (maxPending = 2) rejects 3rd concurrent ask AND still emits a single cancelled frame so peer never hangs
    const hCap1 = wire.observeIncoming('cap-1', 'c1');
    wire.observeIncoming('cap-2', 'c2');
    const overCap = wire.observeIncoming('cap-3', 'c3');
    expect(overCap.signal.aborted).toBe(true);
    const overCapWrite = overCap.write((f) => frames.push(f));
    expect(overCapWrite.sent).toBe(true);
    expect(overCapWrite.cancelledByFence).toBe(true);
    expect(frames[3]).toEqual({ jsonrpc: '2.0', id: 'cap-3', result: { outcome: { outcome: 'cancelled' } } });

    // Failed synchronous admission claim cancels outgoing write
    const claimResp = { outcome: { outcome: 'selected' as const, optionId: 'allow-once' } };
    hCap1.bindDecision(claimResp, () => false);
    const claimWrite = hCap1.write((f) => frames.push(f), claimResp);
    expect(claimWrite.cancelledByFence).toBe(true);
    expect(refused.length).toBeGreaterThanOrEqual(4);
    wire.dispose();
  });

  test('runnerCeilingRefusal enforces tool families, writeScope symlinks, file:// URIs, tilde-user & execute refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-ceil-'));
    const allowedDir = join(dir, 'allowed');
    const outsideDir = join(dir, 'outside');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret', 'utf8');
    symlinkSync(join(outsideDir, 'secret.txt'), join(allowedDir, 'escape-link.txt'));

    try {
      // Tool ceiling blocks disallowed kind
      expect(runnerCeilingRefusal({ tools: ['read'], workingDirectory: dir }, { kind: 'execute' })).toContain('refused kind');
      expect(runnerCeilingRefusal({ tools: ['read'], workingDirectory: dir }, { kind: 'read' })).toBeNull();

      // writeScope allows edit inside allowedDir
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { file_path: join(allowedDir, 'ok.ts') } },
        ),
      ).toBeNull();

      // writeScope refuses symlink escaping outside allowedDir
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { file_path: join(allowedDir, 'escape-link.txt') } },
        ),
      ).toContain('outside writeScope');

      // writeScope unconditionally refuses execute
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'execute', rawInput: { command: 'echo hi' } },
        ),
      ).toContain('writeScope');

      // writeScope refuses tilde-user, non-file URI, and missing path
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { path: '~root/.bashrc' } },
        ),
      ).toContain('tilde-user');
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { uri: 'https://example.com/a.ts' } },
        ),
      ).toContain('Non-file URI');
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: {} },
        ),
      ).toContain('zero target paths');
      // file:// URI inside allowedDir passes
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', locations: [{ uri: `file://${join(allowedDir, 'ok2.ts')}` }] },
        ),
      ).toBeNull();

      // Dual path + escaping uri in one location object MUST fail closed (inspect BOTH)
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', locations: [{ path: join(allowedDir, 'ok.ts'), uri: `file://${join(outsideDir, 'secret.txt')}` }] },
        ),
      ).toContain('outside writeScope');

      // Deeply nested rawInput (> depth 4) MUST fail closed
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { a: { b: { c: { d: { e: { path: join(outsideDir, 'secret.txt') } } } } } } },
        ),
      ).toContain('depth exceeded');

      // Nested array of arrays and nested cwd escaping MUST fail closed
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { edits: [[{ cwd: outsideDir, path: 'secret.txt' }]] } },
        ),
      ).toContain('outside writeScope');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('acpConnectionParty, parseAcpAgentCommandEnv & bidirectional ACP client <-> host permission/thought/tool/cancel round-trip', async () => {
    // Connection party propagation & ASCII sanitization
    expect(acpConnectionParty({})).toEqual({ party: 'owner' });
    const childEnv = acpChildEnvironment({ party: 'other', who: 'channel:telegram\x00user' }, { PATH: '/usr/bin' });
    expect(acpConnectionParty(childEnv)).toEqual({ party: 'other', who: 'channel:telegramuser' });

    // ACP_AGENT_CMD parsing
    expect(parseAcpAgentCommandEnv('["/path with spaces/agent","acp"]')).toEqual(['/path with spaces/agent', 'acp']);
    expect(parseAcpAgentCommandEnv('cursor-agent acp')).toEqual(['cursor-agent', 'acp']);
    registerSelfAcpAgentCommand(['goodvibes', 'acp']);
    expect(getDefaultAcpAgentCommand({})).toEqual(['goodvibes', 'acp']);

    // Full bidirectional in-process pipe: AcpAgentDriver <-> createAcpStdioHost
    const hostPermissionDecisions: Array<{ approved: boolean; scope: string }> = [];
    const { proc } = createPipeSubprocess({
      async createSession() { return 'acp_sess_1'; },
      async closeSession() {},
      async runPrompt(sid, prompt, onDelta, onToolUpdate, extra) {
        extra?.onThinkingDelta?.('Planning edit...');
        onToolUpdate?.({ callId: 'tc_1', title: 'Edit main.ts', kind: 'edit', status: 'in_progress', isStart: true });
        const perm = await extra!.requestPermission!({
          sessionId: sid,
          toolCallId: 'tc_1',
          title: 'Edit main.ts',
          kind: 'edit',
          rawInput: { file_path: '/tmp/main.ts' },
        });
        hostPermissionDecisions.push(perm);
        onToolUpdate?.({ callId: 'tc_1', title: 'Edit main.ts', status: perm.approved ? 'completed' : 'failed' });
        onDelta(`Processed: ${prompt} (approved=${perm.approved}, scope=${perm.scope})`);
        return { outcome: 'completed' };
      },
    });

    const mgr = new AcpManager({ spawnImpl: () => proc });
    const deltas: string[] = [];
    const thoughts: string[] = [];
    const toolEvents: string[] = [];
    const res = await mgr.runTask({
      sessionId: 'sub_1',
      prompt: 'Fix bug',
      cwd: '/tmp',
      tools: ['edit'],
      writeScope: ['/tmp'],
      callbacks: {
        onDelta: (d) => deltas.push(d),
        onThinkingDelta: (t) => thoughts.push(t),
        onToolCall: (tc) => toolEvents.push(`start:${tc.callId}`),
        onToolResult: (id, st) => toolEvents.push(`end:${id}:${st}`),
        onApproval: async () => true,
        onApprovalDetailed: async () => ({ approved: true, scope: 'session' }),
      },
      signal: new AbortController().signal,
    });

    expect(thoughts).toEqual(['Planning edit...']);
    expect(toolEvents).toEqual(['start:tc_1', 'end:tc_1:done']);
    // H7: Approved ACP permission wire replies are strictly clamped to `allow_once` (scope: 'once'), never `allow_always`
    expect(hostPermissionDecisions).toEqual([{ approved: true, scope: 'once' }]);
    expect(res.content).toBe('Processed: Fix bug (approved=true, scope=once)');

    // Reject HTTP MCP servers on session/new with JSON-RPC -32602 when unsupported
    const outLines: string[] = [];
    const strictHost = createAcpStdioHost(
      {
        async createSession() { return 's1'; },
        async runPrompt() { return { outcome: 'completed' }; },
      },
      { writeLine: (l) => outLines.push(l) },
    );
    await strictHost.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'session/new',
      params: { cwd: '/tmp', mcpServers: [{ name: 'remote', type: 'http', url: 'https://mcp.example' }] },
    }));
    const errResp = JSON.parse(outLines[0]!) as { error?: { code?: number; message?: string } };
    expect(errResp.error?.code).toBe(-32602);
    expect(errResp.error?.message).toContain('remote');

    // Reject session/prompt on unknown/closed session with -32602
    await strictHost.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 43,
      method: 'session/prompt',
      params: { sessionId: 'unknown_sess', prompt: [{ type: 'text', text: 'hi' }] },
    }));
    const unknownResp = JSON.parse(outLines[1]!) as { error?: { code?: number; message?: string } };
    expect(unknownResp.error?.code).toBe(-32602);
    expect(unknownResp.error?.message).toContain('Unknown or closed');
    await strictHost.dispose();

    // AcpAgentDriver rejects paused Antigravity binary when spawned live (no spawnImpl)
    const agyAcp = new AcpAgentDriver({ command: ['agy', 'acp'] });
    await expect(agyAcp.startSession({ sessionId: 's_agy', cwd: '/tmp' })).rejects.toThrow(/paused Antigravity/i);

    // AcpAgentDriver propagates non-owner turnInputParty into child env (`GOODVIBES_ACP_STARTED_FOR`)
    let capturedAcpEnv: Record<string, string> = {};
    const { proc: partyProc } = createPipeSubprocess({
      async createSession() { return 'party_1'; },
      async runPrompt() { return { outcome: 'completed' }; },
    });
    const partyDriver = new AcpAgentDriver({
      spawnImpl: (_cmd, opts) => {
        capturedAcpEnv = opts.env;
        return partyProc;
      },
    });
    const partySess = await partyDriver.startSession({
      sessionId: 's_party',
      cwd: '/tmp',
      turnInputParty: { party: 'other', who: 'channel:slack' },
    });
    expect(acpConnectionParty(capturedAcpEnv)).toEqual({ party: 'other', who: 'channel:slack' });

    // Pre-aborted signal returns cancelled immediately without sending prompt; mid-turn abort emits session/cancel
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await partySess.sendTurn(
      'skip',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      preAborted.signal,
    )).toEqual({ content: '', cancelled: true });

    let sawCancelNotification = false;
    const { proc: cancelProc } = createPipeSubprocess({
      async createSession() { return 'cancel_1'; },
      async cancelSession() { sawCancelNotification = true; },
      async runPrompt(_sid, _prompt, _onDelta, _onTool, extra) {
        await new Promise<void>((r) => {
          if (extra?.signal?.aborted) r();
          else extra?.signal?.addEventListener('abort', () => r(), { once: true });
        });
        return { outcome: 'cancelled' };
      },
    });
    const cancelDriver = new AcpAgentDriver({ spawnImpl: () => cancelProc });
    const cancelSess = await cancelDriver.startSession({ sessionId: 's_cancel', cwd: '/tmp' });
    const midAbort = new AbortController();
    const cancelTurnPromise = cancelSess.sendTurn(
      'long work',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      midAbort.signal,
    );
    await Promise.resolve();
    midAbort.abort();
    const cancelTurnRes = await cancelTurnPromise;
    expect(cancelTurnRes.cancelled).toBe(true);
    expect(sawCancelNotification).toBe(true);
    await cancelSess.stop();
    await partySess.stop();

    // AcpHostService state transitions
    const { proc: proc2 } = createPipeSubprocess({
      async createSession() { return 'hosted_1'; },
      async runPrompt(_sid, p, onDelta) { onDelta(`ok:${p}`); return { outcome: 'completed' }; },
    });
    const hostSvc = new AcpHostService((o) => new AcpAgentDriver({ ...o, spawnImpl: () => proc2 }));
    await hostSvc.startHostedSession({ sessionId: 'h1', cwd: '/tmp' });
    expect(hostSvc.getState('h1')).toBe('idle');
    const hRes = await hostSvc.prompt('h1', 'hello', {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => true,
    }, new AbortController().signal);
    expect(hRes.content).toBe('ok:hello');
    expect(hostSvc.getState('h1')).toBe('idle');
    await hostSvc.stopSession('h1');
    expect(hostSvc.getState('h1')).toBeUndefined();

    // F1: runnerCeilingRefusal blocks locations + working_dir escape, dual cwd+working_dir shadowing, and pathless edits entry
    const wsDir = '/tmp/gv-acp-ws';
    const ceiling = { workingDirectory: wsDir, writeScope: [wsDir] };
    expect(
      runnerCeilingRefusal(ceiling, { kind: 'edit', locations: [{ path: 'passwd' }], rawInput: { working_dir: '/etc' } }),
    ).not.toBeNull();
    expect(
      runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { cwd: wsDir, working_dir: '/etc', path: 'passwd' } }),
    ).not.toBeNull();
    expect(
      runnerCeilingRefusal(ceiling, { kind: 'edit', locations: [{ path: 'ok.ts' }], rawInput: { edits: [{ content: 'no-path' }] } }),
    ).not.toBeNull();

    // F2: Empty, whitespace, and non-ASCII GOODVIBES_ACP_STARTED_FOR MUST stay non-owner ('other')!
    expect(acpConnectionParty({ GOODVIBES_ACP_STARTED_FOR: '' }).party).toBe('other');
    expect(acpConnectionParty({ GOODVIBES_ACP_STARTED_FOR: '   ' }).party).toBe('other');
    expect(acpConnectionParty({ GOODVIBES_ACP_STARTED_FOR: '张伟' }).party).toBe('other');

    // Regression and security verification tests
    expect(
      runnerCeilingRefusal(ceiling, {
        kind: 'edit',
        rawInput: { path: `${wsDir}/a.ts`, lines: ['const x = 1;', ''], tags: ['refactor'] },
      }),
    ).toBeNull();
    expect(
      runnerCeilingRefusal(ceiling, {
        kind: 'edit',
        rawInput: { files: [{ path: `${wsDir}/a.ts`, content: 'ok' }] },
      }),
    ).toBeNull();
    expect(
      runnerCeilingRefusal(ceiling, {
        kind: 'edit',
        rawInput: { files: [{ path: '/etc/passwd', content: 'bad' }] },
      }),
    ).not.toBeNull();

    // Regression and security verification tests
    const { AcpPermissionWire } = await import('./permission-wire.ts');
    const wire2 = new AcpPermissionWire();
    const h1 = wire2.observeIncoming('req-ta', 'shared-tc');
    const h2 = wire2.observeIncoming('req-tb', 'shared-tc');
    const sentFrames: Array<{ id?: unknown; result?: { outcome?: { outcome?: string } } }> = [];
    const r1 = h1.write((f) => sentFrames.push(f as typeof sentFrames[number]), { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    const r2 = h2.write((f) => sentFrames.push(f as typeof sentFrames[number]), { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    expect(r1.sent).toBe(true);
    expect(r1.cancelledByFence).toBe(true);
    expect(r2.sent).toBe(true);
    expect(r2.cancelledByFence).toBe(true);
    expect(sentFrames.map((f) => [f.id, f.result?.outcome?.outcome])).toEqual([
      ['req-ta', 'cancelled'],
      ['req-tb', 'cancelled'],
    ]);

    // Regression and security verification tests
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { path: `${wsDir}/a.ts`, files: '/etc/passwd' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { path: `${wsDir}/a.ts`, edits: '/etc/passwd' } })).not.toBeNull();

    // Regression and security verification tests
    const wire3 = new AcpPermissionWire();
    const h3 = wire3.observeIncoming('req-disp', 'tc-disp');
    wire3.observeIncoming('req-disp2', 'tc-disp');
    wire3.dispose('stopped');
    const dispSent: unknown[] = [];
    const dispRes = h3.write((f) => dispSent.push(f));
    expect(dispRes.sent).toBe(false);
    expect(dispSent).toHaveLength(0);

    // C-R4 #6: AcpHostService.stopAll() during in-flight startHostedSession stops the late session instead of leaking it
    let releaseStart!: () => void;
    let notifyStart1Entered!: () => void;
    const start1Entered = new Promise<void>((r) => { notifyStart1Entered = r; });
    let lateSessionStopped = false;
    const racingHost = new AcpHostService(() => ({
      id: 'acp',
      displayName: 'Slow ACP',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'acp', displayName: 'Slow ACP', installed: true, authenticated: true, models: [], capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false } };
      },
      async startSession(sOpts: { readonly sessionId: string }) {
        notifyStart1Entered();
        await new Promise<void>((r) => { releaseStart = r; });
        return {
          driverId: 'acp' as const,
          sessionId: sOpts.sessionId,
          async sendTurn() { return { content: '', cancelled: false }; },
          async interrupt() {},
          async stop() { lateSessionStopped = true; },
        };
      },
    }) as unknown as AcpAgentDriver);
    const startP = racingHost.startHostedSession({ sessionId: 'race_1', cwd: '/tmp' });
    await start1Entered;
    const stopAllP = racingHost.stopAll();
    releaseStart();
    await expect(startP).rejects.toThrow(/cancelled by stopAll/i);
    await stopAllP;
    expect(lateSessionStopped).toBe(true);
    expect(racingHost.getState('race_1')).toBeUndefined();
    // C-R6 #11: plain-object `notebook_operations` accepted inside writeScope and refused outside writeScope / lacking path
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { notebook_operations: { path: `${wsDir}/nb.ipynb` } } })).toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { notebook_operations: { path: '/etc/passwd' } } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { notebook_operations: { op: 'add_cell' } } })).not.toBeNull();

    // C-R6 #9: AcpHostService rejects concurrent startHostedSession and fences per-session stopSession during startup
    let releaseRace2!: () => void;
    let notifyRace2Entered!: () => void;
    const race2Entered = new Promise<void>((r) => { notifyRace2Entered = r; });
    let race2Stopped = false;
    const racingHost2 = new AcpHostService(() => ({
      id: 'acp',
      displayName: 'Slow ACP 2',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'acp', displayName: 'Slow ACP 2', installed: true, authenticated: true, models: [], capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false } };
      },
      async startSession(sOpts: { readonly sessionId: string }) {
        notifyRace2Entered();
        await new Promise<void>((r) => { releaseRace2 = r; });
        return {
          driverId: 'acp' as const,
          sessionId: sOpts.sessionId,
          async sendTurn() { return { content: '', cancelled: false }; },
          async interrupt() {},
          async stop() { race2Stopped = true; },
        };
      },
    }) as unknown as AcpAgentDriver);
    const start2A = racingHost2.startHostedSession({ sessionId: 'race_2', cwd: '/tmp' });
    await race2Entered;
    await expect(racingHost2.startHostedSession({ sessionId: 'race_2', cwd: '/tmp' })).rejects.toThrow(/already starting/i);
    const stopRace2P = racingHost2.stopSession('race_2');
    releaseRace2();
    await expect(start2A).rejects.toThrow(/cancelled during startup/i);
    await stopRace2P;
    expect(race2Stopped).toBe(true);
    expect(racingHost2.getState('race_2')).toBeUndefined();

    // C-R7 P1-3: `..notes.md` inside writeScope MUST be allowed (not misclassified as parent escape)
    expect(
      runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { path: `${wsDir}/..notes.md` } }),
    ).toBeNull();

    // C-R7 P1-6: runnerCeilingRefusal enforces writeScope on targetPaths/target_paths/directory/dir/folder/root/basePath/directories/dirs
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { targetPaths: ['/etc/passwd'] } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { target_paths: ['/etc/passwd'] } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { directory: '/etc' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { dir: '/etc' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { folder: '/etc' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { root: '/etc' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { basePath: '/etc' } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { directories: ['/etc'] } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { dirs: ['/etc'] } })).not.toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { targetPaths: [`${wsDir}/ok.ts`] } })).toBeNull();
    expect(runnerCeilingRefusal(ceiling, { kind: 'edit', rawInput: { directory: `${wsDir}/sub` } })).toBeNull();

    // C-R7 P2-8: ACP HTTP MCP server headers are forwarded as [{ name, value }] and parsed back into DriverMcpServerSpec.headers
    let receivedMcpServers: ReadonlyArray<{ readonly id: string; readonly url?: string | undefined; readonly headers?: Record<string, string> | undefined }> | undefined;
    const { proc: mcpProc } = createPipeSubprocess({
      supportsHttpMcp: true,
      async createSession(_cwd, mcpServers) {
        receivedMcpServers = mcpServers;
        return 'mcp_hdr_sess';
      },
      async runPrompt() { return { outcome: 'completed' }; },
    });
    const mcpDriver = new AcpAgentDriver({ spawnImpl: () => mcpProc });
    const mcpSess = await mcpDriver.startSession({
      sessionId: 's_mcp_hdr',
      cwd: '/tmp',
      mcpServers: [{ id: 'gv-http', url: 'http://127.0.0.1:9999/mcp', headers: { 'x-gv-test': 'abc123' } }],
    });
    expect(receivedMcpServers).toEqual([
      { id: 'gv-http', url: 'http://127.0.0.1:9999/mcp', headers: { 'x-gv-test': 'abc123' } },
    ]);
    await mcpSess.stop();

    // C-R7 P3-9: AcpHostService.stopSession() during a failing prompt keeps entry.state === 'stopped' (never reverts to 'failed')
    let rejectPrompt!: (e: Error) => void;
    let capturedEntry: { state: string } | undefined;
    const stopFailHost = new AcpHostService(() => ({
      id: 'acp',
      displayName: 'StopFail ACP',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'acp', displayName: 'StopFail ACP', installed: true, authenticated: true, models: [], capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false } };
      },
      async startSession(sOpts: { readonly sessionId: string }) {
        return {
          driverId: 'acp' as const,
          sessionId: sOpts.sessionId,
          async sendTurn() { return new Promise<never>((_r, rej) => { rejectPrompt = rej; }); },
          async interrupt() {},
          async stop() { rejectPrompt(new Error('stopped mid-prompt')); },
        };
      },
    }) as unknown as AcpAgentDriver);
    capturedEntry = await stopFailHost.startHostedSession({ sessionId: 'stop_fail_1', cwd: '/tmp' });
    const promptFailP = stopFailHost.prompt(
      'stop_fail_1',
      'go',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
      new AbortController().signal,
    );
    await Promise.resolve();
    await stopFailHost.stopSession('stop_fail_1');
    await expect(promptFailP).rejects.toThrow(/stopped mid-prompt/i);
    expect(capturedEntry.state).toBe('stopped');

    // C-R8 P1 #6: cwd/working_dir acts strictly as a base directory, NEVER as a write target itself
    const repoCeiling = { workingDirectory: '/tmp/repo', writeScope: ['/tmp/repo/src'] };
    expect(
      runnerCeilingRefusal(repoCeiling, { kind: 'edit', rawInput: { cwd: '/tmp/repo/src' } }),
    ).toContain('zero target paths');
    expect(
      runnerCeilingRefusal(repoCeiling, { kind: 'edit', rawInput: { cwd: '/tmp/repo', path: 'src/app.ts' } }),
    ).toBeNull();
    expect(
      runnerCeilingRefusal(repoCeiling, { kind: 'edit', rawInput: { working_dir: '/etc', path: 'passwd' } }),
    ).toContain('outside writeScope');

    // C-R8 P1 #7 (ACP side): startSession propagates non-default claudeConfigDir into spawned env while preserving party env & default ~/.claude omission
    const { homedir } = await import('node:os');
    let capturedCustomClaudeEnv: Record<string, string> = {};
    const { proc: claudeCfgProc } = createPipeSubprocess({
      async createSession() { return 'acp_ccfg_1'; },
      async runPrompt() { return { outcome: 'completed' }; },
    });
    const claudeCfgDriver = new AcpAgentDriver({
      spawnImpl: (_cmd, opts) => {
        capturedCustomClaudeEnv = opts.env;
        return claudeCfgProc;
      },
    });
    const claudeCfgSess = await claudeCfgDriver.startSession({
      sessionId: 's_acp_ccfg',
      cwd: '/tmp/ws',
      claudeConfigDir: '/tmp/custom-claude-profile',
      turnInputParty: { party: 'other', who: 'channel:matrix' },
    });
    expect(capturedCustomClaudeEnv['CLAUDE_CONFIG_DIR']).toMatch(/^(?:\/private)?\/tmp\/custom-claude-profile$/);
    expect(acpConnectionParty(capturedCustomClaudeEnv)).toEqual({ party: 'other', who: 'channel:matrix' });

    // C-R8 P2 #8: post-stop() setModel() rejects immediately without hanging
    await claudeCfgSess.stop();
    await expect(claudeCfgSess.setModel!('claude-sonnet-4')).rejects.toThrow(/closed/i);

    let capturedDefaultClaudeEnv: Record<string, string> = {};
    const { proc: defaultCfgProc } = createPipeSubprocess({
      async createSession() { return 'acp_ccfg_def'; },
      async runPrompt() { return { outcome: 'completed' }; },
    });
    const defaultCfgDriver = new AcpAgentDriver({
      spawnImpl: (_cmd, opts) => {
        capturedDefaultClaudeEnv = opts.env;
        return defaultCfgProc;
      },
    });
    const defaultCfgSess = await defaultCfgDriver.startSession({
      sessionId: 's_acp_ccfg_def',
      cwd: '/tmp/ws',
      claudeConfigDir: join(homedir(), '.claude'),
    });
    expect(capturedDefaultClaudeEnv['CLAUDE_CONFIG_DIR']).toBeUndefined();
    await defaultCfgSess.stop();
  });

  test('closure: tool_call_update extracts error text from ACP content/rawOutput and redacts secrets in title, error, and approval summary', async () => {
    const fakeSecret = ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-');
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((r) => { resolveExit = r; });
    let closed = false;
    const send = (obj: Record<string, unknown>): void => {
      if (!closed) {
        try { ctrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`)); } catch { /* closed */ }
      }
    };
    let activePromptId: number | undefined;

    const proc: AcpSubprocessLike = {
      stdin: {
        write(data: string | Uint8Array) {
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            const id = msg['id'];
            const method = typeof msg['method'] === 'string' ? msg['method'] : '';
            if (method === 'initialize') {
              send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
            } else if (method === 'session/new') {
              send({ jsonrpc: '2.0', id, result: { sessionId: 'acp_redact_1' } });
            } else if (method === 'session/prompt') {
              activePromptId = id as number;
              // 1. Permission request with embedded secret in title
              send({
                jsonrpc: '2.0',
                id: 901,
                method: 'session/request_permission',
                params: {
                  sessionId: 'acp_redact_1',
                  toolCall: {
                    toolCallId: 'tc_perm_1',
                    kind: 'execute',
                    title: `curl -H "Authorization: Bearer ${fakeSecret}" https://example.com`,
                    rawInput: { command: 'echo ok' },
                  },
                  options: PERMISSION_OPTIONS,
                },
              });
            } else if (!method && id === 901 && activePromptId !== undefined) {
              // 2. tool_call with embedded secret in title
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp_redact_1',
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc_err_content',
                    kind: 'execute',
                    status: 'in_progress',
                    title: `run with ${fakeSecret}`,
                  },
                },
              });
              // 3. failed tool_call_update carrying standard ACP content array (no update.error field) with embedded secret
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp_redact_1',
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'tc_err_content',
                    status: 'failed',
                    title: `run with ${fakeSecret}`,
                    content: [
                      {
                        type: 'content',
                        content: {
                          type: 'text',
                          text: `Command failed: invalid credential ${fakeSecret}`,
                        },
                      },
                    ],
                  },
                },
              });
              // 4. failed tool_call_update carrying rawOutput only
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'acp_redact_1',
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'tc_err_raw',
                    status: 'failed',
                    title: 'deploy script',
                    rawOutput: { stderr: `stderr boom ${fakeSecret}` },
                  },
                },
              });
              send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
            }
          }
          return text.length;
        },
        end() {
          if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
        },
      },
      stdout,
      exited,
      kill() {
        if (!closed) { closed = true; try { ctrl.close(); } catch { /* ignore */ } resolveExit(0); }
      },
    };

    const driver = new AcpAgentDriver({ spawnImpl: () => proc });
    const sess = await driver.startSession({ sessionId: 's_acp_redact', cwd: '/tmp' });
    const approvalSummaries: string[] = [];
    const toolCallLabels: string[] = [];
    const toolResults: Array<{ callId: string; status: string; detail?: string | undefined; error?: string | undefined }> = [];

    await sess.sendTurn(
      'run checks',
      {
        onDelta: () => {},
        onToolCall: (t) => toolCallLabels.push(t.label),
        onToolResult: (callId, status, detail, error) => {
          toolResults.push({ callId, status, detail, error });
        },
        onApproval: async (req) => {
          approvalSummaries.push(req.summary);
          return true;
        },
      },
      new AbortController().signal,
    );

    expect(approvalSummaries.length).toBe(1);
    expect(approvalSummaries[0]).not.toContain(fakeSecret);
    expect(approvalSummaries[0]).toContain('ACP ');

    expect(toolCallLabels.length).toBe(1);
    expect(toolCallLabels[0]).not.toContain(fakeSecret);

    const contentErr = toolResults.find((r) => r.callId === 'tc_err_content');
    expect(contentErr?.status).toBe('error');
    expect(contentErr?.error).toContain('Command failed: invalid credential');
    expect(contentErr?.error).not.toContain(fakeSecret);
    expect(contentErr?.detail).not.toContain(fakeSecret);

    const rawErr = toolResults.find((r) => r.callId === 'tc_err_raw');
    expect(rawErr?.status).toBe('error');
    expect(rawErr?.error).toContain('stderr boom');
    expect(rawErr?.error).not.toContain(fakeSecret);

    await sess.stop();
  });
});
