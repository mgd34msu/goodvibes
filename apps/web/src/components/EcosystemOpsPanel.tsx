import { useState } from 'react';
import { Kanban, MessageSquare, Sparkles } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg, failedLabel, previewJson } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { Board } from './Board.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { SkillProposals } from './SkillProposals.tsx';

export type EcosystemOpsSection = 'kanban' | 'channels' | 'proposals';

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
        setResultTitle(failedLabel(label, err));
        setResultJson(msg);
        onNotify(msg, 'error');
      }
      return undefined;
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  return (
    <div className="gv-dest-stack" data-testid="ecosystem-ops-panel">
      <div className="gv-row-wrap" style={{ gap: 6 }}>
        {([
          ['kanban', 'Board', Kanban],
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
