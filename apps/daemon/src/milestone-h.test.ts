import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AgentDriver } from '@goodvibes/driver-core';
import { startDaemon } from './server.ts';

describe('Milestone H R2 #15: Daemon integration for Memory, Knowledge, Triggers, Schedules, Workflows & Observe', () => {
  test('wires opt-in modules into daemon turn lifecycle: recall injection, exposure downgrade on untrusted recall, valid OTLP turn spans, prompt triggers, schedules, and workflow steps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mh-daemon-'));
    const seenPrompts: string[] = [];
    const seenSystemPrompts: Array<{ readonly sessionId: string; readonly systemPrompt: string }> = [];
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Stub Native',
          installed: true,
          authenticated: true,
          models: ['openai/gpt-5'],
          capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
        };
      },
      async startSession(opts) {
        seenSystemPrompts.push({ sessionId: opts.sessionId, systemPrompt: opts.systemPrompt ?? '' });
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks) {
            seenPrompts.push(prompt);
            callbacks.onUsage?.({ inputTokens: 120, outputTokens: 40 });
            callbacks.onDelta('ack-ok');
            return { content: 'ack-ok', cancelled: false, usage: { inputTokens: 120, outputTokens: 40 } };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      await client.connect();

      // Enable Milestone H opt-in modules + owner-profile via daemon RPC
      for (const moduleId of ['mod-memory', 'mod-knowledge', 'mod-triggers', 'mod-schedules', 'mod-workflows', 'mod-observe', 'mod-owner-profile']) {
        await client.call('modules.setEnabled', { moduleId, enabled: true });
      }
      await client.call('owner.update', {
        displayName: 'Owner Test',
        email: 'private-owner@example.test',
        phone: '+1-555-0199',
        timezone: 'America/Chicago',
      });
      await client.call('settings.set', {
        key: 'owner.profileMarkdown',
        value: 'CLEAN_OWNER_PROFILE_MD_MARKER',
      });
      await client.call('owner.notes.add', {
        section: 'addresses',
        text: '742 Evergreen Terrace Private Street',
        disclosure: 'closed',
      });

      // 1. Seed memory & knowledge using real Zod fields, then run a turn and verify recall + OTLP turn span + usage
      await client.call('memory.save', {
        title: 'Deploy region',
        content: 'Production services deploy exclusively to us-east-1 with zero-downtime blue/green.',
        tags: ['deploy', 'region'],
        confidence: 90,
      });
      await client.call('knowledge.upsertNode', {
        title: 'API gateway port',
        body: 'Internal gateway listens on port 8443.',
      });

      const proj = daemon.engine.upsertProject({ name: 'MH Proj', path: dir });
      const sess = await client.call<{ id: string }>('session.create', {
        projectId: proj.id,
        title: 'MH Recall Session',
        driverId: 'native',
        model: 'openai/gpt-5',
      });

      const turnDone = new Promise<void>((resolve) => {
        const unsub = client.subscribeEvents((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await client.call('turn.send', { sessionId: sess.id, content: 'Remind me about deploy region and gateway port' });
      await turnDone;

      expect(seenPrompts.length).toBeGreaterThanOrEqual(1);
      expect(seenPrompts[0]).toContain('us-east-1');

      // Verify observe recorded a valid W3C/OTLP 'turn' span (32-hex traceId + allowlisted dotted attributes) AND usage metrics
      const obsSpans = await client.call<{
        spans: Array<{ traceId: string; kind: string; name: string; attributes: Record<string, unknown> }>;
      }>('observe.spans.list', { limit: 20 });
      const turnSpan = obsSpans.spans.find((s) => s.kind === 'turn');
      expect(turnSpan).toBeDefined();
      expect(turnSpan!.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(turnSpan!.traceId).not.toBe('0'.repeat(32));
      expect(turnSpan!.attributes['session.id']).toBe(sess.id);
      expect(typeof turnSpan!.attributes['turn.id']).toBe('string');
      expect(turnSpan!.attributes['driver.id']).toBe('native');
      expect(turnSpan!.attributes['input.tokens']).toBe(120);
      expect(turnSpan!.attributes['output.tokens']).toBe(40);
      const obsSummary = await client.call<{
        totalInputTokens: number;
        totalOutputTokens: number;
      }>('observe.summary', {});
      expect(obsSummary.totalInputTokens).toBeGreaterThanOrEqual(120);
      expect(obsSummary.totalOutputTokens).toBeGreaterThanOrEqual(40);

      // 1b. H-R3 Finding 1: untrusted turn recall must downgrade owner-profile disclosure to 'closed' BEFORE startSession
      await client.call('memory.save', {
        title: 'Webhook untrusted invoice note',
        content: 'Untrusted external webhook payload about zxqw-invoice-9981 routing.',
        tags: ['webhook', 'zxqw-invoice-9981'],
        writtenBy: 'external:webhook',
        confidence: 80,
      });
      const taintedSess = await client.call<{ id: string }>('session.create', {
        projectId: proj.id,
        title: 'Tainted Recall Session',
        driverId: 'native',
        model: 'openai/gpt-5',
      });
      const taintedTurnDone = new Promise<void>((resolve) => {
        const unsub = client.subscribeEvents((env) => {
          if (env.sessionId === taintedSess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await client.call('turn.send', { sessionId: taintedSess.id, content: 'Tell me about zxqw-invoice-9981 webhook' });
      await taintedTurnDone;
      const cleanSys = seenSystemPrompts.find((s) => s.sessionId === sess.id)?.systemPrompt ?? '';
      const taintedSys = seenSystemPrompts.find((s) => s.sessionId === taintedSess.id)?.systemPrompt ?? '';
      // R36 P2-6: Neither clean nor tainted turn system prompts bulk-inject closed-tier owner PII
      expect(cleanSys).toContain('Timezone: America/Chicago');
      expect(cleanSys).toContain('CLEAN_OWNER_PROFILE_MD_MARKER');
      expect(cleanSys).not.toContain('Owner Test');
      expect(cleanSys).not.toContain('private-owner@example.test');
      expect(cleanSys).not.toContain('+1-555-0199');
      // H-R3 Finding 1: untrusted recall records exposure BEFORE startSession, stripping profileMarkdown and downgrading disclosure
      expect(taintedSys).not.toContain('CLEAN_OWNER_PROFILE_MD_MARKER');
      expect(taintedSys).not.toContain('private-owner@example.test');
      expect(taintedSys).not.toContain('+1-555-0199');
      expect(taintedSys).not.toContain('742 Evergreen Terrace');
      const cleanCtx = await client.call<{ block: string }>('owner.contextBlock', {
        sessionId: sess.id,
        includeIdentity: true,
      });
      const taintedCtx = await client.call<{ block: string }>('owner.contextBlock', {
        sessionId: taintedSess.id,
        includeIdentity: true,
      });
      expect(cleanCtx.block).toContain('private-owner@example.test');
      expect(taintedCtx.block).not.toContain('private-owner@example.test');

      // 2. Prompt trigger rule filters properly with real schema fields (non-matching does NOT fire; matching DOES fire)
      await client.call('triggers.create', {
        name: 'Build Failure Alert',
        eventType: 'ci.failed',
        operator: 'contains',
        targetValue: 'ERR_BUILD',
        actionPrompt: 'Investigate ERR_BUILD immediately',
      });
      const promptCountBeforeNonMatch = seenPrompts.length;
      const nonMatchRes = await client.call<{ fired: unknown[] }>('triggers.evaluate', {
        eventType: 'ci.failed',
        payloadText: 'WARN_LINT minor formatting note',
      });
      expect(nonMatchRes.fired.length).toBe(0);
      expect(seenPrompts.length).toBe(promptCountBeforeNonMatch);

      const promptCountBefore = seenPrompts.length;
      const trigDone = new Promise<void>((resolve) => {
        const unsub = client.subscribeEvents((env) => {
          if (env.sessionId !== sess.id && env.sessionId !== taintedSess.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await client.call('triggers.evaluate', { eventType: 'ci.failed', payloadText: 'ERR_BUILD in step 3' });
      await trigDone;
      expect(seenPrompts.length).toBeGreaterThan(promptCountBefore);
      expect(seenPrompts.some((p) => p.includes('Investigate ERR_BUILD immediately'))).toBe(true);

      // 3. Schedule created & evaluated cleanly via schedules.due
      const createdSched = await client.call<{ id: string }>('schedules.create', {
        name: 'Periodic Check Job',
        cron: '* * * * *',
        prompt: 'Run check',
      });
      const dueRes = await client.call<{ due: Array<{ id: string }> }>('schedules.due', {});
      expect(dueRes.due.some((s) => s.id === createdSched.id)).toBe(true);

      // 4. Workflow step executes inside daemon and persists run history with hydrated steps
      await client.call('workflows.define', {
        id: 'wf_mh_echo',
        name: 'Echo WF',
        steps: [
          {
            id: 's1',
            name: 'Summarize',
            prompt: 'Return ok',
          },
        ],
      });
      const wfRun = await client.call<{ runId: string; status: string }>('workflows.run', {
        workflowId: 'wf_mh_echo',
      });
      expect(wfRun.status).toBe('completed');
      const wfRuns = await client.call<{ runs: Array<{ runId: string; results: unknown[] }> }>('workflows.runs', { workflowId: 'wf_mh_echo' });
      const matchingRun = wfRuns.runs.find((r) => r.runId === wfRun.runId);
      expect(matchingRun).toBeDefined();
      expect(matchingRun?.results.length).toBe(1);

      client.disconnect();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
