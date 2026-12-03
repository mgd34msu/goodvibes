// Proves: WebUI version lineage exposes all sibling versions for edited and regenerated turns and diffs them with an LCS alignment instead of an index zip.
// Red when: BranchChoice omits sibling versions or computeLineDiff shifts unchanged lines as removed and added after an insertion.

import { describe, expect, test } from 'bun:test';
import { buildLineage } from '../views/chat/lineage.ts';
import { computeLineDiff } from '../views/chat/BranchCompareDrawer.tsx';
import type { ChatMessage } from '../views/chat/types.ts';

describe('WebUI branch lineage and LCS version diff', () => {
  test('buildLineage exposes sibling versions on normal edits/regens and computeLineDiff uses LCS alignment', () => {
    const messages = [
      { id: 'u1', role: 'user', content: 'original prompt', createdAt: 100, supersededAt: 200, supersededReason: 'edit', forkId: 'f1' },
      { id: 'a1', role: 'assistant', content: 'old answer', inReplyTo: 'u1', createdAt: 110, supersededAt: 200, supersededReason: 'edit', forkId: 'f1' },
      { id: 'u2', role: 'user', content: 'edited prompt', revisionOf: 'u1', createdAt: 210 },
      { id: 'a2', role: 'assistant', content: 'first regen', inReplyTo: 'u2', createdAt: 220, supersededAt: 300, supersededReason: 'regenerate', forkId: 'f2' },
      { id: 'a3', role: 'assistant', content: 'second regen', inReplyTo: 'u2', createdAt: 310 },
    ] as unknown as ChatMessage[];
    const nodes = buildLineage(messages);
    const editedUserNode = nodes.find((n) => n.message.id === 'u2');
    const regenAssistantNode = nodes.find((n) => n.message.id === 'a3');

    expect(editedUserNode?.branches?.count).toBe(2);
    expect(editedUserNode?.branches?.versions?.map((m) => m.id)).toEqual(['u1', 'u2']);
    expect(regenAssistantNode?.branches?.count).toBe(2);
    expect(regenAssistantNode?.branches?.versions?.map((m) => m.id)).toEqual(['a2', 'a3']);

    // LCS alignment: inserting one line at the top keeps following identical lines as 'same'.
    const diff = computeLineDiff('alpha\nbeta\ngamma', 'header\nalpha\nbeta\ngamma');
    expect(diff).toEqual([
      { kind: 'added', text: 'header' },
      { kind: 'same', text: 'alpha' },
      { kind: 'same', text: 'beta' },
      { kind: 'same', text: 'gamma' },
    ]);
  });
});
