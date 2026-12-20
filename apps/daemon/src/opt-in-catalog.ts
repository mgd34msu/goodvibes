import type { Database } from 'bun:sqlite';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  PermissionModeSchema,
  type GoodVibesModule,
  type ModuleContext,
  type ModuleManifest,
  type PermissionMode,
} from '@goodvibes/contracts';
import { GitHubForgeService } from '@goodvibes/forge-github';
import type { DecisionLog, JudgmentPort } from '@goodvibes/judgment';
import type { BrowserController } from '@goodvibes/mod-browser';
import type { ChannelManager } from '@goodvibes/mod-channels';
import type { CiCheckRun, CiWatchService, CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { CloudflareService } from '@goodvibes/mod-cloudflare';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type {
  ContractEngine,
  ContractRunLauncherFn,
  ContractWorktreeProvisioner,
} from '@goodvibes/mod-contracts';
import type { HookChainEngine } from '@goodvibes/mod-hooks';
import type { KnowledgeGraphStore } from '@goodvibes/mod-knowledge';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { ObserveService } from '@goodvibes/mod-observe';
import type { OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import type { CardMaterialRedactor, PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import type { PeerLinkRecord, PeerLinkStore } from '@goodvibes/mod-peer-links';
import type {
  PowerManager,
  PowerManagerOptions,
  PowerSleepEdgeEvent,
} from '@goodvibes/mod-power';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import type { ScheduleRecord, ScheduleRunContext } from '@goodvibes/mod-schedules';
import type { SkillRegistry } from '@goodvibes/mod-skills';
import type { TriggerEngine } from '@goodvibes/mod-triggers';
import type { WatcherChange, WatcherRegistry } from '@goodvibes/mod-watchers';
import type {
  WorkflowEngine,
  WorkflowStepRunner,
  WorkflowToolRunner,
} from '@goodvibes/mod-workflows';
import { classifyCredentialScope, type ExposureTracker, type UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import type { OnePasswordSecretRefRegistry } from '@goodvibes/secrets-1password';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import { isPeerPrincipal, requestPrincipalStorage } from './auth-principals.ts';
import type { OptInModuleEntry } from './daemon-context.ts';
import { STATIC_MANIFESTS } from './opt-in-manifests.ts';

const BROWSER_SECRET_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Canonical encrypted-vault secret key for storing an outbound peer daemon bearer token. */
export function peerOutboundTokenSecretKey(linkId: string): string {
  return `peer.${linkId.trim()}.token`;
}

/** Ordered vault key candidates consulted server-side when resolving a peer link's outbound bearer token. */
export function peerOutboundTokenCandidateKeys(link: {
  readonly id: string;
  readonly linkOrigin?: string | undefined;
}): readonly string[] {
  const id = link.id.trim();
  // Strictly scope outbound credentials to the specific link ID (never fall back to shared
  // `linkOrigin` keys, which can leak a revoked or sibling peer's token across links).
  return [
    peerOutboundTokenSecretKey(id),
    `peer.${id}.bearerToken`,
    `peers.${id}.token`,
    `peer_link.${id}.token`,
  ];
}

function stripSecretUriPrefixes(raw: string): string {
  let cur = raw.trim();
  for (let i = 0; i < 6; i += 1) {
    const lower = cur.toLowerCase();
    if (lower.startsWith('goodvibes://secrets/goodvibes/')) {
      cur = cur.slice('goodvibes://secrets/goodvibes/'.length).trim();
    } else if (lower.startsWith('goodvibes://secrets/')) {
      cur = cur.slice('goodvibes://secrets/'.length).trim();
    } else if (lower.startsWith('secret://')) {
      cur = cur.slice('secret://'.length).trim();
    } else {
      break;
    }
  }
  return cur;
}

function resolveAllowedBrowserSecretKey(key: string): string | undefined {
  const trimmed = key.trim();
  const canonical = stripSecretUriPrefixes(trimmed);
  if (
    !canonical
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(canonical)
    || canonical.includes('://')
    || /^(?:env|file):/i.test(canonical)
    || !BROWSER_SECRET_KEY_RE.test(canonical)
    || canonical === '__proto__'
    || canonical === 'constructor'
    || canonical === 'prototype'
  ) {
    return undefined;
  }
  const normalized = canonical.toLowerCase();
  if (
    normalized.startsWith('peer.')
    || normalized.startsWith('peers.')
    || normalized.startsWith('peer_link.')
    || normalized.startsWith('payments.')
    || normalized.startsWith('email.')
    || normalized.startsWith('calendar.')
    || normalized.startsWith('channels.')
    || normalized.startsWith('hooks.')
    || normalized.startsWith('push.')
    || normalized.startsWith('mcp.')
    || normalized.startsWith('gitlab.')
    || normalized.startsWith('forgejo.')
    || normalized.startsWith('whatsapp.')
    || normalized.startsWith('slack.')
    || normalized.startsWith('discord.')
    || normalized.startsWith('telegram.')
    || normalized.startsWith('linear.')
    || normalized.startsWith('jira.')
    || normalized.startsWith('github.')
    || normalized.startsWith('homeassistant.')
    || normalized.startsWith('home_assistant.')
    || normalized.startsWith('ha.')
    || normalized.startsWith('stripe.')
    || normalized.startsWith('aws.')
    || normalized.startsWith('azure.')
    || normalized.startsWith('gcp.')
    || normalized.startsWith('google.')
    || normalized.startsWith('anthropic.')
    || normalized.startsWith('openai.')
    || normalized.startsWith('gemini.')
    || normalized.startsWith('elevenlabs.')
    || normalized.startsWith('deepgram.')
    || normalized.startsWith('cloudflare.')
    || normalized.startsWith('tailscale.')
    || normalized.startsWith('otel.')
    || normalized.startsWith('goodvibes.')
    || normalized.startsWith('embeddings.')
    || normalized.startsWith('decision.')
    || normalized.startsWith('goodvibes_')
    || normalized.startsWith('otel_')
    || normalized.startsWith('home_assistant_')
    || normalized.startsWith('homeassistant_')
    || normalized.startsWith('ha_')
    || normalized.startsWith('gh_')
    || normalized.startsWith('hf_')
    || normalized.startsWith('smtp_')
    || normalized.startsWith('imap_')
    || normalized.startsWith('caldav_')
    || normalized.startsWith('gmail_')
    || normalized.startsWith('ntfy_')
    || normalized.startsWith('copilot_')
    || normalized.startsWith('searxng_')
    || normalized.startsWith('aws_')
    || normalized.startsWith('azure_')
    || normalized.startsWith('gcp_')
    || normalized.startsWith('google_')
    || normalized.startsWith('anthropic_')
    || normalized.startsWith('openai_')
    || normalized.startsWith('gemini_')
    || normalized.startsWith('github_')
    || normalized.startsWith('gitlab_')
    || normalized.startsWith('forgejo_')
    || normalized.startsWith('linear_')
    || normalized.startsWith('jira_')
    || normalized.startsWith('op_')
    || normalized.startsWith('stripe_')
    || normalized.startsWith('slack_')
    || normalized.startsWith('discord_')
    || normalized.startsWith('telegram_')
    || normalized.startsWith('whatsapp_')
    || normalized.startsWith('elevenlabs_')
    || normalized.startsWith('deepgram_')
    || normalized.startsWith('cloudflare_')
    || normalized.startsWith('tailscale_')
    || /(?:^|[^a-z0-9])(?:api[-_]?key|secret[-_]?key|access[-_]?key|session[-_]?token|bot[-_]?token|app[-_]?token|app[-_]?secret|client[-_]?secret|webhook[-_]?secret|verify[-_]?token|service[-_]?account[-_]?token|auth[-_]?header|signing[-_]?secret|private[-_]?key|relay[-_]?identity|oauth[-_]?token|refresh[-_]?token)(?:$|[^a-z0-9])/.test(normalized)
    || classifyCredentialScope(canonical)?.scope === 'daemon-needed'
    || classifyCredentialScope(canonical.toUpperCase())?.scope === 'daemon-needed'
    || classifyCredentialScope(normalized)?.scope === 'daemon-needed'
  ) {
    return undefined;
  }
  return canonical;
}

/**
 * Vault-only secret resolver for `mod-browser`:
 * - Strictly reads from `secretPort.get(canonical)` (NEVER falls back to `process.env`).
 * - Enforces valid vault key format, prototype-key guard, `isAllowedBrowserSecretKey`,
 *   internal prefix denylist (including `peer.*`/`peers.*`/`peer_link.*`), and case-insensitive
 *   `daemon-needed` scope rejection at EVERY hop of a bounded, cycle-checked internal ref chain.
 */
export function createBrowserSecretResolver(
  secretPort: { readonly get: (key: string) => string | undefined },
): (key: string) => string | undefined {
  return (key: string): string | undefined => {
    const initialCanonical = resolveAllowedBrowserSecretKey(key);
    if (!initialCanonical) return undefined;
    const visited = new Set<string>([initialCanonical]);
    let curKey = initialCanonical;
    let authPrefix = '';
    for (let hop = 0; hop <= MAX_VAULT_INDIRECTION_HOPS; hop += 1) {
      const raw = secretPort.get(curKey);
      if (raw === undefined) return undefined;
      const parsed = parseInternalVaultUriRef(raw);
      if (!parsed) {
        if (isSecretRefString(raw)) return undefined;
        return `${authPrefix}${raw}`;
      }
      if (hop >= MAX_VAULT_INDIRECTION_HOPS) return undefined;
      if (isBlockedInternalVaultIndirection(raw)) return undefined;
      const nextCanonical = resolveAllowedBrowserSecretKey(parsed.targetKey);
      if (!nextCanonical || visited.has(nextCanonical)) return undefined;
      visited.add(nextCanonical);
      if (parsed.prefix) authPrefix = `${authPrefix}${parsed.prefix}`;
      curKey = nextCanonical;
    }
    return undefined;
  };
}

/**
 * Async vault-only secret resolver for `mod-browser` (`browser.secretFill`), applying the exact same
 * key validation, prefix denylist (including `peer.*`/`peers.*`/`peer_link.*`), and `daemon-needed`
 * scope blocks at EVERY hop of internal `secret://`/`goodvibes://` chains while asynchronously
 * dereferencing terminal vault-stored external refs (e.g. `op://`).
 */
export function createBrowserSecretResolverAsync(
  secretPort: {
    readonly get: (key: string) => string | undefined;
    readonly getAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly getRaw?: ((key: string) => string | undefined) | undefined;
  },
): (key: string) => Promise<string | undefined> {
  return async (key: string): Promise<string | undefined> => {
    const initialCanonical = resolveAllowedBrowserSecretKey(key);
    if (!initialCanonical) return undefined;
    const visited = new Set<string>([initialCanonical]);
    let curKey = initialCanonical;
    let authPrefix = '';
    for (let hop = 0; hop <= MAX_VAULT_INDIRECTION_HOPS; hop += 1) {
      if (secretPort.getRaw) {
        const raw = secretPort.getRaw(curKey);
        if (raw === undefined) return undefined;
        const parsed = parseInternalVaultUriRef(raw);
        if (!parsed) {
          if (isSecretRefString(raw)) {
            if (!secretPort.getAsync) return undefined;
            const resolved = await secretPort.getAsync(curKey);
            if (resolved === undefined || isSecretRefString(resolved)) return undefined;
            return `${authPrefix}${resolved}`;
          }
          return `${authPrefix}${raw}`;
        }
        if (hop >= MAX_VAULT_INDIRECTION_HOPS) return undefined;
        if (isBlockedInternalVaultIndirection(raw)) return undefined;
        const nextCanonical = resolveAllowedBrowserSecretKey(parsed.targetKey);
        if (!nextCanonical || visited.has(nextCanonical)) return undefined;
        visited.add(nextCanonical);
        if (parsed.prefix) authPrefix = `${authPrefix}${parsed.prefix}`;
        curKey = nextCanonical;
        continue;
      }
      const val = secretPort.getAsync ? await secretPort.getAsync(curKey) : secretPort.get(curKey);
      if (val === undefined) return undefined;
      const parsed = parseInternalVaultUriRef(val);
      if (!parsed) {
        if (isSecretRefString(val)) return undefined;
        return `${authPrefix}${val}`;
      }
      if (hop >= MAX_VAULT_INDIRECTION_HOPS) return undefined;
      if (isBlockedInternalVaultIndirection(val)) return undefined;
      const nextCanonical = resolveAllowedBrowserSecretKey(parsed.targetKey);
      if (!nextCanonical || visited.has(nextCanonical)) return undefined;
      visited.add(nextCanonical);
      if (parsed.prefix) authPrefix = `${authPrefix}${parsed.prefix}`;
      curKey = nextCanonical;
    }
    return undefined;
  };
}

const SECRET_REF_STRING_RE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:op|secret|goodvibes):\/\//i;
const INTERNAL_VAULT_URI_REF_RE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:secret|goodvibes):\/\//i;
const MAX_VAULT_INDIRECTION_HOPS = 4;

function isSecretRefString(raw: string): boolean {
  return SECRET_REF_STRING_RE.test(raw.trim());
}

function isInternalVaultUriRef(raw: string): boolean {
  return INTERNAL_VAULT_URI_REF_RE.test(raw.trim());
}

function extractInternalVaultUriTargetKey(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim();
  const lower = trimmed.toLowerCase();
  let key: string | undefined;
  if (lower.startsWith('goodvibes://secrets/goodvibes/')) {
    key = trimmed.slice('goodvibes://secrets/goodvibes/'.length).trim();
  } else if (lower.startsWith('goodvibes://secrets/')) {
    key = trimmed.slice('goodvibes://secrets/'.length).trim();
  } else if (lower.startsWith('secret://')) {
    key = trimmed.slice('secret://'.length).trim();
  }
  return key && key.length > 0 ? key : undefined;
}

function parseInternalVaultUriRef(raw: string): { readonly prefix: string; readonly targetKey: string } | undefined {
  const trimmed = raw.trim();
  const authMatch = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
  const prefix = authMatch ? `${authMatch[1]} ` : '';
  const uri = (authMatch ? authMatch[2]! : trimmed).trim();
  const targetKey = extractInternalVaultUriTargetKey(uri);
  if (!targetKey) return undefined;
  return { prefix, targetKey };
}

function isBlockedInternalVaultIndirection(raw: string): boolean {
  const targetKey = extractInternalVaultUriTargetKey(raw);
  if (!targetKey) return false;
  const lower = targetKey.toLowerCase();
  if (
    lower.startsWith('payments.')
    || lower.startsWith('peer.')
    || lower.startsWith('peers.')
    || lower.startsWith('peer_link.')
    || lower.startsWith('push.')
    || lower.startsWith('cluster.')
    || lower.startsWith('remote.relay.')
    || lower.startsWith('email.account.')
    || lower.startsWith('calendar.account.')
    || lower.startsWith('calendar.subscription.')
    || lower.startsWith('channels.')
    || lower.startsWith('mcp.')
    || lower.startsWith('hooks.url.')
    || lower.startsWith('cloudflare.')
    || lower === 'cloudflare_api_token'
    || lower.startsWith('goodvibes_cloudflare_')
    || lower === 'goodvibes_relay_identity'
    || lower === 'goodvibes_cluster_group_material'
    || lower === 'goodvibes_daemon_token'
    || lower === 'goodvibes_control_token'
    || lower.startsWith('goodvibes_relay_')
    || lower.startsWith('goodvibes_cluster_')
    || lower.startsWith('goodvibes_mcp_oauth_')
    || lower === 'op_service_account_token'
    || lower === 'op_connect_token'
    || lower.startsWith('op_session_')
    || lower === 'github.webhooksecret'
    || lower === 'github_webhook_secret'
    || lower === 'gitlab.webhooksecret'
    || lower === 'gitlab_webhook_secret'
    || lower === 'forgejo.webhooksecret'
    || lower === 'forgejo_webhook_secret'
    || lower === 'slack.signingsecret'
    || lower === 'slack_signing_secret'
    || lower === 'whatsapp.appsecret'
    || lower === 'whatsapp_app_secret'
    || lower === 'whatsapp.verifytoken'
    || lower === 'whatsapp_verify_token'
  ) {
    return true;
  }
  return (
    classifyCredentialScope(targetKey)?.scope === 'daemon-needed'
    || classifyCredentialScope(targetKey.toUpperCase())?.scope === 'daemon-needed'
    || classifyCredentialScope(lower)?.scope === 'daemon-needed'
  );
}

export function createSecretBackedEnv(
  secretResolver?: (key: string) => string | undefined,
  listVaultKeys?: () => readonly string[],
): Readonly<Record<string, string | undefined>> {
  const resolveProp = (target: Record<string, string | undefined>, prop: string): string | undefined => {
    if (secretResolver) {
      try {
        const fromSecrets = secretResolver(prop);
        if (fromSecrets !== undefined) {
          return isSecretRefString(fromSecrets) ? undefined : fromSecrets;
        }
      } catch {
        // Cold/expired external ref threw synchronously; fail closed below if env holds a secret ref
      }
    }
    const rawEnv = Reflect.get(target, prop);
    if (typeof rawEnv === 'string' && isSecretRefString(rawEnv)) {
      return undefined;
    }
    return typeof rawEnv === 'string' ? rawEnv : undefined;
  };

  return new Proxy<Record<string, string | undefined>>(process.env, {
    get(target, prop) {
      if (typeof prop === 'string') {
        return resolveProp(target, prop);
      }
      return Reflect.get(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string') {
        return resolveProp(target, prop) !== undefined;
      }
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>(Reflect.ownKeys(target));
      if (listVaultKeys) {
        try {
          for (const k of listVaultKeys()) {
            if (typeof k === 'string' && k.length > 0 && resolveProp(target, k) !== undefined) {
              keys.add(k);
            }
          }
        } catch {
          // Best-effort enumeration
        }
      }
      return [...keys];
    },
    getOwnPropertyDescriptor(target, prop) {
      const targetDesc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (typeof prop === 'string') {
        const val = resolveProp(target, prop);
        if (targetDesc) {
          return {
            configurable: targetDesc.configurable ?? true,
            enumerable: targetDesc.enumerable ?? true,
            writable: true,
            value: val,
          };
        }
        if (val !== undefined) {
          return { configurable: true, enumerable: true, writable: false, value: val };
        }
        return undefined;
      }
      return targetDesc;
    },
  });
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyForgejoWebhookSignature(secret: string, rawBody: string, headerVal: string): boolean {
  const clean = headerVal.trim().toLowerCase().replace(/^sha256=/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeStringEqual(expected, clean);
}

function mapGitLabStatusToCiCheck(status: string): { readonly status: string; readonly conclusion: string | null } {
  const lower = status.toLowerCase();
  if (lower === 'success' || lower === 'passed') return { status: 'completed', conclusion: 'success' };
  if (lower === 'failed') return { status: 'completed', conclusion: 'failure' };
  if (lower === 'canceled' || lower === 'cancelled') return { status: 'completed', conclusion: 'cancelled' };
  if (lower === 'skipped') return { status: 'completed', conclusion: 'skipped' };
  return { status: 'in_progress', conclusion: null };
}

function mapForgejoStatusToCiCheck(status: string): { readonly status: string; readonly conclusion: string | null } {
  const lower = status.toLowerCase();
  if (lower === 'success') return { status: 'completed', conclusion: 'success' };
  if (lower === 'failure' || lower === 'error') return { status: 'completed', conclusion: 'failure' };
  if (lower === 'warning') return { status: 'completed', conclusion: 'neutral' };
  return { status: 'in_progress', conclusion: null };
}

function headerCI(headers: Readonly<Record<string, string>> | undefined, name: string): string {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

/**
 * Default catalog of opt-in modules that operators can enable/disable live
 * via `modules.setEnabled` in WebUI, Desktop, or CLI.
 * Every entry pairs a static lightweight `ModuleManifest` with a strictly lazy
 * factory so disabled modules NEVER instantiate classes or execute SQLite DDL at boot.
 */
export function createDefaultOptInCatalog(deps: {
  readonly db: Database;
  readonly dataDir?: string | undefined;
  readonly exposure: ExposureTracker;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly secretPort?: {
    get(key: string): string | undefined;
    set(key: string, value: string): void;
    delete(key: string): boolean;
    has?(key: string): boolean;
  } | undefined;
  readonly secretsStore?: (OnePasswordSecretRefRegistry & {
    list?: (() => readonly { readonly key: string }[]) | undefined;
    resolveRef?: ((refOrEnvKey: string, env?: Readonly<Record<string, string | undefined>>) => string | undefined) | undefined;
    resolveRefAsync?: ((refOrEnvKey: string, env?: Readonly<Record<string, string | undefined>>) => Promise<string | undefined>) | undefined;
    resolveSecretStringAsync?: ((raw: string) => Promise<string | undefined>) | undefined;
    warmExternalRefsAsync?: ((keys?: readonly string[], env?: Readonly<Record<string, string | undefined>>, options?: { readonly bypassCache?: boolean | undefined }) => Promise<void>) | undefined;
  }) | undefined;
  readonly onOnePasswordReady?: (() => void) | undefined;
  readonly onTriggerBusEvent?: ((env: import('@goodvibes/contracts').EventEnvelope) => void) | undefined;
  readonly onClusterStateMutated?: ((method?: string) => void) | undefined;
  readonly onPaymentsReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
  readonly onBrowserReady?: ((ctrl: BrowserController | null) => void) | undefined;
  readonly sharedCardRedactor?: CardMaterialRedactor | undefined;
  readonly getHostCeiling?: (() => PermissionMode) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly onScheduleDue?: ((schedule: ScheduleRecord, ctx?: ScheduleRunContext) => Promise<void> | void) | undefined;
  readonly getTimeZone?: (() => string | undefined) | undefined;
  readonly onWatcherChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  readonly onWatchersReady?: ((registry: WatcherRegistry | null) => void) | undefined;
  readonly launchContractAttempt?: ContractRunLauncherFn | undefined;
  readonly cancelContractSession?: ((sessionId: string) => Promise<void> | void) | undefined;
  readonly contractWorktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  readonly isAdminCaller?: (() => boolean) | undefined;
  readonly allowWorktreeProvisioning?: (() => boolean) | undefined;
  readonly hasDecisionId?: ((id: string) => boolean) | undefined;
  readonly onContractsReady?: ((engine: ContractEngine | null) => void) | undefined;
  readonly defaultTriggerCwd?: (() => string | undefined) | string | undefined;
  readonly workflowStepRunner?: WorkflowStepRunner | undefined;
  readonly workflowToolRunner?: WorkflowToolRunner | undefined;
  readonly resolveWorkflowParentRunId?: ((sessionId: string) => string | undefined) | undefined;
  readonly onWorkflowsReady?: ((engine: WorkflowEngine | null) => void) | undefined;
  readonly autoResumeInterruptedWorkflows?: boolean | undefined;
  readonly onHooksReady?: ((engine: HookChainEngine | null) => void) | undefined;
  readonly onMemoryReady?: ((handle: MemoryModuleHandle | null) => void) | undefined;
  readonly onKnowledgeReady?: ((store: KnowledgeGraphStore | null) => void) | undefined;
  readonly getEmbeddingProvider?: (() => EmbeddingProvider) | undefined;
  readonly getProjectRoot?: (() => string | undefined) | undefined;
  readonly getProjectRoots?: (() => readonly string[]) | undefined;
  readonly onSkillsReady?: ((registry: SkillRegistry | null) => void) | undefined;
  readonly isIdle?: (() => boolean) | undefined;
  readonly onObserveReady?: ((svc: ObserveService | null) => void) | undefined;
  readonly onRemoteAccessReady?: ((svc: RemoteAccessService | null) => void) | undefined;
  readonly onCloudflareReady?: ((svc: CloudflareService | null) => void) | undefined;
  readonly onChannelsReady?: ((mgr: ChannelManager | null) => void) | undefined;
  readonly defaultRelayUrl?: (() => string | undefined) | undefined;
  readonly isRelayedCaller?: (() => boolean) | undefined;
  readonly getRelayReachabilitySnapshot?: (() => import('@goodvibes/mod-remote-access').RelayReachabilitySnapshot | null | undefined) | undefined;
  readonly onRelayCodeRevoked?: ((event: { readonly codeId?: string | undefined; readonly deviceId?: string | undefined }) => void) | undefined;
  readonly onRelayIdentityRotated?: (() => void) | undefined;
  readonly resolveWebAuthnPolicy?: (() => { readonly rpId: string; readonly expectedOrigins: readonly string[] }) | undefined;
  readonly isStepUpRequired?: (() => boolean) | undefined;
  readonly onClusterReady?: ((svc: ClusterService | null) => void) | undefined;
  readonly getClusterRoutes?: (() => unknown) | undefined;
  readonly onPeerLinksReady?: ((store: PeerLinkStore | null) => void) | undefined;
  readonly onDevicePaired?: (() => void) | undefined;
  readonly onDeviceRevoked?: ((deviceId: string, authKind?: 'device' | 'peer') => void) | undefined;
  readonly getCallerPrincipal?: (() => import('@goodvibes/mod-remote-access').RemoteAccessCallerPrincipal | undefined) | undefined;
  readonly onTriggersReady?: ((engine: TriggerEngine | null) => void) | undefined;
  readonly onCiWatchReady?: ((svc: CiWatchService | null) => void) | undefined;
  readonly decisionLog?: (() => DecisionLog | undefined) | undefined;
  readonly onOwnerProfileReady?: ((store: OwnerProfileStore | null) => void) | undefined;
  readonly onPowerReady?: ((mgr: PowerManager | null) => void) | undefined;
  readonly onPowerBeforeSleep?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  readonly onPowerWake?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  readonly powerManagerOptions?: PowerManagerOptions | undefined;
  readonly readSetting?: ((key: string) => unknown) | undefined;
  readonly writeSetting?: ((key: string, value: unknown) => void) | undefined;
  readonly subscribeSetting?: ((key: string, cb: (newValue: unknown) => void) => () => void) | undefined;
  readonly onCiFailure?: ((target: CiWatchTarget, checks?: readonly CiCheckRun[]) => Promise<void> | void) | undefined;
  readonly onVolumeAlert?: ((alert: import('@goodvibes/mod-observe').JudgmentVolumeAlert) => void) | undefined;
  readonly onPromptTrigger?: ((
    outcome: import('@goodvibes/mod-triggers').TriggerEvaluationOutcome,
    context: import('@goodvibes/mod-triggers').PromptTriggerDispatchContext,
  ) => Promise<void> | void) | undefined;
  readonly onConsolidationReceipt?: ((receipt: import('@goodvibes/mod-memory').MemoryConsolidationReceipt, formatted: string) => void) | undefined;
  readonly resolveEntryTransport?: (() => import('@goodvibes/mod-payments').PaymentEntryTransport) | undefined;
  readonly onHomeAssistantTurn?: ((req: { readonly text: string; readonly conversationId?: string | undefined; readonly deviceId?: string | undefined }) => Promise<string>) | undefined;
  readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
  readonly onChannelInbound?: ((msg: { readonly channelId: string; readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }) => Promise<void> | void) | undefined;
  readonly screenUntrustedContent?: ((origin: string, rawText: string) => Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }>) | undefined;
  readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  readonly requireOsContainment?: (() => boolean) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyNonOwnerSession?: (() => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  readonly githubForge?: GitHubForgeService | undefined;
  readonly emailPollIntervalMs?: number | undefined;
  readonly onEmailTriageNotice?: ((notice: import('@goodvibes/mod-email').InboundTriageNotice) => Promise<void> | void) | undefined;
  readonly occasionsTickerIntervalMs?: number | undefined;
  readonly onOccasionDue?: ((due: ReadonlyArray<import('@goodvibes/mod-occasions').OccasionRecord & { readonly daysUntil: number; readonly targetYear: number; readonly cadenceStage: import('@goodvibes/mod-occasions').OccasionCadenceStage }>) => Promise<void> | void) | undefined;
}): OptInModuleEntry[] {
  const listVaultKeys = (): readonly string[] => {
    try {
      return (deps.secretsStore?.list?.() ?? []).map((r) => r.key);
    } catch {
      return [];
    }
  };
  const warmExternalSecrets = async (): Promise<void> => {
    try {
      await deps.secretsStore?.warmExternalRefsAsync?.(undefined, process.env);
    } catch {
      // Best-effort warming of op:// external refs (both vault and process.env)
    }
  };
  const resolveSecretAsync = async (key: string): Promise<string | undefined> => {
    // Defense-in-depth: never allow opt-in modules to dereference arbitrary internal `secret://` / `goodvibes://` URIs.
    if (isInternalVaultUriRef(key)) return undefined;
    if (deps.secretResolverAsync) return deps.secretResolverAsync(key);
    return deps.secretResolver?.(key);
  };
  // Vault-only resolver: NEVER reads `process.env` (preserving vault-vs-env tier separation),
  // walks internal `secret://` / `goodvibes://` chains (bounded, cycle-checked) enforcing
  // `isBlockedInternalVaultIndirection` (and optional per-hop `allowHopTarget`) at EVERY hop,
  // and dereferences terminal vault-stored external refs (e.g. `op://`) fail-closed.
  const hasVaultKey = (key: string): boolean =>
    Boolean(deps.secretPort?.has?.(key) || deps.secretPort?.get(key) !== undefined);
  const resolveVaultOnlyKey = (
    key: string,
    allowHopTarget?: (targetKey: string) => boolean,
  ): string | undefined => {
    if (isInternalVaultUriRef(key)) return undefined;
    if (isSecretRefString(key)) {
      try {
        const resolved = deps.secretsStore?.resolveRef
          ? deps.secretsStore.resolveRef(key, {})
          : deps.secretResolver?.(key);
        return resolved !== undefined && !isSecretRefString(resolved) ? resolved : undefined;
      } catch {
        return undefined;
      }
    }
    if (!deps.secretPort) {
      const val = deps.secretResolver?.(key);
      return val !== undefined && !isSecretRefString(val) ? val : undefined;
    }
    const visited = new Set<string>([key.trim()]);
    let curKey = key;
    let authPrefix = '';
    for (let hop = 0; hop <= MAX_VAULT_INDIRECTION_HOPS; hop += 1) {
      const raw = deps.secretPort.get(curKey);
      if (raw === undefined) return undefined;
      const parsed = parseInternalVaultUriRef(raw);
      if (!parsed) {
        if (isSecretRefString(raw)) {
          try {
            const resolved = deps.secretsStore?.resolveRef
              ? deps.secretsStore.resolveRef(raw, {})
              : deps.secretResolver?.(curKey);
            if (resolved === undefined || isSecretRefString(resolved)) return undefined;
            return `${authPrefix}${resolved}`;
          } catch {
            return undefined;
          }
        }
        return `${authPrefix}${raw}`;
      }
      if (hop >= MAX_VAULT_INDIRECTION_HOPS) return undefined;
      if (isBlockedInternalVaultIndirection(raw)) return undefined;
      const nextKey = parsed.targetKey.trim();
      if (!nextKey || visited.has(nextKey)) return undefined;
      if (allowHopTarget && !allowHopTarget(nextKey)) return undefined;
      visited.add(nextKey);
      if (parsed.prefix) authPrefix = `${authPrefix}${parsed.prefix}`;
      curKey = nextKey;
    }
    return undefined;
  };
  const resolveVaultOnlyKeyAsync = async (
    key: string,
    allowHopTarget?: (targetKey: string) => boolean,
  ): Promise<string | undefined> => {
    if (isInternalVaultUriRef(key)) return undefined;
    if (isSecretRefString(key)) {
      const resolved = deps.secretsStore?.resolveSecretStringAsync
        ? await deps.secretsStore.resolveSecretStringAsync(key)
        : deps.secretsStore?.resolveRefAsync
          ? await deps.secretsStore.resolveRefAsync(key, {})
          : await resolveSecretAsync(key);
      return resolved !== undefined && !isSecretRefString(resolved) ? resolved : undefined;
    }
    if (!deps.secretPort) {
      const val = await resolveSecretAsync(key);
      return val !== undefined && !isSecretRefString(val) ? val : undefined;
    }
    const visited = new Set<string>([key.trim()]);
    let curKey = key;
    let authPrefix = '';
    for (let hop = 0; hop <= MAX_VAULT_INDIRECTION_HOPS; hop += 1) {
      const raw = deps.secretPort.get(curKey);
      if (raw === undefined) return undefined;
      const parsed = parseInternalVaultUriRef(raw);
      if (!parsed) {
        if (isSecretRefString(raw)) {
          const resolved = deps.secretsStore?.resolveSecretStringAsync
            ? await deps.secretsStore.resolveSecretStringAsync(raw)
            : deps.secretsStore?.resolveRefAsync
              ? await deps.secretsStore.resolveRefAsync(raw, {})
              : await resolveSecretAsync(curKey);
          if (resolved === undefined || isSecretRefString(resolved)) return undefined;
          return `${authPrefix}${resolved}`;
        }
        return `${authPrefix}${raw}`;
      }
      if (hop >= MAX_VAULT_INDIRECTION_HOPS) return undefined;
      if (isBlockedInternalVaultIndirection(raw)) return undefined;
      const nextKey = parsed.targetKey.trim();
      if (!nextKey || visited.has(nextKey)) return undefined;
      if (allowHopTarget && !allowHopTarget(nextKey)) return undefined;
      visited.add(nextKey);
      if (parsed.prefix) authPrefix = `${authPrefix}${parsed.prefix}`;
      curKey = nextKey;
    }
    return undefined;
  };
  const vaultSecretResolver = (key: string): string | undefined => resolveVaultOnlyKey(key);
  const vaultSecretResolverAsync = (key: string): Promise<string | undefined> => resolveVaultOnlyKeyAsync(key);
  const resolvedSecretPort = deps.secretPort
    ? {
        get: vaultSecretResolver,
        getAsync: vaultSecretResolverAsync,
        set: (key: string, value: string): void => { deps.secretPort!.set(key, value); },
        delete: (key: string): boolean => deps.secretPort!.delete(key),
        ...(deps.secretPort.has ? { has: (key: string): boolean => deps.secretPort!.has!(key) } : {}),
      }
    : undefined;
  const asyncVaultSecretStore = deps.secretPort
    ? {
        get: vaultSecretResolverAsync,
        set: (key: string, value: string): void => { deps.secretPort!.set(key, value); },
        delete: (key: string): boolean => deps.secretPort!.delete(key),
        ...(deps.secretPort.has ? { has: (key: string): boolean => deps.secretPort!.has!(key) } : {}),
      }
    : undefined;
  const wrapModuleWithWarmSecrets = (inner: import('@goodvibes/contracts').GoodVibesModule): import('@goodvibes/contracts').GoodVibesModule => ({
    manifest: inner.manifest,
    setup: async (ctx: ModuleContext) => {
      await inner.setup({
        ...ctx,
        registerRpc: (reg) => {
          ctx.registerRpc({
            ...reg,
            handler: async (input) => {
              await warmExternalSecrets();
              return reg.handler(input);
            },
          });
        },
        registerTool: (tool) => {
          ctx.registerTool?.({
            ...tool,
            execute: async (input, toolCtx) => {
              await warmExternalSecrets();
              return tool.execute(input, toolCtx);
            },
          });
        },
      });
    },
    ...(inner.dispose ? { dispose: () => inner.dispose!() } : {}),
  });
  let lazySharedCardRedactor: CardMaterialRedactor | undefined = deps.sharedCardRedactor;
  const getSharedCardRedactor = async (): Promise<CardMaterialRedactor> => {
    if (!lazySharedCardRedactor) {
      const { CardMaterialRedactor } = await import('@goodvibes/mod-payments');
      lazySharedCardRedactor = new CardMaterialRedactor();
    }
    return lazySharedCardRedactor;
  };
  let activeBrowser: BrowserController | null = null;
  let activePayments: PaymentsRuntimeHandle | null = null;
  let activeOwnerProfile: OwnerProfileStore | null = null;
  let activeChannels: ChannelManager | null = null;
  let activeCiWatch: CiWatchService | null = null;
  const browserSecretPort = deps.secretPort
    ? {
        get: (key: string): string | undefined =>
          resolveVaultOnlyKey(key, (hopKey) => Boolean(resolveAllowedBrowserSecretKey(hopKey))),
        getAsync: (key: string): Promise<string | undefined> =>
          resolveVaultOnlyKeyAsync(key, (hopKey) => Boolean(resolveAllowedBrowserSecretKey(hopKey))),
        getRaw: (key: string): string | undefined => deps.secretPort!.get(key),
      }
    : undefined;
  const browserSecretResolver = browserSecretPort
    ? createBrowserSecretResolver(browserSecretPort)
    : undefined;
  const resolveBrowserSecretAsync = browserSecretPort
    ? createBrowserSecretResolverAsync(browserSecretPort)
    : undefined;
  const isBrowserNeverRun = deps.isNeverRun
    ? (command: string): boolean => Boolean(deps.isNeverRun!(command))
    : undefined;
  const effectiveExposure: ExposureTracker = new Proxy(deps.exposure, {
    get(target, prop) {
      if (prop === 'isExposed') {
        return (sessionId: string): boolean =>
          target.isExposed(sessionId) || Boolean(deps.isNonOwnerSession?.(sessionId));
      }
      if (prop === 'hasAnyExposed') {
        return (): boolean =>
          target.hasAnyExposed() || Boolean(deps.hasAnyNonOwnerSession?.());
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        return (...args: unknown[]): unknown =>
          Reflect.apply(value as (...fnArgs: unknown[]) => unknown, target, args);
      }
      return value;
    },
  });
  const recordUntrustedModuleRead = (info: { readonly sessionId: string; readonly origin: string; readonly content: string }): void => {
    effectiveExposure.record(info.sessionId, 'mcp', info.origin);
    deps.taintLedger?.recordRead(info.sessionId, 'mcp', info.origin, info.content);
  };

  const createLazyOptInModule = (
    manifest: ModuleManifest,
    loader: () => Promise<GoodVibesModule>,
  ): GoodVibesModule => {
    let inner: GoodVibesModule | null = null;
    let disposed = false;
    return {
      manifest,
      setup: async (ctx: ModuleContext) => {
        const loaded = await loader();
        if (disposed) {
          await loaded.dispose?.();
          return;
        }
        inner = loaded;
        await loaded.setup(ctx);
      },
      dispose: async () => {
        disposed = true;
        const target = inner;
        inner = null;
        await target?.dispose?.();
      },
    };
  };

  const entry = (id: keyof typeof STATIC_MANIFESTS, loader: () => Promise<GoodVibesModule>): OptInModuleEntry => {
    const manifest = STATIC_MANIFESTS[id]!;
    return {
      manifest,
      create: () => createLazyOptInModule(manifest, loader),
    };
  };

  return [
    // Intelligence, Browser & Automation
    entry('mod-memory', async () => {
      const { createMemoryModule } = await import('@goodvibes/mod-memory');
      return createMemoryModule(deps.db, {
        judgmentPort: deps.judgmentPort,
        isIdle: deps.isIdle,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        getCallerPrincipal: deps.getCallerPrincipal,
        onUntrustedRead: recordUntrustedModuleRead,
        ...(deps.getEmbeddingProvider ? { embeddingProvider: deps.getEmbeddingProvider() } : {}),
        getExtraSecrets: deps.getExtraSecrets,
        onReady: deps.onMemoryReady,
        ...(deps.onConsolidationReceipt ? { onConsolidationReceipt: deps.onConsolidationReceipt } : {}),
      });
    }),
    entry('mod-knowledge', async () => {
      const { createKnowledgeModule } = await import('@goodvibes/mod-knowledge');
      return createKnowledgeModule(deps.db, {
        judgmentPort: deps.judgmentPort,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        getCallerPrincipal: deps.getCallerPrincipal,
        onUntrustedRead: recordUntrustedModuleRead,
        ...(deps.getEmbeddingProvider ? { embeddingProvider: deps.getEmbeddingProvider() } : {}),
        getExtraSecrets: deps.getExtraSecrets,
        onReady: deps.onKnowledgeReady,
      });
    }),
    entry('mod-schedules', async () => {
      const { createSchedulesModule } = await import('@goodvibes/mod-schedules');
      return createSchedulesModule(deps.db, {
        onDue: deps.onScheduleDue,
        getTimeZone: deps.getTimeZone,
        isNonOwnerSession: deps.isNonOwnerSession,
        getExtraSecrets: deps.getExtraSecrets,
      });
    }),
    entry('mod-watchers', async () => {
      const { createWatchersModule } = await import('@goodvibes/mod-watchers');
      return createWatchersModule(deps.db, {
        onChanges: deps.onWatcherChanges,
        onReady: deps.onWatchersReady,
        pollIntervalMs: 10_000,
        getExtraSecrets: deps.getExtraSecrets,
      });
    }),
    entry('mod-triggers', async () => {
      const { createTriggersModule } = await import('@goodvibes/mod-triggers');
      const resolveDefaultTriggerCwd = (): string | undefined =>
        (typeof deps.defaultTriggerCwd === 'function' ? deps.defaultTriggerCwd() : deps.defaultTriggerCwd)
        ?? deps.getProjectRoot?.();
      const inner = createTriggersModule(deps.db, deps.onTriggersReady, {
        isNeverRun: deps.isNeverRun,
        getExtraSecrets: deps.getExtraSecrets,
        defaultCwd: resolveDefaultTriggerCwd,
        ...(deps.onPromptTrigger ? { onPromptTrigger: deps.onPromptTrigger } : {}),
      });
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          const ns = ctx.getStorageNamespace?.();
          const metaTable = ns?.tableName('bus_cursors');
          let lastProcessedSeq = 0;
          if (metaTable) {
            deps.db.exec(`
              CREATE TABLE IF NOT EXISTS ${metaTable} (
                key TEXT PRIMARY KEY,
                last_seq INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
              );
            `);
            try {
              const row = deps.db
                .query<{ last_seq: number }, []>(`SELECT last_seq FROM ${metaTable} WHERE key = 'last_seen'`)
                .get();
              if (row && typeof row.last_seq === 'number' && Number.isFinite(row.last_seq)) {
                lastProcessedSeq = row.last_seq;
              }
            } catch {
              // Ignore cursor read errors during startup
            }
          }
          await inner.setup(ctx);
          ctx.subscribeEvents?.((env) => {
            if (env.seq > 0 && env.seq <= lastProcessedSeq) {
              return;
            }
            if (env.seq > 0) {
              lastProcessedSeq = env.seq;
              if (metaTable) {
                try {
                  deps.db.query(
                    `INSERT INTO ${metaTable} (key, last_seq, updated_at) VALUES ('last_seen', ?, ?)
                     ON CONFLICT(key) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
                  ).run(env.seq, env.ts);
                } catch {
                  // Ignore cursor write errors during shutdown
                }
              }
            }
            deps.onTriggerBusEvent?.(env);
          }, { domains: ['turn', 'approval', 'checkpoint'] });
        },
        dispose: async () => { await inner.dispose?.(); },
      };
    }),
    entry('mod-ci-watch', async () => {
      const { CiWatchService, createCiWatchModule, isCiWatchValidationError } = await import('@goodvibes/mod-ci-watch');
      let enqueueCiNotify: ((target: CiWatchTarget, checks?: readonly CiCheckRun[]) => Promise<void>) | null = null;
      const dispatchCiFailure = async (target: CiWatchTarget, checks?: readonly CiCheckRun[]): Promise<void> => {
        if (enqueueCiNotify) {
          await enqueueCiNotify(target, checks);
          return;
        }
        await deps.onCiFailure?.(target, checks);
      };
      const githubForge = deps.githubForge ?? new GitHubForgeService({ secretResolver: deps.secretResolver });
      const multiForgeFetcher = async (target: CiWatchTarget): Promise<readonly CiCheckRun[]> => {
        await warmExternalSecrets();
        if (target.forge === 'github') {
          return githubForge.getChecks(target.owner, target.repo, target.ref);
        }
        if (target.forge === 'gitlab') {
          const { GitLabForgeService } = await import('@goodvibes/forge-gitlab');
          const gitlab = new GitLabForgeService(fetch, process.env, { vaultSecretResolver, hasVaultKey });
          const pipelines = await gitlab.listPipelineChecks(`${target.owner}/${target.repo}`, target.ref, { latestOnly: true });
          return pipelines.map((pl) => {
            const mapped = mapGitLabStatusToCiCheck(pl.status);
            return {
              name: `gitlab-pipeline-${pl.id}`,
              status: mapped.status,
              conclusion: mapped.conclusion,
              ...(pl.webUrl ? { detailsUrl: pl.webUrl } : {}),
            };
          });
        }
        if (target.forge === 'forgejo') {
          const { ForgejoService } = await import('@goodvibes/forge-forgejo');
          const forgejo = new ForgejoService(fetch, process.env, { vaultSecretResolver, hasVaultKey });
          const checks = await forgejo.getCommitChecks(target.owner, target.repo, target.ref);
          return checks.map((c) => {
            const mapped = mapForgejoStatusToCiCheck(c.status);
            return {
              name: c.context || 'forgejo-status',
              status: mapped.status,
              conclusion: mapped.conclusion,
              ...(c.targetUrl ? { detailsUrl: c.targetUrl } : {}),
              ...(c.description ? { jobLogExcerpt: c.description } : {}),
            };
          });
        }
        return [];
      };
      const inner = wrapModuleWithWarmSecrets(createCiWatchModule(
        () => new CiWatchService(
          githubForge,
          deps.db,
          {
            forgeCheckFetcher: multiForgeFetcher,
            getExtraSecrets: deps.getExtraSecrets,
          },
        ),
        {
          pollIntervalMs: 60_000,
          onFailure: dispatchCiFailure,
          getExtraSecrets: deps.getExtraSecrets,
          onReady: (svc) => {
            activeCiWatch = svc;
            deps.onCiWatchReady?.(svc);
          },
        },
      ));
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          ctx.registerOutboxHandler?.('ci_watch.notify', async (payload) => {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
            const rec = payload as Record<string, unknown>;
            const target = rec['target'] as CiWatchTarget | undefined;
            const checks = Array.isArray(rec['checks']) ? (rec['checks'] as readonly CiCheckRun[]) : undefined;
            if (target && deps.onCiFailure) {
              await deps.onCiFailure(target, checks);
            }
          }, { replayClass: 'replay_safe' });
          enqueueCiNotify = async (target, checks) => {
            if (ctx.enqueueOutbox) {
              ctx.enqueueOutbox(
                'ci_watch.notify',
                { target, ...(checks ? { checks } : {}) },
                { replayClass: 'replay_safe' },
              );
              return;
            }
            await deps.onCiFailure?.(target, checks);
          };
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/webhooks/gitlab',
            auth: 'public',
            description: 'Verified GitLab CI webhook receiver (X-Gitlab-Token)',
            handler: async (req) => {
              const expectedToken =
                (await resolveSecretAsync('GITLAB_WEBHOOK_SECRET'))
                ?? (await resolveSecretAsync('gitlab.webhookSecret'));
              if (!expectedToken) {
                return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'GitLab webhook secret is not configured' } };
              }
              const presentedToken = headerCI(req.headers, 'x-gitlab-token');
              if (!presentedToken || !timingSafeStringEqual(presentedToken, expectedToken)) {
                return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid X-Gitlab-Token header' } };
              }
              const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : null;
              if (!payload) {
                return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' } };
              }
              const project = payload['project'] && typeof payload['project'] === 'object'
                ? (payload['project'] as Record<string, unknown>)
                : undefined;
              const pathWithNs = typeof project?.['path_with_namespace'] === 'string'
                ? project['path_with_namespace'].trim()
                : '';
              const slashIdx = pathWithNs.lastIndexOf('/');
              const owner = slashIdx > 0 ? pathWithNs.slice(0, slashIdx) : '';
              const repo = slashIdx > 0 ? pathWithNs.slice(slashIdx + 1) : '';
              const objAttrs = payload['object_attributes'] && typeof payload['object_attributes'] === 'object'
                ? (payload['object_attributes'] as Record<string, unknown>)
                : undefined;
              const ref = (typeof objAttrs?.['ref'] === 'string' && objAttrs['ref'].trim())
                || (typeof payload['ref'] === 'string' && payload['ref'].trim())
                || '';
              const rawStatus = (typeof objAttrs?.['status'] === 'string' && objAttrs['status'])
                || (typeof payload['build_status'] === 'string' && payload['build_status'])
                || 'pending';
              const rawExcerpt = typeof objAttrs?.['failure_reason'] === 'string'
                ? objAttrs['failure_reason']
                : typeof payload['build_failure_reason'] === 'string'
                  ? payload['build_failure_reason']
                  : undefined;
              let safeExcerpt: string | undefined;
              let excerptHeld = false;
              if (rawExcerpt && deps.screenUntrustedContent) {
                const screened = await deps.screenUntrustedContent(`gitlab-webhook:${pathWithNs || 'unknown'}`, rawExcerpt);
                if (screened.held) {
                  excerptHeld = true;
                  safeExcerpt = undefined;
                } else {
                  safeExcerpt = screened.text;
                }
              } else {
                safeExcerpt = rawExcerpt;
              }
              let matchedCount = 0;
              let newlyFailingCount = 0;
              if (activeCiWatch && owner && repo && ref) {
                const mapped = mapGitLabStatusToCiCheck(rawStatus);
                const rawCheckName =
                  (typeof payload['build_name'] === 'string' && payload['build_name'].trim())
                  || (typeof objAttrs?.['id'] === 'number' ? `gitlab-pipeline-${objAttrs['id']}` : 'gitlab-pipeline');
                let checkName = rawCheckName;
                if (deps.screenUntrustedContent) {
                  const screenedName = await deps.screenUntrustedContent(`gitlab-webhook-name:${pathWithNs || 'unknown'}`, rawCheckName);
                  if (screenedName.held) {
                    excerptHeld = true;
                    checkName = 'gitlab-pipeline';
                  } else {
                    checkName = screenedName.text;
                  }
                }
                const isCompleteGitLabPipeline = payload['object_kind'] === 'pipeline';
                let ingested: ReturnType<CiWatchService['ingestWebhookCheckEvent']>;
                try {
                  ingested = activeCiWatch.ingestWebhookCheckEvent({
                    forge: 'gitlab',
                    owner,
                    repo,
                    ref,
                    ...(isCompleteGitLabPipeline ? { complete: true } : {}),
                    checks: [{
                      name: checkName,
                      status: mapped.status,
                      conclusion: mapped.conclusion,
                      ...(typeof objAttrs?.['url'] === 'string' ? { detailsUrl: objAttrs['url'] } : {}),
                      ...(safeExcerpt ? { jobLogExcerpt: safeExcerpt } : {}),
                    }],
                  });
                } catch (err) {
                  if (isCiWatchValidationError(err)) {
                    return {
                      status: 400,
                      body: { ok: false, code: 'INVALID_WEBHOOK', message: err.message },
                    };
                  }
                  throw err;
                }
                matchedCount = ingested.matched.length;
                newlyFailingCount = ingested.newlyFailing.length;
                if (!excerptHeld) {
                  for (const failingTarget of ingested.newlyFailing) {
                    await dispatchCiFailure(failingTarget, ingested.checks);
                  }
                }
              }
              return {
                status: 200,
                body: { ok: true, forge: 'gitlab', matchedWatches: matchedCount, newlyFailing: newlyFailingCount, quarantined: excerptHeld },
              };
            },
          });
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/webhooks/forgejo',
            auth: 'public',
            description: 'Verified Forgejo/Gitea HMAC-SHA256 webhook receiver',
            handler: async (req) => {
              const secret =
                (await resolveSecretAsync('FORGEJO_WEBHOOK_SECRET'))
                ?? (await resolveSecretAsync('forgejo.webhookSecret'));
              if (!secret) {
                return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'Forgejo webhook secret is not configured' } };
              }
              const sigHeader =
                headerCI(req.headers, 'x-forgejo-signature')
                || headerCI(req.headers, 'x-gitea-signature')
                || headerCI(req.headers, 'x-hub-signature-256');
              const rawBody = req.rawBody ?? '';
              if (!sigHeader || !verifyForgejoWebhookSignature(secret, rawBody, sigHeader)) {
                return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid Forgejo webhook HMAC signature' } };
              }
              const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : null;
              if (!payload) {
                return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' } };
              }
              const repoObj = payload['repository'] && typeof payload['repository'] === 'object'
                ? (payload['repository'] as Record<string, unknown>)
                : undefined;
              const ownerObj = repoObj?.['owner'] && typeof repoObj['owner'] === 'object'
                ? (repoObj['owner'] as Record<string, unknown>)
                : undefined;
              const fullName = typeof repoObj?.['full_name'] === 'string' ? repoObj['full_name'].trim() : '';
              const [fullOwner, fullRepo] = fullName.includes('/') ? fullName.split('/', 2) : ['', ''];
              const owner = (typeof ownerObj?.['login'] === 'string' && ownerObj['login'])
                || (typeof ownerObj?.['username'] === 'string' && ownerObj['username'])
                || fullOwner
                || '';
              const repo = (typeof repoObj?.['name'] === 'string' && repoObj['name']) || fullRepo || '';
              const ref =
                (typeof payload['branch'] === 'string' && payload['branch'].trim())
                || (typeof payload['sha'] === 'string' && payload['sha'].trim())
                || (typeof payload['ref'] === 'string' && payload['ref'].replace(/^refs\/heads\//, '').trim())
                || '';
              const rawState =
                (typeof payload['state'] === 'string' && payload['state'])
                || (typeof payload['status'] === 'string' && payload['status'])
                || 'pending';
              const rawExcerpt = typeof payload['description'] === 'string' ? payload['description'] : undefined;
              let safeExcerpt: string | undefined;
              let excerptHeld = false;
              if (rawExcerpt && deps.screenUntrustedContent) {
                const screened = await deps.screenUntrustedContent(`forgejo-webhook:${owner}/${repo}`, rawExcerpt);
                if (screened.held) {
                  excerptHeld = true;
                  safeExcerpt = undefined;
                } else {
                  safeExcerpt = screened.text;
                }
              } else {
                safeExcerpt = rawExcerpt;
              }
              let matchedCount = 0;
              let newlyFailingCount = 0;
              if (activeCiWatch && owner && repo && ref) {
                const mapped = mapForgejoStatusToCiCheck(rawState);
                const rawCheckName =
                  (typeof payload['context'] === 'string' && payload['context'].trim())
                  || 'forgejo-status';
                let checkName = rawCheckName;
                if (deps.screenUntrustedContent) {
                  const screenedName = await deps.screenUntrustedContent(`forgejo-webhook-name:${owner}/${repo}`, rawCheckName);
                  if (screenedName.held) {
                    excerptHeld = true;
                    checkName = 'forgejo-status';
                  } else {
                    checkName = screenedName.text;
                  }
                }
                let ingested: ReturnType<CiWatchService['ingestWebhookCheckEvent']>;
                try {
                  ingested = activeCiWatch.ingestWebhookCheckEvent({
                    forge: 'forgejo',
                    owner,
                    repo,
                    ref,
                    checks: [{
                      name: checkName,
                      status: mapped.status,
                      conclusion: mapped.conclusion,
                      ...(typeof payload['target_url'] === 'string' ? { detailsUrl: payload['target_url'] } : {}),
                      ...(safeExcerpt ? { jobLogExcerpt: safeExcerpt } : {}),
                    }],
                  });
                } catch (err) {
                  if (isCiWatchValidationError(err)) {
                    return {
                      status: 400,
                      body: { ok: false, code: 'INVALID_WEBHOOK', message: err.message },
                    };
                  }
                  throw err;
                }
                matchedCount = ingested.matched.length;
                newlyFailingCount = ingested.newlyFailing.length;
                if (!excerptHeld) {
                  for (const failingTarget of ingested.newlyFailing) {
                    await dispatchCiFailure(failingTarget, ingested.checks);
                  }
                }
              }
              return {
                status: 200,
                body: { ok: true, forge: 'forgejo', matchedWatches: matchedCount, newlyFailing: newlyFailingCount, quarantined: excerptHeld },
              };
            },
          });
        },
        dispose: async () => {
          enqueueCiNotify = null;
          activeCiWatch = null;
          await inner.dispose?.();
        },
      };
    }),
    entry('mod-workflows', async () => {
      const { createWorkflowsModule } = await import('@goodvibes/mod-workflows');
      return wrapModuleWithWarmSecrets(createWorkflowsModule(deps.db, deps.workflowStepRunner, {
        isNonOwnerSession: deps.isNonOwnerSession,
        getExtraSecrets: deps.getExtraSecrets,
        resolveParentRunId: deps.resolveWorkflowParentRunId,
        ...(deps.workflowToolRunner ? { toolRunner: deps.workflowToolRunner } : {}),
        ...(deps.onWorkflowsReady ? { onReady: deps.onWorkflowsReady } : {}),
        autoResumeInterrupted: deps.autoResumeInterruptedWorkflows ?? true,
      }));
    }),
    entry('mod-browser', async () => {
      const { BrowserController, createBrowserModule } = await import('@goodvibes/mod-browser');
      const cardFieldGuard = await getSharedCardRedactor();
      return wrapModuleWithWarmSecrets(createBrowserModule(() => new BrowserController(effectiveExposure, fetch, {
        secretResolver: browserSecretResolver,
        secretResolverAsync: resolveBrowserSecretAsync,
        secretValuesProvider: deps.getExtraSecrets,
        taintLedger: deps.taintLedger,
        judgmentPort: deps.judgmentPort,
        cardFieldGuard,
        ...(isBrowserNeverRun ? { isNeverRun: isBrowserNeverRun } : {}),
      }), {
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        ...(isBrowserNeverRun ? { isNeverRun: isBrowserNeverRun } : {}),
        taintLedger: deps.taintLedger,
        onReady: (b) => {
          activeBrowser = b;
          deps.onBrowserReady?.(b);
        },
      }));
    }),
    entry('mod-skills', async () => {
      const { createSkillsModule, SkillRegistry } = await import('@goodvibes/mod-skills');
      const getSortedProjectRoots = (): string[] => {
        const rawRoots = deps.getProjectRoots?.() ?? (() => {
          const single = deps.getProjectRoot?.();
          return single ? [single] : [];
        })();
        return [...new Set(rawRoots.map((r) => resolve(r)))].sort((a, b) => a.localeCompare(b));
      };
      const skillOpts = {
        secretResolver: deps.secretResolver,
        getExtraSecrets: deps.getExtraSecrets,
        isNonOwnerSession: deps.isNonOwnerSession,
        getProjectRoots: getSortedProjectRoots,
        ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      };
      const skillsReg = new SkillRegistry(deps.db, skillOpts);
      const inner = wrapModuleWithWarmSecrets(createSkillsModule(skillsReg, skillOpts));
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          try {
            await warmExternalSecrets();
            const liveRoots = getSortedProjectRoots();
            // Single-pass deterministic multi-project discovery preserves workspace > user precedence and approved review state
            skillsReg.autoDiscover({
              ...(liveRoots.length > 0 ? { projectRoots: liveRoots } : {}),
              dataDir: deps.dataDir,
            });
          } catch {
            // Auto-discovery is fail-safe and must not block module activation
          }
          deps.onSkillsReady?.(skillsReg);
        },
        dispose: async () => {
          deps.onSkillsReady?.(null);
          try {
            await inner.dispose?.();
          } finally {
            skillsReg.clear();
          }
        },
      };
    }),
    entry('mod-templates', async () => {
      const { createTemplatesModule } = await import('@goodvibes/mod-templates');
      return createTemplatesModule(deps.db, {
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        getExtraSecrets: deps.getExtraSecrets,
      });
    }),
    entry('mod-hooks', async () => {
      const { createHooksModule } = await import('@goodvibes/mod-hooks');
      return wrapModuleWithWarmSecrets(createHooksModule(
        deps.db,
        (eng) => {
          if (eng) {
            const origDispatchAsync = eng.dispatchAsync.bind(eng);
            eng.dispatchAsync = (async (...args: Parameters<HookChainEngine['dispatchAsync']>) => {
              await warmExternalSecrets();
              return origDispatchAsync(...args);
            }) as HookChainEngine['dispatchAsync'];
          }
          deps.onHooksReady?.(eng);
        },
        {
          isNeverRun: deps.isNeverRun,
          judgmentPort: deps.judgmentPort,
          getExtraSecrets: deps.getExtraSecrets,
          secretStore: resolvedSecretPort,
          requireOsContainment: deps.requireOsContainment,
        },
      ));
    }),
    // Personal Ops & Channels
    entry('mod-email', async () => {
      const { createEmailModule } = await import('@goodvibes/mod-email');
      return wrapModuleWithWarmSecrets(createEmailModule(deps.db, effectiveExposure, undefined, {
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        warmSecrets: warmExternalSecrets,
        secretStore: resolvedSecretPort,
        getExtraSecrets: deps.getExtraSecrets,
        env: process.env,
        taintLedger: deps.taintLedger,
        judgmentPort: deps.judgmentPort,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        pollIntervalMs: deps.emailPollIntervalMs ?? 60_000,
        ...(deps.onEmailTriageNotice ? {
          onTriageNotice: (notice) => {
            void Promise.resolve(deps.onEmailTriageNotice?.(notice)).catch(() => {});
          },
        } : {}),
      }));
    }),
    entry('mod-calendar', async () => {
      const { createCalendarModule } = await import('@goodvibes/mod-calendar');
      return wrapModuleWithWarmSecrets(createCalendarModule(deps.db, {
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        secretStore: resolvedSecretPort,
        getExtraSecrets: deps.getExtraSecrets,
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        taintLedger: deps.taintLedger,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
      }));
    }),
    entry('mod-voice', async () => {
      const { createVoiceModule, VoiceService } = await import('@goodvibes/mod-voice');
      return wrapModuleWithWarmSecrets(createVoiceModule(
        () => new VoiceService(
          fetch,
          process.env,
          deps.getExtraSecrets,
          undefined,
          undefined,
          vaultSecretResolver,
          resolveSecretAsync,
          vaultSecretResolverAsync,
          hasVaultKey,
        ),
      ));
    }),
    entry('mod-payments', async () => {
      const { createPaymentsModule } = await import('@goodvibes/mod-payments');
      const redactor = await getSharedCardRedactor();
      return createPaymentsModule(deps.db, {
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        taintLedger: deps.taintLedger,
        judgmentPort: deps.judgmentPort,
        cardSecrets: deps.secretPort,
        redactor,
        browserEngine: () => activeBrowser ?? undefined,
        resolveEntryTransport: deps.resolveEntryTransport ?? (() => 'remote-unpaired'),
        getExtraSecrets: deps.getExtraSecrets,
        onReady: (handle) => {
          activePayments = handle;
          deps.onPaymentsReady?.(handle);
        },
      });
    }),
    entry('mod-homeassistant', async () => {
      const { createHomeAssistantModule, HomeAssistantClient } = await import('@goodvibes/mod-homeassistant');
      return wrapModuleWithWarmSecrets(createHomeAssistantModule(
        () => new HomeAssistantClient(fetch, process.env, undefined, {
          exposure: effectiveExposure,
          taintLedger: deps.taintLedger,
          getExtraSecrets: deps.getExtraSecrets,
          secretResolverAsync: resolveSecretAsync,
          vaultSecretResolverAsync,
          secretStore: resolvedSecretPort,
          db: deps.db,
        }),
        {
          isNonOwnerSession: deps.isNonOwnerSession,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          isKnownSession: deps.isKnownSession,
          resolveCallerSessionId: deps.resolveCallerSessionId,
          exposure: effectiveExposure,
        },
      ));
    }),
    entry('mod-bookmarks', async () => {
      const { createBookmarksModule } = await import('@goodvibes/mod-bookmarks');
      return createBookmarksModule(deps.db, {
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        getExtraSecrets: deps.getExtraSecrets,
      });
    }),
    entry('mod-checkins', async () => {
      const { createCheckinsModule } = await import('@goodvibes/mod-checkins');
      return createCheckinsModule(deps.db, {
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        getExtraSecrets: deps.getExtraSecrets,
      });
    }),
    entry('mod-occasions', async () => {
      const { createOccasionsModule } = await import('@goodvibes/mod-occasions');
      return createOccasionsModule(deps.db, {
        getOwnerNames: () => activeOwnerProfile?.ownerNames() ?? [],
        getTimeZone: deps.getTimeZone,
        exposure: effectiveExposure,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        judgmentPort: deps.judgmentPort,
        getExtraSecrets: deps.getExtraSecrets,
        ...(deps.onOccasionDue ? {
          tickerIntervalMs: deps.occasionsTickerIntervalMs ?? 3_600_000,
          onDue: deps.onOccasionDue,
        } : {}),
      });
    }),
    entry('mod-channels', async () => {
      const {
        createChannelsModule,
        parseWhatsAppWebhookMessages,
        verifySlackWebhookSignature,
        verifyWhatsAppChallenge,
        verifyWhatsAppWebhookSignature,
      } = await import('@goodvibes/mod-channels');
      let enqueueChannelOutbound: ((channelId: string, text: string) => Promise<void>) | null = null;
      const inner = wrapModuleWithWarmSecrets(createChannelsModule(deps.db, effectiveExposure, undefined, {
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        secretStore: resolvedSecretPort,
        getExtraSecrets: deps.getExtraSecrets,
        onInboundMessage: deps.onChannelInbound,
        onPaymentReplyOffer: async (replyText) => {
          if (!activePayments) return { handled: false };
          const res = await activePayments.windows.offerOwnerReply({ replyText, transport: 'paired-channel' });
          return { handled: res.handled };
        },
        onHealthAlert: async (alert) => {
          if (!activeChannels || alert.notifyChannelId === alert.failedChannelId) return;
          if (enqueueChannelOutbound) {
            await enqueueChannelOutbound(alert.notifyChannelId, alert.message);
            return;
          }
          await activeChannels.send(alert.notifyChannelId, alert.message, { skipDlq: true }).catch(() => {});
        },
        onReady: (mgr) => {
          activeChannels = mgr;
          deps.onChannelsReady?.(mgr);
        },
        ...(deps.onHomeAssistantTurn ? { onHomeAssistantTurn: deps.onHomeAssistantTurn } : {}),
        ...(deps.isHomeAssistantDevicePaired ? { isHomeAssistantDevicePaired: deps.isHomeAssistantDevicePaired } : {}),
        ...(deps.getCallerPrincipal ? { getCallerPrincipal: deps.getCallerPrincipal } : {}),
        taintLedger: deps.taintLedger,
        isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
      }));
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          ctx.registerOutboxHandler?.('channels.outbound', async (payload) => {
            if (!activeChannels || !payload || typeof payload !== 'object' || Array.isArray(payload)) return;
            const rec = payload as Record<string, unknown>;
            const channelId = typeof rec['channelId'] === 'string' ? rec['channelId'].trim() : '';
            const text = typeof rec['text'] === 'string' ? rec['text'] : '';
            if (!channelId || !text) return;
            await warmExternalSecrets();
            await activeChannels.send(channelId, text, { skipDlq: true, throwOnUndelivered: true });
          }, { replayClass: 'replay_safe' });
          enqueueChannelOutbound = async (channelId, text) => {
            if (ctx.enqueueOutbox) {
              ctx.enqueueOutbox('channels.outbound', { channelId, text }, { replayClass: 'replay_safe' });
              return;
            }
            if (activeChannels) {
              await activeChannels.send(channelId, text, { skipDlq: true }).catch(() => {});
            }
          };
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/webhooks/slack',
            auth: 'public',
            description: 'Verified Slack Events API webhook receiver (HMAC-SHA256)',
            handler: async (req) => {
              const signingSecret =
                (await resolveSecretAsync('SLACK_SIGNING_SECRET'))
                ?? (await resolveSecretAsync('slack.signingSecret'));
              if (!signingSecret) {
                return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'SLACK_SIGNING_SECRET is not configured' } };
              }
              const ts = headerCI(req.headers, 'x-slack-request-timestamp');
              const sig = headerCI(req.headers, 'x-slack-signature');
              const rawBody = req.rawBody ?? '';
              if (!ts || !sig || !verifySlackWebhookSignature({ signingSecret, timestampSec: ts, rawBody, signatureHeader: sig })) {
                return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid Slack X-Slack-Signature' } };
              }
              const payload = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : null;
              if (!payload) {
                return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' } };
              }
              if (payload['type'] === 'url_verification' && typeof payload['challenge'] === 'string') {
                return { status: 200, body: { challenge: payload['challenge'] } };
              }
              const SLACK_WEBHOOK_ALLOWED_SUBTYPES: ReadonlySet<string> = new Set(['file_share', 'thread_broadcast']);
              let accepted = 0;
              if (payload['type'] === 'event_callback' && payload['event'] && typeof payload['event'] === 'object' && !Array.isArray(payload['event'])) {
                const ev = payload['event'] as Record<string, unknown>;
                const evType = typeof ev['type'] === 'string' ? ev['type'] : '';
                const text = typeof ev['text'] === 'string' ? ev['text'].trim() : '';
                const rawSubtype = ev['subtype'];
                const disallowedSubtype =
                  rawSubtype !== undefined
                  && (typeof rawSubtype !== 'string' || !SLACK_WEBHOOK_ALLOWED_SUBTYPES.has(rawSubtype));
                const isBot = Boolean(ev['bot_id']) || disallowedSubtype;
                const slackChannel = typeof ev['channel'] === 'string' ? ev['channel'].trim() : '';
                const sender = typeof ev['user'] === 'string' ? ev['user'].trim() : '';
                if (!isBot && text && slackChannel && sender && (evType === 'message' || evType === 'app_mention')) {
                  const clientMsgId = typeof ev['client_msg_id'] === 'string' ? ev['client_msg_id'].trim() : '';
                  const eventTs = typeof ev['ts'] === 'string' ? ev['ts'].trim() : '';
                  const eventId = typeof payload['event_id'] === 'string' ? payload['event_id'].trim() : '';
                  // Prioritize client_msg_id -> (channel, ts) -> event_id so dual `message` + `app_mention`
                  // deliveries for the same Slack message deduplicate cleanly (matching startSlackSocketMode).
                  const stableExternalId = clientMsgId
                    ? `slack_cmsg_${clientMsgId}`
                    : eventTs
                      ? `slack_ts_${slackChannel}_${eventTs}`
                      : eventId
                        ? `slack_ev_${eventId}`
                        : undefined;
                  if (activeChannels) {
                    const profiles = activeChannels
                      .listProfiles()
                      .filter((p) => p.kind === 'slack' && p.enabled && !/^https?:\/\//i.test(p.target.trim()));
                    const matched = profiles.find((p) => p.target.trim() === slackChannel);
                    if (matched) {
                      try {
                        activeChannels.receiveInbound({
                          channelId: matched.id,
                          sender,
                          content: text,
                          ...(stableExternalId ? { externalMessageId: stableExternalId } : {}),
                        });
                        accepted += 1;
                      } catch (err) {
                        if (!(err instanceof Error && /Duplicate inbound channel message/i.test(err.message))) {
                          throw err;
                        }
                      }
                    }
                  }
                }
              }
              return { status: 200, body: { ok: true, accepted } };
            },
          });
          ctx.registerHttpRoute?.({
            method: 'GET',
            path: '/api/webhooks/whatsapp',
            auth: 'public',
            description: 'WhatsApp Cloud API webhook verification challenge',
            handler: async (req) => {
              const expectedVerifyToken =
                (await resolveSecretAsync('WHATSAPP_VERIFY_TOKEN'))
                ?? (await resolveSecretAsync('whatsapp.verifyToken'));
              if (!expectedVerifyToken) {
                return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'WHATSAPP_VERIFY_TOKEN is not configured' } };
              }
              const challenge = verifyWhatsAppChallenge({
                mode: req.query?.['hub.mode'],
                token: req.query?.['hub.verify_token'],
                challenge: req.query?.['hub.challenge'],
                expectedVerifyToken,
              });
              if (!challenge) {
                return { status: 403, body: { ok: false, code: 'FORBIDDEN', message: 'Invalid WhatsApp webhook verification challenge' } };
              }
              return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: challenge };
            },
          });
          ctx.registerHttpRoute?.({
            method: 'POST',
            path: '/api/webhooks/whatsapp',
            auth: 'public',
            description: 'Verified WhatsApp Cloud API HMAC-SHA256 webhook receiver',
            handler: async (req) => {
              const appSecret =
                (await resolveSecretAsync('WHATSAPP_APP_SECRET'))
                ?? (await resolveSecretAsync('whatsapp.appSecret'));
              if (!appSecret) {
                return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'WHATSAPP_APP_SECRET is not configured' } };
              }
              const sig = headerCI(req.headers, 'x-hub-signature-256');
              const rawBody = req.rawBody ?? '';
              if (!sig || !verifyWhatsAppWebhookSignature(appSecret, rawBody, sig)) {
                return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid WhatsApp X-Hub-Signature-256' } };
              }
              let accepted = 0;
              if (activeChannels) {
                const profiles = activeChannels.listProfiles().filter((p) => p.kind === 'whatsapp' && p.enabled);
                if (profiles.length > 0) {
                  for (const prof of profiles) {
                    try {
                      const ingested = await activeChannels.ingestWhatsAppWebhookAsync(
                        prof.id,
                        rawBody,
                        sig,
                        undefined,
                        { resolvedAppSecret: appSecret },
                      );
                      accepted += ingested.length;
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : String(err);
                      if (/signature/i.test(msg)) {
                        return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: msg } };
                      }
                      if (/json|payload/i.test(msg)) {
                        return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: msg } };
                      }
                      if (/not configured|external secret reference/i.test(msg)) {
                        return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: msg } };
                      }
                      // Profile-level filter mismatch or duplicate
                    }
                  }
                } else {
                  const parsed = parseWhatsAppWebhookMessages(req.body);
                  accepted = parsed.length;
                }
              }
              return { status: 200, body: { ok: true, accepted } };
            },
          });
        },
        dispose: async () => {
          enqueueChannelOutbound = null;
          activeChannels = null;
          deps.onChannelsReady?.(null);
          await inner.dispose?.();
        },
      };
    }),
    entry('mod-owner-profile', async () => {
      const { createOwnerProfileModule } = await import('@goodvibes/mod-owner-profile');
      return createOwnerProfileModule(
        deps.db,
        (store) => {
          activeOwnerProfile = store;
          deps.onOwnerProfileReady?.(store);
        },
        {
          exposure: effectiveExposure,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: deps.isKnownSession ?? ((sid) => {
            try {
              const row = deps.db.query<{ status: string }, [string]>(
                'SELECT status FROM sessions WHERE id = ?',
              ).get(sid);
              return row !== null && row.status !== 'closed';
            } catch {
              return false;
            }
          }),
          resolveCallerSessionId: deps.resolveCallerSessionId ?? (() => requestPrincipalStorage.getStore()?.sessionId),
          judgmentPort: deps.judgmentPort,
          getExtraSecrets: deps.getExtraSecrets,
        },
      );
    }),
    // Multi-Environment, Remote, Cluster & Extra Forges/Trackers
    entry('mod-tailscale', async () => {
      const { createTailscaleModule } = await import('@goodvibes/mod-tailscale');
      return createTailscaleModule();
    }),
    entry('mod-cloudflare', async () => {
      const { CloudflareService, createCloudflareModule, discoverCloudflaredBinary } = await import('@goodvibes/mod-cloudflare');
      const cfSvc = new CloudflareService(fetch, process.env, {
        db: deps.db,
        secretStore: asyncVaultSecretStore,
        getExtraSecrets: deps.getExtraSecrets,
        connectorOptions: {
          findBinary: () => {
            const found = Bun.which('cloudflared', { PATH: process.env['PATH'] ?? '' });
            return found ? discoverCloudflaredBinary(found) : null;
          },
        },
      });
      const inner = wrapModuleWithWarmSecrets(createCloudflareModule(cfSvc));
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          deps.onCloudflareReady?.(cfSvc);
        },
        dispose: async () => {
          deps.onCloudflareReady?.(null);
          await inner.dispose?.();
        },
      };
    }),
    entry('mod-ssh', async () => {
      const { createSshModule } = await import('@goodvibes/mod-ssh');
      return createSshModule(deps.db, undefined, {
        getExtraSecrets: deps.getExtraSecrets,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: deps.isKnownSession,
        resolveCallerSessionId: deps.resolveCallerSessionId,
        exposure: effectiveExposure,
        isSessionExposed: (sid: string) => effectiveExposure.isExposed(sid),
        hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
        taintLedger: deps.taintLedger,
      });
    }),
    entry('mod-peer-links', async () => {
      const { createPeerLinksModule } = await import('@goodvibes/mod-peer-links');
      let activePeerStore: PeerLinkStore | null = null;
      const inner = createPeerLinksModule(
        deps.db,
        deps.getHostCeiling,
        (st) => {
          activePeerStore = st;
          deps.onPeerLinksReady?.(st);
        },
        deps.onDeviceRevoked ? (linkId) => deps.onDeviceRevoked!(linkId, 'peer') : undefined,
        deps.getCallerPrincipal,
      );
      const resolveStoredPeerOutboundToken = async (link: PeerLinkRecord): Promise<string | undefined> => {
        for (const key of peerOutboundTokenCandidateKeys(link)) {
          const val = (await resolveVaultOnlyKeyAsync(key))?.trim();
          if (val) return val;
        }
        return undefined;
      };
      return {
        manifest: {
          ...inner.manifest,
          capabilities: inner.manifest.capabilities.includes('peers.setOutboundToken')
            ? inner.manifest.capabilities
            : [...inner.manifest.capabilities, 'peers.setOutboundToken'],
        },
        setup: async (ctx: ModuleContext) => {
          await inner.setup({
            ...ctx,
            registerRpc: (reg) => {
              if (reg.method === 'peers.createLink') {
                ctx.registerRpc({
                  ...reg,
                  inputSchema: z.object({
                    label: z.string().trim().min(1).max(128),
                    url: z.string().min(1).max(2048),
                    linkOrigin: z.string().trim().min(1).max(256),
                    requestedCeiling: PermissionModeSchema,
                    hostCeiling: PermissionModeSchema.optional(),
                    allowInsecureHttp: z.boolean().optional(),
                    outboundBearerToken: z.string().min(1).max(4096).optional(),
                  }),
                  handler: async (input) => {
                    const p = input as {
                      readonly label: string;
                      readonly url: string;
                      readonly linkOrigin: string;
                      readonly requestedCeiling: PermissionMode;
                      readonly hostCeiling?: PermissionMode | undefined;
                      readonly allowInsecureHttp?: boolean | undefined;
                      readonly outboundBearerToken?: string | undefined;
                    };
                    if (p.outboundBearerToken !== undefined && !deps.secretPort) {
                      throw new Error('Encrypted secrets store is unavailable to store outboundBearerToken');
                    }
                    const innerHandler = reg.handler as (args: unknown) => Promise<unknown>;
                    const created = (await innerHandler({
                      label: p.label,
                      url: p.url,
                      linkOrigin: p.linkOrigin,
                      requestedCeiling: p.requestedCeiling,
                      ...(p.hostCeiling !== undefined ? { hostCeiling: p.hostCeiling } : {}),
                      ...(p.allowInsecureHttp !== undefined ? { allowInsecureHttp: p.allowInsecureHttp } : {}),
                    })) as { readonly link: PeerLinkRecord; readonly bearerToken: string };
                    if (p.outboundBearerToken !== undefined && deps.secretPort) {
                      try {
                        deps.secretPort.set(peerOutboundTokenSecretKey(created.link.id), p.outboundBearerToken);
                      } catch (secretErr) {
                        try {
                          activePeerStore?.revokeLink(created.link.id);
                        } catch {
                          // Best-effort cleanup of orphaned peer link on secret write error
                        }
                        throw secretErr;
                      }
                    }
                    return created;
                  },
                });
                return;
              }
              if (reg.method === 'peers.rpc') {
                ctx.registerRpc({
                  ...reg,
                  inputSchema: z.object({
                    linkId: z.string().min(1).max(128),
                    method: z.string().min(1).max(128),
                    params: z.unknown().optional(),
                    bearerToken: z.string().min(1).max(4096).optional(),
                    allowInsecureHttp: z.boolean().optional(),
                  }),
                  handler: async (input) => {
                    const p = input as {
                      readonly linkId: string;
                      readonly method: string;
                      readonly params?: unknown;
                      readonly bearerToken?: string | undefined;
                      readonly allowInsecureHttp?: boolean | undefined;
                    };
                    let resolvedToken = p.bearerToken;
                    if (!resolvedToken) {
                      const link = activePeerStore?.getLinkById(p.linkId) ?? undefined;
                      if (!link || !link.enabled || link.revokedAt !== undefined) {
                        throw new Error(`Active peer link not found: ${p.linkId}`);
                      }
                      resolvedToken = await resolveStoredPeerOutboundToken(link);
                      if (!resolvedToken) {
                        throw new Error(
                          `No stored outbound credential found in vault for peer link "${link.id}". Store it via secrets.set ("${peerOutboundTokenSecretKey(link.id)}") or peers.setOutboundToken, or provide bearerToken explicitly.`,
                        );
                      }
                    }
                    const extraSecrets = [...(deps.getExtraSecrets?.() ?? []), resolvedToken];
                    const innerHandler = reg.handler as (args: unknown) => Promise<unknown>;
                    try {
                      const out = await innerHandler({
                        linkId: p.linkId,
                        method: p.method,
                        ...(p.params !== undefined ? { params: p.params } : {}),
                        bearerToken: resolvedToken,
                        ...(p.allowInsecureHttp !== undefined ? { allowInsecureHttp: p.allowInsecureHttp } : {}),
                      });
                      return redactValue(out, 'local', { secretValues: extraSecrets });
                    } catch (err) {
                      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets));
                    }
                  },
                });
                return;
              }
              if (reg.method === 'peers.revokeLink') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input) => {
                    const res = (await reg.handler(input)) as { readonly revoked: boolean };
                    const p = input as { readonly linkId?: string | undefined };
                    if (res.revoked && p.linkId && deps.secretPort) {
                      for (const key of peerOutboundTokenCandidateKeys({ id: p.linkId })) {
                        deps.secretPort.delete(key);
                      }
                    }
                    return res;
                  },
                });
                return;
              }
              ctx.registerRpc(reg);
            },
          });
          ctx.registerRpc({
            method: 'peers.setOutboundToken',
            riskClass: 'admin',
            description: 'Store or clear the encrypted outbound bearer credential for a linked peer daemon (never echoed back)',
            inputSchema: z.object({
              linkId: z.string().trim().min(1).max(128),
              bearerToken: z.string().min(1).max(4096).optional(),
              clear: z.boolean().optional(),
            }).refine(
              (d) => Boolean(d.bearerToken || d.clear),
              { message: 'Provide bearerToken or set clear: true' },
            ),
            handler: async (p) => {
              const caller = deps.getCallerPrincipal?.();
              if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
                throw new Error('Forbidden: short-lived or continuation credentials cannot modify peer outbound credentials');
              }
              if (!deps.secretPort) {
                throw new Error('Encrypted secrets store is unavailable');
              }
              const key = peerOutboundTokenSecretKey(p.linkId);
              if (p.clear === true && !p.bearerToken) {
                let clearedAny = false;
                for (const candidateKey of peerOutboundTokenCandidateKeys({ id: p.linkId })) {
                  if (deps.secretPort.delete(candidateKey)) {
                    clearedAny = true;
                  }
                }
                return { ok: true, linkId: p.linkId, stored: false, cleared: clearedAny };
              }
              const link = activePeerStore?.getLinkById(p.linkId) ?? undefined;
              if (!link || !link.enabled || link.revokedAt !== undefined) {
                throw new Error(`Active peer link not found: ${p.linkId}`);
              }
              deps.secretPort.set(key, p.bearerToken!);
              for (const candidateKey of peerOutboundTokenCandidateKeys({ id: link.id })) {
                if (candidateKey !== key) {
                  deps.secretPort.delete(candidateKey);
                }
              }
              return { ok: true, linkId: link.id, stored: true };
            },
          });
        },
        dispose: async () => {
          activePeerStore = null;
          await inner.dispose?.();
        },
      };
    }),
    entry('mod-cluster', async () => {
      const { createClusterModule } = await import('@goodvibes/mod-cluster');
      const inner = createClusterModule(deps.db, {
        secretStore: deps.secretPort
          ? {
              get: (k) => deps.secretPort!.get(k) ?? null,
              set: (k, v) => { deps.secretPort!.set(k, v); },
              delete: (k) => deps.secretPort!.delete(k),
            }
          : undefined,
        getExtraSecrets: deps.getExtraSecrets,
        onServiceReady: deps.onClusterReady,
      });
      return {
        manifest: {
          ...inner.manifest,
          capabilities: inner.manifest.capabilities.includes('cluster.routes')
            ? inner.manifest.capabilities
            : [...inner.manifest.capabilities, 'cluster.routes'],
        },
        setup: async (ctx: ModuleContext) => {
          await inner.setup({
            ...ctx,
            registerRpc: (reg) => {
              ctx.registerRpc({
                ...reg,
                handler: async (input) => {
                  const res = await reg.handler(input);
                  if (
                    reg.method.startsWith('cluster.config.')
                    || reg.method.startsWith('cluster.authority.')
                    || reg.method === 'cluster.group.create'
                    || reg.method === 'cluster.group.join'
                    || reg.method === 'cluster.group.leave'
                  ) {
                    try { deps.onClusterStateMutated?.(reg.method); } catch { /* ignore */ }
                  }
                  return res;
                },
              });
            },
          });
          ctx.registerRpc({
            method: 'cluster.routes',
            riskClass: 'read',
            description: 'Return local and known cluster member/peer routes along with live power status for multi-environment discovery',
            inputSchema: z.object({}).optional(),
            handler: async () => deps.getClusterRoutes?.() ?? {
              nodeId: 'local',
              routes: [],
              members: [],
              elections: [],
              roles: null,
              power: null,
            },
          });
        },
        dispose: async () => {
          await inner.dispose?.();
        },
      };
    }),
    entry('mod-remote-access', async () => {
      const { createRemoteAccessModule } = await import('@goodvibes/mod-remote-access');
      const inner = createRemoteAccessModule(
        deps.db,
        undefined,
        deps.onRemoteAccessReady,
        deps.onDeviceRevoked ? (deviceId) => deps.onDeviceRevoked!(deviceId, 'device') : undefined,
        deps.getCallerPrincipal,
        {
          secretStore: deps.secretPort,
          defaultRelayUrl: deps.defaultRelayUrl,
          isRelayedCaller: deps.isRelayedCaller,
          getExtraSecrets: deps.getExtraSecrets,
          getRelayReachabilitySnapshot: deps.getRelayReachabilitySnapshot,
          onRelayCodeRevoked: deps.onRelayCodeRevoked,
          onRelayIdentityRotated: deps.onRelayIdentityRotated,
          resolveWebAuthnPolicy: deps.resolveWebAuthnPolicy,
          isStepUpRequired: deps.isStepUpRequired,
        },
      );
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup({
            ...ctx,
            registerRpc: (reg) => {
              if (reg.method === 'remote.redeemPairingCode' || reg.method === 'pairing.handoff.complete') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input) => {
                    const res = await reg.handler(input);
                    try { deps.onDevicePaired?.(); } catch { /* ignore */ }
                    return res;
                  },
                });
                return;
              }
              if (reg.method === 'pairing.companion.revoke' || reg.method === 'pairing.companion.rotate') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input) => {
                    const res = await reg.handler(input);
                    const rec = input && typeof input === 'object' ? (input as { readonly id?: unknown }) : undefined;
                    if (typeof rec?.id === 'string' && rec.id.trim()) {
                      try { deps.onDeviceRevoked?.(`companion:${rec.id.trim()}`, 'device'); } catch { /* ignore */ }
                    }
                    return res;
                  },
                });
                return;
              }
              ctx.registerRpc(reg);
            },
          });
        },
        ...(inner.dispose ? { dispose: () => inner.dispose!() } : {}),
      };
    }),
    entry('forge-gitlab', async () => {
      const { createGitLabForgeModule, GitLabForgeService } = await import('@goodvibes/forge-gitlab');
      return wrapModuleWithWarmSecrets(createGitLabForgeModule(
        new GitLabForgeService(fetch, process.env, { vaultSecretResolver, hasVaultKey }),
        {
          exposure: effectiveExposure,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: deps.isKnownSession,
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('forge-forgejo', async () => {
      const { createForgejoModule, ForgejoService } = await import('@goodvibes/forge-forgejo');
      return wrapModuleWithWarmSecrets(createForgejoModule(
        new ForgejoService(fetch, process.env, { vaultSecretResolver, hasVaultKey }),
        {
          exposure: effectiveExposure,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: deps.isKnownSession,
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('tracker-linear', async () => {
      const { createLinearTrackerModule, LinearTrackerService } = await import('@goodvibes/tracker-linear');
      return wrapModuleWithWarmSecrets(createLinearTrackerModule(
        new LinearTrackerService(fetch, process.env, { vaultSecretResolver, hasVaultKey }),
        {
          exposure: effectiveExposure,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: deps.isKnownSession,
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('tracker-jira', async () => {
      const { createJiraTrackerModule, JiraTrackerService } = await import('@goodvibes/tracker-jira');
      return wrapModuleWithWarmSecrets(createJiraTrackerModule(
        new JiraTrackerService(fetch, process.env, { vaultSecretResolver, hasVaultKey }),
        {
          exposure: effectiveExposure,
          isSessionExposed: (sid) => effectiveExposure.isExposed(sid),
          hasAnyExposedSession: () => effectiveExposure.hasAnyExposed(),
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: deps.isKnownSession,
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('secrets-1password', async () => {
      const { createOnePasswordModule, OnePasswordService } = await import('@goodvibes/secrets-1password');
      const inner = createOnePasswordModule(
        new OnePasswordService(undefined, process.env, { vaultSecretResolver, listVaultKeys }),
        deps.secretsStore ? { secretsStore: deps.secretsStore } : undefined,
      );
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          void warmExternalSecrets().then(() => {
            deps.onOnePasswordReady?.();
          });
        },
        dispose: async () => { await inner.dispose?.(); },
      };
    }),
    // Work Contracts, Power & Observability
    entry('mod-contracts', async () => {
      const { createContractsModule } = await import('@goodvibes/mod-contracts');
      const isCurrentPrincipalAdmin = (): boolean => {
        const caller = requestPrincipalStorage.getStore();
        if (!caller) return true;
        if (caller.kind === 'owner') return true;
        return caller.peerCeiling === undefined && caller.scopes.includes('admin');
      };
      return createContractsModule(deps.db, {
        launchAttempt: deps.launchContractAttempt,
        cancelSession: deps.cancelContractSession,
        worktreeProvisioner: deps.contractWorktreeProvisioner,
        resolveProjectPath: deps.resolveProjectPath,
        isAdminCaller: deps.isAdminCaller ?? isCurrentPrincipalAdmin,
        isPeerCaller: () => isPeerPrincipal(requestPrincipalStorage.getStore()),
        allowWorktreeProvisioning: deps.allowWorktreeProvisioning ?? (() => !isPeerPrincipal(requestPrincipalStorage.getStore())),
        requireOsContainment: deps.requireOsContainment,
        judgmentPort: deps.judgmentPort,
        hasDecisionId: deps.hasDecisionId,
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        onReady: deps.onContractsReady,
      });
    }),
    entry('mod-power', async () => {
      const { createPowerModule } = await import('@goodvibes/mod-power');
      return createPowerModule(undefined, deps.onPowerReady, {
        managerOptions: {
          ...(deps.powerManagerOptions ?? {}),
          ...(deps.readSetting ? { readConfig: (key) => deps.readSetting!(key) } : {}),
          ...(deps.writeSetting ? { writeConfig: (key, value) => deps.writeSetting!(key, value) } : {}),
          ...(deps.subscribeSetting ? { subscribeConfig: (key, cb) => deps.subscribeSetting!(key, cb) } : {}),
        },
        onBeforeSleep: deps.onPowerBeforeSleep,
        onWake: deps.onPowerWake,
      });
    }),
    entry('mod-observe', async () => {
      const { createObserveModule } = await import('@goodvibes/mod-observe');
      return wrapModuleWithWarmSecrets(createObserveModule(
        deps.db,
        {
          getExtraSecrets: deps.getExtraSecrets,
          decisionLog: deps.decisionLog,
          getOtlpAuthHeader: () => deps.secretResolver?.('OTEL_EXPORTER_OTLP_AUTH_HEADER'),
          getOtlpAuthHeaderAsync: () => resolveSecretAsync('OTEL_EXPORTER_OTLP_AUTH_HEADER'),
          ...(deps.onVolumeAlert ? { onVolumeAlert: deps.onVolumeAlert } : {}),
        },
        deps.onObserveReady,
      ));
    }),
  ];
}
