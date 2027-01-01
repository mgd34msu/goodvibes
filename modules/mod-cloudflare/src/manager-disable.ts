import { redactLocalText } from '@goodvibes/redaction';
import { type BegunKind, describeBegun, isEarlierKey, removeBegun } from './pending-resources.ts';
import type { CloudflareApiClient } from './client.ts';
import {
  ACCESS_APP_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  WORKER_OPERATOR_TOKEN_SECRET,
} from './constants.ts';
import { deleteEarlierKey, earlierKeys, isStillThere, valueNameOf } from './stale-tokens.ts';
import { cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import {
  buildTokenResolverContext,
  createClientForToken,
  createClientWithSecrets,
  type CloudflareManagerRuntimeContext,
} from './manager-token-ops.ts';
import { letInElsewhere, otherNames, ownTunnelName, takeNamesOut } from './own-tunnel.ts';
import { previewRecordId } from './preview-names.ts';
import { describeDeployedResources } from './provisioned.ts';
import { isOwnIngressRule } from './resources.ts';
import { collectExtraCloudflareSecrets, extractVaultSecretKey } from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareControlPlaneConfig,
  type CloudflareDeployedThing,
  type CloudflareDisableInput,
  type CloudflareDisableResult,
  type CloudflareProvisionStep,
  type CloudflareProvisionedResources,
  type CloudflareTunnelIngressRule,
} from './types.ts';

/** Which kinds of things are to be deleted. */
function askedFor(input: CloudflareDisableInput): ReadonlySet<string> {
  const isKeyAsked = input.deleteTunnel || input.deleteAccess || input.revokeOperationalToken;
  const kinds: readonly (readonly [boolean | undefined, readonly string[]])[] = [
    [input.deleteDns, ['dns-record', 'preview-name']],
    [input.deleteTunnel, ['tunnel']],
    [input.deleteAccess, ['access-application', 'access-app', 'access-service-token', 'service-token']],
    [input.deleteSecretsStore, ['secrets-store']],
    [input.deleteR2, ['r2-bucket', 'r2']],
    [input.deleteKv, ['kv-namespace', 'kv']],
    [input.deleteQueues, ['queue', 'dead-letter-queue']],
    [isKeyAsked, ['key']],
  ];
  return new Set(kinds.flatMap(([isAsked, names]) => (isAsked ? names : [])));
}

/** `unsure`: the key can't tell whether it works in the account, so "not found" there doesn't mean that something is gone. */
type Reach = 'works' | 'unsure' | 'not there';

/** What deletes something in one account. */
interface DisableWork {
  readonly ctx: CloudflareManagerRuntimeContext;
  readonly input: CloudflareDisableInput;
  readonly config: CloudflareControlPlaneConfig;
  readonly clientIn: (accountId: string) => Promise<CloudflareApiClient>;
  readonly formatDisableErr: (err: unknown) => Promise<string>;
}

async function deleteOrMiss(op: () => Promise<unknown>): Promise<'deleted' | 'already-missing'> {
  try {
    await op();
    return 'deleted';
  } catch (err) {
    if (err instanceof CloudflareControlPlaneError && err.status === 404) {
      return 'already-missing';
    }
    throw err;
  }
}

/** Looks up what things are called of which only the number is recorded. */
async function learnNames(
  { state }: CloudflareManagerRuntimeContext,
  client: CloudflareApiClient | undefined,
  record: CloudflareProvisionedResources | undefined,
): Promise<void> {
  if (!client || !record) return;
  const { accountId, tunnel, access } = record;
  const lacksName = (ids: readonly (string | undefined)[]): boolean => ids.some((id) => id && !state.isNamed(id));
  await Promise.all([
    ...(lacksName([tunnel?.id, ...tunnel?.retiredTunnelIds ?? []]) ? [client.listTunnels(accountId, { isDeleted: false })] : []),
    ...(lacksName([access?.appId, ...access?.retiredAppIds ?? []]) ? [client.listAccessApplications(accountId)] : []),
    ...(lacksName([access?.serviceTokenId, ...access?.retiredServiceTokenIds ?? []]) ? [client.listAccessServiceTokens(accountId)] : []),
  ].map((reading: Promise<unknown>) => reading.catch(() => undefined)));
}

/**
 * Clean deprovisioning & teardown: stops connector, optionally removes Access/DNS/Tunnel/Operational Token & vault secrets.
 * Without an account it goes through all that GoodVibes has something in.
 */
export async function disableOperation(
  ctx: CloudflareManagerRuntimeContext,
  input: CloudflareDisableInput = {},
): Promise<CloudflareDisableResult> {
  const steps: CloudflareProvisionStep[] = [];
  ctx.state.noteTunnel(false);
  await ctx.connector.stop();
  steps.push({ name: 'tunnel-connector-stop', status: 'ok', message: 'Stopped cloudflared tunnel connector.' });

  const config = ctx.state.readConfig();
  const records = new Map(ctx.state.readAllProvisioned().map((record) => [record.accountId, record]));
  const askedAccount = cleanString(input.accountId);
  const withThings = [...new Set([...records.keys(), ...ctx.state.readBegun().map((thing) => thing.accountId)])];
  const inUse = askedAccount || config.accountId || withThings[0] || '';

  const clients = new Map<string, CloudflareApiClient>();
  let cachedDisableSecrets: readonly string[] | undefined;
  const clientIn = async (accountId: string): Promise<CloudflareApiClient> => {
    const known = clients.get(accountId);
    if (known) return known;
    const { client, baseSecrets } = await createClientWithSecrets(ctx, { ...input, accountId: accountId || undefined });
    clients.set(accountId, client);
    cachedDisableSecrets = [...cachedDisableSecrets ?? [], ...baseSecrets];
    return client;
  };
  const formatDisableErr = async (err: unknown): Promise<string> => {
    if (!cachedDisableSecrets) {
      try {
        cachedDisableSecrets = await collectExtraCloudflareSecrets(buildTokenResolverContext(ctx), [
          cleanString(input.apiToken),
          cleanString(input.bootstrapToken),
        ]);
      } catch {
        cachedDisableSecrets = [cleanString(input.apiToken), cleanString(input.bootstrapToken)].filter(Boolean);
      }
    }
    const extra = [
      ...cachedDisableSecrets,
      ...(cleanString(input.apiToken) ? [cleanString(input.apiToken)] : []),
      ...(cleanString(input.bootstrapToken) ? [cleanString(input.bootstrapToken)] : []),
      ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
    ];
    return redactLocalText(err instanceof Error ? err.message : String(err), extra);
  };

  const reachOf = async (accountId: string): Promise<Reach> => {
    const api = await clientIn(accountId).catch(() => undefined);
    // In the account in use it is said of each thing why it stays.
    if (!api) return accountId === inUse ? 'unsure' : 'not there';
    const accounts = await api.listAccounts().catch(() => []);
    ctx.state.noteAccounts(accounts);
    if (accounts.some(({ id }) => id === accountId)) return 'works';
    try {
      await api.listTunnels(accountId, { name: ownTunnelName(ctx.computer), isDeleted: false });
      return 'works';
    } catch (err) {
      if (!(err instanceof CloudflareControlPlaneError) || ![400, 401, 403, 404].includes(err.status)) return 'unsure';
      if (accountId !== inUse || accounts.length > 0) return 'not there';
      // The key of the account in use may be allowed neither, and still do what it was made for.
      return err.status === 404 ? 'unsure' : 'works';
    }
  };

  const work: DisableWork = { ctx, input, config, clientIn, formatDisableErr };
  const kinds = askedFor(input);
  const thingsIn = (accountId: string): readonly CloudflareDeployedThing[] => describeDeployedResources(
    records.get(accountId) ?? null,
    ctx.state.readBegun().filter((thing) => thing.accountId === accountId && !isEarlierKey(thing)),
  ).filter(({ kind }) => kinds.has(kind));
  const elsewhere = askedAccount ? [] : withThings.filter((id) => id !== inUse && thingsIn(id).length > 0);
  for (const accountId of [inUse, ...elsewhere]) {
    const things = thingsIn(accountId);
    const reach = things.length > 0 ? await reachOf(accountId) : 'works';
    const place = ctx.state.placeOf(accountId, accountId === inUse);
    const inPlace = `${place.charAt(0).toUpperCase()}${place.slice(1)}`;
    if (reach === 'not there') {
      const names = things.map(({ message }) => `${message.charAt(0).toLowerCase()}${message.slice(1)}`).join('; ');
      steps.push({
        name: 'account-not-reached',
        status: 'warning',
        message: `${inPlace} these stay, because GoodVibes has no key that works there: ${names}. Make a key for that account, then switch off and delete once more.`,
      });
      continue;
    }
    if (things.length > 0) await learnNames(ctx, await clientIn(accountId).catch(() => undefined), records.get(accountId));
    const { provisioned, steps: done } = await disableInAccount(work, accountId, records.get(accountId) ?? null, reach === 'works');
    if (provisioned) records.set(accountId, provisioned);
    else records.delete(accountId);
    steps.push(...done.map((step) => (accountId === inUse ? step : { ...step, message: `${inPlace}: ${step.message}` })));
  }

  let opTokenRevoked = false;
  if (input.revokeOperationalToken) {
    const opRecord = ctx.operationalTokens.readRecord();
    if (opRecord && (!askedAccount || opRecord.accountId === askedAccount)) {
      try {
        const bootstrapToken = cleanString(input.bootstrapToken);
        let revClient: CloudflareApiClient;
        if (bootstrapToken) {
          const rev = await createClientForToken(ctx, bootstrapToken);
          revClient = rev.client;
          cachedDisableSecrets = rev.baseSecrets;
        } else {
          revClient = await clientIn(opRecord.accountId);
        }
        const revRes = await deleteOrMiss(() => revClient.revokeUserToken(opRecord.tokenId));
        const value = revRes === 'deleted' ? null : await ctx.operationalTokens.readSecret();
        if (value && await isStillThere(ctx, value)) throw new CloudflareControlPlaneError('It belongs to another login there', 'CLOUDFLARE_REFUSED', 403);
        ctx.operationalTokens.clearRecord();
        await ctx.operationalTokens.deleteSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
        opTokenRevoked = true;
        steps.push({
          name: 'revoke-operational-token',
          status: 'ok',
          message:
            revRes === 'deleted'
              ? `GoodVibes' own key "${opRecord.tokenName}" is deleted at Cloudflare.`
              : `GoodVibes' own key "${opRecord.tokenName}" was no longer at Cloudflare.`,
          resourceId: opRecord.tokenId,
        });
      } catch (err) {
        steps.push({
          name: 'revoke-operational-token',
          status: 'warning',
          message: `GoodVibes' own key "${opRecord.tokenName}" could not be deleted at Cloudflare: ${await formatDisableErr(err)}`,
          resourceId: opRecord.tokenId,
        });
      }
    }
  }

  if (kinds.has('key')) {
    const bootstrapToken = cleanString(input.bootstrapToken);
    for (const key of earlierKeys(ctx).filter(({ accountId }) => !askedAccount || accountId === askedAccount)) {
      try {
        const client = bootstrapToken ? (await createClientForToken(ctx, bootstrapToken)).client : await clientIn(key.accountId);
        const { status, message } = await deleteEarlierKey(ctx, key, { client, errorText: formatDisableErr });
        steps.push({ name: 'delete-earlier-key', status, message });
      } catch (err) {
        steps.push({
          name: 'delete-earlier-key',
          status: 'warning',
          message: `The earlier key of GoodVibes "${key.name}" could not be deleted at Cloudflare: ${await formatDisableErr(err)}`,
        });
      }
    }
  }

  const clearedVaultKeys = new Set<string>();
  if (input.clearVaultSecrets) {
    if (!ctx.secretStore?.delete) {
      steps.push({
        name: 'clear-vault-secrets',
        status: 'warning',
        message: 'The saved keys for Cloudflare could not be deleted here.',
      });
    } else {
      const keysToClear = new Set<string>([...CLOUDFLARE_VAULT_SECRET_KEYS, ...earlierKeys(ctx).map(({ earlierId }) => valueNameOf(earlierId))]);
      for (const ref of [
        config.apiTokenRef,
        config.tunnelTokenRef,
        config.accessServiceTokenRef,
        config.workerTokenRef,
        config.workerClientTokenRef,
      ]) {
        const customKey = extractVaultSecretKey(ref);
        if (customKey) keysToClear.add(customKey);
      }
      const failedKeys: string[] = [];
      for (const key of keysToClear) {
        try {
          await ctx.secretStore.delete(key);
          clearedVaultKeys.add(key);
        } catch {
          failedKeys.push(key);
        }
      }
      const preserveOpRecordForRetry =
        Boolean(input.revokeOperationalToken) && !opTokenRevoked && ctx.operationalTokens.readRecord() !== null;
      if (clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) && !preserveOpRecordForRetry) {
        // Its value is gone here, and the key is still there.
        const left = ctx.operationalTokens.readRecord();
        if (left) ctx.state.begunIn(left.accountId).addEarlierKey(left.tokenId, left.tokenName);
        ctx.operationalTokens.clearRecord();
      }
      steps.push({
        name: 'clear-vault-secrets',
        status: failedKeys.length === 0 ? 'ok' : 'warning',
        message:
          failedKeys.length === 0
            ? 'Cleared Cloudflare secrets from vault.'
            : `These saved keys for Cloudflare could not be deleted here: ${failedKeys.join(', ')}.`,
      });
    }
  }

  if (input.persistConfig !== false) {
    const apiTokenVaultKey = extractVaultSecretKey(config.apiTokenRef);
    const shouldClearRef = (ref: string, defaultKeys: readonly string[]): boolean => {
      const refKey = extractVaultSecretKey(ref);
      if (refKey) return clearedVaultKeys.has(refKey);
      if (cleanString(ref).length > 0) return false;
      return defaultKeys.every((k) => clearedVaultKeys.has(k));
    };
    const shouldClearApiTokenRef = shouldClearRef(config.apiTokenRef, [
      CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
      CLOUDFLARE_API_TOKEN_KEY,
    ]);
    const shouldClearTunnelTokenRef = shouldClearRef(config.tunnelTokenRef, [CLOUDFLARE_TUNNEL_TOKEN_KEY]);
    const shouldClearAccessTokenRef = shouldClearRef(config.accessServiceTokenRef, [CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY]);
    const shouldClearWorkerOpRef = shouldClearRef(config.workerTokenRef, [CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY]);
    const shouldClearWorkerClientRef = shouldClearRef(config.workerClientTokenRef, [CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY]);
    ctx.state.updateConfig({
      enabled: false,
      ...(opTokenRevoked && apiTokenVaultKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY ? { apiTokenRef: '' } : {}),
      ...(input.clearVaultSecrets
        ? {
            ...(shouldClearApiTokenRef ? { apiTokenRef: '' } : {}),
            ...(shouldClearTunnelTokenRef ? { tunnelTokenRef: '' } : {}),
            ...(shouldClearAccessTokenRef ? { accessServiceTokenRef: '' } : {}),
            ...(shouldClearWorkerOpRef ? { workerTokenRef: '' } : {}),
            ...(shouldClearWorkerClientRef ? { workerClientTokenRef: '' } : {}),
          }
        : {}),
    });
  }

  return { ok: true, steps, remainingDeployed: ctx.state.deployedThings(inUse, [...records.values()]) };
}

/** Deletes what is asked for in one account, and gives what stays in its record. */
async function disableInAccount(
  { ctx, input, config, clientIn, formatDisableErr }: DisableWork,
  accountId: string,
  sameAccountProvisioned: CloudflareProvisionedResources | null,
  isGoneWhenMissing: boolean,
): Promise<{ readonly provisioned: CloudflareProvisionedResources | null; readonly steps: readonly CloudflareProvisionStep[] }> {
  const steps: CloudflareProvisionStep[] = [];
  const sameAccountConfig = config.accountId === accountId ? config : null;
  const ensureClient = (): Promise<CloudflareApiClient> => clientIn(accountId);
  const ignoreNotFound = async (op: () => Promise<unknown>): Promise<'deleted' | 'already-missing'> => {
    if (isGoneWhenMissing) return deleteOrMiss(op);
    await op();
    return 'deleted';
  };
  let nextProvisioned = sameAccountProvisioned;

  const targetTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
  const tunnelAdopted = Boolean(
    sameAccountProvisioned?.tunnel?.adopted || !sameAccountProvisioned?.tunnel?.id,
  );
  /** Hostnames of GoodVibes on which the tunnel also has rules of the user's own. Those stay, and what they need stays too. */
  const hostsWithUsersRules = new Set<string>();
  let usersRulesUnknown: string | undefined;
  if (input.deleteDns && sameAccountProvisioned?.dns?.length && accountId && targetTunnelId && (tunnelAdopted || !input.deleteTunnel)) {
    const hosts = new Set(sameAccountProvisioned.dns.map((entry) => normalizeHostname(entry.name)));
    try {
      const { ingress } = await (await ensureClient()).readTunnelConfiguration(accountId, targetTunnelId);
      for (const rule of ingress) {
        const host = normalizeHostname(rule.hostname);
        if (hosts.has(host) && !isOwnIngressRule(rule, hosts)) hostsWithUsersRules.add(host);
      }
    } catch (err) {
      if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) usersRulesUnknown = await formatDisableErr(err);
    }
  }

  // Strict reverse creation order after stopping the connector:
  // 1. Delete public DNS CNAME records FIRST in reverse creation order (before stripping Zero Trust Access)
  let dnsStillPresent = Boolean(sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0);
  let dnsLeftForUsersRules = 0;
  /** Names that lead through another tunnel by now. They and their sign-in are needed there. */
  const namesElsewhere = new Set<string>();
  const ownTargets = new Set([targetTunnelId, ...(sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []), ...(sameAccountProvisioned?.dns ?? []).map(({ target }) => target.split('.')[0] ?? '')]
    .filter(Boolean).map((id) => `${id}.cfargotunnel.com`));
  const isOtherTunnel = (target: string): boolean => target.endsWith('.cfargotunnel.com') && !ownTargets.has(target);
  if (input.deleteDns && sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0) {
    const remainingDns: NonNullable<typeof sameAccountProvisioned.dns>[number][] = [];
    for (const entry of [...sameAccountProvisioned.dns].reverse()) {
      if (!entry.id && !entry.preview) {
        remainingDns.unshift(entry);
        continue;
      }
      const hasUsersRules = hostsWithUsersRules.has(normalizeHostname(entry.name));
      if (!entry.adopted && (hasUsersRules || usersRulesUnknown !== undefined)) {
        remainingDns.unshift(entry);
        if (hasUsersRules) dnsLeftForUsersRules += 1;
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: hasUsersRules
            ? `The DNS record ${entry.name} stays, because you use that name in your tunnel for something else, too.`
            : `The DNS record ${entry.name} stays, because it could not be read whether you use that name in your tunnel for something else: ${usersRulesUnknown}`,
          resourceId: entry.id,
        });
        continue;
      }
      if (entry.adopted) {
        remainingDns.unshift(entry);
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: `The DNS record ${entry.name} stays, as GoodVibes did not make it.`,
          resourceId: entry.id,
        });
        continue;
      }
      try {
        const api = await ensureClient();
        const id = await previewRecordId(api, entry);
        // Another computer can have been set up with the same name since, and needs the record now.
        const now = id ? await api.getDnsRecord(entry.zoneId, id).catch(() => undefined) : undefined;
        if (now && isOtherTunnel(now.content)) {
          namesElsewhere.add(normalizeHostname(entry.name));
          // Without it nobody would know later that the sign-in is needed there, too.
          if (!input.deleteAccess) remainingDns.unshift(entry);
          steps.push({
            name: 'delete-dns-record',
            status: 'warning',
            message: `The DNS record ${entry.name} stays, because it leads to another tunnel now.`,
            resourceId: entry.id,
          });
          continue;
        }
        const dnsRes = id ? await ignoreNotFound(() => api.deleteDnsRecord(entry.zoneId, id)) : 'already-missing';
        steps.push({
          name: 'delete-dns-record',
          status: 'ok',
          message:
            dnsRes === 'deleted'
              ? `Deleted DNS record ${entry.name}.`
              : `DNS record ${entry.name} was already removed (404).`,
          resourceId: entry.id,
        });
      } catch (err) {
        remainingDns.unshift(entry);
        steps.push({
          name: 'delete-dns-record',
          status: 'warning',
          message: `The DNS record ${entry.name} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: entry.id,
        });
      }
    }
    dnsStillPresent = remainingDns.length > dnsLeftForUsersRules;
    if (nextProvisioned) {
      if (remainingDns.length === 0) {
        const { dns: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        nextProvisioned = { ...nextProvisioned, dns: remainingDns };
      }
    }
  }

  // 2. Remove Tunnel ingress / delete Zero Trust Tunnel STRICTLY BEFORE stripping Zero Trust Access
  //    so external or cached DNS and tunnel ingress NEVER remain live without edge Access protection.
  const accessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
  const accessAppAdopted = Boolean(
    sameAccountProvisioned?.access?.appAdopted || !sameAccountProvisioned?.access?.appId,
  );
  const retiredAccessAppIds = (sameAccountProvisioned?.access?.retiredAppIds ?? []).filter(
    (id) => Boolean(id) && id !== accessAppId,
  );
  const accessServiceTokenId = sameAccountProvisioned?.access?.serviceTokenId || sameAccountConfig?.accessServiceTokenId || '';
  const accessServiceTokenAdopted = Boolean(
    sameAccountProvisioned?.access?.serviceTokenAdopted || !sameAccountProvisioned?.access?.serviceTokenId,
  );
  const retiredServiceTokenIds = (sameAccountProvisioned?.access?.retiredServiceTokenIds ?? []).filter(
    (id) => Boolean(id) && id !== accessServiceTokenId,
  );

  let tunnelDeleted = false;
  let deletedTunnelId: string | undefined;
  const retiredTunnelIds = (sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []).filter(
    (id) => Boolean(id) && id !== targetTunnelId,
  );
  const remainingRetiredTunnelIds: string[] = [];
  const deletedRetiredTunnelIds: string[] = [];
  let targetTunnelIngressStillLive = Boolean(targetTunnelId);
  let retiredTunnelsIngressStillLive = retiredTunnelIds.length > 0;
  const retiredAppsBlockedByTunnel = new Set<string>();

  const hostsToStrip = new Set<string>();
  const shownHostsToStrip = (): string => [...hostsToStrip].map(shownHostname).join(', ');
  const managedTunnelHost = normalizeHostname(
    sameAccountProvisioned?.tunnel?.hostname || sameAccountConfig?.daemonHostname || '',
  );
  const managedAccessHost = normalizeHostname(sameAccountProvisioned?.access?.hostname || '');
  if (managedTunnelHost) hostsToStrip.add(managedTunnelHost);
  if (managedAccessHost) hostsToStrip.add(managedAccessHost);
  for (const dnsEntry of sameAccountProvisioned?.dns ?? []) {
    const normalizedDnsHost = normalizeHostname(dnsEntry.name);
    if (normalizedDnsHost) hostsToStrip.add(normalizedDnsHost);
  }
  // The record of a name can be deleted already while an earlier tunnel still has the name.
  for (const { id, accountId: ofAccount, hostname } of ctx.state.listStoredTunnels()) {
    const host = normalizeHostname(hostname);
    if (host && ofAccount === accountId && (id === targetTunnelId || retiredTunnelIds.includes(id))) hostsToStrip.add(host);
  }
  const removeOwnRules = async (
    api: CloudflareApiClient,
    tunnelId: string,
    onRemoved: (hosts: string) => void,
  ): Promise<readonly CloudflareTunnelIngressRule[]> => {
    const { others, isChanged } = await takeNamesOut(api, { accountId, tunnelId, names: hostsToStrip });
    if (isChanged) onRemoved(shownHostsToStrip());
    return others;
  };
  /**
   * Takes GoodVibes' names out of a tunnel that it made, and then deletes that. It stays as long as other names lead
   * through it: those of another computer that shares it, or those the person has added. `live`: a name of GoodVibes may
   * still lead through it.
   */
  const removeOwnTunnel = async (tunnelId: string, isEarlier: boolean): Promise<'gone' | 'stays' | 'live'> => {
    const ofEarlier = isEarlier ? 'retired-' : '';
    const the = isEarlier ? 'The earlier tunnel' : 'The tunnel';
    let others: readonly string[];
    try {
      others = otherNames((await (await ensureClient()).readTunnelConfiguration(accountId, tunnelId)).ingress, hostsToStrip);
    } catch (err) {
      if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
        steps.push({
          name: `delete-${ofEarlier}tunnel`,
          status: 'warning',
          message: `${the} ${tunnelId} stays, because it could not be read whether other names lead through it: ${await formatDisableErr(err)}`,
          resourceId: tunnelId,
        });
        return 'live';
      }
      others = [];
    }
    // Where the tunnel can't be deleted, because it is open somewhere, GoodVibes at least isn't reached through it.
    let isLive = true;
    try {
      const left = await removeOwnRules(await ensureClient(), tunnelId, (hosts) => {
        steps.push({
          name: `delete-${ofEarlier}tunnel-ingress`,
          status: 'ok',
          message: `Removed GoodVibes ingress rule for ${hosts} from Zero Trust Tunnel ${tunnelId}.`,
          resourceId: tunnelId,
        });
      });
      isLive = left.some((rule) => hostsToStrip.has(normalizeHostname(rule.hostname)));
    } catch (err) {
      if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
        steps.push({
          name: `delete-${ofEarlier}tunnel-ingress`,
          status: 'warning',
          message: `${shownHostsToStrip()} could not be taken out of the ${isEarlier ? 'earlier ' : ''}tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
          resourceId: tunnelId,
        });
      }
    }
    if (others.length > 0) {
      steps.push({
        name: `delete-${ofEarlier}tunnel`,
        status: 'warning',
        message: `${the} ${tunnelId} stays, because other names still lead through it: ${others.map(shownHostname).join(', ')}. If you need none of them, delete it under Tunnels.`,
        resourceId: tunnelId,
      });
      return isLive ? 'live' : 'stays';
    }
    try {
      const api = await ensureClient();
      const isDeleted = await ignoreNotFound(() => api.deleteTunnel(accountId, tunnelId)) === 'deleted';
      steps.push({
        name: `delete-${ofEarlier}tunnel`,
        status: 'ok',
        message: isDeleted ? `Deleted Zero Trust Tunnel ${tunnelId}.` : `Zero Trust Tunnel ${tunnelId} was already removed (404).`,
        resourceId: tunnelId,
      });
      return 'gone';
    } catch (err) {
      steps.push({
        name: `delete-${ofEarlier}tunnel`,
        status: 'warning',
        message: `${the} ${tunnelId} could not be deleted: ${await formatDisableErr(err)}`,
        resourceId: tunnelId,
      });
      return 'live';
    }
  };

  // An earlier name can still be in the tunnel, too.
  if (input.deleteTunnel && accountId && (targetTunnelId || retiredTunnelIds.length > 0)) {
    for (const retiredId of retiredAccessAppIds) {
      try {
        const api = await ensureClient();
        const retiredApp = await api.getAccessApplication(accountId, retiredId);
        const retiredHost = normalizeHostname(retiredApp.domain);
        if (retiredApp.name === ACCESS_APP_NAME && retiredHost) {
          hostsToStrip.add(retiredHost);
        } else {
          retiredAppsBlockedByTunnel.add(retiredId);
        }
      } catch (err) {
        if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
          retiredAppsBlockedByTunnel.add(retiredId);
        }
      }
    }
  }

  if (input.deleteTunnel && accountId && targetTunnelId) {
    const tunnelId = targetTunnelId;

    if (tunnelAdopted) {
      if (hostsToStrip.size > 0) {
        try {
          const api = await ensureClient();
          const usersRules = await removeOwnRules(api, tunnelId, (hosts) => {
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'ok',
              message: `Removed GoodVibes ingress rule for ${hosts} from adopted shared Zero Trust Tunnel ${tunnelId}.`,
              resourceId: tunnelId,
            });
          });
          for (const r of usersRules) {
            const host = normalizeHostname(r.hostname);
            if (hostsToStrip.has(host)) hostsWithUsersRules.add(host);
          }
          targetTunnelIngressStillLive = hostsWithUsersRules.size > 0;
        } catch (err) {
          if (err instanceof CloudflareControlPlaneError && err.status === 404) {
            targetTunnelIngressStillLive = false;
          } else {
            targetTunnelIngressStillLive = true;
            steps.push({
              name: 'delete-tunnel-ingress',
              status: 'warning',
              message: `${shownHostsToStrip()} could not be taken out of your tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
              resourceId: tunnelId,
            });
          }
        }
      } else {
        targetTunnelIngressStillLive = true;
      }
      steps.push({
        name: 'delete-tunnel',
        status: 'warning',
        message: `The tunnel ${tunnelId} stays, as GoodVibes did not make it.`,
        resourceId: tunnelId,
      });
    } else {
      const outcome = await removeOwnTunnel(tunnelId, false);
      targetTunnelIngressStillLive = outcome === 'live';
      if (outcome === 'gone') {
        tunnelDeleted = true;
        deletedTunnelId = tunnelId;
        if (sameAccountProvisioned && nextProvisioned) {
          const { tunnel: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      }
    }
  }

  if (input.deleteTunnel && accountId && retiredTunnelIds.length > 0) {
    retiredTunnelsIngressStillLive = false;
    for (const retiredTid of retiredTunnelIds) {
      const outcome = await removeOwnTunnel(retiredTid, true);
      if (outcome === 'gone') deletedRetiredTunnelIds.push(retiredTid);
      else remainingRetiredTunnelIds.push(retiredTid);
      if (outcome === 'live') retiredTunnelsIngressStillLive = true;
    }
    if (sameAccountProvisioned && nextProvisioned) {
      if (remainingRetiredTunnelIds.length === 0) {
        if (nextProvisioned.tunnel) {
          if (!nextProvisioned.tunnel.id) {
            const { tunnel: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else {
            const { retiredTunnelIds: _removedRetired, ...baseTunnel } = nextProvisioned.tunnel;
            void _removedRetired;
            nextProvisioned = { ...nextProvisioned, tunnel: baseTunnel };
          }
        }
      } else if (nextProvisioned.tunnel) {
        nextProvisioned = {
          ...nextProvisioned,
          tunnel: {
            ...nextProvisioned.tunnel,
            retiredTunnelIds: remainingRetiredTunnelIds,
          },
        };
      } else {
        nextProvisioned = {
          ...nextProvisioned,
          tunnel: {
            id: '',
            name: '',
            retiredTunnelIds: remainingRetiredTunnelIds,
          },
        };
      }
    }
  }

  // Without a tunnel no name leads here anymore.
  if (input.deleteTunnel && remainingRetiredTunnelIds.length === 0 && (tunnelDeleted || !targetTunnelId)) retiredAppsBlockedByTunnel.clear();

  // Fail closed: Access edge protection MUST NOT be stripped while GoodVibes' names still lead through the active tunnel
  // or any tracked retired tunnel.
  const tunnelIngressStillLive = targetTunnelIngressStillLive || retiredTunnelsIngressStillLive;

  // 3. Delete Zero Trust Access ONLY AFTER both DNS deletion AND Tunnel ingress removal / Tunnel deletion
  //    succeeded (fail closed if DNS or Tunnel ingress remains live, or if adopted/pre-existing).
  let accessAppDeleted = false;
  const remainingRetiredAccessAppIds: string[] = [];
  let accessServiceTokenDeleted = false;
  const remainingRetiredServiceTokenIds: string[] = [];

  const accessWithholdReason = (): string => {
    const reasons: string[] = [];
    if (dnsStillPresent) reasons.push('its DNS record is still there');
    if (tunnelIngressStillLive) {
      reasons.push(
        hostsWithUsersRules.size > 0
          ? `you use ${[...hostsWithUsersRules].join(', ')} in your tunnel for something else, too`
          : input.deleteTunnel
            ? 'the tunnel could not be deleted'
            : 'the tunnel stays',
      );
    }
    return reasons.join(' and ');
  };
  const isSignInElsewhere = namesElsewhere.has(managedAccessHost);
  /** Whether another computer, which shares it, still needs this service token. */
  const isTokenInUse = async (tokenId: string, name: string, the: string): Promise<boolean> => {
    const names = await ensureClient()
      .then((api) => letInElsewhere(api, accountId, tokenId, [...(isSignInElsewhere ? [] : [accessAppId]), ...retiredAccessAppIds]))
      .catch(() => []);
    if (names.length === 0) return false;
    steps.push({
      name,
      status: 'warning',
      message: `${the} ${tokenId} stays, because another sign-in of GoodVibes uses it: ${names.join(', ')}.`,
      resourceId: tokenId,
    });
    return true;
  };

  if (input.deleteAccess && accountId) {
    if (accessAppId) {
      if (isSignInElsewhere && !accessAppAdopted) {
        // Here it is no longer needed.
        accessAppDeleted = true;
        steps.push({
          name: 'delete-access-app',
          status: 'warning',
          message: `The sign-in at Cloudflare (Access application ${accessAppId}) stays, because ${shownHostname(managedAccessHost)} leads to another tunnel now.`,
          resourceId: accessAppId,
        });
      } else if (accessAppAdopted) {
        steps.push({
          name: 'delete-access-app',
          status: 'warning',
          message: `The sign-in at Cloudflare (Access application ${accessAppId}) stays, as GoodVibes did not make it.`,
          resourceId: accessAppId,
        });
      } else if (dnsStillPresent || tunnelIngressStillLive) {
        steps.push({
          name: 'delete-access-app',
          status: 'warning',
          message: `The sign-in at Cloudflare (Access application ${accessAppId}) stays, so that GoodVibes is not open to everybody: ${accessWithholdReason()}.`,
          resourceId: accessAppId,
        });
      } else {
        try {
          const api = await ensureClient();
          const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, accessAppId));
          accessAppDeleted = true;
          steps.push({
            name: 'delete-access-app',
            status: 'ok',
            message:
              appRes === 'deleted'
                ? `Deleted Access application ${accessAppId}.`
                : `Access application ${accessAppId} was already removed (404).`,
            resourceId: accessAppId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-access-app',
            status: 'warning',
            message: `The sign-in at Cloudflare (Access application ${accessAppId}) could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: accessAppId,
          });
        }
      }
    }
    for (const retiredId of retiredAccessAppIds) {
      if (dnsStillPresent || tunnelIngressStillLive || retiredAppsBlockedByTunnel.has(retiredId)) {
        remainingRetiredAccessAppIds.push(retiredId);
        const reason =
          dnsStillPresent || tunnelIngressStillLive
            ? accessWithholdReason()
            : 'it is not sure that its name was taken out of your tunnel';
        steps.push({
          name: 'delete-retired-access-app',
          status: 'warning',
          message: `An earlier sign-in at Cloudflare (Access application ${retiredId}) stays, so that GoodVibes is not open to everybody: ${reason}.`,
          resourceId: retiredId,
        });
      } else {
        try {
          const api = await ensureClient();
          const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, retiredId));
          steps.push({
            name: 'delete-retired-access-app',
            status: 'ok',
            message:
              appRes === 'deleted'
                ? `Deleted retired Access application ${retiredId}.`
                : `Retired Access application ${retiredId} was already removed (404).`,
            resourceId: retiredId,
          });
        } catch (err) {
          remainingRetiredAccessAppIds.push(retiredId);
          steps.push({
            name: 'delete-retired-access-app',
            status: 'warning',
            message: `An earlier sign-in at Cloudflare (Access application ${retiredId}) could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: retiredId,
          });
        }
      }
    }
    if (accessServiceTokenId) {
      if (accessServiceTokenAdopted) {
        steps.push({
          name: 'delete-access-service-token',
          status: 'warning',
          message: `The service token ${accessServiceTokenId} stays, as GoodVibes did not make it.`,
          resourceId: accessServiceTokenId,
        });
      } else if (!await isTokenInUse(accessServiceTokenId, 'delete-access-service-token', 'The service token')) {
        try {
          const api = await ensureClient();
          const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, accessServiceTokenId));
          accessServiceTokenDeleted = true;
          steps.push({
            name: 'delete-access-service-token',
            status: 'ok',
            message:
              stRes === 'deleted'
                ? `Deleted Access service token ${accessServiceTokenId}.`
                : `Access service token ${accessServiceTokenId} was already removed (404).`,
            resourceId: accessServiceTokenId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-access-service-token',
            status: 'warning',
            message: `The service token ${accessServiceTokenId} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: accessServiceTokenId,
          });
        }
      }
    }
    for (const retiredStId of retiredServiceTokenIds) {
      if (await isTokenInUse(retiredStId, 'delete-retired-access-service-token', 'The earlier service token')) {
        remainingRetiredServiceTokenIds.push(retiredStId);
        continue;
      }
      try {
        const api = await ensureClient();
        const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, retiredStId));
        steps.push({
          name: 'delete-retired-access-service-token',
          status: 'ok',
          message:
            stRes === 'deleted'
              ? `Deleted retired Access service token ${retiredStId}.`
              : `Retired Access service token ${retiredStId} was already removed (404).`,
          resourceId: retiredStId,
        });
      } catch (err) {
        remainingRetiredServiceTokenIds.push(retiredStId);
        steps.push({
          name: 'delete-retired-access-service-token',
          status: 'warning',
          message: `The earlier service token ${retiredStId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: retiredStId,
        });
      }
    }
    if (sameAccountProvisioned && nextProvisioned?.access) {
      const appGone = !accessAppId || accessAppDeleted;
      const retiredGone = remainingRetiredAccessAppIds.length === 0;
      const stGone = !accessServiceTokenId || accessServiceTokenDeleted;
      const retiredStGone = remainingRetiredServiceTokenIds.length === 0;
      if (appGone && retiredGone && stGone && retiredStGone) {
        const { access: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        const {
          serviceTokenId: _removedSt,
          retiredAppIds: _removedRetired,
          retiredServiceTokenIds: _removedRetiredSt,
          ...baseAccess
        } = nextProvisioned.access;
        void _removedSt;
        void _removedRetired;
        void _removedRetiredSt;
        nextProvisioned = {
          ...nextProvisioned,
          access: {
            ...baseAccess,
            ...(appGone ? { appId: '' } : {}),
            ...(!stGone && nextProvisioned.access.serviceTokenId
              ? { serviceTokenId: nextProvisioned.access.serviceTokenId }
              : {}),
            ...(!retiredGone ? { retiredAppIds: remainingRetiredAccessAppIds } : {}),
            ...(!retiredStGone ? { retiredServiceTokenIds: remainingRetiredServiceTokenIds } : {}),
          },
        };
      }
    }
  }

  // 4. Delete data-plane resources in strict reverse creation order (matching rollbackProvisionedResources):
  //    Secrets Store -> R2 -> KV -> Queues (main queue BEFORE DLQ)
  let secretsStoreDeleted = false;
  const targetSecretsStoreId = sameAccountProvisioned?.secretsStore?.storeId || sameAccountConfig?.secretsStoreId || '';
  const secretsStoreAdopted = Boolean(
    sameAccountProvisioned?.secretsStore?.adopted || !sameAccountProvisioned?.secretsStore?.storeId,
  );
  if (input.deleteSecretsStore && accountId && targetSecretsStoreId) {
    const storeId = targetSecretsStoreId;
    if (secretsStoreAdopted) {
      steps.push({
        name: 'delete-secrets-store',
        status: 'warning',
        message: `The Secrets Store ${sameAccountProvisioned?.secretsStore?.storeName || storeId} stays, as GoodVibes did not make it.`,
        resourceId: storeId,
      });
    } else {
      try {
        const api = await ensureClient();
        const ssRes = await ignoreNotFound(() => api.deleteSecretsStore(accountId, storeId));
        secretsStoreDeleted = true;
        steps.push({
          name: 'delete-secrets-store',
          status: 'ok',
          message:
            ssRes === 'deleted'
              ? `Deleted Secrets Store ${storeId}.`
              : `Secrets Store ${storeId} was already removed (404).`,
          resourceId: storeId,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { secretsStore: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-secrets-store',
          status: 'warning',
          message: `The Secrets Store ${storeId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: storeId,
        });
      }
    }
  }

  if (input.deleteR2 && accountId && sameAccountProvisioned?.r2?.bucketName) {
    const bucketName = sameAccountProvisioned.r2.bucketName;
    if (sameAccountProvisioned.r2.adopted) {
      steps.push({
        name: 'delete-r2-bucket',
        status: 'warning',
        message: `The R2 bucket ${bucketName} stays, as GoodVibes did not make it.`,
        resourceId: bucketName,
      });
    } else {
      try {
        const api = await ensureClient();
        const r2Res = await ignoreNotFound(() => api.deleteR2Bucket(accountId, bucketName));
        steps.push({
          name: 'delete-r2-bucket',
          status: 'ok',
          message:
            r2Res === 'deleted'
              ? `Deleted R2 bucket ${bucketName}.`
              : `R2 bucket ${bucketName} was already removed (404).`,
          resourceId: bucketName,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { r2: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-r2-bucket',
          status: 'warning',
          message: `The R2 bucket ${bucketName} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: bucketName,
        });
      }
    }
  }

  let kvDeleted = false;
  const targetKvId = sameAccountProvisioned?.kv?.namespaceId || sameAccountConfig?.kvNamespaceId || '';
  const kvAdopted = Boolean(
    sameAccountProvisioned?.kv?.adopted || !sameAccountProvisioned?.kv?.namespaceId,
  );
  if (input.deleteKv && accountId && targetKvId) {
    const nsId = targetKvId;
    if (kvAdopted) {
      steps.push({
        name: 'delete-kv-namespace',
        status: 'warning',
        message: `The KV namespace ${nsId} stays, as GoodVibes did not make it.`,
        resourceId: nsId,
      });
    } else {
      try {
        const api = await ensureClient();
        const kvRes = await ignoreNotFound(() => api.deleteKvNamespace(accountId, nsId));
        kvDeleted = true;
        steps.push({
          name: 'delete-kv-namespace',
          status: 'ok',
          message:
            kvRes === 'deleted'
              ? `Deleted KV namespace ${nsId}.`
              : `KV namespace ${nsId} was already removed (404).`,
          resourceId: nsId,
        });
        if (sameAccountProvisioned && nextProvisioned) {
          const { kv: _removed, ...rest } = nextProvisioned;
          void _removed;
          nextProvisioned = rest;
        }
      } catch (err) {
        steps.push({
          name: 'delete-kv-namespace',
          status: 'warning',
          message: `The KV namespace ${nsId} could not be deleted: ${await formatDisableErr(err)}`,
          resourceId: nsId,
        });
      }
    }
  }

  if (input.deleteQueues && accountId && sameAccountProvisioned?.queues) {
    const qInfo = sameAccountProvisioned.queues;
    let mainDeleted = !qInfo.queueId;
    let dlqDeleted = !qInfo.deadLetterQueueId;
    if (qInfo.queueId) {
      if (qInfo.queueAdopted) {
        steps.push({
          name: 'delete-queue',
          status: 'warning',
          message: `The queue ${qInfo.queueName} stays, as GoodVibes did not make it.`,
          resourceId: qInfo.queueId,
        });
      } else {
        try {
          const api = await ensureClient();
          const qRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.queueId));
          mainDeleted = true;
          steps.push({
            name: 'delete-queue',
            status: 'ok',
            message:
              qRes === 'deleted'
                ? `Deleted Queue ${qInfo.queueName}.`
                : `Queue ${qInfo.queueName} was already removed (404).`,
            resourceId: qInfo.queueId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-queue',
            status: 'warning',
            message: `The queue ${qInfo.queueName} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: qInfo.queueId,
          });
        }
      }
    }
    if (qInfo.deadLetterQueueId) {
      if (qInfo.deadLetterQueueAdopted) {
        steps.push({
          name: 'delete-dead-letter-queue',
          status: 'warning',
          message: `The queue ${qInfo.deadLetterQueueName} stays, as GoodVibes did not make it.`,
          resourceId: qInfo.deadLetterQueueId,
        });
      } else {
        try {
          const api = await ensureClient();
          const dlqRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.deadLetterQueueId));
          dlqDeleted = true;
          steps.push({
            name: 'delete-dead-letter-queue',
            status: 'ok',
            message:
              dlqRes === 'deleted'
                ? `Deleted dead-letter Queue ${qInfo.deadLetterQueueName}.`
                : `Dead-letter Queue ${qInfo.deadLetterQueueName} was already removed (404).`,
            resourceId: qInfo.deadLetterQueueId,
          });
        } catch (err) {
          steps.push({
            name: 'delete-dead-letter-queue',
            status: 'warning',
            message: `The queue ${qInfo.deadLetterQueueName} could not be deleted: ${await formatDisableErr(err)}`,
            resourceId: qInfo.deadLetterQueueId,
          });
        }
      }
    }
    if (sameAccountProvisioned && nextProvisioned?.queues) {
      if (mainDeleted && dlqDeleted) {
        const { queues: _removed, ...rest } = nextProvisioned;
        void _removed;
        nextProvisioned = rest;
      } else {
        nextProvisioned = {
          ...nextProvisioned,
          queues: {
            ...nextProvisioned.queues,
            ...(mainDeleted ? { queueId: '' } : {}),
            ...(dlqDeleted ? { deadLetterQueueId: '' } : {}),
          },
        };
      }
    }
  }

  if (accountId && (input.disableCron || input.disableWorkerSubdomain)) {
    const workerName = cleanString(input.workerName) || sameAccountProvisioned?.worker?.name || sameAccountConfig?.workerName || '';
    const workerAdopted = Boolean(
      !sameAccountProvisioned?.worker?.name
        || sameAccountProvisioned.worker.adopted
        || sameAccountProvisioned.worker.name !== workerName,
    );
    if (workerAdopted && workerName) {
      steps.push({
        name: 'disable-worker',
        status: 'warning',
        message: `The Worker ${workerName} stays as it is, as GoodVibes did not make it.`,
        resourceId: workerName,
      });
    } else {
      if (input.disableCron && workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.updateWorkerSchedules(accountId, workerName, []));
          steps.push({ name: 'disable-worker-cron', status: 'ok', message: `Cleared cron schedules for ${workerName}.` });
        } catch (err) {
          steps.push({
            name: 'disable-worker-cron',
            status: 'warning',
            message: `The Worker ${workerName} still runs at its times: ${await formatDisableErr(err)}`,
          });
        }
      }
      if (input.disableWorkerSubdomain && workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.disableWorkerSubdomain(accountId, workerName));
          steps.push({ name: 'disable-worker-subdomain', status: 'ok', message: `Disabled workers.dev subdomain for ${workerName}.` });
        } catch (err) {
          steps.push({
            name: 'disable-worker-subdomain',
            status: 'warning',
            message: `The Worker ${workerName} can still be reached at workers.dev: ${await formatDisableErr(err)}`,
          });
        }
      }
      if (workerName) {
        try {
          const api = await ensureClient();
          await ignoreNotFound(() => api.deleteWorkerSecret(accountId, workerName, WORKER_OPERATOR_TOKEN_SECRET));
        } catch (err) {
          steps.push({
            name: 'delete-worker-secret',
            status: 'warning',
            message: `The key in the Worker ${workerName} could not be deleted: ${await formatDisableErr(err)}`,
          });
        }
      }
    }
  }

  // What a set-up that broke off had begun goes too, whatever leads here before its sign-in. The value of a key that was
  // only begun is lost, so that one is of no use to anybody.
  const begun = ctx.state.begunIn(accountId);
  const inUse = ctx.operationalTokens.readRecord()?.tokenId;
  const begunKinds: readonly (readonly [BegunKind, boolean | undefined])[] = [
    ['dns-record', input.deleteDns],
    ['tunnel', input.deleteTunnel],
    ['access-app', input.deleteAccess],
    ['service-token', input.deleteAccess],
    ['secrets-store', input.deleteSecretsStore],
    ['r2', input.deleteR2],
    ['kv', input.deleteKv],
    ['queue', input.deleteQueues],
    ['key', input.deleteTunnel || input.deleteAccess || input.revokeOperationalToken],
  ];
  for (const [kind, isDeleted] of begunKinds) {
    if (!isDeleted) continue;
    const leadsHere = dnsStillPresent || tunnelIngressStillLive || begun.all('dns-record').length > 0 || begun.all('tunnel').length > 0;
    for (const thing of begun.all(kind)) {
      const what = describeBegun(thing);
      if (kind === 'access-app' && leadsHere) {
        steps.push({ name: 'delete-begun', status: 'warning', message: `${what} stays, so that GoodVibes is not open to everybody: its DNS record or the tunnel is still there.` });
        continue;
      }
      try {
        const wasThere = await removeBegun(await ensureClient(), inUse ? { ...thing, others: [...thing.others ?? [], inUse] } : thing);
        begun.drop(kind, thing.name);
        const message = !wasThere
          ? `${what} is not at Cloudflare.`
          : thing.isUnclear
            ? `${what} was made after all and is deleted.`
            : `${what} was not finished and is deleted.`;
        steps.push({ name: 'delete-begun', status: 'ok', message });
      } catch (err) {
        steps.push({ name: 'delete-begun', status: 'warning', message: `${what} could not be deleted: ${await formatDisableErr(err)}` });
      }
    }
  }

  if (input.persistConfig !== false) {
    const accessFullyCleared = Boolean(
      input.deleteAccess
        && (!accessAppId || accessAppDeleted)
        && remainingRetiredAccessAppIds.length === 0
        && (!accessServiceTokenId || accessServiceTokenDeleted)
        && remainingRetiredServiceTokenIds.length === 0
        && (!sameAccountProvisioned || !nextProvisioned?.access),
    );

    ctx.state.runInTransaction(() => {
      if (tunnelDeleted && deletedTunnelId) {
        ctx.state.deleteTunnel(deletedTunnelId, accountId || undefined);
      }
      for (const retiredTid of deletedRetiredTunnelIds) {
        ctx.state.deleteTunnel(retiredTid, accountId || undefined);
      }
      ctx.state.updateConfig({
        enabled: false,
        ...(sameAccountConfig && tunnelDeleted ? { tunnelId: '', tunnelTokenRef: '' } : {}),
        ...(sameAccountConfig && kvDeleted ? { kvNamespaceId: '' } : {}),
        ...(sameAccountConfig && secretsStoreDeleted ? { secretsStoreId: '' } : {}),
        ...(sameAccountConfig && input.deleteAccess && accessAppDeleted ? { accessAppId: '', accessAppAud: '' } : {}),
        ...(sameAccountConfig && input.deleteAccess && accessServiceTokenDeleted ? { accessServiceTokenId: '', accessServiceTokenRef: '' } : {}),
        ...(sameAccountConfig && accessFullyCleared ? { accessTeamDomain: '', accessTeamFound: '' } : {}),
      });
      if (sameAccountProvisioned !== null) {
        ctx.state.replaceProvisionedIn(accountId, nextProvisioned);
      }
    });
  }

  return { provisioned: nextProvisioned, steps };
}
