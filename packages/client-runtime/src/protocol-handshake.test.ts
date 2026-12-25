import { describe, expect, test } from 'bun:test';
import { GoodVibesClient } from './client.ts';

describe('GoodVibesClient protocolVersion handshake', () => {
  test('checkHealthProtocol accepts v1 daemons and older daemons missing protocolVersion with zero warnings', async () => {
    const warnings: string[] = [];
    let healthBody: Record<string, unknown> = {
      ok: true,
      version: '4.4.0',
      cursor: 4,
      protocolVersion: 1,
      minClientProtocolVersion: 1,
    };

    const fetchStub: typeof fetch = Object.assign(
      async () => Response.json(healthBody),
      { preconnect: () => {} },
    );

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      reconnect: false,
      fetchImpl: fetchStub,
      onProtocolWarning: (msg) => { warnings.push(msg); },
    });

    try {
      const res1 = await client.checkHealthProtocol();
      expect(res1?.compatible).toBe(true);
      expect(client.getState().daemonProtocolVersion).toBe(1);
      expect(client.getState().protocolWarning).toBeUndefined();
      expect(warnings).toEqual([]);

      // Older v4 daemon omitting protocolVersion is treated as protocol v1
      healthBody = { ok: true, version: '4.2.4', cursor: 2 };
      const resOld = await client.checkHealthProtocol();
      expect(resOld?.compatible).toBe(true);
      expect(client.getState().daemonProtocolVersion).toBe(1);
      expect(client.getState().protocolWarning).toBeUndefined();
      expect(warnings).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  test('emits non-blocking protocolWarning when daemon advertises an incompatible future major protocol version', async () => {
    const warnings: Array<{ readonly warning: string; readonly daemon: number; readonly client: number }> = [];
    const fetchStub: typeof fetch = Object.assign(
      async () =>
        Response.json({
          ok: true,
          version: '5.0.0',
          cursor: 1,
          protocolVersion: 2,
          minClientProtocolVersion: 2,
        }),
      { preconnect: () => {} },
    );
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      reconnect: false,
      fetchImpl: fetchStub,
      onProtocolWarning: (warning, info) => {
        warnings.push({
          warning,
          daemon: info.daemonProtocolVersion,
          client: info.clientProtocolVersion,
        });
      },
    });

    try {
      const res = await client.checkHealthProtocol();
      expect(res?.compatible).toBe(false);
      expect(client.isClosed).toBe(false);
      expect(client.getState().daemonProtocolVersion).toBe(2);
      expect(client.getState().protocolWarning).toContain('v2');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.daemon).toBe(2);
      expect(warnings[0]?.client).toBe(1);
    } finally {
      client.dispose();
    }
  });
});
