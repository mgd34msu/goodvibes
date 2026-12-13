import { useState } from 'react';
import { Package, Send } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';

interface KnowledgePacketItem {
  readonly id: string;
  readonly space: string;
  readonly slug: string;
  readonly title: string;
  readonly snippet: string;
  readonly estimatedTokens: number;
}

interface KnowledgePacketResponse {
  readonly items: readonly KnowledgePacketItem[];
  readonly estimatedTokens: number;
  readonly truncated: boolean;
  readonly totalCandidates: number;
  readonly droppedCount: number;
}

export function clampPacketBudgetTokens(raw: string, fallback = 2000): number {
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(128, Math.min(32000, Math.floor(n)));
}

export function KnowledgePacketPanel(props: {
  readonly client: GoodVibesClient | null;
  readonly onInsertPrompt: (text: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, onInsertPrompt, onNotify } = props;
  const [task, setTask] = useState('');
  const [budgetInput, setBudgetInput] = useState('2000');
  const [builtPacket, setBuiltPacket] = useState<{
    readonly response: KnowledgePacketResponse;
    readonly budgetUsed: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);

  const buildPacket = async (): Promise<void> => {
    if (!client) return;
    const cleanTask = task.trim() || 'overview';
    const budgetTokens = clampPacketBudgetTokens(budgetInput);
    setBudgetInput(String(budgetTokens));
    setLoading(true);
    try {
      const res = await client.call<KnowledgePacketResponse>('knowledge.packet', {
        task: cleanTask,
        budgetTokens,
      });
      setBuiltPacket({ response: res, budgetUsed: budgetTokens });
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="gv-card">
      <strong><Package size={14} /> Knowledge Packet Builder</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        Pack relevant knowledge nodes into a token-budgeted context packet with explicit truncation disclosure.
      </div>
      <div className="gv-row-wrap">
        <input
          className="gv-input"
          style={{ flex: 1, minWidth: 160 }}
          placeholder="Task or topic (e.g. auth architecture)..."
          value={task}
          onChange={(e) => setTask(e.target.value)}
        />
        <input
          className="gv-input"
          type="number"
          min={128}
          max={32000}
          step={256}
          style={{ width: 100 }}
          aria-label="Max token budget"
          value={budgetInput}
          onChange={(e) => setBudgetInput(e.target.value)}
          onBlur={() => setBudgetInput(String(clampPacketBudgetTokens(budgetInput)))}
        />
        <button type="button" className="gv-btn gv-btn-accent" disabled={loading} onClick={() => void buildPacket()}>
          {loading ? 'Packing…' : 'Build Packet'}
        </button>
      </div>

      {builtPacket && (
        <div className="gv-dest-stack">
          <div className="gv-row-between" style={{ fontSize: 12 }}>
            <div className="gv-row-wrap">
              <span className="gv-pill gv-pill-ok">{builtPacket.response.items.length}/{builtPacket.response.totalCandidates} nodes</span>
              <span className="gv-pill">~{builtPacket.response.estimatedTokens} / {builtPacket.budgetUsed} tokens</span>
              {builtPacket.response.truncated && (
                <span className="gv-pill gv-pill-warn">
                  Truncated ({builtPacket.response.droppedCount} candidate{builtPacket.response.droppedCount === 1 ? '' : 's'} omitted by budget)
                </span>
              )}
            </div>
            {builtPacket.response.items.length > 0 && (
              <button
                type="button"
                className="gv-btn"
                onClick={() => {
                  const assembled = builtPacket.response.items
                    .map((n) => `### ${n.title} (${n.space}/${n.slug})\n${n.snippet}`)
                    .join('\n\n');
                  onInsertPrompt(`Use this knowledge packet as context:\n\n${assembled}`);
                }}
              >
                <Send size={12} /> Insert in Chat
              </button>
            )}
          </div>
          {builtPacket.response.items.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>No matching knowledge nodes fit within this budget.</div>
          ) : (
            builtPacket.response.items.map((node) => (
              <div key={node.id} className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
                <div className="gv-row-between">
                  <strong>{node.title}</strong>
                  <span className="gv-pill">~{node.estimatedTokens} tok</span>
                </div>
                <div className="gv-muted" style={{ fontSize: 12 }}>{node.snippet.slice(0, 260)}</div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
