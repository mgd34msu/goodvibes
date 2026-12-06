/**
 * model-picker-items, pure item-building helpers for ModelPickerModal.
 *
 * Converts filtered ModelDefinition/provider arrays into PickerItem lists
 * with group headers, quality-tier badges, pin markers, and configured-via flags.
 * All functions are stateless.
 */
import type { ModelDefinition } from '@goodvibes/engine/platform/platform/providers';
import { EFFORT_DESCRIPTIONS, getQualityTier, getQualityTierFromScore } from '@goodvibes/engine/platform/platform/providers';
import type { BenchmarkStore } from '@goodvibes/engine/platform/platform/providers';
import type { ProviderRegistry } from '@goodvibes/engine/platform/platform/providers';
import { POPULAR_PROVIDERS, detectFamily, tierToCategoryFilter, } from './model-picker-types.js';
import type { GroupByMode, ModelItemsCache, PickerItem, ProviderItemsCache, } from './model-picker-types.js';
import { getSyntheticSubgroup, setKey, mapKey } from './model-picker-filter.js';
// ---------------------------------------------------------------------------
// getModelGroupKey
// ---------------------------------------------------------------------------
export function getModelGroupKey(model: ModelDefinition, groupBy: GroupByMode, providerRegistry: Pick<ProviderRegistry, 'getSyntheticModelInfoFromCatalog'>, benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks'>): string {
    switch (groupBy) {
        case 'provider':
            if (model.provider === 'synthetic') {
                return getSyntheticSubgroup(model, providerRegistry) === 'top' ? 'Top Models' : 'All Synthetic';
            }
            return model.provider;
        case 'family':
            return detectFamily(model) ?? 'Ungrouped';
        case 'pricingTier':
            // A model a server on this computer or your own network serves is grouped as local, never as paid.
            if (model.local === true) return 'local';
            return model.tier === undefined ? 'price not known yet' : tierToCategoryFilter(model.tier);
        case 'qualityTier': {
            if (model.provider === 'synthetic') {
                const info = providerRegistry.getSyntheticModelInfoFromCatalog(model.id);
                return info?.bestCompositeScore != null ? getQualityTierFromScore(info.bestCompositeScore) : 'C';
            }
            const b = benchmarkStore.getBenchmarks(model.id) ?? benchmarkStore.getBenchmarks(model.displayName);
            return b ? getQualityTier(b.benchmarks) : 'C';
        }
    }
}
// ---------------------------------------------------------------------------
// toModelItem, single model -> PickerItem
// ---------------------------------------------------------------------------
export function toModelItem(model: ModelDefinition, isPinned: boolean, providerRegistry: Pick<ProviderRegistry, 'getSyntheticModelInfoFromCatalog'>, benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks'>): PickerItem {
    let qualityTier: string | undefined;
    let detail: string;
    if (model.provider === 'synthetic') {
        const synthInfo = providerRegistry.getSyntheticModelInfoFromCatalog(model.id);
        if (synthInfo?.bestCompositeScore != null) {
            qualityTier = getQualityTierFromScore(synthInfo.bestCompositeScore);
        }
        detail = synthInfo !== null
            ? `${model.provider} [${synthInfo.keyedBackendCount} provider${synthInfo.keyedBackendCount !== 1 ? 's' : ''}]`
            : model.provider;
    }
    else {
        detail = model.provider;
        const b = benchmarkStore.getBenchmarks(model.id) ?? benchmarkStore.getBenchmarks(model.displayName);
        qualityTier = b ? getQualityTier(b.benchmarks) : undefined;
    }
    const isFree = tierToCategoryFilter(model.tier) === 'free';
    return {
        id: model.id,
        label: model.displayName,
        detail,
        qualityTier,
        isPinned,
        isFree,
    };
}
// ---------------------------------------------------------------------------
// buildModelItems, filtered models -> PickerItem[] with group headers
// ---------------------------------------------------------------------------
/** The group the recommended short list is drawn under. */
export const RECOMMENDED_GROUP = 'Recommended';

export function buildModelItems(filtered: ModelDefinition[], pinnedIds: ReadonlySet<string>, groupBy: GroupByMode, providerRegistry: Pick<ProviderRegistry, 'getSyntheticModelInfoFromCatalog'>, benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks'>, cache: ModelItemsCache | null,
/** Registry key to why, for the recommended models listed in their own group (not pinned, not recent). */
recommended: ReadonlyMap<string, string> = new Map()): {
    result: PickerItem[];
    cache: ModelItemsCache;
} {
    const pinnedIdsKey = setKey(pinnedIds);
    if (cache !== null
        && cache.filteredModelsRef === filtered
        && cache.pinnedIdsKey === pinnedIdsKey
        && cache.groupBy === groupBy) {
        return { result: cache.result, cache };
    }
    const isPinned = (model: ModelDefinition): boolean => pinnedIds.has(model.id) || pinnedIds.has(model.registryKey);
    const pinned = filtered.filter(isPinned);
    const unpinned = filtered.filter(model => !isPinned(model));
    const items: PickerItem[] = [];
    // Pinned section header (only if pinned models are in the filtered list)
    if (pinned.length > 0) {
        items.push({ id: '__header__pinned', label: 'Favorites', isGroupHeader: true });
        for (const m of pinned) {
            items.push(toModelItem(m, true, providerRegistry, benchmarkStore));
        }
    }
    // Grouped unpinned models
    let lastGroupKey = '';
    for (const m of unpinned) {
        const why = recommended.get(m.registryKey);
        const groupKey = why !== undefined ? RECOMMENDED_GROUP : getModelGroupKey(m, groupBy, providerRegistry, benchmarkStore);
        if (groupKey !== lastGroupKey) {
            items.push({ id: `__header__${groupKey}`, label: groupKey, isGroupHeader: true });
            lastGroupKey = groupKey;
        }
        const item = toModelItem(m, false, providerRegistry, benchmarkStore);
        items.push(why !== undefined ? { ...item, detail: `${item.detail} · ${why}` } : item);
    }
    const newCache: ModelItemsCache = {
        filteredModelsRef: filtered,
        pinnedIdsKey,
        groupBy,
        result: items,
    };
    return { result: items, cache: newCache };
}
// ---------------------------------------------------------------------------
// buildProviderItems, filtered providers -> PickerItem[] with group headers
// ---------------------------------------------------------------------------
export function buildProviderItems(filteredProviders: string[], configuredProviders: ReadonlySet<string>, configuredViaMap: ReadonlyMap<string, 'env' | 'secrets' | 'subscription' | 'anonymous'>, cache: ProviderItemsCache | null): {
    result: PickerItem[];
    cache: ProviderItemsCache;
} {
    const configuredProvidersKey = setKey(configuredProviders);
    const configuredViaKey = mapKey(configuredViaMap);
    if (cache !== null
        && cache.filteredProvidersRef === filteredProviders
        && cache.configuredProvidersKey === configuredProvidersKey
        && cache.configuredViaKey === configuredViaKey) {
        return { result: cache.result, cache };
    }
    const items: PickerItem[] = [];
    let currentGroup: 'Popular' | 'All Providers' | null = null;
    for (const p of filteredProviders) {
        const group: 'Popular' | 'All Providers' = POPULAR_PROVIDERS.has(p.toLowerCase()) ? 'Popular' : 'All Providers';
        if (group !== currentGroup) {
            items.push({ id: `__header__${group}`, label: group, isGroupHeader: true });
            currentGroup = group;
        }
        items.push({
            id: p,
            label: p,
            isConfigured: configuredProviders.has(p),
            configuredVia: configuredViaMap.get(p),
        });
    }
    const newCache: ProviderItemsCache = {
        filteredProvidersRef: filteredProviders,
        configuredProvidersKey,
        configuredViaKey,
        result: items,
    };
    return { result: items, cache: newCache };
}
// ---------------------------------------------------------------------------
// buildEffortItems, effort levels -> PickerItem[]
// ---------------------------------------------------------------------------
/**
 * Effort levels as picker items.
 *
 * `choices` carries the per-spec descriptions (a budget-typed model shows the
 * thinking-token budget each level sends, a toggle says on/off), so it is used
 * when the caller has a resolved presentation. The bare level table is only the
 * fallback for a caller that has levels but no spec.
 */
export function buildEffortItems(effortLevels: readonly string[], choices?: readonly {
    readonly level: string;
    readonly description: string;
}[] | undefined): PickerItem[] {
    return effortLevels.map((e) => ({
        id: e,
        label: e,
        detail: choices?.find((choice) => choice.level === e)?.description ?? (Object.hasOwn(EFFORT_DESCRIPTIONS, e) ? EFFORT_DESCRIPTIONS[e]! : ''),
    }));
}
