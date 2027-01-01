import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  SessionEventSchema,
  type EventEnvelope,
  type GoodVibesModule,
  type ModuleContext,
  type ModuleStorageNamespace,
  type SessionEvent,
} from '@goodvibes/contracts';
import { EventSink, ModuleRegistry } from '@goodvibes/kernel';
import { createChannelsModule } from '@goodvibes/mod-channels';
import { CiWatchService, createCiWatchModule } from '@goodvibes/mod-ci-watch';
import { createSchedulesModule } from '@goodvibes/mod-schedules';
import { createSkillsModule } from '@goodvibes/mod-skills';
import { createTriggersModule } from '@goodvibes/mod-triggers';
import { createWorkflowsModule } from '@goodvibes/mod-workflows';
import { ExposureTracker } from '@goodvibes/policy';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';

const EXPECTED_GROUP_B_TABLES: Readonly<Record<string, readonly string[]>> = {
  'mod-owner-profile': ['mod_owner_profile', 'mod_owner_profile_notes', 'mod_owner_profile_page'],
  'mod-payments': [
    'mod_payment_profiles',
    'mod_payment_ledger',
    'mod_shipping_addresses',
    'mod_standing_merchants',
    'mod_payment_windows',
    'mod_payment_checkout_journal',
    'mod_payment_exchange_rates',
  ],
  'mod-peer-links': ['mod_peer_links'],
  'mod-remote-access': [
    'mod_pairing_codes',
    'mod_paired_devices',
    'mod_push_subscriptions',
    'mod_waiting_pushes',
    'mod_vapid_keys',
    'mod_pairing_authority_meta',
    'mod_pairing_revocations',
    'mod_companion_tokens',
    'mod_native_continuations',
    'mod_relay_codes',
    'mod_share_links',
    'mod_stepup_credentials',
    'mod_stepup_reg_offers',
  ],
  'mod-schedules': ['mod_schedules', 'mod_schedule_runs'],
  'mod-skills': ['mod_skills', 'mod_skill_blobs', 'mod_skill_ledger', 'mod_skill_bundles', 'mod_skill_proposals', 'mod_skill_choices'],
  'mod-ssh': ['mod_ssh_hosts'],
  'mod-templates': ['mod_templates'],
  'mod-triggers': [
    'mod_triggers',
    'mod_trigger_grants',
    'mod_trigger_firings',
    'mod_trigger_origin_sessions',
    'mod_trigger_rate_overflow',
    'mod_triggers_bus_cursors',
  ],
  'mod-watchers': ['mod_watchers'],
  'mod-workflows': [
    'mod_workflows',
    'mod_workflow_runs',
    'mod_workflow_step_runs',
    'mod_workflow_step_checkpoints',
  ],
  'mod-ci-watch': ['mod_ci_watch_targets', 'mod_ci_continuations', 'mod_ci_known_failures', 'mod_ci_watch_pauses'],
  'mod-channels': [
    'mod_channel_profiles',
    'mod_channel_messages',
    'mod_channel_dlq',
    'mod_channel_dedup',
    'mod_channel_health',
    'mod_channel_offsets',
    'mod_channel_fetched_updates',
    'mod_channel_waiting_messages',
    'mod_channel_telegram_sends',
    'mod_channel_delegated_reviews',
  ],
};

function makeSpyNamespace(moduleId: string, recorded: string[]): ModuleStorageNamespace {
  const sanitized = moduleId.toLowerCase().replace(/[.-]+/g, '_');
  const prefix = sanitized.startsWith('mod_') ? `${sanitized}_` : `mod_${sanitized}_`;
  return {
    moduleId,
    tablePrefix: prefix,
    tableName: (suffix: string) => `${prefix}${suffix}`,
    ownedTables: () => [...recorded],
    registerOwnedTables: (tables: readonly string[]) => {
      recorded.push(...tables);
      return [...recorded];
    },
  };
}

describe('Opt-in module ABI: storage namespaces, relocated ABI wrappers, domain events, and SQL boundary isolation', () => {
  test('all 13 Group-B DB modules register their exact owned tables via ctx.getStorageNamespace().registerOwnedTables() and enforce ModuleRegistry collision checks', async () => {
    const sink = new EventSink(':memory:');
    const exposure = new ExposureTracker();
    const registry = new ModuleRegistry(sink);
    const catalog = createDefaultOptInCatalog({
      db: sink.db,
      exposure,
      isKnownSession: () => true,
    });
    const byId = new Map(catalog.map((e) => [e.manifest.id, e]));

    try {
      for (const [moduleId, expectedTables] of Object.entries(EXPECTED_GROUP_B_TABLES)) {
        const entry = byId.get(moduleId);
        expect(entry).toBeDefined();
        const capturedTables: string[] = [];
        const mod = entry!.create();
        const wrappedForSpy: GoodVibesModule = {
          manifest: mod.manifest,
          setup: async (ctx: ModuleContext) => {
            await mod.setup({
              ...ctx,
              getStorageNamespace: () => {
                const realNs = ctx.getStorageNamespace!();
                return {
                  ...realNs,
                  registerOwnedTables: (tables: readonly string[]) => {
                    capturedTables.push(...tables);
                    return realNs.registerOwnedTables(tables);
                  },
                };
              },
            });
          },
          ...(mod.dispose ? { dispose: () => mod.dispose!() } : {}),
        };

        await registry.register(wrappedForSpy);
        expect([...capturedTables].sort()).toEqual([...expectedTables].sort());

        // Prove ModuleRegistry actually holds table ownership for every registered table
        for (const table of expectedTables) {
          const conflicting: GoodVibesModule = {
            manifest: {
              id: `mod-conflict-probe-${table}`,
              name: 'Conflict Probe',
              version: '1.0.0',
              kind: 'tool-pack',
              description: 'Probes storage ownership enforcement',
              capabilities: [],
            },
            setup(ctx) {
              ctx.getStorageNamespace?.().registerOwnedTables([table]);
            },
          };
          await expect(registry.register(conflicting)).rejects.toThrow(/Duplicate module storage table/i);
        }

        await registry.unregister(moduleId);
      }
    } finally {
      sink.close();
    }
  });

  test('mod-triggers owns bus_cursors DDL and EventSink subscription directly inside createTriggersModule without opt-in-catalog wrapper', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    const seenEnvelopes: EventEnvelope[] = [];

    try {
      const mod = createTriggersModule(sink.db, undefined, {
        onBusEvent: (env) => {
          seenEnvelopes.push(env);
        },
      });
      await registry.register(mod);

      // Table mod_triggers_bus_cursors was created directly by mod-triggers
      const tbl = sink.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_triggers_bus_cursors'",
        )
        .get();
      expect(tbl?.name).toBe('mod_triggers_bus_cursors');

      sink.commit([
        {
          event: {
            type: 'checkpoint.created',
            checkpoint: {
              id: 'cp-1',
              sessionId: 'sess-1',
              refName: 'refs/goodvibes/cp-1',
              commitSha: 'abcdef1',
              label: 'Before edit',
              createdAt: Date.now(),
            },
          },
          sessionId: 'sess-1',
        },
      ]);
      expect(seenEnvelopes).toHaveLength(1);
      expect(seenEnvelopes[0]!.event.type).toBe('checkpoint.created');

      const cursorRow = sink.db
        .query<{ last_seq: number }, []>("SELECT last_seq FROM mod_triggers_bus_cursors WHERE key = 'last_seen'")
        .get();
      expect(cursorRow?.last_seq).toBe(seenEnvelopes[0]!.seq);

      await registry.unregister('mod-triggers');
    } finally {
      sink.close();
    }
  });

  test('mod-ci-watch and mod-channels own their outbox handlers and HTTP webhook routes natively inside ModuleRegistry', async () => {
    const sink = new EventSink(':memory:');
    const exposure = new ExposureTracker();
    const registry = new ModuleRegistry(sink);
    const ciFailures: string[] = [];
    const sentMessages: Array<{ readonly target: string; readonly text: string }> = [];

    try {
      const ciMod = createCiWatchModule(() => new CiWatchService(undefined, sink.db), {
        onFailure: (target) => {
          ciFailures.push(target.id);
        },
        resolveSecretAsync: async (key) => {
          if (key === 'GITLAB_WEBHOOK_SECRET') return 'gl-secret-test';
          if (key === 'FORGEJO_WEBHOOK_SECRET') return 'fj-secret-test';
          return undefined;
        },
      });
      await registry.register(ciMod);

      const channelsMod = createChannelsModule(
        sink.db,
        exposure,
        async (profile, text) => {
          sentMessages.push({ target: profile.target, text });
          return { delivered: true };
        },
        {
          secretResolverAsync: async (key) => {
            if (key === 'SLACK_SIGNING_SECRET') return 'slack-secret-test';
            if (key === 'WHATSAPP_VERIFY_TOKEN') return 'wa-verify-test';
            if (key === 'WHATSAPP_APP_SECRET') return 'wa-app-secret-test';
            return undefined;
          },
        },
      );
      await registry.register(channelsMod);

      // Outbox kinds owned directly by mod-ci-watch and mod-channels
      expect(registry.listOutboxKinds()).toContain('ci_watch.notify');
      expect(registry.listOutboxKinds()).toContain('channels.outbound');

      // HTTP webhook routes owned directly by mod-ci-watch and mod-channels
      const routes = registry.listHttpRoutes();
      expect(routes.some((r) => r.moduleId === 'mod-ci-watch' && r.method === 'POST' && r.path === '/api/webhooks/gitlab')).toBe(true);
      expect(routes.some((r) => r.moduleId === 'mod-ci-watch' && r.method === 'POST' && r.path === '/api/webhooks/forgejo')).toBe(true);
      expect(routes.some((r) => r.moduleId === 'mod-channels' && r.method === 'POST' && r.path === '/api/webhooks/slack')).toBe(true);
      expect(routes.some((r) => r.moduleId === 'mod-channels' && r.method === 'GET' && r.path === '/api/webhooks/whatsapp')).toBe(true);
      expect(routes.some((r) => r.moduleId === 'mod-channels' && r.method === 'POST' && r.path === '/api/webhooks/whatsapp')).toBe(true);

      // Verify GitLab route verifies X-Gitlab-Token and triggers ci_watch.notify outbox
      const addRes = await registry.invoke('ci.watch.add', {
        forge: 'gitlab',
        owner: 'acme',
        repo: 'web',
        ref: 'main',
      });
      expect(addRes.ok).toBe(true);
      const added = (addRes.ok ? addRes.result : null) as { readonly id: string };

      const gitlabRoute = registry.matchHttpRoute('POST', '/api/webhooks/gitlab');
      expect(gitlabRoute).toBeDefined();
      const glRes = await gitlabRoute!.handler({
        method: 'POST',
        path: '/api/webhooks/gitlab',
        headers: { 'x-gitlab-token': 'gl-secret-test' },
        body: {
          object_kind: 'pipeline',
          project: { path_with_namespace: 'acme/web' },
          object_attributes: { id: 77, ref: 'main', status: 'failed' },
        },
      });
      expect(glRes.status).toBe(200);

      // Drain outbox item via ModuleRegistry.dispatchOutbox
      const outboxItems = sink.claimPendingOutbox(50);
      expect(outboxItems.some((item) => item.kind === 'ci_watch.notify')).toBe(true);
      for (const item of outboxItems) {
        await registry.dispatchOutbox(item.kind, item.payload);
      }
      expect(ciFailures).toContain(added.id);

      // Verify WhatsApp GET challenge + Slack url_verification via mod-channels routes
      const waGet = registry.matchHttpRoute('GET', '/api/webhooks/whatsapp');
      const waRes = await waGet!.handler({
        method: 'GET',
        path: '/api/webhooks/whatsapp',
        query: {
          'hub.mode': 'subscribe',
          'hub.verify_token': 'wa-verify-test',
          'hub.challenge': 'challenge-ok-123',
        },
      });
      expect(waRes.status).toBe(200);
      expect(waRes.body).toBe('challenge-ok-123');

      const slackPost = registry.matchHttpRoute('POST', '/api/webhooks/slack');
      const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'slack-chal-456' });
      const slackTs = String(Math.floor(Date.now() / 1000));
      const slackSig = `v0=${createHmac('sha256', 'slack-secret-test').update(`v0:${slackTs}:${slackBody}`).digest('hex')}`;
      const slackRes = await slackPost!.handler({
        method: 'POST',
        path: '/api/webhooks/slack',
        headers: { 'x-slack-request-timestamp': slackTs, 'x-slack-signature': slackSig },
        rawBody: slackBody,
        body: JSON.parse(slackBody),
      });
      expect(slackRes.status).toBe(200);
      expect(slackRes.body).toEqual({ challenge: 'slack-chal-456' });

      // Verify channels.outbound outbox handler delivers via ChannelManager
      const profileRes = await registry.invoke('channels.upsertProfile', {
        id: 'ch_outbox_test',
        kind: 'webhook',
        label: 'Outbox Test',
        target: 'https://hooks.example.test/outbox',
      });
      expect(profileRes.ok).toBe(true);
      const profile = (profileRes.ok ? profileRes.result : null) as { readonly id: string };
      await registry.dispatchOutbox('channels.outbound', { channelId: profile.id, text: 'hello outbox' });
      expect(sentMessages).toEqual([{ target: 'https://hooks.example.test/outbox', text: 'hello outbox' }]);

      await registry.unregister('mod-channels');
      await registry.unregister('mod-ci-watch');
    } finally {
      sink.close();
    }
  });

  test('mod-schedules, mod-workflows, mod-skills, and mod-ci-watch publish valid SessionEventSchema domain events via ctx.publishEvent', async () => {
    const db = new Database(':memory:');
    const published: SessionEvent[] = [];
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const makeCtx = (moduleId: string): ModuleContext => {
      const recorded: string[] = [];
      return {
        registerRpc: (reg) => {
          rpcs.set(reg.method, async (p) => reg.handler(reg.inputSchema.parse(p)));
        },
        publishEvent: (event) => {
          SessionEventSchema.parse(event);
          published.push(event);
          return { seq: published.length, eventId: `ev_${published.length}`, ts: Date.now(), event };
        },
        getStorageNamespace: () => makeSpyNamespace(moduleId, recorded),
      };
    };

    try {
      const schedMod = createSchedulesModule(db);
      await schedMod.setup(makeCtx('mod-schedules'));
      const sched = await rpcs.get('schedules.create')!({
        name: 'Daily backup',
        cron: '0 2 * * *',
        prompt: 'Run backup',
      }) as { readonly id: string };
      await rpcs.get('schedules.markRun')!({ id: sched.id });
      expect(published.some((e) => e.type === 'fleet.upserted' && e.node.id === `svc_schedule_${sched.id}`)).toBe(true);
      await schedMod.dispose?.();

      const wfMod = createWorkflowsModule(db, async (step) => `done:${step.id}`);
      await wfMod.setup(makeCtx('mod-workflows'));
      await rpcs.get('workflows.define')!({
        id: 'wf_ev_test',
        name: 'Event Test WF',
        steps: [{ id: 's1', name: 'Step 1', prompt: 'Do work' }],
      });
      const run = await rpcs.get('workflows.run')!({ workflowId: 'wf_ev_test' }) as { readonly runId: string };
      expect(published.some((e) => e.type === 'fleet.upserted' && e.node.id === `svc_workflow_${run.runId}`)).toBe(true);
      await wfMod.dispose?.();

      const skillsMod = createSkillsModule(db);
      await skillsMod.setup(makeCtx('mod-skills'));
      await rpcs.get('skills.upsert')!({
        name: 'event-test-skill',
        description: 'Tests skill event publishing',
        body: '# Event Test Skill\nBody content.',
      });
      expect(published.some((e) => e.type === 'fleet.upserted' && e.node.id === 'svc_skills_registry')).toBe(true);
      await skillsMod.dispose?.();

      const ciMod = createCiWatchModule(() => new CiWatchService(undefined, db));
      await ciMod.setup(makeCtx('mod-ci-watch'));
      const watch = await rpcs.get('ci.watch.add')!({
        forge: 'github',
        owner: 'acme',
        repo: 'app',
        ref: 'main',
      }) as { readonly id: string };
      await rpcs.get('ci.watch.ingestWebhook')!({
        forge: 'github',
        owner: 'acme',
        repo: 'app',
        ref: 'main',
        checks: [{ name: 'tests', status: 'completed', conclusion: 'failure' }],
      });
      expect(published.some((e) => e.type === 'fleet.upserted' && e.node.id === `svc_ci_watch_${watch.id}`)).toBe(true);
      await ciMod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('opt-in-catalog injects isKnownSession into owner-profile/templates/ssh/payments/channels without direct sessions SQL fallback', async () => {
    const sink = new EventSink(':memory:');
    const exposure = new ExposureTracker();
    const registry = new ModuleRegistry(sink);
    const checkedSessions: string[] = [];
    const catalog = createDefaultOptInCatalog({
      db: sink.db,
      exposure,
      isKnownSession: (sid) => {
        checkedSessions.push(sid);
        return sid === 'sess-valid';
      },
    });
    const byId = new Map(catalog.map((e) => [e.manifest.id, e]));

    try {
      for (const id of ['mod-owner-profile', 'mod-templates', 'mod-ssh', 'mod-payments', 'mod-channels'] as const) {
        await registry.register(byId.get(id)!.create());
      }

      // Unknown sessionId is rejected via injected isKnownSession (not SQLite sessions table)
      const ownerRes = await registry.invoke('owner.update', { displayName: 'Alice', sessionId: 'sess-forged' });
      expect(ownerRes.ok).toBe(false);
      if (!ownerRes.ok) expect(ownerRes.message).toMatch(/closed or no longer exists/);
      expect(checkedSessions).toContain('sess-forged');

      const tmplRes = await registry.invoke('templates.save', { name: 't1', body: 'hello', sessionId: 'sess-forged' });
      expect(tmplRes.ok).toBe(false);
      if (!tmplRes.ok) expect(tmplRes.message).toMatch(/closed or no longer exists/);

      const sshRes = await registry.invoke('ssh.hosts.list', { sessionId: 'sess-forged' });
      expect(sshRes.ok).toBe(false);
      if (!sshRes.ok) expect(sshRes.message).toMatch(/closed or no longer exists/);

      const payRes = await registry.invoke('payments.windows.open', {
        profileId: 'prof_test',
        merchantName: 'Example Shop',
        merchantDomain: 'shop.example.test',
        summary: 'Book order',
        totalMinor: 1000,
        currency: 'USD',
        sessionId: 'sess-forged',
      });
      expect(payRes.ok).toBe(false);
      if (!payRes.ok) expect(payRes.message).toMatch(/closed or no longer exists/);

      const chRes = await registry.invoke('channels.receiveInbound', {
        channelId: 'ch_1',
        sender: 'bob',
        content: 'hi',
        sessionId: 'sess-forged',
      });
      expect(chRes.ok).toBe(false);
      if (!chRes.ok) expect(chRes.message).toMatch(/closed or no longer exists/);

      // Valid sessionId passes injected isKnownSession check
      const savedRes = await registry.invoke('templates.save', {
        name: 'welcome',
        body: 'Hello {{name}}',
        sessionId: 'sess-valid',
      });
      expect(savedRes.ok).toBe(true);
      const saved = (savedRes.ok ? savedRes.result : null) as { readonly name: string };
      expect(saved.name).toBe('welcome');
      expect(checkedSessions).toContain('sess-valid');

      for (const id of ['mod-channels', 'mod-payments', 'mod-ssh', 'mod-templates', 'mod-owner-profile'] as const) {
        await registry.unregister(id);
      }
    } finally {
      sink.close();
    }
  });
});
