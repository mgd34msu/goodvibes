import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  MAX_PIPE_HANDSHAKE_FRAME_BYTES,
  RELAY_PROTOCOL_VERSION,
  RelayServer,
  RemoteAccessService,
  createMemoryRelaySocketPair,
  createRemoteAccessModule,
  encodeDaemonPipeFrame,
  generateRelayIdentity,
  parseRelayControlFrame,
  signRelayRegisterProof,
  type RelayControlFrame,
  type RelaySocket,
  type RemoteAccessCallerPrincipal,
} from './index.ts';

function createModuleHarness(params: {
  readonly db: Database;
  readonly getCallerPrincipal: () => RemoteAccessCallerPrincipal | undefined;
  readonly authoritySigningKey?: Uint8Array | string | undefined;
  readonly trustedAuthorityIds?: readonly string[] | undefined;
}) {
  let svc: RemoteAccessService | null = null;
  const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
  const mod = createRemoteAccessModule(
    params.db,
    undefined,
    (s) => { svc = s; },
    undefined,
    params.getCallerPrincipal,
    {
      ...(params.authoritySigningKey !== undefined ? { authoritySigningKey: params.authoritySigningKey } : {}),
      ...(params.trustedAuthorityIds !== undefined ? { trustedAuthorityIds: params.trustedAuthorityIds } : {}),
    },
  );
  const ctx: ModuleContext = {
    registerRpc: (def) => {
      rpcs.set(def.method, async (raw: unknown) => {
        const parsed = def.inputSchema ? def.inputSchema.parse(raw) : raw;
        return def.handler(parsed as never);
      });
    },
    publishEvent: () => { throw new Error('Unexpected publishEvent'); },
  };
  void mod.setup(ctx);
  return {
    getService: (): RemoteAccessService => {
      if (!svc) throw new Error('RemoteAccessService not ready');
      return svc;
    },
    callRpc: async <T = unknown>(method: string, input?: unknown): Promise<T> => {
      const fn = rpcs.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return (await fn(input)) as T;
    },
    dispose: () => { void mod.dispose?.(); },
  };
}

async function registerManualDaemon(
  daemonLeft: RelaySocket,
  identity: Awaited<ReturnType<typeof generateRelayIdentity>>['identity'],
): Promise<void> {
  let resolveRegistered!: () => void;
  const registered = new Promise<void>((resolve) => { resolveRegistered = resolve; });
  daemonLeft.onText((raw) => {
    const f = parseRelayControlFrame(raw);
    if (!f) return;
    if (f.type === 'challenge') {
      void signRelayRegisterProof(identity, f.nonce).then((sig) => {
        daemonLeft.sendText(JSON.stringify({
          type: 'prove',
          rid: identity.rendezvousId,
          nonce: f.nonce,
          sig,
        } satisfies RelayControlFrame));
      });
    } else if (f.type === 'registered') {
      resolveRegistered();
    }
  });
  daemonLeft.sendText(JSON.stringify({
    type: 'register',
    version: RELAY_PROTOCOL_VERSION,
    rid: identity.rendezvousId,
    pub: identity.publicKeyBase64Url,
  } satisfies RelayControlFrame));
  await registered;
}

describe('mod-remote-access expiring credential guards and pre-handshake relay caps', () => {
  test('expiring and continuation callers cannot mint permanent credentials via sibling RPCs', async () => {
    const db = new Database(':memory:');
    const remoteDb = new Database(':memory:');
    let caller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner', authSource: 'token' };
    const harness = createModuleHarness({
      db,
      getCallerPrincipal: () => caller,
    });
    try {
      const svc = harness.getService();
      const remoteSvc = new RemoteAccessService(remoteDb);
      remoteSvc.authority.bumpRevision();
      const validSnap = remoteSvc.authority.exportSnapshot({ includeTokenHashes: true });

      // Seed an active companion token and a pairing handoff while acting as permanent owner
      const mintedCompanion = await harness.callRpc<{ record: { id: string } }>('pairing.companion.mint', {
        surface: 'desktop',
        peerId: 'peer-1',
      });
      const handoff = await harness.callRpc<{ code: string }>('pairing.handoff.create', {
        baseUrl: 'https://daemon.example.test',
        offers: ['notifications', 'passkey'],
      });

      const restrictedCallers: readonly RemoteAccessCallerPrincipal[] = [
        // Short-lived Cloudflare Access owner JWT
        { kind: 'owner', authSource: 'token', credentialExpiresAt: Date.now() + 300_000 },
        // Continuation token caller
        { kind: 'owner', authSource: 'continuation', credentialExpiresAt: Date.now() + 60_000 },
        { kind: 'owner', authSource: 'continuation' },
      ];

      for (const restricted of restrictedCallers) {
        caller = restricted;
        await expect(
          harness.callRpc('pairing.authority.sync', validSnap),
        ).rejects.toThrow(/short-lived or continuation/i);
        await expect(
          harness.callRpc('pairing.companion.mint', { surface: 'mobile' }),
        ).rejects.toThrow(/short-lived or continuation/i);
        await expect(
          harness.callRpc('pairing.companion.rotate', { id: mintedCompanion.record.id }),
        ).rejects.toThrow(/short-lived or continuation/i);
        await expect(
          harness.callRpc('pairing.handoff.complete', {
            code: handoff.code,
            deviceName: 'Expiring Passkey Device',
            principalId: 'owner',
            passkey: {
              credentialId: 'cred-exp-1',
              publicKeyCoseBase64Url: 'pQECAyYgASFYIPtest',
            },
          }),
        ).rejects.toThrow(/short-lived or continuation/i);
        await expect(
          harness.callRpc('relay.identity.rotate', {}),
        ).rejects.toThrow(/short-lived or continuation/i);
      }

      // Permanent owner caller still succeeds across all sibling RPCs
      caller = { kind: 'owner', authSource: 'token' };
      const rotated = await harness.callRpc<{ record: { id: string } }>('pairing.companion.rotate', {
        id: mintedCompanion.record.id,
      });
      expect(rotated.record.id).not.toBe(mintedCompanion.record.id);

      const syncRes = await harness.callRpc<{ applied: boolean }>('pairing.authority.sync', validSnap);
      expect(syncRes.applied).toBe(true);

      // Handoff completion without raw passkey injection still redeems cleanly
      const completed = await harness.callRpc<{ device: { id: string } }>('pairing.handoff.complete', {
        code: handoff.code,
        deviceName: 'Phone',
        principalId: 'user-1',
      });
      expect(completed.device.id).toBeTruthy();
      expect(svc.listDevices().some((d) => d.id === completed.device.id)).toBe(true);
    } finally {
      remoteDb.close();
      harness.dispose();
      db.close();
    }
  });

  test('pairing.authority.sync enforces optional authoritySigningKey and trustedAuthorityIds', async () => {
    const db = new Database(':memory:');
    const remoteDb = new Database(':memory:');
    const hmacKey = 'authority-hmac-test-secret-0123456789';
    const remoteSvc = new RemoteAccessService(remoteDb, undefined, undefined, {
      authoritySigningKey: hmacKey,
    });
    const trustedId = remoteSvc.authority.getAuthorityId();
    const harness = createModuleHarness({
      db,
      getCallerPrincipal: () => ({ kind: 'owner', authSource: 'token' }),
      authoritySigningKey: hmacKey,
      trustedAuthorityIds: [trustedId],
    });
    try {
      remoteSvc.authority.bumpRevision();
      const signedSnap = remoteSvc.authority.exportSnapshot({ includeTokenHashes: false });
      const unsignedSnap = { ...signedSnap, signature: undefined };

      await expect(harness.callRpc('pairing.authority.sync', unsignedSnap)).rejects.toThrow(/signature/i);

      const applied = await harness.callRpc<{ applied: boolean }>('pairing.authority.sync', signedSnap);
      expect(applied.applied).toBe(true);

      const untrustedDb = new Database(':memory:');
      try {
        const untrustedSvc = new RemoteAccessService(untrustedDb, undefined, undefined, {
          authoritySigningKey: hmacKey,
        });
        untrustedSvc.authority.bumpRevision();
        untrustedSvc.authority.bumpRevision();
        const untrustedSnap = untrustedSvc.authority.exportSnapshot({ includeTokenHashes: false });
        await expect(harness.callRpc('pairing.authority.sync', untrustedSnap)).rejects.toThrow(/untrusted authority/i);
      } finally {
        untrustedDb.close();
      }
    } finally {
      remoteDb.close();
      harness.dispose();
      db.close();
    }
  });

  test('RelayServer enforces cumulative pre-handshake byte cap and handshake timeout until daemon replies', async () => {
    const { identity } = await generateRelayIdentity();
    let now = 1_700_000_000_000;
    const srv = new RelayServer({
      nowFn: () => now,
      pipeHandshakeTimeoutMs: 5_000,
      pipeIdleTimeoutMs: 60_000,
    });
    const d = createMemoryRelaySocketPair('10.0.0.1');
    srv.attach(d.right);
    await registerManualDaemon(d.left, identity);

    // 1. Client sends 1B then 128B (cumulative 129B > 128B) before daemon reply -> evicted with 1009/message-too-large
    const cFlood = createMemoryRelaySocketPair('10.0.0.2');
    let floodCloseCode = 0;
    let floodCloseReason = '';
    cFlood.left.onClose((code, reason) => {
      floodCloseCode = code ?? 0;
      floodCloseReason = reason ?? '';
    });
    srv.attach(cFlood.right);
    cFlood.left.sendText(JSON.stringify({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
    } satisfies RelayControlFrame));
    cFlood.left.sendBinary(new Uint8Array(1));
    expect(floodCloseCode).toBe(0);
    cFlood.left.sendBinary(new Uint8Array(MAX_PIPE_HANDSHAKE_FRAME_BYTES));
    expect(floodCloseCode).toBe(1009);
    expect(floodCloseReason).toBe('message-too-large');

    // 2. Client sends 1B and never gets daemon reply -> evicted at pipeHandshakeTimeoutMs (not held to pipeIdleTimeoutMs)
    const cStall = createMemoryRelaySocketPair('10.0.0.3');
    let stallCloseCode = 0;
    let stallCloseReason = '';
    cStall.left.onClose((code, reason) => {
      stallCloseCode = code ?? 0;
      stallCloseReason = reason ?? '';
    });
    srv.attach(cStall.right);
    cStall.left.sendText(JSON.stringify({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
    } satisfies RelayControlFrame));
    cStall.left.sendBinary(new Uint8Array(1));

    // Also open an established pipe that DOES receive daemon reply so we verify it survives handshake timeout
    const cLive = createMemoryRelaySocketPair('10.0.0.4');
    let livePipeId = '';
    let liveClosed = false;
    cLive.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'connected') livePipeId = f.pipeId;
    });
    cLive.left.onClose(() => { liveClosed = true; });
    srv.attach(cLive.right);
    cLive.left.sendText(JSON.stringify({
      type: 'connect',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
    } satisfies RelayControlFrame));
    cLive.left.sendBinary(new Uint8Array(32));
    d.left.sendBinary(encodeDaemonPipeFrame(livePipeId, new Uint8Array(32)));

    // Advance past pipeHandshakeTimeoutMs (5s) but well before pipeIdleTimeoutMs (60s)
    now += 6_000;
    srv.pruneExpired();
    expect(stallCloseCode).toBe(1008);
    expect(stallCloseReason).toBe('pipe-handshake-timeout');
    expect(liveClosed).toBe(false);

    // Established pipe can forward large frames freely after daemon reply
    cLive.left.sendBinary(new Uint8Array(4096));
    expect(liveClosed).toBe(false);
  });
});
