// Proves: Branching a v3 DAG session preserves every abandoned branch, durable label, and v2 session migration without losing history.
// Red when: Navigating to an earlier tree node truncates sibling history, drops labels, or fails to migrate a v2 JSONL file into a parent-linked tree.
// Proves: Native thinking blocks and opaque signatures replay on their origin provider across restarts and are stripped on cross-provider handoffs.
// Red when: Anthropic thinking/redacted_thinking, OpenAI Responses encrypted reasoning, or Gemini tool thoughtSignatures are dropped, rejected by cache_control, or leaked to a foreign wire format.
// Proves: TypeScript codemode executes inside QuickJS-WASM with zero ambient host access while enforcing the real permission gate on every nested tool call.
// Red when: Guest code reaches host globals (process/Bun/require), fails to run TypeScript Promise.all against registered tools, or bypasses a permission refusal on a nested tool call.
// Proves: Programmable virtual models forbid recursive routing and owner-configured agents.modelPool rejects subagent models or efforts outside the pool.
// Red when: A virtual model routes into itself/another virtual model, drops branch route_state, or a subagent request outside agents.modelPool or its allowedEfforts is admitted.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { SessionManager } from '../platform/src/platform/sessions/manager.js';
import { SessionTree, type SessionTreeState } from '../platform/src/platform/sessions/session-tree.js';
import {
  fromAnthropicContent,
  fromGeminiParts,
  toAnthropicMessages,
  toGeminiContents,
} from '../platform/src/platform/providers/tool-formats.js';
import { buildResponsesInput } from '../platform/src/platform/providers/lm-studio-helpers.js';
import {
  createAnthropicSSEState,
  processAnthropicSSEEvent,
  assembleAnthropicContentBlocks,
} from '../platform/src/platform/providers/anthropic-sse-assembler.js';
import type { ProviderMessage } from '../platform/src/platform/providers/interface.js';
import { executeCodemodeScript } from '../platform/src/platform/tools/codemode/sandbox.js';
import { VirtualModelProvider, type VirtualModelRouteContext } from '../platform/src/platform/providers/virtual-models.js';
import {
  filterModelsByPool,
  formatModelPoolPromptBlock,
  summarizeModelPool,
  validateModelPoolSelection,
} from '../platform/src/platform/providers/model-pool.js';
import type { ModelDefinition } from '../platform/src/platform/providers/registry-types.js';
import type { ChatResponse, LLMProvider } from '../platform/src/platform/providers/interface.js';

describe('Wave 1.1: DAG session tree and v2 migration', () => {
  test('branching preserves abandoned sibling history, attaches summaries, persists labels, and migrates v2 sessions', () => {
    const conv = new ConversationManager();
    conv.addUserMessage('Build the parser');
    conv.addAssistantMessage('Created parser.ts', {
      toolCalls: [{ id: 'tc1', name: 'write', arguments: { path: 'src/parser.ts' } }],
    });
    conv.addToolResults([{ callId: 'tc1', success: true, output: 'ok' }]);
    conv.addUserMessage('Try recursive descent');
    conv.addAssistantMessage('Implemented recursive descent', {
      toolCalls: [{ id: 'tc2', name: 'edit', arguments: { path: 'src/recursive.ts' } }],
    });
    conv.addToolResults([{ callId: 'tc2', success: true, output: 'ok' }]);

    const treeBefore = conv.getTreeView();
    expect(treeBefore.length).toBeGreaterThanOrEqual(5);
    const branchPoint = treeBefore.find((n) => n.preview.includes('Created parser.ts'));
    expect(branchPoint).toBeDefined();

    expect(conv.setNodeLabel(branchPoint!.id, 'parser-baseline')).toBe(true);
    expect(conv.listNodeLabels().map(({ targetId, label }) => ({ targetId, label }))).toEqual([
      { targetId: branchPoint!.id, label: 'parser-baseline' },
    ]);

    const nav = conv.navigateToTreeNode(branchPoint!.id, { summarizeAbandoned: true });
    expect(nav.navigated).toBe(true);
    expect(nav.branchSummary).toBeDefined();
    expect(nav.branchSummary).toContain('src/recursive.ts');
    const snapBefore = conv.toJSON() as { messages: ReturnType<ConversationManager['getMessagesForLLM']>; tree: SessionTreeState };
    const summaryEntry = snapBefore.tree.entries.find((e) => e.type === 'branch_summary');
    expect(summaryEntry?.type === 'branch_summary' && Boolean(summaryEntry.modifiedFiles?.includes('src/recursive.ts'))).toBe(true);

    // Fork new sibling path without deleting the previous branch
    conv.addUserMessage('Try Pratt parser instead');
    conv.addAssistantMessage('Implemented Pratt parser');

    const treeAfter = conv.getTreeView();
    // Both sibling branches coexist in the DAG
    expect(treeAfter.some((n) => n.preview.includes('Implemented recursive descent'))).toBe(true);
    expect(treeAfter.some((n) => n.preview.includes('Implemented Pratt parser'))).toBe(true);
    // Active conversation contains the new branch + summary, not the abandoned assistant reply
    const activeMsgs = conv.getMessagesForLLM();
    expect(activeMsgs.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('Implemented Pratt parser'))).toBe(true);
    expect(activeMsgs.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('Implemented recursive descent'))).toBe(false);
    expect(activeMsgs.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[Branch summary from earlier path]'))).toBe(true);

    // Save to v3 JSONL and reload via SessionManager
    const dir = mkdtempSync(join(tmpdir(), 'gv-dag-test-'));
    try {
      const sm = new SessionManager(dir, { sessionsDir: dir });
      const snap = conv.toJSON() as { messages: ReturnType<ConversationManager['getMessagesForLLM']>; tree: SessionTreeState };
      sm.save(
        'dag-session',
        snap.messages,
        { title: 'DAG test', model: 'anthropic:claude-sonnet-4-6', provider: 'anthropic', timestamp: Date.now() },
        undefined,
        undefined,
        undefined,
        { tree: snap.tree },
      );
      const loaded = sm.load('dag-session');
      expect(loaded).not.toBeNull();
      expect(loaded!.meta.schemaVersion).toBe(3);
      expect(loaded!.tree?.entries.length).toBe(snap.tree.entries.length);

      // v2 linear migration loses zero messages or legacy branches
      const migrated = SessionTree.migrateFromV2(
        [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'world' },
        ],
        {
          currentBranch: 'main',
          branches: {
            main: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' }],
            alt: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'alternate' }],
          },
        },
      );
      expect(migrated.getMessages().length).toBe(2);
      expect(migrated.listLabels().some((l) => l.label === 'alt')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionTree preserves activeLeafId on label append, honors firstKeptEntryId and branch_summary, and preserves legacy-label/orphan subtrees in getTreeView', () => {
    // 1. append({ type: 'label' }) does not advance activeLeafId or orphan subsequent messages
    const tree = new SessionTree();
    const m1 = tree.appendMessage({ role: 'user', content: 'turn 1' });
    const lbl = tree.append({ type: 'label', targetId: m1.id, label: 'v1' });
    expect(tree.getActiveLeafId()).toBe(m1.id);
    expect(lbl.parentId).toBe(m1.id);
    const m2 = tree.appendMessage({ role: 'assistant', content: 'reply 1' });
    expect(m2.parentId).toBe(m1.id);
    expect(tree.getActiveLeafId()).toBe(m2.id);

    // 2. getMessages() honors firstKeptEntryId (replaying kept non-system pre-compaction messages without duplicating system messages)
    const compTree = new SessionTree();
    compTree.appendMessage({ role: 'system', content: 'sys prompt' });
    compTree.appendMessage({ role: 'user', content: 'dropped old turn' });
    const keptFirst = compTree.appendMessage({ role: 'user', content: 'kept pre-compaction question' });
    compTree.appendMessage({ role: 'assistant', content: 'kept pre-compaction answer' });
    compTree.append({
      type: 'compaction',
      summary: 'Compacted summary',
      firstKeptEntryId: keptFirst.id,
      tokensBefore: 1000,
    });
    compTree.appendMessage({ role: 'user', content: 'post-compaction question' });
    expect(compTree.getMessages().map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : ''}`)).toEqual([
      'system:sys prompt',
      'user:Compacted summary',
      'user:kept pre-compaction question',
      'assistant:kept pre-compaction answer',
      'user:post-compaction question',
    ]);

    // ConversationManager.replaceMessagesForLLM never duplicates pre-compaction messages
    const compConv = new ConversationManager();
    compConv.addUserMessage('old request');
    compConv.addAssistantMessage('old reply');
    compConv.replaceMessagesForLLM([
      { role: 'user', content: 'summary block' },
      { role: 'assistant', content: 'kept tail reply' },
    ]);
    expect(compConv.getSessionTree().getMessages().map((m) => m.content)).toEqual([
      'summary block',
      'kept tail reply',
    ]);

    // 3. getMessages() projects standalone branch_summary and avoids duplicating legacy v3 [branch_summary, message(branchSummary: true)] pairs
    const bsTree = new SessionTree();
    bsTree.appendMessage({ role: 'user', content: 'root' });
    bsTree.append({ type: 'branch_summary', fromId: 'ent_old', summary: 'Tried option A' });
    bsTree.appendMessage({ role: 'user', content: 'Try option B' });
    const bsMsgs = bsTree.getMessages();
    expect(bsMsgs).toHaveLength(3);
    expect(bsMsgs[1]).toEqual({
      role: 'user',
      content: '[Branch summary from earlier path]\nTried option A',
      branchSummary: true,
    });

    const legacyTree = new SessionTree({
      activeLeafId: 'm_after',
      entries: [
        { id: 'm_root', parentId: null, timestamp: 1, type: 'message', message: { role: 'user', content: 'root' } },
        { id: 'bs_1', parentId: 'm_root', timestamp: 2, type: 'branch_summary', fromId: 'old', summary: 'Legacy summary' },
        { id: 'm_bs', parentId: 'bs_1', timestamp: 3, type: 'message', message: { role: 'user', content: '[Branch summary from earlier path]\nLegacy summary', branchSummary: true } },
        { id: 'm_after', parentId: 'm_bs', timestamp: 4, type: 'message', message: { role: 'user', content: 'next' } },
      ],
    });
    expect(legacyTree.getMessages().map((m) => m.content)).toEqual([
      'root',
      '[Branch summary from earlier path]\nLegacy summary',
      'next',
    ]);

    // 4. getTreeView() recurses through legacy label nodes with children at the same depth AND emits orphaned branches at depth 0
    const viewTree = new SessionTree({
      activeLeafId: 'm_under_lbl',
      entries: [
        { id: 'm_a', parentId: null, timestamp: 1, type: 'message', message: { role: 'user', content: 'root msg' } },
        { id: 'lbl_legacy', parentId: 'm_a', timestamp: 2, type: 'label', targetId: 'm_a', label: 'pinned' },
        { id: 'm_under_lbl', parentId: 'lbl_legacy', timestamp: 3, type: 'message', message: { role: 'assistant', content: 'descendant under label' } },
        { id: 'm_orphan', parentId: 'missing_corrupt_line', timestamp: 4, type: 'message', message: { role: 'user', content: 'orphaned branch root' } },
        { id: 'm_orphan_child', parentId: 'm_orphan', timestamp: 5, type: 'message', message: { role: 'assistant', content: 'orphaned branch child' } },
      ],
    });
    const view = viewTree.getTreeView();
    expect(view.map((n) => ({ id: n.id, depth: n.depth }))).toEqual([
      { id: 'm_a', depth: 0 },
      { id: 'm_under_lbl', depth: 1 },
      { id: 'm_orphan', depth: 0 },
      { id: 'm_orphan_child', depth: 1 },
    ]);
    expect(view.find((n) => n.id === 'm_a')?.childCount).toBe(1);

    // 5. ConversationManager.undo() after navigateToTreeNode({ summarizeAbandoned: true }) preserves activeLeafId on A1
    const undoConv = new ConversationManager();
    undoConv.addUserMessage('U1');
    undoConv.addAssistantMessage('A1');
    undoConv.addUserMessage('U2');
    undoConv.addAssistantMessage('A2');
    const a1Node = undoConv.getTreeView().find((n) => n.preview === 'A1');
    expect(a1Node).toBeDefined();
    const navRes = undoConv.navigateToTreeNode(a1Node!.id, { summarizeAbandoned: true });
    expect(navRes.navigated).toBe(true);
    expect(undoConv.getMessagesForLLM()).toHaveLength(3);
    expect(undoConv.undo()).toBe(true);
    expect(undoConv.getSessionTree().getActiveLeafId()).toBe(a1Node!.id);
    expect(undoConv.getMessagesForLLM().map((m) => m.content)).toEqual(['U1', 'A1']);
    expect(undoConv.getSessionTree().getMessages().map((m) => m.content)).toEqual(['U1', 'A1']);

    // 6. Pre-Track-1 legacy compacted v3 SessionTree (firstKeptEntryId === comp.parentId + duplicated tail) does not duplicate messages
    const legacyCompacted = new SessionTree({
      activeLeafId: 'm_tail_dup',
      entries: [
        { id: 'm_old', parentId: null, timestamp: 1, type: 'message', message: { role: 'user', content: 'old turn' } },
        { id: 'm_last', parentId: 'm_old', timestamp: 2, type: 'message', message: { role: 'assistant', content: 'last before compaction' } },
        { id: 'comp_1', parentId: 'm_last', timestamp: 3, type: 'compaction', summary: 'Legacy summary', firstKeptEntryId: 'm_last', tokensBefore: 500 },
        { id: 'm_tail_1', parentId: 'comp_1', timestamp: 4, type: 'message', message: { role: 'user', content: 'kept earlier question' } },
        { id: 'm_tail_dup', parentId: 'm_tail_1', timestamp: 5, type: 'message', message: { role: 'assistant', content: 'last before compaction' } },
      ],
    });
    expect(legacyCompacted.getMessages().map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : ''}`)).toEqual([
      'user:Legacy summary',
      'user:kept earlier question',
      'assistant:last before compaction',
    ]);
  });
});

describe('Wave 1.2: Cross-provider thinking-block and signature replay', () => {
  test('replays native signed blocks on their origin provider and omits foreign opaque signatures', () => {
    // 1. Anthropic SSE -> ReasoningBlock -> Anthropic replay
    const sse = createAnthropicSSEState();
    processAnthropicSSEEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }, sse, undefined);
    processAnthropicSSEEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step 1' } }, sse, undefined);
    processAnthropicSSEEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_anth_123' } }, sse, undefined);
    processAnthropicSSEEvent({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'enc_redacted_999' } }, sse, undefined);
    processAnthropicSSEEvent({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Final answer' } }, sse, undefined);

    const assembled = assembleAnthropicContentBlocks(sse.toolBlocks, sse.responseText, 'anthropic', undefined, sse.thinkingBlocks);
    expect(assembled.reasoningBlocks).toEqual([
      { origin: 'anthropic', kind: 'thinking', thinking: 'step 1', signature: 'sig_anth_123' },
      { origin: 'anthropic', kind: 'redacted_thinking', data: 'enc_redacted_999' },
    ]);

    const fromWire = fromAnthropicContent([
      { type: 'thinking', thinking: 'step 1', signature: 'sig_anth_123' },
      { type: 'text', text: 'Final answer' },
    ]);
    expect(fromWire.reasoningBlocks.length).toBe(1);

    // 2. Gemini thought + tool thoughtSignature persisted in ReasoningBlocks survives reload (no ephemeral Map)
    const geminiParsed = fromGeminiParts([
      { thought: true, text: 'pondering', thoughtSignature: 'gem_thought_sig' },
      { functionCall: { name: 'read', args: { path: 'a.ts' } }, thoughtSignature: 'gem_call_sig_42' },
    ]);
    expect(geminiParsed.text).toBe('');
    expect(geminiParsed.toolCalls.length).toBe(1);
    const callId = geminiParsed.toolCalls[0]!.id;

    const mixedMessages: ProviderMessage[] = [
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: 'Anthropic turn',
        reasoningBlocks: assembled.reasoningBlocks,
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: geminiParsed.toolCalls,
        reasoningBlocks: geminiParsed.reasoningBlocks,
      },
      { role: 'tool', callId, name: 'read', content: 'file body' },
      {
        role: 'assistant',
        content: 'OpenAI turn',
        reasoningBlocks: [
          {
            origin: 'openai-responses',
            kind: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'checked invariants' }],
            encryptedContent: 'enc_oai_blob',
          },
        ],
      },
    ];

    // Anthropic wire: keeps ONLY Anthropic thinking/redacted_thinking blocks first; drops Gemini & OpenAI blocks
    const anthWire = toAnthropicMessages(mixedMessages);
    expect(anthWire[1]!.content[0]).toEqual({ type: 'thinking', thinking: 'step 1', signature: 'sig_anth_123' });
    expect(anthWire[1]!.content[1]).toEqual({ type: 'redacted_thinking', data: 'enc_redacted_999' });
    expect(anthWire.every((m) => !JSON.stringify(m).includes('enc_oai_blob') && !JSON.stringify(m).includes('gem_call_sig_42'))).toBe(true);

    // Gemini wire: replays persisted Gemini thought & call thoughtSignature with NO ephemeral signatureFor callback; drops Anthropic & OpenAI blocks
    const gemWire = toGeminiContents(mixedMessages);
    const gemJson = JSON.stringify(gemWire.contents);
    expect(gemJson).toContain('gem_thought_sig');
    expect(gemJson).toContain('gem_call_sig_42');
    expect(gemJson).not.toContain('sig_anth_123');
    expect(gemJson).not.toContain('enc_oai_blob');

    // OpenAI Responses wire: replays ONLY OpenAI reasoning item; drops Anthropic & Gemini blocks
    const oaiWire = buildResponsesInput(mixedMessages);
    const oaiJson = JSON.stringify(oaiWire);
    expect(oaiJson).toContain('enc_oai_blob');
    expect(oaiJson).not.toContain('sig_anth_123');
    expect(oaiJson).not.toContain('gem_call_sig_42');
  });
});

describe('Wave 1.3: TypeScript codemode QuickJS-WASM sandbox', () => {
  test('executes TypeScript with Promise.all, isolates host globals, persists branch store, and respects gated tool refusals', async () => {
    const store = new Map<string, unknown>();
    const invoked: string[] = [];

    const result = await executeCodemodeScript(
      `
      interface Item { name: string; count: number; }
      const hostLeak = {
        hasProcess: typeof (globalThis as Record<string, unknown>)['process'],
        hasBun: typeof (globalThis as Record<string, unknown>)['Bun'],
        hasRequire: typeof (globalThis as Record<string, unknown>)['require'],
        hasFetch: typeof (globalThis as Record<string, unknown>)['fetch'],
      };
      const [a, b] = await Promise.all([
        tools.read({ path: 'a.ts' }),
        tools.read({ path: 'b.ts' }),
      ]);
      let blockedErr = '';
      try {
        await tools.exec({ command: 'rm -rf /' });
      } catch (e) {
        blockedErr = String(e);
      }
      store('summary', { files: [a, b] });
      const item: Item = { name: 'ok', count: 2 };
      const matches = searchTools('read file');
      return { hostLeak, loaded: load('summary'), blockedErr, item, topTool: matches[0]?.name };
      `,
      {
        catalog: [
          { name: 'read', description: 'Read a file from disk', category: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
          { name: 'exec', description: 'Execute a shell command', category: 'execute', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
        ],
        async invokeTool(toolName, args) {
          invoked.push(`${toolName}:${String(args['path'] ?? args['command'] ?? '')}`);
          if (toolName === 'exec') {
            return { callId: 'c_deny', success: false, error: 'Permission denied by gate' };
          }
          return { callId: 'c_ok', success: true, output: `content(${String(args['path'])})` };
        },
        storeValue: (k, v) => { store.set(k, v); },
        loadValue: (k) => store.get(k),
        listStoreKeys: () => [...store.keys()],
      },
      { timeoutMs: 10_000, maxMemoryMb: 64, maxOutputTokens: 4000 },
    );

    expect(result.success).toBe(true);
    const parsed = JSON.parse(result.output) as {
      hostLeak: Record<string, string>;
      loaded: { files: string[] };
      blockedErr: string;
      topTool: string;
    };
    expect(parsed.hostLeak).toEqual({
      hasProcess: 'undefined',
      hasBun: 'undefined',
      hasRequire: 'undefined',
      hasFetch: 'undefined',
    });
    expect(parsed.loaded.files).toEqual(['content(a.ts)', 'content(b.ts)']);
    expect(parsed.blockedErr).toContain('Permission denied by gate');
    expect(parsed.topTool).toBe('read');
    expect(invoked).toEqual(['read:a.ts', 'read:b.ts', 'exec:rm -rf /']);
  });

  test('Worker-isolated codemode infinite loops do not freeze the host event loop and interrupt cleanly via AbortSignal and timeout with partial output', async () => {
    // 1. Synchronous tight loop: host event loop stays responsive and aborts via SharedArrayBuffer Atomics
    const ac = new AbortController();
    let hostTickedDuringSpin = false;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const syncSpinRes = await executeCodemodeScript(
        `
        console.log('before-sync-spin');
        await tools.enter_spin({});
        while (true) {}
        `,
        {
          catalog: [
            { name: 'enter_spin', description: 'Signals host that guest is about to spin', category: 'read', parameters: { type: 'object', properties: {} } },
          ],
          invokeTool: async () => {
            abortTimer = setTimeout(() => {
              hostTickedDuringSpin = true;
              ac.abort(new Error('operator cancelled tight loop'));
            }, 25);
            return { callId: 'spin-1', success: true, output: 'ok' };
          },
          storeValue: () => {},
          loadValue: () => undefined,
          listStoreKeys: () => [],
        },
        {
          timeoutMs: 10_000,
          maxMemoryMb: 64,
          maxOutputTokens: 2_000,
          executeOptions: { signal: ac.signal },
        },
      );

      expect(syncSpinRes.success).toBe(false);
      expect(hostTickedDuringSpin).toBe(true);
      expect(syncSpinRes.error).toMatch(/aborted/i);
      expect(syncSpinRes.output).toContain('before-sync-spin');
    } finally {
      if (abortTimer !== undefined) clearTimeout(abortTimer);
    }

    // 2. Async microtask infinite loop: interrupted cleanly by timeout with partial output preserved
    const asyncSpinRes = await executeCodemodeScript(
      `
      text('before-async-spin');
      while (true) {
        await null;
      }
      `,
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'x', success: true, output: '' }),
        storeValue: () => {},
        loadValue: () => undefined,
        listStoreKeys: () => [],
      },
      { timeoutMs: 2_000, maxMemoryMb: 64, maxOutputTokens: 2_000 },
    );
    expect(asyncSpinRes.success).toBe(false);
    expect(asyncSpinRes.error).toMatch(/timeout/i);
    expect(asyncSpinRes.output).toContain('before-async-spin');
  });
});

describe('Wave 1.4: Virtual models and owner-configured agents.modelPool', () => {
  test('virtual model routes with branch route_state and rejects recursion; modelPool enforces allowed models and efforts', async () => {
    let persistedState: Record<string, unknown> = {};
    const concreteModels: ModelDefinition[] = [
      {
        id: 'claude-sonnet-4-6',
        provider: 'anthropic',
        registryKey: 'anthropic:claude-sonnet-4-6',
        displayName: 'Claude Sonnet 4.6',
        description: 'Coding model',
        tier: 'standard',
        selectable: true,
        contextWindow: 200_000,
        capabilities: { toolCalling: true, codeEditing: true, multimodal: true, reasoning: true },
      },
      {
        id: 'gpt-5-mini',
        provider: 'openai',
        registryKey: 'openai:gpt-5-mini',
        displayName: 'GPT-5 Mini',
        description: 'Fast model',
        tier: 'standard',
        selectable: true,
        contextWindow: 128_000,
        capabilities: { toolCalling: true, codeEditing: true, multimodal: true, reasoning: true },
      },
    ];
    const mockProvider: LLMProvider = {
      name: 'anthropic',
      models: ['claude-sonnet-4-6'],
      async chat(): Promise<ChatResponse> {
        return { content: 'routed ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'completed' };
      },
    };

    const virtualProvider: VirtualModelProvider = new VirtualModelProvider('virtual', {
      resolveTarget: ({ provider, model }): { readonly provider: LLMProvider; readonly model: ModelDefinition } => {
        if (provider === 'virtual') return { provider: virtualProvider, model: concreteModels[0]! };
        return { provider: mockProvider, model: concreteModels.find((m) => m.id === model) ?? concreteModels[0]! };
      },
      listModels: () => concreteModels,
      readRouteState: () => persistedState,
      writeRouteState: (_id, state) => { persistedState = state; },
    });

    virtualProvider.addDefinition({
      id: 'adaptive',
      route: (ctx: VirtualModelRouteContext) => ({
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        routeState: { lastTurn: ctx.turnNumber },
      }),
    });
    virtualProvider.addDefinition({
      id: 'recursive-bad',
      route: () => ({ provider: 'virtual', model: 'adaptive' }),
    });

    const prepared = await virtualProvider.prepareRoute({
      modelId: 'adaptive',
      messages: [{ role: 'user', content: 'analyze' }],
    });
    expect(prepared.provider.name).toBe('anthropic');
    expect(prepared.model.id).toBe('claude-sonnet-4-6');
    expect(persistedState).toEqual({ lastTurn: 1 });

    await expect(
      virtualProvider.prepareRoute({ modelId: 'recursive-bad', messages: [{ role: 'user', content: 'loop' }] }),
    ).rejects.toThrow(/cannot route to another virtual model/i);

    // Owner-configured agents.modelPool enforcement
    const pool = {
      enabled: true,
      entries: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6', allowedEfforts: ['medium', 'high'], defaultEffort: 'medium', role: 'coding' },
        { provider: 'openai', model: 'gpt-5-mini', allowedEfforts: ['low', 'medium'], defaultEffort: 'low', role: 'triage' },
      ],
    };

    expect(validateModelPoolSelection(pool, { provider: 'anthropic', model: 'claude-sonnet-4-6', reasoningEffort: 'high' }).allowed).toBe(true);
    expect(validateModelPoolSelection(pool, { provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'high' }).allowed).toBe(false);
    expect(validateModelPoolSelection(pool, { provider: 'gemini', model: 'gemini-3-pro' }).allowed).toBe(false);

    const filtered = filterModelsByPool(concreteModels, pool);
    expect(filtered.map((m) => m.registryKey)).toEqual(['anthropic:claude-sonnet-4-6', 'openai:gpt-5-mini']);

    const summary = summarizeModelPool(pool, {
      getBenchmarks: (id) => (id === 'claude-sonnet-4-6' ? { swe: 0.78, terminal: 0.64 } : { swe: 0.55 }),
    });
    const promptBlock = formatModelPoolPromptBlock(summary);
    expect(promptBlock).toContain('anthropic:claude-sonnet-4-6');
    expect(promptBlock).toContain('SWE=78%');
    expect(promptBlock).toContain('efforts: medium|high');
  });
});
