import { useState } from 'react';
import { Cloud, Globe, KeyRound, Lock, Play, RefreshCw, Shield, Square, Trash2, Wrench } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface CloudflareOperatorPanelProps {
  readonly client: GoodVibesClient | null;
  readonly accountId: string;
  readonly onChangeAccountId: (next: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

type CloudflareSubTab = 'control' | 'tunnels' | 'dns' | 'access' | 'workers';
type PolicyDecision = 'allow' | 'deny' | 'bypass';

/** What reaching this computer through Cloudflare takes. The Worker parts are named because they are on unless switched off. */
const REMOTE_ACCESS_COMPONENTS = {
  zeroTrustTunnel: true,
  zeroTrustAccess: true,
  dns: true,
  workers: false,
  queues: false,
};

const DEFAULT_DAEMON_SERVICE = 'http://127.0.0.1:4878';
const DEFAULT_APP_NAME = 'GoodVibes Daemon';
const DEFAULT_POLICY_NAME = 'Allow Owner';

function formatJsonPreview(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val);
  }
}

export function CloudflareOperatorPanel(props: CloudflareOperatorPanelProps) {
  const { client, accountId, onChangeAccountId, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [subTab, setSubTab] = useState<CloudflareSubTab>('control');
  const [busy, setBusy] = useState(false);
  const [outputTitle, setOutputTitle] = useState('');
  const [outputJson, setOutputJson] = useState('');

  // Control & Token fields
  const [zoneId, setZoneId] = useState('');
  const [zoneName, setZoneName] = useState('');
  const [tunnelName, setTunnelName] = useState('goodvibes-daemon');
  const [daemonHostname, setDaemonHostname] = useState('');
  const [daemonService, setDaemonService] = useState('');
  const [tokenName, setTokenName] = useState('goodvibes-ops');
  const [bootstrapToken, setBootstrapToken] = useState('');

  // Tunnels & Connector fields
  const [tunnelId, setTunnelId] = useState('');
  const [ingressHostname, setIngressHostname] = useState('');
  const [ingressService, setIngressService] = useState(DEFAULT_DAEMON_SERVICE);

  // DNS fields
  const [dnsType, setDnsType] = useState<'A' | 'AAAA' | 'CNAME' | 'TXT'>('CNAME');
  const [dnsName, setDnsName] = useState('');
  const [dnsContent, setDnsContent] = useState('');
  // null: not edited. A record that exists keeps its own; a new one is proxied.
  const [dnsProxied, setDnsProxied] = useState<boolean | null>(null);
  const [dnsRecordId, setDnsRecordId] = useState('');

  // Access Apps, Policies & JWT fields
  const [accessAppId, setAccessAppId] = useState('');
  // null: not edited. A new app or policy then gets the default; with an ID filled in, the one at Cloudflare keeps its own.
  const [accessAppName, setAccessAppName] = useState<string | null>(null);
  const [accessAppDomain, setAccessAppDomain] = useState('');
  const [policyId, setPolicyId] = useState('');
  const [policyName, setPolicyName] = useState<string | null>(null);
  const [policyDecision, setPolicyDecision] = useState<PolicyDecision | null>(null);
  const [policyEmail, setPolicyEmail] = useState('');
  const [accessJwt, setAccessJwt] = useState('');
  const [accessTeamDomain, setAccessTeamDomain] = useState('');
  const [accessAud, setAccessAud] = useState('');

  // Worker verification fields
  const [workerBaseUrl, setWorkerBaseUrl] = useState('');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setOutputTitle('');
    setOutputJson('');
    setBootstrapToken('');
    setAccessJwt('');
  });

  const runOp = async <T,>(
    label: string,
    fn: () => Promise<T>,
    successMsg?: string | ((result: T) => string),
  ): Promise<void> => {
    if (!client || busy) return;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return;
      setOutputTitle(label);
      setOutputJson(formatJsonPreview(res));
      if (successMsg) onNotify(typeof successMsg === 'string' ? successMsg : successMsg(res), 'success');
    } catch (err) {
      if (hostGuard.isCurrent(req) && !isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setOutputTitle(`${label} (error)`);
        setOutputJson(msg);
        onNotify(msg, 'error');
      }
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  const trimmedAccountId = accountId.trim();
  const trimmedZoneId = zoneId.trim();
  const trimmedTunnelId = tunnelId.trim();
  const trimmedAppId = accessAppId.trim();
  const trimmedPolicyId = policyId.trim();
  const dnsRecord = {
    zoneId: trimmedZoneId,
    type: dnsType,
    name: dnsName.trim(),
    content: dnsContent.trim(),
    ...(dnsType !== 'TXT' && dnsProxied !== null ? { proxied: dnsProxied } : {}),
  };
  const newAppName = (accessAppName ?? DEFAULT_APP_NAME).trim();
  const newPolicyName = (policyName ?? DEFAULT_POLICY_NAME).trim();
  const newPolicyEmail = policyEmail.trim();
  const appChanges = {
    ...(accessAppName?.trim() ? { name: accessAppName.trim() } : {}),
    ...(accessAppDomain.trim() ? { domain: accessAppDomain.trim() } : {}),
  };
  const policyChanges = {
    ...(policyName?.trim() ? { name: policyName.trim() } : {}),
    ...(policyDecision ? { decision: policyDecision } : {}),
    ...(policyEmail.trim() ? { allowedEmail: policyEmail.trim() } : {}),
  };

  return (
    <div className="gv-dest-stack" data-testid="cloudflare-operator-panel">
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="gv-row">
          <Cloud size={15} />
          <strong>Cloudflare Control Plane &amp; Zero Trust</strong>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          {([
            ['control', 'Control & Tokens', Wrench],
            ['tunnels', 'Tunnels & Connector', Globe],
            ['dns', 'DNS Records', KeyRound],
            ['access', 'Zero Trust Access', Shield],
            ['workers', 'Workers & Verify', Lock],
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
      </div>

      <div className="gv-row-wrap" style={{ gap: 6 }}>
        <input
          className="gv-input"
          style={{ flex: 1, minWidth: 160 }}
          aria-label="Cloudflare Account ID"
          placeholder="Cloudflare Account ID"
          value={accountId}
          onChange={(e) => onChangeAccountId(e.target.value)}
        />
        <input
          className="gv-input"
          style={{ flex: 1, minWidth: 160 }}
          aria-label="Cloudflare Zone ID"
          placeholder="Cloudflare Zone ID"
          value={zoneId}
          onChange={(e) => setZoneId(e.target.value)}
        />
      </div>

      {subTab === 'control' && (
        <div className="gv-card">
          <strong>Provisioning, Credentials &amp; Operational Token</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => void runOp('cloudflare.status', () => callWithStepUp('cloudflare.status', {}))}
            >
              <RefreshCw size={12} /> Status
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.credentials.verify',
                () => callWithStepUp('cloudflare.credentials.verify', trimmedAccountId ? { accountId: trimmedAccountId } : {}),
                'Verified Cloudflare credentials',
              )}
            >
              Verify Credentials
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.resources.list',
                () => callWithStepUp('cloudflare.resources.list', {
                  ...(trimmedAccountId ? { accountId: trimmedAccountId } : {}),
                  ...(trimmedZoneId ? { zoneId: trimmedZoneId } : {}),
                  includeResources: true,
                }),
              )}
            >
              Discover Resources
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.token.requirements.get',
                () => callWithStepUp('cloudflare.token.requirements.get', {
                  components: REMOTE_ACCESS_COMPONENTS,
                  includeBootstrap: true,
                }),
              )}
            >
              Token Requirements
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Zone name (example.com)"
              value={zoneName}
              onChange={(e) => setZoneName(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Tunnel name (goodvibes-daemon)"
              value={tunnelName}
              onChange={(e) => setTunnelName(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Daemon hostname (gv.example.com)"
              value={daemonHostname}
              onChange={(e) => setDaemonHostname(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              aria-label="Address of GoodVibes on its computer"
              title="Address of GoodVibes on its computer. The hostname leads there."
              placeholder={DEFAULT_DAEMON_SERVICE}
              value={daemonService}
              onChange={(e) => setDaemonService(e.target.value)}
            />
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Operational token name"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
            />
            <input
              className="gv-input"
              type="password"
              style={{ flex: 1 }}
              placeholder="Bootstrap token (optional)"
              value={bootstrapToken}
              onChange={(e) => setBootstrapToken(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => {
                const tokenToSend = bootstrapToken.trim();
                setBootstrapToken('');
                void runOp(
                  'cloudflare.token.create',
                  () => callWithStepUp('cloudflare.token.create', {
                    ...(trimmedAccountId ? { accountId: trimmedAccountId } : {}),
                    ...(trimmedZoneId ? { zoneId: trimmedZoneId } : {}),
                    ...(zoneName.trim() ? { zoneName: zoneName.trim() } : {}),
                    ...(tokenToSend ? { bootstrapToken: tokenToSend } : {}),
                    ...(tokenName.trim() ? { tokenName: tokenName.trim() } : {}),
                    components: REMOTE_ACCESS_COMPONENTS,
                    persistConfig: true,
                    storeApiToken: true,
                  }),
                  'Created narrow-scoped Cloudflare operational token',
                );
              }}
            >
              Mint Operational Token
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.provision',
                async () => {
                  // Left empty, the address of an earlier set-up stays.
                  const tunnelServiceUrl = daemonService.trim()
                    || ((await callWithStepUp<{ config?: { daemonBaseUrl?: string } }>('cloudflare.status', {}))?.config?.daemonBaseUrl
                      ? ''
                      : DEFAULT_DAEMON_SERVICE);
                  return callWithStepUp('cloudflare.provision', {
                    ...(trimmedAccountId ? { accountId: trimmedAccountId } : {}),
                    ...(trimmedZoneId ? { zoneId: trimmedZoneId } : {}),
                    ...(zoneName.trim() ? { zoneName: zoneName.trim() } : {}),
                    ...(tunnelName.trim() ? { tunnelName: tunnelName.trim() } : {}),
                    ...(daemonHostname.trim() ? { daemonHostname: daemonHostname.trim() } : {}),
                    ...(tunnelServiceUrl ? { tunnelServiceUrl } : {}),
                    components: REMOTE_ACCESS_COMPONENTS,
                    startConnector: true,
                    persistConfig: true,
                  });
                },
                'Provisioned Cloudflare stack',
              )}
            >
              Provision Stack
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.disable',
                () => callWithStepUp('cloudflare.disable', {
                  ...(trimmedAccountId ? { accountId: trimmedAccountId } : {}),
                  persistConfig: true,
                }),
                'Disabled Cloudflare connector',
              )}
            >
              Disable Cloudflare
            </button>
          </div>
        </div>
      )}

      {subTab === 'tunnels' && (
        <div className="gv-card">
          <strong>Tunnel Ingress &amp; Managed <code>cloudflared</code> Connector</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Tunnel ID"
              value={tunnelId}
              onChange={(e) => setTunnelId(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId || !trimmedTunnelId}
              onClick={() => void runOp(
                'cloudflare.tunnels.config.get',
                () => callWithStepUp('cloudflare.tunnels.config.get', {
                  accountId: trimmedAccountId,
                  tunnelId: trimmedTunnelId,
                }),
              )}
            >
              Get Ingress Config
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy || !trimmedAccountId || !trimmedTunnelId}
              onClick={() => void runOp(
                'cloudflare.tunnels.delete',
                () => callWithStepUp('cloudflare.tunnels.delete', {
                  accountId: trimmedAccountId,
                  tunnelId: trimmedTunnelId,
                }),
                'Deleted Cloudflare tunnel',
              )}
            >
              <Trash2 size={12} /> Delete Tunnel
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Ingress hostname (gv.example.com)"
              value={ingressHostname}
              onChange={(e) => setIngressHostname(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Ingress service (http://127.0.0.1:4878)"
              value={ingressService}
              onChange={(e) => setIngressService(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy || !trimmedAccountId || !trimmedTunnelId || !ingressHostname.trim() || !ingressService.trim()}
              onClick={() => void runOp(
                'cloudflare.tunnels.config.update',
                () => callWithStepUp('cloudflare.tunnels.config.update', {
                  accountId: trimmedAccountId,
                  tunnelId: trimmedTunnelId,
                  rule: { hostname: ingressHostname.trim(), service: ingressService.trim() },
                }),
                `Pointed ${ingressHostname.trim()} at ${ingressService.trim()}`,
              )}
            >
              Update Ingress
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy}
              onClick={() => void runOp('cloudflare.connector.status', () => callWithStepUp('cloudflare.connector.status', {}))}
            >
              Connector Status
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.connector.start',
                () => callWithStepUp('cloudflare.connector.start', trimmedTunnelId ? { tunnelId: trimmedTunnelId } : {}),
                'Started cloudflared connector',
              )}
            >
              <Play size={12} /> Start Connector
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.connector.stop',
                () => callWithStepUp('cloudflare.connector.stop', {}),
                'Stopped cloudflared connector',
              )}
            >
              <Square size={12} /> Stop Connector
            </button>
          </div>
        </div>
      )}

      {subTab === 'dns' && (
        <div className="gv-card">
          <strong>Zone DNS Records</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedZoneId}
              onClick={() => void runOp('cloudflare.dns.list', () => callWithStepUp('cloudflare.dns.list', { zoneId: trimmedZoneId }))}
            >
              List DNS Records
            </button>
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <select
              aria-label="DNS record type"
              className="gv-select"
              value={dnsType}
              onChange={(e) => setDnsType(e.target.value as typeof dnsType)}
            >
              <option value="CNAME">CNAME</option>
              <option value="A">A</option>
              <option value="AAAA">AAAA</option>
              <option value="TXT">TXT</option>
            </select>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Record name (gv.example.com)"
              value={dnsName}
              onChange={(e) => setDnsName(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Target content"
              value={dnsContent}
              onChange={(e) => setDnsContent(e.target.value)}
            />
            {dnsType !== 'TXT' && (
              <select
                aria-label="DNS record proxy"
                className="gv-select"
                value={dnsProxied === null ? '' : dnsProxied ? 'on' : 'off'}
                onChange={(e) => setDnsProxied(e.target.value ? e.target.value === 'on' : null)}
              >
                <option value="">Proxy unchanged (new record: proxied)</option>
                <option value="on">Proxied</option>
                <option value="off">Not proxied</option>
              </select>
            )}
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy || !trimmedZoneId || !dnsName.trim() || !dnsContent.trim()}
              onClick={() => void runOp(
                'cloudflare.dns.upsert',
                () => callWithStepUp('cloudflare.dns.upsert', dnsRecord),
                'Upserted DNS record',
              )}
            >
              Upsert Record
            </button>
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="DNS Record ID to change or delete"
              value={dnsRecordId}
              onChange={(e) => setDnsRecordId(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              title="Gives this record the type, name and content above"
              disabled={!client || busy || !trimmedZoneId || !dnsRecordId.trim() || !dnsName.trim() || !dnsContent.trim()}
              onClick={() => void runOp(
                'cloudflare.dns.upsert',
                () => callWithStepUp('cloudflare.dns.upsert', { ...dnsRecord, recordId: dnsRecordId.trim() }),
                'Changed DNS record',
              )}
            >
              Change Record
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy || !trimmedZoneId || !dnsRecordId.trim()}
              onClick={() => void runOp(
                'cloudflare.dns.delete',
                () => callWithStepUp('cloudflare.dns.delete', {
                  zoneId: trimmedZoneId,
                  recordId: dnsRecordId.trim(),
                }),
                'Deleted DNS record',
              )}
            >
              <Trash2 size={12} /> Delete Record
            </button>
          </div>
        </div>
      )}

      {subTab === 'access' && (
        <div className="gv-card">
          <strong>Zero Trust Access Applications, Policies &amp; JWT Verification</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Access App ID"
              value={accessAppId}
              onChange={(e) => setAccessAppId(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder={trimmedAppId ? 'App Name (unchanged)' : 'App Name'}
              value={accessAppName ?? (trimmedAppId ? '' : DEFAULT_APP_NAME)}
              onChange={(e) => setAccessAppName(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder={trimmedAppId ? 'App Domain (unchanged)' : 'App Domain (gv.example.com)'}
              value={accessAppDomain}
              onChange={(e) => setAccessAppDomain(e.target.value)}
            />
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId}
              onClick={() => void runOp('cloudflare.access.apps.list', () => callWithStepUp('cloudflare.access.apps.list', {
                accountId: trimmedAccountId,
                ...(accessAppDomain.trim() ? { domain: accessAppDomain.trim() } : {}),
              }))}
            >
              List Apps
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy || !trimmedAccountId || !newAppName || !accessAppDomain.trim()}
              onClick={() => void runOp(
                'cloudflare.access.apps.create',
                () => callWithStepUp('cloudflare.access.apps.create', {
                  accountId: trimmedAccountId,
                  name: newAppName,
                  domain: accessAppDomain.trim(),
                  type: 'self_hosted',
                }),
                'Created Access app',
              )}
            >
              Create App
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId || Object.keys(appChanges).length === 0}
              onClick={() => void runOp(
                'cloudflare.access.apps.update',
                () => callWithStepUp('cloudflare.access.apps.update', {
                  accountId: trimmedAccountId,
                  appId: trimmedAppId,
                  ...appChanges,
                }),
                'Updated Access app',
              )}
            >
              Update App
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId}
              onClick={() => void runOp(
                'cloudflare.access.apps.delete',
                () => callWithStepUp('cloudflare.access.apps.delete', {
                  accountId: trimmedAccountId,
                  appId: trimmedAppId,
                }),
                'Deleted Access app',
              )}
            >
              Delete App
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Policy ID"
              value={policyId}
              onChange={(e) => setPolicyId(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder={trimmedPolicyId ? 'Policy Name (unchanged)' : 'Policy Name'}
              value={policyName ?? (trimmedPolicyId ? '' : DEFAULT_POLICY_NAME)}
              onChange={(e) => setPolicyName(e.target.value)}
            />
            <select
              aria-label="Policy decision"
              className="gv-select"
              value={policyDecision ?? (trimmedPolicyId ? '' : 'allow')}
              onChange={(e) => setPolicyDecision(e.target.value ? e.target.value as PolicyDecision : null)}
            >
              {trimmedPolicyId && <option value="">unchanged</option>}
              <option value="allow">allow</option>
              <option value="deny">deny</option>
              <option value="bypass">bypass</option>
            </select>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder={trimmedPolicyId ? 'Allowed email (unchanged)' : 'Allowed email (owner@example.com)'}
              value={policyEmail}
              onChange={(e) => setPolicyEmail(e.target.value)}
            />
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId}
              onClick={() => void runOp('cloudflare.access.policies.list', () => callWithStepUp('cloudflare.access.policies.list', {
                accountId: trimmedAccountId,
                appId: trimmedAppId,
              }))}
            >
              List Policies
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId || !newPolicyName || !newPolicyEmail}
              title={newPolicyEmail ? undefined : 'Enter the email this policy is for'}
              onClick={() => void runOp(
                'cloudflare.access.policies.create',
                () => callWithStepUp('cloudflare.access.policies.create', {
                  accountId: trimmedAccountId,
                  appId: trimmedAppId,
                  policy: {
                    name: newPolicyName,
                    decision: policyDecision ?? 'allow',
                    include: [{ email: { email: newPolicyEmail } }],
                  },
                }),
                'Created Access policy',
              )}
            >
              Create Policy
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId || !trimmedPolicyId || Object.keys(policyChanges).length === 0}
              onClick={() => void runOp(
                'cloudflare.access.policies.update',
                () => callWithStepUp('cloudflare.access.policies.update', {
                  accountId: trimmedAccountId,
                  appId: trimmedAppId,
                  policyId: trimmedPolicyId,
                  policy: policyChanges,
                }),
                'Updated Access policy',
              )}
            >
              Update Policy
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={!client || busy || !trimmedAccountId || !trimmedAppId || !policyId.trim()}
              onClick={() => void runOp(
                'cloudflare.access.policies.delete',
                () => callWithStepUp<{ readonly usedByOtherApps?: number }>('cloudflare.access.policies.delete', {
                  accountId: trimmedAccountId,
                  appId: trimmedAppId,
                  policyId: policyId.trim(),
                }),
                ({ usedByOtherApps }) => usedByOtherApps
                  ? `Took the policy out of this app. It still exists because other apps use it (${usedByOtherApps}).`
                  : 'Deleted Access policy',
              )}
            >
              Delete Policy
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              type="password"
              placeholder="Cf-Access-Jwt-Assertion JWT"
              value={accessJwt}
              onChange={(e) => setAccessJwt(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Team domain (team.cloudflareaccess.com)"
              value={accessTeamDomain}
              onChange={(e) => setAccessTeamDomain(e.target.value)}
            />
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Expected AUD (optional)"
              value={accessAud}
              onChange={(e) => setAccessAud(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !accessJwt.trim()}
              onClick={() => {
                const jwtToSend = accessJwt.trim();
                setAccessJwt('');
                void runOp(
                  'cloudflare.access.jwt.verify',
                  () => callWithStepUp('cloudflare.access.jwt.verify', {
                    jwt: jwtToSend,
                    ...(accessTeamDomain.trim() ? { teamDomain: accessTeamDomain.trim() } : {}),
                    ...(accessAud.trim() ? { expectedAud: accessAud.trim() } : {}),
                  }),
                  'Verified Cloudflare Access JWT',
                );
              }}
            >
              Verify JWT
            </button>
          </div>
        </div>
      )}

      {subTab === 'workers' && (
        <div className="gv-card">
          <strong>Cloudflare Workers &amp; End-to-End Verification</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!client || busy || !trimmedAccountId}
              onClick={() => void runOp('cloudflare.workers.list', () => callWithStepUp('cloudflare.workers.list', {
                accountId: trimmedAccountId,
              }))}
            >
              List Workers
            </button>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              placeholder="Worker base URL (https://worker.example.com)"
              value={workerBaseUrl}
              onChange={(e) => setWorkerBaseUrl(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!client || busy}
              onClick={() => void runOp(
                'cloudflare.worker.verify',
                () => callWithStepUp('cloudflare.worker.verify', {
                  ...(workerBaseUrl.trim() ? { workerBaseUrl: workerBaseUrl.trim() } : {}),
                  ...(accessJwt.trim() ? { accessJwt: accessJwt.trim() } : {}),
                  ...(accessTeamDomain.trim() ? { accessTeamDomain: accessTeamDomain.trim() } : {}),
                  ...(accessAud.trim() ? { accessAud: accessAud.trim() } : {}),
                }),
                'Verified Cloudflare worker / tunnel health',
              )}
            >
              Verify Worker &amp; Tunnel
            </button>
          </div>
        </div>
      )}

      {outputJson && (
        <div className="gv-card">
          <div className="gv-row-between">
            <strong className="gv-mono" style={{ fontSize: 12 }}>{outputTitle}</strong>
            <button type="button" className="gv-btn" onClick={() => { setOutputJson(''); setOutputTitle(''); }}>
              Clear
            </button>
          </div>
          <pre className="gv-code" style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>{outputJson}</pre>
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
