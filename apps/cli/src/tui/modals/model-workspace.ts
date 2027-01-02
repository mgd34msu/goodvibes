import { detailsNotice, isModelMeant, listNotices, rankModels, rankProviders, type ModelLists } from '@goodvibes/client-runtime';
import type { PinnedModels } from '@goodvibes/contracts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  drawList,
  drawMeter,
  drawNarrowList,
  drawPills,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';
import { isFailure, NOT_LOADED, noticeLine, putNarrowNotice } from './notice.ts';

/** The models that GoodVibes can get at more than one provider. */
const SEVERAL_PROVIDERS = 'Several Providers';

const modelsText = (count: number): string => `${count.toLocaleString()} ${count === 1 ? 'model' : 'models'}`;
const providersText = (count: number): string => `${count} ${count === 1 ? 'provider' : 'providers'}`;

// ---------------------------------------------------------------------------
// 6. Two-Column Model Workspace Modal
// ---------------------------------------------------------------------------

export type ModelGroupBy = 'provider' | 'family' | 'pricingTier' | 'qualityTier';
export type ModelCategoryFilter = 'all' | 'free' | 'paid' | 'subscription';

export interface ModelCatalogSyntheticMeta {
  readonly canonicalId: string;
  readonly backendCount: number;
  readonly configuredBackendCount: number;
  readonly backends: readonly {
    readonly id: string;
    readonly provider: string;
    readonly available: boolean;
  }[];
}

/** What a million tokens cost in a request with more input than `above`. */
export interface LongRequestPrice {
  readonly above: number;
  readonly input: number;
  readonly output: number;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly bareModelName?: string | undefined;
  readonly provider: string;
  readonly providerDisplayName?: string | undefined;
  readonly displayName?: string | undefined;
  readonly family?: string | undefined;
  readonly pricingTier?: 'free' | 'paid' | 'budget' | 'standard' | 'premium' | 'subscription' | 'unknown' | undefined;
  readonly qualityTier?: 'frontier' | 'strong' | 'fast' | 'unknown' | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly longRequests?: readonly LongRequestPrice[] | undefined;
  readonly capabilities?: {
    readonly toolCalling?: boolean | undefined;
    readonly reasoning?: boolean | undefined;
    readonly multimodal?: boolean | undefined;
  } | undefined;
  readonly source?: 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic' | undefined;
  readonly releaseDate?: string | undefined;
  readonly listedAt?: number | undefined;
  readonly available: boolean;
  /** The one of the chat. */
  readonly isCurrent?: boolean | undefined;
  /** Its place among the pinned ones. */
  readonly pinRank?: number | undefined;
  /** Its place among those chosen last. */
  readonly recentRank?: number | undefined;
  /** Pinned or chosen last, and in no list of a provider: its ID was typed, or the provider isn't there any more. */
  readonly isUnlisted?: boolean | undefined;
  readonly synthetic?: ModelCatalogSyntheticMeta | undefined;
}

const ranksOf = (ids: readonly string[]): ReadonlyMap<string, number> => new Map(ids.map((id, rank) => [id, rank]));

/** The models with their places in the two lists as they are now. What stands there and is in no list of a provider is added. */
export function placeModels(models: readonly ModelCatalogEntry[], { pinned, recent }: PinnedModels): readonly ModelCatalogEntry[] {
  const pinRanks = ranksOf(pinned);
  const recentRanks = ranksOf(recent);
  const place = (m: ModelCatalogEntry): ModelCatalogEntry => ({ ...m, pinRank: pinRanks.get(m.id), recentRank: recentRanks.get(m.id) });
  const listed = models.filter((m) => !m.isUnlisted);
  const known = new Set(listed.map((m) => m.id));
  const unlisted = [...new Set([...pinned, ...recent])].filter((id) => !known.has(id)).map((id): ModelCatalogEntry => {
    const provider = id.split('/', 1)[0] ?? id;
    return { id, provider, available: listed.some((m) => m.available && m.provider === provider), isUnlisted: true };
  });
  return [...listed, ...unlisted].map(place);
}

const pinWord = ({ pinRank }: ModelCatalogEntry): string => (pinRank === undefined ? 'pin' : 'unpin');

const isPlaced = (m: ModelCatalogEntry): boolean => m.pinRank !== undefined || m.recentRank !== undefined;

/** The pinned ones, and those chosen last that aren't pinned, each in their order. */
function placedModels(models: readonly ModelCatalogEntry[]): { readonly pinned: ModelCatalogEntry[]; readonly recent: ModelCatalogEntry[] } {
  const placed = models.filter(isPlaced);
  return {
    pinned: placed.filter((m) => m.pinRank !== undefined).sort((a, b) => (a.pinRank ?? 0) - (b.pinRank ?? 0)),
    recent: placed.filter((m) => m.pinRank === undefined).sort((a, b) => (a.recentRank ?? 0) - (b.recentRank ?? 0)),
  };
}

export interface ModelWorkspaceProviderSummary {
  readonly id: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly isSyntheticPool: boolean;
  readonly modelCount: number;
  readonly configuredCount: number;
  readonly tiers: readonly string[];
  readonly sampleModels: readonly string[];
}

export type ModelWorkspaceFlatEntry =
  | { readonly kind: 'provider'; readonly provider: ModelWorkspaceProviderSummary }
  | { readonly kind: 'model'; readonly model: ModelCatalogEntry };

export interface GroupedModelSection {
  readonly title: string;
  readonly models: readonly ModelCatalogEntry[];
}

/**
 * Extract the true bare model name without the GoodVibes provider prefix OR nested
 * aggregator vendor prefixes (e.g. `groq/openai/gpt-oss-120b` -> `gpt-oss-120b`,
 * `openrouter/anthropic/claude-sonnet-4` -> `claude-sonnet-4`).
 */
export function getBareModelName(m: Pick<ModelCatalogEntry, 'id' | 'provider' | 'bareModelName'>): string {
  if (m.bareModelName && m.bareModelName.trim()) return m.bareModelName.trim();
  let s = m.id.trim();
  const prefix = `${m.provider.toLowerCase()}/`;
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
  if (s.toLowerCase().startsWith('hf:')) s = s.slice(3);
  if (s.includes('/')) {
    const last = s.slice(s.lastIndexOf('/') + 1).trim();
    if (last) s = last;
  }
  const bedrockMatch = /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen)\.(.*)$/i.exec(s);
  if (bedrockMatch?.[1]) s = bedrockMatch[1];
  return s;
}

function matchesCategoryAndAvailability(
  m: ModelCatalogEntry,
  opts: { readonly categoryFilter?: ModelCategoryFilter | undefined; readonly availableOnly?: boolean | undefined },
): boolean {
  const cat = opts.categoryFilter ?? 'all';
  if (opts.availableOnly && !m.available) return false;
  if (cat === 'free' && m.pricingTier !== 'free') return false;
  if (cat === 'subscription' && m.pricingTier !== 'subscription') return false;
  if (cat === 'paid' && (m.pricingTier === 'free' || m.pricingTier === 'subscription' || m.pricingTier === 'unknown')) return false;
  return true;
}

function cleanDisplayModelName(m: ModelCatalogEntry): string {
  const raw = (m.displayName ?? '').replace(/\s*\(Multi-Provider\)\s*$/i, '').trim();
  // Strip any leading "<Vendor>: " prefix that routers like OpenRouter prepend (e.g. "OpenAI: GPT-OSS 120B")
  const colonIdx = raw.indexOf(': ');
  if (colonIdx > 0 && colonIdx < 24) {
    return raw.slice(colonIdx + 2).trim();
  }
  return raw;
}

/** By its own name; its provider and the maker in front of it count only when a whole ID is typed. */
const isMeant = (m: ModelCatalogEntry, q: string): boolean =>
  isModelMeant(q, { id: m.id, provider: m.provider, names: [getBareModelName(m), cleanDisplayModelName(m)] });

/** Score a provider STRICTLY against its provider ID and provider display name. */
function scoreProviderMatch(p: ModelWorkspaceProviderSummary, q: string): number {
  const id = p.id.toLowerCase();
  const name = (p.displayName ?? p.id).toLowerCase();
  if (id === q || name === q) return 100;
  if (id.startsWith(q)) return 90;
  if (name.startsWith(q)) return 85;
  if (id.includes(q)) return 75;
  if (name.includes(q)) return 65;
  return 0;
}

export function buildModelWorkspaceProviderSummaries(
  models: readonly ModelCatalogEntry[],
  opts: {
    readonly categoryFilter?: ModelCategoryFilter | undefined;
    readonly availableOnly?: boolean | undefined;
    readonly providerNames?: Readonly<Record<string, string>> | undefined;
  },
): ModelWorkspaceProviderSummary[] {
  const buckets = new Map<string, ModelCatalogEntry[]>();
  for (const m of models) {
    if (m.isUnlisted || !matchesCategoryAndAvailability(m, opts)) continue;
    const list = buckets.get(m.provider) ?? [];
    list.push(m);
    buckets.set(m.provider, list);
  }
  const summaries: ModelWorkspaceProviderSummary[] = [];
  for (const [provId, list] of buckets.entries()) {
    const isSyntheticPool = provId === 'multi';
    const configuredCount = list.filter((m) => m.available).length;
    const tiers = [...new Set(list.map((m) => m.pricingTier).filter((t): t is NonNullable<typeof t> => Boolean(t) && t !== 'unknown'))];
    const displayName = isSyntheticPool
      ? SEVERAL_PROVIDERS
      : (opts.providerNames?.[provId] ?? list[0]?.providerDisplayName ?? provId);
    summaries.push({
      id: provId,
      displayName,
      available: configuredCount > 0,
      isSyntheticPool,
      modelCount: list.length,
      configuredCount,
      tiers,
      sampleModels: list.slice(0, 4).map((m) => m.id),
    });
  }
  const syntheticPools = summaries.filter((s) => s.isSyntheticPool);
  const regularPools = rankProviders(
    summaries
      .filter((s) => !s.isSyntheticPool)
      .map((s) => ({
        id: s.id,
        displayName: s.displayName,
        configured: s.available,
        subscriptionProvider: s.tiers.includes('subscription'),
        entry: s,
      })),
  ).map((r) => r.entry);
  return [...syntheticPools, ...regularPools].toSorted((a, b) => Number(b.available) - Number(a.available));
}

export interface ModelWorkspaceViewResult {
  readonly mode: 'providers' | 'search' | 'provider-models' | 'grouped';
  /** Above the providers. In a search and among the models of a provider they stand first. */
  readonly pinnedMatches: readonly ModelCatalogEntry[];
  /** Those chosen last that aren't pinned. */
  readonly recentMatches: readonly ModelCatalogEntry[];
  readonly providerMatches: readonly ModelWorkspaceProviderSummary[];
  readonly syntheticMatches: readonly ModelCatalogEntry[];
  readonly modelMatches: readonly ModelCatalogEntry[];
  readonly groupedSections?: readonly GroupedModelSection[] | undefined;
  readonly flat: readonly ModelWorkspaceFlatEntry[];
}

interface ModelWorkspaceViewCacheEntry {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy: ModelGroupBy;
  readonly selectedProvider: string | null;
  readonly providerNames: Readonly<Record<string, string>> | undefined;
  readonly result: ModelWorkspaceViewResult;
}

const MODEL_VIEW_CACHE_LIMIT = 8;
const modelWorkspaceViewCache: ModelWorkspaceViewCacheEntry[] = [];

function rankCatalogModels(models: readonly ModelCatalogEntry[], query: string): ModelCatalogEntry[] {
  return rankModels(
    models.map((m) => ({
      id: m.id,
      name: getBareModelName(m),
      provider: m.provider,
      configured: m.available,
      subscriptionProvider: m.pricingTier === 'subscription',
      pinned: m.isCurrent === true || m.pinRank !== undefined,
      recentRank: m.recentRank,
      releaseDate: m.releaseDate,
      entry: m,
    })),
    { query },
  ).map((r) => r.entry);
}

/**
 * Compute the exact ordered list of interactive rows for Model Workspace (memoized by input
 * tuple so repeated render frames and Up/Down navigation never re-sort the full catalog):
 * - Level 1 (`selectedProvider === null`, empty query): the pinned models, those chosen last, and the providers, those that
 *   are ready before the rest.
 * - Level 1 (`selectedProvider === null`, non-empty query): Strictly separated sections:
 *     1. `providers` (matched ONLY by provider ID / displayName)
 *     2. `several providers` and
 *     3. `models` (matched by their own names, or by their whole ID when there is a "/" in the query)
 * - Level 2 (`selectedProvider !== null`): Models inside that provider, filtered in the same way.
 */
export function resolveModelWorkspaceView(input: {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy?: ModelGroupBy | undefined;
  readonly selectedProvider?: string | null | undefined;
  readonly providerNames?: Readonly<Record<string, string>> | undefined;
}): ModelWorkspaceViewResult {
  const activeProv = input.selectedProvider ?? null;
  const effectiveGroupBy: ModelGroupBy = input.groupBy ?? 'provider';

  for (let i = modelWorkspaceViewCache.length - 1; i >= 0; i -= 1) {
    const cached = modelWorkspaceViewCache[i]!;
    if (
      cached.models === input.models
      && cached.query === input.query
      && cached.categoryFilter === input.categoryFilter
      && cached.availableOnly === input.availableOnly
      && cached.groupBy === effectiveGroupBy
      && cached.selectedProvider === activeProv
      && cached.providerNames === input.providerNames
    ) {
      return cached.result;
    }
  }

  const result = computeModelWorkspaceView(input, activeProv, effectiveGroupBy);
  if (modelWorkspaceViewCache.length >= MODEL_VIEW_CACHE_LIMIT) {
    modelWorkspaceViewCache.shift();
  }
  modelWorkspaceViewCache.push({
    models: input.models,
    query: input.query,
    categoryFilter: input.categoryFilter,
    availableOnly: input.availableOnly,
    groupBy: effectiveGroupBy,
    selectedProvider: activeProv,
    providerNames: input.providerNames,
    result,
  });
  return result;
}

const NONE_ABOVE = { pinnedMatches: [], recentMatches: [] } as const;

function computeModelWorkspaceView(
  input: {
    readonly models: readonly ModelCatalogEntry[];
    readonly query: string;
    readonly categoryFilter: ModelCategoryFilter;
    readonly availableOnly: boolean;
    readonly providerNames?: Readonly<Record<string, string>> | undefined;
  },
  activeProv: string | null,
  effectiveGroupBy: ModelGroupBy,
): ModelWorkspaceViewResult {
  const q = input.query.trim().toLowerCase();

  if (effectiveGroupBy !== 'provider') {
    const baseModels = activeProv
      ? input.models.filter((m) => m.provider === activeProv)
      : input.models;
    const groupedSections = groupModelCatalog(baseModels, {
      query: input.query,
      categoryFilter: input.categoryFilter,
      availableOnly: input.availableOnly,
      groupBy: effectiveGroupBy,
    });
    const modelMatches = groupedSections.flatMap((sec) => sec.models);
    return {
      mode: 'grouped',
      ...NONE_ABOVE,
      providerMatches: [],
      syntheticMatches: [],
      modelMatches,
      groupedSections,
      flat: modelMatches.map((model) => ({ kind: 'model' as const, model })),
    };
  }

  if (activeProv) {
    const inProvider = input.models.filter(
      (m) => m.provider === activeProv && matchesCategoryAndAvailability(m, input),
    );
    const filtered = q ? inProvider.filter((m) => isMeant(m, q)) : inProvider;
    const matched = rankCatalogModels(filtered, q);
    return {
      mode: 'provider-models',
      ...NONE_ABOVE,
      providerMatches: [],
      syntheticMatches: [],
      modelMatches: matched,
      flat: matched.map((model) => ({ kind: 'model' as const, model })),
    };
  }

  const allProviders = buildModelWorkspaceProviderSummaries(input.models, input);

  if (!q) {
    const { pinned, recent } = placedModels(input.models.filter((m) => matchesCategoryAndAvailability(m, input)));
    return {
      mode: 'providers',
      pinnedMatches: pinned,
      recentMatches: recent,
      providerMatches: allProviders,
      syntheticMatches: [],
      modelMatches: [],
      flat: [
        ...[...pinned, ...recent].map((model) => ({ kind: 'model' as const, model })),
        ...allProviders.map((provider) => ({ kind: 'provider' as const, provider })),
      ],
    };
  }

  // Everywhere: providers by their own ID and name, models by theirs.
  const providerMatches = rankProviders(
    allProviders
      .filter((p) => !p.isSyntheticPool && scoreProviderMatch(p, q) > 0)
      .map((p) => ({
        id: p.id,
        displayName: p.displayName,
        configured: p.available,
        subscriptionProvider: p.tiers.includes('subscription'),
        entry: p,
      })),
    q,
  ).map((r) => r.entry);

  const syntheticMatches = rankCatalogModels(
    input.models.filter((m) => m.provider === 'multi' && matchesCategoryAndAvailability(m, input) && isMeant(m, q)),
    q,
  );

  const modelMatches = rankCatalogModels(
    input.models.filter((m) => m.provider !== 'multi' && matchesCategoryAndAvailability(m, input) && isMeant(m, q)),
    q,
  );

  const flat: ModelWorkspaceFlatEntry[] = [
    ...providerMatches.map((provider) => ({ kind: 'provider' as const, provider })),
    ...syntheticMatches.map((model) => ({ kind: 'model' as const, model })),
    ...modelMatches.map((model) => ({ kind: 'model' as const, model })),
  ];

  return {
    mode: 'search',
    ...NONE_ABOVE,
    providerMatches,
    syntheticMatches,
    modelMatches,
    flat,
  };
}

export function groupModelCatalog(
  models: readonly ModelCatalogEntry[],
  opts: {
    readonly query?: string | undefined;
    readonly categoryFilter?: ModelCategoryFilter | undefined;
    readonly availableOnly?: boolean | undefined;
    readonly groupBy?: ModelGroupBy | undefined;
  },
): GroupedModelSection[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  const filtered = models.filter((m) => {
    if (!matchesCategoryAndAvailability(m, opts)) return false;
    if (q && !isMeant(m, q) && !m.provider.toLowerCase().includes(q)) return false;
    return true;
  });

  const sortModels = (list: ModelCatalogEntry[]): ModelCatalogEntry[] => rankCatalogModels(list, q);

  const sections: GroupedModelSection[] = [];
  const { pinned, recent } = placedModels(filtered);
  if (pinned.length > 0) sections.push({ title: 'Pinned', models: pinned });
  if (recent.length > 0) sections.push({ title: 'Recent', models: recent });

  const groupBy = opts.groupBy ?? 'provider';
  const buckets = new Map<string, ModelCatalogEntry[]>();
  const uncataloged: ModelCatalogEntry[] = [];
  for (const m of filtered) {
    if (isPlaced(m)) continue;
    const key =
      groupBy === 'provider'
        ? m.provider
        : groupBy === 'family'
          ? m.family
          : groupBy === 'pricingTier'
            ? (m.pricingTier === 'unknown' ? undefined : m.pricingTier)
            : (m.qualityTier === 'unknown' ? undefined : m.qualityTier);
    if (!key) {
      uncataloged.push(m);
      continue;
    }
    const list = buckets.get(key) ?? [];
    list.push(m);
    buckets.set(key, list);
  }
  const sortedBuckets = [...buckets.entries()].sort((a, b) => {
    if (groupBy === 'provider') {
      const aReady = a[1].some((m) => m.available) ? 1 : 0;
      const bReady = b[1].some((m) => m.available) ? 1 : 0;
      if (aReady !== bReady) return bReady - aReady;
    }
    return a[0].localeCompare(b[0]);
  });
  for (const [k, list] of sortedBuckets) {
    sections.push({ title: k, models: sortModels(list) });
  }
  if (uncataloged.length > 0) {
    sections.push({ title: 'Not described by the catalog', models: sortModels(uncataloged) });
  }
  return sections;
}

function formatModelAge(ts: number | undefined): string {
  if (!ts) return '';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
}

function formatContextCompact(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1000)}k`;
}

const LOCAL_MODEL_PROVIDERS: ReadonlySet<string> = new Set(['ollama', 'lm-studio', 'lmstudio', 'llama-cpp', 'vllm', 'sglang', 'local']);

function formatModelCostLine(m: ModelCatalogEntry, providerNames?: Readonly<Record<string, string>>): string | undefined {
  if (m.pricingTier === 'subscription') return 'subscription';
  if (m.pricingTier === 'free') return LOCAL_MODEL_PROVIDERS.has(m.provider.toLowerCase()) ? 'local (free)' : 'free ($0 / $0)';
  if (m.inputPerMTok !== undefined && m.outputPerMTok !== undefined) {
    const first = m.synthetic?.backends[0]?.provider;
    return [
      `$${m.inputPerMTok} / $${m.outputPerMTok} per 1M${first === undefined ? '' : ` at ${providerNames?.[first] ?? first}`}`,
      ...(m.longRequests ?? []).toSorted((a, b) => a.above - b.above)
        .map(({ above, input, output }) => `above ${formatContextCompact(above)} $${input} / $${output}`),
    ].join(', ');
  }
  return undefined;
}

export function buildModelWorkspaceModal(input: {
  readonly models: readonly ModelCatalogEntry[];
  readonly query: string;
  readonly categoryFilter: ModelCategoryFilter;
  readonly availableOnly: boolean;
  readonly groupBy: ModelGroupBy;
  readonly selectedIndex: number;
  readonly selectedProvider?: string | null | undefined;
  readonly providerNames?: Readonly<Record<string, string>> | undefined;
  readonly refreshing?: boolean | undefined;
  readonly statusNotice?: string | undefined;
  /** Where the models are from, and which lists are missing. */
  readonly lists?: ModelLists | undefined;
  /** This connection may choose a model for the chat, and not sign in to the providers. */
  readonly isLimited?: boolean | undefined;
  readonly mayLoadAgain?: boolean | undefined;
  readonly canPin?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const view = resolveModelWorkspaceView(input);
  const clamped = view.flat.length > 0 ? Math.max(0, Math.min(view.flat.length - 1, input.selectedIndex)) : 0;
  const focused = view.flat[clamped];
  const shownProvider = focused?.kind === 'provider' ? focused.provider.id : focused?.kind === 'model' ? focused.model.provider : input.selectedProvider;
  const missing = [listNotices(input.lists ?? {})[shownProvider?.toLowerCase() ?? ''], detailsNotice(input.lists ?? {})]
    .filter((notice): notice is string => notice !== undefined);

  const rows: KitRow[] = [];
  let flatIdx = 0;

  const pushProviderRow = (p: ModelWorkspaceProviderSummary): void => {
    const idx = flatIdx++;
    const topSample = p.sampleModels[0];
    rows.push({
      mark: p.isSyntheticPool ? '★' : p.available ? '●' : '○',
      markFg: !p.available ? tokens.textFaint : p.isSyntheticPool ? tokens.brand : tokens.success,
      label: p.isSyntheticPool ? p.displayName : p.id,
      desc: p.isSyntheticPool
        ? 'one model, when one fails the next answers'
        : p.displayName !== p.id
          ? p.displayName
          : topSample,
      right: modelsText(p.modelCount),
      rightFg: !p.available ? tokens.textFaint : p.isSyntheticPool ? tokens.brand : tokens.success,
      muted: !p.available,
      selected: idx === clamped,
      hitId: `model:${idx}`,
    });
  };

  const pushModelRow = (m: ModelCatalogEntry, showProviderTag: boolean): void => {
    const idx = flatIdx++;
    const ctxStr = formatContextCompact(m.contextWindow);
    const tierTag = m.pricingTier && m.pricingTier !== 'unknown' ? m.pricingTier : '';
    const isSynth = Boolean(m.synthetic);
    const synthTag = m.synthetic
      ? `${m.synthetic.configuredBackendCount} of ${m.synthetic.backendCount} ready`
      : '';
    const bare = getBareModelName(m);
    rows.push({
      mark: isSynth ? '★' : m.available ? '●' : '○',
      markFg: isSynth ? (m.available ? tokens.brand : tokens.warning) : m.available ? tokens.success : tokens.textFaint,
      label: showProviderTag ? (isSynth ? m.id : m.id) : (bare || m.id),
      desc: showProviderTag && !isSynth ? undefined : (isSynth ? `${m.synthetic!.backends.slice(0, 3).map((b) => b.provider).join(' · ')}` : undefined),
      right: [m.pinRank === undefined ? '' : '▴', synthTag, tierTag, ctxStr].filter(Boolean).join(' · '),
      rightFg: m.pricingTier === 'free' ? tokens.success : isSynth ? tokens.brand : undefined,
      muted: !m.available,
      selected: idx === clamped,
      hitId: `model:${idx}`,
    });
  };

  if (view.mode === 'grouped' && view.groupedSections) {
    for (const sec of view.groupedSections) {
      rows.push({ header: sec.title.toLowerCase(), headerRight: `${sec.models.length}` });
      for (const m of sec.models) pushModelRow(m, !input.selectedProvider);
    }
  } else if (view.mode === 'providers') {
    for (const [header, models] of [['pinned', view.pinnedMatches], ['recent', view.recentMatches]] as const) {
      if (models.length > 0) rows.push({ header, headerRight: `${models.length}` });
      for (const m of models) pushModelRow(m, true);
    }
    const readyProvs = view.providerMatches.filter((p) => p.available);
    const otherProvs = view.providerMatches.filter((p) => !p.available);
    if (readyProvs.length > 0) {
      rows.push({ header: 'ready', headerRight: `${readyProvs.length}` });
      for (const p of readyProvs) pushProviderRow(p);
    }
    if (otherProvs.length > 0) {
      rows.push({ header: 'other providers', headerRight: `${otherProvs.length}` });
      for (const p of otherProvs) pushProviderRow(p);
    }
  } else if (view.mode === 'search') {
    if (view.providerMatches.length > 0) {
      rows.push({ header: 'providers', headerRight: `${view.providerMatches.length}` });
      for (const p of view.providerMatches) pushProviderRow(p);
    }
    if (view.providerMatches.length > 0 && (view.syntheticMatches.length > 0 || view.modelMatches.length > 0)) {
      rows.push({ label: '────────────────────────────────────────', muted: true });
    }
    if (view.syntheticMatches.length > 0) {
      rows.push({ header: SEVERAL_PROVIDERS.toLowerCase(), headerRight: `${view.syntheticMatches.length}` });
      for (const m of view.syntheticMatches) pushModelRow(m, true);
    }
    if (view.modelMatches.length > 0) {
      rows.push({ header: 'models', headerRight: `${view.modelMatches.length}` });
      for (const m of view.modelMatches) pushModelRow(m, true);
    }
  } else {
    const provLabel = input.selectedProvider === 'multi'
      ? SEVERAL_PROVIDERS
      : (input.providerNames?.[input.selectedProvider ?? ''] ?? input.selectedProvider ?? 'Models');
    rows.push({ header: provLabel.toLowerCase(), headerRight: `${view.modelMatches.length}` });
    for (const m of view.modelMatches) pushModelRow(m, false);
  }

  if (rows.length === 0) {
    rows.push({
      label: input.refreshing
        ? 'Loading the models…'
        : input.query.trim()
          ? `No provider and no model has "${input.query.trim()}" in its name.`
          : input.models.length > 0
            ? 'No model here.'
            : isFailure(input.statusNotice)
              ? NOT_LOADED
              : `No models yet.${input.isLimited ? '' : ' Ctrl+P leads to the providers, where you sign in or enter a key.'}`,
      muted: true,
    });
  }

  const activeProviderDisplay = input.selectedProvider
    ? (input.selectedProvider === 'multi'
        ? SEVERAL_PROVIDERS
        : (input.providerNames?.[input.selectedProvider] ?? input.selectedProvider))
    : undefined;

  const title = activeProviderDisplay ? `Models › ${activeProviderDisplay}` : 'Models';
  const countBadge =
    view.mode === 'grouped'
      ? `${view.groupedSections?.length ?? 0} ${view.groupedSections?.length === 1 ? 'group' : 'groups'} · ${modelsText(view.modelMatches.length)}`
      : view.mode === 'providers'
        ? `${providersText(view.providerMatches.length)} · ${modelsText(input.models.filter((m) => !m.isUnlisted).length)}`
        : view.mode === 'search'
          ? `${view.providerMatches.length > 0 ? `${providersText(view.providerMatches.length)} · ` : ''}${modelsText(view.syntheticMatches.length + view.modelMatches.length)}`
          : modelsText(view.modelMatches.length);

  const providerHints: readonly KitHint[] = [
    ...(input.mayLoadAgain === false ? [] : [['ctrl+r', 'refresh']] as const),
    ...(input.isLimited ? [] : [['ctrl+p', 'auth']] as const),
  ];
  const pinHint: readonly KitHint[] = input.canPin && focused?.kind === 'model'
    ? [['→', pinWord(focused.model)]]
    : [];
  const hints: KitHint[] = input.selectedProvider
    ? [['↑↓', 'move'], ['⏎', 'use'], ...pinHint, ['esc', 'back'], ...providerHints]
    : [['↑↓', 'move'], ['⏎', focused?.kind === 'provider' ? 'open provider' : 'use model'], ...pinHint, ...providerHints, ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title,
    sub: `${input.refreshing ? 'loading… · ' : ''}group: ${input.groupBy} · ${input.categoryFilter}${input.availableOnly ? ' · ready' : ''}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const searchPlaceholder = input.selectedProvider
    ? `Search ${activeProviderDisplay} models`
    : 'Search by name';
  searchRow(frame, frame.top, input.query, searchPlaceholder, countBadge);

  const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
  const bodyTop = 1 + drawPills(frame.canvas, frame.top + 2, frame.l, frame.r, [[
    ...(input.selectedProvider ? [{ id: 'back', label: '‹ providers', active: false }] : []),
    ...cats.map((c) => ({ id: `cat:${c}`, label: c, active: c === input.categoryFilter })),
    { id: 'avail', label: input.availableOnly ? '● ready only' : '○ all providers', active: input.availableOnly },
    { id: 'group', label: `group: ${input.groupBy}`, active: input.groupBy !== 'provider' },
    ...(input.mayLoadAgain === false ? [] : [{ id: 'refresh', label: input.refreshing ? '⟳ refreshing' : '↻ refresh', active: Boolean(input.refreshing) }]),
    ...(input.canPin && focused?.kind === 'model' ? [{ id: 'pin', label: `▴ ${pinWord(focused.model)}`, active: false }] : []),
  ]]);
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (bodyTop <= frame.bottom && twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, frame.bottom - bodyTop + 1));

    const lines: InsetLine[] = [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : []),
    ];
    const missingLines: InsetLine[] = missing.flatMap((text) => [{ text: '' }, { text: sanitizeModalInput(text), style: { fg: tokens.warning } }]);

    if (focused?.kind === 'provider') {
      const prov = focused.provider;
      lines.push(
        { text: prov.displayName, style: { fg: tokens.text, bold: true } },
        { text: prov.isSyntheticPool ? 'The same model at more than one provider. When one fails, the next one answers.' : prov.id, style: { fg: tokens.brand } },
        { text: '' },
        {
          text: prov.isSyntheticPool
            ? `${prov.available ? '●' : '○'} ${prov.configuredCount} of ${modelsText(prov.modelCount)} ready. A model needs two providers with a key or a sign-in.`
            : prov.available ? '● Ready' : '○ Not set up yet',
          style: { fg: prov.available ? tokens.success : tokens.warning },
        },
        ...(prov.isSyntheticPool ? [] : [{ text: `${modelsText(prov.modelCount)}${prov.tiers.length > 0 ? ` (${prov.tiers.join(', ')})` : ''}`, style: { fg: tokens.textMuted } }]),
        ...missingLines,
      );
      if (prov.sampleModels.length > 0) {
        lines.push({ text: '' }, { text: 'Featured:', style: { fg: tokens.textMuted } });
        for (const sm of prov.sampleModels.slice(0, 4)) {
          lines.push({ text: `  ${sm}`, style: { fg: tokens.textFaint } });
        }
      }
      lines.push(
        { text: '' },
        {
          text: prov.available || prov.isSyntheticPool || input.isLimited
            ? 'Press Enter to see the models.'
            : 'Press Enter to see the models, or Ctrl+P to sign in or enter a key.',
          style: { fg: tokens.brand },
        },
      );
      insetLines(frame.canvas, p, p.l, p.top, lines);
    } else if (focused?.kind === 'model') {
      const fm = focused.model;
      const costLine = formatModelCostLine(fm, input.providerNames);
      const capWords = fm.capabilities
        ? [
            fm.capabilities.toolCalling ? 'tools' : '',
            fm.capabilities.reasoning ? 'reasoning' : '',
            fm.capabilities.multimodal ? 'images' : '',
          ].filter(Boolean)
        : [];
      const ctxPct = fm.contextWindow
        ? Math.max(0.05, Math.min(1, Math.log10(Math.max(4_000, fm.contextWindow) / 4_000) / Math.log10(2_000_000 / 4_000)))
        : 0;
      const sourceLabel = fm.source === 'synthetic'
        ? 'put together from the lists of the providers'
        : fm.source === 'live'
          ? 'the list of the provider'
          : fm.source === 'models.dev'
            ? 'the list of models.dev'
            : fm.source === 'cache'
              ? 'the last list of the provider'
              : 'comes with GoodVibes';
      const ageSuffix = formatModelAge(fm.listedAt ?? input.lists?.fetchedAt ?? undefined);
      lines.push(
        { text: fm.displayName && fm.displayName !== fm.id ? fm.displayName : fm.id, style: { fg: tokens.text, bold: true } },
        { text: fm.id, style: { fg: tokens.brand } },
        { text: '' },
        {
          text: fm.synthetic
            ? `${fm.available ? '●' : '○'} ${fm.synthetic.configuredBackendCount} of ${providersText(fm.synthetic.backendCount)} ready`
            : fm.available ? '● Ready' : '○ Not set up yet',
          style: { fg: fm.available ? tokens.success : tokens.warning },
        },
        ...(fm.contextWindow
          ? [{ text: `Context: ${fm.contextWindow.toLocaleString()} tokens${fm.maxOutputTokens ? `, replies up to ${formatContextCompact(fm.maxOutputTokens)}` : ''}`, style: { fg: tokens.textMuted } }]
          : []),
        ...(costLine ? [{ text: `Cost: ${costLine}`, style: { fg: fm.pricingTier === 'free' ? tokens.success : tokens.textMuted } }] : []),
        ...(capWords.length > 0 ? [{ text: `Can use: ${capWords.join(', ')}`, style: { fg: tokens.textMuted } }] : []),
        ...(fm.synthetic
          ? [{
              text: `In turn: ${fm.synthetic.backends.slice(0, 5).map((b) => `${b.available ? '●' : '○'}${b.provider}`).join(' ')}${fm.synthetic.backends.length > 5 ? ` +${fm.synthetic.backends.length - 5}` : ''}`,
              style: { fg: tokens.textMuted },
            }]
          : []),
        ...(fm.pinRank === undefined ? [] : [{ text: 'Pinned', style: { fg: tokens.textMuted } }]),
        {
          text: fm.isUnlisted ? 'No provider has it in its list.' : `Source: ${sourceLabel}${ageSuffix ? ` (${ageSuffix})` : ''}`,
          style: { fg: tokens.textFaint },
        },
        ...missingLines,
        ...(!fm.available && !fm.synthetic && !input.isLimited
          ? [
              { text: '' },
              { text: 'Press Ctrl+P to sign in or enter a key.', style: { fg: tokens.brand } },
            ]
          : []),
      );
      const nextY = insetLines(frame.canvas, p, p.l, p.top, lines);
      if (fm.contextWindow && nextY <= p.bottom - 1 && p.r - p.l >= 20) {
        const meterW = Math.min(16, p.r - p.l - 10);
        drawMeter(frame.canvas, p.l, nextY + 1, meterW, ctxPct, { gradient: true });
        frame.canvas.put(p.l + meterW + 2, nextY + 1, formatContextCompact(fm.contextWindow), { fg: tokens.textMuted });
      }
    } else {
      lines.push({ text: 'Choose a provider or type a model/provider name to search.', style: { fg: tokens.textFaint } }, ...missingLines);
      insetLines(frame.canvas, p, p.l, p.top, lines);
    }
  } else {
    const notice = input.statusNotice ?? missing.join(' ');
    drawNarrowList(frame, rows, notice ? putNarrowNotice(frame, bodyTop, noticeLine(notice, tokens)) : bodyTop);
  }
  return finishModal(frame);
}
