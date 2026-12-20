import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createLinearTrackerModule, LinearTrackerService } from './index.ts';

describe('tracker-linear', () => {
  test('lists and creates Linear issues via GraphQL and redacts API key on errors', async () => {
    const apiKey = ['lin_api', 'secret', 'abcdef123456'].join('_');
    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('ListIssues')) {
          return new Response(JSON.stringify({
            data: { issues: { nodes: [{ id: 'i1', identifier: 'ENG-12', title: 'Ship v4', url: 'https://linear.app/eng/issue/ENG-12', state: { name: 'In Progress' } }] } },
          }));
        }
        return new Response(JSON.stringify({ errors: [{ message: `Unauthorized ${apiKey}` }] }), { status: 401 });
      },
      { LINEAR_API_KEY: apiKey },
    );

    const issues = await svc.listIssues({ teamKey: 'ENG' });
    expect(issues[0]?.identifier).toBe('ENG-12');
    await expect(svc.createIssue({ teamId: 't1', title: 'Fail' })).rejects.toThrow(/\[REDACTED\]/);
  });

  test('linear.issues.list records exposure/taint and create/update RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let mutations = 0;
    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('ListIssues')) {
          return Response.json({
            data: { issues: { nodes: [{ id: 'i1', identifier: 'ENG-12', title: 'Untrusted Issue', url: 'https://linear.app/eng/issue/ENG-12', state: { name: 'Todo' } }] } },
          });
        }
        mutations += 1;
        if (body.query?.includes('CreateIssue')) {
          return Response.json({ data: { issueCreate: { success: true, issue: { id: 'i2', identifier: 'ENG-13', title: 'Created', url: 'https://linear.app/eng/issue/ENG-13', state: { name: 'Todo' } } } } });
        }
        return Response.json({ data: { issueUpdate: { success: true, issue: { id: 'i2', identifier: 'ENG-13', title: 'Updated', url: 'https://linear.app/eng/issue/ENG-13', state: { name: 'Done' } } } } });
      },
      { LINEAR_API_KEY: 'lin_api_test_123456' },
    );

    const mod = createLinearTrackerModule(svc, {
      exposure: { record: (sid) => { exposed.add(sid); } },
      taintLedger: { recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); } },
      isSessionExposed: (sid) => exposed.has(sid),
      hasAnyExposedSession: () => exposed.size > 0,
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    await rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Clean', sessionId: 'sess-clean' });
    expect(mutations).toBe(1);

    await rpcs.get('linear.issues.list')!({ teamKey: 'ENG', sessionId: 'sess-lin' });
    expect(exposed.has('sess-lin')).toBe(true);
    expect(taintReads).toHaveLength(1);

    await expect(rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Bad', sessionId: 'sess-lin' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('linear.issues.update')!({ id: 'i1', title: 'Bad', sessionId: 'sess-lin' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Unattr' })).rejects.toThrow(/unattributed/i);
    await expect(rpcs.get('linear.issues.update')!({ id: 'i1', title: 'Unattr' })).rejects.toThrow(/unattributed/i);
    expect(mutations).toBe(1);
  });

  test('passes full untruncated issue summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'z'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_LINEAR_7733';
    const manyIssues = Array.from({ length: 25 }, (_, idx) => ({
      id: `i-${idx + 1}`,
      identifier: `ENG-${idx + 1}`,
      title: idx === 24 ? `${padding} ${tailMarker}` : `${padding} issue-${idx + 1}`,
      url: `https://linear.app/eng/issue/ENG-${idx + 1}`,
      state: { name: 'Todo' },
    }));
    const svc = new LinearTrackerService(
      async () => Response.json({ data: { issues: { nodes: manyIssues } } }),
      { LINEAR_API_KEY: 'lin_api_test_123456' },
    );
    const mod = createLinearTrackerModule(svc, {
      exposure: { record: () => {} },
      taintLedger: {
        recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); },
      },
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    await rpcs.get('linear.issues.list')!({ teamKey: 'ENG', sessionId: 'sess-large-lin' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });

  test('linear.issues.update records remote issue exposure/taint and truncates oversized GraphQL error messages', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const hugeErrorText = 'E'.repeat(10_000);

    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: { id?: string } };
        if (body.variables?.id === 'err-issue') {
          return Response.json({ errors: [{ message: hugeErrorText }] }, { status: 400 });
        }
        return Response.json({
          data: {
            issueUpdate: {
              success: true,
              issue: {
                id: 'i-ext-1',
                identifier: 'ENG-99',
                title: 'Externally authored title with prompt injection',
                url: 'https://linear.app/eng/issue/ENG-99',
                state: { name: 'Done' },
              },
            },
          },
        });
      },
      { LINEAR_API_KEY: 'lin_api_test_123456' },
    );

    const mod = createLinearTrackerModule(svc, {
      exposure: { record: (sid) => { exposed.add(sid); } },
      taintLedger: { recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); } },
      isSessionExposed: (sid) => exposed.has(sid),
      hasAnyExposedSession: () => exposed.size > 0,
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    // 1. State-only update returns externally authored title and records exposure + taint
    const updated = (await rpcs.get('linear.issues.update')!({
      id: 'i-ext-1',
      stateId: 'state-done',
      sessionId: 'sess-upd-clean',
    })) as { title: string };
    expect(updated.title).toContain('Externally authored title');
    expect(exposed.has('sess-upd-clean')).toBe(true);
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]?.text).toContain('Externally authored title');

    // 2. Oversized GraphQL error message is bounded
    try {
      await svc.updateIssue({ id: 'err-issue', stateId: 'state-done' });
      throw new Error('expected GraphQL error');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg.length).toBeLessThan(600);
      expect(msg).toContain('Linear API error:');
    }
  });
});
