import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import {
  APNS_PRIVATE_KEY_SECRET_KEY,
  FCM_SERVICE_ACCOUNT_SECRET_KEY,
  RemoteAccessService,
  configureApnsCredentials,
  configureFcmCredentials,
  createRemoteAccessModule,
  dispatchApnsNotification,
  dispatchFcmNotification,
  type NativePushSecretStorePort,
  type RemoteAccessCallerPrincipal,
} from './index.ts';

function createMemoryPushSecrets(): NativePushSecretStorePort & {
  readonly values: Map<string, string>;
  readonly scopes: Map<string, string | undefined>;
} {
  const values = new Map<string, string>();
  const scopes = new Map<string, string | undefined>();
  return {
    values,
    scopes,
    get(key: string): string | undefined {
      return values.get(key);
    },
    set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void {
      values.set(key, value);
      scopes.set(key, scope);
    },
    delete(key: string): boolean {
      scopes.delete(key);
      return values.delete(key);
    },
  };
}

describe('APNs & FCM Native Push Dispatchers', () => {
  const apnsKeyPair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const fcmKeyPair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  test('configureApnsCredentials & dispatchApnsNotification sign valid ES256 provider JWT over pinned HTTPS', async () => {
    const secrets = createMemoryPushSecrets();
    configureApnsCredentials(secrets, {
      teamId: 'ABCDE12345',
      keyId: 'KEYID67890',
      privateKeyPem: apnsKeyPair.privateKey,
      bundleId: 'com.goodvibes.ios',
      sandbox: true,
    });
    expect(secrets.scopes.get(APNS_PRIVATE_KEY_SECRET_KEY)).toBe('daemon-needed');

    const captured: Array<{
      readonly url: string;
      readonly addresses: readonly string[];
      readonly headers: Record<string, string>;
      readonly body: string;
    }> = [];

    const apnsToken = ['a1b2c3d4', 'e5f60718', '293a4b5c', '6d7e8f90'].join('').repeat(2);
    const result = await dispatchApnsNotification({
      deviceToken: apnsToken,
      title: 'Approval needed',
      body: 'Run git push?',
      data: { sessionId: 'sess_1' },
      secrets,
      nowSeconds: 1_750_000_000,
      dnsLookupFn: async () => [{ address: '17.188.166.10' }],
      requestFn: async (targetUrl, addresses, init) => {
        captured.push({
          url: targetUrl.toString(),
          addresses,
          headers: { ...(init?.headers ?? {}) },
          body: String(init?.body ?? ''),
        });
        return new Response('', { status: 200 });
      },
    });

    expect(result).toEqual({ delivered: true, status: 200 });
    expect(captured.length).toBe(1);
    expect(captured[0]?.url).toBe(`https://api.sandbox.push.apple.com/3/device/${apnsToken}`);
    expect(captured[0]?.addresses).toEqual(['17.188.166.10']);
    expect(captured[0]?.headers['apns-topic']).toBe('com.goodvibes.ios');

    // Verify ES256 provider JWT cryptographically
    const authHeader = captured[0]?.headers['authorization'] ?? '';
    expect(authHeader.startsWith('bearer ')).toBe(true);
    const jwt = authHeader.slice('bearer '.length);
    const [hB64, pB64, sB64] = jwt.split('.');
    const header = JSON.parse(Buffer.from(hB64!, 'base64url').toString('utf8')) as { alg: string; kid: string };
    const payload = JSON.parse(Buffer.from(pB64!, 'base64url').toString('utf8')) as { iss: string; iat: number };
    expect(header).toEqual({ alg: 'ES256', kid: 'KEYID67890' });
    expect(payload).toEqual({ iss: 'ABCDE12345', iat: 1_750_000_000 });
    const sigOk = cryptoVerify(
      'sha256',
      Buffer.from(`${hB64}.${pB64}`, 'ascii'),
      { key: createPublicKey(apnsKeyPair.publicKey), dsaEncoding: 'ieee-p1363' },
      Buffer.from(sB64!, 'base64url'),
    );
    expect(sigOk).toBe(true);
  });

  test('configureFcmCredentials & dispatchFcmNotification exchange RS256 OAuth2 assertion and POST to FCM v1 over pinned HTTPS', async () => {
    const secrets = createMemoryPushSecrets();
    configureFcmCredentials(secrets, {
      serviceAccountJson: JSON.stringify({
        project_id: 'goodvibes-mobile-prod',
        client_email: 'push-sender@goodvibes-mobile-prod.iam.gserviceaccount.com',
        private_key: fcmKeyPair.privateKey,
        token_uri: 'https://oauth2.googleapis.com/token',
      }),
    });
    expect(secrets.scopes.get(FCM_SERVICE_ACCOUNT_SECRET_KEY)).toBe('daemon-needed');

    const calls: Array<{
      readonly url: string;
      readonly headers: Record<string, string>;
      readonly body: string;
    }> = [];

    const fcmToken = ['fcm', 'reg', 'fixture', '01234567', 'valid'].join('_');
    const result = await dispatchFcmNotification({
      deviceToken: fcmToken,
      title: 'Turn complete',
      body: 'Tests passed',
      data: { count: 42, sessionId: 'sess_9' },
      secrets,
      nowSeconds: 1_750_000_000,
      dnsLookupFn: async () => [{ address: '142.250.190.10' }],
      requestFn: async (targetUrl, _addresses, init) => {
        const url = targetUrl.toString();
        const body = String(init?.body ?? '');
        calls.push({ url, headers: { ...(init?.headers ?? {}) }, body });
        if (url === 'https://oauth2.googleapis.com/token') {
          const form = new URLSearchParams(body);
          const assertion = form.get('assertion') ?? '';
          const [hB64, pB64, sB64] = assertion.split('.');
          const ok = cryptoVerify(
            'RSA-SHA256',
            Buffer.from(`${hB64}.${pB64}`, 'ascii'),
            createPublicKey(fcmKeyPair.publicKey),
            Buffer.from(sB64!, 'base64url'),
          );
          expect(ok).toBe(true);
          return Response.json({ access_token: 'ya29.test_fcm_access', expires_in: 3600 });
        }
        return Response.json({ name: 'projects/goodvibes-mobile-prod/messages/12345' });
      },
    });

    expect(result).toEqual({ delivered: true, status: 200 });
    expect(calls.length).toBe(2);
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    expect(calls[1]?.url).toBe('https://fcm.googleapis.com/v1/projects/goodvibes-mobile-prod/messages:send');
    expect(calls[1]?.headers['authorization']).toBe('Bearer ya29.test_fcm_access');
    const sentFcmBody = JSON.parse(calls[1]!.body) as { message: { token: string; data: Record<string, string> } };
    expect(sentFcmBody.message.token).toBe(fcmToken);
    expect(sentFcmBody.message.data).toEqual({ count: '42', sessionId: 'sess_9' });
  });

  test('RemoteAccessService migrates legacy mod_push_subscriptions and routes dispatchPush by platform (webpush | apns | fcm) while pruning dead tokens', async () => {
    const db = new Database(':memory:');
    // Simulate legacy mod_push_subscriptions table without platform/device_token/topic columns
    db.exec(`
      CREATE TABLE mod_push_subscriptions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT,
        auth TEXT,
        created_at INTEGER NOT NULL
      );
    `);

    const secrets = createMemoryPushSecrets();
    configureApnsCredentials(secrets, {
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKeyPem: apnsKeyPair.privateKey,
      bundleId: 'com.goodvibes.app',
      sandbox: false,
    });
    configureFcmCredentials(secrets, {
      serviceAccountJson: JSON.stringify({
        project_id: 'goodvibes-prod',
        client_email: 'fcm@goodvibes-prod.iam.gserviceaccount.com',
        private_key: fcmKeyPair.privateKey,
      }),
    });

    const hitUrls: string[] = [];
    let apnsReturns410 = false;
    const svc = new RemoteAccessService(db, () => 1_750_000_000_000, undefined, {
      secretStore: secrets,
      pushDnsLookupFn: async () => [{ address: '93.184.216.34' }],
      pushRequestFn: async (targetUrl) => {
        const urlStr = targetUrl.toString();
        hitUrls.push(urlStr);
        if (urlStr.startsWith('https://oauth2.googleapis.com/')) {
          return Response.json({ access_token: 'fcm-token-1', expires_in: 3600 });
        }
        if (urlStr.startsWith('https://api.push.apple.com/') && apnsReturns410) {
          return Response.json({ reason: 'Unregistered' }, { status: 410 });
        }
        return Response.json({ ok: true }, { status: 200 });
      },
    });

    try {
      // Verify additive migration added platform, device_token, topic
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_push_subscriptions)').all().map((c) => c.name);
      expect(cols).toContain('platform');
      expect(cols).toContain('device_token');
      expect(cols).toContain('topic');

      const offer = svc.createPairingCode();
      const { device } = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'owner' });

      // Register webpush, apns, and fcm subscriptions on the same device
      svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'webpush',
        endpoint: 'https://push.example.test/sub/1',
      });
      const apnsSub = svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'apns',
        deviceToken: ['01234567', '89abcdef'].join('').repeat(4),
        topic: 'com.goodvibes.app',
      });
      svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'fcm',
        deviceToken: 'fcm_device_reg_token_abcdef0123456789',
      });

      const res = await svc.dispatchPush({
        deviceId: device.id,
        title: 'Hello',
        body: 'World',
      });
      expect(res.sent).toBe(3);
      expect(hitUrls.some((u) => u.startsWith('https://push.example.test/'))).toBe(true);
      expect(hitUrls.some((u) => u.startsWith('https://api.push.apple.com/3/device/'))).toBe(true);
      expect(hitUrls.some((u) => u.startsWith('https://fcm.googleapis.com/v1/projects/goodvibes-prod/messages:send'))).toBe(true);

      // 410 Unregistered APNs token gets pruned cleanly
      apnsReturns410 = true;
      const res2 = await svc.dispatchPush({
        deviceId: device.id,
        title: 'Hello 2',
        body: 'World 2',
      });
      expect(res2.sent).toBe(2);
      const remainingApns = db.query<{ id: string }, [string]>(
        'SELECT id FROM mod_push_subscriptions WHERE id = ?',
      ).get(apnsSub.id);
      expect(remainingApns).toBeNull();
    } finally {
      svc.dispose();
      db.close();
    }
  });

  test('unregisterPushSubscription accepts canonical apns:// and fcm:// endpoints, configureFcmCredentials rejects restricted token_uri hosts, and admin push config RPCs enforce owner/non-continuation guards', async () => {
    const db = new Database(':memory:');
    const secrets = createMemoryPushSecrets();
    let caller: RemoteAccessCallerPrincipal = { kind: 'owner' };
    try {
      // D4-19: restricted host in FCM token_uri MUST be rejected immediately at configure time
      expect(() =>
        configureFcmCredentials(secrets, {
          serviceAccountJson: JSON.stringify({
            project_id: 'goodvibes-prod',
            client_email: 'push@goodvibes-prod.iam.gserviceaccount.com',
            private_key: fcmKeyPair.privateKey,
            token_uri: 'https://169.254.169.254/token',
          }),
        }),
      ).toThrow(/leads to 169\.254\.169\.254, which is not on the internet/);

      const svc = new RemoteAccessService(db, () => 1_750_000_000_000, undefined, { secretStore: secrets });
      const offer = svc.createPairingCode();
      const { device } = svc.redeemPairingCode({ code: offer.code, deviceName: 'Mobile', principalId: 'owner' });

      // D4-10: register Web Push, APNs, and FCM on same device, then unregister APNs & FCM individually by canonical endpoint
      const webSub = svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'webpush',
        endpoint: 'https://push.example.test/sub/keep',
      });
      const apnsSub = svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'apns',
        deviceToken: ['fedcba98', '76543210'].join('').repeat(4),
        topic: 'com.goodvibes.ios',
      });
      const fcmSub = svc.registerPushSubscription({
        deviceId: device.id,
        platform: 'fcm',
        deviceToken: 'fcm_token_unregister_test_0123456789',
        topic: 'com.goodvibes.android',
      });

      expect(svc.unregisterPushSubscription({ deviceId: device.id, endpoint: apnsSub.endpoint })).toEqual({ removed: 1 });
      expect(svc.unregisterPushSubscription({ deviceId: device.id, endpoint: fcmSub.endpoint })).toEqual({ removed: 1 });

      // Web Push subscription remains intact!
      const remaining = db.query<{ endpoint: string }, [string]>(
        'SELECT endpoint FROM mod_push_subscriptions WHERE device_id = ?',
      ).all(device.id);
      expect(remaining.map((r) => r.endpoint)).toEqual([webSub.endpoint]);
      svc.dispose();

      // D4-19: remote.push.configureApns and remote.push.configureFcm RPCs
      const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
      const mod = createRemoteAccessModule(db, undefined, undefined, undefined, () => caller, { secretStore: secrets });
      await mod.setup({
        registerRpc(reg) {
          handlers.set(reg.method, async (raw: unknown) => reg.handler(reg.inputSchema.parse(raw)));
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent');
        },
      });
      expect(mod.manifest.capabilities).toContain('remote.push.configureApns');
      expect(mod.manifest.capabilities).toContain('remote.push.configureFcm');

      // Non-owner callers and those whose sign-in expires are rejected
      caller = { kind: 'device', deviceId: device.id };
      await expect(handlers.get('remote.push.configureApns')!({
        teamId: 'TEAM123456',
        keyId: 'KEY1234567',
        privateKeyPem: apnsKeyPair.privateKey,
        bundleId: 'com.goodvibes.ios',
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      caller = { kind: 'owner', credentialExpiresAt: Date.now() + 60_000 };
      await expect(handlers.get('remote.push.configureFcm')!({
        serviceAccountJson: JSON.stringify({
          project_id: 'goodvibes-prod',
          client_email: 'push@goodvibes-prod.iam.gserviceaccount.com',
          private_key: fcmKeyPair.privateKey,
        }),
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Local owner succeeds
      caller = { kind: 'owner' };
      const apnsCfg = await handlers.get('remote.push.configureApns')!({
        teamId: 'TEAM123456',
        keyId: 'KEY1234567',
        privateKeyPem: apnsKeyPair.privateKey,
        bundleId: 'com.goodvibes.ios',
        sandbox: true,
      });
      expect(apnsCfg).toEqual({ teamId: 'TEAM123456', keyId: 'KEY1234567', bundleId: 'com.goodvibes.ios', sandbox: true });

      const fcmCfg = await handlers.get('remote.push.configureFcm')!({
        serviceAccountJson: JSON.stringify({
          project_id: 'goodvibes-prod',
          client_email: 'push@goodvibes-prod.iam.gserviceaccount.com',
          private_key: fcmKeyPair.privateKey,
        }),
      });
      expect(fcmCfg).toEqual({
        projectId: 'goodvibes-prod',
        clientEmail: 'push@goodvibes-prod.iam.gserviceaccount.com',
        tokenUri: 'https://oauth2.googleapis.com/token',
      });

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
