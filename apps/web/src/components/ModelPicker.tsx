import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, Cpu, Search, Sparkles, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { REASONING_EFFORTS, type ReasoningEffort } from '@goodvibes/contracts';

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModels: readonly string[];
  readonly apiKeyEnv?: string | undefined;
  readonly configured: boolean;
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

  useEffect(() => {
    if (!open || !client) return undefined;
    let cancelled = false;
    setSearch('');
    setCustomModel(currentModel);
    void client.call<{ providers: ProviderCatalogEntry[] }>('providers.list', {})
      .then((res) => {
        if (cancelled) return;
        setProviders(res.providers ?? []);
        const currentProv = currentModel.includes('/') ? currentModel.split('/')[0] : undefined;
        if (currentProv && res.providers?.some((p) => p.id === currentProv)) {
          setSelectedProviderId(currentProv);
        } else {
          const firstCfg = res.providers?.find((p) => p.configured);
          setSelectedProviderId(firstCfg?.id ?? res.providers?.[0]?.id ?? null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, client, currentModel]);

  const q = search.trim().toLowerCase();

  const filteredProviders = useMemo(() => {
    const sorted = [...providers].sort((a, b) => Number(b.configured) - Number(a.configured) || a.displayName.localeCompare(b.displayName));
    if (!q) return sorted;
    return sorted.filter(
      (p) => p.displayName.toLowerCase().includes(q)
        || p.id.toLowerCase().includes(q)
        || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q)),
    );
  }, [providers, q]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) ?? filteredProviders[0] ?? null,
    [providers, selectedProviderId, filteredProviders],
  );

  const [discoveredByProvider, setDiscoveredByProvider] = useState<Record<string, string[]>>({});
  const [discovering, setDiscovering] = useState(false);

  // Capture-phase Escape so closing ModelPicker NEVER cancels an active turn in App.tsx
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  const visibleModels = useMemo(() => {
    if (!activeProvider) return [];
    const discovered = discoveredByProvider[activeProvider.id] ?? [];
    const models = [...new Set([...discovered, ...(activeProvider.defaultModels ?? [])])];
    if (!q) return models;
    const match = models.filter((m) => m.toLowerCase().includes(q));
    return match.length > 0 ? match : models;
  }, [activeProvider, discoveredByProvider, q]);

  if (!open) return null;

  return (
    <div className="gv-modal-backdrop" onClick={onClose}>
      <div className="gv-modal gv-model-picker-modal" role="dialog" aria-label="Select Model & Reasoning Effort" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <div className="gv-row">
            <Cpu size={16} />
            <strong>Model Picker ({providers.length} Providers)</strong>
          </div>
          <button type="button" className="gv-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="gv-palette-input-row">
          <Search size={15} />
          <input
            autoFocus
            className="gv-palette-input"
            placeholder="Search 50+ providers or models (e.g. openai, claude, gemini, deepseek, ollama)..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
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
                  <span className="gv-truncate">{p.displayName}</span>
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
            <div className="gv-row-between gv-section-label">
              <span>2. Model {activeProvider ? `— ${activeProvider.displayName}` : ''}</span>
              {activeProvider && client && (
                <button
                  type="button"
                  className="gv-btn"
                  style={{ fontSize: 11, padding: '2px 8px' }}
                  disabled={discovering}
                  onClick={async () => {
                    setDiscovering(true);
                    try {
                      const res = await client.call<{ models: string[] }>('providers.discoverModels', { providerId: activeProvider.id });
                      setDiscoveredByProvider((prev) => ({ ...prev, [activeProvider.id]: res.models ?? [] }));
                    } catch { /* fallback to defaultModels */ }
                    finally { setDiscovering(false); }
                  }}
                >
                  {discovering ? 'Discovering...' : 'Discover Live Models'}
                </button>
              )}
            </div>
            <div className="gv-model-list">
              {visibleModels.map((model) => {
                const qualified = model.includes('/') ? model : `${activeProvider?.id ?? ''}/${model}`;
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
                    {isSelected && <Check size={13} className="gv-text-success" />}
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
}
