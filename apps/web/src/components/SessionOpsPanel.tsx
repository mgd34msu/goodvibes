import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, GitBranch, History, Layers, Link2, MessageSquare, Plus, Trash2, Users } from 'lucide-react';
import { describeLeftAlone, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeCopyText } from '../lib/safe-browser.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

const SessionTreeAndWorkspacesPanel = lazy(() =>
  import('./SessionTreeAndWorkspacesPanel.tsx').then((m) => ({ default: m.SessionTreeAndWorkspacesPanel })),
);

export interface SessionOpsPanelProps {
  readonly client: GoodVibesClient | null;
  readonly state?: ClientRuntimeState | undefined;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

/** A session with a long history takes a while over a slow line; the service gives up by itself. */
const HANDOFF_TIMEOUT_MS = 20 * 60_000;

type SessionOpsTab = 'session' | 'tree' | 'handoff' | 'share' | 'rooms';

function previewJson(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val);
  }
}

export function SessionOpsPanel(props: SessionOpsPanelProps) {
  const { client, state, activeSessionId, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [subTab, setSubTab] = useState<SessionOpsTab>('session');
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // Session compact / contextEdit / restoreCheckpoint
  const [compactMaxChars, setCompactMaxChars] = useState('32000');
  const [editOp, setEditOp] = useState<'omit' | 'rewrite'>('omit');
  const [editTargetMsgId, setEditTargetMsgId] = useState('');
  const [editReplacement, setEditReplacement] = useState('');
  const [editReason, setEditReason] = useState('');
  const [checkpointId, setCheckpointId] = useState('');

  // Handoff (v1 + chunked v2)
  const [handoffPeerId, setHandoffPeerId] = useState('');
  const [handoffTargetUrl, setHandoffTargetUrl] = useState('');
  const [handoffTargetBearerToken, setHandoffTargetBearerToken] = useState('');
  const [handoffIncludeGit, setHandoffIncludeGit] = useState(true);
  const [handoffPayloadJson, setHandoffPayloadJson] = useState('');
  const [useChunkedV2, setUseChunkedV2] = useState(false);

  // Guest Share Links
  const [shareAccess, setShareAccess] = useState<'view' | 'comment' | 'participate'>('view');
  const [shareTtlMinutes, setShareTtlMinutes] = useState('60');
  const [shareRevokeId, setShareRevokeId] = useState('');
  const [lastShareUrl, setLastShareUrl] = useState('');

  // Hosted Multi-Agent Rooms
  const [roomName, setRoomName] = useState('');
  const [roomId, setRoomId] = useState('');
  const [roomMessage, setRoomMessage] = useState('');
  const [roomAgentDriver, setRoomAgentDriver] = useState<DriverId>('native');
  const [roomAgentId, setRoomAgentId] = useState('');

  const hostGuard = useHostEpoch(client, activeSessionId, () => {
    setBusy(false);
    setResultTitle('');
    setResultJson('');
    setLastShareUrl('');
    setHandoffTargetBearerToken('');
  });

  const disabled = !client || busy;

  const activeStatus = state?.sessions.find((s) => s.id === activeSessionId)?.status;
  const [waitingHandoffTo, setWaitingHandoffTo] = useState<string>();
  const readWaitingHandoff = useCallback((): void => {
    if (!client || !activeSessionId) return setWaitingHandoffTo(undefined);
    client.call<{ value: Readonly<Record<string, { readonly to: string }>> | null }>('settings.get', { key: 'handoff.waiting' })
      .then(({ value }) => setWaitingHandoffTo(value?.[activeSessionId]?.to), () => setWaitingHandoffTo(undefined));
  }, [client, activeSessionId]);
  useEffect(readWaitingHandoff, [readWaitingHandoff, activeStatus, subTab]);

  const runRpc = async <T = unknown>(label: string, fn: () => Promise<T>, okMsg?: string | ((res: T) => string)): Promise<unknown> => {
    if (!client || busy) return undefined;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return undefined;
      setResultTitle(label);
      setResultJson(previewJson(res));
      if (okMsg) onNotify(typeof okMsg === 'string' ? okMsg : okMsg(res), 'success');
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

  const runChunkedReceiveHandoff = async (): Promise<unknown> => {
    if (!client) return null;
    const rawJson = handoffPayloadJson.trim();
    if (!rawJson) throw new Error('Enter a valid handoff bundle JSON payload first.');
    // Validate JSON syntax before initiating chunked transfer
    JSON.parse(rawJson);
    const bytes = new TextEncoder().encode(rawJson);
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      throw new Error(
        'Chunked handoff requires a secure context (HTTPS or localhost) to compute SHA-256 checksums; use standard non-chunked receive or connect over HTTPS.',
      );
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256Hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const CHUNK_SIZE = 192 * 1024;
    const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_SIZE));
    const initRes = await callWithStepUp<{ transferId?: string }>('session.handoff.init', {
      handoffId: `ho_${Date.now().toString(36)}`,
      totalBytes: Math.max(1, bytes.byteLength),
      totalChunks,
      sha256: sha256Hex,
    });
    const transferId = initRes?.transferId ?? '';
    if (!transferId) return initRes;
    for (let idx = 0; idx < totalChunks; idx += 1) {
      const slice = bytes.subarray(idx * CHUNK_SIZE, Math.min(bytes.byteLength, (idx + 1) * CHUNK_SIZE));
      let bin = '';
      for (let i = 0; i < slice.byteLength; i += 1) bin += String.fromCharCode(slice[i]!);
      await callWithStepUp('session.handoff.chunk', {
        transferId,
        index: idx,
        dataBase64: btoa(bin),
      });
    }
    return callWithStepUp('session.handoff.commit', { transferId, sha256: sha256Hex });
  };

  return (
    <div className="gv-dest-stack" data-testid="session-ops-panel">
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        {([
          ['session', 'Session Ops', Layers],
          ['tree', 'Tree & Repos', GitBranch],
          ['handoff', 'Handoff', ArrowRightLeft],
          ['share', 'Share Links', Link2],
          ['rooms', 'Rooms', Users],
        ] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            className={`gv-btn ${subTab === id ? 'gv-btn-accent' : ''}`}
            onClick={() => setSubTab(id)}
          >
            <Icon size={12} /> {label}
          </button>
        ))}
      </div>

      {subTab === 'session' && (
        <div className="gv-dest-stack">
          <div className="gv-card">
            <strong>Manual Compaction &amp; Checkpoint Restore</strong>
            <div className="gv-muted" style={{ fontSize: 11 }}>
              Active session: <code>{activeSessionId ?? 'none selected'}</code>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              <input
                className="gv-input"
                type="number"
                min={200}
                style={{ width: 130 }}
                aria-label="Max chars for compaction"
                value={compactMaxChars}
                onChange={(e) => setCompactMaxChars(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={disabled || !activeSessionId}
                onClick={() => void runRpc(
                  'session.compact',
                  () => callWithStepUp('session.compact', {
                    sessionId: activeSessionId!,
                    maxChars: Math.max(200, Number.parseInt(compactMaxChars, 10) || 32000),
                  }),
                  'Compacted session transcript',
                )}
              >
                Compact Session
              </button>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                placeholder="Checkpoint ID to restore"
                value={checkpointId}
                onChange={(e) => setCheckpointId(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn gv-btn-danger"
                disabled={disabled || !activeSessionId || !checkpointId.trim()}
                onClick={() => void runRpc(
                  'session.restoreCheckpoint',
                  () => callWithStepUp<{ leftAlone?: readonly string[] }>('session.restoreCheckpoint', {
                    sessionId: activeSessionId!,
                    checkpointId: checkpointId.trim(),
                  }),
                  (res) => ['Restored session checkpoint', describeLeftAlone(res?.leftAlone)].filter(Boolean).join('. '),
                )}
              >
                <History size={12} /> Restore Checkpoint
              </button>
            </div>
          </div>

          <div className="gv-card">
            <strong>Non-Destructive Context Edits</strong>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              <select
                aria-label="Context edit operation"
                className="gv-select"
                value={editOp}
                onChange={(e) => setEditOp(e.target.value as typeof editOp)}
              >
                <option value="omit">omit</option>
                <option value="rewrite">rewrite</option>
              </select>
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                placeholder="Target Message ID"
                value={editTargetMsgId}
                onChange={(e) => setEditTargetMsgId(e.target.value)}
              />
            </div>
            {editOp === 'rewrite' && (
              <textarea
                className="gv-input"
                rows={2}
                placeholder="Replacement content..."
                value={editReplacement}
                onChange={(e) => setEditReplacement(e.target.value)}
              />
            )}
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              <input
                className="gv-input"
                style={{ flex: 1 }}
                placeholder="Reason (optional)"
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || !activeSessionId}
                onClick={() => void runRpc('session.contextEdit (list)', () => callWithStepUp('session.contextEdit', {
                  sessionId: activeSessionId!,
                  action: 'list',
                }))}
              >
                List Edits
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={disabled || !activeSessionId || !editTargetMsgId.trim()}
                onClick={() => void runRpc(
                  'session.contextEdit (add)',
                  () => callWithStepUp('session.contextEdit', {
                    sessionId: activeSessionId!,
                    action: 'add',
                    operation: editOp,
                    targetMessageId: editTargetMsgId.trim(),
                    ...(editOp === 'rewrite' ? { replacementContent: editReplacement } : {}),
                    ...(editReason.trim() ? { reason: editReason.trim() } : {}),
                  }),
                  'Applied session context edit',
                )}
              >
                Apply Edit
              </button>
            </div>
          </div>
        </div>
      )}

      {subTab === 'tree' && (
        <Suspense fallback={<div className="gv-card gv-muted">Loading Session Tree &amp; Workspaces…</div>}>
          <SessionTreeAndWorkspacesPanel
            client={client}
            state={state}
            activeSessionId={activeSessionId}
            onNotify={onNotify}
          />
        </Suspense>
      )}

      {subTab === 'handoff' && (() => {
        const usingTargetUrl = !handoffPeerId.trim() && handoffTargetUrl.trim().length > 0;
        const missingTargetToken = usingTargetUrl && !handoffTargetBearerToken.trim();
        return (
        <div className="gv-dest-stack">
          <div className="gv-card">
            <strong>Send Thread Handoff to Peer Daemon</strong>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              <input
                className="gv-input"
                style={{ flex: 1 }}
                placeholder="Peer Link ID (recommended)"
                value={handoffPeerId}
                onChange={(e) => setHandoffPeerId(e.target.value)}
              />
              <input
                className="gv-input"
                style={{ flex: 1 }}
                placeholder="OR Target URL (https://...)"
                value={handoffTargetUrl}
                onChange={(e) => setHandoffTargetUrl(e.target.value)}
              />
            </div>
            {usingTargetUrl && (
              <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
                <input
                  type="password"
                  autoComplete="off"
                  className="gv-input"
                  style={{ flex: 1 }}
                  aria-label="Target Bearer Token"
                  placeholder="Target Bearer Token (required for Target URL)"
                  value={handoffTargetBearerToken}
                  onChange={(e) => setHandoffTargetBearerToken(e.target.value)}
                />
              </div>
            )}
            <div className="gv-row-wrap" style={{ gap: 12, marginTop: 6 }}>
              <label className="gv-row" style={{ gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={handoffIncludeGit}
                  onChange={(e) => setHandoffIncludeGit(e.target.checked)}
                />
                Include Git state
              </label>
            </div>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled || !activeSessionId || (!handoffPeerId.trim() && !handoffTargetUrl.trim()) || missingTargetToken}
              onClick={() => {
                const tokenSnapshot = handoffTargetBearerToken.trim();
                void runRpc(
                  'session.handoff',
                  async () => {
                    try {
                      return await callWithStepUp('session.handoff', {
                        sessionId: activeSessionId!,
                        ...(handoffPeerId.trim()
                          ? { peerId: handoffPeerId.trim() }
                          : { targetUrl: handoffTargetUrl.trim(), targetBearerToken: tokenSnapshot }),
                        includeDiff: handoffIncludeGit,
                        includeGit: handoffIncludeGit,
                        version: 2,
                      }, { timeoutMs: HANDOFF_TIMEOUT_MS });
                    } finally {
                      setHandoffTargetBearerToken('');
                      readWaitingHandoff();
                    }
                  },
                  (res) => (res && typeof res === 'object' && 'waiting' in res && res.waiting === true
                    ? 'The session moves as soon as the work in it is finished'
                    : 'Completed thread handoff'),
                );
              }}
            >
              <ArrowRightLeft size={12} /> Send Handoff
            </button>
            {waitingHandoffTo && (
              <div className="gv-row-wrap" style={{ gap: 8, marginTop: 6 }}>
                <span className="gv-muted">Moves to {waitingHandoffTo} as soon as the work in it is finished.</span>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={disabled}
                  onClick={() => void runRpc(
                    'session.handoff',
                    async () => {
                      const res = await callWithStepUp<{ ok?: boolean }>('session.handoff', { sessionId: activeSessionId!, stay: true });
                      readWaitingHandoff();
                      return res;
                    },
                    (res) => (res.ok ? 'The session stays here' : 'The session is moving already'),
                  )}
                >
                  Keep It Here
                </button>
              </div>
            )}
          </div>

          <div className="gv-card">
            <strong>Receive Handoff Bundle (JSON)</strong>
            <textarea
              className="gv-input gv-mono"
              rows={3}
              placeholder='{"sourceSessionId":"sess_1","title":"Handed Off","messages":[]}'
              value={handoffPayloadJson}
              onChange={(e) => setHandoffPayloadJson(e.target.value)}
            />
            <label className="gv-row" style={{ gap: 6, fontSize: 12 }}>
              <input type="checkbox" checked={useChunkedV2} onChange={(e) => setUseChunkedV2(e.target.checked)} />
              Use chunked v2 upload protocol (`init`/`chunk`/`commit`) for large bundles
            </label>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !handoffPayloadJson.trim()}
              onClick={() => void runRpc(
                useChunkedV2 ? 'session.handoff.init' : 'session.receiveHandoff',
                async () => {
                  if (useChunkedV2) return runChunkedReceiveHandoff();
                  const parsed = JSON.parse(handoffPayloadJson) as Record<string, unknown>;
                  return callWithStepUp('session.receiveHandoff', parsed);
                },
                'Imported handoff session bundle',
              )}
            >
              Receive Handoff
            </button>
          </div>
        </div>
        );
      })()}

      {subTab === 'share' && (
        <div className="gv-card">
          <strong>Guest Share Links</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <select
              aria-label="Guest share access level"
              className="gv-select"
              value={shareAccess}
              onChange={(e) => setShareAccess(e.target.value as typeof shareAccess)}
            >
              <option value="view">view</option>
              <option value="comment">comment</option>
              <option value="participate">participate</option>
            </select>
            <input
              className="gv-input"
              type="number"
              min={5}
              style={{ width: 100 }}
              aria-label="Share TTL minutes"
              value={shareTtlMinutes}
              onChange={(e) => setShareTtlMinutes(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled || !activeSessionId}
              onClick={async () => {
                const req = hostGuard.capture();
                let createdUrl = '';
                await runRpc(
                  'share.create',
                  async () => {
                    const created = await callWithStepUp<{
                      readonly ok?: boolean;
                      readonly link?: { readonly id?: string };
                      readonly token?: string;
                    }>('share.create', {
                      sessionId: activeSessionId!,
                      role: shareAccess,
                      ttlMs: Math.max(5, Number.parseInt(shareTtlMinutes, 10) || 60) * 60_000,
                    });
                    const token = typeof created?.token === 'string' ? created.token.trim() : '';
                    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
                    const shareUrl = token ? `${origin}/#/share/${encodeURIComponent(token)}` : '';
                    if (shareUrl && hostGuard.isCurrent(req)) {
                      setLastShareUrl(shareUrl);
                      createdUrl = shareUrl;
                    }
                    return shareUrl ? { ...created, shareUrl } : created;
                  },
                );
                if (!createdUrl) return;
                const isCopied = await safeCopyText(createdUrl);
                onNotify(
                  isCopied ? 'Share link created and copied' : 'Share link created. "Copy URL" copies it.',
                  'success',
                );
              }}
            >
              <Plus size={12} /> Create Share Link
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('share.list', () => client!.call('share.list', {
                ...(activeSessionId ? { sessionId: activeSessionId } : {}),
              }))}
            >
              List Shares
            </button>
          </div>
          {lastShareUrl && (
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }} data-testid="share-link-url-row">
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                readOnly
                aria-label="Guest share link URL"
                value={lastShareUrl}
              />
              <button
                type="button"
                className="gv-btn"
                onClick={() => {
                  void safeCopyText(lastShareUrl).then((isCopied) => {
                    onNotify(
                      isCopied ? 'Copied share link' : "This browser didn't copy the link. Select it and copy it by hand.",
                      isCopied ? 'success' : 'error',
                    );
                  });
                }}
              >
                Copy URL
              </button>
              <a
                className="gv-btn gv-btn-accent"
                href={lastShareUrl}
                target="_blank"
                rel="noreferrer"
              >
                Open
              </a>
            </div>
          )}
          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <input
              className="gv-input gv-mono"
              style={{ flex: 1 }}
              placeholder="Share ID to revoke"
              value={shareRevokeId}
              onChange={(e) => setShareRevokeId(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={disabled || !shareRevokeId.trim()}
              onClick={() => void runRpc(
                'share.revoke',
                () => callWithStepUp('share.revoke', { id: shareRevokeId.trim() }),
                'Revoked guest share link',
              )}
            >
              <Trash2 size={12} /> Revoke Share
            </button>
          </div>
        </div>
      )}

      {subTab === 'rooms' && (
        <div className="gv-card">
          <strong>Hosted Multi-Agent Rooms</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="New room title"
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled || !roomName.trim()}
              onClick={async () => {
                const req = hostGuard.capture();
                const res = await runRpc(
                  'rooms.create',
                  () => callWithStepUp<{ id?: string; room?: { id?: string } }>('rooms.create', { title: roomName.trim() }),
                  'Created hosted room',
                ) as { id?: string; room?: { id?: string } } | undefined;
                if (!hostGuard.isCurrent(req)) return;
                const createdId = res?.id ?? res?.room?.id;
                if (createdId) setRoomId(createdId);
              }}
            >
              <Plus size={12} /> Create Room
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('rooms.list', () => client!.call('rooms.list', {}))}
            >
              List Rooms
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <input
              className="gv-input gv-mono"
              style={{ flex: 1 }}
              placeholder="Room ID"
              value={roomId}
              onChange={(e) => setRoomId(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !roomId.trim()}
              onClick={() => void runRpc('rooms.get', () => client!.call('rooms.get', { roomId: roomId.trim() }))}
            >
              Inspect
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !roomId.trim()}
              onClick={() => void runRpc('rooms.join', () => callWithStepUp('rooms.join', { roomId: roomId.trim() }), 'Joined room')}
            >
              Join
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !roomId.trim()}
              onClick={() => void runRpc('rooms.leave', () => callWithStepUp('rooms.leave', { roomId: roomId.trim() }), 'Left room')}
            >
              Leave
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Message (mention @claude, @codex, @native)..."
              value={roomMessage}
              onChange={(e) => setRoomMessage(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled || !roomId.trim() || !roomMessage.trim()}
              onClick={() => void runRpc(
                'rooms.postMessage',
                () => callWithStepUp('rooms.postMessage', { roomId: roomId.trim(), content: roomMessage.trim() }),
                'Posted room message',
              )}
            >
              <MessageSquare size={12} /> Post
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <select
              aria-label="Room agent driver"
              className="gv-select"
              value={roomAgentDriver}
              onChange={(e) => setRoomAgentDriver(e.target.value as DriverId)}
            >
              {DRIVER_IDS.map((id) => (
                <option key={id} value={id}>{id}</option>
              ))}
            </select>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !roomId.trim()}
              onClick={() => void runRpc(
                'rooms.addAgent',
                () => callWithStepUp('rooms.addAgent', { roomId: roomId.trim(), driverId: roomAgentDriver }),
                `Added ${roomAgentDriver} to room`,
              )}
            >
              Add Agent
            </button>
            <input
              className="gv-input gv-mono"
              style={{ width: 120 }}
              placeholder="Agent ID"
              value={roomAgentId}
              onChange={(e) => setRoomAgentId(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={disabled || !roomId.trim() || !roomAgentId.trim()}
              onClick={() => void runRpc(
                'rooms.removeAgent',
                () => callWithStepUp('rooms.removeAgent', { roomId: roomId.trim(), participantId: roomAgentId.trim() }),
                'Removed agent from room',
              )}
            >
              Remove Agent
            </button>
          </div>
        </div>
      )}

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
