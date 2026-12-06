// Proves: Paired-device capabilities execute under a live authority-record grant, and fail closed before device execution when the grant is revoked, expired, or superseded by a newer authorityRev.
// Red when: A revoked, expired, or stale-authorityRev device grant is still honoured by DeviceGrantStore or DeviceCapabilityService, letting an unapproved camera/clipboard/location request dispatch to a paired phone.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthorityRecordFile } from '../platform/src/platform/cluster/authority-record-file.ts';
import { DeviceCaptureArtifactStore } from '../platform/src/platform/devices/device-capture-artifacts.ts';
import {
  DEVICE_CAPABILITY_CONTRACT_VERSION,
  type DeviceCapabilityId,
  type DeviceNodeProfile,
} from '../platform/src/platform/devices/device-capability-contract.ts';
import {
  DeviceCapabilityService,
  type DeviceCapabilityDispatcher,
  type DeviceConfirmationDecision,
  type DeviceDispatchInput,
} from '../platform/src/platform/devices/device-capability-service.ts';
import { DeviceGrantStore } from '../platform/src/platform/devices/device-grants.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gv-device-grants-310-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function pairedPhoneNode(nodeId: string, supported: readonly DeviceCapabilityId[]): DeviceNodeProfile {
  return {
    nodeId,
    nodeKind: 'web-pwa',
    label: 'Owner Phone',
    platform: 'android',
    appVersion: '3.10.0',
    contractVersion: DEVICE_CAPABILITY_CONTRACT_VERSION,
    contractCompatible: true,
    supported,
    undeclared: [],
    gatedBySecureContext: [],
    unknownDeclared: [],
  };
}

describe('DeviceGrantStore and DeviceCapabilityService authority boundary', () => {
  test('honours a live grant and fails closed on revoked, expired, and stale authorityRev grants before execution', async () => {
    const dir = makeTempDir();
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const authority = new AuthorityRecordFile({
      filePath: join(dir, 'authority-record.json'),
      nodeId: 'host-node-1',
      now,
      retentionMs: () => 30 * 24 * 60 * 60 * 1_000,
    });
    const grants = new DeviceGrantStore(join(dir, 'device-grants.json'), {
      authority,
      now,
    });
    const artifacts = new DeviceCaptureArtifactStore(join(dir, 'captures'), { now });

    const nodeId = 'phone-node-1';
    const capabilityId: DeviceCapabilityId = 'device.clipboard.read';
    const node = pairedPhoneNode(nodeId, [capabilityId]);

    let confirmDecision: DeviceConfirmationDecision = 'deny';
    let confirmCalls = 0;
    let dispatchCalls = 0;
    let dispatchHook: ((input: DeviceDispatchInput) => Promise<{ ok: boolean; data?: unknown; error?: string }>) | undefined;

    const dispatcher: DeviceCapabilityDispatcher = {
      async dispatch(input) {
        dispatchCalls += 1;
        if (dispatchHook) return dispatchHook(input);
        input.admission?.claim();
        return { ok: true, data: { text: 'clipboard-contents' } };
      },
    };

    const service = new DeviceCapabilityService({
      grants,
      artifacts,
      dispatcher,
      confirm: async () => {
        confirmCalls += 1;
        return { decision: confirmDecision, actor: 'owner' };
      },
      listNodes: () => [node],
    });

    // 1. Live grant passes without asking owner and executes cleanly.
    const liveGrant = await grants.record({
      nodeId,
      nodeKind: node.nodeKind,
      capabilityId,
      scope: 'always',
      grantedBy: 'owner',
      ttlMs: 60_000,
    });
    expect(grants.isCurrent(liveGrant)).toBe(true);

    const grantedOutcome = await service.request({
      nodeId,
      capabilityId,
      reason: 'Read OTP code from phone clipboard',
    });
    expect(grantedOutcome.ok).toBe(true);
    if (grantedOutcome.ok) {
      expect(grantedOutcome.authority).toBe('existing-grant');
      expect(grantedOutcome.grantId).toBe(liveGrant.id);
    }
    expect(confirmCalls).toBe(0);
    expect(dispatchCalls).toBe(1);

    // 2. Revoking an in-flight grant before phone claim aborts admission and fails closed before execution.
    let claimThrew = false;
    let signalAbortedBeforeClaim = false;
    dispatchHook = async (input) => {
      await grants.revoke({ grantId: liveGrant.id, actor: 'owner', note: 'revoked mid-flight' });
      signalAbortedBeforeClaim = input.admission?.signal.aborted === true;
      try {
        input.admission?.claim();
      } catch {
        claimThrew = true;
        return { ok: false, error: 'withdrawn before claim' };
      }
      return { ok: true, data: { text: 'must-not-run' } };
    };
    const revokedInFlight = await service.request({
      nodeId,
      capabilityId,
      reason: 'Read clipboard while grant is being revoked',
    });
    dispatchHook = undefined;
    expect(signalAbortedBeforeClaim).toBe(true);
    expect(claimThrew).toBe(true);
    expect(revokedInFlight.ok).toBe(false);
    if (!revokedInFlight.ok) {
      expect(revokedInFlight.refusal).toBe('grant-revoked-before-claim');
    }

    // 3. Subsequent request after revocation cannot reuse the grant and fails closed when owner denies.
    expect(grants.isCurrent(liveGrant)).toBe(false);
    expect(await grants.find({ nodeId, capabilityId })).toBeNull();
    const dispatchesBeforeRevoked = dispatchCalls;
    const afterRevoke = await service.request({
      nodeId,
      capabilityId,
      reason: 'Retry after revocation',
    });
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) {
      expect(afterRevoke.refusal).toBe('denied-by-person');
    }
    expect(confirmCalls).toBe(1);
    expect(dispatchCalls).toBe(dispatchesBeforeRevoked);

    // 4. Expired grant fails closed before execution once clock moves past expiresAt.
    const expiringGrant = await grants.record({
      nodeId,
      nodeKind: node.nodeKind,
      capabilityId,
      scope: 'always',
      grantedBy: 'owner',
      ttlMs: 10_000,
    });
    expect(grants.isCurrent(expiringGrant)).toBe(true);
    clock += 10_001;
    expect(grants.isCurrent(expiringGrant)).toBe(false);
    expect(grants.describeEnd(expiringGrant)).toContain('expired');
    expect(await grants.find({ nodeId, capabilityId })).toBeNull();

    const dispatchesBeforeExpired = dispatchCalls;
    const afterExpire = await service.request({
      nodeId,
      capabilityId,
      reason: 'Attempt with expired grant',
    });
    expect(afterExpire.ok).toBe(false);
    if (!afterExpire.ok) {
      expect(afterExpire.refusal).toBe('denied-by-person');
    }
    expect(confirmCalls).toBe(2);
    expect(dispatchCalls).toBe(dispatchesBeforeExpired);

    // 5. Stale authorityRev (grant narrowed/widened on authority record) fails closed before execution.
    const narrowedGrant = await grants.record({
      nodeId,
      nodeKind: node.nodeKind,
      capabilityId,
      scope: 'always',
      grantedBy: 'owner',
      ttlMs: 60_000,
    });
    expect(grants.isCurrent(narrowedGrant)).toBe(true);

    let staleClaimThrew = false;
    let staleSignalAborted = false;
    dispatchHook = async (input) => {
      // Narrowing/widening update on the authority record advances authorityRev beyond narrowedGrant.authorityRev.
      await authority.write(() => ({
        kind: 'update',
        key: `device-grant:${narrowedGrant.id}`,
        patch: { grantedBy: 'owner-narrowed' },
        narrowsOrWidens: true,
        value: null,
      }));
      staleSignalAborted = input.admission?.signal.aborted === true;
      try {
        input.admission?.claim();
      } catch {
        staleClaimThrew = true;
        return { ok: false, error: 'stale authorityRev withdrawn' };
      }
      return { ok: true, data: { text: 'must-not-run-stale-rev' } };
    };
    const staleRevOutcome = await service.request({
      nodeId,
      capabilityId,
      reason: 'Attempt whose grant authorityRev goes stale before claim',
    });
    dispatchHook = undefined;

    expect(grants.isCurrent(narrowedGrant)).toBe(false);
    expect(grants.describeEnd(narrowedGrant)).toMatch(/changed at record revision/i);
    expect(staleSignalAborted).toBe(true);
    expect(staleClaimThrew).toBe(true);
    expect(staleRevOutcome.ok).toBe(false);
    if (!staleRevOutcome.ok) {
      expect(staleRevOutcome.refusal).toBe('grant-revoked-before-claim');
    }

    // 6. DeviceGrantStore.sweep() with maxAuditRecords: 0 trims ALL `used` audit entries (not slice(-0) === all)
    //    while preserving `granted` / `removed` security audit records.
    const zeroAuditGrants = new DeviceGrantStore(join(dir, 'device-grants-zero-audit.json'), {
      authority,
      now: () => clock,
      policy: () => ({ maxAuditRecords: 0, auditRetentionMs: 60_000 }),
    });
    const auditGrant = await zeroAuditGrants.record({
      nodeId,
      nodeKind: node.nodeKind,
      capabilityId,
      scope: 'always',
      grantedBy: 'owner',
      ttlMs: 60_000,
    });
    await zeroAuditGrants.markUsed(auditGrant.id);
    await zeroAuditGrants.markUsed(auditGrant.id);
    const beforeSweep = await zeroAuditGrants.listAudit();
    expect(beforeSweep.filter((entry) => entry.action === 'used').length).toBeGreaterThanOrEqual(2);
    const swept = await zeroAuditGrants.sweep();
    expect(swept.auditTrimmed).toBeGreaterThanOrEqual(2);
    const afterSweep = await zeroAuditGrants.listAudit();
    expect(afterSweep.filter((entry) => entry.action === 'used')).toEqual([]);
    expect(afterSweep.some((entry) => entry.action === 'granted' && entry.grantId === auditGrant.id)).toBe(true);
  });
});
