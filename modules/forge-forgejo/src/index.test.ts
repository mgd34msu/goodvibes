import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createForgejoModule, ForgejoService } from './index.ts';

describe('forge-forgejo', () => {
  test('lists PRs and commit checks while rejecting invalid slugs and cloud metadata bases', async () => {
    const svc = new ForgejoService(
      async (input) => {
        const url = String(input);
        if (url.includes('/pulls')) {
          return new Response(JSON.stringify([{ number: 3, title: 'Fix CI', state: 'open', html_url: 'https://git.local/o/r/pulls/3', head: { ref: 'fix' }, base: { ref: 'main' } }]));
        }
        return new Response(JSON.stringify({ statuses: [{ context: 'ci/test', status: 'success', description: 'ok' }] }));
      },
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: 'fj_test_tok_123456' },
    );

    const prs = await svc.listPullRequests('org', 'repo');
    expect(prs[0]?.number).toBe(3);
    const checks = await svc.getCommitChecks('org', 'repo', 'main');
    expect(checks[0]?.status).toBe('success');
    await expect(svc.listPullRequests('..', 'repo')).rejects.toThrow();
  });

  test('read RPCs record exposure & taintLedger and mutation RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let createCalls = 0;
    const svc = new ForgejoService(
      async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          createCalls += 1;
          return Response.json({ number: 4, title: 'New PR', state: 'open', html_url: 'https://codeberg.org/o/r/pulls/4', head: { ref: 'feat' }, base: { ref: 'main' } });
        }
        if (url.includes('/pulls')) {
          return Response.json([{ number: 3, title: 'Untrusted PR', state: 'open', html_url: 'https://codeberg.org/o/r/pulls/3', head: { ref: 'fix' }, base: { ref: 'main' } }]);
        }
        if (url.includes('/status')) {
          return Response.json({ statuses: [{ context: 'ci/test', status: 'failure', description: 'Untrusted check desc' }] });
        }
        return Response.json([{ number: 12, title: 'Untrusted Issue', state: 'open', html_url: 'https://codeberg.org/o/r/issues/12' }]);
      },
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: 'fj_test_tok_123456' },
    );

    const mod = createForgejoModule(svc, {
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

    await rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Clean PR', head: 'feat', base: 'main', sessionId: 'sess-clean' });
    expect(createCalls).toBe(1);

    await rpcs.get('forgejo.prs.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-prs' });
    await rpcs.get('forgejo.checks.get')!({ owner: 'org', repo: 'repo', ref: 'main', sessionId: 'sess-checks' });
    await rpcs.get('forgejo.issues.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-issues' });
    expect(exposed.has('sess-prs')).toBe(true);
    expect(exposed.has('sess-checks')).toBe(true);
    expect(exposed.has('sess-issues')).toBe(true);
    expect(taintReads.map((t) => t.sessionId)).toEqual(['sess-prs', 'sess-checks', 'sess-issues']);

    await expect(rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Bad PR', head: 'feat', base: 'main', sessionId: 'sess-prs' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Unattr PR', head: 'feat', base: 'main' })).rejects.toThrow(/unattributed/i);
    expect(createCalls).toBe(1);
  });

  test('passes full untruncated read summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'y'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_FORGEJO_8822';
    const manyPrs = Array.from({ length: 25 }, (_, idx) => ({
      number: idx + 1,
      title: idx === 24 ? `${padding} ${tailMarker}` : `${padding} pr-${idx + 1}`,
      state: 'open',
      html_url: `https://codeberg.org/o/r/pulls/${idx + 1}`,
      head: { ref: 'fix' },
      base: { ref: 'main' },
    }));
    const svc = new ForgejoService(
      async () => Response.json(manyPrs),
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: 'fj_test_tok_123456' },
    );
    const mod = createForgejoModule(svc, {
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

    await rpcs.get('forgejo.prs.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-large-fj' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });
});
