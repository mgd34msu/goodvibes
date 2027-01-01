import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { EventSink, listAppliedMigrations } from '@goodvibes/kernel';
import { EncryptedSecretsStore, importEncryptedHomeBackup } from '@goodvibes/secrets';
import { DAEMON_MIGRATIONS_NAMESPACE } from './daemon-migrations.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly ok: boolean; readonly result?: T | undefined; readonly error?: string | undefined; readonly status: number }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
  });
  const body = (await res.json()) as {
    ok?: boolean;
    result?: T;
    error?: string | { message?: string };
    message?: string;
  };
  const errStr = typeof body.error === 'string'
    ? body.error
    : typeof body.error === 'object' && body.error && typeof body.error.message === 'string'
      ? body.error.message
      : body.message;
  return { ok: res.ok && body.ok !== false, result: body.result, error: errStr, status: res.status };
}

async function pairDevice(
  daemon: RunningDaemon,
  scopes: readonly string[],
  deviceName: string,
  principalId: string,
): Promise<{ readonly deviceId: string; readonly bearerToken: string }> {
  expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
  const codeRes = await rpc<{ readonly code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
    scopes: [...scopes],
  });
  expect(codeRes.ok).toBe(true);
  const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: codeRes.result!.code, deviceName, principalId }),
  });
  expect(redeemRes.status).toBe(200);
  const redeemed = (await redeemRes.json()) as { device: { id: string }; bearerToken: string };
  return { deviceId: redeemed.device.id, bearerToken: redeemed.bearerToken };
}

interface DaemonHealthWithDiagnostics {
  readonly ok: boolean;
  readonly version: string;
  readonly cursor: number;
  readonly dbDiagnostics: {
    readonly journalMode: string;
    readonly synchronousMode: 'FULL' | 'NORMAL';
    readonly filesystemType: string | null;
    readonly runtimeEpoch: number;
    readonly checkpointFullfsync: boolean;
    readonly fts5Enabled: boolean;
    readonly integrityWarning: string | null;
    readonly readWorkerEnabled: boolean;
    readonly archivedThroughSeq: number;
  };
}

describe('Daemon storage, migrations, async reads, SSE replay, and online backup export', () => {
  test('daemon boot runs versioned daemon namespace migrations idempotently and exposes dbDiagnostics + async worker reads', async () => {
    const dataDir = makeTempDir('gv-p4-mig-data-');
    const wsDir = makeTempDir('gv-p4-mig-ws-');
    let daemon: RunningDaemon | null = null;
    try {
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });

      // 1. Verify `daemon` namespace migrations applied and all daemon-owned tables exist
      const applied = listAppliedMigrations(daemon.sink.db, DAEMON_MIGRATIONS_NAMESPACE);
      expect(applied.map((m) => [m.version, m.name])).toEqual([
        [1, 'daemon_baseline_v1'],
        [2, 'daemon_rooms_v2'],
        [3, 'daemon_one_owner_v3'],
        [4, 'daemon_own_channels_v4'],
        [6, 'daemon_driver_conversations_v6'],
        [7, 'daemon_program_conversations_v7'],
        [8, 'daemon_program_accounts_v8'],
        [9, 'daemon_one_account_each_v9'],
        [10, 'daemon_channel_replies_v10'],
        [11, 'daemon_mcp_servers_v11'],
        [12, 'daemon_channel_texts_v12'],
        [13, 'daemon_channel_texts_of_backups_v13'],
        [14, 'daemon_shared_chats_v14'],
        [15, 'daemon_one_owner_again_v15'],
        [16, 'daemon_channel_texts_tried_v16'],
        [17, 'daemon_unanswered_chats_v17'],
        [18, 'daemon_lent_devices_v18'],
        [19, 'daemon_step_tool_begun_v19'],
        [20, 'daemon_answered_by_user_v20'],
        [21, 'daemon_copied_calls_v21'],
        [22, 'daemon_assistant_files_v22'],
        [23, 'daemon_channel_replies_of_several_v23'],
        [24, 'daemon_passed_messages_v24'],
        [25, 'daemon_channel_texts_of_machines_v25'],
        [26, 'daemon_agents_elsewhere_v26'],
        [27, 'daemon_settings_in_their_kind_v27'],
        [28, 'daemon_rooms_at_general_level_v28'],
        [29, 'daemon_taken_out_messages_v29'],
        [30, 'daemon_shared_chats_as_shown_v30'],
      ]);

      const expectedTables = [
        'mcp_servers',
        'daemon_phone_commands',
        'daemon_session_provenance',
        'daemon_peer_sessions',
        'daemon_workflow_run_sessions',
        'daemon_workflow_run_taint',
        'channel_session_bindings',
        'rooms',
        'room_participants',
        'room_messages',
      ];
      const actualTables = new Set(
        daemon.sink.db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name),
      );
      for (const tbl of expectedTables) {
        expect(actualTables.has(tbl)).toBe(true);
      }

      // 2. Verify daemon.status and daemon.health expose dbDiagnostics
      const statusRes = await rpc<DaemonHealthWithDiagnostics>(daemon.url, daemon.token, 'daemon.status');
      const healthRes = await rpc<DaemonHealthWithDiagnostics>(daemon.url, daemon.token, 'daemon.health');
      expect(statusRes.ok).toBe(true);
      expect(healthRes.ok).toBe(true);

      for (const payload of [statusRes.result!, healthRes.result!]) {
        expect(payload.dbDiagnostics).toBeDefined();
        expect(payload.dbDiagnostics.journalMode).toBe('wal');
        expect(payload.dbDiagnostics.integrityWarning).toBeNull();
        expect(payload.dbDiagnostics.readWorkerEnabled).toBe(true);
        expect(payload.dbDiagnostics.archivedThroughSeq).toBe(0);
        expect(payload.dbDiagnostics.runtimeEpoch).toBeGreaterThanOrEqual(1);
      }

      // 3. Exercise async WAL worker reads via shell.snapshot, session.search, session.detail
      const projRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Phase4Repo',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'Async Worker Proof Session',
        driverId: 'native',
      });
      expect(sessRes.ok).toBe(true);
      const sessionId = sessRes.result!.id;
      const now = Date.now();
      daemon.sink.commit([
        {
          sessionId,
          event: {
            type: 'message.upserted',
            message: {
              id: 'msg_p4_needle_1',
              sessionId,
              role: 'user',
              content: 'Searching for walworkerasyncneedle inside WAL worker',
              deliveryState: 'sent',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      ]);

      const snapRes = await rpc<{ readonly projects: readonly { id: string }[]; readonly sessions: readonly { id: string }[] }>(
        daemon.url,
        daemon.token,
        'shell.snapshot',
      );
      expect(snapRes.ok).toBe(true);
      expect(snapRes.result!.sessions.some((s) => s.id === sessionId)).toBe(true);

      const searchRes = await rpc<{ readonly messages: readonly { sessionId: string; message: { id: string } }[] }>(
        daemon.url,
        daemon.token,
        'session.search',
        { query: 'walworkerasyncneedle', limit: 20 },
      );
      expect(searchRes.ok).toBe(true);
      expect(searchRes.result!.messages.some((m) => m.sessionId === sessionId && m.message.id === 'msg_p4_needle_1')).toBe(true);

      const detailRes = await rpc<{ readonly session: { id: string }; readonly messages: readonly { id: string }[] }>(
        daemon.url,
        daemon.token,
        'session.detail',
        { sessionId },
      );
      expect(detailRes.ok).toBe(true);
      expect(detailRes.result!.session.id).toBe(sessionId);
      expect(detailRes.result!.messages.some((m) => m.id === 'msg_p4_needle_1')).toBe(true);

      // 4. Restart daemon on same dataDir to prove idempotent baseline migration adoption
      await daemon.stop();
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });
      const reApplied = listAppliedMigrations(daemon.sink.db, DAEMON_MIGRATIONS_NAMESPACE);
      expect(reApplied).toEqual(applied);
      expect(reApplied[0]?.version).toBe(1);
    } finally {
      await daemon?.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('events.retention.* settings are admin-only, validate bounds & archiveDir containment, and persist across restarts', async () => {
    const dataDir = makeTempDir('gv-p4-ret-data-');
    const outsideDir = makeTempDir('gv-p4-ret-outside-');
    let daemon: RunningDaemon | null = null;
    try {
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });

      const restricted = await pairDevice(daemon, ['session:read'], 'ReadOnly Phone', 'phone-readonly-ret');

      // 1. Admin-only enforcement on both settings.get and settings.set
      expect((await rpc(daemon.url, restricted.bearerToken, 'settings.get', { key: 'events.retention.maxEvents' })).ok).toBe(false);
      expect((await rpc(daemon.url, restricted.bearerToken, 'settings.get', { key: 'events.retention.archiveDir' })).ok).toBe(false);
      expect(
        (await rpc(daemon.url, restricted.bearerToken, 'settings.set', { key: 'events.retention.maxEvents', value: 2000 })).ok,
      ).toBe(false);

      // 2. Bounds validation for maxEvents, maxAgeDays, archiveEnabled, and unknown keys
      for (const badMax of [0, 999, 5_000_001, 1500.5, '2000', true]) {
        const res = await rpc(daemon.url, daemon.token, 'settings.set', {
          key: 'events.retention.maxEvents',
          value: badMax,
        });
        expect(res.ok).toBe(false);
      }
      for (const badAge of [0, -1, -0.5, '7', false, {}]) {
        const res = await rpc(daemon.url, daemon.token, 'settings.set', {
          key: 'events.retention.maxAgeDays',
          value: badAge,
        });
        expect(res.ok).toBe(false);
      }
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.archiveEnabled', value: 'weekly' })).ok,
      ).toBe(false);
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.unknownKey', value: 123 })).ok,
      ).toBe(false);

      // 3. archiveDir containment: reject traversal, outside absolute path, and symlink escape
      const archivesRoot = join(dataDir, 'archives');
      mkdirSync(archivesRoot, { recursive: true, mode: 0o700 });
      const symlinkEscape = join(archivesRoot, 'escape-link');
      symlinkSync(outsideDir, symlinkEscape);

      for (const badDir of ['../escape', '../../etc', outsideDir, symlinkEscape, 'sub\0evil']) {
        const res = await rpc(daemon.url, daemon.token, 'settings.set', {
          key: 'events.retention.archiveDir',
          value: badDir,
        });
        expect(res.ok).toBe(false);
      }

      // 4. Valid settings count at once
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.maxEvents', value: 2500 })).ok,
      ).toBe(true);
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.maxAgeDays', value: 14 })).ok,
      ).toBe(true);
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.archiveDir', value: 'nested/sub' })).ok,
      ).toBe(true);
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.set', { key: 'events.retention.archiveEnabled', value: true })).ok,
      ).toBe(true);

      const livePolicy = daemon.sink['retentionPolicy'];
      expect(livePolicy.maxEvents).toBe(2500);
      expect(livePolicy.maxAgeDays).toBe(14);
      expect(livePolicy.archiveEnabled).toBe(true);
      expect(livePolicy.archiveDir?.endsWith(join('archives', 'nested', 'sub'))).toBe(true);

      // 5. Restart daemon and verify persisted retention policy is loaded automatically on boot
      await daemon.stop();
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });
      const reloadedPolicy = daemon.sink['retentionPolicy'];
      expect(reloadedPolicy.maxEvents).toBe(2500);
      expect(reloadedPolicy.maxAgeDays).toBe(14);
      expect(reloadedPolicy.archiveEnabled).toBe(true);
      expect(reloadedPolicy.archiveDir?.endsWith(join('archives', 'nested', 'sub'))).toBe(true);

      // 6. Deleting events.retention.archiveEnabled resets archiveEnabled cleanly
      expect(
        (await rpc(daemon.url, daemon.token, 'settings.delete', { key: 'events.retention.archiveEnabled' })).ok,
      ).toBe(true);
      expect(daemon.sink['retentionPolicy'].archiveEnabled).toBe(false);
    } finally {
      await daemon?.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('SSE GET /api/events async replay under concurrent commits drops 0 and duplicates 0 events', async () => {
    const dataDir = makeTempDir('gv-p4-sse-data-');
    const wsDir = makeTempDir('gv-p4-sse-ws-');
    let daemon: RunningDaemon | null = null;
    try {
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });

      const projRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'SseRaceRepo',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'SSE Concurrent Replay Session',
        driverId: 'native',
      });
      expect(sessRes.ok).toBe(true);
      const sessionId = sessRes.result!.id;

      const sinceSeq = daemon.sink.getCurrentSeq();

      // Commit 15 pre-connect events that will be replayed by readEventsSinceAsync
      const committedSeqs: number[] = [];
      const commitOne = (idx: number): number => {
        const now = Date.now();
        const [env] = daemon!.sink.commit([
          {
            sessionId,
            event: {
              type: 'message.upserted',
              message: {
                id: `msg_sse_race_${idx}`,
                sessionId,
                role: 'user',
                content: `SSE race proof message #${idx}`,
                deliveryState: 'sent',
                createdAt: now,
                updatedAt: now,
              },
            },
          },
        ]);
        const seq = env!.seq;
        committedSeqs.push(seq);
        return seq;
      };

      for (let i = 1; i <= 15; i += 1) {
        commitOne(i);
      }

      // Open SSE stream AND concurrently commit 35 live events while async worker replay is running
      const abortCtrl = new AbortController();
      const fetchPromise = fetch(`${daemon.url}/api/events?sinceSeq=${sinceSeq}&sessionId=${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: abortCtrl.signal,
      });

      // Immediately interleave commits across microtasks while SSE response starts & runs async replay
      for (let i = 16; i <= 35; i += 1) {
        commitOne(i);
      }
      const sseRes = await fetchPromise;
      expect(sseRes.status).toBe(200);
      for (let i = 36; i <= 50; i += 1) {
        commitOne(i);
      }

      const expectedCount = committedSeqs.length;
      expect(expectedCount).toBe(50);
      const finalExpectedSeq = committedSeqs[committedSeqs.length - 1]!;

      const receivedSeqs: number[] = [];
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (receivedSeqs.length < expectedCount) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundaryIdx: number;
          while ((boundaryIdx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, boundaryIdx);
            buffer = buffer.slice(boundaryIdx + 2);
            const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice('data: '.length)) as { seq?: number };
            if (typeof parsed.seq === 'number' && parsed.seq > sinceSeq) {
              receivedSeqs.push(parsed.seq);
            }
          }
          if (receivedSeqs.length > 0 && receivedSeqs[receivedSeqs.length - 1]! >= finalExpectedSeq) {
            break;
          }
        }
      } finally {
        abortCtrl.abort();
        await reader.cancel().catch(() => {});
      }

      // Zero drops, zero duplicates, strictly ordered!
      expect(receivedSeqs).toEqual(committedSeqs);
      expect(new Set(receivedSeqs).size).toBe(expectedCount);
    } finally {
      await daemon?.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('POST /api/backup/export is strictly owner-only, enforces security gates, refuses /api/backup/import, and streams a valid importable .gvbackup', async () => {
    const dataDir = makeTempDir('gv-p4-bkp-data-');
    const wsDir = makeTempDir('gv-p4-bkp-ws-');
    const restoreDir = makeTempDir('gv-p4-bkp-restore-');
    const archiveOutDir = makeTempDir('gv-p4-bkp-out-');
    let daemon: RunningDaemon | null = null;
    try {
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        writeDiscoveryFile: false,
        managedPolicy: null,
        keyStorage: 'file',
      });

      // Seed real project, session, message, and encrypted secret
      const projRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'BackupRepo',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'Online Backup Roundtrip Session',
        driverId: 'native',
      });
      expect(sessRes.ok).toBe(true);
      const sessionId = sessRes.result!.id;
      const now = Date.now();
      daemon.sink.commit([
        {
          sessionId,
          event: {
            type: 'message.upserted',
            message: {
              id: 'msg_backup_proof_1',
              sessionId,
              role: 'assistant',
              content: 'Verified online backup export snapshot content',
              deliveryState: 'sent',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      ]);

      const testSecretValue = 'gv-placeholder-test-secret-not-a-real-key-9999';
      expect(
        (await rpc(daemon.url, daemon.token, 'secrets.set', {
          key: 'OPENAI_API_KEY',
          value: testSecretValue,
          scope: 'daemon-needed',
        })).ok,
      ).toBe(true);

      // Prepare non-owner principals: restricted device, admin device, peer link, and continuation token
      const nonAdminDev = await pairDevice(daemon, ['session:read'], 'Reader Phone', 'dev-bkp-reader');
      const adminDev = await pairDevice(daemon, ['admin'], 'Admin Tablet', 'dev-bkp-admin');

      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);
      const peerLinkRes = await rpc<{ readonly bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Backup Test Peer',
        url: 'https://peer.example.com',
        linkOrigin: 'https://peer.example.com',
        requestedCeiling: 'ask',
      });
      expect(peerLinkRes.ok).toBe(true);

      const devContRes = await rpc<{ readonly continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: nonAdminDev.deviceId,
        principalId: 'dev-bkp-reader',
        targetSurface: 'web',
        scopes: ['session:read'],
        sessionId,
      });
      expect(devContRes.ok).toBe(true);

      const ownerContRes = await rpc<{ readonly continuationToken: string }>(daemon.url, daemon.token, 'pairing.continuation.mint', {
        deviceId: 'local-owner',
        principalId: 'owner',
        targetSurface: 'web',
        sessionId,
      });
      expect(ownerContRes.ok).toBe(true);

      const validBody = JSON.stringify({ passphrase: 'strong-backup-passphrase-v4' });

      // 1. Unauthenticated -> 401
      const unauthRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validBody,
      });
      expect(unauthRes.status).toBe(401);

      // 2. Non-admin paired device, admin paired device, peer link, and continuation tokens ALL -> 403
      for (const nonOwnerToken of [
        nonAdminDev.bearerToken,
        adminDev.bearerToken,
        peerLinkRes.result!.bearerToken,
        devContRes.result!.continuationToken,
        ownerContRes.result!.continuationToken,
      ]) {
        const deniedRes = await fetch(`${daemon.url}/api/backup/export`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${nonOwnerToken}`,
          },
          body: validBody,
        });
        expect(deniedRes.status).toBe(403);
      }

      // 3. Disallowed Origin -> 403
      const badOriginRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
          Origin: 'https://evil.example',
        },
        body: validBody,
      });
      expect(badOriginRes.status).toBe(403);

      // 4. Wrong Content-Type -> 415
      const badCtRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: validBody,
      });
      expect(badCtRes.status).toBe(415);

      // 5. Oversized request body -> 413
      const oversizedRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({ passphrase: 'x'.repeat(20_000) }),
      });
      expect(oversizedRes.status).toBe(413);

      // 6. Relayed invocation without WebAuthn step-up -> 428 STEP_UP_REQUIRED
      const relayedNoStepUp = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
          'X-GoodVibes-Via-Relay': '1',
        },
        body: validBody,
      });
      expect(relayedNoStepUp.status).toBe(428);
      const stepUpBody = (await relayedNoStepUp.json()) as { code?: string };
      expect(stepUpBody.code).toBe('STEP_UP_REQUIRED');

      // 7. Remote /api/backup/import is explicitly refused (405) & GET /api/backup/export is refused (405)
      const importPostRes = await fetch(`${daemon.url}/api/backup/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(importPostRes.status).toBe(405);
      const importGetRes = await fetch(`${daemon.url}/api/backup/import`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(importGetRes.status).toBe(405);
      const exportGetRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(exportGetRes.status).toBe(405);

      // 8. Owner POST /api/backup/export succeeds and produces a valid, importable .gvbackup archive!
      const exportRes = await fetch(`${daemon.url}/api/backup/export`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: validBody,
      });
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('content-type')).toBe('application/octet-stream');
      expect(exportRes.headers.get('content-disposition')).toBe('attachment; filename="goodvibes-backup.gvbackup"');
      expect(exportRes.headers.get('cache-control')).toBe('no-store');
      expect(exportRes.headers.get('x-content-type-options')).toBe('nosniff');

      const archiveBytes = new Uint8Array(await exportRes.arrayBuffer());
      expect(archiveBytes.byteLength).toBeGreaterThan(64);
      const archivePath = join(archiveOutDir, 'online-export.gvbackup');
      writeFileSync(archivePath, archiveBytes, { mode: 0o600 });

      const imported = await importEncryptedHomeBackup({
        inFile: archivePath,
        targetDir: restoreDir,
        passphrase: 'strong-backup-passphrase-v4',
        mode: 'migrate',
        force: true,
        keyStorage: 'file',
      });
      expect(imported.restoredDatabases).toContain('goodvibes.db');
      expect(imported.restoredDatabases).toContain('decisions.db');
      expect(imported.secretsImported).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(restoreDir, 'goodvibes.db'))).toBe(true);
      expect(existsSync(join(restoreDir, 'decisions.db'))).toBe(true);

      // Verify restored SQLite DB and restored encrypted vault contain exact exported data
      const restoredSink = new EventSink(join(restoreDir, 'goodvibes.db'));
      try {
        const restoredDetail = restoredSink.getSessionDetail(sessionId);
        expect(restoredDetail).toBeDefined();
        expect(restoredDetail!.session.title).toBe('Online Backup Roundtrip Session');
        expect(restoredDetail!.messages.some((m) => m.id === 'msg_backup_proof_1')).toBe(true);
      } finally {
        restoredSink.close();
      }

      const restoredSecrets = await EncryptedSecretsStore.open(restoreDir, { keyStorage: 'file' });
      try {
        expect(restoredSecrets.get('OPENAI_API_KEY')).toBe(testSecretValue);
      } finally {
        restoredSecrets.dispose();
      }
    } finally {
      await daemon?.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
      rmSync(archiveOutDir, { recursive: true, force: true });
    }
  });
});
