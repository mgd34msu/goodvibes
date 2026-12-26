import { useState } from 'react';
import { GitPullRequest, Kanban, MessageSquare, Sparkles } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { errMsg, previewJson } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useForgeList, type ForgeList, type ReadForgePage } from '../lib/use-forge-list.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { Board } from './Board.tsx';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { SkillProposals } from './SkillProposals.tsx';

export type EcosystemOpsSection = 'kanban' | 'forges' | 'channels' | 'proposals';

export interface EcosystemOpsPanelProps {
  readonly client: GoodVibesClient | null;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'projects' | 'boardChanges' | 'skillProposalChanges'>;
  readonly activeProjectId?: string | undefined;
  readonly activeSessionId?: string | undefined;
  readonly initialSection?: EcosystemOpsSection | undefined;
  /** The screen around it says itself that the board is switched off. */
  readonly isBoardOff?: boolean | undefined;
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

export function EcosystemOpsPanel(props: EcosystemOpsPanelProps) {
  const { client, state, activeProjectId, activeSessionId, initialSection, isBoardOff = false, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [section, setSection] = useState<EcosystemOpsSection>(initialSection ?? 'kanban');
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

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

  /** Counts the hosts, so that nothing of the last one stays on the board. */
  const [host, setHost] = useState(0);
  const hostGuard = useHostEpoch(client, undefined, () => {
    setHost((count) => count + 1);
    setBusy(false);
    setResultTitle('');
    setResultJson('');
    setBbToken('');
    setBbWebhookSecret('');
    setAzPat('');
    setAzWebhookSecret('');
    setExtPrimarySecret('');
    setExtWebhookSecret('');
  });
  const shownHost = hostGuard.capture();
  const notify: EcosystemOpsPanelProps['onNotify'] = (msg, tone) => {
    if (hostGuard.isCurrent(shownHost)) onNotify(msg, tone);
  };
  const notifyError = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) notify(errMsg(err), 'error');
  };

  const disabled = !client || busy;

  const runRpc = async (label: string, fn: () => Promise<unknown>, okMsg?: string, onDone?: () => void): Promise<unknown> => {
    if (!client || busy) return undefined;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return undefined;
      setResultTitle(label);
      setResultJson(previewJson(res));
      onDone?.();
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

  const showForgeList = async <T,>(label: string, list: ForgeList<T>, readPage: ReadForgePage<T>): Promise<void> => {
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

  const loadBitbucketPrs = (): Promise<void> => showForgeList('bitbucket.prs.list', bbPrs, async (from, cursor) => {
    const res = await from.call<{ pullRequests?: readonly BitbucketRow[]; nextCursor?: string }>('bitbucket.prs.list', {
      workspace: bbWorkspace.trim(), repoSlug: bbRepoSlug.trim(), cursor, ...ofSession,
    });
    return { items: res.pullRequests ?? [], nextCursor: res.nextCursor };
  });

  const loadBitbucketIssues = (): Promise<void> => showForgeList('bitbucket.issues.list', bbIssues, async (from, cursor) => {
    const res = await from.call<{ issues?: readonly BitbucketRow[]; nextCursor?: string }>('bitbucket.issues.list', {
      workspace: bbWorkspace.trim(), repoSlug: bbRepoSlug.trim(), cursor, ...ofSession,
    });
    return { items: res.issues ?? [], nextCursor: res.nextCursor };
  });

  const loadAzurePrs = (): Promise<void> => showForgeList('azdo.prs.list', azPrs, async (from, cursor) => {
    const res = await from.call<{ pullRequests?: readonly AzurePullRequestRow[]; nextCursor?: string }>('azdo.prs.list', {
      organization: azOrg.trim(), project: azProject.trim(), repository: azRepo.trim(), cursor, ...ofSession,
    });
    return { items: res.pullRequests ?? [], nextCursor: res.nextCursor };
  });

  const loadAzureWorkItems = (): Promise<void> => showForgeList('azdo.workItems.list', azWorkItems, async (from, cursor) => {
    const res = await from.call<{ workItems?: readonly AzureWorkItemRow[]; nextCursor?: string }>('azdo.workItems.list', {
      organization: azOrg.trim(), project: azProject.trim(), cursor, ...ofSession,
    });
    return { items: res.workItems ?? [], nextCursor: res.nextCursor };
  });

  return (
    <div className="gv-dest-stack" data-testid="ecosystem-ops-panel">
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        {([
          ['kanban', 'Board', Kanban],
          ['forges', 'Bitbucket & Azure DevOps', GitPullRequest],
          ['channels', 'Matrix, Teams, Mattermost & IRC', MessageSquare],
          ['proposals', 'Proposed skills', Sparkles],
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

      {section === 'kanban' && !isBoardOff && (
        <Board
          key={host}
          client={client}
          call={callWithStepUp}
          state={state}
          activeProjectId={activeProjectId}
          activeSessionId={activeSessionId}
          onNotify={notify}
          onError={notifyError}
        />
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
                  const emptied = emptiedSince();
                  void runRpc(
                    'bitbucket.configure',
                    () => callWithStepUp('bitbucket.configure', {
                      ...(bbToken ? { token: bbToken } : {}),
                      ...(bbWebhookSecret ? { webhookSecret: bbWebhookSecret } : {}),
                    }),
                    'Saved Bitbucket credentials to vault',
                    () => {
                      setBbToken(emptied(bbToken));
                      setBbWebhookSecret(emptied(bbWebhookSecret));
                    },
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
                  const emptied = emptiedSince();
                  void runRpc(
                    'azdo.configure',
                    () => callWithStepUp('azdo.configure', {
                      ...(azPat ? { pat: azPat } : {}),
                      ...(azWebhookSecret ? { webhookSecret: azWebhookSecret } : {}),
                    }),
                    'Saved Azure DevOps credentials to vault',
                    () => {
                      setAzPat(emptied(azPat));
                      setAzWebhookSecret(emptied(azWebhookSecret));
                    },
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
                const emptied = emptiedSince();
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
                  () => {
                    setExtPrimarySecret(emptied(primary));
                    setExtWebhookSecret(emptied(webhook));
                  },
                );
              }}
            >
              Save Channel Credentials
            </button>
          </div>
        </div>
      )}

      {section === 'proposals' && (
        <SkillProposals client={client} call={callWithStepUp} state={state} onNotify={notify} onError={notifyError} />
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
