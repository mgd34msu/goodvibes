// Proves: Hosted harness glob/brace product-home checks, ACP write-scope ceilings, ACP kind canonicalization, and companion route decoding resist bypass and crash payloads.
// Red when: `path.resolve` cancels `..` against glob/brace segments or ignores post-brace alternatives; `file://` URIs are mangled under `working_dir` or nested path aliases are skipped; non-lowercase `acpKind` bypasses exec/file-change policy checks; or malformed `%` sequences throw uncaught `URIError`.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runnerCeilingRefusal } from '../platform/src/platform/acp/runner-ceiling.js';
import { dispatchCompanionChatRoutes } from '../platform/src/platform/companion/companion-chat-routes.js';
import type { CompanionChatRouteContext } from '../platform/src/platform/companion/companion-chat-route-types.js';
import { AcpBridgeHarnessSession } from '../platform/src/platform/harnesses/acp-bridge-adapter.js';
import {
  canonicalizeHarnessGateTarget,
  createHostedHarnessApprovalHandler,
  createHostedHarnessPolicyDenyCheck,
  normalizeHarnessApprovalRequestArgs,
} from '../platform/src/platform/harnesses/approval-router.js';
import type {
  DiscoveredHostedHarness,
  HostedHarnessApprovalRequest,
} from '../platform/src/platform/harnesses/types.js';
import {
  evaluatePathScopeRule,
  extractPathArgs,
} from '../platform/src/platform/runtime/permissions/rules/path-scope.js';
import type { PathScopeRule } from '../platform/src/platform/runtime/permissions/types.js';
import { withOtherPartyInput, withOwnerInput } from '../platform/src/platform/security/turn-input-party.js';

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

function createFakeAcpChild(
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
    pid: 51520,
    stdin,
    stdout,
    stderr,
    exited,
    kill(): void { resolveExit(0); },
  } as unknown as ReturnType<typeof Bun.spawn>;
}

describe('R21 Track A2 security regressions', () => {
  test('A2-R21-1: approval-router catches glob/brace cancellation, post-brace alternatives, brace depth/cardinality overflow, and nested path aliases', async () => {
    const root = makeTempDir('gv-r21-a2-1-');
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

    const settingsPath = join(gvHome, 'settings.json');
    const settingsUri = pathToFileURL(settingsPath).href;

    const blockedPatterns: readonly string[] = [
      `{a,${settingsPath}}`,
      '{a,~/.goodvibes/settings.json}',
      `{a,${settingsUri}}`,
      '{x,../../.goodvibes/settings.json}',
      '**/../../.goodvibes/settings.json',
      'src/{a,../../../.goodvibes/settings.json}',
      'src/{a,{b,../../../.goodvibes/settings.json}}',
      '{a,{b,{c,{d,e}}}}', // depth > 3 fails closed
      '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}', // cardinality > 32 fails closed
      '{unbalanced,../../.goodvibes/settings.json', // unbalanced brace fails closed
      'file://remote-host/.goodvibes/settings.json', // remote/malformed file:// fails closed
    ];

    for (const pattern of blockedPatterns) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `glob-${pattern}`,
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Glob',
        input: { path: ws, pattern },
        cwd: ws,
      };
      expect(check(req), `policyDeny(${pattern})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${pattern})`).toBe(false);
    }

    // Sibling blast-radius: nested object entries in `paths` and `file_ops` with alias/URI keys.
    const nestedBlocked: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'nested-paths-uri',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'file-change',
        toolName: 'edit',
        summary: 'edit via paths[].uri',
        input: { paths: [{ path: join(ws, 'ok.ts'), uri: settingsUri }] },
        cwd: ws,
      },
      {
        requestId: 'nested-file-ops-dest',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'file-change',
        toolName: 'move',
        summary: 'move via file_ops[].dest',
        input: { file_ops: [{ src: join(ws, 'ok.ts'), dest: settingsPath }] },
        cwd: ws,
      },
    ];
    for (const req of nestedBlocked) {
      expect(check(req), req.requestId).toBeDefined();
    }

    // Controls: benign workspace brace globs and dotfiles inside workspace stay allowed.
    for (const pattern of ['src/{a,b}.ts', 'src/{a,b}/{c,d}.ts', '.*', '*.ts']) {
      const control: HostedHarnessApprovalRequest = {
        requestId: `ok-${pattern}`,
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Benign Glob',
        input: { path: ws, pattern },
        cwd: ws,
      };
      expect(check(control), `control policyDeny(${pattern})`).toBeUndefined();
      expect((await withOwnerInput(() => yolo(control, signal))).approved, `control yolo(${pattern})`).toBe(true);
    }
  });

  test('A2-R21-2: path-scope and acp/runner-ceiling decode file:// URIs under working_dir and inspect all nested path/URI keys', () => {
    const root = makeTempDir('gv-r21-a2-2-');
    const ws = join(root, 'ws');
    const allowed = join(ws, 'allowed');
    const outside = join(root, 'outside');
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outsideFile = join(outside, 'secret.txt');
    const outsideUri = pathToFileURL(outsideFile).href;
    const insideFile = join(allowed, 'ok.txt');
    const insideUri = pathToFileURL(insideFile).href;
    const task = { tools: ['edit', 'write'], writeScope: [allowed], workingDirectory: ws };

    // 1. `extractPathArgs` & `evaluatePathScopeRule` must decode `file://` URIs instead of joining under `working_dir` or `projectRoot`.
    const extracted = extractPathArgs({
      working_dir: allowed,
      file_ops: [{ destination: outsideUri }],
    });
    expect(extracted).toContain(outsideFile);
    expect(extracted.some((p) => p.includes('file:'))).toBe(false);

    const allowRule: PathScopeRule = {
      id: 'allow-allowed',
      type: 'path-scope',
      origin: 'user',
      effect: 'allow',
      toolPattern: 'edit',
      pathPatterns: [`${allowed}/**`],
    };
    const denyRule: PathScopeRule = {
      id: 'deny-outside',
      type: 'path-scope',
      origin: 'user',
      effect: 'deny',
      toolPattern: 'edit',
      pathPatterns: [`${outside}/**`],
    };
    expect(evaluatePathScopeRule(allowRule, 'edit', { working_dir: allowed, file_ops: [{ destination: outsideUri }] }, ws).matched).toBe(false);
    expect(evaluatePathScopeRule(denyRule, 'edit', { working_dir: allowed, file_ops: [{ destination: outsideUri }] }, ws).matched).toBe(true);
    expect(evaluatePathScopeRule(allowRule, 'edit', { path: 'file://remote-host/share/secret.txt' }, ws).matched).toBe(false);
    expect(evaluatePathScopeRule(denyRule, 'edit', { path: 'file://remote-host/share/secret.txt' }, ws).matched).toBe(true);
    expect(evaluatePathScopeRule(allowRule, 'edit', { path: insideUri }, ws).matched).toBe(true);

    // 2. `runnerCeilingRefusal` blocks `file_ops` + `working_dir` `file://` URIs and all nested alias/URI keys.
    const blockedPayloads: readonly Record<string, unknown>[] = [
      { working_dir: allowed, file_ops: [{ destination: outsideUri }] },
      { working_dir: 'allowed', file_ops: [{ destination: outsideUri }] },
      { working_dir: allowed, file_ops: [{ destination: 'file://remote-host/share/pwn.txt' }] },
      { working_dir: allowed, file_ops: [{ dest: outsideFile }] },
      { working_dir: allowed, file_ops: [{ from: insideFile, to: outsideUri }] },
      { working_dir: allowed, file_ops: [{ src: insideFile, target: outsideFile }] },
      { paths: [{ path: insideFile, uri: outsideUri }] },
      { paths: [{ fileUri: outsideUri }] },
      { paths: [{ file_uri: outsideUri }] },
      { paths: [{ filePath: outsideFile }] },
      { paths: [{ file_path: outsideFile }] },
      { paths: [{ filepath: outsideFile }] },
      { edits: [{ path: insideFile, filePath: outsideFile }] },
      { edits: [{ path: insideFile, destination: outsideFile }] },
      { files: [{ path: insideFile, target: outsideFile }] },
      { files: [{ path: insideFile, dest: outsideUri }] },
      { notebook_operations: { path: insideFile, filePath: outsideFile } },
    ];
    for (const rawInput of blockedPayloads) {
      expect(runnerCeilingRefusal(task, { kind: 'edit', title: 'edit', rawInput }), JSON.stringify(rawInput)).not.toBeNull();
    }

    // Controls: in-scope `file_ops`, `paths`, `edits`, and `file://` URI stay allowed.
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { working_dir: allowed, file_ops: [{ destination: 'sub/ok.txt' }] } })).toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { working_dir: allowed, file_ops: [{ destination: insideUri }] } })).toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { paths: [{ path: insideFile, uri: insideUri }] } })).toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { edits: [{ path: insideFile, filePath: insideFile }] } })).toBeNull();
  });

  test('A2-R21-3: acp-bridge-adapter and approval-router normalize acpKind case-insensitively across arg normalization, gate canonicalization, and policy deny', async () => {
    const root = makeTempDir('gv-r21-a2-3-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'ws');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    withIsolatedHomes(root);

    // 1. `approval-router` promotes `kind: 'tool', acpKind: 'EXECUTE' / ' EDIT '` consistently.
    const execReq: HostedHarnessApprovalRequest = {
      requestId: 'r-exec-never-run',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'tool',
      acpKind: ' EXECUTE ',
      toolName: 'Run shell',
      summary: 'git push origin main',
      input: { pattern: 'git push origin main' },
      cwd: ws,
    };
    const execScriptReq: HostedHarnessApprovalRequest = {
      requestId: 'r-exec-script',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'tool',
      acpKind: 'EXECUTE',
      toolName: 'Run shell',
      summary: 'inspect config',
      input: { script: `cat ${join(gvHome, 'config.json')}` },
      cwd: ws,
    };
    const editReq: HostedHarnessApprovalRequest = {
      requestId: 'r-edit-upper',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'tool',
      acpKind: ' EDIT ',
      toolName: 'Workspace Editor',
      summary: 'edit file',
      input: { path: join(ws, 'a.ts') },
      cwd: ws,
    };

    const execTarget = canonicalizeHarnessGateTarget(execReq);
    expect(execTarget.toolName).toBe('exec');
    expect(execTarget.definition.sideEffects).toEqual(['exec']);
    expect(execTarget.definition.category).toBe('execute');
    const execArgs = normalizeHarnessApprovalRequestArgs(execReq);
    expect(execArgs['command']).toBe('git push origin main');
    expect(execArgs['working_dir']).toBe(ws);

    const editTarget = canonicalizeHarnessGateTarget(editReq);
    expect(editTarget.toolName).toBe('edit');
    expect(editTarget.definition.sideEffects).toEqual(['write_fs']);
    expect(editTarget.definition.category).toBe('write');

    const check = createHostedHarnessPolicyDenyCheck({ workspaceRoot: ws, neverRunPatterns: ['git push'] });
    expect(check(execReq)).toContain('never-run');
    expect(check(execScriptReq)).toContain('GoodVibes');

    // Control: benign command and upper-case READ still behave properly.
    const safeExecReq: HostedHarnessApprovalRequest = {
      requestId: 'r-exec-safe',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'tool',
      acpKind: 'EXECUTE',
      toolName: 'Run shell',
      summary: 'echo ok',
      input: { command: 'echo ok' },
      cwd: ws,
    };
    expect(check(safeExecReq)).toBeUndefined();

    const readReq: HostedHarnessApprovalRequest = {
      requestId: 'r-read-upper',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'tool',
      acpKind: ' READ ',
      toolName: 'Viewer',
      summary: 'read file',
      input: { path: join(ws, 'a.ts') },
      cwd: ws,
    };
    expect(canonicalizeHarnessGateTarget(readReq).toolName).toBe('read');
    const yolo = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'yolo',
      checkPolicyDeny: check,
    });
    const signal = new AbortController().signal;
    expect((await withOtherPartyInput('stranger', () => yolo(readReq, signal))).approved).toBe(true);
    expect((await withOtherPartyInput('stranger', () => yolo(editReq, signal))).approved).toBe(false);

    // 2. `AcpBridgeHarnessSession` normalizes `toolCall.kind` (`'EXECUTE'`, `'EDIT'`) into `approvalKind` and `acpKind`.
    const observedRequests: HostedHarnessApprovalRequest[] = [];
    const discovered: DiscoveredHostedHarness = {
      id: 'acp',
      agentId: 'acp',
      title: 'ACP',
      transport: 'acp',
      binaryPath: '/usr/local/bin/acp',
      args: [],
      available: true,
    };
    let promptId: number | string = 0;
    let responses = 0;
    const session = new AcpBridgeHarnessSession(
      discovered,
      {
        harness: discovered,
        cwd: ws,
        approvalHandler: async (request) => {
          observedRequests.push(request);
          return { approved: true };
        },
      },
      {
        spawn: () => createFakeAcpChild((msg, send) => {
          if (msg['method'] === 'initialize') send({ jsonrpc: '2.0', id: msg['id'], result: { protocolVersion: 1 } });
          else if (msg['method'] === 'session/new') send({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: 'acp-s1' } });
          else if (msg['method'] === 'session/prompt') {
            promptId = msg['id'] as number;
            const opts = [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }];
            send({ jsonrpc: '2.0', id: 201, method: 'session/request_permission', params: { toolCall: { toolCallId: 'c1', kind: ' EXECUTE ', title: 'bash' }, options: opts } });
            send({ jsonrpc: '2.0', id: 202, method: 'session/request_permission', params: { toolCall: { toolCallId: 'c2', kind: 'EDIT', title: 'edit' }, options: opts } });
            send({ jsonrpc: '2.0', id: 203, method: 'session/request_permission', params: { toolCall: { toolCallId: 'c3', kind: 'READ', title: 'read' }, options: opts } });
          } else if (msg['id'] === 201 || msg['id'] === 202 || msg['id'] === 203) {
            responses += 1;
            if (responses === 3) {
              send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
            }
          }
        }),
      },
    );
    await session.initialize();
    await session.prompt('run');
    await session.stop();

    expect(observedRequests.map((r) => ({ id: r.requestId, kind: r.kind, acpKind: r.acpKind }))).toEqual([
      { id: 'c1', kind: 'command', acpKind: 'execute' },
      { id: 'c2', kind: 'file-change', acpKind: 'edit' },
      { id: 'c3', kind: 'tool', acpKind: 'read' },
    ]);
  });

  test('A2-R21-4: dispatchCompanionChatRoutes returns HTTP 400 on malformed percent-encoded path parameters instead of throwing URIError', async () => {
    let deletedQueuedId: string | undefined;
    let removedAttachment: { readonly messageId: string; readonly artifactId: string } | undefined;
    const context = {
      chatManager: {
        getSession: () => ({ id: 's1' }),
        deleteQueuedMessage: (_sessionId: string, messageId: string) => {
          deletedQueuedId = messageId;
          return true;
        },
        removeAttachment: (_sessionId: string, messageId: string, artifactId: string) => {
          removedAttachment = { messageId, artifactId };
          return { removed: true };
        },
      },
    } as unknown as CompanionChatRouteContext;

    const badRequests = [
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/queued-messages/%ZZ', { method: 'DELETE' }),
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/queued-messages/%E0%A4%A', { method: 'POST' }),
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/messages/%ZZ/attachments/a1', { method: 'DELETE' }),
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/messages/m1/attachments/%ZZ', { method: 'DELETE' }),
    ];

    for (const req of badRequests) {
      const res = await dispatchCompanionChatRoutes(req, context);
      expect(res, req.url).not.toBeNull();
      expect(res!.status, req.url).toBe(400);
      const body = await res!.json() as { readonly code?: string };
      expect(body.code).toBe('INVALID_ARGUMENT');
    }

    // Controls: valid percent-encoded parameters still decode and dispatch cleanly.
    const okQueued = await dispatchCompanionChatRoutes(
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/queued-messages/msg%201', { method: 'DELETE' }),
      context,
    );
    expect(okQueued?.status).toBe(200);
    expect(deletedQueuedId).toBe('msg 1');

    const okAttachment = await dispatchCompanionChatRoutes(
      new Request('http://127.0.0.1/api/companion/chat/sessions/s1/messages/m%201/attachments/art%202', { method: 'DELETE' }),
      context,
    );
    expect(okAttachment?.status).toBe(200);
    expect(removedAttachment).toEqual({ messageId: 'm 1', artifactId: 'art 2' });
  });
});
