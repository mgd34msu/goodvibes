/** What there is in the account at Cloudflare, and how the web app puts it into words. */
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import type { Act } from './use-action.ts';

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
