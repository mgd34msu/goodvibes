import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Cpu, Search, Sparkles, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { REASONING_EFFORTS, type ReasoningEffort } from '@goodvibes/contracts';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly name?: string | undefined;
  readonly defaultModels?: readonly string[] | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly configured: boolean;
}

export function resolveProviderDisplayName(entry: Pick<ProviderCatalogEntry, 'id' | 'displayName' | 'name'>): string {
  const candidate = typeof entry.displayName === 'string' && entry.displayName.trim()
    ? entry.displayName.trim()
    : typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim()
      : '';
  return candidate || entry.id;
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
  readonly onChangeReasoningEffort: (effort: ReasoningEffort) => void;
}) {
  const { open, onClose, client, currentModel, reasoningEffort, onSelectModel, onChangeReasoningEffort } = props;
  const [providers, setProviders] = useState<ProviderCatalogEntry[]>([]);
  const [search, setSearch] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [customModel, setCustomModel] = useState('');
  const [catalogByProvider, setCatalogByProvider] = useState<Record<string, string[]>>({});
  const [discoveredByProvider, setDiscoveredByProvider] = useState<Record<string, string[]>>({});
  const [discovering, setDiscovering] = useState(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const discoverGenRef = useRef(0);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      discoverGenRef.current += 1;
      setProviders([]);
      setCatalogByProvider({});
      setDiscoveredByProvider({});
      setSelectedProviderId(null);
      setDiscovering(false);
    }
  }, [client]);

  useEffect(() => {
    if (!open) {
      discoverGenRef.current += 1;
      setDiscovering(false);
      return undefined;
    }
    if (!client) return undefined;
    const reqClient = client;
    let cancelled = false;
    setSearch('');
    setCustomModel(currentModel);
    setDiscovering(false);
    const applyCatalogModels = (models: ReadonlyArray<{ readonly id: string; readonly provider: string }> | undefined): void => {
      if (!Array.isArray(models) || models.length === 0) return;
      const grouped: Record<string, string[]> = {};
      for (const m of models) {
        const pid = m.provider.toLowerCase();
        const arr = grouped[pid] ?? [];
        arr.push(m.id);
        grouped[pid] = arr;
      }
      setCatalogByProvider(grouped);
    };
    void Promise.all([
      reqClient.call<{ providers: ProviderCatalogEntry[] }>('providers.list', {}).catch(() => ({ providers: [] })),
      reqClient.call<{ models: Array<{ id: string; provider: string }>; stale?: boolean }>('models.catalog', {}).catch(() => null),
    ]).then(([provRes, catRes]) => {
      if (cancelled || activeClientRef.current !== reqClient) return;
      setProviders(provRes.providers ?? []);
      if (catRes) applyCatalogModels(catRes.models);
      const currentProv = currentModel.includes('/') ? currentModel.split('/')[0] : undefined;
      if (currentProv && provRes.providers?.some((p) => p.id === currentProv)) {
        setSelectedProviderId(currentProv);
      } else {
        const firstCfg = provRes.providers?.find((p) => p.configured);
        setSelectedProviderId(firstCfg?.id ?? provRes.providers?.[0]?.id ?? null);
      }
      if (!catRes || catRes.stale) {
        const reqGen = ++discoverGenRef.current;
        setDiscovering(true);
        void reqClient.call<{ models: Array<{ id: string; provider: string }> }>('models.refresh', { force: false })
          .then((refreshed) => {
            if (!cancelled && activeClientRef.current === reqClient && discoverGenRef.current === reqGen) {
              applyCatalogModels(refreshed.models);
            }
          })
          .catch(() => {})
          .finally(() => {
            if (!cancelled && activeClientRef.current === reqClient && discoverGenRef.current === reqGen) {
              setDiscovering(false);
            }
          });
      }
    });
    return () => {
      cancelled = true;
      discoverGenRef.current += 1;
      setDiscovering(false);
    };
  }, [open, client, currentModel]);

  const q = search.trim().toLowerCase();

  const allProviders = useMemo(() => {
    const synthModels = catalogByProvider['multi'] ?? [];
    const synthEntry: ProviderCatalogEntry[] = synthModels.length > 0
      ? [{
          id: 'multi',
          displayName: 'Multi-Provider Synthetic',
          defaultModels: synthModels,
          configured: true,
        }]
      : [];
    const sorted = [...providers].sort(
      (a, b) => Number(b.configured) - Number(a.configured)
        || resolveProviderDisplayName(a).localeCompare(resolveProviderDisplayName(b)),
    );
    return [...synthEntry, ...sorted];
  }, [providers, catalogByProvider]);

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
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default' });

  // Capture-phase Escape so closing ModelPicker NEVER cancels an active turn in App.tsx
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || !isTopmostModal(dialogRef.current)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  const configuredProviderIds = useMemo(() => {
    const set = new Set<string>(['multi']);
    for (const p of providers) {
      if (p.configured) set.add(p.id.toLowerCase());
    }
    return set;
  }, [providers]);

  const visibleModels = useMemo(() => {
    if (q) {
      // Cross-provider strict bare-model-name search: multi-provider synthetic first,
      // then configured/ready providers before unconfigured providers.
      const out: string[] = [];
      const seen = new Set<string>();
      const synthList = catalogByProvider['multi'] ?? [];
      for (const m of synthList) {
        const qualified = m.includes('/') ? m : `multi/${m}`;
        if (extractBareWebModelName('multi', qualified).toLowerCase().includes(q) && !seen.has(qualified)) {
          seen.add(qualified);
          out.push(qualified);
        }
      }
      for (const p of allProviders) {
        if (p.id === 'multi') continue;
        const list = [...new Set([...(discoveredByProvider[p.id] ?? []), ...(catalogByProvider[p.id.toLowerCase()] ?? []), ...(p.defaultModels ?? [])])];
        for (const m of list) {
          const qualified = m.includes('/') ? m : `${p.id}/${m}`;
          if (extractBareWebModelName(p.id, qualified).toLowerCase().includes(q) && !seen.has(qualified)) {
            seen.add(qualified);
            out.push(qualified);
          }
        }
      }
      if (out.length > 0) return out;
    }
    if (!activeProvider) return [];
    const discovered = discoveredByProvider[activeProvider.id] ?? [];
    const catalog = catalogByProvider[activeProvider.id.toLowerCase()] ?? [];
    return [...new Set([...discovered, ...catalog, ...(activeProvider.defaultModels ?? [])])];
  }, [activeProvider, allProviders, discoveredByProvider, catalogByProvider, q]);

  if (!open) return null;

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-model-picker-modal" role="dialog" aria-modal="true" aria-label="Select Model & Reasoning Effort" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <div className="gv-row">
            <Cpu size={16} />
            <strong>Model Picker ({providers.length} Providers)</strong>
          </div>
          <button type="button" className="gv-icon-btn" aria-label="Close model picker" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="gv-palette-input-row" style={{ padding: '10px 16px' }}>
          <Search size={15} />
          <input
            autoFocus={shouldAutoFocusModelSearch()}
            className="gv-palette-input"
            placeholder="Search 50+ providers or models (e.g. openai, claude, gemini, deepseek, ollama)..."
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
              {activeProvider && client && (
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
                    setDiscovering(true);
                    try {
                      const [provRes, catRes] = await Promise.all([
                        reqClient.call<{ models: string[] }>('providers.discoverModels', { providerId }).catch(() => ({ models: [] })),
                        reqClient.call<{ models: Array<{ id: string; provider: string }> }>('models.refresh', { force: true, providerId }).catch(() => null),
                      ]);
                      if (activeClientRef.current !== reqClient || discoverGenRef.current !== reqGen) return;
                      const nextModels = [
                        ...new Set([
                          ...(provRes.models ?? []),
                          ...(catRes?.models ?? []).filter((m) => m.provider.toLowerCase() === providerId.toLowerCase()).map((m) => m.id),
                        ]),
                      ];
                      if (nextModels.length > 0) {
                        setDiscoveredByProvider((prev) => ({ ...prev, [providerId]: nextModels }));
                      }
                    } catch { /* fallback to defaultModels */ }
                    finally {
                      if (activeClientRef.current === reqClient && discoverGenRef.current === reqGen) {
                        setDiscovering(false);
                      }
                    }
                  }}
                >
                  {discovering ? 'Refreshing...' : 'Refresh Live Models'}
                </button>
              )}
            </div>
            <div className="gv-model-list">
              {visibleModels.map((model) => {
                const qualified = model.includes('/') ? model : `${activeProvider?.id ?? ''}/${model}`;
                const modelProvider = qualified.includes('/') ? qualified.split('/')[0]!.toLowerCase() : (activeProvider?.id.toLowerCase() ?? '');
                const isReady = configuredProviderIds.has(modelProvider);
                const isSelected = currentModel === qualified || currentModel === model;
                return (
                  <button
                    key={qualified}
                    type="button"
                    className={`gv-nav-item ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      onSelectModel(qualified);
                      onClose();
                    }}
                  >
                    <code className="gv-truncate">{qualified}</code>
                    <span className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                      {q && isReady && <span className="gv-pill gv-pill-ok">ready</span>}
                      {isSelected && <Check size={13} className="gv-text-success" />}
                    </span>
                  </button>
                );
              })}
              {visibleModels.length === 0 && (
                <div className="gv-muted" style={{ padding: 10, fontSize: 12 }}>
                  No preset models listed; enter a custom model ID below.
                </div>
              )}
            </div>
            <form
              className="gv-row"
              style={{ padding: '8px 6px 0' }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!customModel.trim()) return;
                onSelectModel(customModel.trim());
                onClose();
              }}
            >
              <input
                className="gv-input gv-mono"
                style={{ flex: 1 }}
                placeholder="Custom provider/model..."
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
              />
              <button type="submit" className="gv-btn gv-btn-accent">Use</button>
            </form>
          </div>
        </div>

        {/* Step 3: Reasoning Effort */}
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
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
