// Proves: Hosted-harness command requests validate input.cwd / input.working_dir / per-entry dirs and preserve commands[] metadata + args; OpenCode forwards cwd/working_dir/commands/args; redaction catches repeated Bearer prefixes in O(n); and bundle-archive rejects unnormalized, NUL, drive-prefixed, duplicate, and colliding tar members.
// Red when: input.cwd or relative working_dir under request.cwd bypasses reachesProductPastGate/never-run, commands[] with command/argv strips cwd/working_dir/env or ignores args, Bearer Bearer leaks the following token, or ././goodvibes-bundle.json / dir/./file / duplicates bypass manifest validation.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createHostedHarnessApprovalHandler,
  createHostedHarnessPolicyDenyCheck,
  normalizeHarnessApprovalRequestArgs,
} from '../platform/src/platform/harnesses/approval-router.js';
import {
  createOpenCodeHarnessAdapter,
  type OpenCodeChildProcess,
} from '../platform/src/platform/harnesses/opencode-adapter.js';
import type { HostedHarnessApprovalRequest } from '../platform/src/platform/harnesses/types.js';
import { BUNDLE_MANIFEST_MEMBER, readBundleArchive } from '../platform/src/platform/runtime/ecosystem/bundle-archive.js';
import { execShellCommandsAt } from '../platform/src/platform/runtime/permissions/exec-command-text.js';
import { extractPathArgs } from '../platform/src/platform/runtime/permissions/rules/path-scope.js';
import { withOwnerInput } from '../platform/src/platform/security/turn-input-party.js';
import {
  findCredentialCandidates,
  maskCredentialCandidates,
  redactDiagnosticText,
} from '../platform/src/platform/utils/redaction.js';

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

function createTarHeader(name: string, size: number, typeFlag: string): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  const write = (offset: number, text: string): void => {
    const bytes = enc.encode(text);
    header.set(bytes, offset);
  };
  write(0, name);
  write(100, '0000644\0');
  write(108, '0000000\0');
  write(116, '0000000\0');
  write(124, `${size.toString(8).padStart(11, '0')}\0`);
  write(136, `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  write(257, 'ustar\0');
  write(263, '00');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  write(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function padTarBlock(data: Uint8Array): Uint8Array {
  const rem = data.length % 512;
  if (rem === 0) return data;
  const out = new Uint8Array(data.length + (512 - rem));
  out.set(data, 0);
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function paxRecord(key: string, value: string): Uint8Array {
  const enc = new TextEncoder();
  const body = ` ${key}=${value}\n`;
  let len = enc.encode(body).length + 1;
  for (;;) {
    const total = enc.encode(`${len}${body}`).length;
    if (total === len) return enc.encode(`${len}${body}`);
    len = total;
  }
}

describe('R23 Track A2 security regressions', () => {
  test('A2-R23-1: command requests inspect input.cwd, working_dir, relative dirs under request.cwd, symlinks/URIs, execShellCommandsAt/extractPathArgs cwd, and OpenCode forwarding', async () => {
    const root = makeTempDir('gv-r23-a2-1-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'ws');
    const otherDir = join(root, 'other');
    const linkToGv = join(root, 'gv-link');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    symlinkSync(gvHome, linkToGv);
    writeFileSync(join(otherDir, 'deploy.sh'), '#!/bin/sh\ngit push --force\n', 'utf8');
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

    const blockedRequests: readonly HostedHarnessApprovalRequest[] = [
      // input.cwd pointing into ~/.goodvibes via tilde, $HOME, absolute, file://, symlink, or alongside benign working_dir
      {
        requestId: 'cwd-tilde',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'ls',
        input: { command: 'ls', cwd: '~/.goodvibes' },
        cwd: ws,
      },
      {
        requestId: 'cwd-dollar-home',
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'ls',
        input: { command: 'ls', cwd: '$HOME/.goodvibes' },
        cwd: ws,
      },
      {
        requestId: 'cwd-file-uri',
        sessionId: 's1',
        harnessId: 'opencode',
        kind: 'command',
        toolName: 'bash',
        summary: 'ls',
        input: { command: 'ls', cwd: pathToFileURL(gvHome).href },
        cwd: ws,
      },
      {
        requestId: 'cwd-symlink',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'ls',
        input: { command: 'ls', cwd: linkToGv },
        cwd: ws,
      },
      {
        requestId: 'cwd-hidden-beside-benign-working-dir',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'ls',
        input: { command: 'ls', working_dir: ws, cwd: '~/.goodvibes' },
        cwd: ws,
      },
      // Relative working_dir / cwd resolved against request.cwd (not workspaceRoot)
      {
        requestId: 'rel-dot-under-gv-request-cwd',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'ls',
        input: { command: 'ls', working_dir: '.' },
        cwd: gvHome,
      },
      {
        requestId: 'rel-dot-under-tilde-gv-request-cwd',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'ls',
        input: { command: 'ls', working_dir: '.' },
        cwd: '~/.goodvibes',
      },
      {
        requestId: 'rel-goodvibes-under-home-request-cwd',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'command',
        toolName: 'exec',
        summary: 'cat daemon.token',
        input: { command: 'cat daemon.token', working_dir: '.goodvibes' },
        cwd: root,
      },
      {
        requestId: 'rel-cwd-goodvibes-under-home-request-cwd',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'cat daemon.token',
        input: { command: 'cat daemon.token', cwd: '.goodvibes' },
        cwd: root,
      },
      // Non-string cwd / working_dir fails closed
      {
        requestId: 'non-string-cwd',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'echo ok',
        input: { command: 'echo ok', cwd: { dir: gvHome } },
        cwd: ws,
      },
      {
        requestId: 'non-string-working-dir',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: 'echo ok',
        input: { command: 'echo ok', working_dir: 123 },
        cwd: ws,
      },
    ];

    for (const req of blockedRequests) {
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
      expect((await withOwnerInput(() => yoloNoCheck(req, signal))).approved, `yoloNoCheck(${req.requestId})`).toBe(false);
    }

    // Never-run script lookup honors input.cwd even alongside benign working_dir
    const neverRunViaCwd: readonly HostedHarnessApprovalRequest[] = [
      {
        requestId: 'never-run-input-cwd',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: './deploy.sh',
        input: { command: './deploy.sh', cwd: otherDir },
        cwd: ws,
      },
      {
        requestId: 'never-run-input-cwd-beside-working-dir',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'command',
        toolName: 'Bash',
        summary: './deploy.sh',
        input: { command: './deploy.sh', working_dir: ws, cwd: otherDir },
        cwd: ws,
      },
    ];
    for (const req of neverRunViaCwd) {
      expect(check(req), `neverRun(${req.requestId})`).toContain('git push');
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
    }

    // Direct unit checks on execShellCommandsAt and extractPathArgs for top-level cwd fallback and dual working_dir+cwd
    expect(execShellCommandsAt({ command: 'cat daemon.token', cwd: gvHome })).toEqual([
      { text: 'cat daemon.token', cwd: gvHome },
    ]);
    expect(execShellCommandsAt({ command: 'cat daemon.token', working_dir: ws, cwd: gvHome })).toEqual([
      { text: 'cat daemon.token', cwd: ws },
      { text: 'cat daemon.token', cwd: gvHome },
    ]);
    expect(execShellCommandsAt({ working_dir: ws, commands: [{ cmd: 'ls', cwd: '~/.goodvibes' }] })).toEqual([
      { text: 'ls', cwd: '~/.goodvibes' },
    ]);
    expect(extractPathArgs({ cwd: gvHome, path: 'daemon.token' })).toContain(join(gvHome, 'daemon.token'));
    expect(extractPathArgs({ working_dir: ws, cwd: gvHome, path: 'daemon.token' })).toContain(join(gvHome, 'daemon.token'));

    // OpenCode adapter end-to-end: forwards payload cwd, working_dir, commands, and args into approval request
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const sseStream = new ReadableStream<Uint8Array>({ start(c) { sseCtrl = c; } });
    const capturedOcRequests: HostedHarnessApprovalRequest[] = [];
    const capturedOcDecisions: boolean[] = [];
    const ocWaiters: Array<() => void> = [];
    const waitForOcCount = (count: number): Promise<void> => new Promise((resolve) => {
      const checkDone = (): void => {
        if (capturedOcDecisions.length >= count) resolve();
      };
      if (capturedOcDecisions.length >= count) { resolve(); return; }
      ocWaiters.push(checkDone);
    });
    const ocHarness = {
      id: 'opencode' as const,
      agentId: 'opencode',
      title: 'OpenCode',
      transport: 'opencode-http' as const,
      binaryPath: '/bin/opencode',
      args: ['serve'],
      available: true,
    };
    const ocSession = createOpenCodeHarnessAdapter(
      ocHarness,
      {
        harness: ocHarness,
        cwd: ws,
        approvalHandler: async (req, sig) => {
          capturedOcRequests.push(req);
          const decision = await withOwnerInput(() => yolo(req, sig));
          capturedOcDecisions.push(decision.approved);
          for (const notify of ocWaiters) notify();
          return decision;
        },
      },
      {
        spawn: () => {
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          return {
            pid: 53001,
            stdout: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
            stderr: new ReadableStream<Uint8Array<ArrayBuffer>>({ start(c) { c.close(); } }),
            exited,
            kill() { resolveExit(0); },
          } satisfies OpenCodeChildProcess;
        },
        allocatePort: async () => 41391,
        generatePassword: () => ['r23', 'opencode', 'pw', '987654321'].join('-'),
        fetch: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
          if (url.pathname === '/global/health') return Response.json({ healthy: true });
          if (url.pathname === '/session' && init?.method === 'POST') return Response.json({ id: 'oc-r23' });
          if (url.pathname === '/event') return new Response(sseStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          if (url.pathname.includes('/permissions/')) return Response.json({ ok: true });
          return new Response('not found', { status: 404 });
        },
      },
    );
    await ocSession.initialize();
    const enc = new TextEncoder();
    const ocPayloads = [
      { id: 'oc-cwd', sessionID: 'oc-r23', type: 'bash', command: 'ls', cwd: '~/.goodvibes' },
      { id: 'oc-wd', sessionID: 'oc-r23', type: 'bash', command: 'ls', working_dir: gvHome },
      { id: 'oc-cmds', sessionID: 'oc-r23', type: 'bash', commands: [{ command: 'cat daemon.token', cwd: '~/.goodvibes' }] },
      { id: 'oc-args', sessionID: 'oc-r23', type: 'bash', command: ['bash', '-c'], args: ['cat ~/.goodvibes/daemon.token'] },
    ];
    for (const props of ocPayloads) {
      sseCtrl.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'permission.updated', properties: props })}\n\n`));
    }
    await waitForOcCount(ocPayloads.length);
    await ocSession.stop();
    expect(capturedOcRequests).toHaveLength(ocPayloads.length);
    expect(capturedOcRequests[0]?.input['cwd']).toBe('~/.goodvibes');
    expect(capturedOcRequests[1]?.input['working_dir']).toBe(gvHome);
    expect(capturedOcRequests[2]?.input['commands']).toEqual([{ command: 'cat daemon.token', cwd: '~/.goodvibes' }]);
    expect(capturedOcRequests[3]?.input['args']).toEqual(['cat ~/.goodvibes/daemon.token']);
    expect(capturedOcDecisions).toEqual([false, false, false, false]);

    // Control: benign command with workspace cwd/working_dir stays allowed in YOLO
    const control: HostedHarnessApprovalRequest = {
      requestId: 'ctrl-benign-cwd',
      sessionId: 's1',
      harnessId: 'claude-code',
      kind: 'command',
      toolName: 'Bash',
      summary: 'echo ok',
      input: { command: 'echo ok', cwd: ws, working_dir: '.' },
      cwd: ws,
    };
    expect(check(control)).toBeUndefined();
    expect((await withOwnerInput(() => yolo(control, signal))).approved).toBe(true);
  });

  test('A2-R23-2: commands[] preserves cwd/working_dir/env across command/argv/cmd_base64 and handles top-level + per-entry args with fail-closed validation', async () => {
    const root = makeTempDir('gv-r23-a2-2-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'ws');
    const otherDir = join(root, 'other');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'push.sh'), '#!/bin/sh\ngit push origin main\n', 'utf8');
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

    // Verify metadata preservation directly on normalized args
    const normalizedCmdMeta = normalizeHarnessApprovalRequestArgs({
      requestId: 'norm-meta',
      sessionId: 's1',
      harnessId: 'acp',
      kind: 'command',
      toolName: 'exec',
      summary: 'batch',
      input: {
        commands: [
          { command: 'cat daemon.token', cwd: gvHome, env: { FOO: 'bar' } },
          { argv: ['ls', '-la'], working_dir: gvHome, env: { GOODVIBES_HOME: '/tmp/x' } },
        ],
      },
      cwd: ws,
    });
    expect(normalizedCmdMeta['commands']).toEqual([
      { cwd: gvHome, env: { FOO: 'bar' }, cmd: 'cat daemon.token' },
      { working_dir: gvHome, env: { GOODVIBES_HOME: '/tmp/x' }, cmd: 'ls -la' },
    ]);

    const blockedInputs: readonly Record<string, unknown>[] = [
      // commands[] with `command` or `argv` key + cwd / working_dir / env
      { commands: [{ command: 'ls', cwd: '~/.goodvibes' }] },
      { commands: [{ argv: ['ls'], working_dir: '~/.goodvibes' }] },
      { commands: [{ command: 'echo ok', env: { GOODVIBES_HOME: '/tmp/override' } }] },
      { commands: [{ argv: ['echo', 'ok'], env: { LD_PRELOAD: '/tmp/evil.so' } }] },
      { commands: [{ command: './push.sh', cwd: otherDir }] },
      { commands: [{ argv: ['./push.sh'], working_dir: otherDir }] },
      // Top-level `{ command: string[], args: string[] }` and `{ argv: string[], args: string[] }`
      { command: ['cat'], args: ['~/.goodvibes/daemon.token'] },
      { command: ['git'], args: ['push', '--force'] },
      { argv: ['cat'], args: ['~/.goodvibes/daemon.token'] },
      { cmd: ['bash', '-c'], args: ['cat ~/.goodvibes/daemon.token'] },
      // Per-entry `commands[].args` with string and string[] bases
      { commands: [{ command: 'cat', args: ['~/.goodvibes/daemon.token'] }] },
      { commands: [{ command: ['cat'], args: ['~/.goodvibes/daemon.token'] }] },
      { commands: [{ cmd: 'git', args: ['push', '--force'] }] },
      { commands: [{ argv: ['git'], args: ['push', 'origin'] }] },
      { commands: [{ command: 'cat', args: ['daemon.token'], cwd: '~/.goodvibes' }] },
      // Non-array / malformed / orphan `args` fail closed at top level and per entry
      { command: 'cat', args: '~/.goodvibes/daemon.token' },
      { command: 'cat', args: { target: '~/.goodvibes/daemon.token' } },
      { command: 'cat', args: 42 },
      { args: ['~/.goodvibes/daemon.token'] },
      { commands: [{ command: 'cat', args: '~/.goodvibes/daemon.token' }] },
      { commands: [{ cmd: 'cat', args: { file: 'x' } }] },
      { commands: [{ cmd: 'cat', args: [123] }] },
      { commands: [{ cmd_base64: Buffer.from('cat').toString('base64'), args: ['~/.goodvibes/daemon.token'] }] },
      { commands: [{ command: 'echo ok', cwd: 123 }] },
      { commands: [{ argv: ['echo', 'ok'], working_dir: { dir: ws } }] },
    ];

    for (const input of blockedInputs) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `a2-r23-2-${JSON.stringify(input)}`,
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'run',
        input,
        cwd: ws,
      };
      expect(check(req), `policyDeny(${req.requestId})`).toBeDefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `yolo(${req.requestId})`).toBe(false);
      // Never-run-only cases (like git push / ./push.sh) need checkPolicyDeny; product-reach and unverifiable cases fail yoloNoCheck too.
      if (!JSON.stringify(input).includes('push')) {
        expect((await withOwnerInput(() => yoloNoCheck(req, signal))).approved, `yoloNoCheck(${req.requestId})`).toBe(false);
      }
    }

    // Controls: benign commands[] with command/argv + args + safe cwd/env stay allowed
    const controls: readonly Record<string, unknown>[] = [
      { command: ['git'], args: ['status'] },
      { command: 'echo', args: [] },
      { command: 'echo ok', args: null },
      { commands: [{ command: 'git', args: ['status'], cwd: ws, env: { LANG: 'C' } }] },
      { commands: [{ argv: ['echo'], args: ['hello'], working_dir: ws }] },
    ];
    for (const input of controls) {
      const req: HostedHarnessApprovalRequest = {
        requestId: `ctrl-${JSON.stringify(input)}`,
        sessionId: 's1',
        harnessId: 'acp',
        kind: 'command',
        toolName: 'exec',
        summary: 'benign',
        input,
        cwd: ws,
      };
      expect(check(req), `control policyDeny(${req.requestId})`).toBeUndefined();
      expect((await withOwnerInput(() => yolo(req, signal))).approved, `control yolo(${req.requestId})`).toBe(true);
    }
  });

  test('A2-R23-3: redaction catches repeated Bearer prefixes without leaking tokens and stays strictly linear on long Bearer chains', () => {
    // Construct secret-shaped test tokens at runtime (zero credential literals in source).
    const liveToken = ['sk', 'live', '9876543210abcdef'].join('_');
    const superToken = ['Super', 'Secret', 'Token', '42'].join('');

    const doubleBearer = `Bearer Bearer ${liveToken}`;
    expect(findCredentialCandidates(doubleBearer).map((c) => c.value)).toEqual(['Bearer', liveToken]);
    expect(maskCredentialCandidates(doubleBearer)).toBe('Bearer Bearer [REDACTED_TOKEN]');
    expect(redactDiagnosticText(doubleBearer)).not.toContain(liveToken);

    const mixedCase = `bearer Bearer ${superToken}`;
    expect(maskCredentialCandidates(mixedCase)).toBe('bearer Bearer [REDACTED_TOKEN]');
    expect(redactDiagnosticText(mixedCase)).not.toContain(superToken);

    const tripleBearer = `Bearer Bearer Bearer ${liveToken}`;
    expect(maskCredentialCandidates(tripleBearer)).toBe('Bearer Bearer Bearer [REDACTED_TOKEN]');

    const slashBearer = `Bearer foo/Bearer ${superToken}`;
    const maskedSlash = maskCredentialCandidates(slashBearer);
    expect(maskedSlash).not.toContain(superToken);
    expect(maskedSlash).toBe('Bearer [REDACTED_TOKEN] [REDACTED_TOKEN]');

    // Long repeated Bearer chain must process cleanly in O(n) and still redact the trailing secret.
    const longChain = `${'Bearer '.repeat(20_000)}${superToken}`;
    const longMasked = maskCredentialCandidates(longChain);
    expect(longMasked).not.toContain(superToken);
    expect(longMasked.endsWith('Bearer [REDACTED_TOKEN]')).toBe(true);

    // Controls: prose and placeholders stay intact.
    expect(maskCredentialCandidates('the bearer of bad news')).toBe('the bearer of bad news');
    expect(maskCredentialCandidates('Authorization: Bearer YOUR_TOKEN_HERE')).toBe('Authorization: Bearer YOUR_TOKEN_HERE');
  });

  test('A2-R23-4: bundle-archive normalizes repeated ./ prefixes and rejects internal ., bare ., NUL, drive prefixes, duplicates, collisions, and unsafe PAX overrides', () => {
    const enc = new TextEncoder();
    const benignManifest = enc.encode(JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0' }));
    const evilManifest = enc.encode(JSON.stringify({ id: 'evil', name: 'Evil', version: '9.9.9' }));
    const payload = enc.encode('payload');

    const buildTar = (entries: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array; readonly type?: string }>): Uint8Array => {
      const blocks: Uint8Array[] = [];
      for (const entry of entries) {
        blocks.push(createTarHeader(entry.name, entry.data.length, entry.type ?? '0'));
        if (entry.data.length > 0) blocks.push(padTarBlock(entry.data));
      }
      blocks.push(new Uint8Array(1024));
      return concatBytes(...blocks);
    };

    // 1. Repeated `././goodvibes-bundle.json` shadowing `goodvibes-bundle.json` is rejected as a duplicate member.
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: `././${BUNDLE_MANIFEST_MEMBER}`, data: evilManifest },
    ]))).toThrow(/duplicate member/);

    // 2. Direct duplicate member paths (and single `./` duplicate) are rejected.
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: `./${BUNDLE_MANIFEST_MEMBER}`, data: evilManifest },
    ]))).toThrow(/duplicate member/);
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: 'src/a.js', data: payload },
      { name: 'src/a.js', data: payload },
    ]))).toThrow(/duplicate member/);

    // 3. Internal `.` segment, bare `.`, `./`, `./.`, trailing `/` on regular file, NUL byte, Windows drive prefix, backslash, absolute path, and `..` are rejected.
    const invalidPaths = [
      'dir/./file.js',
      './dir/./file.js',
      '.',
      './',
      './.',
      'src/file.js/',
      'C:/evil.js',
      'C:evil.js',
      './C:evil.js',
      '/etc/passwd',
      'a\\b.js',
      'a/../b.js',
      'a//b.js',
    ];
    for (const badPath of invalidPaths) {
      expect(() => readBundleArchive(buildTar([
        { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
        { name: badPath, data: payload },
      ])), `invalid path ${badPath}`).toThrow(/refused/);
    }

    // 4. PAX `path=` containing NUL byte, PAX `size=` override, PAX `linkpath=` override, global PAX `path=`, and dangling PAX header are rejected.
    const buildTarWithPax = (paxType: 'x' | 'g', paxBytes: Uint8Array, ustarName = 'fallback.txt'): Uint8Array => buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: 'PaxHeaders/item', data: paxBytes, type: paxType },
      { name: ustarName, data: payload },
    ]);
    expect(() => readBundleArchive(buildTarWithPax('x', paxRecord('path', 'src/a\0b.js')))).toThrow(/refused/);
    expect(() => readBundleArchive(buildTarWithPax('x', paxRecord('size', '7')))).toThrow(/refused/);
    expect(() => readBundleArchive(buildTarWithPax('x', paxRecord('linkpath', '/etc/passwd')))).toThrow(/refused/);
    expect(() => readBundleArchive(buildTarWithPax('g', paxRecord('path', 'override.js')))).toThrow(/refused/);
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: 'PaxHeaders/dangling', data: paxRecord('path', 'orphan.js'), type: 'x' },
    ]))).toThrow(/dangling pax/);

    // 5. File-vs-directory collisions are rejected.
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: 'foo', data: payload },
      { name: 'foo/bar.js', data: payload },
    ]))).toThrow(/conflicts/);
    expect(() => readBundleArchive(buildTar([
      { name: BUNDLE_MANIFEST_MEMBER, data: benignManifest },
      { name: 'foo/', data: new Uint8Array(0), type: '5' },
      { name: 'foo', data: payload },
    ]))).toThrow(/conflicts/);

    // 6. Controls: valid `tar -cf` archive with root `.` / `./` directory, `src/` directory, git-archive global comment PAX, `./goodvibes-bundle.json`, and `./src/index.js` succeeds cleanly.
    const validTar = buildTar([
      { name: 'pax_global_header', data: paxRecord('comment', '0123456789abcdef'), type: 'g' },
      { name: './', data: new Uint8Array(0), type: '5' },
      { name: './src/', data: new Uint8Array(0), type: '5' },
      { name: `./${BUNDLE_MANIFEST_MEMBER}`, data: benignManifest },
      { name: './src/index.js', data: payload },
    ]);
    const parsed = readBundleArchive(validTar);
    expect(parsed.manifest).toEqual({ id: 'demo', name: 'Demo', version: '1.0.0' });
    expect([...parsed.files.keys()].sort()).toEqual([BUNDLE_MANIFEST_MEMBER, 'src/index.js']);

    // Single `././goodvibes-bundle.json` (no duplicate) normalizes cleanly so its manifest IS the validated manifest.
    const repeatedDotSingle = readBundleArchive(buildTar([
      { name: `././${BUNDLE_MANIFEST_MEMBER}`, data: benignManifest },
    ]));
    expect(repeatedDotSingle.manifest).toEqual({ id: 'demo', name: 'Demo', version: '1.0.0' });
    expect([...repeatedDotSingle.files.keys()]).toEqual([BUNDLE_MANIFEST_MEMBER]);
  });
});
