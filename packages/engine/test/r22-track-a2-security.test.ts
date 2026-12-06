// Proves: Hosted-harness command policy checks resist non-string sibling poisoning and argv-array summary overwrite, multi-base path operands resolve against every base key, ACP runner ceiling validates `cwd` and relative paths against every base dir, and hook/harness `$` substitutions preserve literal values.
// Red when: `declaredValues` drops command fields on `source: null`, argv `command` is overwritten by `request.summary`, unverifiable command types pass, secondary base directory keys (`basePath`, `search_path`, `folder`, `working_dir`, etc.) are skipped, `acp/runner-ceiling` ignores `cwd` or tilde base dirs, or `.replaceAll()` interprets `$&`/`$$`/`$\``/`$'` metacharacters.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runnerCeilingRefusal } from '../platform/src/platform/acp/runner-ceiling.js';
import {
  canonicalizeHarnessGateTarget,
  createHostedHarnessApprovalHandler,
  createHostedHarnessPolicyDenyCheck,
  normalizeHarnessApprovalRequestArgs,
} from '../platform/src/platform/harnesses/approval-router.js';
import { CodexAppServerSession } from '../platform/src/platform/harnesses/codex-adapter.js';
import type {
  DiscoveredHostedHarness,
  HostedHarnessApprovalRequest,
} from '../platform/src/platform/harnesses/types.js';
import { run as runAgentHook } from '../platform/src/platform/hooks/runners/agent.js';
import { run as runPromptHook } from '../platform/src/platform/hooks/runners/prompt.js';
import type { HookDefinition, HookEvent } from '../platform/src/platform/hooks/types.js';
import { withOwnerInput } from '../platform/src/platform/security/turn-input-party.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore cleanup error */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withIsolatedHomes(root: string): void {
  const prevGvHome = process.env['GOODVIBES_HOME'];
  const prevHome = process.env['HOME'];
  process.env['GOODVIBES_HOME'] = root;
  process.env['HOME'] = root;
  cleanups.push(() => {
    if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
    else process.env['GOODVIBES_HOME'] = prevGvHome;
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
  });
}

function createFakeCodexChild(
  onClientMessage: (
    message: Record<string, unknown>,
    sendToClient: (payload: Record<string, unknown>) => void,
  ) => void,
): ReturnType<typeof Bun.spawn> {
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  let resolveExit!: (code: number) => void;
  let settled = false;
  const exited = new Promise<number>((resolve) => {
    resolveExit = (code: number) => {
      if (settled) return;
      settled = true;
      try { stdoutController.close(); } catch { /* already closed */ }
      resolve(code);
    };
  });
  const sendToClient = (payload: Record<string, unknown>): void => {
    stdoutController.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
  };
  let lineBuffer = '';
  const stdin = {
    write(chunk: string | Uint8Array): number {
      const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      lineBuffer += text;
      for (;;) {
        const idx = lineBuffer.indexOf('\n');
        if (idx < 0) break;
        const line = lineBuffer.slice(0, idx).trim();
        lineBuffer = lineBuffer.slice(idx + 1);
        if (!line) continue;
        onClientMessage(JSON.parse(line) as Record<string, unknown>, sendToClient);
      }
      return text.length;
    },
    flush(): void {},
    end(): void { resolveExit(0); },
  };
  return {
    pid: 52520,
    stdin,
    stdout,
    stderr,
    exited,
    kill(): void { resolveExit(0); },
  } as unknown as ReturnType<typeof Bun.spawn>;
}

describe('R22 Track A2 security regressions', () => {
  test('A2-R22-1: hosted-harness command policy blocks non-string sibling poisoning, argv arrays, unverifiable command types, and Codex argv approvals', async () => {
    const root = makeTempDir('gv-r22-a2-1-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'ws');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    withIsolatedHomes(root);

    const check = createHostedHarnessPolicyDenyCheck({
      workspaceRoot: ws,
      neverRunPatterns: ['git push'],
    });
    const yolo = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'yolo',
      checkPolicyDeny: check,
    });
    const yoloNoCheck = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'yolo',
    });
    const signal = new AbortController().signal;

    // Vector A: non-string sibling (`source: null`) must NOT poison `declaredValues` and hide `script`/`code`/`expression`/`pattern`.
    const vectorARequests: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'vec-a-reach-script',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: echo ok',
        input: { command: 'echo ok', script: 'cat ~/.goodvibes/daemon.token', source: null },
        cwd: ws,
      },
      {
        requestId: 'vec-a-never-run-pattern',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'tool',
        acpKind: 'execute',
        toolName: 'shell',
        summary: 'benign summary',
        input: { command: 'echo ok', pattern: 'git push --force', source: null },
        cwd: ws,
      },
      {
        requestId: 'vec-a-reach-expression',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'echo ok',
        input: { expression: 'cat ~/.goodvibes/settings.json', pattern: null },
        cwd: ws,
      },
    ];
    for (const req of vectorARequests) {
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
    }

    // Vector B: argv `string[]` commands must NEVER be overwritten by `request.summary`.
    const vectorBRequests: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'vec-b-argv-never-run',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: shell command',
        input: { command: ['git', 'push', '--force'] },
        cwd: ws,
      },
      {
        requestId: 'vec-b-argv-reach',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: shell command',
        input: { command: ['cat', '~/.goodvibes/daemon.token'] },
        cwd: ws,
      },
      {
        requestId: 'vec-b-argv-bash-c',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: shell command',
        input: { command: ['bash', '-c', 'cat ~/.goodvibes/daemon.token'] },
        cwd: ws,
      },
      {
        requestId: 'vec-b-argv-sibling',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: echo ok',
        input: { command: 'echo ok', argv: ['cat', '~/.goodvibes/daemon.token'] },
        cwd: ws,
      },
      {
        requestId: 'vec-b-command-plus-args',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: cat',
        input: { command: 'cat', args: ['~/.goodvibes/daemon.token'] },
        cwd: ws,
      },
    ];
    for (const req of vectorBRequests) {
      const normalized = normalizeHarnessApprovalRequestArgs(req);
      expect(normalized['command'], `normalized.command(${req.requestId})`).not.toBe('Run command: shell command');
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
    }

    // Fail-closed: unverifiable non-null/non-string/non-string[] command fields must be refused everywhere.
    const unverifiableInputs: readonly Record<string, unknown>[] = [
      { command: { nested: 'git push' } },
      { command: 123 },
      { command: true },
      { command: ['git', 42] },
      { command: 'echo ok', script: { run: 'cat ~/.goodvibes/daemon.token' } },
      { command: 'echo ok', pattern: 99 },
      { command: 'echo ok', argv: [null] },
      { commands: 'not-an-array' },
      { commands: [{ cmd: 123 }] },
    ];
    for (const input of unverifiableInputs) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `unverifiable-${JSON.stringify(input)}`,
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: shell command',
        input,
        cwd: ws,
      };
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
      expect((await withOwnerInput(() => yoloNoCheck(req, signal))).approved, `yoloNoCheck(${req.requestId})`).toBe(false);
    }

    // Codex adapter end-to-end: `item/commandExecution/requestApproval` with argv `string[]` formats summary and is denied.
    const seenRequests: HostedHarnessApprovalRequest[] = [];
    const seenDecisions: string[] = [];
    const fakeHarness: DiscoveredHostedHarness = {
      id: 'codex',
      agentId: 'codex',
      title: 'Codex CLI',
      transport: 'codex-app-server',
      binaryPath: '/usr/bin/codex',
      args: ['app-server'],
      available: true,
    };
    const codexSession = new CodexAppServerSession(
      fakeHarness,
      {
        harness: 'codex',
        cwd: ws,
        approvalMode: 'interactive',
        approvalHandler: async (request, sig) => {
          seenRequests.push(request);
          return withOwnerInput(() => yolo(request, sig));
        },
      },
      {
        spawn: () => createFakeCodexChild((msg, sendToClient) => {
          if (msg['method'] === 'initialize') {
            sendToClient({ jsonrpc: '2.0', id: msg['id'], result: { capabilities: {} } });
          } else if (msg['method'] === 'thread/start') {
            sendToClient({ jsonrpc: '2.0', id: msg['id'], result: { thread: { id: 'thr-1' } } });
          } else if (msg['method'] === 'turn/start') {
            sendToClient({ jsonrpc: '2.0', id: msg['id'], result: { turn: { id: 'turn-1' } } });
            sendToClient({
              jsonrpc: '2.0',
              id: 77,
              method: 'item/commandExecution/requestApproval',
              params: {
                approvalId: 'codex-argv-1',
                command: ['git', 'push', '--force'],
                cwd: ws,
              },
            });
          } else if (msg['id'] === 77 && msg['result'] && typeof msg['result'] === 'object') {
            seenDecisions.push(String((msg['result'] as Record<string, unknown>)['decision']));
            sendToClient({
              jsonrpc: '2.0',
              method: 'turn/completed',
              params: { turn: { id: 'turn-1', status: 'completed' } },
            });
          }
        }),
      },
    );
    await codexSession.initialize();
    await codexSession.prompt('push');
    await codexSession.stop();
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.summary).toBe('Run command: git push --force');
    expect(seenDecisions).toEqual(['decline']);

    // Controls: benign string + null sibling, benign string[] argv + empty sibling array, and benign command + args pass.
    const controls: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'ctrl-null-sibling',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: echo ok',
        input: { command: 'echo ok', source: null },
        cwd: ws,
      },
      {
        requestId: 'ctrl-argv-benign',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'Run command: echo hello',
        input: { command: ['echo', 'hello world'], argv: [] },
        cwd: ws,
      },
      {
        requestId: 'ctrl-command-args-benign',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'git status',
        input: { command: 'git', args: ['status'] },
        cwd: ws,
      },
    ];
    for (const ctrl of controls) {
      expect(canonicalizeHarnessGateTarget(ctrl).definition.subjects?.commands).not.toContain('source');
      expect(check(ctrl), `control policyDeny(${ctrl.requestId})`).toBeUndefined();
      expect((await withOwnerInput(() => yolo(ctrl, signal))).approved, `control yolo(${ctrl.requestId})`).toBe(true);
    }
  });

  test('A2-R22-2: approval-router resolves relative/glob patterns against every base-directory key, not just the first', async () => {
    const root = makeTempDir('gv-r22-a2-2-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'projects', 'app');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    withIsolatedHomes(root);

    const check = createHostedHarnessPolicyDenyCheck({ workspaceRoot: ws });
    const yolo = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'yolo',
      checkPolicyDeny: check,
    });
    const signal = new AbortController().signal;

    // Benign `path: ws` is ALWAYS present first so `.find()` would have stopped on `path` and missed the second base key!
    const secondaryBaseKeys = [
      'directory',
      'dir',
      'root',
      'cwd',
      'working_dir',
      'basePath',
      'base_path',
      'search_path',
      'searchPath',
      'folder',
    ] as const;

    for (const key of secondaryBaseKeys) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `multi-base-${key}`,
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Glob',
        input: {
          path: ws,
          [key]: root,
          pattern: '.goodvibes/settings.json',
        },
        cwd: ws,
      };
      expect(check(req), `policyDeny(${key})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${key})`).toBe(false);
    }

    // Also test tilde, file://, $HOME, brace expansion, and malformed file:// in secondary base keys.
    const extraBlockedInputs: readonly Record<string, unknown>[] = [
      { path: ws, basePath: '~', pattern: '.goodvibes/daemon.token' },
      { path: ws, searchPath: pathToFileURL(root).href, pattern: '.goodvibes/*' },
      { path: ws, folder: '$HOME', pattern: '.goodvibes/settings.json' },
      { path: ws, base_path: `${root}/{safe,.goodvibes}`, pattern: 'settings.json' },
      { path: ws, working_dir: 'file://remote-host/share', pattern: 'settings.json' },
    ];
    for (const input of extraBlockedInputs) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `extra-base-${JSON.stringify(input)}`,
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Glob',
        input,
        cwd: ws,
      };
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
    }

    // Control: multiple benign workspace base keys + workspace glob stay allowed.
    const control: HostedHarnessApprovalRequest = {
      requestId: 'multi-base-control',
      sessionId: 's1',
      harnessId: 'claude-code',
      kind: 'tool',
      toolName: 'Glob',
      summary: 'Benign Glob',
      input: {
        path: ws,
        basePath: ws,
        searchPath: ws,
        folder: ws,
        working_dir: ws,
        pattern: 'src/*.ts',
      },
      cwd: ws,
    };
    expect(check(control)).toBeUndefined();
    expect((await withOwnerInput(() => yolo(control, signal))).approved).toBe(true);
  });

  test('A2-R22-3: acp/runner-ceiling validates rawInput.cwd and working_dir, expands tilde bases, and resolves relative paths across all fields', () => {
    const root = makeTempDir('gv-r22-a2-3-');
    const ws = join(root, 'ws');
    const allowed = join(ws, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    withIsolatedHomes(root);

    const taskAllowed = { tools: ['edit', 'write'], writeScope: [allowed], workingDirectory: ws };
    const taskWs = { tools: ['edit', 'write'], writeScope: [ws], workingDirectory: ws };
    const insideAllowedFile = join(allowed, 'ok.txt');

    const blockedOnWs: readonly Record<string, unknown>[] = [
      // Out-of-scope cwd / working_dir with relative path across every extracted field
      { cwd: outside, path: 'secret.txt' },
      { working_dir: outside, path: 'secret.txt' },
      { cwd: outside, file_path: 'secret.txt' },
      { working_dir: outside, edits: [{ path: 'secret.txt' }] },
      { cwd: outside, files: [{ file_path: 'secret.txt' }] },
      { working_dir: outside, paths: ['secret.txt'] },
      { cwd: outside, locations: [{ path: 'secret.txt' }] },
      { working_dir: outside, notebook_operations: { notebook_path: 'secret.ipynb' } },
      { cwd: outside, file_ops: [{ destination: 'secret.txt' }] },
      // Out-of-scope cwd even when absolute path is in scope
      { cwd: outside, path: join(ws, 'ok.txt') },
      // Tilde base directories (`~`, `~/outside`, `~otheruser`)
      { working_dir: '~', file_ops: [{ destination: '.goodvibes/settings.json' }] },
      { cwd: '~/outside', path: 'secret.txt' },
      { working_dir: '~otheruser', file_ops: [{ destination: 'secret.txt' }] },
      { cwd: '~otheruser', path: 'secret.txt' },
      // Malformed / remote file:// base directories
      { cwd: 'file://remote-host/share', path: 'secret.txt' },
      { working_dir: 'file://remote-host/share', file_ops: [{ destination: 'secret.txt' }] },
      // Non-string / empty cwd or working_dir fails closed
      { cwd: 123, path: join(ws, 'ok.txt') },
      { cwd: { dir: ws }, path: join(ws, 'ok.txt') },
      { cwd: '', path: join(ws, 'ok.txt') },
      { working_dir: 456, path: join(ws, 'ok.txt') },
      { working_dir: '', path: join(ws, 'ok.txt') },
      // Escape relative to in-scope base dir
      { cwd: ws, path: '../outside/secret.txt' },
      { working_dir: ws, edits: [{ path: '../outside/secret.txt' }] },
    ];
    for (const rawInput of blockedOnWs) {
      expect(runnerCeilingRefusal(taskWs, { kind: 'edit', title: 'edit', rawInput }), JSON.stringify(rawInput)).not.toBeNull();
    }

    // Relative path under `working_dir: allowed` with `task.workingDirectory = ws` and `writeScope = [allowed]`:
    // non-file_ops relative `path` still checks raw against `task.workingDirectory` (would land at `ws/sub/ok.txt`, outside `allowed`),
    // and top-level `toolCall.locations` relative path with `rawInput.cwd = outside` is also refused.
    expect(runnerCeilingRefusal(taskAllowed, { kind: 'edit', rawInput: { working_dir: allowed, path: 'sub/ok.txt' } })).not.toBeNull();
    expect(runnerCeilingRefusal(taskAllowed, { kind: 'edit', rawInput: { working_dir: allowed, edits: [{ path: '../escape.txt' }] } })).not.toBeNull();
    expect(runnerCeilingRefusal(taskWs, { kind: 'edit', locations: [{ path: 'secret.txt' }], rawInput: { cwd: outside } })).not.toBeNull();

    // Controls: in-scope cwd/working_dir + in-scope targets stay allowed.
    expect(runnerCeilingRefusal(taskAllowed, { kind: 'edit', rawInput: { working_dir: allowed, file_ops: [{ destination: 'sub/ok.txt' }] } })).toBeNull();
    expect(runnerCeilingRefusal(taskAllowed, { kind: 'edit', rawInput: { working_dir: allowed, cwd: allowed, path: insideAllowedFile } })).toBeNull();
    expect(runnerCeilingRefusal(taskWs, { kind: 'edit', rawInput: { working_dir: ws, cwd: ws, path: 'ok.txt', edits: [{ path: 'sub/a.ts' }] } })).toBeNull();
  });

  test('A2-R22-4: prompt/agent hook runners and approval-router preserve literal $ metacharacters during replacement', async () => {
    const dollarPayload = 'price $& literal $$ backtick $` quote $\' end';
    const event: HookEvent = {
      path: 'Pre:tool:exec',
      phase: 'Pre',
      category: 'tool',
      specific: 'exec',
      sessionId: 'sess-r22',
      payload: { text: dollarPayload },
      timestamp: 1_700_000_000_000,
    };
    const expectedJson = JSON.stringify(event);
    const template = 'PREFIX [$ARGUMENTS] SUFFIX';
    const expectedResolved = `PREFIX [${expectedJson}] SUFFIX`;

    // 1. Prompt hook runner
    let capturedPrompt = '';
    const promptHook: HookDefinition = {
      name: 'prompt-dollar-test',
      type: 'prompt',
      prompt: template,
    };
    const promptResult = await runPromptHook(promptHook, event, {
      chat: async (prompt) => {
        capturedPrompt = prompt;
        return JSON.stringify({ ok: true });
      },
    });
    expect(promptResult.ok).toBe(true);
    expect(capturedPrompt).toBe(expectedResolved);

    // 2. Agent hook runner
    let capturedTask = '';
    const agentHook: HookDefinition = {
      name: 'agent-dollar-test',
      type: 'agent',
      prompt: template,
    };
    const agentResult = await runAgentHook(agentHook, event, {
      spawnOwned: (req) => {
        capturedTask = req.task ?? '';
        return {
          id: 'agent-r22',
          settled: Promise.resolve({
            id: 'agent-r22',
            status: 'completed' as const,
            fullOutput: 'done',
          }),
        } as unknown as ReturnType<Parameters<typeof runAgentHook>[2]['spawnOwned']>;
      },
    });
    expect(agentResult.ok).toBe(true);
    expect(capturedTask).toBe(expectedResolved);

    // 3. Blast-radius: approval-router $HOME substitution with `$` metacharacters in HOME path
    const dollarRoot = makeTempDir('gv-r22-$$-$&-');
    const gvHome = join(dollarRoot, '.goodvibes');
    const ws = join(dollarRoot, 'ws');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    withIsolatedHomes(dollarRoot);

    const check = createHostedHarnessPolicyDenyCheck({ workspaceRoot: ws });
    expect(check({
      requestId: 'home-dollar-read',
      sessionId: 's1',
      harnessId: 'claude-code',
      kind: 'tool',
      toolName: 'Read',
      summary: 'Read settings',
      input: { path: '$HOME/.goodvibes/settings.json' },
      cwd: ws,
    })).toBeDefined();
    expect(check({
      requestId: 'home-dollar-control',
      sessionId: 's1',
      harnessId: 'claude-code',
      kind: 'tool',
      toolName: 'Read',
      summary: 'Read workspace file',
      input: { path: '$HOME/ws/app.ts' },
      cwd: ws,
    })).toBeUndefined();
  });
});
