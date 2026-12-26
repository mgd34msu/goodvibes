import { useState } from 'react';
import { FolderGit2, GitBranch, PauseCircle, Plus, RefreshCw, Send, Sparkles, Trash2 } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { PROGRAM_NAMES } from '@goodvibes/contracts';
import { errMsg, previewJson } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { LongText } from './LongText.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface SessionTreeNodeView {
  readonly id: string;
  readonly parentId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly role?: string | undefined;
  readonly content?: string | undefined;
  readonly createdAt?: number | undefined;
}

export interface SessionTreeAndWorkspacesPanelProps {
  readonly client: GoodVibesClient | null;
  readonly state?: ClientRuntimeState | undefined;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function normalizeTreeNodes(res: unknown): SessionTreeNodeView[] {
  if (!res || typeof res !== 'object') return [];
  const rec = res as Record<string, unknown>;
  const raw = Array.isArray(rec['nodes'])
    ? rec['nodes']
    : Array.isArray(rec['messages'])
      ? rec['messages']
      : Array.isArray(rec['tree'])
        ? rec['tree']
        : [];
  const out: SessionTreeNodeView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const n = item as Record<string, unknown>;
    const msg = n['message'] && typeof n['message'] === 'object' && !Array.isArray(n['message'])
      ? (n['message'] as Record<string, unknown>)
      : null;
    const id = typeof msg?.['id'] === 'string'
      ? msg['id']
      : (typeof n['id'] === 'string' ? n['id'] : '');
    if (!id) continue;
    const role = typeof msg?.['role'] === 'string'
      ? msg['role']
      : (typeof n['role'] === 'string' ? n['role'] : undefined);
    const content = typeof msg?.['content'] === 'string'
      ? msg['content']
      : (typeof n['content'] === 'string' ? n['content'] : undefined);
    const createdAt = typeof msg?.['createdAt'] === 'number'
      ? msg['createdAt']
      : (typeof n['createdAt'] === 'number' ? n['createdAt'] : undefined);
    out.push({
      id,
      ...(typeof n['parentId'] === 'string' ? { parentId: n['parentId'] } : {}),
      ...(typeof n['branchId'] === 'string' ? { branchId: n['branchId'] } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
  }
  return out;
}

export function SessionTreeAndWorkspacesPanel(props: SessionTreeAndWorkspacesPanelProps) {
  const { client, state, activeSessionId, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // Multi-repo workspace attach
  const [attachPath, setAttachPath] = useState('');
  const [attachProjectId, setAttachProjectId] = useState('');
  const [attachReadOnly, setAttachReadOnly] = useState(false);

  // Conversation tree & branching
  const [treeNodes, setTreeNodes] = useState<SessionTreeNodeView[]>([]);
  const [targetLeafId, setTargetLeafId] = useState('');
  const [summaryBranchId, setSummaryBranchId] = useState('');

  // Durable turn signals
  const [signalName, setSignalName] = useState('');
  const [signalPayloadJson, setSignalPayloadJson] = useState('{}');
  const [signalIdempotencyKey, setSignalIdempotencyKey] = useState('');

  const hostGuard = useHostEpoch(client, activeSessionId, () => {
    setBusy(false);
    setResultTitle('');
    setResultJson('');
    setTreeNodes([]);
    setTargetLeafId('');
    setSummaryBranchId('');
  });

  const effectiveState = state ?? client?.getState();
  const activeSession = activeSessionId
    ? effectiveState?.sessions.find((s) => s.id === activeSessionId)
    : undefined;
  const workspaceRoots = activeSession?.workspaceRoots ?? [];
  // Another program decides for itself what it changes: the mark is only passed to it.
  const readOnlyTitle = activeSession && activeSession.driverId !== 'native'
    ? `Passed to ${PROGRAM_NAMES[activeSession.driverId]} as an instruction. ${PROGRAM_NAMES[activeSession.driverId].replace(/^the /, 'The ')} decides.`
    : undefined;
  const suspension = activeSessionId ? effectiveState?.suspendedBySession?.[activeSessionId] : undefined;
  const lastSignal = activeSessionId ? effectiveState?.lastSignalBySession?.[activeSessionId] : undefined;
  const checkpoints = activeSessionId ? (effectiveState?.checkpointsBySession[activeSessionId] ?? []) : [];
  const isSuspended = activeSession?.status === 'suspended' || Boolean(suspension);
  const disabled = !client || !activeSessionId || busy;

  const runRpc = async (label: string, fn: () => Promise<unknown>, okMsg?: string): Promise<unknown> => {
    if (!client || busy) return undefined;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return undefined;
      setResultTitle(label);
      setResultJson(previewJson(res));
      if (okMsg) onNotify(okMsg, 'success');
      return res;
    } catch (err) {
      if (hostGuard.isCurrent(req) && !isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setResultTitle(`${label} (error)`);
        setResultJson(msg);
        onNotify(msg, 'error');
      }
      return undefined;
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  const loadTree = async (): Promise<void> => {
    if (!client || !activeSessionId) return;
    const req = hostGuard.capture();
    const res = await runRpc('session.tree', () => client.call('session.tree', { sessionId: activeSessionId }));
    if (res !== undefined && hostGuard.isCurrent(req)) {
      setTreeNodes(normalizeTreeNodes(res));
    }
  };

  return (
    <div className="gv-dest-stack" data-testid="session-tree-and-workspaces-panel">
      {/* Multi-Repo Workspace Roots */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <strong><FolderGit2 size={13} /> Multi-Repo Workspaces ({workspaceRoots.length})</strong>
          {activeSession?.activeLeafId && (
            <span className="gv-pill gv-mono">leaf: {activeSession.activeLeafId.slice(0, 12)}</span>
          )}
        </div>
        {workspaceRoots.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            Single-workspace session. Attach additional repositories below for multi-repo read/write and atomic checkpoints.
          </div>
        ) : (
          <div className="gv-dest-stack" style={{ gap: 6 }}>
            {workspaceRoots.map((root) => (
              <div key={root.path} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                <div style={{ minWidth: 0 }}>
                  <code className="gv-mono">{root.path}</code>
                  <div className="gv-row-wrap" style={{ gap: 4, marginTop: 2 }}>
                    <span className="gv-pill">{root.role}</span>
                    {root.readOnly && <span className="gv-pill" title={readOnlyTitle}>read-only</span>}
                    {root.branchName && <span className="gv-pill">{root.branchName}</span>}
                    {root.projectId && <span className="gv-pill">{root.projectId}</span>}
                  </div>
                </div>
                {root.role !== 'primary' && (
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    disabled={disabled}
                    onClick={() => void runRpc(
                      'session.workspace.detach',
                      async () => {
                        const res = await callWithStepUp('session.workspace.detach', {
                          sessionId: activeSessionId!,
                          path: root.path,
                        });
                        await client!.loadSessionDetail?.(activeSessionId!).catch(() => {});
                        return res;
                      },
                      `Detached workspace ${root.path}`,
                    )}
                  >
                    <Trash2 size={12} /> Detach
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1 }}
            aria-label="Additional workspace path"
            placeholder="/path/to/repo"
            value={attachPath}
            onChange={(e) => setAttachPath(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ width: 130 }}
            placeholder="Project ID (opt)"
            value={attachProjectId}
            onChange={(e) => setAttachProjectId(e.target.value)}
          />
          <label className="gv-row" style={{ gap: 4, fontSize: 12 }} title={readOnlyTitle}>
            <input
              type="checkbox"
              checked={attachReadOnly}
              onChange={(e) => setAttachReadOnly(e.target.checked)}
            />
            Read-only
          </label>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || !attachPath.trim()}
            onClick={() => void runRpc(
              'session.workspace.attach',
              async () => {
                const res = await callWithStepUp('session.workspace.attach', {
                  sessionId: activeSessionId!,
                  path: attachPath.trim(),
                  ...(attachProjectId.trim() ? { projectId: attachProjectId.trim() } : {}),
                  ...(attachReadOnly ? { readOnly: true } : {}),
                });
                setAttachPath('');
                setAttachProjectId('');
                await client!.loadSessionDetail?.(activeSessionId!).catch(() => {});
                return res;
              },
              'Attached repository workspace to session',
            )}
          >
            <Plus size={12} /> Attach Repo
          </button>
        </div>

        {checkpoints.some((cp) => cp.groupId || cp.repoPath) && (
          <div style={{ marginTop: 8 }}>
            <div className="gv-muted" style={{ fontSize: 11, marginBottom: 4 }}>
              Multi-Repo Checkpoint Groups ({checkpoints.length})
            </div>
            <div className="gv-long-list" style={{ gap: 3, maxHeight: 200 }}>
              {checkpoints.map((cp) => (
                <div key={cp.id} className="gv-row-wrap" style={{ gap: 4, fontSize: 11 }}>
                  <code>{cp.commitSha.slice(0, 8)}</code>
                  <span>{cp.label}</span>
                  {cp.groupId && <span className="gv-pill">group:{cp.groupId.slice(0, 8)}</span>}
                  {cp.repoPath && <span className="gv-pill gv-mono">{cp.repoPath}</span>}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Non-Linear Conversation Tree */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <strong><GitBranch size={13} /> Conversation Tree &amp; Branches</strong>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void loadTree()}
          >
            <RefreshCw size={12} /> Load Tree
          </button>
        </div>

        {treeNodes.length > 0 && (
          <div className="gv-dest-stack" style={{ maxHeight: 200, overflow: 'auto', gap: 4, marginBottom: 8 }}>
            {treeNodes.map((node) => {
              const isLeaf = activeSession?.activeLeafId === node.id;
              return (
                <div key={node.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                  <div style={{ minWidth: 0 }}>
                    <span className="gv-mono">{node.id.slice(0, 12)}</span>
                    {node.role && <span className="gv-pill" style={{ marginLeft: 4 }}>{node.role}</span>}
                    {node.branchId && <span className="gv-pill" style={{ marginLeft: 4 }}>{node.branchId}</span>}
                    {isLeaf && <span className="gv-pill gv-pill-accent" style={{ marginLeft: 4 }}>active leaf</span>}
                    {node.parentId && (
                      <span className="gv-muted" style={{ marginLeft: 4, fontSize: 11 }}>
                        ← {node.parentId.slice(0, 8)}
                      </span>
                    )}
                    {node.content && (
                      <div className="gv-muted" style={{ fontSize: 11, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                        <LongText text={node.content} chars={120} />
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={() => void runRpc(
                      'session.branch.switch',
                      async () => {
                        const res = await callWithStepUp('session.branch.switch', {
                          sessionId: activeSessionId!,
                          targetLeafId: node.id,
                        });
                        await client!.loadSessionDetail?.(activeSessionId!).catch(() => {});
                        return res;
                      },
                      `Switched branch to ${node.id.slice(0, 12)}`,
                    )}
                  >
                    Switch
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1 }}
            aria-label="Target leaf message ID"
            placeholder="Target leaf message ID"
            value={targetLeafId}
            onChange={(e) => setTargetLeafId(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || !targetLeafId.trim()}
            onClick={() => void runRpc(
              'session.branch.switch',
              async () => {
                const res = await callWithStepUp('session.branch.switch', {
                  sessionId: activeSessionId!,
                  targetLeafId: targetLeafId.trim(),
                });
                await client!.loadSessionDetail?.(activeSessionId!).catch(() => {});
                return res;
              },
              'Switched active conversation branch',
            )}
          >
            Switch Branch
          </button>
        </div>

        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1 }}
            aria-label="Branch ID to summarize"
            placeholder="Branch ID (optional; defaults to active branch)"
            value={summaryBranchId}
            onChange={(e) => setSummaryBranchId(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc(
              'session.branch.summarize',
              () => callWithStepUp('session.branch.summarize', {
                sessionId: activeSessionId!,
                ...(summaryBranchId.trim() ? { branchId: summaryBranchId.trim() } : {}),
                ...(targetLeafId.trim() ? { leafMessageId: targetLeafId.trim() } : {}),
              }),
              'Generated branch summary',
            )}
          >
            <Sparkles size={12} /> Summarize Branch
          </button>
        </div>
      </div>

      {/* Durable Turn Suspension & Manual Signal Delivery */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <strong><PauseCircle size={13} /> Durable Turn Suspension &amp; Signals</strong>
          <span
            className={`gv-pill ${isSuspended ? 'gv-pill-warn' : ''}`}
            data-testid="session-suspension-badge"
          >
            {isSuspended ? 'suspended' : (activeSession?.status ?? 'idle')}
          </span>
        </div>
        {suspension && (
          <div className="gv-banner-warn" style={{ fontSize: 12, marginBottom: 8 }}>
            <div><strong>Suspended:</strong> {suspension.reason}</div>
            <div className="gv-muted" style={{ fontSize: 11 }}>
              {suspension.signalName ? `Waiting for signal "${suspension.signalName}"` : ''}
              {suspension.wakeAt ? ` · wakeAt ${new Date(suspension.wakeAt).toISOString()}` : ''}
            </div>
          </div>
        )}
        {lastSignal && (
          <div className="gv-muted" style={{ fontSize: 11, marginBottom: 6 }}>
            Last signal delivered: <code>{lastSignal.signalName}</code> ({lastSignal.signalId})
          </div>
        )}
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            aria-label="Durable signal name"
            placeholder="Signal name (e.g. deploy_approved)"
            value={signalName}
            onChange={(e) => setSignalName(e.target.value)}
          />
          <input
            className="gv-input gv-mono"
            style={{ width: 150 }}
            placeholder="Idempotency key (opt)"
            value={signalIdempotencyKey}
            onChange={(e) => setSignalIdempotencyKey(e.target.value)}
          />
        </div>
        <textarea
          className="gv-input gv-mono"
          rows={2}
          style={{ marginTop: 6 }}
          aria-label="Signal payload JSON"
          placeholder='{"approved": true}'
          value={signalPayloadJson}
          onChange={(e) => setSignalPayloadJson(e.target.value)}
        />
        <div className="gv-row" style={{ marginTop: 6 }}>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || !signalName.trim()}
            onClick={() => void runRpc(
              'session.signal',
              async () => {
                let parsedPayload: unknown = {};
                const trimmed = signalPayloadJson.trim();
                if (trimmed) {
                  parsedPayload = JSON.parse(trimmed) as unknown;
                }
                return callWithStepUp('session.signal', {
                  sessionId: activeSessionId!,
                  signalName: signalName.trim(),
                  payload: parsedPayload,
                  ...(signalIdempotencyKey.trim() ? { idempotencyKey: signalIdempotencyKey.trim() } : {}),
                });
              },
              `Delivered signal "${signalName.trim()}"`,
            )}
          >
            <Send size={12} /> Send Signal
          </button>
        </div>
      </div>

      {resultJson && (
        <div className="gv-card">
          <div className="gv-row-between">
            <strong className="gv-mono" style={{ fontSize: 12 }}>{resultTitle}</strong>
            <button type="button" className="gv-btn" onClick={() => { setResultJson(''); setResultTitle(''); }}>
              Clear
            </button>
          </div>
          <pre className="gv-code" style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>{resultJson}</pre>
        </div>
      )}

      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
