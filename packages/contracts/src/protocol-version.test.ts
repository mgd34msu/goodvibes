import { describe, expect, test } from 'bun:test';
import {
  checkProtocolCompatibility,
  MIN_COMPATIBLE_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  WsServerFrameSchema,
} from './index.ts';

describe('wire protocol version & non-breaking handshake', () => {
  test('exports protocolVersion 1 and minCompatibleProtocolVersion 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MIN_COMPATIBLE_PROTOCOL_VERSION).toBe(1);
  });

  test('treats missing protocolVersion (older daemon) and same-major different app versions as compatible', () => {
    expect(checkProtocolCompatibility(undefined)).toEqual({
      compatible: true,
      daemonProtocolVersion: 1,
      clientProtocolVersion: 1,
    });
    expect(checkProtocolCompatibility(null)).toEqual({
      compatible: true,
      daemonProtocolVersion: 1,
      clientProtocolVersion: 1,
    });
    expect(checkProtocolCompatibility({ version: '4.2.4' })).toEqual({
      compatible: true,
      daemonProtocolVersion: 1,
      clientProtocolVersion: 1,
    });
    expect(
      checkProtocolCompatibility({
        protocolVersion: 1,
        minClientProtocolVersion: 1,
        version: '4.2.6',
      }),
    ).toEqual({
      compatible: true,
      daemonProtocolVersion: 1,
      clientProtocolVersion: 1,
    });
  });

  test('flags incompatible future major protocol versions with a clear reason', () => {
    const newerDaemon = checkProtocolCompatibility({ protocolVersion: 2, minClientProtocolVersion: 1 });
    expect(newerDaemon.compatible).toBe(false);
    if (!newerDaemon.compatible) {
      expect(newerDaemon.daemonProtocolVersion).toBe(2);
      expect(newerDaemon.clientProtocolVersion).toBe(1);
      expect(newerDaemon.reason).toContain('v2');
    }

    const higherMinClient = checkProtocolCompatibility({ protocolVersion: 2, minClientProtocolVersion: 2 });
    expect(higherMinClient.compatible).toBe(false);
    if (!higherMinClient.compatible) {
      expect(higherMinClient.reason).toContain('requires client protocol v2');
    }
  });

  test('WsServerFrameSchema accepts optional hello and subscribed protocol frames', () => {
    expect(
      WsServerFrameSchema.safeParse({
        kind: 'hello',
        protocolVersion: 1,
        minClientProtocolVersion: 1,
        version: '4.2.6',
      }).success,
    ).toBe(true);

    expect(
      WsServerFrameSchema.safeParse({
        kind: 'subscribed',
        protocolVersion: 1,
      }).success,
    ).toBe(true);
  });
});
