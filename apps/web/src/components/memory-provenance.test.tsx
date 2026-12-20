import { afterEach, describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { ChatView } from './ChatView.tsx';
import {
  MemoryProvenanceChip,
  fetchSessionTurnInjections,
  formatViaEdgeBadge,
  matchTurnInjectionForMessage,
  resolveTurnProvenance,
  type InjectedKnowledgeNodeProvenanceView,
  type InjectedMemoryProvenanceView,
  type TurnInjectionProvenanceRecord,
} from './MemoryProvenanceChip.tsx';

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const origWindow = (globalThis as { window?: unknown }).window;

function installMockWindow(localStorage = new MemoryStorage()): void {
  (globalThis as { window?: unknown }).window = {
    sessionStorage: new MemoryStorage(),
    localStorage,
    location: {
      protocol: 'http:',
      host: '127.0.0.1:4878',
      origin: 'http://127.0.0.1:4878',
      hash: '#/chat',
      pathname: '/',
      search: '',
    },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

const noop = (): void => {};

function sampleMemory(overrides?: Partial<InjectedMemoryProvenanceView>): InjectedMemoryProvenanceView {
  return {
    id: 'mem_release_policy',
    title: 'Release Health Policy',
    scope: 'project',
    scopeId: 'proj_1',
    cls: 'procedural',
    trustTier: 'owner',
    reviewState: 'reviewed',
    score: 0.91,
    relevance: 0.94,
    ...overrides,
  };
}

function sampleSeedNode(overrides?: Partial<InjectedKnowledgeNodeProvenanceView>): InjectedKnowledgeNodeProvenanceView {
  return {
    id: 'kn_runbook_01',
    title: 'Deployment Runbook',
    space: 'project:proj_1',
    slug: 'deployment-runbook',
    revision: 3,
    trustTier: 'owner',
    score: 0.88,
    relevance: 0.92,
    ...overrides,
  };
}

function sampleOneHopNode(overrides?: Partial<InjectedKnowledgeNodeProvenanceView>): InjectedKnowledgeNodeProvenanceView {
  return {
    id: 'kn_rollback_02',
    title: 'Rollback Checklist',
    space: 'project:proj_1',
    slug: 'rollback-checklist',
    revision: 2,
    trustTier: 'owner',
    score: 0.72,
    relevance: 0.81,
    viaEdge: {
      edgeId: 'edge_1',
      fromNodeId: 'kn_runbook_01',
      toNodeId: 'kn_rollback_02',
      seedNodeId: 'kn_runbook_01',
      relation: 'depends_on',
      direction: 'outgoing',
    },
    ...overrides,
  };
}

function sampleTurnInjection(overrides?: Partial<TurnInjectionProvenanceRecord>): TurnInjectionProvenanceRecord {
  const mem = sampleMemory();
  const seed = sampleSeedNode();
  const hop = sampleOneHopNode();
  return {
    sessionId: 'sess_1',
    turnId: 'turn_1',
    timestamp: 1_700_000_000_000,
    scopeSelected: 'both',
    estimatedTokens: 320,
    budgetTokens: 1500,
    truncated: false,
    injectedIds: [mem.id, seed.id, hop.id],
    memoryIds: [mem.id],
    nodeIds: [seed.id, hop.id],
    injectedMemories: [mem],
    injectedNodes: [seed, hop],
    untrustedOrigins: [],
    ...overrides,
  };
}

describe('MemoryProvenanceChip structured turn-injection provenance & legacy fallback', () => {
  test('renders structured memory IDs, knowledge node titles/IDs, and 1-hop viaEdge badges (outgoing + incoming)', () => {
    const incomingHopNode = sampleOneHopNode({
      id: 'kn_incident_03',
      title: 'Incident Escalation Matrix',
      slug: 'incident-escalation',
      trustTier: 'external-agent',
      writtenBy: 'knowledge:external:wiki',
      viaEdge: {
        edgeId: 'edge_2',
        fromNodeId: 'kn_incident_03',
        toNodeId: 'kn_runbook_01',
        seedNodeId: 'kn_runbook_01',
        relation: 'referenced_by',
        direction: 'incoming',
      },
    });
    const record = sampleTurnInjection({
      injectedNodes: [sampleSeedNode(), sampleOneHopNode(), incomingHopNode],
      nodeIds: ['kn_runbook_01', 'kn_rollback_02', 'kn_incident_03'],
      truncated: true,
      untrustedOrigins: ['knowledge:external:wiki'],
    });

    expect(formatViaEdgeBadge(sampleOneHopNode().viaEdge!)).toBe('1-hop → depends_on');
    expect(formatViaEdgeBadge(incomingHopNode.viaEdge!)).toBe('1-hop ← referenced_by');

    // Structured records must suppress prose regex scraping
    const resolved = resolveTurnProvenance({
      turnInjection: record,
      content: 'Prose mentioning mem_scraped_noise_999 should be ignored when structured records exist.',
    });
    expect(resolved.mode).toBe('structured');
    expect(resolved.memories.map((m) => m.id)).toEqual(['mem_release_policy']);
    expect(resolved.nodes.map((n) => n.id)).toEqual(['kn_runbook_01', 'kn_rollback_02', 'kn_incident_03']);
    expect(resolved.fallbackMemoryIds).toEqual([]);
    expect(resolved.totalCount).toBe(4);

    // Collapsed view renders inline provenance chips + 1-hop edge badges
    const collapsedHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        turnInjection={record}
        content="Prose mentioning mem_scraped_noise_999"
        onNotify={noop}
      />,
    );
    expect(collapsedHtml).toContain('data-provenance-mode="structured"');
    expect(collapsedHtml).toContain('Provenance (1 mem · 3 knowledge)');
    expect(collapsedHtml).toContain('Release Health Policy');
    expect(collapsedHtml).toContain('mem_release_policy');
    expect(collapsedHtml).toContain('Deployment Runbook');
    expect(collapsedHtml).toContain('kn_runbook_01');
    expect(collapsedHtml).toContain('Rollback Checklist');
    expect(collapsedHtml).toContain('kn_rollback_02');
    expect(collapsedHtml).toContain('1-hop → depends_on');
    expect(collapsedHtml).toContain('1-hop ← referenced_by');
    expect(collapsedHtml).not.toContain('mem_scraped_noise_999');

    // Expanded view renders budget metadata, truncation/external warnings, and seed node attribution
    const expandedHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        turnInjection={record}
        content="Response using structured context."
        defaultOpen={true}
        onNotify={noop}
      />,
    );
    expect(expandedHtml).toContain('scope: both');
    expect(expandedHtml).toContain('~320/1500 tok');
    expect(expandedHtml).toContain('truncated');
    expect(expandedHtml).toContain('external: knowledge:external:wiki');
    expect(expandedHtml).toContain('project:proj_1/deployment-runbook');
    expect(expandedHtml).toContain('rev 3');
    expect(expandedHtml).toContain('via Deployment Runbook (kn_runbook_01)');
  });

  test('supports direct injectedMemories / injectedNodes props and knowledge-only turns', () => {
    const html = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        injectedNodes={[sampleSeedNode(), sampleOneHopNode()]}
        content="Knowledge-only answer"
        onNotify={noop}
      />,
    );
    expect(html).toContain('Knowledge provenance (2 nodes)');
    expect(html).toContain('Deployment Runbook');
    expect(html).toContain('kn_runbook_01');
    expect(html).toContain('1-hop → depends_on');
  });

  test('falls back seamlessly to legacy regex extraction when no structured records exist and honors honest-absence', () => {
    const legacyHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        content="Verified against mem_legacy_4242 and mem:legacy_7777."
        onNotify={noop}
      />,
    );
    expect(legacyHtml).toContain('data-provenance-mode="legacy"');
    expect(legacyHtml).toContain('Memory provenance (2 records)');

    // Empty structured injection record with plain text renders nothing (honest-absence)
    const emptyRecord = sampleTurnInjection({
      injectedIds: [],
      memoryIds: [],
      nodeIds: [],
      injectedMemories: [],
      injectedNodes: [],
    });
    const emptyHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        turnInjection={emptyRecord}
        content="Plain answer without memory citations."
        onNotify={noop}
      />,
    );
    expect(emptyHtml).toBe('');

    // Disabled chip always renders nothing even when structured provenance is present
    const disabledHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={false}
        turnInjection={sampleTurnInjection()}
        content="Answer with context."
        onNotify={noop}
      />,
    );
    expect(disabledHtml).toBe('');
  });

  test('fetchSessionTurnInjections returns records on success and degrades cleanly when RPC fails or mod-knowledge is disabled', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const expected = sampleTurnInjection();

    const okClient = {
      call: async <T,>(method: string, params?: unknown): Promise<T> => {
        calls.push({ method, params });
        return { sessionId: 'sess_1', injections: [expected] } as T;
      },
    };
    const fetched = await fetchSessionTurnInjections(okClient, 'sess_1', 32);
    expect(calls).toEqual([{ method: 'knowledge.turnInjections', params: { sessionId: 'sess_1', limit: 32 } }]);
    expect(fetched).toEqual([expected]);

    const failingClient = {
      call: async <T,>(_method: string, _params?: unknown): Promise<T> => {
        throw new Error('RPC method disabled: mod-knowledge inactive');
      },
    };
    expect(await fetchSessionTurnInjections(failingClient, 'sess_1')).toEqual([]);

    const malformedClient = {
      call: async <T,>(_method: string, _params?: unknown): Promise<T> => ({ sessionId: 'sess_1' }) as T,
    };
    expect(await fetchSessionTurnInjections(malformedClient, 'sess_1')).toEqual([]);
  });

  test('matchTurnInjectionForMessage matches strictly by turnId and sessionId without cross-turn leakage', () => {
    const rec1Older = sampleTurnInjection({ sessionId: 'sess_1', turnId: 'turn_1', estimatedTokens: 100 });
    const rec1Latest = sampleTurnInjection({ sessionId: 'sess_1', turnId: 'turn_1', estimatedTokens: 320 });
    const recOtherSession = sampleTurnInjection({ sessionId: 'sess_other', turnId: 'turn_2' });
    const all = [rec1Older, rec1Latest, recOtherSession];

    expect(matchTurnInjectionForMessage({ sessionId: 'sess_1', turnId: 'turn_1' }, all)).toBe(rec1Latest);
    expect(matchTurnInjectionForMessage({ sessionId: 'sess_1', turnId: 'turn_2' }, all)).toBeUndefined();
    expect(matchTurnInjectionForMessage({ sessionId: 'sess_1', turnId: undefined }, all)).toBeUndefined();
  });

  test('ChatView wires matched structured turn provenance into MemoryProvenanceChip while preserving legacy fallback', () => {
    const ls = new MemoryStorage();
    ls.setItem('gv_show_memory_provenance', '1');
    installMockWindow(ls);

    const session: SessionRecord = {
      id: 'sess_1',
      projectId: 'proj_1',
      title: 'Provenance Session',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1000,
      updatedAt: 2000,
    };

    const messages: MessageRecord[] = [
      {
        id: 'm_u1',
        sessionId: 'sess_1',
        turnId: 'turn_1',
        role: 'user',
        content: 'Walk me through deployment and rollback checks',
        deliveryState: 'sent',
        createdAt: 1001,
        updatedAt: 1001,
      },
      {
        id: 'm_a1',
        sessionId: 'sess_1',
        turnId: 'turn_1',
        role: 'assistant',
        content: 'Verify health checks first and prepare rollback triggers.',
        deliveryState: 'sent',
        createdAt: 1002,
        updatedAt: 1002,
      },
      {
        id: 'm_u2',
        sessionId: 'sess_1',
        turnId: 'turn_legacy',
        role: 'user',
        content: 'What legacy note applies?',
        deliveryState: 'sent',
        createdAt: 1003,
        updatedAt: 1003,
      },
      {
        id: 'm_a2',
        sessionId: 'sess_1',
        turnId: 'turn_legacy',
        role: 'assistant',
        content: 'Per mem_legacy_9001, keep backups for 30 days.',
        deliveryState: 'sent',
        createdAt: 1004,
        updatedAt: 1004,
      },
    ];

    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
      messagesBySession: { sess_1: messages },
    };

    const html = renderToStaticMarkup(
      <ChatView
        client={null}
        state={state}
        activeSession={session}
        activeCwd="/tmp/proj"
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 'sess_1'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
        turnInjectionsOverride={[sampleTurnInjection({ sessionId: 'sess_1', turnId: 'turn_1' })]}
      />,
    );

    // Turn 1 renders structured provenance with memory ID, knowledge node title/ID, and 1-hop graph edge badge
    expect(html).toContain('data-provenance-mode="structured"');
    expect(html).toContain('Release Health Policy');
    expect(html).toContain('mem_release_policy');
    expect(html).toContain('Deployment Runbook');
    expect(html).toContain('kn_runbook_01');
    expect(html).toContain('Rollback Checklist');
    expect(html).toContain('1-hop → depends_on');

    // Turn 2 without a daemon record gracefully falls back to regex-extracted legacy chip
    expect(html).toContain('data-provenance-mode="legacy"');
    expect(html).toContain('Memory provenance (1 record)');
  });
});
