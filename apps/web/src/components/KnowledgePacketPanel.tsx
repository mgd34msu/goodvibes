import { useRef, useState } from 'react';
import { MessageSquarePlus, Package } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useIsThere, useOnChange } from '../lib/use-on-change.ts';
import { ExpandableText } from './ExpandableText.tsx';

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
  readonly onPutInChat: (text: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, onPutInChat, onNotify } = props;
  const [task, setTask] = useState('');
  const [budgetInput, setBudgetInput] = useState('2000');
  const [builtPacket, setBuiltPacket] = useState<{
    readonly response: KnowledgePacketResponse;
    readonly budgetUsed: number;
    readonly about: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const reqGenRef = useRef(0);
  const mountedRef = useIsThere(() => { reqGenRef.current += 1; });

  useOnChange([client], () => {
    reqGenRef.current += 1;
    setBuiltPacket(null);
    setLoading(false);
  });

  const buildPacket = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqGen = ++reqGenRef.current;
    const about = task.trim();
    const budgetTokens = clampPacketBudgetTokens(budgetInput);
    setBudgetInput(String(budgetTokens));
    setLoading(true);
    try {
      const res = await reqClient.call<KnowledgePacketResponse>('knowledge.packet', { task: about, budgetTokens });
      if (!mountedRef.current || reqGenRef.current !== reqGen || activeClientRef.current !== reqClient) return;
      setBuiltPacket({ response: res, budgetUsed: budgetTokens, about });
    } catch (err) {
      if (mountedRef.current && reqGenRef.current === reqGen && activeClientRef.current === reqClient && !isStepUpCancelledError(err)) {
        onNotify(errMsg(err), 'error');
      }
    } finally {
      if (mountedRef.current && reqGenRef.current === reqGen && activeClientRef.current === reqClient) {
        setLoading(false);
      }
    }
  };

  return (
    <div className="gv-card">
      <strong><Package size={14} /> Knowledge for a Task</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        Collects the entries that fit a task, or the newest ones, to put into the chat. Not more than the number of tokens you set.
      </div>
      <div className="gv-row-wrap">
        <input
          className="gv-input"
          style={{ flex: 1, minWidth: 160 }}
          placeholder="What it is about"
          aria-label="What it is about"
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
          aria-label="Most tokens"
          value={budgetInput}
          onChange={(e) => setBudgetInput(e.target.value)}
          onBlur={() => setBudgetInput(String(clampPacketBudgetTokens(budgetInput)))}
        />
        <button type="button" className="gv-btn gv-btn-accent" disabled={loading} onClick={() => void buildPacket()}>
          {loading ? 'Collecting…' : 'Collect'}
        </button>
      </div>

      {builtPacket && (
        <div className="gv-dest-stack">
          {builtPacket.response.totalCandidates > 0 && <div className="gv-row-between" style={{ fontSize: 12 }}>
            <div className="gv-row-wrap">
              <span className="gv-pill gv-pill-ok">{builtPacket.response.items.length} of {builtPacket.response.totalCandidates} entries</span>
              <span className="gv-pill">About {builtPacket.response.estimatedTokens} of {builtPacket.budgetUsed} tokens</span>
              {builtPacket.response.droppedCount > 0 && (
                <span className="gv-pill gv-pill-warn">
                  {builtPacket.response.droppedCount} did not fit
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
                  onPutInChat(`Use these entries as context:\n\n${assembled}\n\n`);
                }}
              >
                <MessageSquarePlus size={12} /> Insert in Chat
              </button>
            )}
          </div>}
          {builtPacket.response.items.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              {builtPacket.response.totalCandidates > 0
                ? 'None of these entries fits into that many tokens.'
                : builtPacket.about ? 'No entry is about this.' : 'There is nothing to collect yet.'}
            </div>
          ) : (
            builtPacket.response.items.map((node) => (
              <div key={node.id} className="gv-card" style={{ background: 'var(--bg-canvas)' }}>
                <div className="gv-row-between">
                  <strong>{node.title}</strong>
                  <span className="gv-pill">About {node.estimatedTokens} tokens</span>
                </div>
                <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}><ExpandableText id={`packet ${node.id}`} text={node.snippet} chars={260} /></div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
