import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { ChannelManager, createChannelsModule, type ChannelSecretStorePort, type ExtendedChannelSecretStorePort } from './index.ts';

function createMemorySecretStore(initial: Record<string, string> = {}): ChannelSecretStorePort & ExtendedChannelSecretStorePort & {
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    setAll: (changes) => { for (const [k, v] of Object.entries(changes)) if (typeof v === 'string') map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

describe('mod-channels workstream 3 fixes', () => {
  test('toggling enabled preserves stored secret webhook URL and rejects masked target on new profiles', async () => {
    const db = new Database(':memory:');
    const secretStore = createMemorySecretStore();
    const sentUrls: string[] = [];
    const mgr = new ChannelManager(
      db,
      undefined,
      async (profile) => {
        sentUrls.push(profile.target);
        return { delivered: true };
      },
      { secretStore },
    );

    try {
      const secretWebhook = 'https://hooks.slack.com/services/T00001/B00002/secretToken987654';
      const created = mgr.upsertProfile({
        kind: 'slack',
        label: 'Deploy Alerts',
        target: secretWebhook,
        enabled: true,
        projectId: 'proj_alpha',
      });
      expect(created.target).toContain('[REDACTED_WEBHOOK]');
      expect(created.projectId).toBe('proj_alpha');
      expect(secretStore.get(`channels.target.${created.id}`)).toBe(secretWebhook);

      // 1. Toggle disabled omitting target (UI fix)
      const disabled = mgr.upsertProfile({
        id: created.id,
        kind: 'slack',
        label: created.label,
        enabled: false,
      });
      expect(disabled.enabled).toBe(false);
      expect(disabled.projectId).toBe('proj_alpha');
      expect(secretStore.get(`channels.target.${created.id}`)).toBe(secretWebhook);

      // 2. Toggle re-enabled even if an older client echoes back the masked [REDACTED_WEBHOOK] target (server guard)
      const reenabled = mgr.upsertProfile({
        id: created.id,
        kind: 'slack',
        label: created.label,
        target: created.target,
        enabled: true,
      });
      expect(reenabled.enabled).toBe(true);
      expect(secretStore.get(`channels.target.${created.id}`)).toBe(secretWebhook);

      // 3. Clearing projectId explicitly via null works
      const clearedProj = mgr.upsertProfile({
        id: created.id,
        kind: 'slack',
        label: created.label,
        projectId: null,
        enabled: true,
      });
      expect(clearedProj.projectId).toBeUndefined();

      // 4. Sending still hits the original unmasked secret webhook URL
      const res = await mgr.send(created.id, 'Build green');
      expect(res.delivered).toBe(true);
      expect(sentUrls).toEqual([secretWebhook]);

      // 5. Creating a brand-new profile with a masked target fails closed
      expect(() => mgr.upsertProfile({
        kind: 'slack',
        label: 'Bad Channel',
        target: 'https://hooks.slack.com/services/[REDACTED_WEBHOOK]',
      })).toThrow(/secret part of this address is hidden/);
    } finally {
      mgr.dispose();
      db.close();
    }
  });

  test('restoreEnabledListeners starts enabled Telegram polling at boot and respects explicit stop', async () => {
    const db = new Database(':memory:');
    const secretStore = createMemorySecretStore({
      TELEGRAM_BOT_TOKEN: '123456789:test_bot_token_value_12345',
    });

    const mgr1 = new ChannelManager(db, undefined, undefined, { secretStore });
    const prof = mgr1.upsertProfile({
      kind: 'telegram',
      label: 'Owner DM',
      target: '99887766',
      enabled: true,
    });
    expect(mgr1.isListenerActive(prof.id)).toBe(false);

    const restored = await mgr1.restoreEnabledListeners();
    expect(restored.started).toContain(prof.id);
    expect(mgr1.isListenerActive(prof.id)).toBe(true);
    expect(mgr1.listProfiles().find((p) => p.id === prof.id)?.listenerActive).toBe(true);

    // Explicit stop persists listener_enabled = 0 so next boot keeps it stopped
    expect(mgr1.stopTelegramPolling(prof.id)).toBe(true);
    expect(mgr1.isListenerActive(prof.id)).toBe(false);
    mgr1.dispose();

    const mgr2 = new ChannelManager(db, undefined, undefined, { secretStore });
    try {
      const restored2 = await mgr2.restoreEnabledListeners();
      expect(restored2.started).not.toContain(prof.id);
      expect(restored2.skipped).toContain(prof.id);
      expect(mgr2.isListenerActive(prof.id)).toBe(false);

      // Re-starting flips listener_enabled = 1 so a fresh module boot restores it automatically
      mgr2.startTelegramPolling(prof.id);
      expect(mgr2.isListenerActive(prof.id)).toBe(true);
    } finally {
      mgr2.dispose();
    }

    // Booting via createChannelsModule restores automatically without throwing
    const readyRef: { mgr: ChannelManager | null } = { mgr: null };
    const mod = createChannelsModule(db, undefined, undefined, {
      secretStore,
      onReady: (m) => { readyRef.mgr = m; },
    });
    const fakeCtx: ModuleContext = {
      registerRpc: () => {},
      publishEvent: (event, sessionId) => ({ seq: 1, eventId: 'ev_1', ts: Date.now(), ...(sessionId ? { sessionId } : {}), event }),
    };
    await mod.setup(fakeCtx);
    for (let i = 0; i < 50 && !readyRef.mgr?.isListenerActive(prof.id); i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    try {
      expect(readyRef.mgr).not.toBeNull();
      expect(readyRef.mgr!.isListenerActive(prof.id)).toBe(true);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });
});
