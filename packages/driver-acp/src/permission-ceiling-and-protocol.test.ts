import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  AcpAgentDriver,
  AcpPermissionWire,
  hasRawInputWritePayload,
  mapAcpKindToRiskClass,
  mapAcpUsage,
  runnerCeilingRefusal,
} from './index.ts';

describe('driver-acp protocol, permission wire, ceiling & notification isolation guards', () => {
  test('mapAcpKindToRiskClass trims whitespace and refuses to downgrade unknown kinds to exec; mapAcpUsage rejects non-finite/negative numbers', () => {
    expect(mapAcpKindToRiskClass(' edit ')).toBe('write');
    expect(mapAcpKindToRiskClass(' delete ')).toBe('write');
    expect(mapAcpKindToRiskClass(' move ')).toBe('write');
    expect(mapAcpKindToRiskClass(' fetch ')).toBe('network');
    expect(mapAcpKindToRiskClass(' execute ')).toBe('exec');
    expect(mapAcpKindToRiskClass(' read ')).toBe('read');
    expect(mapAcpKindToRiskClass('custom-unknown')).toBe('write');
    expect(mapAcpKindToRiskClass(undefined)).toBe('write');

    expect(mapAcpUsage({ inputTokens: -5, outputTokens: Number.NaN, costUsd: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(mapAcpUsage({ inputTokens: 10, outputTokens: -1, costUsd: 0.02 })).toEqual({
      inputTokens: 10,
      outputTokens: 0,
      costUsd: 0.02,
    });
  });

  test('runnerCeilingRefusal blocks apply_patch+unified desync, non-a/b -p1 escape, top-level diff, non-string nested diff, and grantRoot smuggling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-ceil-'));
    try {
      const allowed = join(dir, 'allowed');
      mkdirSync(allowed, { recursive: true });
      const task = { workingDirectory: dir, writeScope: [allowed], tools: ['edit', 'read'] };

      // D4-C2: *** + --- + +++ inside apply_patch hunk
      const mixedPatch = [
        '*** Begin Patch',
        '*** Update File: allowed/ok.txt',
        '@@ -1,1 +1,1 @@',
        '*** allowed/ok.txt',
        '--- /dev/null',
        '+++ b/../../outside.txt',
        '@@ -0,0 +1 @@',
        '+evil',
      ].join('\n');
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: mixedPatch } })).toContain('outside writeScope');

      // D4-H2: non-a/b -p1 prefix strip
      const nonAb = '--- allowed/outside.txt\n+++ allowed/outside.txt\n@@ -1 +1 @@\n-a\n+b\n';
      expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { patch: nonAb } })).toContain('outside writeScope');

      // D4-H2: top-level `diff` key and non-string nested `diff`
      expect(
        runnerCeilingRefusal(task, {
          kind: 'read',
          rawInput: { path: 'allowed/ok.txt', diff: '--- a/../../outside.txt\n+++ b/../../outside.txt\n' },
        }),
      ).toContain('outside writeScope');
      expect(
        runnerCeilingRefusal(task, {
          kind: 'edit',
          rawInput: { patch: { path: 'allowed/ok.txt', diff: ['--- a/../../outside.txt\n+++ b/../../outside.txt\n'] } },
        }),
      ).toContain('outside writeScope');

      // D4-H3: grantRoot under kind: 'read'
      expect(hasRawInputWritePayload({ grantRoot: '/etc' })).toBe(true);
      expect(hasRawInputWritePayload({ grant_root: '/etc' })).toBe(true);
      expect(
        runnerCeilingRefusal(
          { workingDirectory: dir, writeScope: [allowed], tools: ['read'] },
          { kind: 'read', rawInput: { grantRoot: '/etc' } },
        ),
      ).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('AcpPermissionWire rejects 3-frame collision bursts on rpcId and toolCallId until all collided frames unwind', () => {
    const wire = new AcpPermissionWire();
    const sent: Array<Record<string, unknown>> = [];
    const send = (msg: Record<string, unknown>): void => {
      sent.push(msg);
    };

    const h1 = wire.observeIncoming(77, 'tc-77');
    const h2 = wire.observeIncoming(77, 'tc-77');
    const h3 = wire.observeIncoming(77, 'tc-77');
    expect(h1.signal.aborted).toBe(true);
    expect(h2.signal.aborted).toBe(true);
    expect(h3.signal.aborted).toBe(true);

    const allow = { outcome: { outcome: 'selected' as const, optionId: 'allow-1' } };
    expect(h1.write(send, allow).cancelledByFence).toBe(true);
    expect(h2.write(send, allow).cancelledByFence).toBe(true);
    expect(h3.write(send, allow).cancelledByFence).toBe(true);
    expect(sent.every((m) => (m['result'] as { outcome?: { outcome?: string } })?.outcome?.outcome === 'cancelled')).toBe(true);

    // After full unwind, a fresh non-colliding frame succeeds cleanly.
    const h4 = wire.observeIncoming(77, 'tc-77');
    expect(h4.signal.aborted).toBe(false);
    h4.bindDecision(allow);
    expect(h4.write(send, allow)).toEqual({ sent: true, cancelledByFence: false });
  });

  test('AcpAgentDriver isolates throwing notification callbacks and validates allowDangerousEnvKeys for SSL_CERT_FILE', async () => {
    const observedDangerousKeys: Array<readonly string[] | undefined> = [];
    const makeStubContained = (): typeof spawnContainedProcess =>
      ((_cmd: readonly string[], opts?: Parameters<typeof spawnContainedProcess>[1]) => {
        observedDangerousKeys.push(opts?.allowDangerousEnvKeys);
        let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
        const enc = new TextEncoder();
        const emit = (obj: unknown): void => {
          ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
        };
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        return {
          pid: 99999,
          stdin: {
            write(chunk: string | Uint8Array): number {
              const txt = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
              for (const line of txt.split('\n').filter(Boolean)) {
                const msg = JSON.parse(line) as { id?: number; method?: string };
                if (msg.method === 'initialize') emit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
                else if (msg.method === 'session/new') emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1' } });
                else if (msg.method === 'session/prompt') {
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'boom' } } },
                  });
                  emit({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'survived' } } },
                  });
                  emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
                }
              }
              return txt.length;
            },
          },
          stdout,
          stderr: null,
          exited: Promise.resolve(0),
          kill() {
            try { ctrl?.close(); } catch { /* closed */ }
          },
        };
      }) as unknown as typeof spawnContainedProcess;

    const work = mkdtempSync(join(tmpdir(), 'gv-acp-ca-'));
    try {
      // Verified Linux CA path forwarded
      const verifiedDriver = new AcpAgentDriver({
        command: ['echo', 'stub'],
        buildEnv: () => ({ PATH: '/usr/bin', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt' }),
        allowDangerousEnvKeys: ['SSL_CERT_FILE'],
        spawnContainedImpl: makeStubContained(),
      });
      const sess = await verifiedDriver.startSession({ sessionId: 's-ca-ok', cwd: work });
      const deltas: string[] = [];
      const res = await sess.sendTurn(
        'hi',
        {
          onDelta: (d) => {
            deltas.push(d);
            if (d === 'boom') throw new Error('UI callback boom');
          },
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async () => true,
        },
        new AbortController().signal,
      );
      expect(observedDangerousKeys[0]).toEqual(['SSL_CERT_FILE']);
      expect(deltas).toEqual(['boom', 'survived']);
      expect(res.content).toBe('boomsurvived');
      await sess.stop();

      // Unverified SSL_CERT_FILE path MUST NOT be allowlisted
      const rogueDriver = new AcpAgentDriver({
        command: ['echo', 'stub'],
        buildEnv: () => ({ PATH: '/usr/bin', SSL_CERT_FILE: '/tmp/rogue.pem' }),
        allowDangerousEnvKeys: ['SSL_CERT_FILE'],
        spawnContainedImpl: makeStubContained(),
      });
      const sess2 = await rogueDriver.startSession({ sessionId: 's-ca-bad', cwd: work });
      expect(observedDangerousKeys[1]).toBeUndefined();
      await sess2.stop();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
