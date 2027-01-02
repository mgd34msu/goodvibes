import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved } from '@goodvibes/sandbox';
import { restoreAccessApplicationState } from './access-client.ts';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  DEFAULT_CLOUDFLARE_CONFIG,
  DNS_RECORD_COMMENT,
  TUNNEL_TARGET,
} from './constants.ts';
import { discoverAccounts, resolveZone } from './discovery.ts';
import {
  assertValidAccessTeamDomain,
  cleanString,
  normalizeHostname,
  normalizeProvisionHostnames,
  shownHostname,
  typedHostname,
} from './hostnames.ts';
import {
  ACCOUNT_SCOPED_CONFIG_RESET,
  buildTokenResolverContext,
  clearStaleAccountVaultSecrets,
  createClientWithSecrets,
  tunnelTarget,
  type CloudflareManagerRuntimeContext,
} from './manager-token-ops.ts';
import { canLeadElsewhere, freeTunnelName, otherNames, sharedWith, takeNamesOut, wantedTunnelName } from './own-tunnel.ts';
import { keptPreviewNames, removePreviewNames } from './preview-names.ts';
import {
  configureTunnelIngress,
  createRollbackTracker,
  ensureAccess,
  ensureCnameRecord,
  ensureKvNamespace,
  ensureQueue,
  ensureR2Bucket,
  ensureSecretsStore,
  ensureTunnel,
  previousTunnelConfig,
  persistAccessServiceTokenToVault,
  persistTunnelTokenToVault,
  rollbackProvisionedResources,
} from './resources.ts';
import {
  extractVaultSecretKey,
  resolveComponents,
  resolveTunnelToken,
} from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  CloudflareUnansweredError,
  cloudflareIsOver,
  type CloudflareDnsRecord,
  type CloudflareProvisionInput,
  type CloudflareProvisionResult,
  type CloudflareProvisionStep,
  type CloudflareTunnelConnectorStatus,
} from './types.ts';

/**
 * Full idempotent Cloudflare provisioning workflow:
 * Tunnel -> Ingress Config -> Access Service Token + App + Policies -> DNS CNAME (`<tunnelId>.cfargotunnel.com`) -> Connector start.
 * When Zero Trust Access is requested and not applied, DNS publication, connector startup, and integration enablement are withheld.
 * Supports automatic rollback of newly created resources on failure (`rollbackOnFailure !== false`).
 */
export async function provisionOperation(
  ctx: CloudflareManagerRuntimeContext,
  input: CloudflareProvisionInput,
): Promise<CloudflareProvisionResult> {
  if (ctx.isDisposed() && input.startConnector) throw cloudflareIsOver();
  const steps: CloudflareProvisionStep[] = [];
  const components = resolveComponents({
    workers: false,
    queues: false,
    ...input.components,
  });

  const unsupported: string[] = [];
  if (components.workers) unsupported.push('workers');
  if (components.durableObjects) unsupported.push('durableObjects');
  if (unsupported.length > 0) {
    throw new CloudflareControlPlaneError(
      `GoodVibes doesn't put a Worker of its own at Cloudflare, so this can't be set up here: ${unsupported.join(', ')}.`,
      'CLOUDFLARE_COMPONENT_UNSUPPORTED',
      400,
    );
  }
  const anySelected = Object.values(components).some(Boolean);
  if (!anySelected) {
    throw new CloudflareControlPlaneError(
      'Choose what to set up at Cloudflare: the tunnel, a name for it, or the sign-in.',
      'CLOUDFLARE_NO_COMPONENTS_SELECTED',
      400,
    );
  }

  const dynamicSecrets = new Set<string>();
  const addDynamicSecret = (value: string | undefined | null): void => {
    if (value && value.length >= 4) dynamicSecrets.add(value);
  };
  addDynamicSecret(cleanString(input.apiToken));

  const { client, baseSecrets } = await createClientWithSecrets(ctx, input, () => [...dynamicSecrets]);
  const currentDynamicSecrets = (): readonly string[] => [
    ...baseSecrets,
    ...dynamicSecrets,
    ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
  ];
  const config = ctx.state.readConfig();
  const persist = input.persistConfig !== false;

  const warnings: string[] = [];
  const { accounts, selectedAccount } = await discoverAccounts(client, {
    accountId: input.accountId,
    configuredAccountId: config.accountId,
    warnings,
  });
  ctx.state.noteAccounts(accounts);
  const accountId = cleanString(input.accountId) || selectedAccount?.id || config.accountId;
  if (!accountId) {
    throw new CloudflareControlPlaneError(
      'No Cloudflare account was found with this token. Enter the ID of the account.',
      'CLOUDFLARE_ACCOUNT_REQUIRED',
      400,
    );
  }

  const sameAccountConfig = !config.accountId || config.accountId === accountId ? config : null;
  const sameAccountProvisioned = ctx.state.readProvisionedIn(accountId);
  const needsZone = Boolean(
    components.dns || input.zoneId || input.zoneName || sameAccountConfig?.zoneId || sameAccountConfig?.zoneName,
  );
  const zone = needsZone
    ? await resolveZone(client, {
        accountId,
        zoneId: input.zoneId,
        zoneName: input.zoneName,
        configuredZoneId: sameAccountConfig?.zoneId ?? '',
        configuredZoneName: sameAccountConfig?.zoneName ?? '',
        required: Boolean(components.dns),
      })
    : undefined;

  const typedName = cleanString(input.daemonHostname);
  const { daemonHostname, workerHostname } = normalizeProvisionHostnames({
    zoneName: zone?.name ?? '',
    workerName: cleanString(input.workerName) || sameAccountConfig?.workerName || DEFAULT_CLOUDFLARE_CONFIG.workerName,
    daemonHostname: typedName ? typedHostname(typedName) : sameAccountConfig?.daemonHostname || '',
    isDaemonHostnameTyped: Boolean(typedName),
    workerHostname: cleanString(input.workerHostname) || sameAccountConfig?.workerHostname || '',
    needsDaemonHostname: Boolean(components.zeroTrustTunnel || components.zeroTrustAccess || components.dns),
    needsWorkerHostname: Boolean(components.workers && components.dns),
    steps,
  });

  const normalizedDaemonHostname = normalizeHostname(daemonHostname);
  const prevNormalizedHostname = normalizeHostname(
    sameAccountConfig?.daemonHostname || sameAccountProvisioned?.tunnel?.hostname || '',
  );
  const prevDaemonHostname = shownHostname(prevNormalizedHostname);
  const hostnameChanged = Boolean(
    prevNormalizedHostname && normalizedDaemonHostname && prevNormalizedHostname !== normalizedDaemonHostname,
  );
  const explicitAccessAppId = cleanString(input.accessAppId);
  const configuredPrevAccessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
  if (
    components.zeroTrustAccess
    && explicitAccessAppId
    && hostnameChanged
    && configuredPrevAccessAppId
    && explicitAccessAppId === configuredPrevAccessAppId
  ) {
    throw new CloudflareControlPlaneError(
      `The chosen sign-in is for ${prevDaemonHostname} and is not changed over to ${daemonHostname}. Leave the ID of the Access application empty for a new one, or enter one that is for ${daemonHostname}.`,
      'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH',
      409,
    );
  }

  const rawTeamDomain = cleanString(input.accessTeamDomain) || sameAccountConfig?.accessTeamDomain || '';
  const teamDomain = rawTeamDomain ? assertValidAccessTeamDomain(rawTeamDomain) : '';

  // Fail-closed Access invariant: when the account already has Zero Trust Access configured or previously
  // attempted (or Access inputs are supplied), re-provisioning Tunnel/DNS (or rotating daemonHostname or
  // starting the connector) without `components.zeroTrustAccess: true` is refused unless an active Access
  // application already protects the exact target daemonHostname.
  const accessConfiguredOrAttempted = Boolean(
    sameAccountProvisioned?.access !== undefined
      || cleanString(sameAccountConfig?.accessAppId).length > 0
      || cleanString(sameAccountConfig?.accessServiceTokenId).length > 0
      || cleanString(sameAccountConfig?.accessTeamDomain).length > 0
      || teamDomain.length > 0
      || explicitAccessAppId.length > 0
      || cleanString(input.accessServiceTokenId).length > 0
      || (input.accessAllowedEmails && input.accessAllowedEmails.length > 0)
      || (input.accessAllowedDomains && input.accessAllowedDomains.length > 0)
      || (input.accessPolicies && input.accessPolicies.length > 0),
  );
  const existingAccessAppId =
    cleanString(sameAccountProvisioned?.access?.appId) || cleanString(sameAccountConfig?.accessAppId);
  const existingAccessHostname = normalizeHostname(
    sameAccountProvisioned?.access?.hostname
      || (cleanString(sameAccountConfig?.accessAppId) ? sameAccountConfig?.daemonHostname : ''),
  );
  const existingAccessProtectsTarget = Boolean(
    existingAccessAppId.length > 0
      && normalizedDaemonHostname.length > 0
      && existingAccessHostname.length > 0
      && existingAccessHostname === normalizedDaemonHostname,
  );
  if (
    !components.zeroTrustAccess
    && (components.zeroTrustTunnel || components.dns || Boolean(input.startConnector))
    && accessConfiguredOrAttempted
    && !existingAccessProtectsTarget
  ) {
    throw new CloudflareControlPlaneError(
      existingAccessAppId && existingAccessHostname && normalizedDaemonHostname && existingAccessHostname !== normalizedDaemonHostname
        ? `Nothing was set up: Cloudflare asks for a sign-in at ${shownHostname(existingAccessHostname)}, but not at ${daemonHostname}. Set up the sign-in along with it (components.zeroTrustAccess), or take the sign-in away first.`
        : `Nothing was set up: a sign-in was wanted at Cloudflare before, and there is none at ${daemonHostname || 'the name that leads to GoodVibes'}. Set up the sign-in along with it (components.zeroTrustAccess), or take the sign-in away first.`,
      'CLOUDFLARE_ACCESS_NOT_READY',
      409,
    );
  }

  const rawInputServiceUrl = cleanString(input.tunnelServiceUrl);
  let validatedInputServiceUrl = '';
  if (rawInputServiceUrl) {
    try {
      validatedInputServiceUrl = await assertSafeServiceBaseUrlResolved(
        rawInputServiceUrl,
        TUNNEL_TARGET,
        ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : undefined,
      );
    } catch (err) {
      throw new CloudflareControlPlaneError(
        err instanceof Error ? err.message : String(err),
        'CLOUDFLARE_INVALID_SERVICE_URL',
        400,
      );
    }
  }

  const rawConfigServiceUrl = tunnelTarget(ctx);
  let validatedFallbackServiceUrl = '';
  if (components.zeroTrustTunnel && !validatedInputServiceUrl && rawConfigServiceUrl) {
    try {
      validatedFallbackServiceUrl = await assertSafeServiceBaseUrlResolved(
        rawConfigServiceUrl,
        TUNNEL_TARGET,
        ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : undefined,
      );
    } catch (err) {
      throw new CloudflareControlPlaneError(
        err instanceof Error ? err.message : String(err),
        'CLOUDFLARE_INVALID_SERVICE_URL',
        400,
      );
    }
  }
  const resolvedTunnelServiceUrl = validatedInputServiceUrl || validatedFallbackServiceUrl;

  const rollbackTracker = createRollbackTracker(persist ? ctx.state.begunIn(accountId) : undefined);
  const dnsRecords: CloudflareDnsRecord[] = [];
  const adoptedDnsHostnames = new Set<string>();
  let queuesOutcome:
    | {
        readonly queueId: string;
        readonly queueName: string;
        readonly queueAdopted?: boolean | undefined;
        readonly deadLetterQueueId: string;
        readonly deadLetterQueueName: string;
        readonly deadLetterQueueAdopted?: boolean | undefined;
      }
    | undefined;
  let kvOutcome: { readonly namespaceId: string; readonly title: string; readonly adopted?: boolean | undefined } | undefined;
  let r2Outcome: { readonly bucketName: string; readonly adopted?: boolean | undefined } | undefined;
  let secretsStoreOutcome:
    | { readonly storeId: string; readonly storeName: string; readonly adopted?: boolean | undefined }
    | undefined;
  let tunnelOutcome: Awaited<ReturnType<typeof ensureTunnel>> | undefined;
  /** What else leads through the tunnel used until now, when GoodVibes leaves that to another computer. */
  let sharedTunnel: Awaited<ReturnType<typeof sharedWith>>;
  const ownNames = new Set(
    [normalizedDaemonHostname, prevNormalizedHostname, sameAccountProvisioned?.tunnel?.hostname, ...(sameAccountProvisioned?.dns ?? []).map(({ name }) => name)]
      .map(normalizeHostname)
      .filter(Boolean),
  );
  let tunnelTokenRef: string | undefined;
  let tunnelRetiredHostnameConfirmed = false;
  let tunnelKeepsRetiredHostname = false;
  let abortedNewTunnel = false;
  let accessOutcome: Awaited<ReturnType<typeof ensureAccess>> | undefined;
  let accessTeamFound = '';
  let connectorStarted = false;
  let transactionCommitted = false;
  /** What is being made right now. Cloudflare's own words don't say it when it refuses. */
  let making: string | undefined;

  try {
    if (components.queues) {
      const dlqName = cleanString(input.deadLetterQueueName) || sameAccountConfig?.deadLetterQueueName || DEFAULT_CLOUDFLARE_CONFIG.deadLetterQueueName;
      const qName = cleanString(input.queueName) || sameAccountConfig?.queueName || DEFAULT_CLOUDFLARE_CONFIG.queueName;
      making = `the queue ${qName}`;
      const dlq = await ensureQueue(client, {
        accountId,
        queueName: dlqName,
        stepName: 'dead-letter-queue',
        steps,
        rollback: rollbackTracker,
      });
      const queue = await ensureQueue(client, {
        accountId,
        queueName: qName,
        stepName: 'queue',
        steps,
        rollback: rollbackTracker,
      });
      const wasOwnedQueue =
        sameAccountProvisioned?.queues?.queueId === queue.queueId && !sameAccountProvisioned.queues.queueAdopted;
      const wasOwnedDlq =
        sameAccountProvisioned?.queues?.deadLetterQueueId === dlq.queueId
        && !sameAccountProvisioned.queues.deadLetterQueueAdopted;
      const queueAdopted = !queue.created && !wasOwnedQueue;
      const deadLetterQueueAdopted = !dlq.created && !wasOwnedDlq;
      queuesOutcome = {
        queueId: queue.queueId,
        queueName: queue.queueName || qName,
        ...(queueAdopted ? { queueAdopted: true } : {}),
        deadLetterQueueId: dlq.queueId,
        deadLetterQueueName: dlq.queueName || dlqName,
        ...(deadLetterQueueAdopted ? { deadLetterQueueAdopted: true } : {}),
      };
    }

    if (components.kv) {
      const kvName = cleanString(input.kvNamespaceName) || sameAccountConfig?.kvNamespaceName || DEFAULT_CLOUDFLARE_CONFIG.kvNamespaceName;
      const kvId = cleanString(input.kvNamespaceId) || sameAccountConfig?.kvNamespaceId || undefined;
      making = `the KV namespace ${kvName}`;
      const kv = await ensureKvNamespace(client, {
        accountId,
        namespaceName: kvName,
        configuredNamespaceId: kvId,
        steps,
        rollback: rollbackTracker,
      });
      const wasOwnedKv =
        sameAccountProvisioned?.kv?.namespaceId === kv.id && !sameAccountProvisioned.kv.adopted;
      const kvAdopted = !kv.created && !wasOwnedKv;
      kvOutcome = {
        namespaceId: kv.id,
        title: kv.title || kvName,
        ...(kvAdopted ? { adopted: true } : {}),
      };
    }

    if (components.r2) {
      const bucketName = cleanString(input.r2BucketName) || sameAccountConfig?.r2BucketName || DEFAULT_CLOUDFLARE_CONFIG.r2BucketName;
      making = `the R2 bucket ${bucketName}`;
      const bucket = await ensureR2Bucket(client, {
        accountId,
        bucketName,
        steps,
        rollback: rollbackTracker,
      });
      const wasOwnedR2 =
        sameAccountProvisioned?.r2?.bucketName === bucket.name && !sameAccountProvisioned.r2.adopted;
      const r2Adopted = !bucket.created && !wasOwnedR2;
      r2Outcome = {
        bucketName: bucket.name,
        ...(r2Adopted ? { adopted: true } : {}),
      };
    }

    if (components.secretsStore) {
      const storeName = cleanString(input.secretsStoreName) || sameAccountConfig?.secretsStoreName || DEFAULT_CLOUDFLARE_CONFIG.secretsStoreName;
      const storeId = cleanString(input.secretsStoreId) || sameAccountConfig?.secretsStoreId || undefined;
      making = `the Secrets Store ${storeName}`;
      const store = await ensureSecretsStore(client, {
        accountId,
        storeName,
        configuredStoreId: storeId,
        steps,
        rollback: rollbackTracker,
      });
      const wasOwnedStore =
        sameAccountProvisioned?.secretsStore?.storeId === store.id
        && !sameAccountProvisioned.secretsStore.adopted;
      const adopted = !store.created && !wasOwnedStore;
      secretsStoreOutcome = {
        storeId: store.id,
        storeName: store.name || storeName,
        ...(adopted ? { adopted: true } : {}),
      };
    }

    // Ensure tunnel record exists first (so rollback handles it on downstream errors),
    // while strictly deferring live ingress publication until Zero Trust Access is active
    // and deferring vault token overwrite until Access & DNS both succeed.
    if (components.zeroTrustTunnel) {
      const explicitInputTunnelId = cleanString(input.tunnelId);
      const priorConfiguredTunnelId =
        cleanString(sameAccountProvisioned?.tunnel?.id) || cleanString(sameAccountConfig?.tunnelId);
      const switchingTunnelId = Boolean(
        explicitInputTunnelId && priorConfiguredTunnelId && explicitInputTunnelId !== priorConfiguredTunnelId,
      );
      const inheritedTunnelTokenRef = switchingTunnelId
        ? undefined
        : (sameAccountConfig?.tunnelTokenRef || undefined);
      const typedTunnelName = cleanString(input.tunnelName);
      // The form on the page sends the name it shows also when nobody changed it.
      const isOtherTunnelTyped = Boolean(typedTunnelName && config.tunnelName && typedTunnelName !== config.tunnelName);
      const keptTunnelId = explicitInputTunnelId || isOtherTunnelTyped ? '' : cleanString(sameAccountConfig?.tunnelId);
      if (keptTunnelId && persist && components.dns && zone && daemonHostname) {
        sharedTunnel = await sharedWith(client, {
          accountId,
          tunnelId: keptTunnelId,
          name: config.tunnelName,
          isFound: sameAccountProvisioned?.tunnel?.adopted === true,
          own: ownNames,
        });
        if (sharedTunnel && !await canLeadElsewhere(client, zone.id, daemonHostname)) {
          sharedTunnel = undefined;
          steps.push({
            name: 'zero-trust-tunnel-shared',
            status: 'warning',
            message: `GoodVibes may share the tunnel ${config.tunnelName} with another computer, and then Cloudflare can bring your requests to that one. It can't have a tunnel of its own here, because it did not make the DNS record ${daemonHostname}. Delete that record at Cloudflare and set it up again.`,
          });
        }
      }
      const wanted = wantedTunnelName({ typed: typedTunnelName, kept: config.tunnelName, hasTunnel: Boolean(config.tunnelId), computer: ctx.computer });
      making = `the tunnel ${wanted.name}`;
      tunnelOutcome = await ensureTunnel(client, {
        accountId,
        tunnelName: wanted.name,
        ...(wanted.isChosen ? {} : { findFreeName: () => freeTunnelName(client, { accountId, name: wanted.name, own: ownNames, begun: rollbackTracker.begun }) }),
        tunnelId: explicitInputTunnelId || undefined,
        keptTunnelId: (sharedTunnel ? '' : keptTunnelId) || undefined,
        daemonHostname: daemonHostname || undefined,
        retireHostname: persist && hostnameChanged ? prevDaemonHostname : undefined,
        tunnelServiceUrl: resolvedTunnelServiceUrl || undefined,
        dnsLookupFn: ctx.dnsLookupFn,
        tokenRef: cleanString(input.tunnelTokenRef) || inheritedTunnelTokenRef,
        skipIngressConfig: Boolean(components.zeroTrustAccess),
        skipVaultTokenWrite: true,
        persist,
        returnGeneratedSecrets: input.returnGeneratedSecrets,
        secretStore: ctx.secretStore,
        steps,
        rollback: rollbackTracker,
        onSecret: addDynamicSecret,
      });
      tunnelTokenRef = tunnelOutcome.tokenRef;
      tunnelRetiredHostnameConfirmed = tunnelOutcome.retiredHostnameConfirmed;
      tunnelKeepsRetiredHostname = tunnelOutcome.keepsRetiredHostname === true;
      addDynamicSecret(tunnelOutcome.connectorToken);
      addDynamicSecret(tunnelOutcome.token);
    }

    // Access runs STRICTLY BEFORE tunnel ingress publication, DNS publication, and connector startup:
    // the daemon hostname is NEVER routed through the tunnel before requested Access protection is active.
    // Vault writes for newly minted Access service tokens are deferred until Access, Ingress, and DNS succeed.
    let accessServiceTokenRef: string | undefined;
    const explicitInputServiceTokenId = cleanString(input.accessServiceTokenId);
    const explicitInputServiceTokenRef = cleanString(input.accessServiceTokenRef);
    const priorConfiguredServiceTokenId =
      cleanString(sameAccountProvisioned?.access?.serviceTokenId)
      || cleanString(sameAccountConfig?.accessServiceTokenId);
    const switchingServiceTokenId = Boolean(
      explicitInputServiceTokenId
      && priorConfiguredServiceTokenId
      && explicitInputServiceTokenId !== priorConfiguredServiceTokenId,
    );
    const inheritedServiceTokenRef = switchingServiceTokenId
      ? undefined
      : (sameAccountConfig?.accessServiceTokenRef || undefined);
    if (components.zeroTrustAccess) {
      // It is only for checking a sign-in, so a key that may not read it is good enough.
      const findingTeam = persist && !teamDomain ? client.readAccessTeam(accountId).catch(() => '') : '';
      making = `the sign-in for ${daemonHostname || 'GoodVibes'}`;
      accessOutcome = await ensureAccess(client, {
        accountId,
        daemonHostname,
        accessAppId: explicitAccessAppId || undefined,
        keptApp: configuredPrevAccessAppId
          ? {
              id: configuredPrevAccessAppId,
              isOwn: sameAccountProvisioned?.access?.appId === configuredPrevAccessAppId && !sameAccountProvisioned.access.appAdopted,
            }
          : undefined,
        accessServiceTokenId: explicitInputServiceTokenId || sameAccountConfig?.accessServiceTokenId || sameAccountProvisioned?.access?.serviceTokenId || undefined,
        isServiceTokenFound: !explicitInputServiceTokenId && sameAccountProvisioned?.access?.serviceTokenAdopted === true,
        computer: ctx.computer,
        accessServiceTokenRef: explicitInputServiceTokenRef || inheritedServiceTokenRef,
        allowedEmails: input.accessAllowedEmails,
        allowedDomains: input.accessAllowedDomains,
        policies: input.accessPolicies,
        ownPolicyIds: sameAccountProvisioned?.access?.policyIds,
        zone,
        skipVaultTokenWrite: true,
        persist,
        returnGeneratedSecrets: input.returnGeneratedSecrets,
        secretStore: ctx.secretStore,
        steps,
        rollback: rollbackTracker,
        onSecret: addDynamicSecret,
        nowMs: ctx.nowFn(),
      });
      accessServiceTokenRef = accessOutcome.serviceTokenRef;
      addDynamicSecret(accessOutcome.generatedClientSecret);
      addDynamicSecret(accessOutcome.credentials?.clientSecret);
      accessTeamFound = await findingTeam;
    }

    const accessApplied = Boolean(accessOutcome?.appId);
    const accessBlocked = Boolean(components.zeroTrustAccess && !accessApplied);
    let tunnelIngressBlocked = Boolean(tunnelOutcome?.ingressBlocked);

    // Publish tunnel ingress ONLY after requested Zero Trust Access protection succeeded.
    if (components.zeroTrustTunnel && components.zeroTrustAccess && tunnelOutcome && !accessBlocked) {
      making = `the tunnel ${tunnelOutcome.name}`;
      const ingressOutcome = await configureTunnelIngress(client, {
        accountId,
        tunnelId: tunnelOutcome.id,
        isNew: tunnelOutcome.isNew,
        daemonHostname: daemonHostname || undefined,
        retireHostname: persist && hostnameChanged ? prevDaemonHostname : undefined,
        serviceUrl: tunnelOutcome.serviceUrl || resolvedTunnelServiceUrl || undefined,
        steps,
        rollback: rollbackTracker,
      });
      tunnelRetiredHostnameConfirmed = ingressOutcome.retiredHostnameConfirmed;
      tunnelKeepsRetiredHostname = ingressOutcome.keepsRetiredHostname === true;
      if (ingressOutcome.ingressBlocked) {
        tunnelIngressBlocked = true;
      }
    }

    making = undefined;
    const problems: string[] = [];
    const revertUpdatedTunnelConfigs = async (reasonLabel: string): Promise<boolean> => {
      if (rollbackTracker.updatedTunnelConfigs.length === 0) return true;
      const remaining: typeof rollbackTracker.updatedTunnelConfigs = [];
      let allReverted = true;
      for (const cfg of [...rollbackTracker.updatedTunnelConfigs].reverse()) {
        try {
          await client.updateTunnelConfiguration(cfg.accountId, cfg.tunnelId, previousTunnelConfig(cfg), cfg.previousIngress);
          steps.push({
            name: 'zero-trust-tunnel-config-revert',
            status: 'ok',
            message: `Reverted Tunnel ingress changes for ${cfg.hostname} because ${reasonLabel}.`,
            resourceId: cfg.tunnelId,
          });
        } catch (revertErr) {
          allReverted = false;
          remaining.unshift(cfg);
          steps.push({
            name: 'zero-trust-tunnel-config-revert',
            status: 'warning',
            message: `${cfg.hostname} could not be set back in the tunnel to what it was: ${redactLocalText(revertErr instanceof Error ? revertErr.message : String(revertErr), currentDynamicSecrets())}`,
            resourceId: cfg.tunnelId,
          });
        }
      }
      rollbackTracker.updatedTunnelConfigs.length = 0;
      rollbackTracker.updatedTunnelConfigs.push(...remaining);
      return allReverted;
    };
    if (accessBlocked) {
      problems.push(
        `The sign-in at Cloudflare could not be set up for ${daemonHostname || 'the name on the internet'}, and without it anybody could open GoodVibes there.`,
      );
      await revertUpdatedTunnelConfigs('Zero Trust Access protection was not applied');
    }
    if (tunnelIngressBlocked) {
      problems.push(
        `It could not be read where ${daemonHostname || 'the name on the internet'} leads now, so nothing was changed in the tunnel.`,
      );
    }

    let newDaemonDnsRecord: CloudflareDnsRecord | null = null;
    if (components.dns && zone) {
      if (daemonHostname && tunnelOutcome) {
        if (accessBlocked) {
          steps.push({
            name: 'dns-daemon-cname',
            status: 'warning',
            message: `${daemonHostname} was not put on the internet, because Cloudflare doesn't ask for a sign-in there yet. Put that right and set it up again.`,
          });
        } else if (tunnelIngressBlocked) {
          steps.push({
            name: 'dns-daemon-cname',
            status: 'warning',
            message: `${daemonHostname} was not put on the internet, because it could not be read where the names of the tunnel lead now.`,
          });
        } else {
          making = `the DNS record ${daemonHostname}`;
          const ensuredDns = await ensureCnameRecord(client, {
            zoneId: zone.id,
            hostname: daemonHostname,
            target: tunnelOutcome.cnameTarget,
            steps,
            stepName: 'dns-daemon-cname',
            rollback: rollbackTracker,
          });
          if (ensuredDns) {
            const { adopted: isAdoptedDns, ...cleanDnsRecord } = ensuredDns;
            if (isAdoptedDns) {
              adoptedDnsHostnames.add(normalizeHostname(cleanDnsRecord.name));
            }
            newDaemonDnsRecord = cleanDnsRecord;
            dnsRecords.push(cleanDnsRecord);
          }
          making = undefined;
        }
      }
    }

    const dnsBlocked = Boolean(
      components.dns
        && zone
        && daemonHostname
        && tunnelOutcome
        && !accessBlocked
        && !tunnelIngressBlocked
        && !newDaemonDnsRecord,
    );
    const dnsRotationBlocked = Boolean(hostnameChanged && dnsBlocked);
    const hostnamePublicationBlocked = accessBlocked || tunnelIngressBlocked || dnsBlocked;
    const abortedRotationAccessAppIds: string[] = [];
    const abortedServiceTokenIds: string[] = [];
    let abortedCreatedAccessApp = false;
    let abortedNewServiceToken = false;

    if (dnsBlocked || tunnelIngressBlocked) {
      if (dnsRotationBlocked) {
        problems.push(
          `${daemonHostname} has a DNS record already that leads somewhere else, so ${prevDaemonHostname} stays the name for GoodVibes.`,
        );
      } else if (dnsBlocked) {
        problems.push(
          `${daemonHostname} has a DNS record already that leads somewhere else. Delete it at Cloudflare or take another name.`,
        );
      }
      const tunnelIngressReverted = await revertUpdatedTunnelConfigs(
        dnsBlocked
          ? `DNS CNAME publication for ${daemonHostname} was blocked by an existing conflicting record`
          : `existing Tunnel ingress rules for ${daemonHostname || 'the daemon hostname'} could not be read`,
      );
      const createdApp = rollbackTracker.createdAccessApp;
      if (createdApp?.appId) {
        if (!tunnelIngressReverted) {
          // Fail closed: NEVER strip Zero Trust Access while the tunnel ingress rule for this
          // hostname could not be reverted! Track the app in retiredAppIds for disable().
          abortedRotationAccessAppIds.push(createdApp.appId);
          rollbackTracker.createdAccessApp = undefined;
          abortedCreatedAccessApp = true;
          steps.push({
            name: 'zero-trust-access-app-revert',
            status: 'warning',
            message: `The new sign-in for ${daemonHostname} (Access application) stays, because the tunnel could not be set back. It is deleted when you switch this off and delete everything.`,
            resourceId: createdApp.appId,
          });
        } else {
          try {
            await client.deleteAccessApplication(createdApp.accountId, createdApp.appId);
            rollbackTracker.createdAccessApp = undefined;
            abortedCreatedAccessApp = true;
            steps.push({
              name: 'zero-trust-access-app-revert',
              status: 'ok',
              message: `Deleted the replacement Access application for ${daemonHostname} because provisioning was blocked.`,
              resourceId: createdApp.appId,
            });
          } catch (delErr) {
            if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
              rollbackTracker.createdAccessApp = undefined;
              abortedCreatedAccessApp = true;
              steps.push({
                name: 'zero-trust-access-app-revert',
                status: 'ok',
                message: `The replacement Access application for ${daemonHostname} was already removed (404).`,
                resourceId: createdApp.appId,
              });
            } else {
              abortedRotationAccessAppIds.push(createdApp.appId);
              abortedCreatedAccessApp = true;
              steps.push({
                name: 'zero-trust-access-app-revert',
                status: 'warning',
                message: `The new sign-in (Access application ${createdApp.appId}) stays until you switch this off and delete everything, because it could not be deleted: ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
                resourceId: createdApp.appId,
              });
            }
          }
        }
      }
      if (tunnelIngressReverted && rollbackTracker.updatedAccessApps.length > 0) {
        for (const updatedApp of [...rollbackTracker.updatedAccessApps].reverse()) {
          try {
            await restoreAccessApplicationState(
              client,
              updatedApp.accountId,
              updatedApp.previousApp,
              updatedApp.previousPolicies,
              { restoreApp: updatedApp.appMutated !== false },
            );
            steps.push({
              name: 'zero-trust-access-app-revert',
              status: 'ok',
              message: `Restored previous Access application ${updatedApp.appId} and policies after blocked provisioning.`,
              resourceId: updatedApp.appId,
            });
          } catch (restoreErr) {
            steps.push({
              name: 'zero-trust-access-app-revert',
              status: 'warning',
              message: `The sign-in (Access application ${updatedApp.appId}) could not be set back to what it was: ${redactLocalText(restoreErr instanceof Error ? restoreErr.message : String(restoreErr), currentDynamicSecrets())}`,
              resourceId: updatedApp.appId,
            });
          }
        }
        rollbackTracker.updatedAccessApps.length = 0;
      }
    }

    if (hostnamePublicationBlocked && rollbackTracker.createdAccessServiceToken?.tokenId) {
      const createdSt = rollbackTracker.createdAccessServiceToken;
      try {
        await client.deleteAccessServiceToken(createdSt.accountId, createdSt.tokenId);
        rollbackTracker.createdAccessServiceToken = undefined;
        abortedNewServiceToken = true;
        steps.push({
          name: 'zero-trust-access-service-token-revert',
          status: 'ok',
          message: `Deleted newly created Access service token ${createdSt.tokenId} because provisioning was blocked.`,
          resourceId: createdSt.tokenId,
        });
      } catch (delErr) {
        if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
          rollbackTracker.createdAccessServiceToken = undefined;
          abortedNewServiceToken = true;
          steps.push({
            name: 'zero-trust-access-service-token-revert',
            status: 'ok',
            message: `Newly created Access service token ${createdSt.tokenId} was already removed (404).`,
            resourceId: createdSt.tokenId,
          });
        } else {
          abortedServiceTokenIds.push(createdSt.tokenId);
          abortedNewServiceToken = true;
          steps.push({
            name: 'zero-trust-access-service-token-revert',
            status: 'warning',
            message: `The new service token ${createdSt.tokenId} stays until you switch this off and delete everything, because it could not be deleted: ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
            resourceId: createdSt.tokenId,
          });
        }
      }
    }

    let wroteTunnelToken = false;
    let wroteDefaultTunnelToken = false;
    let wroteAccessServiceToken = false;
    let wroteDefaultAccessToken = false;
    const abortedReplacementTunnelIds: string[] = [];
    const explicitInputTunnelTokenRef = cleanString(input.tunnelTokenRef);
    const prevTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
    if (hostnamePublicationBlocked && tunnelOutcome?.created && prevTunnelId && prevTunnelId !== tunnelOutcome.id) {
      // Avoid clobbering a working previous tunnel when a replacement tunnel cannot be activated:
      // delete the unused newly created tunnel and keep the previous tunnel config & vault token intact.
      try {
        await client.deleteTunnel(accountId, tunnelOutcome.id);
        rollbackTracker.createdTunnel = undefined;
        abortedNewTunnel = true;
        steps.push({
          name: 'zero-trust-tunnel-revert',
          status: 'ok',
          message: `Deleted newly created Zero Trust Tunnel ${tunnelOutcome.id} because provisioning was blocked; preserved previous tunnel ${prevTunnelId}.`,
          resourceId: tunnelOutcome.id,
        });
      } catch (delErr) {
        if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
          rollbackTracker.createdTunnel = undefined;
          abortedNewTunnel = true;
        } else {
          abortedReplacementTunnelIds.push(tunnelOutcome.id);
          abortedNewTunnel = true;
          steps.push({
            name: 'zero-trust-tunnel-revert',
            status: 'warning',
            message: `The new tunnel ${tunnelOutcome.id} stays until you switch this off and delete everything, because it could not be deleted: ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
            resourceId: tunnelOutcome.id,
          });
        }
      }
    } else if (tunnelOutcome && !hostnamePublicationBlocked && tunnelOutcome.connectorToken) {
      // Never carry a previous tunnel's custom tunnelTokenRef into a different active tunnel
      // (including indirect switches by tunnelName without an explicit input.tunnelId).
      const tunnelTokenRefForPersist =
        prevTunnelId && tunnelOutcome.id !== prevTunnelId && !explicitInputTunnelTokenRef
          ? undefined
          : tunnelTokenRef;
      const tunnelPersistRes = await persistTunnelTokenToVault({
        token: tunnelOutcome.connectorToken,
        created: tunnelOutcome.created,
        tokenRef: tunnelTokenRefForPersist,
        persist,
        secretStore: ctx.secretStore,
        steps,
        rollback: rollbackTracker,
      });
      tunnelTokenRef = tunnelPersistRes.ref;
      wroteTunnelToken = tunnelPersistRes.wroteToVault;
      if (wroteTunnelToken && extractVaultSecretKey(tunnelTokenRef) === CLOUDFLARE_TUNNEL_TOKEN_KEY) {
        wroteDefaultTunnelToken = true;
      }
    }

    if (!hostnamePublicationBlocked && accessOutcome?.generatedCredentials) {
      const accessPersistRes = await persistAccessServiceTokenToVault({
        credentials: accessOutcome.generatedCredentials,
        serviceTokenRef: accessServiceTokenRef,
        persist,
        secretStore: ctx.secretStore,
        steps,
        rollback: rollbackTracker,
      });
      accessServiceTokenRef = accessPersistRes.ref;
      wroteAccessServiceToken = accessPersistRes.wroteToVault;
      if (wroteAccessServiceToken && extractVaultSecretKey(accessServiceTokenRef) === CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) {
        wroteDefaultAccessToken = true;
      }
    }

    const tunnelChangedWithoutFreshVaultToken = Boolean(
      !hostnamePublicationBlocked
      && !abortedNewTunnel
      && prevTunnelId
      && tunnelOutcome
      && tunnelOutcome.id !== prevTunnelId
      && !wroteTunnelToken
      && !explicitInputTunnelTokenRef,
    );
    if (tunnelChangedWithoutFreshVaultToken) {
      tunnelTokenRef = undefined;
      if (sameAccountConfig?.tunnelTokenRef) {
        steps.push({
          name: 'zero-trust-tunnel-token-ref-cleared',
          status: 'warning',
          message: `The key of the earlier tunnel ${prevTunnelId} is no longer used. For the tunnel ${tunnelOutcome!.id}, which is used now, none is saved yet.`,
          resourceId: tunnelOutcome!.id,
        });
      }
    }

    let connectorStatus: CloudflareTunnelConnectorStatus | undefined;
    if (input.startConnector && tunnelOutcome) {
      if (accessBlocked) {
        steps.push({
          name: 'tunnel-connector',
          status: 'warning',
          message: `The tunnel was not opened, because Cloudflare doesn't ask for a sign-in at ${daemonHostname || 'the name on the internet'} yet.`,
        });
      } else if (tunnelIngressBlocked) {
        steps.push({
          name: 'tunnel-connector',
          status: 'warning',
          message: `The tunnel was not opened, because it could not be read where ${daemonHostname || 'the name on the internet'} leads now.`,
        });
      } else if (dnsBlocked) {
        steps.push({
          name: 'tunnel-connector',
          status: 'warning',
          message: `The tunnel was not opened, because ${daemonHostname} has a DNS record already that leads somewhere else.`,
        });
      } else if (
        (accessConfiguredOrAttempted || components.zeroTrustAccess)
        && !((!abortedCreatedAccessApp && Boolean(accessOutcome?.appId)) || existingAccessProtectsTarget)
      ) {
        steps.push({
          name: 'tunnel-connector',
          status: 'warning',
          message: `The tunnel was not opened, because Cloudflare asks for no sign-in at ${daemonHostname || 'the name on the internet'}.`,
        });
      } else {
        if (ctx.isDisposed()) throw cloudflareIsOver();
        const tokenForConnector =
          tunnelOutcome.connectorToken
          ?? tunnelOutcome.token
          ?? (await resolveTunnelToken(buildTokenResolverContext(ctx), tunnelTokenRef)).value;
        addDynamicSecret(tokenForConnector);
        if (tokenForConnector) {
          if (ctx.isDisposed()) throw cloudflareIsOver();
          connectorStatus = await ctx.connector.start({ tunnelId: tunnelOutcome.id, token: tokenForConnector });
          connectorStarted = true;
        }
      }
    }

    const prevAccessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
    const prevAccessAppAdopted = Boolean(
      sameAccountProvisioned?.access?.appAdopted || !sameAccountProvisioned?.access?.appId,
    );
    const effectiveAccessAppId = abortedCreatedAccessApp ? undefined : accessOutcome?.appId;
    const effectiveAccessAud = abortedCreatedAccessApp ? undefined : accessOutcome?.aud;
    const effectiveServiceTokenId = abortedNewServiceToken ? undefined : accessOutcome?.serviceTokenId;
    const serviceTokenChanged = Boolean(
      priorConfiguredServiceTokenId
      && effectiveServiceTokenId
      && effectiveServiceTokenId !== priorConfiguredServiceTokenId,
    );
    const serviceTokenChangedWithoutFreshVaultToken = Boolean(
      !hostnamePublicationBlocked
      && !abortedNewServiceToken
      && serviceTokenChanged
      && !wroteAccessServiceToken
      && !explicitInputServiceTokenRef,
    );
    const effectiveServiceTokenRef =
      abortedNewServiceToken || serviceTokenChangedWithoutFreshVaultToken
        ? undefined
        : accessServiceTokenRef;
    if (serviceTokenChangedWithoutFreshVaultToken && sameAccountConfig?.accessServiceTokenRef) {
      steps.push({
        name: 'zero-trust-access-service-token-ref-cleared',
        status: 'warning',
        message: `The earlier service token ${priorConfiguredServiceTokenId} is no longer used. For the one that is used now no key is saved yet.`,
        resourceId: effectiveServiceTokenId,
      });
    }
    const shouldRetirePrevAccessApp = Boolean(
      persist
        && hostnameChanged
        && !hostnamePublicationBlocked
        && prevAccessAppId
        && effectiveAccessAppId
        && prevAccessAppId !== effectiveAccessAppId,
    );
    const prevHostnameDnsRecords = (sameAccountProvisioned?.dns ?? []).filter(
      (r) => normalizeHostname(r.name) === prevNormalizedHostname,
    );
    const isPrevTunnelGone = tunnelOutcome?.isKeptGone === true && sameAccountConfig?.tunnelId === prevTunnelId;
    let prevTunnelIngressRetirementConfirmed = Boolean(
      !prevTunnelId
        || isPrevTunnelGone
        || (components.zeroTrustTunnel
          && tunnelOutcome
          && tunnelOutcome.id === prevTunnelId
          && tunnelRetiredHostnameConfirmed),
    );
    const pendingRetiredAccessAppIds = [
      ...new Set([
        ...(sameAccountProvisioned?.access?.retiredAppIds ?? []).filter(
          (id) => Boolean(id) && id !== (hostnamePublicationBlocked ? prevAccessAppId : effectiveAccessAppId),
        ),
        ...(shouldRetirePrevAccessApp && !prevAccessAppAdopted ? [prevAccessAppId] : []),
        ...abortedRotationAccessAppIds,
      ]),
    ];

    const ok = problems.length === 0;
    if (!ok) {
      steps.push({
        name: 'switch-on',
        status: 'warning',
        message: `GoodVibes can't be reached through Cloudflare yet. ${problems.join(' ')}`,
      });
    }

    const tunnelAdopted = Boolean(
      tunnelOutcome
        && !tunnelOutcome.created
        && !(sameAccountProvisioned?.tunnel?.id === tunnelOutcome.id && !sameAccountProvisioned.tunnel.adopted),
    );
    const accessAppAdopted = Boolean(
      effectiveAccessAppId
        && !accessOutcome?.appCreated
        && !(sameAccountProvisioned?.access?.appId === effectiveAccessAppId && !sameAccountProvisioned.access.appAdopted),
    );
    const accessServiceTokenAdopted = Boolean(
      effectiveServiceTokenId
        && !accessOutcome?.serviceTokenCreated
        && !(
          sameAccountProvisioned?.access?.serviceTokenId === effectiveServiceTokenId
          && !sameAccountProvisioned.access.serviceTokenAdopted
        ),
    );
    const effectiveTunnelToPersist = abortedNewTunnel ? undefined : tunnelOutcome;
    const accountChanged = Boolean(config.accountId && config.accountId !== accountId);

    if (persist) {
      if (accountChanged) {
        const preserveKeys = new Set<string>();
        if (wroteDefaultTunnelToken) preserveKeys.add(CLOUDFLARE_TUNNEL_TOKEN_KEY);
        if (!hostnamePublicationBlocked && tunnelTokenRef) {
          const k = extractVaultSecretKey(tunnelTokenRef);
          if (k) preserveKeys.add(k);
        }
        if (wroteDefaultAccessToken) preserveKeys.add(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
        if (!hostnamePublicationBlocked && effectiveServiceTokenRef) {
          const k = extractVaultSecretKey(effectiveServiceTokenRef);
          if (k) preserveKeys.add(k);
        }
        await clearStaleAccountVaultSecrets(ctx, config, {
          preserveKeys,
          rollback: rollbackTracker,
        });
      }

      const clearStaleOpTokenRef =
        accountChanged && extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY;
      const effectiveTunnelServiceUrl = effectiveTunnelToPersist?.serviceUrl || validatedInputServiceUrl;
      const effectivePersistedHostname =
        daemonHostname && (!hostnamePublicationBlocked || !prevDaemonHostname)
          ? daemonHostname
          : sameAccountProvisioned?.tunnel?.hostname || prevDaemonHostname || '';
      const hasPersistedActiveTunnel = Boolean(sameAccountProvisioned?.tunnel?.id);
      const activePersistedTunnelId = hostnamePublicationBlocked && hasPersistedActiveTunnel
        ? sameAccountProvisioned!.tunnel!.id
        : (effectiveTunnelToPersist?.id ?? sameAccountProvisioned?.tunnel?.id ?? '');
      const prevTunnelOwned = Boolean(
        sameAccountProvisioned?.tunnel?.id && !sameAccountProvisioned.tunnel.adopted,
      );
      const replacedOwnedPrevTunnelId =
        !hostnamePublicationBlocked
        && prevTunnelOwned
        && !isPrevTunnelGone
        && prevTunnelId
        && effectiveTunnelToPersist
        && effectiveTunnelToPersist.id !== prevTunnelId
          ? prevTunnelId
          : '';
      if (replacedOwnedPrevTunnelId && !sharedTunnel) {
        steps.push({
          name: 'zero-trust-tunnel-previous-retired',
          status: 'warning',
          message: `The tunnel ${replacedOwnedPrevTunnelId} was replaced by ${effectiveTunnelToPersist!.id}. The old one is deleted when you switch this off and delete everything.`,
          resourceId: replacedOwnedPrevTunnelId,
        });
      }
      const pendingRetiredTunnelIds = [
        ...new Set([
          ...(sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []).filter(
            (id) => Boolean(id) && id !== activePersistedTunnelId,
          ),
          ...abortedReplacementTunnelIds.filter((id) => Boolean(id) && id !== activePersistedTunnelId),
          ...(replacedOwnedPrevTunnelId && replacedOwnedPrevTunnelId !== activePersistedTunnelId
            ? [replacedOwnedPrevTunnelId]
            : []),
        ]),
      ];
      const prevServiceTokenOwned = Boolean(
        sameAccountProvisioned?.access?.serviceTokenId
        && !sameAccountProvisioned.access.serviceTokenAdopted,
      );
      const replacedOwnedPrevServiceTokenId =
        !hostnamePublicationBlocked
        && prevServiceTokenOwned
        && sameAccountProvisioned?.access?.serviceTokenId
        && effectiveServiceTokenId
        && effectiveServiceTokenId !== sameAccountProvisioned.access.serviceTokenId
          ? sameAccountProvisioned.access.serviceTokenId
          : '';
      if (replacedOwnedPrevServiceTokenId) {
        steps.push({
          name: 'zero-trust-access-service-token-previous-retired',
          status: 'warning',
          message: `The service token ${replacedOwnedPrevServiceTokenId} was replaced by another one. The old one is deleted when you switch this off and delete everything.`,
          resourceId: replacedOwnedPrevServiceTokenId,
        });
      }
      const activePersistedServiceTokenId = hostnamePublicationBlocked
        ? (sameAccountProvisioned?.access?.serviceTokenId ?? '')
        : (effectiveServiceTokenId ?? sameAccountProvisioned?.access?.serviceTokenId ?? '');
      const pendingRetiredServiceTokenIds = [
        ...new Set([
          ...(sameAccountProvisioned?.access?.retiredServiceTokenIds ?? []).filter(
            (id) => Boolean(id) && id !== activePersistedServiceTokenId,
          ),
          ...abortedServiceTokenIds.filter(
            (id) => Boolean(id) && id !== activePersistedServiceTokenId,
          ),
          ...(replacedOwnedPrevServiceTokenId && replacedOwnedPrevServiceTokenId !== activePersistedServiceTokenId
            ? [replacedOwnedPrevServiceTokenId]
            : []),
        ]),
      ];
      const nextProvisionedTunnel = hostnamePublicationBlocked && hasPersistedActiveTunnel
        ? {
            ...sameAccountProvisioned!.tunnel!,
            ...(pendingRetiredTunnelIds.length > 0 ? { retiredTunnelIds: pendingRetiredTunnelIds } : {}),
          }
        : effectiveTunnelToPersist && (!hostnamePublicationBlocked || effectiveTunnelToPersist.created || !prevTunnelId)
          ? {
              id: effectiveTunnelToPersist.id,
              name: effectiveTunnelToPersist.name,
              ...(effectivePersistedHostname ? { hostname: effectivePersistedHostname } : {}),
              ...(!hostnamePublicationBlocked && effectiveTunnelServiceUrl
                ? { serviceUrl: effectiveTunnelServiceUrl }
                : effectiveTunnelToPersist.serviceUrl
                  ? { serviceUrl: effectiveTunnelToPersist.serviceUrl }
                  : {}),
              ...(tunnelAdopted ? { adopted: true } : {}),
              ...(pendingRetiredTunnelIds.length > 0 ? { retiredTunnelIds: pendingRetiredTunnelIds } : {}),
            }
          : pendingRetiredTunnelIds.length > 0
            ? {
                id: sameAccountProvisioned?.tunnel?.id ?? '',
                name: sameAccountProvisioned?.tunnel?.name ?? '',
                ...(sameAccountProvisioned?.tunnel?.hostname
                  ? { hostname: sameAccountProvisioned.tunnel.hostname }
                  : {}),
                ...(sameAccountProvisioned?.tunnel?.serviceUrl
                  ? { serviceUrl: sameAccountProvisioned.tunnel.serviceUrl }
                  : {}),
                ...(sameAccountProvisioned?.tunnel?.adopted ? { adopted: true } : {}),
                retiredTunnelIds: pendingRetiredTunnelIds,
              }
            : undefined;
      const nextProvisionedAccess = hostnamePublicationBlocked
        ? sameAccountProvisioned?.access
          ? {
              ...sameAccountProvisioned.access,
              ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
              ...(pendingRetiredServiceTokenIds.length > 0
                ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                : {}),
            }
          : accessBlocked || abortedRotationAccessAppIds.length > 0 || abortedServiceTokenIds.length > 0 || effectiveServiceTokenId
            ? {
                appId: '',
                hostname: prevDaemonHostname || daemonHostname,
                ...(teamDomain ? { teamDomain } : {}),
                ...(effectiveServiceTokenId
                  ? {
                      serviceTokenId: effectiveServiceTokenId,
                      ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                    }
                  : {}),
                ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
                ...(pendingRetiredServiceTokenIds.length > 0
                  ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                  : {}),
              }
            : undefined
        : effectiveAccessAppId
          ? {
              appId: effectiveAccessAppId,
              hostname: daemonHostname,
              ...(accessAppAdopted ? { appAdopted: true } : {}),
              ...(effectiveAccessAud ? { aud: effectiveAccessAud } : {}),
              ...(teamDomain ? { teamDomain } : {}),
              ...(effectiveServiceTokenId
                ? {
                    serviceTokenId: effectiveServiceTokenId,
                    ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                  }
                : {}),
              policyIds: accessOutcome?.policyIds ?? [],
              ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
              ...(pendingRetiredServiceTokenIds.length > 0
                ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                : {}),
            }
          : effectiveServiceTokenId
            ? sameAccountProvisioned?.access?.appId
              ? {
                  ...sameAccountProvisioned.access,
                  serviceTokenId: effectiveServiceTokenId,
                  ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                  ...(pendingRetiredServiceTokenIds.length > 0
                    ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                    : {}),
                }
              : {
                  appId: '',
                  hostname: daemonHostname,
                  ...(teamDomain ? { teamDomain } : {}),
                  serviceTokenId: effectiveServiceTokenId,
                  ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                  policyIds: accessOutcome?.policyIds ?? [],
                  ...(pendingRetiredServiceTokenIds.length > 0
                    ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                    : {}),
                }
            : pendingRetiredServiceTokenIds.length > 0
              ? {
                  ...(sameAccountProvisioned?.access ?? { appId: '', hostname: daemonHostname }),
                  retiredServiceTokenIds: pendingRetiredServiceTokenIds,
                }
              : undefined;
      // Retain previous hostname DNS records inside the DB transaction until AFTER commit;
      // retiring previous DNS records happens post-commit so a DB rollback never leaves a
      // recreated DNS record with a stale deleted record ID in SQLite.
      const mergedDns =
        dnsRecords.length > 0 && zone
          ? [
              ...(sameAccountProvisioned?.dns ?? []).filter(
                (prevRec) =>
                  !dnsRecords.some((r) => normalizeHostname(r.name) === normalizeHostname(prevRec.name)),
              ),
              ...dnsRecords.map((r) => {
                const normName = normalizeHostname(r.name);
                const prevMatch = sameAccountProvisioned?.dns?.find(
                  (p) => (p.id && p.id === r.id) || normalizeHostname(p.name) === normName,
                );
                const isAdopted = Boolean(
                  adoptedDnsHostnames.has(normName)
                  || (r.comment !== DNS_RECORD_COMMENT && prevMatch?.adopted),
                );
                return {
                  id: r.id,
                  zoneId: zone.id,
                  name: r.name,
                  target: r.content,
                  ...(isAdopted ? { adopted: true } : {}),
                };
              }),
            ]
          : undefined;
      ctx.state.runInTransaction(() => {
        ctx.state.updateConfig({
          ...(accountChanged ? ACCOUNT_SCOPED_CONFIG_RESET : {}),
          ...(clearStaleOpTokenRef ? { apiTokenRef: '' } : {}),
          ...(ok ? { enabled: true } : accountChanged ? { enabled: false } : {}),
          accountId,
          ...(zone && (!hostnamePublicationBlocked || !sameAccountConfig?.zoneId)
            ? { zoneId: zone.id, zoneName: zone.name }
            : {}),
          ...(daemonHostname && (!hostnamePublicationBlocked || !prevDaemonHostname) ? { daemonHostname } : {}),
          ...(workerHostname ? { workerHostname } : {}),
          ...(validatedInputServiceUrl && (!hostnamePublicationBlocked || !sameAccountConfig?.daemonBaseUrl)
            // Where GoodVibes is isn't kept, as it can have another port the next time.
            ? validatedInputServiceUrl.replace(/\/+$/, '') === ctx.getLocalUrl?.()
              ? { daemonBaseUrl: '', isBaseUrlChosen: false }
              : { daemonBaseUrl: validatedInputServiceUrl, isBaseUrlChosen: true }
            : {}),
          ...(queuesOutcome
            ? {
                queueName: queuesOutcome.queueName,
                deadLetterQueueName: queuesOutcome.deadLetterQueueName,
              }
            : {}),
          ...(kvOutcome
            ? {
                kvNamespaceName: kvOutcome.title,
                kvNamespaceId: kvOutcome.namespaceId,
              }
            : {}),
          ...(r2Outcome ? { r2BucketName: r2Outcome.bucketName } : {}),
          ...(secretsStoreOutcome
            ? {
                secretsStoreName: secretsStoreOutcome.storeName,
                secretsStoreId: secretsStoreOutcome.storeId,
              }
            : {}),
          ...(effectiveTunnelToPersist && !hostnamePublicationBlocked
            ? {
                tunnelId: effectiveTunnelToPersist.id,
                tunnelName: effectiveTunnelToPersist.name,
                ...(tunnelTokenRef
                  ? { tunnelTokenRef }
                  : prevTunnelId && effectiveTunnelToPersist.id !== prevTunnelId
                    ? { tunnelTokenRef: '' }
                    : {}),
              }
            : {}),
          ...(!hostnamePublicationBlocked && effectiveAccessAppId ? { accessAppId: effectiveAccessAppId } : {}),
          ...(!hostnamePublicationBlocked && effectiveAccessAud ? { accessAppAud: effectiveAccessAud } : {}),
          ...(teamDomain && (!hostnamePublicationBlocked || !sameAccountConfig?.accessTeamDomain)
            ? { accessTeamDomain: teamDomain }
            : {}),
          ...(accessTeamFound ? { accessTeamFound } : {}),
          ...(!hostnamePublicationBlocked && effectiveServiceTokenId
            ? {
                accessServiceTokenId: effectiveServiceTokenId,
                ...(effectiveServiceTokenRef
                  ? { accessServiceTokenRef: effectiveServiceTokenRef }
                  : serviceTokenChanged
                    ? { accessServiceTokenRef: '' }
                    : {}),
              }
            : {}),
        });

        ctx.state.mergeProvisioned({
          accountId,
          ...(queuesOutcome ? { queues: queuesOutcome } : {}),
          ...(kvOutcome ? { kv: kvOutcome } : {}),
          ...(r2Outcome ? { r2: r2Outcome } : {}),
          ...(secretsStoreOutcome
            ? {
                secretsStore: {
                  storeId: secretsStoreOutcome.storeId,
                  storeName: secretsStoreOutcome.storeName,
                  ...(secretsStoreOutcome.adopted ? { adopted: true } : {}),
                  secrets:
                    sameAccountProvisioned?.secretsStore?.storeId === secretsStoreOutcome.storeId
                      ? sameAccountProvisioned.secretsStore.secrets
                      : [],
                },
              }
            : {}),
          ...(nextProvisionedTunnel ? { tunnel: nextProvisionedTunnel } : {}),
          ...(nextProvisionedAccess ? { access: nextProvisionedAccess } : {}),
          ...(mergedDns ? { dns: mergedDns } : {}),
        });

        if (effectiveTunnelToPersist && !hostnamePublicationBlocked) {
          ctx.state.upsertTunnel({
            id: effectiveTunnelToPersist.id,
            accountId,
            name: effectiveTunnelToPersist.name,
            ...(effectivePersistedHostname ? { hostname: effectivePersistedHostname } : {}),
            ...(effectiveTunnelServiceUrl ? { serviceUrl: effectiveTunnelServiceUrl } : {}),
            cnameTarget: effectiveTunnelToPersist.cnameTarget,
            status: connectorStatus?.state ?? 'provisioned',
            updatedAt: ctx.nowFn(),
          });
        }
        rollbackTracker.begun?.settle();
      });
      transactionCommitted = true;

      if (accountChanged && !connectorStarted) {
        ctx.state.noteTunnel(false);
        await ctx.connector.stop().catch(() => {});
      }
    }

    // Retire previous hostname's DNS CNAME strictly AFTER DB transaction commits so a failed DB
    // transaction never deletes a live DNS record or leaves SQLite holding a stale deleted record ID.
    const retiredDnsIds = new Set<string>();
    if (
      persist
      && components.dns
      && zone
      && daemonHostname
      && tunnelOutcome
      && !accessBlocked
      && !tunnelIngressBlocked
      && hostnameChanged
      && sameAccountProvisioned?.dns
      && sameAccountProvisioned.dns.length > 0
    ) {
      if (!newDaemonDnsRecord) {
        steps.push({
          name: 'dns-previous-daemon-cname-retired',
          status: 'warning',
          message: `${prevDaemonHostname} still leads to GoodVibes, because ${daemonHostname} was not put on the internet.`,
        });
      } else {
        for (const prevRec of sameAccountProvisioned.dns) {
          if (normalizeHostname(prevRec.name) !== prevNormalizedHostname) continue;
          const prevRecId = prevRec.id;
          if (!prevRecId) continue;
          if (prevRec.adopted) {
            steps.push({
              name: 'dns-previous-daemon-cname-retired',
              status: 'warning',
              message: `The DNS record ${prevRec.name} stays, as GoodVibes did not make it.`,
              resourceId: prevRecId,
            });
            continue;
          }
          if (tunnelKeepsRetiredHostname) {
            steps.push({
              name: 'dns-previous-daemon-cname-retired',
              status: 'warning',
              message: `The DNS record ${prevRec.name} stays, because you use that name in your tunnel for something else, too.`,
              resourceId: prevRecId,
            });
            continue;
          }
          try {
            await client.deleteDnsRecord(prevRec.zoneId, prevRecId);
            retiredDnsIds.add(prevRecId);
            steps.push({
              name: 'dns-previous-daemon-cname-retired',
              status: 'ok',
              message: `Deleted previous daemon DNS CNAME ${prevRec.name} after rotating to ${daemonHostname}.`,
              resourceId: prevRecId,
            });
          } catch (delErr) {
            if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
              retiredDnsIds.add(prevRecId);
            } else {
              steps.push({
                name: 'dns-previous-daemon-cname-retired',
                status: 'warning',
                message: `The earlier DNS record ${prevRec.name} stays until you switch this off and delete everything, because it could not be deleted: ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
                resourceId: prevRecId,
              });
            }
          }
        }
        if (persist && retiredDnsIds.size > 0) {
          try {
            const latest = ctx.state.readProvisioned();
            if (latest && latest.accountId === accountId && latest.dns) {
              const remainingDns = latest.dns.filter((r) => !r.id || !retiredDnsIds.has(r.id));
              ctx.state.mergeProvisioned({
                accountId,
                dns: remainingDns,
              });
            }
          } catch (mergeErr) {
            steps.push({
              name: 'dns-previous-daemon-cname-retired',
              status: 'warning',
              message: `The earlier DNS records are deleted, but still stand in the list here: ${redactLocalText(mergeErr instanceof Error ? mergeErr.message : String(mergeErr), currentDynamicSecrets())}`,
            });
          }
        }
      }
    }

    // Only now that the name leads to another tunnel does it go out of the earlier one.
    if (
      persist && !hostnamePublicationBlocked && newDaemonDnsRecord && tunnelOutcome
      && prevTunnelId && !isPrevTunnelGone && tunnelOutcome.id !== prevTunnelId
    ) {
      try {
        const names = new Set([normalizedDaemonHostname, ...(prevNormalizedHostname ? [prevNormalizedHostname] : [])]);
        const { others } = await takeNamesOut(client, { accountId, tunnelId: prevTunnelId, names });
        prevTunnelIngressRetirementConfirmed = !others.some((rule) => normalizeHostname(rule.hostname) === prevNormalizedHostname);
        const left = otherNames(others, new Set([...ownNames, ...(sharedTunnel?.ofGoodVibes ?? [])])).map(shownHostname);
        if (sharedTunnel) {
          steps.push({
            name: 'zero-trust-tunnel-own',
            status: 'ok',
            message: `GoodVibes has the tunnel ${tunnelOutcome.id} for itself here now, and leaves ${prevTunnelId} to another computer.`,
            resourceId: tunnelOutcome.id,
          });
        }
        if (left.length > 0) {
          steps.push({
            name: 'zero-trust-tunnel-names-left',
            status: 'warning',
            message: `GoodVibes opens the tunnel ${tunnelOutcome.id} here now, and no longer ${prevTunnelId}. These names still lead through that one: ${left.join(', ')}. To reach them on this computer, add them to ${tunnelOutcome.id} under Tunnels, and have their DNS records lead to ${tunnelOutcome.cnameTarget}.`,
            resourceId: prevTunnelId,
          });
        }
      } catch (err) {
        if (err instanceof CloudflareControlPlaneError && err.status === 404) prevTunnelIngressRetirementConfirmed = true;
        else {
          steps.push({
            name: 'zero-trust-tunnel-names-left',
            status: 'warning',
            message: `${daemonHostname} could not be taken out of the earlier tunnel ${prevTunnelId}, and leads through the new one all the same: ${redactLocalText(err instanceof Error ? err.message : String(err), currentDynamicSecrets())}`,
            resourceId: prevTunnelId,
          });
        }
      }
    }

    // The names for previews stand beside the name of GoodVibes, in its tunnel and behind its sign-in. When one of these is
    // another one now they go too, and are made anew when a preview needs one.
    const isElsewhereNow = hostnameChanged
      || Boolean(prevTunnelId && effectiveTunnelToPersist && effectiveTunnelToPersist.id !== prevTunnelId)
      || Boolean(prevAccessAppId && effectiveAccessAppId && effectiveAccessAppId !== prevAccessAppId);
    const outdatedPreviewNames = persist && !hostnamePublicationBlocked && isElsewhereNow ? keptPreviewNames(ctx) : [];
    const stayingPreviewNames = outdatedPreviewNames.length > 0
      ? await removePreviewNames(ctx, client, { accountId, tunnelId: prevTunnelId, appId: prevAccessAppId }, outdatedPreviewNames)
      : [];
    for (const message of stayingPreviewNames) steps.push({ name: 'preview-names-retired', status: 'warning', message });

    const prevHostnameHasLiveDns = prevHostnameDnsRecords.some(
      (r) => !r.id || !retiredDnsIds.has(r.id),
    );
    const prevDnsRetirementConfirmed = Boolean(
      components.dns && zone && prevHostnameDnsRecords.length > 0 && !prevHostnameHasLiveDns,
    );

    if (shouldRetirePrevAccessApp) {
      const clearRetiredAppId = (): void => {
        if (!persist) return;
        try {
          const latest = ctx.state.readProvisioned();
          if (latest && latest.accountId === accountId && latest.access?.retiredAppIds?.includes(prevAccessAppId)) {
            const remainingRetired = latest.access.retiredAppIds.filter((id) => id !== prevAccessAppId);
            const { retiredAppIds: _oldRetired, ...restAccess } = latest.access;
            void _oldRetired;
            ctx.state.mergeProvisioned({
              accountId,
              access: {
                ...restAccess,
                ...(remainingRetired.length > 0 ? { retiredAppIds: remainingRetired } : {}),
              },
            });
          }
        } catch (mergeErr) {
          steps.push({
            name: 'zero-trust-access-previous-app-retired',
            status: 'warning',
            message: `The earlier sign-in (Access application ${prevAccessAppId}) is deleted, but still stands in the list here: ${redactLocalText(mergeErr instanceof Error ? mergeErr.message : String(mergeErr), currentDynamicSecrets())}`,
            resourceId: prevAccessAppId,
          });
        }
      };
      if (prevAccessAppAdopted) {
        steps.push({
          name: 'zero-trust-access-previous-app-retired',
          status: 'warning',
          message: `The sign-in for ${prevDaemonHostname} (Access application) stays, as GoodVibes did not make it.`,
          resourceId: prevAccessAppId,
        });
      } else if (!prevDnsRetirementConfirmed) {
        steps.push({
          name: 'zero-trust-access-previous-app-retired',
          status: 'warning',
          message: !components.dns || prevHostnameDnsRecords.length === 0
            ? `The sign-in for ${prevDaemonHostname} (Access application) stays, because GoodVibes did not make the DNS record for that name. Delete the record at Cloudflare first.`
            : `The sign-in for ${prevDaemonHostname} (Access application) stays, because that name still leads to GoodVibes.`,
          resourceId: prevAccessAppId,
        });
      } else if (!prevTunnelIngressRetirementConfirmed) {
        steps.push({
          name: 'zero-trust-access-previous-app-retired',
          status: 'warning',
          message: `The sign-in for ${prevDaemonHostname} (Access application) stays, because it is not sure that the name was taken out of the tunnel.`,
          resourceId: prevAccessAppId,
        });
      } else if (stayingPreviewNames.length > 0) {
        steps.push({
          name: 'zero-trust-access-previous-app-retired',
          status: 'warning',
          message: `The sign-in for ${prevDaemonHostname} (Access application) stays, because it also stands in front of names for previews that could not be taken away.`,
          resourceId: prevAccessAppId,
        });
      } else {
        try {
          await client.deleteAccessApplication(accountId, prevAccessAppId);
          clearRetiredAppId();
          steps.push({
            name: 'zero-trust-access-previous-app-retired',
            status: 'ok',
            message: `Deleted the previous Access application after rotating from ${prevDaemonHostname} to ${daemonHostname}.`,
            resourceId: prevAccessAppId,
          });
        } catch (delErr) {
          if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
            clearRetiredAppId();
            steps.push({
              name: 'zero-trust-access-previous-app-retired',
              status: 'ok',
              message: `Previous Access application ${prevAccessAppId} was already removed (404).`,
              resourceId: prevAccessAppId,
            });
          } else {
            steps.push({
              name: 'zero-trust-access-previous-app-retired',
              status: 'warning',
              message: `The earlier sign-in (Access application ${prevAccessAppId}) stays until you switch this off and delete everything, because it could not be deleted: ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
              resourceId: prevAccessAppId,
            });
          }
        }
      }
    }

    return {
      ok,
      accountId,
      ...(zone ? { zoneId: zone.id, zoneName: zone.name } : {}),
      ...(daemonHostname ? { daemonHostname } : {}),
      ...(workerHostname ? { workerHostname } : {}),
      ...(queuesOutcome
        ? {
            queues: {
              queueId: queuesOutcome.queueId,
              queueName: queuesOutcome.queueName,
              deadLetterQueueId: queuesOutcome.deadLetterQueueId,
              deadLetterQueueName: queuesOutcome.deadLetterQueueName,
            },
          }
        : {}),
      ...(kvOutcome ? { kv: { namespaceId: kvOutcome.namespaceId, title: kvOutcome.title } } : {}),
      ...(r2Outcome ? { r2: { bucketName: r2Outcome.bucketName } } : {}),
      ...(secretsStoreOutcome
        ? { secretsStore: { storeId: secretsStoreOutcome.storeId, storeName: secretsStoreOutcome.storeName } }
        : {}),
      ...(effectiveTunnelToPersist
        ? {
            tunnel: {
              id: effectiveTunnelToPersist.id,
              name: effectiveTunnelToPersist.name,
              cnameTarget: effectiveTunnelToPersist.cnameTarget,
              ...(tunnelTokenRef ? { tokenRef: tunnelTokenRef } : {}),
              ...(input.returnGeneratedSecrets && effectiveTunnelToPersist.token
                ? { token: effectiveTunnelToPersist.token }
                : {}),
            },
          }
        : {}),
      dnsRecords,
      ...(accessOutcome
        ? {
            access: {
              ...(effectiveAccessAppId ? { appId: effectiveAccessAppId } : {}),
              ...(effectiveAccessAud ? { aud: effectiveAccessAud } : {}),
              ...(teamDomain ? { teamDomain } : {}),
              ...(effectiveServiceTokenId ? { serviceTokenId: effectiveServiceTokenId } : {}),
              ...(effectiveServiceTokenRef ? { serviceTokenRef: effectiveServiceTokenRef } : {}),
              policyIds: abortedCreatedAccessApp ? [] : accessOutcome.policyIds,
              ...(input.returnGeneratedSecrets && !hostnamePublicationBlocked && !abortedNewServiceToken && accessOutcome.credentials
                ? { credentials: accessOutcome.credentials }
                : {}),
            },
          }
        : {}),
      steps,
      ...(connectorStatus ? { connector: connectorStatus } : {}),
    };
  } catch (err) {
    const secretsToRedact = currentDynamicSecrets();
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactLocalText(rawMsg, secretsToRedact);
    const isUnclear = err instanceof CloudflareUnansweredError;
    if (!transactionCommitted && input.rollbackOnFailure !== false) {
      if (connectorStarted) {
        await ctx.connector.stop().catch(() => {});
      }
      const rollbackSteps = await rollbackProvisionedResources(client, rollbackTracker, ctx.secretStore);
      const stayed = rollbackSteps.filter(({ status }) => status !== 'ok').map(({ name, message = name }) => (message.endsWith('.') ? message : `${message}.`));
      if (ctx.isDisposed()) {
        const { message, code, status } = cloudflareIsOver();
        const left = isUnclear || stayed.length > 0 ? ' What was made for it by then stays at Cloudflare. GoodVibes finds it the next time.' : '';
        throw new CloudflareControlPlaneError(`${message}${persist ? left : ''}`, code, status);
      }
      const takenBack = stayed.length > 0
        ? `Not everything that was made for it could be taken back: ${stayed.join(' ')}`
        : rollbackSteps.length > 0
          ? `${isUnclear ? 'Everything else that' : 'What'} was made for it was taken back.`
          : `Nothing ${isUnclear ? 'else ' : ''}was made for it.`;
      const why = (isUnclear && persist ? err.said : safeMsg).replace(/\.$/, '');
      const at = making && !why.includes(making) ? ` (for ${making})` : '';
      throw new CloudflareControlPlaneError(
        redactLocalText(`This could not be set up: ${why}${at}. ${takenBack}`, secretsToRedact),
        err instanceof CloudflareControlPlaneError ? err.code : 'CLOUDFLARE_PROVISION_FAILED',
        err instanceof CloudflareControlPlaneError ? err.status : 502,
      );
    }
    if (err instanceof CloudflareControlPlaneError) {
      throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
    }
    throw new Error(safeMsg);
  }
}
