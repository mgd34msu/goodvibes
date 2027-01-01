/** What the service says about Cloudflare, and how the app puts it into words. */
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import type { Act } from './use-action.ts';

/** What reaching this computer through Cloudflare takes. The Worker parts are named because they are on unless switched off. */
export const REMOTE_ACCESS_COMPONENTS = {
  zeroTrustTunnel: true,
  zeroTrustAccess: true,
  dns: true,
  workers: false,
  queues: false,
};

/** Where GoodVibes listens on its computer as long as nobody has set anything else. */
export const GOODVIBES_HERE = 'http://127.0.0.1:4878';

export interface Named {
  readonly id: string;
  readonly name: string;
}

export interface Connector {
  readonly state: 'not-configured' | 'not-installed' | 'starting' | 'connected' | 'failed' | 'stopped';
  readonly detail: string;
  /** While it starts: there is no connection to Cloudflare yet, or no longer, and it is tried again. */
  readonly isRetrying?: boolean | undefined;
}

/** `isMade` is false for what was there before. It stays when the rest is deleted. */
export interface DeployedThing {
  readonly kind: string;
  readonly id: string;
  readonly message: string;
  readonly isMade?: boolean | undefined;
}

export interface CloudflareStatus {
  readonly enabled: boolean;
  /** `operationalToken` is the key that GoodVibes has made for itself. */
  readonly configured: { readonly apiToken: boolean; readonly operationalToken: boolean; readonly tunnel: boolean };
  /** What Cloudflare calls that key. */
  readonly operationalTokenName?: string | undefined;
  readonly config: { readonly daemonHostname: string; readonly daemonBaseUrl: string; readonly tunnelName: string };
  readonly warnings: readonly string[];
  readonly deployed: readonly DeployedThing[];
  readonly tunnelConnector?: Connector | undefined;
}

const HOLDS_THINGS = new Set(['queue', 'dead-letter-queue', 'kv', 'kv-namespace', 'r2', 'r2-bucket', 'secrets-store']);

/** What "Switch off and delete" takes away. */
export const DELETE_EVERYTHING = {
  deleteTunnel: true, deleteDns: true, deleteAccess: true, deleteQueues: true, deleteKv: true, deleteR2: true, deleteSecretsStore: true,
};

export const made = (things: readonly DeployedThing[]): readonly DeployedThing[] => things.filter(({ isMade }) => isMade !== false);

/** Whether GoodVibes made queues or stores, which go with everything that is in them. */
export const hasStores = (things: readonly DeployedThing[]): boolean => made(things).some(({ kind }) => HOLDS_THINGS.has(kind));

interface Zone extends Named {
  readonly accountId?: string | undefined;
}

export interface CloudflarePlaces {
  readonly accounts: readonly Named[];
  readonly selectedAccount?: Named | undefined;
  readonly zones: readonly Zone[];
  readonly selectedZone?: Zone | undefined;
  readonly warnings: readonly string[];
}

export interface Step {
  readonly name: string;
  readonly status: 'ok' | 'skipped' | 'warning';
  readonly message?: string | undefined;
}

/** What every part of the screen works with. */
export interface CloudflarePart {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly act: Act;
  /** Something is being done, or there is no connection. */
  readonly isOff: boolean;
  /** Different each time it was set up or switched off and the tunnel opened or closed, which changes what the lists hold. */
  readonly changes: string;
}

export function tunnelLine({ enabled, config, tunnelConnector, configured }: CloudflareStatus): string {
  switch (tunnelConnector?.state) {
    case 'connected': return enabled && config.daemonHostname ? `GoodVibes can be reached at https://${config.daemonHostname}.` : 'The tunnel is open.';
    case 'starting': return tunnelConnector.isRetrying ? `GoodVibes can't be reached through Cloudflare now. ${tunnelConnector.detail}` : 'The tunnel is being opened…';
    case 'failed': return `The tunnel is not open. ${tunnelConnector.detail}`;
    case 'not-installed': return 'The tunnel is not open, because the program cloudflared is not installed on the computer of GoodVibes.';
    default: return configured.tunnel ? 'The tunnel is closed. GoodVibes can\'t be reached through Cloudflare.' : 'Nothing is set up yet.';
  }
}

export const isTunnelOpen = ({ tunnelConnector }: CloudflareStatus): boolean => (
  tunnelConnector?.state === 'connected' || tunnelConnector?.state === 'starting'
);

const TUNNEL_STATES: Readonly<Record<string, string>> = {
  healthy: 'open',
  degraded: 'open in part',
  down: 'closed',
  inactive: 'never opened',
};

export const tunnelState = (status: string): string => TUNNEL_STATES[status] ?? status;

/** How the content of a record is written. */
export const DNS_CONTENT = {
  CNAME: 'Name it leads to',
  A: 'IPv4 address',
  AAAA: 'IPv6 address',
  TXT: 'Text',
  MX: 'Priority and server: 10 mail.example.com',
  NS: 'Name server',
  CAA: 'Flags, tag, value: 0 issue "letsencrypt.org"',
  SRV: 'Priority, weight, port, server: 10 5 5060 sip.example.com',
} as const;

export type DnsType = keyof typeof DNS_CONTENT;

export const isDnsType = (type: string): type is DnsType => Object.hasOwn(DNS_CONTENT, type);

/** Whether such a record can go through Cloudflare, which hides the address behind it. */
export const isProxiable = (type: DnsType): boolean => type === 'CNAME' || type === 'A' || type === 'AAAA';

export interface DnsRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
}

export const POLICY_DECISIONS = [
  ['allow', 'Lets in'],
  ['deny', 'Keeps out'],
  ['bypass', 'Lets in without a sign-in'],
] as const;

export type PolicyDecision = (typeof POLICY_DECISIONS)[number][0];

export interface AccessPolicy {
  readonly id: string;
  readonly name: string;
  readonly decision: PolicyDecision | 'non_identity';
  readonly include: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

/** Of the kinds of rule that GoodVibes makes itself. Others are only counted. */
function whoIsMeant(rule: Readonly<Record<string, unknown>>): string | undefined {
  const { email, email_domain: domain, everyone, service_token: token, any_valid_service_token: anyToken } = rule;
  if (typeof email === 'object' && email && 'email' in email) return String(email.email);
  if (typeof domain === 'object' && domain && 'domain' in domain) return `everyone at ${String(domain.domain)}`;
  if (everyone) return 'everyone';
  if (token) return 'one service token';
  if (anyToken) return 'every service token';
  return undefined;
}

export const emailsOf = ({ include }: Pick<AccessPolicy, 'include'>): readonly string[] => (
  include.flatMap(({ email }) => (typeof email === 'object' && email && 'email' in email ? [String(email.email)] : []))
);

export function policyLine({ decision, include }: Pick<AccessPolicy, 'decision' | 'include'>): string {
  const does = POLICY_DECISIONS.find(([known]) => known === decision)?.[1] ?? 'Lets in with a service token';
  const who = include.map(whoIsMeant);
  const others = who.filter((one) => one === undefined).length;
  const named = [...who.filter((one) => one !== undefined), ...(others > 0 ? [`${others} ${others === 1 ? 'other rule' : 'other rules'} set at Cloudflare`] : [])];
  return `${does}: ${named.join(', ') || 'nobody'}`;
}
