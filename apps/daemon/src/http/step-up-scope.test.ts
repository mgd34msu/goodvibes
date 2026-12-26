import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import {
  base64UrlEncode,
  encodeStepUpAssertionHeader,
  STEP_UP_ASSERTION_HEADER,
} from '@goodvibes/mod-remote-access';
import { startDaemon, type RunningDaemon } from '../server.ts';
import { resolveEffectiveStepUpScope, shouldRequireStepUpForTransport } from './shared.ts';

const daemons: RunningDaemon[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    try {
      await d.stop();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createStubDriver(): AgentDriver {
  const caps = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id: 'native',
    displayName: 'Stub native',
    capabilities: caps,
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Stub native',
        installed: true,
        authenticated: true,
        models: ['native-model'],
        capabilities: caps,
      };
    },
    async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
      return {
        sessionId: cfg.sessionId,
        driverId: 'native',
        async sendTurn(prompt: string, callbacks) {
          callbacks.onDelta(prompt);
          return { content: prompt, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

function encodeCoseEd25519(rawPubKey: Uint8Array): string {
  // Minimal CBOR map: { 1: 1 (OKP), 3: -8 (EdDSA), -1: 6 (Ed25519), -2: bstr(32) }
  const out = Buffer.concat([
    Buffer.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21, 0x58, rawPubKey.length]),
    Buffer.from(rawPubKey),
  ]);
  return base64UrlEncode(out);
}

function makeEd25519Passkey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const publicKeyCoseBase64Url = encodeCoseEd25519(rawPub);
  const credentialId = `cred_${createHash('sha256').update(rawPub).digest('hex').slice(0, 12)}`;

  const signChallenge = (challenge: string, origin: string, rpId: string, signCount = 1): string => {
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin,
    }), 'utf8');
    const rpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x05]); // UP | UV
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(signCount, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter]);
    const clientDataHash = createHash('sha256').update(clientDataJSON).digest();
    const signedBytes = Buffer.concat([authData, clientDataHash]);
    const sig = sign(null, signedBytes, privateKey);
    return encodeStepUpAssertionHeader({
      credentialId,
      clientDataJSONBase64Url: base64UrlEncode(clientDataJSON),
      authenticatorDataBase64Url: base64UrlEncode(authData),
      signatureBase64Url: base64UrlEncode(sig),
    });
  };

  return { credentialId, publicKeyCoseBase64Url, signChallenge };
}

async function callRpc(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ id: '1', method, params }),
  });
  const text = await resp.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = { raw: text };
  }
  return { status: resp.status, body };
}

describe('3-way passkey step-up scope (off | relay | all-remote)', () => {
  test('resolveEffectiveStepUpScope handles defaults, legacy migration, and explicit off override', () => {
    const makeSink = (map: Record<string, unknown>) => ({
      getSetting<T>(key: string, fallback: T): T {
        return (key in map ? map[key] : fallback) as T;
      },
    });

    expect(resolveEffectiveStepUpScope(makeSink({}))).toBe('off');
    expect(resolveEffectiveStepUpScope(makeSink({ 'remote.requireStepUpForMutations': true }))).toBe('relay');
    expect(resolveEffectiveStepUpScope(makeSink({ 'remote.stepUpScope': 'off', 'remote.requireStepUpForMutations': true }))).toBe('off');
    expect(resolveEffectiveStepUpScope(makeSink({ 'remote.stepUpScope': 'relay' }))).toBe('relay');
    expect(resolveEffectiveStepUpScope(makeSink({ 'remote.stepUpScope': 'all-remote' }))).toBe('all-remote');

    expect(shouldRequireStepUpForTransport('off', { isRelayed: true, isRemoteNonLoopback: true })).toBe(false);
    expect(shouldRequireStepUpForTransport('relay', { isRelayed: true, isRemoteNonLoopback: true })).toBe(true);
    expect(shouldRequireStepUpForTransport('relay', { isRelayed: false, isRemoteNonLoopback: true })).toBe(false);
    expect(shouldRequireStepUpForTransport('all-remote', { isRelayed: false, isRemoteNonLoopback: true })).toBe(true);
    expect(shouldRequireStepUpForTransport('all-remote', { isRelayed: false, isRemoteNonLoopback: false })).toBe(false);
  });

  test('enforces off, relay, and all-remote across relay, Cloudflare, Tailscale, reverse-proxied, direct local loopback, and WS', async () => {
    const dataDir = makeTempDir('gv-stepup-scope-');
    const wsDir = makeTempDir('gv-stepup-scope-ws-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);

    const ownerAuth = { authorization: `Bearer ${daemon.token}` };
    await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
    await callRpc(daemon.url, ownerAuth, 'settings.set', {
      key: 'remote.allowedOrigins',
      value: ['https://remote.example.test'],
    });
    await callRpc(daemon.url, ownerAuth, 'settings.set', {
      key: 'remote.stepUpRpId',
      value: 'remote.example.test',
    });

    // Pair an admin device so paired-channel remote requests are authenticated
    const pairCode = (await callRpc(daemon.url, ownerAuth, 'remote.createPairingCode', {
      scopes: ['admin', 'session:read', 'session:write'],
    })).body['result'] as { code: string };
    const redeemResp = await fetch(`${daemon.url}/api/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairCode.code, deviceName: 'Remote Phone', principalId: 'phone-1' }),
    });
    expect(redeemResp.status).toBe(200);
    const redeemed = (await redeemResp.json()) as { bearerToken: string; device: { id: string } };
    const deviceAuth = { authorization: `Bearer ${redeemed.bearerToken}` };

    // Register an owner passkey + device passkey
    const ownerKey = makeEd25519Passkey();
    const deviceKey = makeEd25519Passkey();
    await callRpc(daemon.url, ownerAuth, 'stepup.credentials.register', {
      credentialId: ownerKey.credentialId,
      publicKeyCoseBase64Url: ownerKey.publicKeyCoseBase64Url,
      label: 'Owner Key',
    });
    await callRpc(daemon.url, ownerAuth, 'stepup.credentials.register', {
      credentialId: deviceKey.credentialId,
      publicKeyCoseBase64Url: deviceKey.publicKeyCoseBase64Url,
      label: 'Device Key',
      deviceId: redeemed.device.id,
    });

    const proj = (await callRpc(daemon.url, ownerAuth, 'project.upsert', {
      name: 'Scope Test',
      path: wsDir,
    })).body['result'] as { id: string };

    // --- 1. scope: 'off' (even if legacy requireStepUpForMutations was true) ---
    daemon.sink.setSetting('remote.requireStepUpForMutations', true);
    daemon.sink.setSetting('remote.stepUpScope', 'off');

    const offRelayed = await callRpc(
      daemon.url,
      { ...deviceAuth, 'x-goodvibes-relayed': '1' },
      'session.create',
      { projectId: proj.id, title: 'Off Relayed' },
    );
    expect(offRelayed.status).toBe(200);

    const offCloudflare = await callRpc(
      daemon.url,
      { ...deviceAuth, 'cf-connecting-ip': '198.51.100.10', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'Off CF' },
    );
    expect(offCloudflare.status).toBe(200);

    const offTailscale = await callRpc(
      daemon.url,
      { ...deviceAuth, 'tailscale-user-login': 'alice@example.test', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'Off Tailscale' },
    );
    expect(offTailscale.status).toBe(200);

    // --- 2. scope: 'relay' ---
    daemon.sink.setSetting('remote.stepUpScope', 'relay');

    const relayPrompted = await callRpc(
      daemon.url,
      { ...deviceAuth, 'x-goodvibes-relayed': '1' },
      'session.create',
      { projectId: proj.id, title: 'Relay Blocked' },
    );
    expect(relayPrompted.status).toBe(428);
    expect(relayPrompted.body['code']).toBe('STEP_UP_REQUIRED');

    // Paired device over Cloudflare / reverse-proxy / direct remote HTTPS is NOT prompted under 'relay'
    const relayCloudflareAllowed = await callRpc(
      daemon.url,
      { ...deviceAuth, 'cf-connecting-ip': '198.51.100.10', 'x-forwarded-proto': 'https', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'Relay CF Allowed' },
    );
    expect(relayCloudflareAllowed.status).toBe(200);

    // The sound of a dictation comes in many calls and asks for nothing, its text does. That of another device is no part of it
    await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-voice', enabled: true });
    const relayedStatus = async (method: string, params: Record<string, unknown>): Promise<number> => (
      (await callRpc(daemon.url, { ...deviceAuth, 'x-goodvibes-relayed': '1' }, method, params)).status
    );
    const sound = { part: 0, offset: 0, mimeType: 'audio/webm', dataBase64: 'AAAA', durationMs: 250 };
    expect(await relayedStatus('voice.recordings.add', { recordingId: 'dictation-1', ...sound })).toBe(200);
    expect(await relayedStatus('voice.transcribe', { recordingId: 'dictation-1' })).toBe(428);
    expect(await relayedStatus('voice.recordings.discard', { recordingId: 'dictation-1' })).toBe(200);
    expect((await callRpc(daemon.url, ownerAuth, 'voice.recordings.add', { recordingId: 'dictation-2', ...sound })).status).toBe(200);
    expect(await relayedStatus('voice.recordings.discard', { recordingId: 'dictation-2' })).toBe(428);

    // The passkey is asked for once for a file of a mail that comes in pieces: only this device goes on with what it opened, and only in turn
    const relayed = { ...deviceAuth, 'x-goodvibes-relayed': '1', origin: 'https://remote.example.test' };
    let signCount = 1;
    const confirmed = async (method: string, params: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
      const minted = (await callRpc(daemon.url, relayed, 'stepup.challenge.mint', { method: 'POST', path: `/api/rpc/${method}` })).body['result'];
      signCount += 1;
      const signed = deviceKey.signChallenge((minted as { challenge: string }).challenge, 'https://remote.example.test', 'remote.example.test', signCount);
      return callRpc(daemon.url, { ...relayed, [STEP_UP_ASSERTION_HEADER]: signed }, method, params);
    };
    await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-email', enabled: true });
    const pieceBytes = 6 * 1024 * 1024;
    const film = Buffer.alloc(2 * pieceBytes + 1, 7);
    for (const fileId of ['att_large-file', 'att_other-file']) {
      let received = 0;
      while (received < film.length) {
        const added = await callRpc(daemon.url, ownerAuth, 'email.files.add', {
          fileId, name: 'film.bin', sizeBytes: film.length, offset: received, dataBase64: film.toString('base64', received, received + 1024 * 1024),
        });
        expect(added.status).toBe(200);
        received = (added.body['result'] as { received: number }).received;
      }
    }
    const first = await confirmed('email.attachments.get', { attachmentId: 'att_large-file' });
    expect(first.status).toBe(200);
    const { opening } = first.body['result'] as { opening: string };
    const pieceAt = (offset: number, more: Record<string, unknown> = { opening }): Promise<number> => (
      relayedStatus('email.attachments.get', { attachmentId: 'att_large-file', offset, ...more })
    );
    expect(await pieceAt(pieceBytes, {})).toBe(428);
    expect(await pieceAt(2 * pieceBytes)).toBe(428);
    expect(await pieceAt(pieceBytes, { opening, attachmentId: 'att_other-file' })).toBe(428);
    const byOther = await callRpc(daemon.url, { ...ownerAuth, 'x-goodvibes-relayed': '1' }, 'email.attachments.get', {
      attachmentId: 'att_large-file', offset: pieceBytes, opening,
    });
    expect(byOther.status).toBe(428);
    expect(await pieceAt(pieceBytes)).toBe(200);
    expect(await pieceAt(2 * pieceBytes)).toBe(200);
    expect(await pieceAt(0)).toBe(428);

    // --- 3. scope: 'all-remote' ---
    daemon.sink.setSetting('remote.stepUpScope', 'all-remote');

    // Prompts on Cloudflare tunnel/Access
    const allRemoteCf = await callRpc(
      daemon.url,
      { ...deviceAuth, 'cf-connecting-ip': '198.51.100.10', 'x-forwarded-proto': 'https', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'All-Remote CF Blocked' },
    );
    expect(allRemoteCf.status).toBe(428);
    expect(allRemoteCf.body['code']).toBe('STEP_UP_REQUIRED');

    // Prompts on Tailscale
    const allRemoteTs = await callRpc(
      daemon.url,
      { ...deviceAuth, 'tailscale-user-login': 'alice@example.test', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'All-Remote TS Blocked' },
    );
    expect(allRemoteTs.status).toBe(428);

    // So do the ways in beside the RPCs, with the same words as over the relay
    const refusalAt = async (path: string, headers: Record<string, string>): Promise<unknown> => {
      const resp = await fetch(`${daemon.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://remote.example.test', ...headers },
        body: JSON.stringify({ passphrase: 'only for this test' }),
      });
      expect(resp.status).toBe(428);
      return resp.json();
    };
    for (const [path, auth] of [
      ['/v1/chat/completions', deviceAuth], ['/v1/runs', deviceAuth], ['/a2a', deviceAuth],
      ['/api/handoff/upload', deviceAuth], ['/api/backup/export', ownerAuth],
    ] as const) {
      expect(await refusalAt(path, { ...auth, 'tailscale-user-login': 'alice@example.test' }))
        .toEqual(await refusalAt(path, { ...auth, 'x-goodvibes-relayed': '1' }));
    }

    // Prompts on reverse-proxied X-Forwarded-For & on relayed transport
    const allRemoteXff = await callRpc(
      daemon.url,
      { ...deviceAuth, 'x-forwarded-for': '203.0.113.5', origin: 'https://remote.example.test' },
      'session.create',
      { projectId: proj.id, title: 'All-Remote XFF Blocked' },
    );
    expect(allRemoteXff.status).toBe(428);

    const allRemoteRelay = await callRpc(
      daemon.url,
      { ...deviceAuth, 'x-goodvibes-relayed': '1' },
      'session.create',
      { projectId: proj.id, title: 'All-Remote Relay Blocked' },
    );
    expect(allRemoteRelay.status).toBe(428);

    // Direct local 127.0.0.1 (no forwarding headers, loopback host) is NEVER prompted!
    const allRemoteLocalOwner = await callRpc(
      daemon.url,
      ownerAuth,
      'session.create',
      { projectId: proj.id, title: 'Local Direct Owner' },
    );
    expect(allRemoteLocalOwner.status).toBe(200);

    const allRemoteLocalDevice = await callRpc(
      daemon.url,
      deviceAuth,
      'session.create',
      { projectId: proj.id, title: 'Local Direct Device' },
    );
    expect(allRemoteLocalDevice.status).toBe(200);

    // Remote caller can mint a challenge and succeed with a valid WebAuthn assertion under 'all-remote'
    const mintRes = await callRpc(
      daemon.url,
      { ...deviceAuth, 'cf-connecting-ip': '198.51.100.10', origin: 'https://remote.example.test' },
      'stepup.challenge.mint',
      { method: 'POST', path: '/api/rpc/session.create' },
    );
    expect(mintRes.status).toBe(200);
    const challenge = (mintRes.body['result'] as { challenge: string }).challenge;
    const assertion = deviceKey.signChallenge(challenge, 'https://remote.example.test', 'remote.example.test', signCount + 1);

    const allRemoteCfVerified = await callRpc(
      daemon.url,
      {
        ...deviceAuth,
        'cf-connecting-ip': '198.51.100.10',
        origin: 'https://remote.example.test',
        [STEP_UP_ASSERTION_HEADER]: assertion,
      },
      'session.create',
      { projectId: proj.id, title: 'All-Remote CF Verified' },
    );
    expect(allRemoteCfVerified.status).toBe(200);

    // WebSocket remote non-loopback connection ALSO prompts 428 under 'all-remote', while local WS does NOT
    const remoteWs = new WebSocket(`${daemon.wsUrl}`, {
      headers: {
        authorization: `Bearer ${redeemed.bearerToken}`,
        origin: 'https://remote.example.test',
        'cf-connecting-ip': '198.51.100.10',
      },
    } as never);
    try {
      const wsResult = await new Promise<Record<string, unknown>>((resolve, reject) => {
        remoteWs.onopen = () => {
          remoteWs.send(JSON.stringify({
            kind: 'rpc.request',
            requestId: 'ws-1',
            method: 'session.create',
            params: { projectId: proj.id, title: 'WS All-Remote' },
          }));
        };
        remoteWs.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (parsed['requestId'] === 'ws-1') resolve(parsed);
        };
        remoteWs.onerror = () => reject(new Error('WS error'));
        remoteWs.onclose = (ev) => reject(new Error(`WS closed before response: ${ev.code} ${ev.reason}`));
      });
      expect(wsResult['ok']).toBe(false);
      expect((wsResult['error'] as { code?: string; status?: number } | undefined)?.code).toBe('STEP_UP_REQUIRED');
      expect((wsResult['error'] as { code?: string; status?: number } | undefined)?.status).toBe(428);
    } finally {
      remoteWs.close();
    }
  });
});
