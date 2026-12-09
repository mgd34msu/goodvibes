/**
 * Per-provider concurrent harness routing and cross-provider safety guards.
 *
 * GoodVibes Native (`'native'`) is ALWAYS the default. Hosted CLI harnesses
 * exist so an operator can run multiple vendor subscriptions concurrently in
 * the same workspace or fleet — for example:
 * - `openai` models in GoodVibes Native (`'native'`) or Codex CLI (`'codex'`)
 * - `anthropic` models in Claude Code CLI (`'claude-code'`)
 * - `google` / `gemini` models in Antigravity CLI (`'antigravity'`)
 *
 * Hard anti-ban invariant: a vendor-specific CLI harness NEVER runs another
 * vendor's models (`claude-code` only accepts `anthropic`, `codex` only accepts
 * `openai`, `antigravity` only accepts `google`/`gemini`). Mismatched explicit
 * selections, conflicting `provider` + `model` pairs, and unknown bare models
 * on single-vendor harnesses fail closed with `CrossProviderHarnessMismatchError`,
 * and legacy global harness overrides never cross-route a foreign provider.
 */
import { splitModelRegistryKey } from '../providers/registry-helpers.js';
import {
  HOSTED_HARNESS_SELECTION_IDS,
  type HostedHarnessId,
  type HostedHarnessSelectionId,
  type ProviderHarnessRoutingMap,
} from './types.js';

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'valueOf',
]);

const SAFE_PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_PROVIDER_HARNESS_ENTRIES = 64;

export class CrossProviderHarnessMismatchError extends Error {
  override readonly name = 'CrossProviderHarnessMismatchError';
  readonly harnessId: HostedHarnessId;
  readonly providerId: string;
  readonly model?: string | undefined;

  constructor(harnessId: HostedHarnessId, providerId: string, model?: string) {
    const modelPart = model ? ` (model "${model}")` : '';
    super(
      `Refusing to route "${providerId}"${modelPart} through hosted harness "${harnessId}". `
      + `Use GoodVibes Native or a harness that belongs to "${providerId}" so vendor subscriptions are never cross-routed.`,
    );
    this.harnessId = harnessId;
    this.providerId = providerId;
    this.model = model;
  }
}

function isHostedHarnessSelectionId(value: unknown): value is HostedHarnessSelectionId {
  return typeof value === 'string' && (HOSTED_HARNESS_SELECTION_IDS as readonly string[]).includes(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSingleVendorHarness(harness: HostedHarnessSelectionId): harness is 'claude-code' | 'codex' | 'antigravity' {
  return harness === 'claude-code' || harness === 'codex' || harness === 'antigravity';
}

/**
 * Canonicalize provider aliases into stable vendor buckets for harness routing.
 */
export function canonicalizeHarnessProviderId(provider: string | undefined): string | undefined {
  const raw = provider?.trim().toLowerCase();
  if (!raw) return undefined;
  switch (raw) {
    case 'anthropic':
    case 'claude':
    case 'claude-code':
      return 'anthropic';
    case 'openai':
    case 'openai-codex':
    case 'codex':
      return 'openai';
    case 'google':
    case 'gemini':
    case 'google-gemini':
    case 'google-ai':
    case 'antigravity':
      return 'google';
    default:
      return raw;
  }
}

function inferProviderFromBareModel(bareModel: string): string | undefined {
  const lower = bareModel.trim().toLowerCase();
  if (!lower || lower === 'default') return undefined;
  if (/^(?:claude|sonnet|opus|haiku)(?:[-._\s]|$)/.test(lower)) return 'anthropic';
  if (/^gemini(?:[-._\s]|$)/.test(lower)) return 'google';
  if (/^(?:gpt-|o[1-9](?:[-._\s]|$)|chatgpt-)/.test(lower) || lower.includes('codex')) return 'openai';
  return undefined;
}

function parseModelProviderSignals(model: string | undefined): {
  readonly prefixProvider: string | undefined;
  readonly bareModel: string | undefined;
  readonly inferredProvider: string | undefined;
} {
  const trimmed = model?.trim();
  if (!trimmed) {
    return { prefixProvider: undefined, bareModel: undefined, inferredProvider: undefined };
  }
  const sep = trimmed.indexOf(':');
  if (sep > 0 && sep < trimmed.length - 1) {
    const split = splitModelRegistryKey(trimmed);
    const prefixProvider = canonicalizeHarnessProviderId(split.providerId);
    const bareModel = split.resolvedModelId.trim() || undefined;
    const inferredProvider = bareModel ? inferProviderFromBareModel(bareModel) : undefined;
    return { prefixProvider, bareModel, inferredProvider };
  }
  return {
    prefixProvider: undefined,
    bareModel: trimmed,
    inferredProvider: inferProviderFromBareModel(trimmed),
  };
}

/**
 * Extract the canonical provider ID from an explicit provider field and/or a
 * model reference (`provider:model` or unambiguous bare model prefix).
 */
export function extractProviderFromModelRef(
  model: string | undefined,
  explicitProvider?: string | undefined,
): string | undefined {
  const fromExplicit = canonicalizeHarnessProviderId(explicitProvider);
  const { prefixProvider, inferredProvider } = parseModelProviderSignals(model);
  return fromExplicit ?? prefixProvider ?? inferredProvider;
}

/**
 * Strict vendor compatibility check between a harness and a provider ID.
 * - `'native'` supports every provider.
 * - `'claude-code'` ONLY supports `'anthropic'`.
 * - `'codex'` ONLY supports `'openai'`.
 * - `'antigravity'` ONLY supports `'google'` (Gemini / Antigravity).
 * - `'opencode'` and `'acp'` are multi-provider hosts.
 */
export function isProviderCompatibleWithHarness(
  harness: HostedHarnessSelectionId,
  provider: string | undefined,
): boolean {
  if (harness === 'native') return true;
  const canonical = canonicalizeHarnessProviderId(provider);
  if (!canonical) return true;
  switch (harness) {
    case 'claude-code':
      return canonical === 'anthropic';
    case 'codex':
      return canonical === 'openai';
    case 'antigravity':
      return canonical === 'google';
    case 'opencode':
    case 'acp':
      return true;
  }
}

/**
 * Throw `CrossProviderHarnessMismatchError` if `harness` cannot safely run
 * `provider` / `model`. Inspects BOTH `provider` and `model` (explicit prefix
 * AND bare model family) so conflicting inputs like
 * `{ provider: 'anthropic', model: 'google:gemini-2.5-pro' }` or unknown bare
 * models on single-vendor harnesses (`{ harness: 'claude-code', model: 'grok-3' }`)
 * always fail closed.
 */
export function assertProviderCompatibleWithHarness(
  harness: HostedHarnessSelectionId,
  provider: string | undefined,
  model?: string | undefined,
): void {
  if (harness === 'native') return;
  const fromExplicit = canonicalizeHarnessProviderId(provider);
  const { prefixProvider, bareModel, inferredProvider } = parseModelProviderSignals(model);

  if (fromExplicit && !isProviderCompatibleWithHarness(harness, fromExplicit)) {
    throw new CrossProviderHarnessMismatchError(harness, fromExplicit, model);
  }
  if (prefixProvider && !isProviderCompatibleWithHarness(harness, prefixProvider)) {
    throw new CrossProviderHarnessMismatchError(harness, prefixProvider, model);
  }
  if (inferredProvider && !isProviderCompatibleWithHarness(harness, inferredProvider)) {
    throw new CrossProviderHarnessMismatchError(harness, inferredProvider, model);
  }
  if (fromExplicit && prefixProvider && fromExplicit !== prefixProvider) {
    throw new CrossProviderHarnessMismatchError(harness, `${fromExplicit}/${prefixProvider}`, model);
  }
  if (fromExplicit && inferredProvider && fromExplicit !== inferredProvider) {
    throw new CrossProviderHarnessMismatchError(harness, `${fromExplicit}/${inferredProvider}`, model);
  }
  if (
    isSingleVendorHarness(harness)
    && bareModel
    && bareModel.toLowerCase() !== 'default'
    && !fromExplicit
    && !prefixProvider
    && !inferredProvider
  ) {
    throw new CrossProviderHarnessMismatchError(harness, 'unknown', model);
  }
}

/** Allowed harness selections for a given provider (for UI pickers and validation). */
export function compatibleHarnessesForProvider(provider: string): readonly HostedHarnessSelectionId[] {
  const canonical = canonicalizeHarnessProviderId(provider);
  switch (canonical) {
    case 'anthropic':
      return ['native', 'claude-code', 'opencode', 'acp'];
    case 'openai':
      return ['native', 'codex', 'opencode', 'acp'];
    case 'google':
      return ['native', 'antigravity', 'opencode', 'acp'];
    default:
      return ['native', 'opencode', 'acp'];
  }
}

/**
 * Schema validator for `provider.harnesses`:
 * must be a plain object mapping at most 64 safe, non-duplicate canonical
 * provider IDs to compatible `HostedHarnessSelectionId` values
 * (blocks prototype keys, duplicate aliases, and e.g. `{ google: 'claude-code' }`).
 */
export function validateProviderHarnessesConfig(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length > MAX_PROVIDER_HARNESS_ENTRIES) return false;

  const seenCanonical = new Set<string>();
  for (const rawKey of ownKeys) {
    if (typeof rawKey !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, rawKey);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false;
    const trimmedKey = rawKey.trim();
    if (!trimmedKey || UNSAFE_OBJECT_KEYS.has(trimmedKey) || !SAFE_PROVIDER_KEY_RE.test(trimmedKey)) {
      return false;
    }
    const harness = descriptor.value;
    if (!isHostedHarnessSelectionId(harness)) return false;
    const canonical = canonicalizeHarnessProviderId(trimmedKey);
    if (!canonical || seenCanonical.has(canonical)) return false;
    seenCanonical.add(canonical);
    if (!isProviderCompatibleWithHarness(harness, canonical)) return false;
  }
  return true;
}

/** Look up a provider's configured harness inside `provider.harnesses`. */
export function lookupProviderHarness(
  providerHarnesses: ProviderHarnessRoutingMap | Readonly<Record<string, unknown>> | undefined | null,
  provider: string | undefined,
): HostedHarnessSelectionId | undefined {
  if (!isPlainRecord(providerHarnesses)) return undefined;
  const raw = provider?.trim().toLowerCase();
  const canonical = canonicalizeHarnessProviderId(provider);
  if (!raw && !canonical) return undefined;

  let aliasMatch: HostedHarnessSelectionId | undefined;
  for (const [key, value] of Object.entries(providerHarnesses)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || UNSAFE_OBJECT_KEYS.has(trimmedKey)) continue;
    if (!isHostedHarnessSelectionId(value)) continue;
    const keyLower = trimmedKey.toLowerCase();
    const keyCanonical = canonicalizeHarnessProviderId(keyLower);
    if (!isProviderCompatibleWithHarness(value, canonical ?? raw)) continue;
    if (raw && keyLower === raw) {
      return value;
    }
    if (canonical && keyCanonical === canonical && aliasMatch === undefined) {
      aliasMatch = value;
    }
  }
  return aliasMatch;
}

export interface ResolveHarnessForProviderInput {
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly explicitHarness?: HostedHarnessSelectionId | undefined;
  readonly providerHarnesses?: ProviderHarnessRoutingMap | Readonly<Record<string, unknown>> | null | undefined;
  readonly legacyAgentsHarness?: string | undefined;
  readonly legacySessionHarness?: string | undefined;
}

/**
 * Resolve which harness runs a turn or agent worker:
 * 1. Explicit `explicitHarness` override — validated against `provider`/`model`
 *    (throws `CrossProviderHarnessMismatchError` on cross-vendor mismatch).
 * 2. Per-provider routing map `provider.harnesses[provider]` — enables concurrent
 *    multi-harness execution (e.g. OpenAI in Native, Claude in Claude Code CLI,
 *    Gemini in Antigravity CLI at the same time).
 * 3. Legacy global `agents.harness` / `provider.harness` — ONLY applied when no
 *    foreign provider or incompatible bare model conflicts with that vendor
 *    harness (never sends a Gemini model into Claude Code or a Claude model into Codex).
 * 4. GoodVibes Native (`'native'`).
 */
export function resolveHarnessForProvider(input: ResolveHarnessForProviderInput): HostedHarnessSelectionId {
  const effectiveProvider = extractProviderFromModelRef(input.model, input.provider);

  if (input.explicitHarness && isHostedHarnessSelectionId(input.explicitHarness)) {
    assertProviderCompatibleWithHarness(input.explicitHarness, input.provider, input.model);
    return input.explicitHarness;
  }

  const perProvider = lookupProviderHarness(input.providerHarnesses, effectiveProvider);
  if (perProvider !== undefined) {
    assertProviderCompatibleWithHarness(perProvider, input.provider, input.model);
    return perProvider;
  }

  const canSafelyUseLegacy = (candidate: HostedHarnessSelectionId): boolean => {
    try {
      assertProviderCompatibleWithHarness(candidate, input.provider, input.model);
      return true;
    } catch {
      return false;
    }
  };

  const legacyAgents = input.legacyAgentsHarness;
  if (legacyAgents && legacyAgents !== 'inherit' && isHostedHarnessSelectionId(legacyAgents)) {
    return canSafelyUseLegacy(legacyAgents) ? legacyAgents : 'native';
  }

  const legacySession = input.legacySessionHarness;
  if (legacySession && isHostedHarnessSelectionId(legacySession)) {
    return canSafelyUseLegacy(legacySession) ? legacySession : 'native';
  }

  return 'native';
}
