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

describe('Milestone C: Full Bidirectional ACP, Permission Wire, Runner Ceiling & Connection Party', () => {
  test('wellFormedPermissionOptions and permissionOutcomeFor never widen one-shot approvals and fail closed on ambiguity', () => {
    expect(wellFormedPermissionOptions([])).toBeNull();
    expect(wellFormedPermissionOptions([{ optionId: 'dup', kind: 'allow_once' }, { optionId: 'dup', kind: 'reject_once' }])).toBeNull();
    expect(wellFormedPermissionOptions([{ optionId: 'bad', kind: 'invalid_kind' }])).toBeNull();

    const opts = wellFormedPermissionOptions(PERMISSION_OPTIONS)!;
    expect(opts.length).toBe(4);
    expect(permissionOutcomeFor(opts, { approved: true, scope: 'once' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    expect(permissionOutcomeFor(opts, { approved: true, scope: 'session' })).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-always' },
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

    // Duplicate rpcId supersedes prior ask — stale handle #1 MUST NOT mutate or resolve handle #2!
    const handle1 = wire.observeIncoming('req-1', 'tc-1');
    expect(handle1.signal.aborted).toBe(false);
    const handle1Dup = wire.observeIncoming('req-1', 'tc-1b');
    expect(handle1.signal.aborted).toBe(true);
    expect(handle1Dup.signal.aborted).toBe(false);

    const frames: Record<string, unknown>[] = [];
    const staleResp = { outcome: { outcome: 'selected' as const, optionId: 'allow-always' } };
    handle1.bindDecision(staleResp);
    const staleWrite = handle1.write((f) => frames.push(f), staleResp);
    expect(staleWrite.sent).toBe(false);
    expect(staleWrite.cancelledByFence).toBe(true);
    expect(frames.length).toBe(0);

    // Valid bound decision on handle #2 writes cleanly, replay is blocked
    const resp = { outcome: { outcome: 'selected' as const, optionId: 'allow-once' } };
    handle1Dup.bindDecision(resp, () => true);
    const w1 = handle1Dup.write((f) => frames.push(f), resp);
    expect(w1).toEqual({ sent: true, cancelledByFence: false });
    expect(frames.length).toBe(1);
    const replay = handle1Dup.write((f) => frames.push(f), resp);
    expect(replay.sent).toBe(false);

    // Unbound / mismatched object gets replaced with cancelled
    const h2 = wire.observeIncoming('req-2', 'tc-2');
    const bound = { outcome: { outcome: 'selected' as const, optionId: 'allow-once' } };
    const spoofed = { outcome: { outcome: 'selected' as const, optionId: 'allow-always' } };
    h2.bindDecision(bound);
    const wSpoof = h2.write((f) => frames.push(f), spoofed);
    expect(wSpoof.cancelledByFence).toBe(true);
    expect(frames[1]).toEqual({ jsonrpc: '2.0', id: 'req-2', result: { outcome: { outcome: 'cancelled' } } });

    // Capacity cap (maxPending = 2) rejects 3rd concurrent ask AND still emits a single cancelled frame so peer never hangs
    const hCap1 = wire.observeIncoming('cap-1', 'c1');
    wire.observeIncoming('cap-2', 'c2');
    const overCap = wire.observeIncoming('cap-3', 'c3');
    expect(overCap.signal.aborted).toBe(true);
    const overCapWrite = overCap.write((f) => frames.push(f));
    expect(overCapWrite.sent).toBe(true);
    expect(overCapWrite.cancelledByFence).toBe(true);
    expect(frames[2]).toEqual({ jsonrpc: '2.0', id: 'cap-3', result: { outcome: { outcome: 'cancelled' } } });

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
    expect(hostPermissionDecisions).toEqual([{ approved: true, scope: 'session' }]);
    expect(res.content).toBe('Processed: Fix bug (approved=true, scope=session)');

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
  });
});
