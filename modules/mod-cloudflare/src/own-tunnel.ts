/**
 * What is at Cloudflare for this GoodVibes alone. Several computers can be set up with one account there, and each has a
 * tunnel and a service token of its own. So Cloudflare never brings a request to another computer than the one that is
 * meant, and what one computer deletes no other one needs.
 *
 * Up to 4.7.1 every GoodVibes took the tunnel "goodvibes-daemon" and the token "GoodVibes Daemon", so two can still share
 * these. Each goes on with them until it is set up again.
 */
import { hostname } from 'node:os';
import { type CloudflareApiClient, withCatchAllRule } from './client.ts';
import { ACCESS_APP_NAME, DNS_RECORD_COMMENT, SHARED_TUNNEL_NAME } from './constants.ts';
import { cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import type { BegunThings } from './pending-resources.ts';
import { isOwnIngressRule } from './resources.ts';
import type { CloudflareTunnelIngressRule, CloudflareTunnelRecord } from './types.ts';

/** What its system calls this computer, without the domain it is in. */
export const nameOfThisComputer = (): string => hostname().split('.')[0]?.trim() || 'computer';

/** A tunnel's name for `Mikes-MacBook` is `goodvibes-mikes-macbook`. */
export function ownTunnelName(computer: string): string {
  return `goodvibes-${computer.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'computer'}`;
}

/** What GoodVibes would call the tunnel of this computer: with a number when another tunnel has the name already. */
function isOwnTunnelName(name: string, computer: string): boolean {
  const own = ownTunnelName(computer);
  return name === own || (name.startsWith(`${own}-`) && /^\d+$/.test(name.slice(own.length + 1)));
}

/** What the tunnel is to be called, and whether a person chose that. `kept` is what it was called until now. */
export function wantedTunnelName({ typed, kept, hasTunnel, computer }: {
  readonly typed?: string | undefined;
  readonly kept?: string | undefined;
  /** Whether `kept` is there. 4.7.1 kept the name it proposed also without one. */
  readonly hasTunnel: boolean;
  readonly computer: string;
}): { readonly name: string; readonly isChosen: boolean } {
  const before = cleanString(kept);
  const now = cleanString(typed);
  const isFormer = before === SHARED_TUNNEL_NAME && (!now || (hasTunnel && now === before));
  const chosen = isFormer ? '' : now || before;
  return chosen && !isOwnTunnelName(chosen, computer) ? { name: chosen, isChosen: true } : { name: ownTunnelName(computer), isChosen: false };
}

/** The names that rules of a tunnel are for, without those in `own`. */
export function otherNames(ingress: readonly CloudflareTunnelIngressRule[], own: ReadonlySet<string>): readonly string[] {
  return [...new Set(ingress.map((rule) => normalizeHostname(rule.hostname)).filter((name) => name && !own.has(name)))];
}

/** What else leads through a tunnel. */
interface OtherNames {
  /** Those of another GoodVibes: Cloudflare asks for a sign-in there that a GoodVibes has set up. */
  readonly ofGoodVibes: readonly string[];
  readonly ofUser: readonly string[];
}

/** Undefined when it can't be told. A key that does without the sign-ins may not read them. */
async function readOtherNames(client: CloudflareApiClient, accountId: string, tunnelId: string, own: ReadonlySet<string>): Promise<OtherNames | undefined> {
  try {
    const names = otherNames((await client.readTunnelConfiguration(accountId, tunnelId)).ingress, own);
    if (names.length === 0) return { ofGoodVibes: [], ofUser: [] };
    const apps = await client.listAccessApplications(accountId);
    const guarded = new Set(apps.filter(({ name }) => name === ACCESS_APP_NAME).map(({ domain }) => normalizeHostname(domain)));
    return { ofGoodVibes: names.filter((name) => guarded.has(name)), ofUser: names.filter((name) => !guarded.has(name)) };
  } catch {
    return undefined;
  }
}

/**
 * A name for the tunnel of this computer that no other GoodVibes uses. Two computers can be called the same. A tunnel that
 * is there goes on when an earlier GoodVibes of this computer has left it: it isn't open, and no other GoodVibes is in it.
 */
export async function freeTunnelName(
  client: CloudflareApiClient,
  { accountId, name, own, begun }: {
    readonly accountId: string;
    readonly name: string;
    readonly own: ReadonlySet<string>;
    readonly begun: BegunThings | undefined;
  },
): Promise<string> {
  const isFree = async (tunnel: CloudflareTunnelRecord): Promise<boolean> =>
    begun?.isLost('tunnel', tunnel) === true
    || (tunnel.status !== 'healthy' && tunnel.status !== 'degraded' && (await readOtherNames(client, accountId, tunnel.id, own))?.ofGoodVibes.length === 0);
  for (let nth = 1; ; nth += 1) {
    const free = nth === 1 ? name : `${name}-${nth}`;
    const there = (await client.listTunnels(accountId, { name: free, isDeleted: false })).find((tunnel) => tunnel.name === free && !tunnel.deletedAt);
    if (!there || await isFree(there)) return free;
  }
}

/**
 * What else leads through the tunnel used until now, when this GoodVibes shares that with another one. One that was there
 * before GoodVibes was set up here (`isFound`) was made by another GoodVibes, which can have the same name on the internet,
 * and then only that one leads through it.
 */
export async function sharedWith(
  client: CloudflareApiClient,
  { accountId, tunnelId, name, isFound, own }: {
    readonly accountId: string;
    readonly tunnelId: string;
    readonly name: string;
    readonly isFound: boolean;
    readonly own: ReadonlySet<string>;
  },
): Promise<OtherNames | undefined> {
  if (name !== SHARED_TUNNEL_NAME) return undefined;
  const others = await readOtherNames(client, accountId, tunnelId, own);
  if (!others) return undefined;
  return others.ofGoodVibes.length > 0 || (isFound && others.ofUser.length === 0) ? others : undefined;
}

/** Whether GoodVibes may have this name lead to another tunnel: it leads nowhere yet, or GoodVibes made its record. */
export async function canLeadElsewhere(client: CloudflareApiClient, zoneId: string, name: string): Promise<boolean> {
  return (await client.listDnsRecords(zoneId, { name: shownHostname(name) }))
    .filter(({ type }) => type === 'A' || type === 'AAAA' || type === 'CNAME')
    .every(({ type, comment }) => type === 'CNAME' && comment === DNS_RECORD_COMMENT);
}

/** Takes GoodVibes' names out of a tunnel. All other rules go back as they came, and are returned. */
export async function takeNamesOut(
  client: CloudflareApiClient,
  { accountId, tunnelId, names }: { readonly accountId: string; readonly tunnelId: string; readonly names: ReadonlySet<string> },
): Promise<{ readonly others: readonly CloudflareTunnelIngressRule[]; readonly isChanged: boolean }> {
  const current = await client.readTunnelConfiguration(accountId, tunnelId);
  const others = current.ingress.filter((rule) => !isOwnIngressRule(rule, names));
  const isChanged = others.length !== current.ingress.length;
  if (isChanged) await client.updateTunnelConfiguration(accountId, tunnelId, { ...current, ingress: withCatchAllRule(others) }, others);
  return { others, isChanged };
}

/** Where other sign-ins of GoodVibes let this service token in. */
export async function letInElsewhere(client: CloudflareApiClient, accountId: string, tokenId: string, ownAppIds: readonly string[]): Promise<readonly string[]> {
  const names: string[] = [];
  for (const app of await client.listAccessApplications(accountId)) {
    if (app.name !== ACCESS_APP_NAME || ownAppIds.includes(app.id)) continue;
    const policies = await client.readAccessPolicies(accountId, app.id);
    if (policies.some(({ include }) => include.some((rule) => rule.service_token?.token_id === tokenId))) names.push(shownHostname(app.domain));
  }
  return names;
}
