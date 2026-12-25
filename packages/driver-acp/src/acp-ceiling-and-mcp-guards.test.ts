import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpAgentDriver,
  hasRawInputCommandPayload,
  hasRawInputWritePayload,
  runnerCeilingRefusal,
  type AcpSubprocessLike,
} from './index.ts';

function makeStubAcpDriver(onMessage: (msg: Record<string, unknown>, emit: (obj: Record<string, unknown>) => void) => void): AcpAgentDriver {
  return new AcpAgentDriver({
    spawnImpl: (): AcpSubprocessLike => {
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const enc = new TextEncoder();
      const emit = (obj: Record<string, unknown>): void => {
        ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      };
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let buf = '';
      return {
        pid: 4242,
        stdin: {
          write(chunk: string | Uint8Array): number {
            const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            buf += text;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              onMessage(msg, emit);
            }
            return text.length;
          },
        },
        stdout,
        exited: Promise.resolve(0),
        kill() {
          try {
            ctrl?.close();
          } catch {
            // closed
          }
        },
      };
    },
  });
}

describe('ACP runner ceiling patch/command traversal and read-only MCP suppression', () => {
  test('refuses tab-delimited unified and context diff headers escaping writeScope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-tab-'));
    try {
      const allowedDir = join(dir, 'allowed');
      mkdirSync(allowedDir, { recursive: true });

      const unifiedEscape = [
        '--- a/allowed/ok.txt',
        '+++\t../outside.txt',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n');
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { patch: unifiedEscape } },
        ),
      ).toContain('outside writeScope');

      const contextEscape = [
        '***\t../outside.txt\t2026-01-01',
        '---\t../outside.txt\t2026-01-02',
        '***************',
      ].join('\n');
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { patch: contextEscape } },
        ),
      ).toContain('outside writeScope');

      // Tab-delimited in-scope diff remains allowed
      const inScopeTab = [
        '---\ta/allowed/ok.txt',
        '+++\tb/allowed/ok.txt',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n');
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { patch: inScopeTab } },
        ),
      ).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('detects top-level patchText/patch_text/unifiedDiff/unified_diff and nested patches under writeScope and tools', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-patchtext-'));
    try {
      const allowedDir = join(dir, 'allowed');
      mkdirSync(allowedDir, { recursive: true });
      const applyEscape = '*** Begin Patch\n*** Update File: ../evil.txt\n@@\n-a\n+b\n*** End Patch';
      const unifiedEscape = '--- a/../evil.txt\n+++ b/../evil.txt\n@@ -1 +1 @@\n-a\n+b\n';

      const payloads: ReadonlyArray<Readonly<Record<string, unknown>>> = [
        { path: 'allowed/ok.txt', patchText: applyEscape },
        { path: 'allowed/ok.txt', patch_text: applyEscape },
        { path: 'allowed/ok.txt', unifiedDiff: unifiedEscape },
        { path: 'allowed/ok.txt', unified_diff: unifiedEscape },
        { path: 'allowed/ok.txt', input: { patch: unifiedEscape } },
        { path: 'allowed/ok.txt', items: [{ patchText: applyEscape }] },
      ];

      for (const rawInput of payloads) {
        expect(hasRawInputWritePayload(rawInput)).toBe(true);
        // Refused under read-only tools ceiling
        expect(
          runnerCeilingRefusal(
            { workingDirectory: dir, tools: ['read'] },
            { kind: 'read', rawInput },
          ),
        ).toContain('contains write payload');
        // Refused under writeScope despite decoy in-scope `path`
        expect(
          runnerCeilingRefusal(
            { workingDirectory: dir, writeScope: [allowedDir] },
            { kind: 'edit', rawInput },
          ),
        ).toContain('outside writeScope');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses nested command payloads in arbitrary objects and arrays under tools and writeScope ceilings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-nested-cmd-'));
    try {
      const allowedDir = join(dir, 'allowed');
      mkdirSync(allowedDir, { recursive: true });

      const nestedCmdPayloads: ReadonlyArray<Readonly<Record<string, unknown>>> = [
        { input: { command: 'rm -rf /' } },
        { items: [{ command: 'rm -rf /' }] },
        { params: { nested: { script: 'id' } } },
      ];

      for (const rawInput of nestedCmdPayloads) {
        expect(hasRawInputCommandPayload(rawInput)).toBe(true);
        expect(
          runnerCeilingRefusal(
            { workingDirectory: dir, tools: ['read', 'find'], writeScope: [allowedDir] },
            { kind: 'read', rawInput },
          ),
        ).toContain('contains shell command');
        expect(
          runnerCeilingRefusal(
            { workingDirectory: dir, writeScope: [allowedDir] },
            { kind: 'read', rawInput },
          ),
        ).toContain('contains shell command');
      }

      // Nesting depth > 4 fails closed explicitly with depth exceeded
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowedDir] },
          { kind: 'edit', rawInput: { a: { b: { c: { d: { e: { path: 'allowed/ok.txt' } } } } } } },
        ),
      ).toContain('depth exceeded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sets the model, then what it offers, then the mode, and never a mode that allows more than the level', async () => {
    const sent: unknown[] = [];
    const current: Record<string, unknown> = { model: 'swift', effort: 'low', web: false, mode: 'default' };
    const choices = (...values: string[]): unknown[] => values.map((value) => ({ value, name: value }));
    // Only the model `deep` can think at `max`.
    const configOptions = (): unknown[] => [
      { id: 'mode', category: 'mode', type: 'select', currentValue: current['mode'], options: choices('default', 'plan', 'acceptEdits', 'bypassPermissions') },
      { id: 'web', name: 'Web search', type: 'boolean', currentValue: current['web'] },
      { id: 'effort', category: 'thought_level', type: 'select', currentValue: current['effort'], options: choices(...(current['model'] === 'deep' ? ['low', 'max'] : ['low'])) },
      { id: 'model', category: 'model', type: 'select', currentValue: current['model'], options: choices('swift', 'deep') },
    ];
    const driver = makeStubAcpDriver((msg, emit) => {
      const { id, method, params } = msg as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
      const answer = (result: unknown): void => emit({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') answer({ protocolVersion: 1 });
      if (method === 'session/new') answer({ sessionId: 'acp-1', configOptions: configOptions() });
      if (method === 'session/set_config_option') {
        const { configId, value, type } = params ?? {};
        sent.push(type === undefined ? [configId, value] : [configId, value, type]);
        current[String(configId)] = value;
        answer({ configOptions: configOptions() });
      }
      if (method === 'session/prompt') answer({ stopReason: 'end_turn' });
    });
    const refused: unknown[] = [];
    const session = await driver.startSession({
      sessionId: 's-acp-options',
      cwd: '/tmp',
      model: 'deep',
      reasoningEffort: 'max',
      autonomyLevel: 'medium',
      options: [{ id: 'mode', value: 'bypassPermissions' }, { id: 'web', value: true }, { id: 'region', value: 'eu' }],
    });
    const callbacks = {
      onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true,
      onOptionsRefused: (values: readonly unknown[]) => { refused.push(...values); },
    };
    await session.sendTurn('one', callbacks, new AbortController().signal);
    expect(sent).toEqual([['model', 'deep'], ['web', true, 'boolean'], ['effort', 'max']]);
    expect(refused).toEqual([{ id: 'region', value: 'eu' }]);

    await session.setOptions?.({ reasoningEffort: 'max', options: [{ id: 'mode', value: 'acceptEdits' }] });
    await session.sendTurn('two', callbacks, new AbortController().signal);
    expect(sent.slice(3)).toEqual([['web', false, 'boolean'], ['mode', 'acceptEdits']]);
    await session.stop();
  });

  test('omits MCP servers on ACP session/new and session/resume only in non-owner sessions', async () => {
    const sentMcpByCall: Array<{ readonly method: string; readonly mcpServers: unknown }> = [];
    const driver = makeStubAcpDriver((msg, emit) => {
      const method = msg['method'];
      if (method === 'initialize') {
        emit({
          jsonrpc: '2.0',
          id: msg['id'],
          result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
        });
      } else if (method === 'session/new' || method === 'session/resume') {
        const params = msg['params'] as Record<string, unknown>;
        sentMcpByCall.push({ method: String(method), mcpServers: params['mcpServers'] });
        emit({ jsonrpc: '2.0', id: msg['id'], result: { sessionId: `acp-${sentMcpByCall.length}` } });
      }
    });

    const mcpServers = [
      { id: 'private-http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer tok-secret' } },
      { id: 'local-stdio', command: ['node', 'mcp.js'] },
    ];

    const planSess = await driver.startSession({
      sessionId: 's-acp-plan',
      cwd: '/tmp',
      permissionMode: 'plan',
      mcpServers,
    });
    await planSess.stop();

    const nonOwnerSess = await driver.startSession({
      sessionId: 's-acp-nonowner',
      cwd: '/tmp',
      permissionMode: 'ask',
      turnInputParty: { party: 'other', who: 'peer' },
      resumeSessionId: 'prev-acp-id',
      mcpServers,
    });
    await nonOwnerSess.stop();

    const ownerSess = await driver.startSession({
      sessionId: 's-acp-owner',
      cwd: '/tmp',
      permissionMode: 'ask',
      mcpServers,
    });
    await ownerSess.stop();

    expect(sentMcpByCall).toHaveLength(3);
    expect(sentMcpByCall[0]?.method).toBe('session/new');
    expect((sentMcpByCall[0]?.mcpServers as unknown[]).length).toBe(2);
    expect(sentMcpByCall[1]).toEqual({ method: 'session/resume', mcpServers: [] });
    expect(Array.isArray(sentMcpByCall[2]?.mcpServers)).toBe(true);
    expect((sentMcpByCall[2]?.mcpServers as unknown[]).length).toBe(2);
  });
});
