/**
 * Names for the previews of dev servers, each beside the name under which Cloudflare brings people to GoodVibes. A page
 * there has an origin of its own, and Cloudflare asks for the same sign-in in front of it.
 *
 * A name must never lead here without that sign-in. So the sign-in comes first and goes last.
 */
import { untilNameIsKnown } from '@goodvibes/sandbox';
import { type CloudflareApiClient, withCatchAllRule } from './client.ts';
import { DNS_RECORD_COMMENT } from './constants.ts';
import { normalizeHostname, shownHostname } from './hostnames.ts';
import { createClientWithSecrets, type CloudflareManagerRuntimeContext } from './manager-token-ops.ts';
import { isOwnIngressRule } from './resources.ts';
import { CloudflareControlPlaneError, type CloudflareDnsRecord, type CloudflareProvisionedResources } from './types.ts';

/** The name servers of Cloudflare know a new name after some seconds. */
const MOST_FOR_NEW_NAME_MS = 20_000;
/** A part between two dots. */
const MOST_OF_PART = 63;
/** The number has to fit in too. */
const MOST_OF_OWN_PART = 48;

type Kept = NonNullable<CloudflareProvisionedResources['dns']>[number];

export interface PreviewName {
  readonly name: string;
  /** Where the tunnel leads it on this computer. */
  readonly port: number;
}

export interface PreviewNames {
  /** The name of GoodVibes itself. */
  readonly hostname?: string | undefined;
  readonly names: readonly PreviewName[];
}

/** What a name for a preview is part of. Empty for what is gone. */
interface Place {
  readonly accountId: string;
  readonly tunnelId: string;
  readonly appId: string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
const notReady = (text: string): CloudflareControlPlaneError => new CloudflareControlPlaneError(text, 'CLOUDFLARE_NO_PREVIEW_NAME', 409);

/** The name under which Cloudflare brings people to GoodVibes itself. */
function hostnameOf({ state }: CloudflareManagerRuntimeContext): string {
  const { accountId, daemonHostname } = state.readConfig();
  const provisioned = state.readProvisioned();
  return normalizeHostname(daemonHostname || (provisioned?.accountId === accountId ? provisioned.tunnel?.hostname : ''));
}

export function keptPreviewNames({ state }: Pick<CloudflareManagerRuntimeContext, 'state'>): readonly Kept[] {
  return state.readProvisioned()?.dns?.filter(({ preview }) => preview) ?? [];
}

export function previewNames(ctx: CloudflareManagerRuntimeContext): PreviewNames {
  const hostname = hostnameOf(ctx);
  return {
    ...(hostname ? { hostname } : {}),
    names: keptPreviewNames(ctx).flatMap(({ name, preview }) => (preview ? [{ name: normalizeHostname(name), port: preview.port }] : [])),
  };
}

function keep({ state }: CloudflareManagerRuntimeContext, accountId: string, isGone: (name: string) => boolean, more: readonly Kept[] = []): void {
  const { dns = [] } = state.readProvisioned() ?? {};
  state.mergeProvisioned({ accountId, dns: [...dns.filter(({ name, preview }) => !(preview && isGone(normalizeHostname(name)))), ...more] });
}

/** What is gone at Cloudflare already needs nothing more. */
async function unlessMissing(work: Promise<unknown>): Promise<void> {
  await work.catch((err: unknown) => {
    if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) throw err;
  });
}

async function removeRules(client: CloudflareApiClient, { accountId, tunnelId }: Place, names: ReadonlySet<string>): Promise<void> {
  const current = await client.readTunnelConfiguration(accountId, tunnelId);
  const others = current.ingress.filter((rule) => !isOwnIngressRule(rule, names));
  if (others.length === current.ingress.length) return;
  await client.updateTunnelConfiguration(accountId, tunnelId, { ...current, ingress: withCatchAllRule(others) }, others);
}

/** Says for each name that stays why. */
export async function removePreviewNames(
  ctx: CloudflareManagerRuntimeContext, client: CloudflareApiClient, place: Place, names: readonly Kept[],
): Promise<readonly string[]> {
  const why: string[] = [];
  const leadsNowhere = new Set<string>();
  for (const { id, zoneId, name } of names) {
    try {
      if (id) await unlessMissing(client.deleteDnsRecord(zoneId, id));
      leadsNowhere.add(normalizeHostname(name));
    } catch (err) {
      why.push(`The name ${shownHostname(name)} stays at Cloudflare: ${messageOf(err)}.`);
    }
  }
  if (leadsNowhere.size === 0) return why;
  try {
    if (place.tunnelId) await unlessMissing(removeRules(client, place, leadsNowhere));
    if (place.appId) for (const name of leadsNowhere) await unlessMissing(client.setAccessForName(place.accountId, place.appId, name, false));
    keep(ctx, place.accountId, (name) => leadsNowhere.has(name));
  } catch (err) {
    why.push(`Something of ${[...leadsNowhere].map(shownHostname).join(', ')} stays at Cloudflare: ${messageOf(err)}.`);
  }
  return why;
}

/** Beside `goodvibes.example.com` that is `goodvibes-preview-1.example.com`, and beside `example.com` it is `preview-1.example.com`. */
function* namesBeside(hostname: string, zoneName: string): Generator<string> {
  const [own = '', ...parent] = hostname.split('.');
  const isWholeDomain = hostname === normalizeHostname(zoneName);
  for (let nth = 1; ; nth += 1) {
    yield isWholeDomain ? `preview-${nth}.${hostname}` : `${partBeside(own, nth)}.${parent.join('.')}`;
  }
}

/**
 * `müller` becomes `müller-preview-1`, and only then what it is on the way: that stands for the part as a whole, and nothing
 * can go behind it. Letters that are written from right to left can't have others beside them in one part.
 */
function partBeside(own: string, nth: number): string {
  for (const letters = [...shownHostname(own)].slice(0, MOST_OF_OWN_PART); letters.length > 0; letters.pop()) {
    const part = normalizeHostname(`${letters.join('')}-preview-${nth}`);
    if (part.length <= MOST_OF_PART && /^[\x00-\x7f]*$/.test(part)) return part;
  }
  return `preview-${nth}`;
}

interface PreparedName {
  readonly name: string;
  readonly isNew: boolean;
  /** Who has to know the name before anybody asks for it. */
  readonly nameServers: readonly string[];
}

export const untilPreviewNameIsKnown = ({ name, nameServers }: PreparedName): Promise<void> => untilNameIsKnown(name, nameServers, MOST_FOR_NEW_NAME_MS);

/**
 * Has a name lead to `port` on this computer: `wanted`, when it is one of those there are, or else a new one. What of it
 * is there already stays. If a step fails, the ones before it are taken back.
 */
export async function preparePreviewName(
  ctx: CloudflareManagerRuntimeContext, { port, name: wanted }: { readonly port: number; readonly name?: string | undefined },
): Promise<PreparedName> {
  const { zoneId } = ctx.state.readConfig();
  const { accountId = '', tunnel, access } = ctx.state.readProvisioned() ?? {};
  const hostname = hostnameOf(ctx);
  if (!accountId || !tunnel?.id || !zoneId || !hostname) throw notReady('GoodVibes itself has no name at Cloudflare that a preview could have one beside.');
  if (!access?.appId || normalizeHostname(access.hostname) !== hostname) {
    throw notReady(`Cloudflare asks for no sign-in at ${shownHostname(hostname)} that GoodVibes has set up, and without one a preview gets no name there.`);
  }
  const place: Place = { accountId, tunnelId: tunnel.id, appId: access.appId };
  const target = `${tunnel.id}.cfargotunnel.com`;
  const { client } = await createClientWithSecrets(ctx, { accountId });
  const { ingress } = await client.readTunnelConfiguration(accountId, tunnel.id);
  const own = ingress.find((rule) => isOwnIngressRule(rule, new Set([hostname])));
  if (!own || !URL.canParse(own.service) || !/^https?:$/.test(new URL(own.service).protocol)) {
    throw notReady(`The tunnel doesn't lead ${shownHostname(hostname)} to an address, so it isn't known where a preview could be reached.`);
  }
  const service = `http://${new URL(own.service).hostname}:${port}`;

  const isOurs = ({ type, content }: CloudflareDnsRecord): boolean => type === 'CNAME' && normalizeHostname(content) === target;
  let before = keptPreviewNames(ctx).find(({ name }) => wanted !== undefined && normalizeHostname(name) === wanted);
  let known: CloudflareDnsRecord | undefined;
  if (before) {
    const records = await client.listDnsRecords(before.zoneId, { name: before.name });
    known = records.find(isOurs);
    if (records.length > 0 && !known) {
      // Somebody has given the name to something else.
      const [stays] = await removePreviewNames(ctx, client, place, [{ ...before, id: undefined }]);
      if (stays !== undefined) throw notReady(stays);
      before = undefined;
    }
  }
  const zone = await client.getZone(zoneId);
  let name = before && normalizeHostname(before.name);
  if (name === undefined) {
    const taken = new Set([...keptPreviewNames(ctx), ...ingress.map((rule) => ({ name: rule.hostname }))].map((one) => normalizeHostname(one.name)));
    for (const free of namesBeside(hostname, zone.name)) {
      if (taken.has(free) || (await client.listDnsRecords(zoneId, { name: free })).length > 0) continue;
      name = free;
      break;
    }
  }
  if (name === undefined) throw notReady('No name is free for this preview.');

  const undo: (() => Promise<unknown>)[] = [];
  try {
    if (await client.setAccessForName(accountId, place.appId, name, true)) undo.unshift(() => client.setAccessForName(accountId, place.appId, name, false));
    const names = new Set([name]);
    if (!ingress.some((rule) => isOwnIngressRule(rule, names) && rule.service.replace(/\/$/, '') === service)) {
      undo.unshift(() => removeRules(client, place, names));
      await client.setTunnelIngressRule(accountId, tunnel.id, { hostname: name, service });
    }
    let id = known?.id;
    if (id === undefined) {
      const made = await client.createDnsRecord({ zoneId, type: 'CNAME', name, content: target, proxied: true, ttl: 1, comment: DNS_RECORD_COMMENT });
      undo.unshift(() => client.deleteDnsRecord(zoneId, made.id));
      id = made.id;
    }
    keep(ctx, accountId, (one) => one === name, [{ id, zoneId, name, target, preview: { port } }]);
    return { name, isNew: before === undefined, nameServers: known || ctx.dnsLookupFn ? [] : zone.nameServers ?? [] };
  } catch (err) {
    let stays = '';
    // Where the name leads is still to be guarded when that couldn't be taken back.
    for (const step of undo) {
      try {
        await step();
      } catch (failed) {
        stays = ` What was made for it could not all be taken back: ${messageOf(failed)}.`;
        break;
      }
    }
    throw notReady(`${shownHostname(name)} could not be set up at Cloudflare: ${messageOf(err)}.${stays || (undo.length > 0 ? ' What was made for it was taken back.' : '')}`);
  }
}
