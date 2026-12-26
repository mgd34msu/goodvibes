import { useState } from 'react';
import {
  CheckCircle2,
  GitPullRequest,
  Kanban,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ReadListPage } from '@goodvibes/contracts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { errMsg, previewJson } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useForgeList, type ForgeList } from '../lib/use-forge-list.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';

export type EcosystemOpsSection = 'kanban' | 'forges' | 'channels' | 'proposals';

export interface KanbanCardView {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: 'backlog' | 'triage' | 'ready' | 'in_progress' | 'review' | 'done' | 'blocked';
  readonly version: number;
  readonly priority?: number | undefined;
  readonly wipGroup?: string | undefined;
  readonly leaseOwner?: string | null | undefined;
  readonly hasActiveLease?: boolean | undefined;
  readonly tainted?: boolean | undefined;
  readonly quarantined?: boolean | undefined;
}

export interface SkillProposalView {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly status: string;
  readonly sourceSessionId?: string | undefined;
  readonly exposed?: boolean | undefined;
  readonly sourceExposed?: boolean | undefined;
  readonly sourceTainted?: boolean | undefined;
  readonly requiresOwnerReview?: boolean | undefined;
  readonly createdAt?: number | undefined;
}

export interface EcosystemOpsPanelProps {
  readonly client: GoodVibesClient | null;
  readonly activeProjectId?: string | undefined;
  readonly activeSessionId?: string | undefined;
  readonly initialSection?: EcosystemOpsSection | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

/** A pull request or an issue at Bitbucket. */
interface BitbucketRow {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

interface AzurePullRequestRow {
  readonly pullRequestId: number;
  readonly title: string;
  readonly status: string;
  readonly url: string;
}

interface AzureWorkItemRow {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly workItemType: string;
  readonly url: string;
}

const rowId = (row: { readonly id: number }): number => row.id;
const pullRequestId = (row: AzurePullRequestRow): number => row.pullRequestId;

function ForgeRow(props: { readonly name: string; readonly title: string; readonly state: string; readonly url: string }) {
  return (
    <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(props.url)}>
      <span>{props.name} {props.title}</span>
      <span className="gv-pill">{props.state}</span>
    </button>
  );
}

/** A saved credential is only ever sent to the server saved with it. */
const EXTENDED_SERVERS = {
  matrix: { name: 'Matrix', field: 'matrixHomeserverUrl', example: 'Its server, https://matrix.example.com' },
  teams: { name: 'Microsoft Teams', field: 'teamsServiceUrl', example: 'Its server, https://smba.trafficmanager.net' },
  mattermost: { name: 'Mattermost', field: 'mattermostServerUrl', example: 'Its server, https://chat.example.com' },
  irc: { name: 'IRC', field: 'ircServerUrl', example: 'Its server, ircs://irc.example.com:6697' },
} as const;

const KANBAN_STATUSES = ['backlog', 'triage', 'ready', 'in_progress', 'review', 'done', 'blocked'] as const;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractRpcFailure(res: unknown): string | null {
  const rec = asRecord(res);
  if (!rec || rec['ok'] !== false) return null;
  if (typeof rec['message'] === 'string' && rec['message'].trim()) return rec['message'].trim();
  if (typeof rec['error'] === 'string' && rec['error'].trim()) return rec['error'].trim();
  if (typeof rec['code'] === 'string' && rec['code'].trim()) return rec['code'].trim();
  return 'Operation rejected by daemon';
}

function isKanbanCardView(val: unknown): val is KanbanCardView {
  const rec = asRecord(val);
  return (
    rec !== null
    && typeof rec['id'] === 'string'
    && typeof rec['projectId'] === 'string'
    && typeof rec['title'] === 'string'
    && typeof rec['status'] === 'string'
    && typeof rec['version'] === 'number'
  );
}

function extractKanbanCard(res: unknown): KanbanCardView | null {
  if (isKanbanCardView(res)) return res;
  const rec = asRecord(res);
  if (rec && isKanbanCardView(rec['card'])) return rec['card'];
  return null;
}

export function EcosystemOpsPanel(props: EcosystemOpsPanelProps) {
  const { client, activeProjectId, activeSessionId, initialSection, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [section, setSection] = useState<EcosystemOpsSection>(initialSection ?? 'kanban');
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // Kanban & Forge Triage state
  const [kanbanProjectId, setKanbanProjectId] = useState(activeProjectId ?? 'default');
  const [cards, setCards] = useState<KanbanCardView[]>([]);
  const [cardTitle, setCardTitle] = useState('');
  const [cardDesc, setCardDesc] = useState('');
  const [cardStatus, setCardStatus] = useState<(typeof KANBAN_STATUSES)[number]>('ready');
  const [workerId, setWorkerId] = useState('worker-ui');
  const [leaseTokensByCard, setLeaseTokensByCard] = useState<Record<string, string>>({});
  const [triageForge, setTriageForge] = useState<'github' | 'gitlab' | 'forgejo' | 'bitbucket' | 'azure-devops' | 'generic'>('github');
  const [triageKind, setTriageKind] = useState<'pr' | 'issue'>('pr');
  const [triageRepo, setTriageRepo] = useState('');
  const [triageNumber, setTriageNumber] = useState('1');
  const [triageTitle, setTriageTitle] = useState('');
  const [triageAuthor, setTriageAuthor] = useState('');
  const [triageBody, setTriageBody] = useState('');

  // Bitbucket & Azure DevOps state
  const [bbWorkspace, setBbWorkspace] = useState('');
  const [bbRepoSlug, setBbRepoSlug] = useState('');
  const [bbPrTitle, setBbPrTitle] = useState('');
  const [bbSourceBranch, setBbSourceBranch] = useState('');
  const [bbTargetBranch, setBbTargetBranch] = useState('main');
  const [bbToken, setBbToken] = useState('');
  const [bbWebhookSecret, setBbWebhookSecret] = useState('');
  const [azOrg, setAzOrg] = useState('');
  const [azProject, setAzProject] = useState('');
  const [azRepo, setAzRepo] = useState('');
  const [azPrTitle, setAzPrTitle] = useState('');
  const [azSourceBranch, setAzSourceBranch] = useState('');
  const [azTargetBranch, setAzTargetBranch] = useState('main');
  const [azPat, setAzPat] = useState('');
  const [azWebhookSecret, setAzWebhookSecret] = useState('');

  const bbPrs = useForgeList<BitbucketRow>(rowId, client);
  const bbIssues = useForgeList<BitbucketRow>(rowId, client);
  const azPrs = useForgeList<AzurePullRequestRow>(pullRequestId, client);
  const azWorkItems = useForgeList<AzureWorkItemRow>(rowId, client);

  // Extended channels state (`matrix`, `teams`, `mattermost`, `irc`)
  const [extAdapter, setExtAdapter] = useState<'matrix' | 'teams' | 'mattermost' | 'irc'>('matrix');
  const [extPrimarySecret, setExtPrimarySecret] = useState('');
  const [extWebhookSecret, setExtWebhookSecret] = useState('');
  const [extServer, setExtServer] = useState('');

  // Quarantined skill proposals state
  const [proposals, setProposals] = useState<SkillProposalView[]>([]);
  const [rejectReason, setRejectReason] = useState('');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setResultTitle('');
    setResultJson('');
    setCards([]);
    setLeaseTokensByCard({});
    setProposals([]);
    setBbToken('');
    setBbWebhookSecret('');
    setAzPat('');
    setAzWebhookSecret('');
    setExtPrimarySecret('');
    setExtWebhookSecret('');
  });

  const disabled = !client || busy;

  const runRpc = async (label: string, fn: () => Promise<unknown>, okMsg?: string): Promise<unknown> => {
    if (!client || busy) return undefined;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return undefined;
      const failureMsg = extractRpcFailure(res);
      if (failureMsg !== null) {
        setResultTitle(`${label} (failed)`);
        setResultJson(previewJson(res));
        onNotify(failureMsg, 'error');
        return res;
      }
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

  const showForgeList = async <T,>(label: string, list: ForgeList<T>, readPage: ReadListPage<T>): Promise<void> => {
    if (!client || busy) return;
    const req = hostGuard.capture();
    setBusy(true);
    setResultTitle('');
    setResultJson('');
    await list.load(readPage, (err) => {
      if (!hostGuard.isCurrent(req) || isStepUpCancelledError(err)) return;
      const msg = errMsg(err);
      setResultTitle(`${label} (error)`);
      setResultJson(msg);
      onNotify(msg, 'error');
    });
    if (hostGuard.isCurrent(req)) setBusy(false);
  };

  const ofSession = activeSessionId ? { sessionId: activeSessionId } : {};

  const loadBitbucketPrs = (): Promise<void> => showForgeList('bitbucket.prs.list', bbPrs, async (cursor) => {
    const res = await callWithStepUp<{ pullRequests?: readonly BitbucketRow[]; nextCursor?: string }>('bitbucket.prs.list', {
      workspace: bbWorkspace.trim(), repoSlug: bbRepoSlug.trim(), cursor, ...ofSession,
    });
    return { items: res.pullRequests ?? [], nextCursor: res.nextCursor };
  });

  const loadBitbucketIssues = (): Promise<void> => showForgeList('bitbucket.issues.list', bbIssues, async (cursor) => {
    const res = await callWithStepUp<{ issues?: readonly BitbucketRow[]; nextCursor?: string }>('bitbucket.issues.list', {
      workspace: bbWorkspace.trim(), repoSlug: bbRepoSlug.trim(), cursor, ...ofSession,
    });
    return { items: res.issues ?? [], nextCursor: res.nextCursor };
  });

  const loadAzurePrs = (): Promise<void> => showForgeList('azdo.prs.list', azPrs, async (cursor) => {
    const res = await callWithStepUp<{ pullRequests?: readonly AzurePullRequestRow[]; nextCursor?: string }>('azdo.prs.list', {
      organization: azOrg.trim(), project: azProject.trim(), repository: azRepo.trim(), cursor, ...ofSession,
    });
    return { items: res.pullRequests ?? [], nextCursor: res.nextCursor };
  });

  const loadAzureWorkItems = (): Promise<void> => showForgeList('azdo.workItems.list', azWorkItems, async (cursor) => {
    const res = await callWithStepUp<{ workItems?: readonly AzureWorkItemRow[]; nextCursor?: string }>('azdo.workItems.list', {
      organization: azOrg.trim(), project: azProject.trim(), cursor, ...ofSession,
    });
    return { items: res.workItems ?? [], nextCursor: res.nextCursor };
  });

  const applyCardUpdate = (
    cardId: string,
    res: unknown,
    fallbackPatch: (prev: KanbanCardView) => KanbanCardView,
  ): void => {
    const updated = extractKanbanCard(res);
    setCards((prev) => prev.map((item) => {
      if (item.id !== cardId) return item;
      return updated ?? fallbackPatch(item);
    }));
  };

  const loadCards = async (): Promise<void> => {
    const req = hostGuard.capture();
    const pid = kanbanProjectId.trim();
    const res = await runRpc('kanban.cards.list', () => client!.call<{ cards?: KanbanCardView[] }>('kanban.cards.list', {
      ...(pid ? { projectId: pid } : {}),
    })) as { cards?: KanbanCardView[] } | undefined;
    if (hostGuard.isCurrent(req) && res && Array.isArray(res.cards)) {
      setCards(res.cards);
    }
  };

  const loadProposals = async (): Promise<void> => {
    const req = hostGuard.capture();
    const res = await runRpc('skills.proposals.list', () => callWithStepUp<{ proposals?: SkillProposalView[] }>('skills.proposals.list', {
      status: 'proposed',
    })) as { proposals?: SkillProposalView[] } | undefined;
    if (hostGuard.isCurrent(req) && res && Array.isArray(res.proposals)) {
      setProposals(res.proposals);
    }
  };

  return (
    <div className="gv-dest-stack" data-testid="ecosystem-ops-panel">
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        {([
          ['kanban', 'Kanban & Triage', Kanban],
          ['forges', 'Bitbucket & AzDO', GitPullRequest],
          ['channels', 'Extended Channels', MessageSquare],
          ['proposals', 'Skill Proposals', Sparkles],
        ] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            className={`gv-btn ${section === id ? 'gv-btn-accent' : ''}`}
            onClick={() => setSection(id)}
          >
            <Icon size={12} /> {label}
          </button>
        ))}
      </div>

      {section === 'kanban' && (
        <div className="gv-dest-stack">
          <div className="gv-card">
            <div className="gv-row-between" style={{ marginBottom: 6 }}>
              <strong>SQLite CAS Kanban Board ({cards.length})</strong>
              <div className="gv-row" style={{ gap: 6 }}>
                <input
                  className="gv-input gv-mono"
                  style={{ width: 130 }}
                  aria-label="Kanban project ID"
                  placeholder="Project ID"
                  value={kanbanProjectId}
                  onChange={(e) => setKanbanProjectId(e.target.value)}
                />
                <input
                  className="gv-input gv-mono"
                  style={{ width: 120 }}
                  aria-label="Kanban worker ID"
                  placeholder="Worker ID"
                  value={workerId}
                  onChange={(e) => setWorkerId(e.target.value)}
                />
                <button type="button" className="gv-btn" disabled={disabled} onClick={() => void loadCards()}>
                  <RefreshCw size={12} /> Load Board
                </button>
              </div>
            </div>

            <div className="gv-row-wrap" style={{ gap: 6, marginBottom: 8 }}>
              <input
                className="gv-input"
                style={{ flex: 1 }}
                aria-label="New Kanban card title"
                placeholder="New card title"
                value={cardTitle}
                onChange={(e) => setCardTitle(e.target.value)}
              />
              <select
                aria-label="New Kanban card column"
                className="gv-select"
                value={cardStatus}
                onChange={(e) => setCardStatus(e.target.value as (typeof KANBAN_STATUSES)[number])}
              >
                {KANBAN_STATUSES.map((st) => (
                  <option key={st} value={st}>{st}</option>
                ))}
              </select>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={disabled || !cardTitle.trim() || !kanbanProjectId.trim()}
                onClick={async () => {
                  const req = hostGuard.capture();
                  const res = await runRpc(
                    'kanban.cards.create',
                    () => callWithStepUp('kanban.cards.create', {
                      projectId: kanbanProjectId.trim(),
                      title: cardTitle.trim(),
                      ...(cardDesc.trim() ? { description: cardDesc.trim() } : {}),
                      status: cardStatus,
                    }),
                    'Created Kanban card',
                  );
                  if (hostGuard.isCurrent(req) && res !== undefined && extractRpcFailure(res) === null) {
                    setCardTitle('');
                    setCardDesc('');
                    const created = extractKanbanCard(res);
                    if (created) {
                      setCards((prev) => (prev.some((c) => c.id === created.id)
                        ? prev.map((c) => (c.id === created.id ? created : c))
                        : [...prev, created]));
                    }
                  }
                }}
              >
                <Plus size={12} /> Create Card
              </button>
            </div>
            <input
              className="gv-input"
              style={{ marginBottom: 8 }}
              placeholder="Optional description"
              value={cardDesc}
              onChange={(e) => setCardDesc(e.target.value)}
            />

            {cards.map((card) => (
              <div key={card.id} className="gv-row-between" style={{ fontSize: 12, gap: 6, marginBottom: 6 }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{card.title}</strong>
                  <div className="gv-row-wrap" style={{ gap: 4, marginTop: 2 }}>
                    <span className="gv-pill">{card.status}</span>
                    <span className="gv-pill gv-mono">v{card.version}</span>
                    {(card.hasActiveLease || card.leaseOwner) && (
                      <span className="gv-pill">lease:{card.leaseOwner ?? 'active'}</span>
                    )}
                    {card.quarantined && <span className="gv-pill gv-pill-warn">quarantined</span>}
                    {card.tainted && <span className="gv-pill">tainted</span>}
                  </div>
                </div>
                <div className="gv-row-wrap" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={async () => {
                      const req = hostGuard.capture();
                      const nextStatus: KanbanCardView['status'] = card.status === 'review' ? 'done' : 'review';
                      const res = await runRpc(
                        'kanban.cards.move',
                        () => callWithStepUp('kanban.cards.move', {
                          cardId: card.id,
                          expectedVersion: card.version,
                          status: nextStatus,
                          ...(leaseTokensByCard[card.id] ? { leaseToken: leaseTokensByCard[card.id] } : {}),
                        }),
                        `Moved card "${card.title}"`,
                      );
                      if (hostGuard.isCurrent(req) && res !== undefined && extractRpcFailure(res) === null) {
                        if (card.status === 'in_progress') {
                          setLeaseTokensByCard((prev) => {
                            if (!(card.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[card.id];
                            return next;
                          });
                        }
                        applyCardUpdate(card.id, res, (prev) => ({
                          ...prev,
                          status: nextStatus,
                          ...(prev.status === 'in_progress'
                            ? { leaseOwner: null, hasActiveLease: false }
                            : {}),
                          version: prev.version + 1,
                        }));
                      }
                    }}
                  >
                    Move → {card.status === 'review' ? 'done' : 'review'}
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={async () => {
                      const req = hostGuard.capture();
                      const effectiveWorker = workerId.trim() || 'worker-ui';
                      const res = await runRpc(
                        'kanban.cards.claim',
                        () => callWithStepUp<{ readonly ok?: boolean | undefined; readonly leaseToken?: string | undefined; readonly card?: KanbanCardView | undefined }>('kanban.cards.claim', {
                          cardId: card.id,
                          workerId: effectiveWorker,
                          expectedVersion: card.version,
                          ...(leaseTokensByCard[card.id] ? { leaseToken: leaseTokensByCard[card.id] } : {}),
                        }),
                        `Claimed lease on "${card.title}"`,
                      ) as { readonly ok?: boolean | undefined; readonly leaseToken?: string | undefined; readonly card?: KanbanCardView | undefined } | undefined;
                      if (hostGuard.isCurrent(req) && res !== undefined && extractRpcFailure(res) === null) {
                        if (res.leaseToken) {
                          setLeaseTokensByCard((prev) => ({ ...prev, [card.id]: res.leaseToken! }));
                        }
                        applyCardUpdate(card.id, res, (prev) => ({
                          ...prev,
                          status: 'in_progress',
                          leaseOwner: effectiveWorker,
                          hasActiveLease: true,
                          version: prev.version + 1,
                        }));
                      }
                    }}
                  >
                    Claim
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={async () => {
                      const req = hostGuard.capture();
                      const released = await runRpc(
                        'kanban.cards.release',
                        () => callWithStepUp('kanban.cards.release', {
                          cardId: card.id,
                          ...(leaseTokensByCard[card.id] ? { leaseToken: leaseTokensByCard[card.id] } : { force: true }),
                          expectedVersion: card.version,
                          nextStatus: 'ready',
                        }),
                        `Released lease on "${card.title}"`,
                      );
                      if (released !== undefined && extractRpcFailure(released) === null && hostGuard.isCurrent(req)) {
                        setLeaseTokensByCard((prev) => {
                          if (!(card.id in prev)) return prev;
                          const next = { ...prev };
                          delete next[card.id];
                          return next;
                        });
                        applyCardUpdate(card.id, released, (prev) => ({
                          ...prev,
                          status: 'ready',
                          leaseOwner: null,
                          hasActiveLease: false,
                          version: prev.version + 1,
                        }));
                      }
                    }}
                  >
                    Release
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="gv-card">
            <strong>Inbound Forge Triage Ingest (Quarantine-Screened)</strong>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <select
                aria-label="Triage forge"
                className="gv-select"
                value={triageForge}
                onChange={(e) => setTriageForge(e.target.value as typeof triageForge)}
              >
                <option value="github">github</option>
                <option value="gitlab">gitlab</option>
                <option value="forgejo">forgejo</option>
                <option value="bitbucket">bitbucket</option>
                <option value="azure-devops">azure-devops</option>
                <option value="generic">generic</option>
              </select>
              <select
                aria-label="Triage item kind"
                className="gv-select"
                value={triageKind}
                onChange={(e) => setTriageKind(e.target.value as typeof triageKind)}
              >
                <option value="pr">PR</option>
                <option value="issue">Issue</option>
              </select>
              <input
                className="gv-input"
                style={{ flex: 1 }}
                placeholder="org/repo"
                value={triageRepo}
                onChange={(e) => setTriageRepo(e.target.value)}
              />
              <input
                className="gv-input"
                style={{ width: 80 }}
                placeholder="#"
                value={triageNumber}
                onChange={(e) => setTriageNumber(e.target.value)}
              />
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="gv-input"
                style={{ flex: 1 }}
                placeholder="PR / Issue title"
                value={triageTitle}
                onChange={(e) => setTriageTitle(e.target.value)}
              />
              <input
                className="gv-input"
                style={{ width: 140 }}
                placeholder="Author"
                value={triageAuthor}
                onChange={(e) => setTriageAuthor(e.target.value)}
              />
            </div>
            <textarea
              className="gv-input"
              rows={2}
              style={{ marginTop: 6 }}
              placeholder="Body text..."
              value={triageBody}
              onChange={(e) => setTriageBody(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              style={{ marginTop: 6 }}
              disabled={disabled || !triageRepo.trim() || !triageTitle.trim() || !triageAuthor.trim()}
              onClick={() => void runRpc(
                'kanban.triage.ingest',
                () => callWithStepUp('kanban.triage.ingest', {
                  projectId: kanbanProjectId.trim() || 'default',
                  forge: triageForge,
                  kind: triageKind,
                  repo: triageRepo.trim(),
                  number: triageNumber.trim() || '1',
                  title: triageTitle.trim(),
                  author: triageAuthor.trim(),
                  ...(triageBody.trim() ? { body: triageBody.trim() } : {}),
                  ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                }),
                'Ingested forge item into Kanban triage',
              )}
            >
              Ingest into Triage
            </button>
          </div>
        </div>
      )}

      {section === 'forges' && (
        <div className="gv-dest-stack">
          {/* Bitbucket Forge */}
          <div className="gv-card">
            <strong>Bitbucket Cloud / Server</strong>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input className="gv-input" placeholder="Workspace" value={bbWorkspace} onChange={(e) => setBbWorkspace(e.target.value)} />
              <input className="gv-input" placeholder="Repo slug" value={bbRepoSlug} onChange={(e) => setBbRepoSlug(e.target.value)} />
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || !bbWorkspace.trim() || !bbRepoSlug.trim()}
                onClick={() => void loadBitbucketPrs()}
              >
                List PRs
              </button>
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || !bbWorkspace.trim() || !bbRepoSlug.trim()}
                onClick={() => void loadBitbucketIssues()}
              >
                List Issues
              </button>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input className="gv-input" style={{ flex: 1 }} placeholder="PR Title" value={bbPrTitle} onChange={(e) => setBbPrTitle(e.target.value)} />
              <input className="gv-input" style={{ width: 120 }} placeholder="Source branch" value={bbSourceBranch} onChange={(e) => setBbSourceBranch(e.target.value)} />
              <input className="gv-input" style={{ width: 100 }} placeholder="Target" value={bbTargetBranch} onChange={(e) => setBbTargetBranch(e.target.value)} />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={disabled || !bbWorkspace.trim() || !bbRepoSlug.trim() || !bbPrTitle.trim() || !bbSourceBranch.trim()}
                onClick={() => void runRpc(
                  'bitbucket.prs.create',
                  () => callWithStepUp('bitbucket.prs.create', {
                    workspace: bbWorkspace.trim(),
                    repoSlug: bbRepoSlug.trim(),
                    title: bbPrTitle.trim(),
                    sourceBranch: bbSourceBranch.trim(),
                    targetBranch: bbTargetBranch.trim() || 'main',
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                  }),
                  'Created Bitbucket PR',
                )}
              >
                Create PR
              </button>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="gv-input"
                type="password"
                autoComplete="off"
                placeholder="Bitbucket API token"
                value={bbToken}
                onChange={(e) => setBbToken(e.target.value)}
              />
              <input
                className="gv-input"
                type="password"
                autoComplete="off"
                placeholder="Webhook secret (opt)"
                value={bbWebhookSecret}
                onChange={(e) => setBbWebhookSecret(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || (!bbToken && !bbWebhookSecret)}
                onClick={() => {
                  const tokenVal = bbToken;
                  const whVal = bbWebhookSecret;
                  setBbToken('');
                  setBbWebhookSecret('');
                  void runRpc(
                    'bitbucket.configure',
                    () => callWithStepUp('bitbucket.configure', {
                      ...(tokenVal ? { token: tokenVal } : {}),
                      ...(whVal ? { webhookSecret: whVal } : {}),
                    }),
                    'Saved Bitbucket credentials to vault',
                  );
                }}
              >
                Save Bitbucket Vault Config
              </button>
            </div>
            {bbPrs.isLoaded && <strong>Pull Requests ({forgeListCount(bbPrs)})</strong>}
            <ForgeListRows list={bbPrs} noun="pull requests">
              {(pr) => <ForgeRow name={`#${pr.id}`} title={pr.title} state={pr.state} url={pr.webUrl} />}
            </ForgeListRows>
            {bbIssues.isLoaded && <strong>Issues ({forgeListCount(bbIssues)})</strong>}
            <ForgeListRows list={bbIssues} noun="issues">
              {(issue) => <ForgeRow name={`#${issue.id}`} title={issue.title} state={issue.state} url={issue.webUrl} />}
            </ForgeListRows>
          </div>

          {/* Azure DevOps Forge */}
          <div className="gv-card">
            <strong>Azure DevOps</strong>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input className="gv-input" placeholder="Organization" value={azOrg} onChange={(e) => setAzOrg(e.target.value)} />
              <input className="gv-input" placeholder="Project" value={azProject} onChange={(e) => setAzProject(e.target.value)} />
              <input className="gv-input" placeholder="Repository" value={azRepo} onChange={(e) => setAzRepo(e.target.value)} />
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || !azOrg.trim() || !azProject.trim() || !azRepo.trim()}
                onClick={() => void loadAzurePrs()}
              >
                List PRs
              </button>
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || !azOrg.trim() || !azProject.trim()}
                onClick={() => void loadAzureWorkItems()}
              >
                List Work Items
              </button>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input className="gv-input" style={{ flex: 1 }} placeholder="PR Title" value={azPrTitle} onChange={(e) => setAzPrTitle(e.target.value)} />
              <input className="gv-input" style={{ width: 120 }} placeholder="Source branch" value={azSourceBranch} onChange={(e) => setAzSourceBranch(e.target.value)} />
              <input className="gv-input" style={{ width: 100 }} placeholder="Target" value={azTargetBranch} onChange={(e) => setAzTargetBranch(e.target.value)} />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={disabled || !azOrg.trim() || !azProject.trim() || !azRepo.trim() || !azPrTitle.trim() || !azSourceBranch.trim()}
                onClick={() => void runRpc(
                  'azdo.prs.create',
                  () => callWithStepUp('azdo.prs.create', {
                    organization: azOrg.trim(),
                    project: azProject.trim(),
                    repository: azRepo.trim(),
                    title: azPrTitle.trim(),
                    sourceBranch: azSourceBranch.trim(),
                    targetBranch: azTargetBranch.trim() || 'main',
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                  }),
                  'Created Azure DevOps PR',
                )}
              >
                Create PR
              </button>
            </div>
            <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="gv-input"
                type="password"
                autoComplete="off"
                placeholder="Azure DevOps PAT"
                value={azPat}
                onChange={(e) => setAzPat(e.target.value)}
              />
              <input
                className="gv-input"
                type="password"
                autoComplete="off"
                placeholder="Webhook secret (opt)"
                value={azWebhookSecret}
                onChange={(e) => setAzWebhookSecret(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn"
                disabled={disabled || (!azPat && !azWebhookSecret)}
                onClick={() => {
                  const patVal = azPat;
                  const whVal = azWebhookSecret;
                  setAzPat('');
                  setAzWebhookSecret('');
                  void runRpc(
                    'azdo.configure',
                    () => callWithStepUp('azdo.configure', {
                      ...(patVal ? { pat: patVal } : {}),
                      ...(whVal ? { webhookSecret: whVal } : {}),
                    }),
                    'Saved Azure DevOps credentials to vault',
                  );
                }}
              >
                Save AzDO Vault Config
              </button>
            </div>
            {azPrs.isLoaded && <strong>Pull Requests ({forgeListCount(azPrs)})</strong>}
            <ForgeListRows list={azPrs} noun="pull requests">
              {(pr) => <ForgeRow name={`!${pr.pullRequestId}`} title={pr.title} state={pr.status} url={pr.url} />}
            </ForgeListRows>
            {azWorkItems.isLoaded && <strong>Work Items ({forgeListCount(azWorkItems)})</strong>}
            <ForgeListRows list={azWorkItems} noun="work items">
              {(item) => <ForgeRow name={`${item.workItemType} ${item.id}`} title={item.title} state={item.state} url={item.url} />}
            </ForgeListRows>
          </div>
        </div>
      )}

      {section === 'channels' && (
        <div className="gv-card">
          <strong>Extended Channels Vault Configuration (Matrix, Teams, Mattermost, IRC)</strong>
          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
            <select
              aria-label="Extended channel adapter"
              className="gv-select"
              value={extAdapter}
              onChange={(e) => {
                setExtAdapter(e.target.value as typeof extAdapter);
                setExtServer('');
              }}
            >
              <option value="matrix">Matrix</option>
              <option value="teams">Microsoft Teams</option>
              <option value="mattermost">Mattermost</option>
              <option value="irc">IRC</option>
            </select>
            <input
              className="gv-input"
              type="password"
              autoComplete="off"
              style={{ flex: 1 }}
              aria-label="Extended channel primary credential"
              placeholder={
                extAdapter === 'matrix'
                  ? 'Matrix access token'
                  : extAdapter === 'teams'
                    ? 'Teams bot token'
                    : extAdapter === 'mattermost'
                      ? 'Mattermost token'
                      : 'IRC password'
              }
              value={extPrimarySecret}
              onChange={(e) => setExtPrimarySecret(e.target.value)}
            />
            <input
              className="gv-input"
              type="url"
              autoComplete="off"
              style={{ flex: 1, minWidth: 180 }}
              aria-label="Server the credential belongs to"
              placeholder={EXTENDED_SERVERS[extAdapter].example}
              value={extServer}
              onChange={(e) => setExtServer(e.target.value)}
            />
            {(extAdapter === 'teams' || extAdapter === 'mattermost') && (
              <input
                className="gv-input"
                type="password"
                autoComplete="off"
                style={{ flex: 1 }}
                aria-label="Extended channel webhook secret"
                placeholder="Webhook secret (optional)"
                value={extWebhookSecret}
                onChange={(e) => setExtWebhookSecret(e.target.value)}
              />
            )}
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled || (!extPrimarySecret && !extWebhookSecret && !extServer.trim())}
              onClick={() => {
                const primary = extPrimarySecret;
                const webhook = extWebhookSecret;
                const server = extServer.trim();
                setExtPrimarySecret('');
                setExtWebhookSecret('');
                const payload: Record<string, string> = {};
                if (server) payload[EXTENDED_SERVERS[extAdapter].field] = server;
                if (extAdapter === 'matrix' && primary) payload['matrixAccessToken'] = primary;
                if (extAdapter === 'teams') {
                  if (primary) payload['teamsBotToken'] = primary;
                  if (webhook) payload['teamsWebhookSecret'] = webhook;
                }
                if (extAdapter === 'mattermost') {
                  if (primary) payload['mattermostToken'] = primary;
                  if (webhook) payload['mattermostWebhookSecret'] = webhook;
                }
                if (extAdapter === 'irc' && primary) payload['ircPassword'] = primary;
                void runRpc(
                  'channels.extended.configure',
                  () => callWithStepUp('channels.extended.configure', payload),
                  `Saved for ${EXTENDED_SERVERS[extAdapter].name}`,
                );
              }}
            >
              Save Channel Credentials
            </button>
          </div>
        </div>
      )}

      {section === 'proposals' && (
        <div className="gv-card">
          <div className="gv-row-between" style={{ marginBottom: 6 }}>
            <strong>Quarantined Skill Proposals Review Queue ({proposals.length})</strong>
            <button type="button" className="gv-btn" disabled={disabled} onClick={() => void loadProposals()}>
              <RefreshCw size={12} /> Load Proposals
            </button>
          </div>
          <input
            className="gv-input"
            style={{ marginBottom: 8 }}
            placeholder="Optional rejection reason"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
          />
          {proposals.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              No quarantined skill proposals loaded. Auto-curated drafts never activate without explicit owner promotion.
            </div>
          ) : proposals.map((prop) => {
            const isExposed = Boolean(prop.sourceExposed || prop.exposed);
            const isTainted = Boolean(prop.sourceTainted);
            return (
              <div key={prop.id} className="gv-card" style={{ marginBottom: 6 }}>
                <div className="gv-row-between">
                  <div>
                    <strong>{prop.name}</strong> <span className="gv-pill">{prop.status}</span>
                    {isExposed && (
                      <span className="gv-pill gv-pill-warn" style={{ marginLeft: 4 }}>
                        <ShieldAlert size={11} style={{ verticalAlign: 'middle' }} /> exposed session
                      </span>
                    )}
                    {isTainted && (
                      <span className="gv-pill gv-pill-warn" style={{ marginLeft: 4 }}>
                        <ShieldAlert size={11} style={{ verticalAlign: 'middle' }} /> tainted source
                      </span>
                    )}
                    {prop.requiresOwnerReview && (
                      <span className="gv-pill" style={{ marginLeft: 4 }}>
                        owner review required
                      </span>
                    )}
                    {prop.sourceSessionId && (
                      <div className="gv-muted gv-mono" style={{ fontSize: 11 }}>
                        source: {prop.sourceSessionId}
                      </div>
                    )}
                    {prop.description && <div style={{ fontSize: 12, marginTop: 2 }}>{prop.description}</div>}
                  </div>
                </div>
                <div className="gv-row" style={{ gap: 6, marginTop: 6 }}>
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={disabled}
                    onClick={async () => {
                      const res = await runRpc(
                        'skills.promoteProposal',
                        () => callWithStepUp('skills.promoteProposal', {
                          proposalId: prop.id,
                          approveAndEnable: true,
                        }),
                        `Promoted skill proposal "${prop.name}"`,
                      );
                      if (res !== undefined && extractRpcFailure(res) === null) {
                        setProposals((prev) => prev.filter((item) => item.id !== prop.id));
                      }
                    }}
                  >
                    <CheckCircle2 size={12} /> Promote
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    disabled={disabled}
                    onClick={async () => {
                      const res = await runRpc(
                        'skills.rejectProposal',
                        () => callWithStepUp('skills.rejectProposal', {
                          proposalId: prop.id,
                          ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
                        }),
                        `Rejected skill proposal "${prop.name}"`,
                      );
                      if (res !== undefined && extractRpcFailure(res) === null) {
                        setProposals((prev) => prev.filter((item) => item.id !== prop.id));
                      }
                    }}
                  >
                    <XCircle size={12} /> Reject
                  </button>
                </div>
              </div>
            );
          })}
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
