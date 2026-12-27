import type { Database } from 'bun:sqlite';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  isSwitchOn,
  MAY_ONLY,
  notAllowed,
  notEntered,
  PermissionModeSchema,
  SCHEDULES_AND_WATCHERS,
  SPEECH_LANGUAGE_SETTING,
  whyNotRead,
  type GoodVibesModule,
  type HookRunWatcher,
  type KeyPlaces,
  type ModuleContext,
  type ModuleManifest,
  type PermissionMode,
  type OutsideKey,
  type ProjectRecord,
  type ProjectResolver,
  type RepositoryFinder,
  type SecretChanges,
} from '@goodvibes/contracts';
import { BOARD_WITHOUT_PROJECT } from '@goodvibes/contracts/board';
import { GitHubForgeService } from '@goodvibes/forge-github';
import type { DecisionLog, JudgmentPort } from '@goodvibes/judgment';
import type { ReadApart } from '@goodvibes/kernel';
import type { BrowserController } from '@goodvibes/mod-browser';
import type { ChannelInboundMessage, ChannelManager } from '@goodvibes/mod-channels';
import type { ForgejoService } from '@goodvibes/forge-forgejo';
import type { GitLabForgeService } from '@goodvibes/forge-gitlab';
import type { CiCheckRun, CiForgeKind, CiRepairSessions, CiWatchService, CiWatchTarget, FailureVerdict, ForgeCheckFetcher, ReportedFailure } from '@goodvibes/mod-ci-watch';
import type { CloudflareService } from '@goodvibes/mod-cloudflare';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type {
  ContractAttemptSessions,
  ContractEngine,
  ContractRunLauncherFn,
  ContractWorktreeProvisioner,
  KanbanBoardStore,
} from '@goodvibes/mod-contracts';
import type { HookChainEngine } from '@goodvibes/mod-hooks';
import type { KnowledgeGraphStore } from '@goodvibes/mod-knowledge';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { ObserveService } from '@goodvibes/mod-observe';
import type { OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import type { PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import type { PeerLinkRecord, PeerLinkStore } from '@goodvibes/mod-peer-links';
import type {
  PowerManager,
  PowerManagerOptions,
  PowerSleepEdgeEvent,
} from '@goodvibes/mod-power';
import type { NoticeHooks, RemoteAccessService } from '@goodvibes/mod-remote-access';
import type { ScheduleRecord, ScheduleRunContext } from '@goodvibes/mod-schedules';
import type { SkillRegistry } from '@goodvibes/mod-skills';
import type { TriggerEngine } from '@goodvibes/mod-triggers';
import type { VoiceService } from '@goodvibes/mod-voice';
import type { WatcherChange, WatcherRegistry } from '@goodvibes/mod-watchers';
import type {
  WorkflowEngine,
  WorkflowStepRunner,
  WorkflowToolRunner,
} from '@goodvibes/mod-workflows';
import { classifyCredentialScope, type ExposureTracker, type RuleWarning, type UntrustedContentLedger } from '@goodvibes/policy';
import { CardMaterialRedactor, redactKnownValues } from '@goodvibes/redaction';
import { asItCounts, type FailedJobMeans } from '@goodvibes/sandbox';
import { canBeStoredAs, isUnresolvedSecretRefValue } from '@goodvibes/secrets';
import type { OnePasswordSecretRefRegistry } from '@goodvibes/secrets-1password';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import type { ForgeAddresses } from '@goodvibes/vcs-git';
import { fromMailFile, mailPictureToShow, removeMailFiles } from './attachment-files.ts';
import { isAdminPrincipal, isHostAdminPrincipal, isPeerPrincipal, isRestrictedDevicePrincipal, requestPrincipalStorage } from './auth-principals.ts';
import type { OptInModuleEntry } from './daemon-context.ts';
import { afterKeys, fetchKeys, READ_AT_ONCE } from './keys-before-calls.ts';
import type { DaemonOptInRuntimes } from './opt-in-ports.ts';
import { STATIC_MANIFESTS } from './opt-in-manifests.ts';
import { passkeyHolder } from './passkey-gate.ts';
import { workflowStarters } from './workflow-starters.ts';
import { workingFolder } from './working-copies.ts';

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
    || normalized.startsWith('cluster.')
    || normalized.startsWith('oidc.')
    || normalized.startsWith('payments.')
    || normalized.startsWith('email.')
    || normalized.startsWith('calendar.')
    || normalized.startsWith('channels.')
    || normalized.startsWith('hooks.')
    || normalized.startsWith('push.')
    || normalized.startsWith('mcp.')
    || normalized.startsWith('provider.pool.')
    || normalized.startsWith('provider.connection.')
    || normalized.startsWith('gitlab.')
    || normalized.startsWith('forgejo.')
    || normalized.startsWith('bitbucket.')
    || normalized.startsWith('azdo.')
    || normalized.startsWith('azure_devops_')
    || normalized.startsWith('bitbucket_')
    || normalized.startsWith('modal_')
    || normalized.startsWith('daytona_')
    || normalized.startsWith('vercel_')
    || normalized.startsWith('matrix_')
    || normalized.startsWith('teams_')
    || normalized.startsWith('mattermost_')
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

/** Why the two above find nothing for `key`: which saved key is missing, or what keeps the one it leads to from being used. */
function whyNoBrowserSecret(
  key: string,
  secretPort: { readonly getRaw: (key: string) => string | undefined; readonly outsideKey: (key: string) => OutsideKey | undefined },
): string {
  const first = resolveAllowedBrowserSecretKey(key);
  if (first === undefined) {
    return `The password for a web page can't be saved as ${stripSecretUriPrefixes(key)}. Save it under a name such as site.shop.password.`;
  }
  const passed = new Set<string>();
  let name = first;
  for (;;) {
    passed.add(name);
    const lead = name === first ? '' : `${first} leads to ${name}. `;
    const raw = secretPort.getRaw(name);
    if (!raw?.trim()) return `${lead}${notEntered(name)} Save it in the web app under Places, Keys and Passwords.`;
    const next = parseInternalVaultUriRef(raw)?.targetKey;
    if (next === undefined) {
      const kept = secretPort.outsideKey(name);
      return kept || !isUnresolvedSecretRefValue(raw)
        ? `${lead}${whyNotRead(name, kept)}`
        : `${lead}What is saved as ${name} only says where the password is kept. Save the password itself, or its place in 1Password (op://…).`;
    }
    const allowed = isBlockedInternalVaultIndirection(raw) ? undefined : resolveAllowedBrowserSecretKey(next);
    if (allowed === undefined) return `${name} leads to ${next}, and the password for a web page can't be saved under that name. Save the password itself as ${first}.`;
    if (passed.has(allowed) || passed.size > MAX_VAULT_INDIRECTION_HOPS) {
      return `${first} leads from one saved name to the next too often. Save the password itself as ${first}.`;
    }
    name = allowed;
  }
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

/**
 * Default catalog of opt-in modules that operators can enable/disable live
 * via `modules.setEnabled` in WebUI, Desktop, or CLI.
 * Every entry pairs a static lightweight `ModuleManifest` with a strictly lazy
 * factory so disabled modules NEVER instantiate classes or execute SQLite DDL at boot.
 */
export function createDefaultOptInCatalog(deps: {
  readonly db: Database;
  /** Does one write of a very long text, so that nothing else waits for the disk because of it. */
  readonly writeLarge?: ((write: () => void) => void) | undefined;
  /** Does many writes, one small piece of `writes` after the other. */
  readonly writeInSteps?: ((writes: Iterator<void>) => Promise<void>) | undefined;
  /** Reads what takes long in a thread. */
  readonly readApart?: ReadApart | undefined;
  readonly dataDir?: string | undefined;
  readonly exposure: ExposureTracker;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  /** Why the decision model that is set gives no answer, one of `JUDGMENT_FAILURE_REASONS`. Undefined while it answers, and when none is set. */
  readonly whyModelFails?: (() => string | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly secretPort?: (KeyPlaces & {
    get(key: string): string | undefined;
    set(key: string, value: string, isFor?: string): void;
    setAll(changes: SecretChanges): void;
    delete(key: string): boolean;
    has?(key: string): boolean;
  }) | undefined;
  readonly secretsStore?: (OnePasswordSecretRefRegistry & {
    list?: (() => readonly { readonly key: string }[]) | undefined;
    savedFor?: ((key: string) => string | undefined) | undefined;
    resolveRef?: ((refOrEnvKey: string, env?: Readonly<Record<string, string | undefined>>) => string | undefined) | undefined;
    resolveRefAsync?: ((refOrEnvKey: string, env?: Readonly<Record<string, string | undefined>>) => Promise<string | undefined>) | undefined;
    resolveSecretStringAsync?: ((raw: string, options?: { readonly isStillThere?: (() => boolean) | undefined }) => Promise<string | undefined>) | undefined;
    outsideKey?: ((refOrEnvKey: string, env?: Readonly<Record<string, string | undefined>>) => OutsideKey | undefined) | undefined;
    warmExternalRefsAsync?: ((keys?: readonly string[], env?: Readonly<Record<string, string | undefined>>, options?: { readonly bypassCache?: boolean | undefined }) => Promise<void>) | undefined;
  }) | undefined;
  readonly onOnePasswordReady?: (() => void) | undefined;
  readonly onTriggerBusEvent?: ((env: import('@goodvibes/contracts').EventEnvelope) => void) | undefined;
  readonly onClusterStateMutated?: ((method?: string) => void) | undefined;
  readonly onPaymentsReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
  readonly onBrowserReady?: ((ctrl: BrowserController | null) => void) | undefined;
  readonly sharedCardRedactor?: CardMaterialRedactor | undefined;
  readonly optInRuntimes?: DaemonOptInRuntimes | undefined;
  readonly getHostCeiling?: (() => PermissionMode) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  /** The same for logs, traces and support bundles, where the names of the user's own servers can be read. */
  readonly getSecretsForLogs?: (() => readonly string[]) | undefined;
  readonly onScheduleDue?: ((schedule: ScheduleRecord, ctx?: ScheduleRunContext) => Promise<void> | void) | undefined;
  readonly getTimeZone?: (() => string | undefined) | undefined;
  readonly onWatcherChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  readonly onWatchersReady?: ((registry: WatcherRegistry | null) => void) | undefined;
  readonly launchContractAttempt?: ContractRunLauncherFn | undefined;
  readonly cancelContractSession?: ((sessionId: string) => Promise<void> | void) | undefined;
  readonly contractAttemptSessions?: ContractAttemptSessions | undefined;
  readonly contractWorktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  /** The project of a workflow, schedule, trigger, watcher or CI watch, by where it is made or started. */
  readonly resolveProject?: ProjectResolver | undefined;
  /** The folder of the project a session belongs to. */
  readonly projectFolderOf?: ((sessionId: string) => string | undefined) | undefined;
  /** The project folder meant with a folder the user works in, such as a worktree. */
  readonly projectFolderFor?: ((folder: string) => string) | undefined;
  readonly listProjects?: (() => readonly ProjectRecord[]) | undefined;
  readonly isAdminCaller?: (() => boolean) | undefined;
  readonly allowWorktreeProvisioning?: (() => boolean) | undefined;
  readonly hasDecisionId?: ((id: string) => boolean) | undefined;
  readonly onContractsReady?: ((engine: ContractEngine | null) => void) | undefined;
  readonly onBoardChanged?: ((projectId: string) => void) | undefined;
  readonly defaultTriggerCwd?: (() => string | undefined) | string | undefined;
  readonly workflowStepRunner?: WorkflowStepRunner | undefined;
  readonly workflowToolRunner?: WorkflowToolRunner | undefined;
  readonly workflowRemoteStepExecutor?: import('@goodvibes/mod-workflows').WorkflowRemoteStepExecutor<import('@goodvibes/mod-workflows').WorkflowStepDef, import('@goodvibes/mod-workflows').WorkflowStepRunContext> | undefined;
  readonly resolveWorkflowParentRunId?: ((sessionId: string) => string | undefined) | undefined;
  readonly onWorkflowRunRead?: ((sessionId: string, runId: string, text: string) => void) | undefined;
  /** Whether the reply of a session is stopped only for a message or a pause. */
  readonly isReplyInterrupted?: ((sessionId: string) => boolean) | undefined;
  /** Waits for work that the reply of a session started, without the place the reply has. */
  readonly whileOthersWork?: (<T>(sessionId: string, wait: () => Promise<T>) => Promise<T>) | undefined;
  readonly onWorkflowsReady?: ((engine: WorkflowEngine | null) => void) | undefined;
  readonly autoResumeInterruptedWorkflows?: boolean | undefined;
  readonly whenToolsReady?: ((toolNames: readonly string[]) => Promise<void>) | undefined;
  readonly onHooksReady?: ((engine: HookChainEngine | null) => void) | undefined;
  readonly onHookWarning?: ((sessionId: string, warning: RuleWarning) => void) | undefined;
  readonly onHookRun?: HookRunWatcher | undefined;
  /** Each time what was dictated and is kept has changed. */
  readonly onRecordings?: (() => void) | undefined;
  readonly onVoiceReady?: ((voice: VoiceService) => void) | undefined;
  /** Each time a command on an SSH host begins, ends or goes from their list. */
  readonly onSshRuns?: ((areRunning: boolean) => void) | undefined;
  readonly onMemoryReady?: ((handle: MemoryModuleHandle | null) => void) | undefined;
  readonly onKnowledgeReady?: ((store: KnowledgeGraphStore | null) => void) | undefined;
  readonly getEmbeddingProvider?: (() => EmbeddingProvider) | undefined;
  readonly getProjectRoot?: (() => string | undefined) | undefined;
  readonly getProjectRoots?: (() => readonly string[]) | undefined;
  readonly onSkillsReady?: ((registry: SkillRegistry | null) => void) | undefined;
  readonly onSkillProposalsChanged?: (() => void) | undefined;
  readonly isIdle?: (() => boolean) | undefined;
  readonly onObserveReady?: ((svc: ObserveService | null) => void) | undefined;
  readonly noticeHooks?: NoticeHooks | undefined;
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
  readonly ciRepairSessions?: CiRepairSessions | undefined;
  readonly onVolumeAlert?: ((alert: import('@goodvibes/mod-observe').JudgmentVolumeAlert) => void) | undefined;
  readonly onPromptTrigger?: ((chat: import('@goodvibes/mod-triggers').TriggeredChat) => Promise<void> | void) | undefined;
  readonly onConsolidationReceipt?: ((receipt: import('@goodvibes/mod-memory').MemoryConsolidationReceipt, formatted: string) => void) | undefined;
  readonly resolveEntryTransport?: (() => import('@goodvibes/mod-payments').PaymentEntryTransport) | undefined;
  readonly purchaseHost?: import('@goodvibes/mod-payments').PurchaseHost | undefined;
  readonly onHomeAssistantTurn?: ((req: { readonly text: string; readonly conversationId?: string | undefined; readonly deviceId?: string | undefined }) => Promise<string>) | undefined;
  readonly onChannelInbound?: ((msg: ChannelInboundMessage, mayGoElsewhere?: boolean) => Promise<boolean>) | undefined;
  readonly onChannelMessagesLeftOut?: ((channelId: string, text: string) => boolean) | undefined;
  readonly isMessageInSession?: ((messageId: string) => boolean) | undefined;
  /** Settles which of the user's machines answers a chat that several have set up. */
  readonly messageSharing?: import('@goodvibes/mod-channels').MessageSharing | undefined;
  readonly screenUntrustedContent?: ((origin: string, rawText: string) => Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }>) | undefined;
  /** Says why a command is never run. `stop` ends a check that takes long, and then the command isn't run. */
  readonly isNeverRun?: ((command: string, workspaceRoot?: string, stop?: AbortSignal) => Promise<string | undefined>) | undefined;
  readonly isProgramNeverRun?: ((path: string) => boolean) | undefined;
  readonly runsWithoutAsking?: ((sessionId?: string) => boolean) | undefined;
  readonly requireOsContainment?: (() => boolean) | undefined;
  /** What the user's own hooks and triggers have as `/tmp`, see `sessionFolder`. Undefined where nothing may be written. */
  readonly commandFolder?: ((sessionId?: string) => string | undefined) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  readonly githubForge?: GitHubForgeService | undefined;
  readonly findRepository?: RepositoryFinder | undefined;
  readonly forgeAddresses?: (() => ForgeAddresses) | undefined;
  /** For which server a stored token or password is. Refuses while another password manager has not given its address. */
  readonly serverOfToken?: ((key: string) => string | undefined) | undefined;
  /** The same for where there is time to wait for that one. */
  readonly serverOfTokenAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly emailPollIntervalMs?: number | undefined;
  readonly onEmailTriageNotice?: ((notice: import('@goodvibes/mod-email').InboundTriageNotice) => Promise<void> | void) | undefined;
  readonly onEmailAccounts?: ((accounts: readonly import('@goodvibes/mod-email').EmailAccountRecord[]) => void) | undefined;
  readonly onMailsChanged?: (() => void) | undefined;
  readonly onMailFilesReady?: ((openings: import('@goodvibes/mod-email').FileOpenings) => void) | undefined;
  readonly onCalendarChanged?: (() => void) | undefined;
  readonly onOccasionsChanged?: (() => void) | undefined;
  /** Resolves when the start is over. */
  readonly whenStarted?: (() => Promise<void>) | undefined;
  /** False for a module that the user turns on later. */
  readonly isServiceStarting?: (() => boolean) | undefined;
  /** GoodVibes ends, so that a module is not turned off but goes on after the next start. */
  readonly isEnding?: (() => boolean) | undefined;
  readonly onSecretChanged?: ((listener: (key: string) => void) => () => void) | undefined;
  readonly onOutsideKeys?: ((listener: () => void) => () => void) | undefined;
  readonly onOccasionDue?: ((due: readonly import('@goodvibes/mod-occasions').DueOccasion[], reminders: string) => void) | undefined;
  readonly onDateReminders?: ((reminders: import('@goodvibes/mod-occasions').OutsideReminders) => void) | undefined;
}): OptInModuleEntry[] {
  const listVaultKeys = (): readonly string[] => {
    try {
      return (deps.secretsStore?.list?.() ?? []).map((r) => r.key);
    } catch {
      return [];
    }
  };
  const afterOwnKeys = (names: RegExp, module: GoodVibesModule): GoodVibesModule =>
    afterKeys(module, () => fetchKeys(deps.secretsStore, names));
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
  // What is saved comes first, so with that the variables of the same name count for nothing.
  const outsideKey = (key: string): OutsideKey | undefined => {
    if (isInternalVaultUriRef(key)) return undefined;
    return deps.secretsStore?.outsideKey?.(key, canBeStoredAs(key) && !hasVaultKey(key) ? process.env : {});
  };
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
          const name = curKey;
          const isStillThere = (): boolean => deps.secretPort?.get(name) === raw;
          const resolved = deps.secretsStore?.resolveSecretStringAsync
            ? await deps.secretsStore.resolveSecretStringAsync(raw, { isStillThere })
            : deps.secretsStore?.resolveRefAsync
              ? await deps.secretsStore.resolveRefAsync(raw, {})
              : await resolveSecretAsync(curKey);
          if (resolved === undefined && !isStillThere()) return resolveVaultOnlyKeyAsync(key, allowHopTarget);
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
  /** The tokens of the forges and the trackers. */
  const savedTokens = { vaultSecretResolver, hasVaultKey, savedFor: deps.serverOfToken };
  const resolvedSecretPort = deps.secretPort
    ? {
        get: vaultSecretResolver,
        getAsync: vaultSecretResolverAsync,
        set: (key: string, value: string, isFor?: string): void => { deps.secretPort!.set(key, value, isFor); },
        setAll: (changes: SecretChanges): void => { deps.secretPort!.setAll(changes); },
        savedFor: (key: string): string | undefined => deps.secretPort!.savedFor?.(key),
        noteFor: (places: Parameters<NonNullable<KeyPlaces['noteFor']>>[0]): void => { deps.secretPort!.noteFor?.(places); },
        delete: (key: string): boolean => deps.secretPort!.delete(key),
        ...(deps.secretPort.has ? { has: (key: string): boolean => deps.secretPort!.has!(key) } : {}),
      }
    : undefined;
  const asyncVaultSecretStore = deps.secretPort
    ? {
        get: vaultSecretResolverAsync,
        set: (key: string, value: string): void => { deps.secretPort!.set(key, value); },
        setAll: (changes: SecretChanges): void => { deps.secretPort!.setAll(changes); },
        delete: (key: string): boolean => deps.secretPort!.delete(key),
        ...(deps.secretPort.has ? { has: (key: string): boolean => deps.secretPort!.has!(key) } : {}),
      }
    : undefined;
  let lazySharedCardRedactor: CardMaterialRedactor | undefined = deps.sharedCardRedactor;
  const getSharedCardRedactor = async (): Promise<CardMaterialRedactor> => {
    if (!lazySharedCardRedactor) {
      lazySharedCardRedactor = new CardMaterialRedactor();
    }
    return lazySharedCardRedactor;
  };
  let activeBrowser: BrowserController | null = null;
  let activePayments: PaymentsRuntimeHandle | null = null;
  let activeOwnerProfile: OwnerProfileStore | null = null;
  const resolveEffectiveIsKnownSession = (): ((sessionId: string) => boolean) | undefined => {
    if (deps.isKnownSession) return deps.isKnownSession;
    try {
      const row = deps.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
        )
        .get();
      if (!row) return undefined;
    } catch {
      return undefined;
    }
    return (sid: string): boolean => {
      try {
        const row = deps.db
          .query<{ status: string }, [string]>('SELECT status FROM sessions WHERE id = ?')
          .get(sid);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    };
  };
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
  const whyNoSecretForBrowser = browserSecretPort
    ? (key: string): string => whyNoBrowserSecret(key, { ...browserSecretPort, outsideKey })
    : undefined;
  // Labels saved memories and skill proposals as coming from outside. Nothing is allowed or refused by it.
  const holdsOutsideText = (sessionId: string): boolean =>
    deps.exposure.isExposed(sessionId) || Boolean(deps.isNonOwnerSession?.(sessionId));
  const recordUntrustedModuleRead = (info: { readonly sessionId: string; readonly origin: string; readonly content: string }): void => {
    deps.exposure.record(info.sessionId, 'mcp', info.origin);
    deps.taintLedger?.recordRead(info.sessionId, 'mcp', info.origin, info.content);
  };
  let board: KanbanBoardStore | null = null;
  let knowledge: KnowledgeGraphStore | null = null;
  /** The tasks that agents saved in the knowledge go onto the board, as soon as both modules are there. */
  const moveSavedTasksToBoard = (): void => {
    if (!board || !knowledge) return;
    const toBoard = board;
    try {
      const projects = new Set(deps.listProjects?.().map(({ id }) => id));
      knowledge.moveSavedTasks((id) => projects.has(id), (tasks) => toBoard.together(() => {
        for (const { projectId = BOARD_WITHOUT_PROJECT, title, description, column, isFromOutside } of tasks) {
          toBoard.createCard({
            projectId, title, description, status: column, wipCap: Number.MAX_SAFE_INTEGER, tainted: isFromOutside, exposed: isFromOutside,
          });
        }
      }));
    } catch (err) {
      console.error(`[goodvibes-daemon] The saved tasks could not be moved to the board: ${err instanceof Error ? err.message : String(err)}`);
    }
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
      load: loader,
    };
  };
  const areSchedulesAndWatchersOn = (): boolean => isSwitchOn(SCHEDULES_AND_WATCHERS, deps.readSetting?.(SCHEDULES_AND_WATCHERS.key));

  return [
    // Intelligence, Browser & Automation
    entry('mod-memory', async () => {
      const modMem = await import('@goodvibes/mod-memory');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.memory = {
          exportReplicableMemories: modMem.exportReplicableMemories,
          ingestReplicatedMemory: modMem.ingestReplicatedMemory,
          ingestReplicatedTombstone: modMem.ingestReplicatedTombstone,
        };
        if (!deps.optInRuntimes.knowledge) {
          const modKnow = await import('@goodvibes/mod-knowledge');
          deps.optInRuntimes.knowledge = {
            TurnInjectionHistory: modKnow.TurnInjectionHistory,
            buildTurnKnowledgeInjection: modKnow.buildTurnKnowledgeInjection,
          };
        }
      }
      return modMem.createMemoryModule(deps.db, {
        judgmentPort: deps.judgmentPort,
        isIdle: deps.isIdle,
        isSessionExposed: holdsOutsideText,
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        onUntrustedRead: recordUntrustedModuleRead,
        ...(deps.getEmbeddingProvider ? { embeddingProvider: deps.getEmbeddingProvider() } : {}),
        getExtraSecrets: deps.getExtraSecrets,
        onReady: deps.onMemoryReady,
        ...(deps.onConsolidationReceipt ? { onConsolidationReceipt: deps.onConsolidationReceipt } : {}),
        writeLarge: deps.writeLarge,
        writeInSteps: deps.writeInSteps,
        readApart: deps.readApart,
      });
    }),
    entry('mod-knowledge', async () => {
      const modKnow = await import('@goodvibes/mod-knowledge');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.knowledge = {
          TurnInjectionHistory: modKnow.TurnInjectionHistory,
          buildTurnKnowledgeInjection: modKnow.buildTurnKnowledgeInjection,
        };
      }
      return modKnow.createKnowledgeModule(deps.db, {
        judgmentPort: deps.judgmentPort,
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        getCallerPrincipal: deps.getCallerPrincipal,
        onUntrustedRead: recordUntrustedModuleRead,
        ...(deps.getEmbeddingProvider ? { embeddingProvider: deps.getEmbeddingProvider() } : {}),
        onReady: (store) => {
          deps.onKnowledgeReady?.(store);
          knowledge = store;
          moveSavedTasksToBoard();
        },
        writeLarge: deps.writeLarge,
        writeInSteps: deps.writeInSteps,
        readApart: deps.readApart,
      });
    }),
    entry('mod-schedules', async () => {
      const { createSchedulesModule } = await import('@goodvibes/mod-schedules');
      return createSchedulesModule(deps.db, {
        onDue: deps.onScheduleDue,
        resolveProject: deps.resolveProject,
        getTimeZone: deps.getTimeZone,
        isNonOwnerSession: deps.isNonOwnerSession,
        isServiceStarting: deps.isServiceStarting,
        isOn: areSchedulesAndWatchersOn,
        ...(deps.subscribeSetting ? { onSwitch: (listener) => deps.subscribeSetting!(SCHEDULES_AND_WATCHERS.key, listener) } : {}),
      });
    }),
    entry('mod-watchers', async () => {
      const { createWatchersModule } = await import('@goodvibes/mod-watchers');
      return createWatchersModule(deps.db, {
        onChanges: deps.onWatcherChanges,
        isOn: areSchedulesAndWatchersOn,
        onReady: deps.onWatchersReady,
        resolveProject: deps.resolveProject,
        pollIntervalMs: 10_000,
      });
    }),
    entry('mod-triggers', async () => {
      const { createTriggersModule } = await import('@goodvibes/mod-triggers');
      const resolveDefaultTriggerCwd = (): string | undefined =>
        (typeof deps.defaultTriggerCwd === 'function' ? deps.defaultTriggerCwd() : deps.defaultTriggerCwd)
        ?? deps.getProjectRoot?.();
      return createTriggersModule(deps.db, deps.onTriggersReady, {
        isNeverRun: deps.isNeverRun,
        defaultCwd: resolveDefaultTriggerCwd,
        resolveProject: deps.resolveProject,
        projectFolder: (projectId) => deps.listProjects?.().find((p) => p.id === projectId)?.path,
        commandFolder: deps.commandFolder,
        onPromptTrigger: deps.onPromptTrigger,
        ...(deps.onTriggerBusEvent ? { onBusEvent: deps.onTriggerBusEvent } : {}),
        whenStarted: deps.whenStarted,
        isEnding: deps.isEnding,
      });
    }),
    entry('mod-ci-watch', async () => {
      const {
        CiWatchService,
        createCiWatchModule,
        formatFailingCheckSummary,
        mapForgejoStatusToCiCheck,
        mapGitLabStatusToCiCheck,
        runOfForgejoStatus,
        runOfGitLabPipeline,
      } = await import('@goodvibes/mod-ci-watch');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.ciWatch = { formatFailingCheckSummary };
      }
      const githubForge = deps.githubForge ?? new GitHubForgeService({ secretResolver: deps.secretResolver });
      let gitlabForge: GitLabForgeService | undefined;
      const gitlabService = async (): Promise<GitLabForgeService> => {
        const { GitLabForgeService } = await import('@goodvibes/forge-gitlab');
        gitlabForge ??= new GitLabForgeService(fetch, process.env, savedTokens);
        return gitlabForge;
      };
      const keysFor = (forge: CiForgeKind): Promise<void> => fetchKeys(deps.secretsStore, READ_AT_ONCE[forge]);
      const multiForgeFetcher: ForgeCheckFetcher = async (target) => {
        await keysFor(target.forge);
        if (target.forge === 'github') {
          return githubForge.getChecks(target.owner, target.repo, target.ref, { sparing: true, verdict: true });
        }
        if (target.forge === 'gitlab') {
          const { mergeRequestOfRef } = await import('@goodvibes/forge-gitlab');
          const { ref } = target;
          const mergeRequest = mergeRequestOfRef(ref) ?? target.prNumber;
          const pipelines = await (await gitlabService()).decidingPipelines(`${target.owner}/${target.repo}`, { ref, mergeRequest });
          return pipelines.map((pl) => {
            const mapped = mapGitLabStatusToCiCheck(pl.status);
            return {
              name: `gitlab-pipeline-${pl.id}`,
              status: mapped.status,
              conclusion: mapped.conclusion,
              run: runOfGitLabPipeline(pl.id, pl.failedAt),
              commit: pl.commit,
              ...(pl.webUrl ? { detailsUrl: pl.webUrl } : {}),
              ...(pl.mergeRequest !== undefined ? { mergeRequest: pl.mergeRequest } : {}),
              ...(pl.startedBy !== undefined ? { startedBy: pl.startedBy } : {}),
              ...(pl.isLeftOver ? { isLeftOver: true as const } : {}),
            };
          });
        }
        if (target.forge === 'forgejo') {
          const forgejo = await forgejoService();
          const checks = await forgejo.getCommitChecks(target.owner, target.repo, target.ref);
          const meanings = new Map<string | undefined, Promise<FailedJobMeans>>();
          return Promise.all(checks.map(async (c) => {
            const mapped = mapForgejoStatusToCiCheck(c.status);
            const check = {
              name: c.context || 'forgejo-status',
              status: mapped.status,
              conclusion: mapped.conclusion,
              run: runOfForgejoStatus(c.context, c.createdAt),
              commit: c.commit,
              ...(c.targetUrl ? { detailsUrl: c.targetUrl } : {}),
              ...(c.description ? { jobLogExcerpt: c.description } : {}),
            };
            if (mapped.conclusion !== 'failure') return check;
            const run = c.targetUrl?.replace(/\/jobs\/\d+\/?$/, '');
            const means = meanings.get(run) ?? forgejo.meaningOfFailedJob(target.owner, target.repo, c.targetUrl);
            meanings.set(run, means);
            return asItCounts(check, await means);
          }));
        }
        return [];
      };
      const forgejoService = async (): Promise<ForgejoService> => {
        const { ForgejoService } = await import('@goodvibes/forge-forgejo');
        return new ForgejoService(fetch, process.env, savedTokens);
      };
      const meaningOfFailure = async ({ forge, owner, repo, check, suiteId, endedAt, job }: ReportedFailure): Promise<FailureVerdict> => {
        if (forge === 'github' && suiteId !== undefined) {
          await keysFor(forge);
          const { means, runOf } = await githubForge.judgeFailedJob(owner, repo, suiteId);
          return { means, run: runOf(check.run, endedAt) };
        }
        if (forge === 'gitlab' && job) {
          if (job.commit === undefined) return { means: 'open' };
          await keysFor(forge);
          return { means: await (await gitlabService()).meaningOfFailedJob(`${owner}/${repo}`, job.commit, job) };
        }
        if (forge !== 'forgejo') return { means: 'failure' };
        await keysFor(forge);
        return { means: await (await forgejoService()).meaningOfFailedJob(owner, repo, check.detailsUrl) };
      };
      const newestCommit = async ({ forge, owner, repo, ref, prNumber }: CiWatchTarget): Promise<string | undefined> => {
        // GitLab names the commit with the pipelines that decide.
        if (forge === 'gitlab') return undefined;
        await keysFor(forge);
        return (forge === 'github' ? githubForge : await forgejoService()).newestCommit(owner, repo, ref, prNumber);
      };
      const askerOf = async (forge: CiForgeKind): Promise<string> => {
        await keysFor(forge);
        return (forge === 'github' ? githubForge : forge === 'gitlab' ? await gitlabService() : await forgejoService()).asker();
      };
      return createCiWatchModule(
        () => new CiWatchService(
          githubForge,
          deps.db,
          {
            forgeCheckFetcher: multiForgeFetcher,
            meaningOfFailure,
            newestCommit,
            marksOfBranches: async (owner, repo, branches) => {
              await keysFor('github');
              return githubForge.marksOfBranches(owner, repo, branches);
            },
            askerOf,
            sessions: deps.ciRepairSessions,
            forgeAddresses: deps.forgeAddresses,
          },
        ),
        {
          pollIntervalMs: 60_000,
          onFailure: deps.onCiFailure,
          resolveProject: deps.resolveProject,
          listProjects: deps.listProjects,
          resolveSecretAsync,
          screenUntrustedContent: deps.screenUntrustedContent,
          onReady: deps.onCiWatchReady,
        },
      );
    }),
    entry('mod-workflows', async () => {
      const { createWorkflowsModule, RemoteWorkerDisconnectedError, WorkflowEngine } = await import('@goodvibes/mod-workflows');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.workflows = { RemoteWorkerDisconnectedError };
      }
      const engineOrDb = deps.workflowRemoteStepExecutor
        ? new WorkflowEngine(deps.db, {
            toolRunner: deps.workflowToolRunner,
            remoteExecutor: deps.workflowRemoteStepExecutor,
            resolveParentRunId: deps.resolveWorkflowParentRunId,
            writeLarge: deps.writeLarge,
          })
        : deps.db;
      return createWorkflowsModule(engineOrDb, deps.workflowStepRunner, {
        isNonOwnerSession: deps.isNonOwnerSession,
        resolveParentRunId: deps.resolveWorkflowParentRunId,
        writeLarge: deps.writeLarge,
        ...(deps.workflowToolRunner ? { toolRunner: deps.workflowToolRunner } : {}),
        resolveProject: deps.resolveProject,
        getTimeZone: deps.getTimeZone,
        onRunRead: deps.onWorkflowRunRead,
        isInterrupted: deps.isReplyInterrupted,
        whileOthersWork: deps.whileOthersWork,
        starters: () => workflowStarters(deps.db),
        ...(deps.onWorkflowsReady ? { onReady: deps.onWorkflowsReady } : {}),
        autoResumeInterrupted: deps.autoResumeInterruptedWorkflows ?? true,
        whenToolsReady: deps.whenToolsReady,
        isEnding: deps.isEnding,
      });
    }),
    entry('mod-browser', async () => {
      const { BrowserController, createBrowserModule } = await import('@goodvibes/mod-browser');
      const cardFieldGuard = await getSharedCardRedactor();
      return createBrowserModule(() => new BrowserController(deps.exposure, fetch, {
        secretResolver: browserSecretResolver,
        secretResolverAsync: resolveBrowserSecretAsync,
        whyNoSecret: whyNoSecretForBrowser,
        taintLedger: deps.taintLedger,
        judgmentPort: deps.judgmentPort,
        runsWithoutAsking: deps.runsWithoutAsking,
        cardFieldGuard,
        startBrowserWhenNeeded: true,
        isNeverRun: deps.isProgramNeverRun,
      }), {
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        isNeverRun: deps.isProgramNeverRun,
        taintLedger: deps.taintLedger,
        onReady: (b) => {
          activeBrowser = b;
          deps.onBrowserReady?.(b);
          // Tried again when a browser is needed, and a failure is told there.
          b?.endLeftBrowsers().catch(() => {});
        },
      });
    }),
    entry('mod-skills', async () => {
      const {
        buildAvailableSkillsIndex,
        createSkillsModule,
        SkillRegistry,
        SkillsIndexDeltaTracker,
      } = await import('@goodvibes/mod-skills');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.skills = {
          buildAvailableSkillsIndex,
          SkillsIndexDeltaTracker,
        };
      }
      const getSortedProjectRoots = (): string[] => {
        const rawRoots = deps.getProjectRoots?.() ?? (() => {
          const single = deps.getProjectRoot?.();
          return single ? [single] : [];
        })();
        return [...new Set(rawRoots.map((r) => resolve(r)))].sort((a, b) => a.localeCompare(b));
      };
      const { dataDir } = deps;
      const skillOpts = {
        isKeySaved: hasVaultKey,
        isNonOwnerSession: deps.isNonOwnerSession,
        isSessionExposed: holdsOutsideText,
        isSessionTainted: (sid: string) => holdsOutsideText(sid) || Boolean(deps.taintLedger?.hasSources(sid)),
        lacksFullRights: () => {
          const caller = requestPrincipalStorage.getStore();
          return caller !== undefined && !isHostAdminPrincipal(caller);
        },
        getProjectRoots: getSortedProjectRoots,
        projectOf: deps.projectFolderOf,
        projectFor: deps.projectFolderFor,
        onProposalsChanged: deps.onSkillProposalsChanged,
        ...(dataDir ? {
          dataDir,
          folderForCommands: (sessionId: string, skillId: string, folder: string, signal?: AbortSignal) => workingFolder(dataDir, sessionId, skillId, folder, signal),
        } : {}),
      };
      const skillsReg = new SkillRegistry(deps.db, skillOpts);
      const inner = createSkillsModule(skillsReg, skillOpts);
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          try {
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
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
      });
    }),
    entry('mod-hooks', async () => {
      const { createHooksModule } = await import('@goodvibes/mod-hooks');
      return createHooksModule(
        deps.db,
        deps.onHooksReady,
        {
          isNeverRun: deps.isNeverRun,
          judgmentPort: deps.judgmentPort,
          secretStore: resolvedSecretPort,
          requireOsContainment: deps.requireOsContainment,
          commandFolder: deps.commandFolder,
          onWarning: deps.onHookWarning,
          onRun: deps.onHookRun,
        },
      );
    }),
    // Personal Ops & Channels
    entry('mod-email', async () => {
      const { createEmailModule } = await import('@goodvibes/mod-email');
      const { officeTextIn } = await import('@goodvibes/documents/text-file');
      const { answerAboutPdf } = await import('@goodvibes/documents/pdf');
      const { dataDir } = deps;
      if (dataDir) await removeMailFiles(dataDir);
      return createEmailModule(deps.db, deps.exposure, undefined, {
        officeText: officeTextIn,
        ...(dataDir ? {
          pdfAnswer: (attachmentId, fetchFile, question, signal) => fromMailFile(dataDir, attachmentId, fetchFile, (path) => answerAboutPdf(path, question, signal)),
          pictureAnswer: (attachmentId, fetchFile, page) => mailPictureToShow(dataDir, attachmentId, fetchFile, page),
          onFilesGone: (attachmentIds) => {
            void removeMailFiles(dataDir, attachmentIds).catch((err: unknown) => {
              console.error(`[goodvibes-daemon] Files of deleted mails could not be removed: ${err instanceof Error ? err.message : String(err)}`);
            });
          },
        } : {}),
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        outsideKey,
        onOutsideKeys: deps.onOutsideKeys,
        secretStore: resolvedSecretPort,
        serverOfToken: deps.serverOfToken,
        serverOfTokenAsync: deps.serverOfTokenAsync,
        env: process.env,
        taintLedger: deps.taintLedger,
        judgmentPort: deps.judgmentPort,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        pollIntervalMs: deps.emailPollIntervalMs ?? 60_000,
        whenStarted: deps.whenStarted,
        ...(deps.onEmailTriageNotice ? {
          onTriageNotice: (notice) => {
            void Promise.resolve(deps.onEmailTriageNotice?.(notice)).catch(() => {});
          },
        } : {}),
        onAccounts: deps.onEmailAccounts,
        onMailsChanged: deps.onMailsChanged,
        device: () => passkeyHolder(requestPrincipalStorage.getStore()),
        onOpenings: deps.onMailFilesReady,
        writeLarge: deps.writeLarge,
        writeInSteps: deps.writeInSteps,
        readApart: deps.readApart,
      });
    }),
    entry('mod-calendar', async () => {
      const { createCalendarModule } = await import('@goodvibes/mod-calendar');
      return createCalendarModule(deps.db, {
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        outsideKey,
        onOutsideKeys: deps.onOutsideKeys,
        secretStore: resolvedSecretPort,
        serverOfToken: deps.serverOfTokenAsync,
        exposure: deps.exposure,
        taintLedger: deps.taintLedger,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        getTimeZone: deps.getTimeZone,
        onChanged: deps.onCalendarChanged,
        whenStarted: deps.whenStarted,
        onSecretChanged: deps.onSecretChanged,
        writeInSteps: deps.writeInSteps,
      });
    }),
    entry('mod-voice', async () => {
      const { createVoiceModule, VoiceService } = await import('@goodvibes/mod-voice');
      return createVoiceModule(() => {
        const service = new VoiceService(
          fetch,
          process.env,
          deps.getExtraSecrets,
          undefined,
          undefined,
          vaultSecretResolver,
          resolveSecretAsync,
          vaultSecretResolverAsync,
          hasVaultKey,
          () => deps.readSetting?.(SPEECH_LANGUAGE_SETTING),
          undefined,
          {
            dir: deps.dataDir === undefined ? undefined : join(deps.dataDir, 'voice-recordings'),
            onChange: deps.onRecordings,
            device: () => passkeyHolder(requestPrincipalStorage.getStore()),
            hasOnlyItsOwn: () => isRestrictedDevicePrincipal(requestPrincipalStorage.getStore()),
          },
          deps.serverOfTokenAsync,
          outsideKey,
        );
        deps.onVoiceReady?.(service);
        return service;
      });
    }),
    entry('mod-payments', async () => {
      const { createPaymentsModule } = await import('@goodvibes/mod-payments');
      const redactor = await getSharedCardRedactor();
      return createPaymentsModule(deps.db, {
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        judgmentPort: deps.judgmentPort,
        cardSecrets: deps.secretPort,
        redactor,
        browserEngine: () => activeBrowser ?? undefined,
        resolveEntryTransport: deps.resolveEntryTransport ?? (() => 'remote-unpaired'),
        purchaseHost: deps.purchaseHost,
        getTimeZone: deps.getTimeZone,
        onReady: (handle) => {
          activePayments = handle;
          deps.onPaymentsReady?.(handle);
        },
      });
    }),
    entry('mod-homeassistant', async () => {
      const { createHomeAssistantModule, HomeAssistantClient } = await import('@goodvibes/mod-homeassistant');
      return createHomeAssistantModule(
        () => new HomeAssistantClient(fetch, process.env, undefined, {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          secretResolverAsync: resolveSecretAsync,
          vaultSecretResolverAsync,
          secretStore: resolvedSecretPort,
          serverOfToken: deps.serverOfTokenAsync,
          db: deps.db,
          isKnownSession: resolveEffectiveIsKnownSession(),
        }),
        {
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      );
    }),
    entry('mod-bookmarks', async () => {
      const { createBookmarksModule } = await import('@goodvibes/mod-bookmarks');
      return createBookmarksModule(deps.db, {
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
      });
    }),
    entry('mod-checkins', async () => {
      const { createCheckinsModule } = await import('@goodvibes/mod-checkins');
      return createCheckinsModule(deps.db, {
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
      });
    }),
    entry('mod-occasions', async () => {
      const { createOccasionsModule } = await import('@goodvibes/mod-occasions');
      return createOccasionsModule(deps.db, {
        getOwnerNames: () => activeOwnerProfile?.ownerNames() ?? [],
        getTimeZone: deps.getTimeZone,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        judgmentPort: deps.judgmentPort,
        onChanged: deps.onOccasionsChanged,
        onDue: deps.onOccasionDue,
        onOutsideReminders: deps.onDateReminders,
        whenStarted: deps.whenStarted,
      });
    }),
    entry('mod-channels', async () => {
      const [{ createChannelsModule }, { SAVED_ADDRESS, savedAddress }] = await Promise.all([
        import('@goodvibes/mod-channels'),
        import('@goodvibes/mod-homeassistant'),
      ]);
      return afterOwnKeys(READ_AT_ONCE.channels, createChannelsModule(deps.db, deps.exposure, undefined, {
        secretResolver: vaultSecretResolver,
        secretResolverAsync: resolveSecretAsync,
        vaultSecretResolverAsync,
        secretStore: resolvedSecretPort,
        warmSecrets: () => fetchKeys(deps.secretsStore, READ_AT_ONCE.channels),
        resolveHomeAssistantBaseUrl: () => savedAddress(deps.db, vaultSecretResolver(SAVED_ADDRESS)),
        onInboundMessage: deps.onChannelInbound,
        onMessagesLeftOut: deps.onChannelMessagesLeftOut,
        isInSession: deps.isMessageInSession,
        sharing: deps.messageSharing,
        onPaymentReplyOffer: async (replyText, isOneOfSeveral) => {
          if (!activePayments) return { handled: false };
          const res = await activePayments.windows.offerOwnerReply({ replyText, transport: 'paired-channel', isOneOfSeveral });
          return { handled: res.handled };
        },
        isPaymentReplyAwaited: () => (activePayments?.windows.listWaitingForReply().length ?? 0) > 0,
        onReady: deps.onChannelsReady,
        ...(deps.onHomeAssistantTurn ? { onHomeAssistantTurn: deps.onHomeAssistantTurn } : {}),
        ...(deps.getCallerPrincipal ? { getCallerPrincipal: deps.getCallerPrincipal } : {}),
        taintLedger: deps.taintLedger,
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
      }));
    }),
    entry('mod-owner-profile', async () => {
      const { createOwnerProfileModule, sanitizeLegacyProfileMarkdown } = await import('@goodvibes/mod-owner-profile');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.ownerProfile = { sanitizeLegacyProfileMarkdown };
      }
      return createOwnerProfileModule(
        deps.db,
        (store) => {
          activeOwnerProfile = store;
          deps.onOwnerProfileReady?.(store);
        },
        {
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId ?? (() => requestPrincipalStorage.getStore()?.sessionId),
          judgmentPort: deps.judgmentPort,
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
      const inner = createCloudflareModule(cfSvc);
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
        isNonOwnerSession: deps.isNonOwnerSession,
        isKnownSession: resolveEffectiveIsKnownSession(),
        resolveCallerSessionId: deps.resolveCallerSessionId,
        exposure: deps.exposure,
        taintLedger: deps.taintLedger,
        dataDir: deps.dataDir,
        onRuns: deps.onSshRuns,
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
                  handler: async (input, call) => {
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
                        throw new Error('This computer is no longer linked.');
                      }
                      resolvedToken = await resolveStoredPeerOutboundToken(link);
                      if (!resolvedToken) {
                        throw new Error(
                          `The token of "${link.label}" is not stored here yet. Enter it in Places, Machines, Linked Computers.`,
                        );
                      }
                    }
                    const innerHandler = reg.handler as (args: unknown, given: typeof call) => Promise<unknown>;
                    try {
                      return await innerHandler({
                        linkId: p.linkId,
                        method: p.method,
                        ...(p.params !== undefined ? { params: p.params } : {}),
                        bearerToken: resolvedToken,
                        ...(p.allowInsecureHttp !== undefined ? { allowInsecureHttp: p.allowInsecureHttp } : {}),
                      }, call);
                    } catch (err) {
                      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [resolvedToken]));
                    }
                  },
                });
                return;
              }
              if (reg.method === 'peers.revokeLink') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input, call) => {
                    const res = (await reg.handler(input, call)) as { readonly revoked: boolean };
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
                throw notAllowed(MAY_ONLY.shortTime);
              }
              if (!deps.secretPort) {
                throw new Error('Encrypted secrets store is unavailable');
              }
              const { secretPort } = deps;
              const names = peerOutboundTokenCandidateKeys({ id: p.linkId });
              if (p.clear === true && !p.bearerToken) {
                const cleared = names.some((name) => secretPort.get(name) !== undefined);
                secretPort.setAll(Object.fromEntries(names.map((name) => [name, null])));
                return { ok: true, linkId: p.linkId, stored: false, cleared };
              }
              const link = activePeerStore?.getLinkById(p.linkId) ?? undefined;
              if (!link || !link.enabled || link.revokedAt !== undefined) {
                throw new Error('This computer is no longer linked.');
              }
              secretPort.setAll({
                ...Object.fromEntries(names.map((name) => [name, null])),
                [peerOutboundTokenSecretKey(link.id)]: p.bearerToken!,
              });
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
      const modCluster = await import('@goodvibes/mod-cluster');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.cluster = {
          assertNoRawSecretInReplica: modCluster.assertNoRawSecretInReplica,
          classifyConfigPath: modCluster.classifyConfigPath,
          isEffectivelyRevoked: modCluster.isEffectivelyRevoked,
          ClusterJobLeaseManager: modCluster.ClusterJobLeaseManager,
          computeEffectiveSessionPermissionMode: modCluster.computeEffectiveSessionPermissionMode,
          getWorkerAuthToken: modCluster.getWorkerAuthToken,
          MemoryReplicationBridge: modCluster.MemoryReplicationBridge,
          sendMeshExecutionFrame: modCluster.sendMeshExecutionFrame,
          SessionReplicationManager: modCluster.SessionReplicationManager,
        };
      }
      const inner = modCluster.createClusterModule(deps.db, {
        secretStore: deps.secretPort
          ? {
              get: (k) => deps.secretPort!.get(k) ?? null,
              set: (k, v) => { deps.secretPort!.set(k, v); },
              delete: (k) => deps.secretPort!.delete(k),
            }
          : undefined,
        // macOS adds `.local` to the name.
        label: hostname().replace(/\.local$/i, '').slice(0, 64),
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
                handler: async (input, call) => {
                  const res = await reg.handler(input, call);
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
      const modRemote = await import('@goodvibes/mod-remote-access');
      if (deps.optInRuntimes) {
        deps.optInRuntimes.remoteAccess = {
          connectRelayWebSocket: modRemote.connectRelayWebSocket,
          RelayReachabilityController: modRemote.RelayReachabilityController,
          wrapDispatchWithStepUp: modRemote.wrapDispatchWithStepUp,
        };
      }
      const inner = modRemote.createRemoteAccessModule(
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
          isStillSo: deps.noticeHooks?.isStillSo,
          onArrived: deps.noticeHooks?.onArrived,
          onUndelivered: deps.noticeHooks?.onUndelivered,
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
                  handler: async (input, call) => {
                    const res = await reg.handler(input, call);
                    try { deps.onDevicePaired?.(); } catch { /* ignore */ }
                    return res;
                  },
                });
                return;
              }
              if (reg.method === 'pairing.companion.revoke' || reg.method === 'pairing.companion.rotate') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input, call) => {
                    const res = await reg.handler(input, call);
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
      return afterOwnKeys(READ_AT_ONCE.gitlab, createGitLabForgeModule(
        new GitLabForgeService(fetch, process.env, savedTokens),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
          findRepository: deps.findRepository,
        },
      ));
    }),
    entry('forge-forgejo', async () => {
      const { createForgejoModule, ForgejoService } = await import('@goodvibes/forge-forgejo');
      return afterOwnKeys(READ_AT_ONCE.forgejo, createForgejoModule(
        new ForgejoService(fetch, process.env, savedTokens),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
          findRepository: deps.findRepository,
        },
      ));
    }),
    entry('forge-bitbucket', async () => {
      const { createBitbucketForgeModule, BitbucketForgeService } = await import('@goodvibes/forge-bitbucket');
      return afterOwnKeys(READ_AT_ONCE.bitbucket, createBitbucketForgeModule(
        new BitbucketForgeService(fetch, process.env, { ...savedTokens, ...(resolvedSecretPort ? { secretStore: resolvedSecretPort } : {}) }),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
          findRepository: deps.findRepository,
        },
      ));
    }),
    entry('forge-azure-devops', async () => {
      const { createAzureDevOpsForgeModule, AzureDevOpsForgeService } = await import('@goodvibes/forge-azure-devops');
      return afterOwnKeys(READ_AT_ONCE.azureDevOps, createAzureDevOpsForgeModule(
        new AzureDevOpsForgeService(fetch, process.env, { ...savedTokens, ...(resolvedSecretPort ? { secretStore: resolvedSecretPort } : {}) }),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
          findRepository: deps.findRepository,
        },
      ));
    }),
    entry('tracker-linear', async () => {
      const { createLinearTrackerModule, LinearTrackerService } = await import('@goodvibes/tracker-linear');
      return afterOwnKeys(READ_AT_ONCE.linear, createLinearTrackerModule(
        new LinearTrackerService(fetch, process.env, savedTokens),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('tracker-jira', async () => {
      const { createJiraTrackerModule, JiraTrackerService } = await import('@goodvibes/tracker-jira');
      return afterOwnKeys(READ_AT_ONCE.jira, createJiraTrackerModule(
        new JiraTrackerService(fetch, process.env, savedTokens),
        {
          exposure: deps.exposure,
          taintLedger: deps.taintLedger,
          isNonOwnerSession: deps.isNonOwnerSession,
          isKnownSession: resolveEffectiveIsKnownSession(),
          resolveCallerSessionId: deps.resolveCallerSessionId,
        },
      ));
    }),
    entry('secrets-1password', async () => {
      const { createOnePasswordModule, OnePasswordService } = await import('@goodvibes/secrets-1password');
      const inner = createOnePasswordModule(
        new OnePasswordService(undefined, process.env, { vaultSecretResolver, listVaultKeys, serverOfToken: deps.serverOfToken }),
        deps.secretsStore ? { secretsStore: deps.secretsStore } : undefined,
      );
      return {
        manifest: inner.manifest,
        setup: async (ctx: ModuleContext) => {
          await inner.setup(ctx);
          void Promise.resolve(deps.secretsStore?.warmExternalRefsAsync?.(undefined, process.env)).catch(() => {}).then(() => {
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
        return isAdminPrincipal(caller);
      };
      return createContractsModule(deps.db, {
        launchAttempt: deps.launchContractAttempt,
        cancelSession: deps.cancelContractSession,
        attemptSessions: deps.contractAttemptSessions,
        worktreeProvisioner: deps.contractWorktreeProvisioner,
        resolveProjectPath: deps.resolveProjectPath,
        isAdminCaller: deps.isAdminCaller ?? isCurrentPrincipalAdmin,
        isPeerCaller: () => isPeerPrincipal(requestPrincipalStorage.getStore()),
        allowWorktreeProvisioning: deps.allowWorktreeProvisioning ?? (() => !isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())),
        requireOsContainment: deps.requireOsContainment,
        judgmentPort: deps.judgmentPort,
        whyModelFails: deps.whyModelFails,
        hasDecisionId: deps.hasDecisionId,
        isNonOwnerSession: deps.isNonOwnerSession,
        getSessionProjectId: deps.getSessionProjectId,
        exposure: deps.exposure,
        taintLedger: deps.taintLedger,
        declaredSecrets: deps.getExtraSecrets,
        onReady: deps.onContractsReady,
        onBoardChanged: deps.onBoardChanged,
        onBoardReady: (store) => {
          board = store;
          moveSavedTasksToBoard();
        },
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
      return createObserveModule(
        deps.db,
        {
          getExtraSecrets: deps.getSecretsForLogs,
          decisionLog: deps.decisionLog,
          getOtlpAuthHeader: () => deps.secretResolver?.('OTEL_EXPORTER_OTLP_AUTH_HEADER'),
          getOtlpAuthHeaderAsync: () => resolveSecretAsync('OTEL_EXPORTER_OTLP_AUTH_HEADER'),
          secretStore: resolvedSecretPort,
          ...(deps.onVolumeAlert ? { onVolumeAlert: deps.onVolumeAlert } : {}),
        },
        deps.onObserveReady,
      );
    }),
  ];
}
