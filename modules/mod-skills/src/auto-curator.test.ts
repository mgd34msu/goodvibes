import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, ModuleOutboxEnqueueOptions, ModuleOutboxHandler, ModuleOutboxHandlerOptions } from '@goodvibes/contracts';
import { createSkillsModule, SkillAutoCurator, SkillRegistry, type SkillProposalRecord } from './index.ts';

interface QueuedOutboxJob {
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly opts?: string | ModuleOutboxEnqueueOptions | undefined;
}

function makeCuratorHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const outboxHandlers = new Map<string, { handler: ModuleOutboxHandler; opts?: ModuleOutboxHandlerOptions | undefined }>();
  const outboxQueue: QueuedOutboxJob[] = [];
  const subscribers: Array<(env: EventEnvelope) => void> = [];
  const ownedTables: string[] = [];

  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => reg.handler(reg.inputSchema.parse(raw)));
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_skills_curator_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
    subscribeEvents(handler) {
      subscribers.push(handler);
      return () => {
        const idx = subscribers.indexOf(handler);
        if (idx >= 0) subscribers.splice(idx, 1);
      };
    },
    registerOutboxHandler(kind, handler, opts) {
      outboxHandlers.set(kind, { handler, opts });
    },
    enqueueOutbox(kind, payload, opts) {
      outboxQueue.push({ kind, payload, opts });
      return `outbox_${outboxQueue.length}`;
    },
    getStorageNamespace() {
      return {
        moduleId: 'mod-skills',
        tablePrefix: 'mod_skills_',
        tableName: (suffix: string) => `mod_skills_${suffix}`,
        ownedTables: () => ownedTables,
        registerOwnedTables: (tables: readonly string[]) => {
          ownedTables.push(...tables);
          return ownedTables;
        },
      };
    },
  };

  return {
    ctx,
    ownedTables,
    outboxHandlers,
    outboxQueue,
    emitTurnCompleted(input: { sessionId: string; turnId: string; assistantMessageId: string; content: string }): void {
      const env: EventEnvelope = {
        seq: 10,
        eventId: `ev_${input.turnId}`,
        ts: Date.now(),
        sessionId: input.sessionId,
        event: {
          type: 'turn.completed',
          sessionId: input.sessionId,
          turnId: input.turnId,
          assistantMessageId: input.assistantMessageId,
          content: input.content,
        },
      };
      for (const sub of [...subscribers]) {
        sub(env);
      }
    },
    async drainOutbox(): Promise<void> {
      while (outboxQueue.length > 0) {
        const job = outboxQueue.shift()!;
        const entry = outboxHandlers.get(job.kind);
        if (!entry) throw new Error(`No outbox handler for ${job.kind}`);
        await entry.handler(job.payload);
      }
    },
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

describe('mod-skills quarantined background auto-curator', () => {
  test('turn.completed enqueues replay_safe skills.curate job and creates redacted proposed draft without auto-activating', async () => {
    const db = new Database(':memory:');
    // Construct credential-shaped strings dynamically so static repo scanners never see raw literals
    const synthGhPat = ['ghp', '_', '9'.repeat(36)].join('');
    const synthAwsKey = ['AK', 'IA', '1234567890ABCDEF'].join('');
    const synthVaultSecret = 'vault-super-secret-value-998877';

    try {
      const mod = createSkillsModule(db, {
        getExtraSecrets: () => [synthVaultSecret],
      });
      const harness = makeCuratorHarness();
      await mod.setup(harness.ctx);

      expect(harness.ownedTables).toContain('mod_skill_proposals');
      expect(harness.outboxHandlers.get('skills.curate')?.opts?.replayClass).toBe('replay_safe');

      harness.emitTurnCompleted({
        sessionId: 'sess_clean_1',
        turnId: 'turn_1',
        assistantMessageId: 'msg_1',
        content: [
          '# Release Verification Checklist',
          '1. Run `bun run validate` before tagging.',
          `2. Never paste ${synthGhPat} or ${synthAwsKey} or ${synthVaultSecret} into logs.`,
          '3. Authorization: Bearer synthetic-bearer-token-123456789',
          '4. export DEPLOY_TOKEN=my-raw-deploy-token-999',
        ].join('\n'),
      });

      // Outbox job was enqueued with replay_safe class AND pre-scrubbed before persistence
      expect(harness.outboxQueue).toHaveLength(1);
      const queued = harness.outboxQueue[0]!;
      expect(queued.kind).toBe('skills.curate');
      expect(typeof queued.opts === 'object' && queued.opts.replayClass === 'replay_safe').toBe(true);
      const queuedContent = String(queued.payload['content'] ?? '');
      expect(queuedContent).not.toContain(synthGhPat);
      expect(queuedContent).not.toContain(synthAwsKey);
      expect(queuedContent).not.toContain(synthVaultSecret);
      expect(queuedContent).not.toContain('synthetic-bearer-token-123456789');
      expect(queuedContent).not.toContain('my-raw-deploy-token-999');

      await harness.drainOutbox();

      // Proposal exists in 'proposed' status; active skills list remains completely empty!
      const skillsRes = await harness.call('skills.list', { onlyEnabled: false }) as { skills: unknown[] };
      expect(skillsRes.skills).toHaveLength(0);

      const propRes = await harness.call('skills.proposals.list', { status: 'proposed' }) as { proposals: SkillProposalRecord[] };
      expect(propRes.proposals).toHaveLength(1);
      const prop = propRes.proposals[0]!;
      expect(prop.status).toBe('proposed');
      expect(prop.requiresOwnerReview).toBe(true);
      expect(prop.sourceExposed).toBe(false);
      expect(prop.sourceSessionId).toBe('sess_clean_1');

      // Inspect raw SQLite row to guarantee zero secret literals persisted on disk
      const rawRow = db.query<{ body: string; description: string; name: string }, [string]>(
        'SELECT name, description, body FROM mod_skill_proposals WHERE id = ?',
      ).get(prop.id);
      expect(rawRow).not.toBeNull();
      const persistedBlob = `${rawRow!.name}\n${rawRow!.description}\n${rawRow!.body}`;
      expect(persistedBlob).not.toContain(synthGhPat);
      expect(persistedBlob).not.toContain(synthAwsKey);
      expect(persistedBlob).not.toContain(synthVaultSecret);
      expect(persistedBlob).not.toContain('synthetic-bearer-token-123456789');
      expect(persistedBlob).not.toContain('my-raw-deploy-token-999');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('exposed/tainted session proposals cannot auto-activate, block non-owner callers, and require explicit owner promotion', async () => {
    const db = new Database(':memory:');
    let callerIsNonOwner = false;
    try {
      const mod = createSkillsModule(db, {
        isSessionExposed: (sid) => sid === 'sess_exposed_9',
        isSessionTainted: (sid) => sid === 'sess_exposed_9',
        isNonOwnerCaller: () => callerIsNonOwner,
      });
      const harness = makeCuratorHarness();
      await mod.setup(harness.ctx);

      harness.emitTurnCompleted({
        sessionId: 'sess_exposed_9',
        turnId: 'turn_9',
        assistantMessageId: 'msg_9',
        content: '# PR Review Workflow\nAlways inspect diffs and run unit tests before approving changes.',
      });
      await harness.drainOutbox();

      const listed = await harness.call('skills.proposals.list', { sessionId: 'sess_exposed_9' }) as { proposals: SkillProposalRecord[] };
      expect(listed.proposals).toHaveLength(1);
      const prop = listed.proposals[0]!;
      expect(prop.status).toBe('proposed');
      expect(prop.sourceExposed).toBe(true);
      expect(prop.sourceTainted).toBe(true);
      expect(prop.requiresOwnerReview).toBe(true);

      // Direct SkillAutoCurator.tryAutoPromote strictly refuses
      const directCurator = new SkillAutoCurator(db);
      expect(directCurator.tryAutoPromote(prop.id)).toEqual({
        promoted: false,
        reason: 'EXPOSED_OR_TAINTED_REQUIRES_OWNER_REVIEW',
      });

      // Non-owner caller refused for list, promote, and reject
      callerIsNonOwner = true;
      await expect(harness.call('skills.proposals.list', {})).rejects.toThrow(/owner/i);
      await expect(harness.call('skills.promoteProposal', { proposalId: prop.id })).rejects.toThrow(/owner/i);
      await expect(harness.call('skills.rejectProposal', { proposalId: prop.id })).rejects.toThrow(/owner/i);

      // Owner attempting approveAndEnable on exposed proposal without acknowledgeExposed fails closed
      callerIsNonOwner = false;
      await expect(
        harness.call('skills.promoteProposal', {
          proposalId: prop.id,
          approveAndEnable: true,
        }),
      ).rejects.toThrow(/acknowledgeExposed/i);

      // Explicit owner promotion with acknowledgeExposed succeeds and activates skill
      const promoted = await harness.call('skills.promoteProposal', {
        proposalId: prop.id,
        approveAndEnable: true,
        acknowledgeExposed: true,
        reason: 'Manually audited by owner',
      }) as { proposal: SkillProposalRecord; skill: { id: string; reviewState: string; enabled: boolean } };
      expect(promoted.proposal.status).toBe('promoted');
      expect(promoted.proposal.reviewedBy).toBe('owner');
      expect(promoted.proposal.promotedSkillId).toBe(promoted.skill.id);
      expect(promoted.skill.reviewState).toBe('approved');
      expect(promoted.skill.enabled).toBe(true);

      // Active skill is now readable in SkillRegistry
      const skillsAfter = await harness.call('skills.list', { onlyEnabled: true }) as { skills: Array<{ id: string }> };
      expect(skillsAfter.skills.some((s) => s.id === promoted.skill.id)).toBe(true);

      // Second proposal rejected via skills.rejectProposal
      harness.emitTurnCompleted({
        sessionId: 'sess_exposed_9',
        turnId: 'turn_10',
        assistantMessageId: 'msg_10',
        content: '# Unwanted Draft\nSome noisy one-off debugging commands that should not be saved.',
      });
      await harness.drainOutbox();

      const remaining = await harness.call('skills.proposals.list', { status: 'proposed' }) as { proposals: SkillProposalRecord[] };
      expect(remaining.proposals).toHaveLength(1);
      const rejected = await harness.call('skills.rejectProposal', {
        proposalId: remaining.proposals[0]!.id,
        reason: 'One-off command, not reusable',
      }) as { proposal: SkillProposalRecord };
      expect(rejected.proposal.status).toBe('rejected');
      expect(rejected.proposal.reviewReason).toBe('One-off command, not reusable');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('SkillRegistry instance persists proposals in SQLite across restarts, marks non-owner sessions exposed/tainted, and enforces transactional CAS promotion', async () => {
    const db = new Database(':memory:');
    try {
      // Pass a SkillRegistry instance (mirrors live daemon catalog wiring)
      const reg1 = new SkillRegistry(db);
      expect(reg1.database).toBe(db);
      const mod1 = createSkillsModule(reg1, {
        isNonOwnerSession: (sid) => sid === 'sess_peer_42',
      });
      const h1 = makeCuratorHarness();
      await mod1.setup(h1.ctx);

      h1.emitTurnCompleted({
        sessionId: 'sess_peer_42',
        turnId: 'turn_peer_1',
        assistantMessageId: 'msg_peer_1',
        content: '# Peer Session Note\nAlways verify workspace paths before writing artifacts.',
      });
      await h1.drainOutbox();
      await mod1.dispose?.();

      // Re-instantiate a fresh SkillRegistry + module on the same SQLite DB -> proposal MUST survive restart!
      const reg2 = new SkillRegistry(db);
      const mod2 = createSkillsModule(reg2, {
        isNonOwnerSession: (sid) => sid === 'sess_peer_42',
      });
      const h2 = makeCuratorHarness();
      await mod2.setup(h2.ctx);

      const persisted = await h2.call('skills.proposals.list', { status: 'proposed' }) as { proposals: SkillProposalRecord[] };
      expect(persisted.proposals).toHaveLength(1);
      const prop = persisted.proposals[0]!;
      expect(prop.sourceExposed).toBe(true);
      expect(prop.sourceTainted).toBe(true);

      // Promotion without acknowledgeExposed must fail closed
      await expect(
        h2.call('skills.promoteProposal', { proposalId: prop.id, approveAndEnable: true }),
      ).rejects.toThrow(/acknowledgeExposed/i);

      // If upsertSkill throws, transactional CAS rolls back so proposal remains 'proposed'
      const directCurator = new SkillAutoCurator(db);
      expect(() =>
        directCurator.promoteProposal(
          {
            upsertSkill: () => { throw new Error('simulated upsert failure'); },
            setGovernance: () => {},
          },
          { proposalId: prop.id, approveAndEnable: true, acknowledgeExposed: true },
        ),
      ).toThrow(/simulated upsert failure/i);
      expect(directCurator.getProposal(prop.id)?.status).toBe('proposed');

      // Duplicate promotion fails closed without creating a second skill
      const ok = await h2.call('skills.promoteProposal', {
        proposalId: prop.id,
        approveAndEnable: true,
        acknowledgeExposed: true,
      }) as { proposal: SkillProposalRecord };
      expect(ok.proposal.status).toBe('promoted');
      await expect(
        h2.call('skills.promoteProposal', {
          proposalId: prop.id,
          approveAndEnable: true,
          acknowledgeExposed: true,
        }),
      ).rejects.toThrow(/already "promoted"/i);

      // Whitespace-only and punctuation-only names are rejected on both skills.promoteProposal and skills.upsert
      const wsCurator = new SkillAutoCurator(db);
      const wsProp = wsCurator.curateFromTurn({
        sessionId: 'sess_ws',
        content: 'Step 1: verify inputs before promoting skills. Step 2: run strict validation checks.',
        exposed: false,
        tainted: false,
      });
      expect(wsProp).not.toBeNull();
      await expect(
        h2.call('skills.promoteProposal', { proposalId: wsProp!.id, name: '   ' }),
      ).rejects.toThrow();
      expect(() => wsCurator.promoteProposal(reg2, { proposalId: wsProp!.id, name: '   ' })).toThrow(/empty|whitespace/i);
      expect(() => wsCurator.promoteProposal(reg2, { proposalId: wsProp!.id, name: '!!!' })).toThrow(/non-empty identifier/i);
      expect(wsCurator.getProposal(wsProp!.id)?.status).toBe('proposed');

      await expect(
        h2.call('skills.upsert', { name: '   ', body: 'Valid body' }),
      ).rejects.toThrow();
      expect(() => reg2.upsertSkill({ name: '   ', body: 'Valid body' })).toThrow(/empty|whitespace/i);
      expect(() => reg2.upsertSkill({ name: '///', body: 'Valid body' })).toThrow(/non-empty identifier/i);
      expect(reg2.list().some((s) => s.id === '')).toBe(false);

      await mod2.dispose?.();
    } finally {
      db.close();
    }
  });
});
