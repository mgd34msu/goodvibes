import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Clock, Cpu, Pin, Search, Sparkles, X } from 'lucide-react';
import {
  detailsNotice, isModelMeant, listNotices,rankModels, rankProviders, whyNotDone, whyNotLoaded, type GoodVibesClient, type ModelLists,
} from '@goodvibes/client-runtime';
import { REASONING_EFFORTS, type ReasoningEffort } from '@goodvibes/contracts';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';

export const PINNED_MODELS_STORAGE_KEY = 'gv_pinned_models';
export const RECENT_MODELS_STORAGE_KEY = 'gv_recent_models';
const MAX_RECENT_MODELS = 8;

const SUBSCRIPTION_PROVIDER_IDS = new Set([
  'anthropic',
  'openai',
  'github-copilot',
  'google',
  'gemini',
  'claude-code',
  'codex',
]);

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly name?: string | undefined;
  readonly defaultModels?: readonly string[] | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly configured: boolean;
  readonly subscriptionProvider?: boolean | undefined;
  /** A subscription: its models are the ones the service lists for the signed-in account. */
  readonly accountModelsOnly?: boolean | undefined;
}

interface CatalogAnswer extends ModelLists {
  readonly models: ReadonlyArray<{ readonly id: string; readonly provider: string; readonly releaseDate?: string | undefined }>;
  readonly stale?: boolean | undefined;
}

/** A plugin came up, changed or went, or a provider answered with its models. */
function changesModels({ type, list }: { readonly type?: unknown; readonly list?: unknown }): boolean {
  return type === 'plugin.changed' || (type === 'list.updated' && list === 'models');
}

export function resolveProviderDisplayName(entry: Pick<ProviderCatalogEntry, 'id' | 'displayName' | 'name'>): string {
  const candidate = typeof entry.displayName === 'string' && entry.displayName.trim()
    ? entry.displayName.trim()
    : typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim()
      : '';
  return candidate || entry.id;
}

function loadStoredModelList(key: string): string[] {
  const raw = safeGetLocalStorage(key);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item.trim())) {
        seen.add(item.trim());
        out.push(item.trim());
      }
    }
    return out;
  } catch {
    return [];
  }
}

function shouldAutoFocusModelSearch(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse), (max-width: 900px)').matches) {
    return false;
  }
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 900) {
    return false;
  }
  return true;
}

function extractBareWebModelName(providerId: string, modelId: string): string {
  let s = modelId.trim();
  const prefix = `${providerId.toLowerCase()}/`;
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
  if (s.toLowerCase().startsWith('hf:')) s = s.slice(3);
  if (s.includes('/')) {
    const last = s.slice(s.lastIndexOf('/') + 1).trim();
    if (last) s = last;
  }
  return s;
}

export function ModelPicker(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly currentModel: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly onSelectModel: (model: string) => void;
  readonly onChangeReasoningEffort?: ((effort: ReasoningEffort) => void) | undefined;
  readonly onSignIn?: (() => void) | undefined;
}) {
  const { open, onClose, client, currentModel, reasoningEffort, onSelectModel, onChangeReasoningEffort, onSignIn } = props;
  const [providers, setProviders] = useState<ProviderCatalogEntry[]>([]);
  const [search, setSearch] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [customModel, setCustomModel] = useState('');
  const [catalogByProvider, setCatalogByProvider] = useState<Record<string, string[]>>({});
  const [releaseDates, setReleaseDates] = useState<ReadonlyMap<string, string | undefined>>(new Map());
  /** Asked for with a press. */
  const [discovering, setDiscovering] = useState(false);
  /** Whether the service has said what it knows, so that "there is none" is true. */
  const [isLoaded, setIsLoaded] = useState(false);
  /** Read by itself, because the lists are old. */
  const [isReading, setIsReading] = useState(false);
  const [lists, setLists] = useState<ModelLists>({});
  const [problem, setProblem] = useState<string | undefined>();
  const [pinnedModels, setPinnedModels] = useState<string[]>(() => loadStoredModelList(PINNED_MODELS_STORAGE_KEY));
  const [recentModels, setRecentModels] = useState<string[]>(() => loadStoredModelList(RECENT_MODELS_STORAGE_KEY));
  /** Asking the providers anew is for a connection that may do everything. */
  const canRefresh = mayDoEverything(useRights());
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const discoverGenRef = useRef(0);

  const pinnedSet = useMemo(() => new Set(pinnedModels), [pinnedModels]);

  const togglePinModel = useCallback((modelId: string): void => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setPinnedModels((prev) => {
      const next = prev.includes(trimmed)
        ? prev.filter((id) => id !== trimmed)
        : [trimmed, ...prev];
      safeSetLocalStorage(PINNED_MODELS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const recordAndSelectModel = useCallback((modelId: string): void => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setRecentModels((prev) => {
      const next = [trimmed, ...prev.filter((id) => id !== trimmed)].slice(0, MAX_RECENT_MODELS);
      safeSetLocalStorage(RECENT_MODELS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
    onSelectModel(trimmed);
    onClose();
  }, [onSelectModel, onClose]);

  /** Takes over the models of all providers. */
  const applyCatalog = useCallback(({ models, reports, modelsDevProblem, fetchedAt }: CatalogAnswer): void => {
    setLists({ reports, modelsDevProblem, fetchedAt });
    if (!Array.isArray(models) || models.length === 0) return;
    const grouped: Record<string, string[]> = {};
    for (const m of models) {
      const pid = m.provider.toLowerCase();
      const arr = grouped[pid] ?? [];
      arr.push(m.id);
      grouped[pid] = arr;
    }
    setCatalogByProvider(grouped);
    setReleaseDates(new Map(models.map(({ id, releaseDate }) => [id, releaseDate])));
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      discoverGenRef.current += 1;
      setProviders([]);
      setCatalogByProvider({});
      setLists({});
      setSelectedProviderId(null);
      setDiscovering(false);
      setIsLoaded(false);
    }
  }, [client]);

  useEffect(() => {
    if (!open) {
      discoverGenRef.current += 1;
      setDiscovering(false);
      return undefined;
    }
    setPinnedModels(loadStoredModelList(PINNED_MODELS_STORAGE_KEY));
    setRecentModels(loadStoredModelList(RECENT_MODELS_STORAGE_KEY));
    if (!client) return undefined;
    const reqClient = client;
    let cancelled = false;
    setSearch('');
    setCustomModel(currentModel);
    setDiscovering(false);
    setProblem(undefined);
    /** Why one of the two could not be read the last time. */
    let refused: unknown;
    const notRead = (err: unknown): null => {
      refused = err;
      return null;
    };
    const read = () => Promise.all([
      reqClient.call<{ providers: ProviderCatalogEntry[] }>('providers.list', { waitForPlugins: false }).catch(notRead),
      reqClient.call<CatalogAnswer>('models.catalog', { waitForPlugins: false }).catch(notRead),
    ]);
    const unsub = reqClient.subscribeEvents?.(({ event }) => {
      if (!changesModels(event)) return;
      void read().then(([provRes, catRes]) => {
        if (cancelled || activeClientRef.current !== reqClient) return;
        if (provRes?.providers) setProviders(provRes.providers);
        if (catRes) applyCatalog(catRes);
        if (provRes && catRes) setProblem(undefined);
      });
    });
    let turn = 0;
    /** Whether the providers and the models could both be read. */
    let isWhole = false;
    const load = async (isAgain = false): Promise<void> => {
      const own = ++turn;
      const isPast = (): boolean => cancelled || activeClientRef.current !== reqClient || turn !== own;
      const [provRes, catRes] = await read();
      if (isPast()) return;
      const list = provRes?.providers ?? [];
      if (provRes) setProviders(list);
      if (catRes) applyCatalog(catRes);
      isWhole = provRes !== null && catRes !== null;
      setIsLoaded(true);
      setProblem(!provRes ? `The providers could not be loaded: ${whyNotLoaded(refused)}`
        : !catRes && !canRefresh ? `The models could not be loaded: ${whyNotLoaded(refused)}` : undefined);
      const currentProv = currentModel.includes('/') ? currentModel.split('/')[0] : undefined;
      const first = currentProv && list.some((p) => p.id === currentProv) ? currentProv : rankProviders(
        list.map((p) => ({
          ...p,
          displayName: resolveProviderDisplayName(p),
          subscriptionProvider: p.subscriptionProvider ?? SUBSCRIPTION_PROVIDER_IDS.has(p.id.toLowerCase()),
        })),
      )[0]?.id ?? null;
      setSelectedProviderId((chosen) => (isAgain && chosen ? chosen : first));
      const isOld = canRefresh && (!catRes || catRes.stale === true);
      setIsReading(isOld);
      if (!isOld) return;
      void reqClient.call<CatalogAnswer>('models.refresh', { force: false }, { isShown: true })
        .then(
          (refreshed) => {
            if (isPast()) return;
            applyCatalog(refreshed);
            isWhole = provRes !== null;
          },
          (err: unknown) => { if (!isPast() && !catRes) setProblem(`The models could not be loaded: ${whyNotLoaded(err)}`); },
        )
        .finally(() => { if (!isPast()) setIsReading(false); });
    };
    let isConnected = reqClient.getState?.().connection === 'connected';
    const unsubState = reqClient.subscribeState?.(({ connection }) => {
      const isBack = !isConnected && connection === 'connected';
      isConnected = connection === 'connected';
      if (isBack && !isWhole) void load(true);
    });
    void load();
    return () => {
      cancelled = true;
      unsub?.();
      unsubState?.();
      discoverGenRef.current += 1;
      setDiscovering(false);
      setIsReading(false);
    };
  }, [open, client, currentModel, canRefresh]);

  const q = search.trim().toLowerCase();

  const allProviders = useMemo(() => {
    const synthModels = catalogByProvider['multi'] ?? [];
    const synthEntry: ProviderCatalogEntry[] = synthModels.length > 0
      ? [{
          id: 'multi',
          displayName: 'Several Providers',
          defaultModels: synthModels,
          configured: true,
        }]
      : [];
    const ranked = rankProviders(
      providers.map((p) => ({
        ...p,
        displayName: resolveProviderDisplayName(p),
        subscriptionProvider: p.subscriptionProvider ?? SUBSCRIPTION_PROVIDER_IDS.has(p.id.toLowerCase()),
      })),
      q,
    );
    return [...synthEntry, ...ranked];
  }, [providers, catalogByProvider, q]);

  const filteredProviders = useMemo(() => {
    if (!q) return allProviders;
    // Strict provider-name search: key ONLY off provider ID and display name
    return allProviders.filter(
      (p) => p.id !== 'multi' && (resolveProviderDisplayName(p).toLowerCase().includes(q) || p.id.toLowerCase().includes(q)),
    );
  }, [allProviders, q]);

  const activeProvider = useMemo(() => {
    const pool = q ? filteredProviders : allProviders;
    return pool.find((p) => p.id === selectedProviderId) ?? pool[0] ?? null;
  }, [allProviders, selectedProviderId, filteredProviders, q]);

  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // Route Escape dismissal centrally through `useModalFocusTrap({ onEscape })`
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const configuredProviderIds = useMemo(() => {
    const set = new Set<string>(['multi']);
    for (const p of providers) {
      if (p.configured) set.add(p.id.toLowerCase());
    }
    return set;
  }, [providers]);

  const subscriptionProviderIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of providers) {
      if (p.subscriptionProvider ?? SUBSCRIPTION_PROVIDER_IDS.has(p.id.toLowerCase())) {
        set.add(p.id.toLowerCase());
      }
    }
    return set;
  }, [providers]);

  const visibleModels = useMemo(() => {
    if (q) {
      // The models of every provider that are meant, ranked deterministically via `rankModels`:
      // Multi-provider synthetic first, then Configured > Subscription > Pinned > Recent > Match > Alphabetical.
      const synthMatches: string[] = [];
      const seen = new Set<string>();
      const synthList = catalogByProvider['multi'] ?? [];
      for (const m of synthList) {
        const qualified = m.includes('/') ? m : `multi/${m}`;
        if (isModelMeant(q, { id: qualified, provider: 'multi', names: [extractBareWebModelName('multi', qualified)] }) && !seen.has(qualified)) {
          seen.add(qualified);
          synthMatches.push(qualified);
        }
      }
      const candidates: Array<{
        readonly id: string;
        readonly name: string;
        readonly provider: string;
        readonly configured: boolean;
        readonly subscriptionProvider: boolean;
        readonly releaseDate: string | undefined;
      }> = [];
      for (const p of allProviders) {
        if (p.id === 'multi') continue;
        const pidLower = p.id.toLowerCase();
        const list = [...new Set([...(catalogByProvider[pidLower] ?? []), ...(p.defaultModels ?? [])])];
        for (const m of list) {
          const qualified = m.includes('/') ? m : `${p.id}/${m}`;
          const bare = extractBareWebModelName(p.id, qualified);
          if (isModelMeant(q, { id: qualified, provider: p.id, names: [bare] }) && !seen.has(qualified)) {
            seen.add(qualified);
            candidates.push({
              id: qualified,
              name: bare,
              provider: p.id,
              configured: p.configured,
              subscriptionProvider: subscriptionProviderIds.has(pidLower),
              releaseDate: releaseDates.get(qualified),
            });
          }
        }
      }
      const rankedCandidates = rankModels(candidates, {
        query: q,
        pinnedIds: pinnedSet,
        recentOrder: recentModels,
      }).map((c) => c.id);
      const out = [...synthMatches, ...rankedCandidates];
      if (out.length > 0) return out;
    }
    if (!activeProvider) return [];
    const pidLower = activeProvider.id.toLowerCase();
    const rawList = [...new Set([...(catalogByProvider[pidLower] ?? []), ...(activeProvider.defaultModels ?? [])])];
    return rankModels(
      rawList.map((m) => {
        const qualified = m.includes('/') ? m : `${activeProvider.id}/${m}`;
        return {
          id: qualified,
          raw: m,
          name: extractBareWebModelName(activeProvider.id, qualified),
          provider: activeProvider.id,
          configured: activeProvider.configured,
          subscriptionProvider: subscriptionProviderIds.has(pidLower),
          releaseDate: releaseDates.get(qualified),
        };
      }),
      {
        pinnedIds: pinnedSet,
        recentOrder: recentModels,
      },
    ).map((entry) => entry.raw);
  }, [
    activeProvider,
    allProviders,
    catalogByProvider,
    releaseDates,
    pinnedSet,
    recentModels,
    subscriptionProviderIds,
    q,
  ]);

  const visibleRecentOnly = useMemo(
    () => recentModels.filter((id) => !pinnedSet.has(id)),
    [recentModels, pinnedSet],
  );

  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  useEffect(() => { setDrawn(LIST_PAGE_ROWS); }, [q, activeProvider?.id]);

  if (!open) return null;

  /** Which lists are not the ones there are now, and why. */
  const listNotice = activeProvider && listNotices(lists)[activeProvider.id.toLowerCase()];
  const missing = [problem, !(q && visibleModels.length > 0) && listNotice, !q && detailsNotice(lists)].filter(Boolean);

  const isAsking = discovering || isReading || !isLoaded;

  /** Why there is no model in the list. Nothing where the sentence above it says so. */
  const whyEmpty = (): string | undefined => {
    if (!activeProvider) {
      if (isAsking) return 'Loading the models…';
      const isKnown = providers.length > 0 && (!problem || Object.keys(catalogByProvider).length > 0);
      return q && isKnown ? `No provider and no model has "${search.trim()}" in its name.` : undefined;
    }
    const name = resolveProviderDisplayName(activeProvider);
    const isAccount = activeProvider.accountModelsOnly === true;
    if (!activeProvider.configured && !discovering) return isAccount ? `You are not signed in to ${name}.` : `${name} is not set up yet.`;
    if (isAsking) return `Asking ${name} for ${isAccount ? 'the models of your account' : 'its models'}…`;
    const next = canRefresh ? 'Press Refresh to ask again, or type a model below.' : 'You can type a model below.';
    return listNotice ? next : `${name} gave no list of models. ${next}`;
  };
  const emptyText = visibleModels.length === 0 ? whyEmpty() : undefined;

  const isUnlisted = activeProvider !== null
    && activeProvider.accountModelsOnly === true
    && currentModel.startsWith(`${activeProvider.id}/`)
    && visibleModels.length > 0
    && !visibleModels.includes(currentModel);

  const renderQuickModelRow = (qualified: string, badge?: string) => {
    const isSelected = currentModel === qualified;
    const isPinned = pinnedSet.has(qualified);
    return (
      <div key={`${badge ?? 'm'}:${qualified}`} className="gv-row" style={{ gap: 4 }}>
        <button
          type="button"
          className={`gv-nav-item ${isSelected ? 'active' : ''}`}
          style={{ flex: 1, minWidth: 0 }}
          onClick={() => recordAndSelectModel(qualified)}
        >
          <code className="gv-truncate">{qualified}</code>
          <span className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
            {badge && <span className="gv-pill">{badge}</span>}
            {isSelected && <Check size={13} className="gv-text-success" />}
          </span>
        </button>
        <button
          type="button"
          className={`gv-icon-btn ${isPinned ? 'active' : ''}`}
          title={isPinned ? 'Unpin model' : 'Pin model'}
          aria-label={isPinned ? `Unpin ${qualified}` : `Pin ${qualified}`}
          onClick={() => togglePinModel(qualified)}
        >
          <Pin size={11} />
        </button>
      </div>
    );
  };

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-model-picker-modal" role="dialog" aria-modal="true" aria-label="Choose a Model" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <div className="gv-row">
            <Cpu size={16} />
            <strong>Choose a Model</strong>
          </div>
          <button type="button" className="gv-icon-btn" aria-label="Close model picker" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="gv-palette-input-row" style={{ padding: '10px 16px' }}>
          <Search size={15} />
          <input
            autoFocus={shouldAutoFocusModelSearch()}
            className="gv-palette-input"
            placeholder="Search providers and models"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (e.defaultPrevented || !isTopmostModal(dialogRef.current)) return;
                e.preventDefault();
                onClose();
              }
            }}
          />
        </div>

        <div className="gv-model-picker-steps">
          {/* Step 1: Providers */}
          <div className="gv-model-col">
            <div className="gv-section-label">1. Provider ({filteredProviders.length})</div>
            <div className="gv-model-list">
              {filteredProviders.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`gv-nav-item ${activeProvider?.id === p.id ? 'active' : ''}`}
                  onClick={() => setSelectedProviderId(p.id)}
                >
                  <span className="gv-truncate">{resolveProviderDisplayName(p)}</span>
                  <span className="gv-row">
                    {p.configured && <span className="gv-pill gv-pill-ok">ready</span>}
                    <ChevronRight size={12} />
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Step 2: Models */}
          <div className="gv-model-col">
            <div className="gv-row-between gv-section-label" style={{ padding: '6px 6px 4px', gap: 8 }}>
              <span className="gv-truncate">
                {q ? `2. Matching Models (${visibleModels.length})` : `2. Model${activeProvider ? ` — ${resolveProviderDisplayName(activeProvider)}` : ''}`}
              </span>
              {activeProvider && client && canRefresh && (
                <button
                  type="button"
                  className="gv-btn"
                  style={{ fontSize: 11, padding: '2px 8px', whiteSpace: 'nowrap', flexShrink: 0 }}
                  disabled={discovering}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqGen = ++discoverGenRef.current;
                    const providerId = activeProvider.id;
                    // Its models are put together from the lists of all the others.
                    const isOfAll = providerId === 'multi';
                    const isPast = (): boolean => activeClientRef.current !== reqClient || discoverGenRef.current !== reqGen;
                    setDiscovering(true);
                    setProblem(undefined);
                    try {
                      const answer = await reqClient.call<CatalogAnswer>('models.refresh', { force: true, ...(isOfAll ? {} : { providerId }) });
                      if (isPast()) return;
                      if (isOfAll) {
                        applyCatalog(answer);
                        return;
                      }
                      const { models, reports, modelsDevProblem, fetchedAt } = answer;
                      setLists({ reports, modelsDevProblem, fetchedAt });
                      const own = models.filter((m) => m.provider.toLowerCase() === providerId.toLowerCase()).map((m) => m.id);
                      setCatalogByProvider((prev) => ({ ...prev, [providerId.toLowerCase()]: own }));
                    } catch (err) {
                      if (!isPast()) setProblem(whyNotDone('The models could not be refreshed', err));
                    } finally {
                      if (activeClientRef.current === reqClient && discoverGenRef.current === reqGen) {
                        setDiscovering(false);
                      }
                    }
                  }}
                >
                  {discovering ? 'Refreshing...' : 'Refresh'}
                </button>
              )}
            </div>
            <div className="gv-model-list">
              {!q && isUnlisted && (
                <div className="gv-banner-warn" role="status">
                  This conversation uses <code>{currentModel}</code>, which is not among the models {resolveProviderDisplayName(activeProvider)} lists for your account.
                </div>
              )}
              {missing.length > 0 && (
                <div className="gv-muted" role="status" style={{ padding: '4px 10px 8px', fontSize: 12 }}>
                  {missing.map((sentence) => <div key={sentence}>{sentence}</div>)}
                </div>
              )}
              {!q && pinnedModels.length > 0 && (
                <div style={{ marginBottom: 6 }}>
                  <div className="gv-section-label gv-row" style={{ gap: 4, padding: '2px 6px' }}>
                    <Pin size={11} /> Pinned ({pinnedModels.length})
                  </div>
                  {pinnedModels.map((m) => renderQuickModelRow(m, 'pinned'))}
                </div>
              )}
              {!q && visibleRecentOnly.length > 0 && (
                <div style={{ marginBottom: 6 }}>
                  <div className="gv-section-label gv-row" style={{ gap: 4, padding: '2px 6px' }}>
                    <Clock size={11} /> Recent ({visibleRecentOnly.length})
                  </div>
                  {visibleRecentOnly.map((m) => renderQuickModelRow(m, 'recent'))}
                </div>
              )}
              {visibleModels.slice(0, drawn).map((model) => {
                const qualified = model.includes('/') ? model : `${activeProvider?.id ?? ''}/${model}`;
                const modelProvider = qualified.includes('/') ? qualified.split('/')[0]!.toLowerCase() : (activeProvider?.id.toLowerCase() ?? '');
                const isReady = configuredProviderIds.has(modelProvider);
                const isSelected = currentModel === qualified || currentModel === model;
                const isPinned = pinnedSet.has(qualified);
                return (
                  <div key={qualified} className="gv-row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className={`gv-nav-item ${isSelected ? 'active' : ''}`}
                      style={{ flex: 1, minWidth: 0 }}
                      onClick={() => recordAndSelectModel(qualified)}
                    >
                      <code className="gv-truncate">{qualified}</code>
                      <span className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                        {q && isReady && <span className="gv-pill gv-pill-ok">ready</span>}
                        {isSelected && <Check size={13} className="gv-text-success" />}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`gv-icon-btn ${isPinned ? 'active' : ''}`}
                      title={isPinned ? 'Unpin model' : 'Pin model'}
                      aria-label={isPinned ? `Unpin ${qualified}` : `Pin ${qualified}`}
                      onClick={() => togglePinModel(qualified)}
                    >
                      <Pin size={11} />
                    </button>
                  </div>
                );
              })}
              <ListEnd shown={drawn} hasMore={drawn < visibleModels.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
              {emptyText && (
                <div className="gv-muted gv-row-between" style={{ padding: 10, fontSize: 12 }}>
                  {emptyText}
                  {activeProvider && !activeProvider.configured && onSignIn && (
                    <button type="button" className="gv-btn gv-btn-accent" onClick={() => { onClose(); onSignIn(); }}>
                      {activeProvider.accountModelsOnly ? 'Sign in' : 'Settings'}
                    </button>
                  )}
                </div>
              )}
            </div>
            <form
              className="gv-row"
              style={{ padding: '8px 6px 0' }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!customModel.trim()) return;
                recordAndSelectModel(customModel.trim());
              }}
            >
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                placeholder="Type a model as provider/model"
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
              />
              <button type="submit" className="gv-btn gv-btn-accent">Use</button>
            </form>
          </div>
        </div>

        {/* Step 3: Reasoning Effort */}
        {onChangeReasoningEffort && (
          <div className="gv-model-picker-footer">
            <div className="gv-row">
              <Sparkles size={14} />
              <strong>3. Reasoning Effort:</strong>
            </div>
            <div className="gv-row-wrap">
              {REASONING_EFFORTS.map((eff) => (
                <button
                  key={eff}
                  type="button"
                  className={`gv-btn ${reasoningEffort === eff ? 'gv-btn-accent' : ''}`}
                  onClick={() => onChangeReasoningEffort(eff)}
                >
                  {eff}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
