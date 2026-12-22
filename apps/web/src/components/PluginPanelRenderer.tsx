import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isTauriDesktop } from '../lib/desktop-bridge.ts';
import {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlTooLargeError,
  hardenSandboxedSrcDocHtml,
} from '../lib/sandbox-html-csp.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { ConfirmDialog } from './Overlays.tsx';

const MarkdownMessage = lazy(() =>
  import('./MarkdownMessage.tsx').then((m) => ({ default: m.MarkdownMessage })),
);

export type PluginPanelSlot = 'inspector' | 'page' | 'work' | 'places';

export interface PluginPanelDescriptor {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly pageSlot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly hasActions?: boolean | undefined;
  readonly hasUiHtml?: boolean | undefined;
}

export interface PluginPanelSection {
  readonly heading?: string | undefined;
  readonly body: string;
}

export interface PluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly style?: 'primary' | 'secondary' | 'danger' | 'destructive' | 'default' | string | undefined;
}

export type PluginPanelMetricTone = 'default' | 'good' | 'warn' | 'bad';

export interface PluginPanelMetric {
  readonly label: string;
  readonly value: string;
  readonly tone?: PluginPanelMetricTone | undefined;
}

export interface PluginPanelTable {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

export interface PluginPanelProgress {
  readonly label: string;
  readonly value: number;
  readonly max: number;
}

export type PluginPanelFormFieldKind = 'text' | 'select' | 'toggle';

export interface PluginPanelFormField {
  readonly name: string;
  readonly label: string;
  readonly kind: PluginPanelFormFieldKind;
  readonly placeholder?: string | undefined;
  readonly options?: readonly string[] | undefined;
  readonly defaultValue?: string | boolean | undefined;
}

export interface PluginPanelForm {
  readonly actionId: string;
  readonly submitLabel?: string | undefined;
  readonly fields: readonly PluginPanelFormField[];
}

export interface PluginPanelTab {
  readonly id: string;
  readonly label: string;
  readonly active?: boolean | undefined;
}

export interface StructuredPluginPanelContent {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
  readonly metrics?: readonly PluginPanelMetric[] | undefined;
  readonly table?: PluginPanelTable | undefined;
  readonly markdown?: string | undefined;
  readonly progress?: readonly PluginPanelProgress[] | undefined;
  readonly form?: PluginPanelForm | undefined;
  readonly tabs?: readonly PluginPanelTab[] | undefined;
  readonly uiHtml?: string | undefined;
}

export interface RenderedPluginPanel {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly content?: string | StructuredPluginPanelContent | undefined;
  readonly structured?: StructuredPluginPanelContent | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
  readonly hasActions?: boolean | undefined;
  readonly hasUiHtml?: boolean | undefined;
}

export interface NormalizedStructuredPluginPanel {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections: readonly PluginPanelSection[];
  readonly actions: readonly PluginPanelAction[];
  readonly metrics: readonly PluginPanelMetric[];
  readonly table?: PluginPanelTable | undefined;
  readonly markdown?: string | undefined;
  readonly progress: readonly PluginPanelProgress[];
  readonly form?: PluginPanelForm | undefined;
  readonly tabs: readonly PluginPanelTab[];
  readonly hasUiHtml: boolean;
}

const VALID_METRIC_TONES = new Set<string>(['default', 'good', 'warn', 'bad']);
const VALID_FIELD_KINDS = new Set<string>(['text', 'select', 'toggle']);

function createNavigationRevokeToken(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    if (typeof crypto.randomUUID === 'function') {
      return `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '');
    }
  }
  let out = '';
  while (out.length < 64) {
    out += Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

export function buildPluginPanelHtmlUrl(
  httpBaseUrl: string | undefined,
  pluginId: string,
  panelId: string,
): string {
  const path = `/api/plugins/panel-html/${encodeURIComponent(pluginId)}/${encodeURIComponent(panelId)}`;
  const rawBase = (httpBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!rawBase) return path;
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const cleanOriginPath = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
      return `${cleanOriginPath}${path}`;
    }
  } catch {
    // Reject malformed or non-HTTP(S) base URLs and fall back to relative path
  }
  return path;
}

export function extractInitialFormValues(form: PluginPanelForm): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of form.fields) {
    if (field.kind === 'toggle') {
      values[field.name] = typeof field.defaultValue === 'boolean' ? field.defaultValue : false;
    } else if (field.kind === 'select') {
      if (typeof field.defaultValue === 'string') {
        values[field.name] = field.defaultValue;
      } else {
        values[field.name] = field.options?.[0] ?? '';
      }
    } else {
      values[field.name] = typeof field.defaultValue === 'string' ? field.defaultValue : '';
    }
  }
  return values;
}

export function extractStructuredPluginPanel(
  panel: RenderedPluginPanel,
): NormalizedStructuredPluginPanel | null {
  let candidate: StructuredPluginPanelContent | null = null;
  if (panel.structured && typeof panel.structured === 'object' && !Array.isArray(panel.structured)) {
    candidate = panel.structured;
  } else if (panel.content && typeof panel.content === 'object' && !Array.isArray(panel.content)) {
    candidate = panel.content;
  } else if (
    panel.sections !== undefined
    || panel.actions !== undefined
    || panel.text !== undefined
    || panel.hasUiHtml === true
  ) {
    candidate = {
      title: panel.title,
      text: panel.text,
      sections: panel.sections,
      actions: panel.actions,
    };
  }
  if (!candidate) return null;

  const title = typeof candidate.title === 'string' && candidate.title.trim()
    ? candidate.title.trim()
    : undefined;
  const text = typeof candidate.text === 'string' ? candidate.text : undefined;

  const sections: PluginPanelSection[] = [];
  if (Array.isArray(candidate.sections)) {
    for (const raw of candidate.sections) {
      if (!raw || typeof raw !== 'object') continue;
      const body = typeof raw.body === 'string' ? raw.body : '';
      const heading = typeof raw.heading === 'string' && raw.heading.trim() ? raw.heading.trim() : undefined;
      if (heading || body) {
        sections.push({ ...(heading ? { heading } : {}), body });
      }
    }
  }

  const actions: PluginPanelAction[] = [];
  if (Array.isArray(candidate.actions)) {
    for (const raw of candidate.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      const label = typeof raw.label === 'string' ? raw.label.trim() : '';
      if (!id || !label) continue;
      const style = typeof raw.style === 'string' && raw.style.trim() ? raw.style.trim().toLowerCase() : undefined;
      actions.push({ id, label, ...(style ? { style } : {}) });
    }
  }

  const metrics: PluginPanelMetric[] = [];
  if (Array.isArray(candidate.metrics)) {
    for (const raw of candidate.metrics) {
      if (!raw || typeof raw !== 'object') continue;
      const label = typeof raw.label === 'string' ? raw.label.trim() : '';
      const value = typeof raw.value === 'string' ? raw.value : '';
      if (!label) continue;
      const rawTone = typeof raw.tone === 'string' ? raw.tone.trim().toLowerCase() : '';
      const tone: PluginPanelMetricTone = VALID_METRIC_TONES.has(rawTone)
        ? (rawTone as PluginPanelMetricTone)
        : 'default';
      metrics.push({ label, value, tone });
    }
  }

  let table: PluginPanelTable | undefined;
  if (candidate.table && typeof candidate.table === 'object' && Array.isArray(candidate.table.columns)) {
    const columns = candidate.table.columns.filter((c): c is string => typeof c === 'string');
    if (columns.length > 0) {
      const rows: (readonly string[])[] = [];
      if (Array.isArray(candidate.table.rows)) {
        for (const rawRow of candidate.table.rows) {
          if (!Array.isArray(rawRow)) continue;
          const cells: string[] = [];
          for (let i = 0; i < columns.length; i += 1) {
            const cell = rawRow[i];
            cells.push(typeof cell === 'string' ? cell : cell == null ? '' : String(cell));
          }
          rows.push(cells);
        }
      }
      table = { columns, rows };
    }
  }

  const markdown = typeof candidate.markdown === 'string' && candidate.markdown.trim().length > 0
    ? candidate.markdown
    : undefined;

  const progress: PluginPanelProgress[] = [];
  if (Array.isArray(candidate.progress)) {
    for (const raw of candidate.progress) {
      if (!raw || typeof raw !== 'object') continue;
      const label = typeof raw.label === 'string' ? raw.label.trim() : '';
      if (
        !label
        || typeof raw.value !== 'number'
        || !Number.isFinite(raw.value)
        || typeof raw.max !== 'number'
        || !Number.isFinite(raw.max)
        || raw.max <= 0
      ) {
        continue;
      }
      progress.push({
        label,
        value: Math.max(0, Math.min(raw.max, raw.value)),
        max: raw.max,
      });
    }
  }

  let form: PluginPanelForm | undefined;
  if (candidate.form && typeof candidate.form === 'object' && !Array.isArray(candidate.form)) {
    const actionId = typeof candidate.form.actionId === 'string' ? candidate.form.actionId.trim() : '';
    if (actionId && Array.isArray(candidate.form.fields)) {
      const submitLabel = typeof candidate.form.submitLabel === 'string' && candidate.form.submitLabel.trim()
        ? candidate.form.submitLabel.trim()
        : undefined;
      const fields: PluginPanelFormField[] = [];
      for (const rawField of candidate.form.fields) {
        if (!rawField || typeof rawField !== 'object') continue;
        const name = typeof rawField.name === 'string' ? rawField.name.trim() : '';
        const label = typeof rawField.label === 'string' ? rawField.label.trim() : '';
        const kindRaw = typeof rawField.kind === 'string' ? rawField.kind.trim() : '';
        if (!name || !label || !VALID_FIELD_KINDS.has(kindRaw)) continue;
        const kind = kindRaw as PluginPanelFormFieldKind;
        const placeholder = typeof rawField.placeholder === 'string' ? rawField.placeholder : undefined;
        const options = kind === 'select' && Array.isArray(rawField.options)
          ? rawField.options.filter((o: unknown): o is string => typeof o === 'string')
          : undefined;
        let defaultValue: string | boolean | undefined;
        if (kind === 'toggle' && typeof rawField.defaultValue === 'boolean') {
          defaultValue = rawField.defaultValue;
        } else if (kind !== 'toggle' && typeof rawField.defaultValue === 'string') {
          defaultValue = rawField.defaultValue;
        }
        fields.push({
          name,
          label,
          kind,
          ...(placeholder !== undefined ? { placeholder } : {}),
          ...(options !== undefined ? { options } : {}),
          ...(defaultValue !== undefined ? { defaultValue } : {}),
        });
      }
      if (fields.length > 0) {
        form = {
          actionId,
          ...(submitLabel ? { submitLabel } : {}),
          fields,
        };
      }
    }
  }

  const tabs: PluginPanelTab[] = [];
  if (Array.isArray(candidate.tabs)) {
    for (const raw of candidate.tabs) {
      if (!raw || typeof raw !== 'object') continue;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      const label = typeof raw.label === 'string' ? raw.label.trim() : '';
      if (!id || !label) continue;
      const active = typeof raw.active === 'boolean' ? raw.active : undefined;
      tabs.push({ id, label, ...(active !== undefined ? { active } : {}) });
    }
  }

  const hasUiHtml = Boolean(
    panel.hasUiHtml === true
    || (typeof candidate.uiHtml === 'string' && candidate.uiHtml.trim().length > 0),
  );

  return {
    ...(title ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    sections,
    actions,
    metrics,
    ...(table ? { table } : {}),
    ...(markdown !== undefined ? { markdown } : {}),
    progress,
    ...(form ? { form } : {}),
    tabs,
    hasUiHtml,
  };
}

function metricToneClass(tone: PluginPanelMetricTone | undefined): string {
  if (tone === 'good') return 'gv-pill gv-pill-ok';
  if (tone === 'warn') return 'gv-pill gv-pill-warn';
  if (tone === 'bad') return 'gv-pill gv-pill-bad';
  return 'gv-pill';
}

export interface PluginPanelDangerRequest {
  readonly panelId: string;
  readonly actionId: string;
  readonly label: string;
}

export interface PluginPanelRendererProps {
  readonly panel: RenderedPluginPanel;
  readonly client?: GoodVibesClient | null | undefined;
  readonly httpBaseUrl?: string | undefined;
  readonly invokingActionId?: string | null | undefined;
  readonly onInvokeAction?: ((panelId: string, actionId: string, payload?: unknown) => void | Promise<void>) | undefined;
  readonly onRequestDangerAction?: ((req: PluginPanelDangerRequest) => void) | undefined;
}

export function PluginPanelRenderer(props: PluginPanelRendererProps) {
  const {
    panel,
    client = null,
    httpBaseUrl,
    invokingActionId = null,
    onInvokeAction,
    onRequestDangerAction,
  } = props;

  const structured = useMemo(() => extractStructuredPluginPanel(panel), [panel]);
  const qualifiedPanelId = `${panel.pluginId}:${panel.id}`;
  const panelTitle = structured?.title ?? panel.title;
  const fallbackContent = typeof panel.content === 'string' ? panel.content : '';

  const formKey = useMemo(() => {
    if (!structured?.form) return '';
    return `${qualifiedPanelId}:${structured.form.actionId}:${structured.form.fields.map((f) => `${f.name}=${String(f.defaultValue ?? '')}`).join('|')}`;
  }, [qualifiedPanelId, structured?.form]);

  const [formValues, setFormValues] = useState<Record<string, string | boolean>>(() =>
    structured?.form ? extractInitialFormValues(structured.form) : {},
  );
  const [optimisticTabId, setOptimisticTabId] = useState<string | null>(null);
  const [localConfirmAction, setLocalConfirmAction] = useState<PluginPanelDangerRequest | null>(null);
  const [authHtmlDoc, setAuthHtmlDoc] = useState<string | null>(null);
  const [authHtmlLoading, setAuthHtmlLoading] = useState(false);
  const [authHtmlError, setAuthHtmlError] = useState<string | null>(null);
  const [navViolation, setNavViolation] = useState(false);
  const iframeLoadCountRef = useRef(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const navigationRevokeTokenRef = useRef<string | null>(null);

  const isRelayTransport = Boolean(
    client && (
      client.getActiveTransport?.() === 'relay'
      || client.getActiveRoute?.()?.kind === 'relay'
    ),
  );
  const activeBearerToken = client?.getAuthToken?.();
  const panelFrameUrl = buildPluginPanelHtmlUrl(httpBaseUrl, panel.pluginId, panel.id);
  const isCrossOriginPanel = (() => {
    if (typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') {
      return false;
    }
    try {
      return new URL(panelFrameUrl, window.location.href).origin !== window.location.origin;
    } catch {
      return true;
    }
  })();
  const needsAuthenticatedHtmlFetch = Boolean(
    structured?.hasUiHtml && client && (
      isRelayTransport
      || Boolean(activeBearerToken)
      || isTauriDesktop()
      || isCrossOriginPanel
    ),
  );

  const hostGuard = useHostEpoch(client, qualifiedPanelId, () => {
    iframeLoadCountRef.current = 0;
    navigationRevokeTokenRef.current = null;
    setNavViolation(false);
    setAuthHtmlDoc(null);
    setAuthHtmlLoading(false);
    setAuthHtmlError(null);
  });

  useEffect(() => {
    if (!needsAuthenticatedHtmlFetch) {
      iframeLoadCountRef.current = 0;
      navigationRevokeTokenRef.current = null;
      setNavViolation(false);
    }
  }, [needsAuthenticatedHtmlFetch, panelFrameUrl]);

  useEffect(() => {
    if (!structured?.hasUiHtml || typeof window === 'undefined') return undefined;
    const onMessage = (ev: MessageEvent): void => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      if (ev.origin !== 'null') return;
      if (!isPlainRecord(ev.data)) return;
      const activeToken = navigationRevokeTokenRef.current;
      if (
        activeToken !== null
        && typeof ev.data['__gvMcpFrameUnloading'] === 'string'
        && ev.data['__gvMcpFrameUnloading'] === activeToken
      ) {
        navigationRevokeTokenRef.current = null;
        setNavViolation(true);
        setAuthHtmlDoc(null);
        setAuthHtmlError('Blocked unexpected plugin view iframe navigation.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [structured?.hasUiHtml]);

  useEffect(() => {
    if (!needsAuthenticatedHtmlFetch || !client) {
      iframeLoadCountRef.current = 0;
      navigationRevokeTokenRef.current = null;
      setNavViolation(false);
      setAuthHtmlDoc(null);
      setAuthHtmlLoading(false);
      setAuthHtmlError(null);
      return;
    }
    const req = hostGuard.capture();
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    iframeLoadCountRef.current = 0;
    navigationRevokeTokenRef.current = null;
    setNavViolation(false);
    setAuthHtmlLoading(true);
    setAuthHtmlError(null);

    const loadHtml = async (): Promise<void> => {
      try {
        const panelPath = buildPluginPanelHtmlUrl(undefined, panel.pluginId, panel.id);
        if (isRelayTransport) {
          const tunnel = client.getRelayTunnel?.();
          if (!tunnel || !tunnel.isConnected) {
            throw new Error('E2EE relay tunnel is not connected for plugin panel HTML.');
          }
          const resp = await tunnel.request({
            method: 'GET',
            path: panelPath,
            headers: activeBearerToken ? { authorization: `Bearer ${activeBearerToken}` } : {},
          });
          if (!hostGuard.isCurrent(req)) return;
          if (resp.status < 200 || resp.status >= 300) {
            throw new Error(`Plugin panel HTML returned HTTP ${resp.status}`);
          }
          if (resp.body.byteLength > MAX_SANDBOXED_HTML_BYTES) {
            throw new SandboxedHtmlTooLargeError(resp.body.byteLength, MAX_SANDBOXED_HTML_BYTES);
          }
          const rawHtml = new TextDecoder('utf-8', { fatal: false }).decode(resp.body);
          const revokeToken = createNavigationRevokeToken();
          const hardened = hardenSandboxedSrcDocHtml(rawHtml, {
            allowForms: false,
            allowInlineScripts: true,
            navigationRevokeToken: revokeToken,
          });
          navigationRevokeTokenRef.current = revokeToken;
          setAuthHtmlDoc(hardened);
          return;
        }
        const targetUrl = buildPluginPanelHtmlUrl(httpBaseUrl, panel.pluginId, panel.id);
        const resp = await fetch(targetUrl, {
          method: 'GET',
          headers: activeBearerToken ? { Authorization: `Bearer ${activeBearerToken}` } : {},
          ...(abort ? { signal: abort.signal } : {}),
        });
        if (!hostGuard.isCurrent(req)) return;
        if (!resp.ok) {
          throw new Error(`Plugin panel HTML returned HTTP ${resp.status}`);
        }
        const contentLenHeader = resp.headers?.get?.('content-length');
        if (contentLenHeader) {
          const declaredLen = Number.parseInt(contentLenHeader, 10);
          if (Number.isFinite(declaredLen) && declaredLen > MAX_SANDBOXED_HTML_BYTES) {
            throw new SandboxedHtmlTooLargeError(declaredLen, MAX_SANDBOXED_HTML_BYTES);
          }
        }
        const rawHtml = await resp.text();
        if (!hostGuard.isCurrent(req)) return;
        const revokeToken = createNavigationRevokeToken();
        const hardened = hardenSandboxedSrcDocHtml(rawHtml, {
          allowForms: false,
          allowInlineScripts: true,
          navigationRevokeToken: revokeToken,
        });
        navigationRevokeTokenRef.current = revokeToken;
        setAuthHtmlDoc(hardened);
      } catch (err) {
        if (!hostGuard.isCurrent(req) || abort?.signal.aborted) return;
        navigationRevokeTokenRef.current = null;
        setAuthHtmlDoc(null);
        setAuthHtmlError(err instanceof Error ? err.message : String(err));
      } finally {
        if (hostGuard.isCurrent(req)) setAuthHtmlLoading(false);
      }
    };

    void loadHtml();
    return () => {
      abort?.abort();
    };
  }, [activeBearerToken, client, hostGuard, httpBaseUrl, isRelayTransport, needsAuthenticatedHtmlFetch, panel.id, panel.pluginId]);

  useEffect(() => {
    if (structured?.form) {
      setFormValues(extractInitialFormValues(structured.form));
    } else {
      setFormValues({});
    }
  }, [formKey, structured?.form]);

  useEffect(() => {
    setOptimisticTabId(null);
    setLocalConfirmAction(null);
  }, [qualifiedPanelId, panel]);

  const activeTabId = useMemo(() => {
    if (!structured || structured.tabs.length === 0) return null;
    if (optimisticTabId && structured.tabs.some((t) => t.id === optimisticTabId)) {
      return optimisticTabId;
    }
    return structured.tabs.find((t) => t.active)?.id ?? structured.tabs[0]?.id ?? null;
  }, [optimisticTabId, structured]);

  const handleIframeLoad = (): void => {
    iframeLoadCountRef.current += 1;
    if (iframeLoadCountRef.current > 1) {
      navigationRevokeTokenRef.current = null;
      setNavViolation(true);
      if (needsAuthenticatedHtmlFetch) {
        setAuthHtmlDoc(null);
      }
      setAuthHtmlError('Blocked unexpected plugin view iframe navigation.');
    }
  };

  const triggerDangerAction = (req: PluginPanelDangerRequest): void => {
    if (onRequestDangerAction) {
      onRequestDangerAction(req);
    } else {
      setLocalConfirmAction(req);
    }
  };

  const hasAnyStructuredBody = Boolean(
    structured
    && (
      structured.text
      || structured.sections.length > 0
      || structured.metrics.length > 0
      || structured.table
      || structured.markdown
      || structured.progress.length > 0
      || structured.form
      || structured.tabs.length > 0
      || structured.hasUiHtml
    ),
  );

  return (
    <>
      <div
        className="gv-card"
        data-plugin-panel-id={qualifiedPanelId}
        data-plugin-panel-mode={structured ? 'structured' : 'text'}
      >
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <div>
            <strong>{panelTitle}</strong>
            {panel.description && (
              <div className="gv-muted" style={{ fontSize: 12 }}>{panel.description}</div>
            )}
          </div>
          <span className="gv-pill">{panel.pluginId}</span>
        </div>

        {structured ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {structured.tabs.length > 0 && (
              <div
                className="gv-row-wrap"
                role="tablist"
                aria-label={`${panelTitle} tabs`}
                data-plugin-panel-tabs={structured.tabs.length}
                style={{ gap: 6, borderBottom: '1px solid var(--line)', paddingBottom: 6 }}
              >
                {structured.tabs.map((tab) => {
                  const isSelected = activeTabId === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      data-plugin-panel-tab={tab.id}
                      className={`gv-btn ${isSelected ? 'gv-btn-accent' : 'gv-btn-ghost'}`}
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      disabled={invokingActionId !== null}
                      onClick={() => {
                        setOptimisticTabId(tab.id);
                        void onInvokeAction?.(qualifiedPanelId, tab.id, { tabId: tab.id });
                      }}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

            {structured.metrics.length > 0 && (
              <div
                className="gv-row-wrap"
                data-plugin-panel-metrics={structured.metrics.length}
                style={{ gap: 8 }}
              >
                {structured.metrics.map((metric, idx) => (
                  <div
                    key={`${metric.label}-${idx}`}
                    className={metricToneClass(metric.tone)}
                    data-plugin-metric-tone={metric.tone ?? 'default'}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px' }}
                  >
                    <span className="gv-muted" style={{ fontSize: 11 }}>{metric.label}</span>
                    <strong style={{ fontSize: 12 }}>{metric.value}</strong>
                  </div>
                ))}
              </div>
            )}

            {structured.progress.length > 0 && (
              <div
                data-plugin-panel-progress={structured.progress.length}
                style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
              >
                {structured.progress.map((item, idx) => {
                  const pct = Math.round((item.value / item.max) * 100);
                  return (
                    <div key={`${item.label}-${idx}`} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <div className="gv-row-between" style={{ fontSize: 12 }}>
                        <span>{item.label}</span>
                        <span className="gv-muted">{item.value} / {item.max} ({pct}%)</span>
                      </div>
                      <progress
                        value={item.value}
                        max={item.max}
                        aria-label={item.label}
                        style={{ width: '100%', height: 8 }}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            {structured.text && (
              <div
                className="gv-plugin-panel-text"
                style={{ fontSize: 12, whiteSpace: 'pre-wrap', lineHeight: 1.45 }}
              >
                {structured.text}
              </div>
            )}

            {structured.markdown && (
              <div data-plugin-panel-markdown="true" style={{ fontSize: 13 }}>
                <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Rendering markdown…</div>}>
                  <MarkdownMessage content={structured.markdown} />
                </Suspense>
              </div>
            )}

            {structured.table && (
              <div style={{ overflowX: 'auto' }} data-plugin-panel-table="true">
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr>
                      {structured.table.columns.map((col, ci) => (
                        <th
                          key={`col-${ci}`}
                          style={{
                            textAlign: 'left',
                            padding: '6px 8px',
                            borderBottom: '1px solid var(--line)',
                            fontWeight: 600,
                          }}
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {structured.table.rows.map((row, ri) => (
                      <tr key={`row-${ri}`}>
                        {row.map((cell, ci) => (
                          <td
                            key={`cell-${ri}-${ci}`}
                            style={{
                              padding: '5px 8px',
                              borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.06))',
                            }}
                          >
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {structured.sections.map((sec, idx) => (
              <div
                key={`${sec.heading ?? 'section'}-${idx}`}
                data-plugin-panel-section={idx}
                style={{
                  padding: 8,
                  borderRadius: 6,
                  background: 'var(--bg-subtle, rgba(255,255,255,0.03))',
                  border: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                {sec.heading && <strong style={{ fontSize: 12 }}>{sec.heading}</strong>}
                {sec.body && (
                  <pre
                    className="gv-code"
                    style={{ maxHeight: 240, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap', margin: 0 }}
                  >
                    {sec.body}
                  </pre>
                )}
              </div>
            ))}

            {structured.form && (
              <form
                data-plugin-panel-form={structured.form.actionId}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: 10,
                  borderRadius: 8,
                  border: '1px solid var(--line)',
                }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!structured.form || invokingActionId !== null) return;
                  void onInvokeAction?.(qualifiedPanelId, structured.form.actionId, { ...formValues });
                }}
              >
                {structured.form.fields.map((field) => {
                  const inputId = `gv-pf-${qualifiedPanelId}-${field.name}`;
                  if (field.kind === 'toggle') {
                    const checked = Boolean(formValues[field.name]);
                    return (
                      <label
                        key={field.name}
                        htmlFor={inputId}
                        className="gv-row-between"
                        style={{ fontSize: 12, cursor: 'pointer' }}
                      >
                        <span>{field.label}</span>
                        <input
                          id={inputId}
                          type="checkbox"
                          role="switch"
                          name={field.name}
                          checked={checked}
                          disabled={invokingActionId !== null}
                          onChange={(e) =>
                            setFormValues((prev) => ({ ...prev, [field.name]: e.target.checked }))
                          }
                        />
                      </label>
                    );
                  }
                  if (field.kind === 'select') {
                    const val = typeof formValues[field.name] === 'string' ? String(formValues[field.name]) : '';
                    return (
                      <label key={field.name} htmlFor={inputId} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                        <span>{field.label}</span>
                        <select
                          id={inputId}
                          name={field.name}
                          className="gv-select"
                          value={val}
                          disabled={invokingActionId !== null}
                          onChange={(e) =>
                            setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                          }
                        >
                          {(field.options ?? []).map((opt) => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  const val = typeof formValues[field.name] === 'string' ? String(formValues[field.name]) : '';
                  return (
                    <label key={field.name} htmlFor={inputId} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                      <span>{field.label}</span>
                      <input
                        id={inputId}
                        type="text"
                        name={field.name}
                        className="gv-input"
                        placeholder={field.placeholder ?? ''}
                        value={val}
                        disabled={invokingActionId !== null}
                        onChange={(e) =>
                          setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                        }
                      />
                    </label>
                  );
                })}
                <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
                  <button
                    type="submit"
                    className="gv-btn gv-btn-accent"
                    disabled={invokingActionId !== null}
                  >
                    {invokingActionId === structured.form.actionId
                      ? `${structured.form.submitLabel ?? 'Submit'}…`
                      : (structured.form.submitLabel ?? 'Submit')}
                  </button>
                </div>
              </form>
            )}

            {structured.hasUiHtml && (
              needsAuthenticatedHtmlFetch ? (
                authHtmlLoading ? (
                  <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
                    Loading authenticated plugin view…
                  </div>
                ) : (authHtmlError || navViolation) ? (
                  <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                    {authHtmlError ?? 'Blocked unexpected plugin view iframe navigation.'}
                  </div>
                ) : authHtmlDoc !== null ? (
                  <iframe
                    ref={iframeRef}
                    title={`${panelTitle} (sandboxed plugin view)`}
                    data-plugin-panel-iframe={qualifiedPanelId}
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    srcDoc={authHtmlDoc}
                    onLoad={handleIframeLoad}
                    style={{
                      width: '100%',
                      minHeight: 280,
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      background: 'var(--bg-2)',
                    }}
                  />
                ) : null
              ) : navViolation ? (
                <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                  Blocked unexpected plugin view iframe navigation.
                </div>
              ) : (
                <iframe
                  ref={iframeRef}
                  title={`${panelTitle} (sandboxed plugin view)`}
                  data-plugin-panel-iframe={qualifiedPanelId}
                  sandbox="allow-scripts"
                  referrerPolicy="no-referrer"
                  src={panelFrameUrl}
                  onLoad={handleIframeLoad}
                  style={{
                    width: '100%',
                    minHeight: 280,
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    background: 'var(--bg-2)',
                  }}
                />
              )
            )}

            {!hasAnyStructuredBody && fallbackContent && (
              <pre className="gv-code" style={{ maxHeight: 420, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap' }}>
                {fallbackContent}
              </pre>
            )}

            {structured.actions.length > 0 && (
              <div
                className="gv-row-wrap"
                data-plugin-panel-actions={structured.actions.length}
                style={{ gap: 6, paddingTop: 4 }}
              >
                {structured.actions.map((act) => {
                  const isDanger = act.style === 'danger' || act.style === 'destructive';
                  const btnClass = act.style === 'primary' || act.style === 'accent'
                    ? 'gv-btn gv-btn-accent'
                    : isDanger
                      ? 'gv-btn gv-btn-danger'
                      : 'gv-btn';
                  const busy = invokingActionId === act.id;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      className={btnClass}
                      data-plugin-panel-action={act.id}
                      disabled={invokingActionId !== null}
                      onClick={() => {
                        if (isDanger) {
                          triggerDangerAction({
                            panelId: qualifiedPanelId,
                            actionId: act.id,
                            label: act.label,
                          });
                        } else {
                          void onInvokeAction?.(qualifiedPanelId, act.id);
                        }
                      }}
                    >
                      {busy ? `${act.label}…` : act.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <pre className="gv-code" style={{ maxHeight: 420, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap' }}>
            {fallbackContent}
          </pre>
        )}
      </div>

      {localConfirmAction !== null && (
        <ConfirmDialog
          open
          title="Run Destructive Plugin Action?"
          message={`Execute destructive plugin action "${localConfirmAction.label}" in panel "${localConfirmAction.panelId}"?`}
          confirmLabel={localConfirmAction.label}
          danger
          onCancel={() => setLocalConfirmAction(null)}
          onConfirm={() => {
            const target = localConfirmAction;
            setLocalConfirmAction(null);
            if (target) void onInvokeAction?.(target.panelId, target.actionId);
          }}
        />
      )}
    </>
  );
}
