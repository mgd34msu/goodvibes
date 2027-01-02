import { Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { fromService, NotReachedError, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { PanelTablePart } from '@goodvibes/contracts/panel-table';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { lazy } from '../lib/lazy-part.ts';
import { makePageSafe } from '../lib/safe-page.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { panelInPlace, panelKeyOf, type PluginPanelPlace, type PluginPanels } from '../lib/use-plugin-panels.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { PageFrame } from './PageFrame.tsx';
import { PanelTable } from './PanelTable.tsx';
import { Tab } from './Tab.tsx';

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
  readonly table?: PanelTablePart | undefined;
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
  /** Of the plugin's style sheet, which its pages come without then. */
  readonly styleSheetVersion?: string | undefined;
  /** The project it was made for. */
  readonly worksIn?: string | undefined;
}

export interface NormalizedStructuredPluginPanel {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections: readonly PluginPanelSection[];
  readonly actions: readonly PluginPanelAction[];
  readonly metrics: readonly PluginPanelMetric[];
  readonly table?: PanelTablePart | undefined;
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

/** Why the service refused it, in its own words. */
function refusal(status: number, body: string): Error {
  let why = `GoodVibes answered with error ${status}.`;
  try {
    const said: unknown = JSON.parse(body);
    if (typeof said === 'object' && said !== null && 'message' in said && typeof said.message === 'string') why = said.message;
  } catch {
    // Not from the service itself.
  }
  return new Error(`The page could not be loaded: ${why}`);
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

  // The service has made texts of all of it. The rows are taken as they are, so that the ones drawn already are left alone.
  const table = Array.isArray(candidate.table?.columns) && candidate.table.columns.length > 0 && Array.isArray(candidate.table.rows)
    ? candidate.table
    : undefined;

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
  if (tone === 'bad') return 'gv-pill gv-pill-danger';
  return 'gv-pill';
}

export interface PluginPanelDangerRequest {
  readonly panelId: string;
  readonly actionId: string;
  readonly label: string;
}

export interface PluginPanelRendererProps {
  readonly panel: RenderedPluginPanel;
  readonly place?: PluginPanelPlace | undefined;
  readonly client?: GoodVibesClient | null | undefined;
  readonly httpBaseUrl?: string | undefined;
  /** Another number: the user asked for the panel to be made again, so its own page starts anew too. */
  readonly remade?: number | undefined;
  readonly invokingActionId?: string | null | undefined;
  /** Whether it was done, when that is known. */
  readonly onInvokeAction?: ((panelId: string, actionId: string, payload?: unknown) => Promise<boolean>) | undefined;
  readonly onRequestDangerAction?: ((req: PluginPanelDangerRequest) => void) | undefined;
  /** Reads on in a long table. */
  readonly onMoreRows?: (() => void) | undefined;
}

/** The open panel. Those that were open before it stay behind it, with what is typed there. */
export function OpenedPluginPanels({ plugins, client, onRequestDangerAction }: {
  readonly plugins: PluginPanels;
  readonly client: GoodVibesClient | null;
  readonly onRequestDangerAction: (req: PluginPanelDangerRequest) => void;
}) {
  const { place, panels, openKey, panel, remade, runningActionId, invoke, loadMoreRows } = plugins;
  const shown = panelInPlace(place, openKey);
  /** Each with the key it has in every project. */
  const opened = useRef(new Map<string, string>());
  if (panel) opened.current.set(shown, openKey);
  const route = client?.getActiveRoute?.();
  return [...opened.current].filter(([id, key]) => id === shown || !panels || panels.some((one) => panelKeyOf(one) === key)).map(([id, key]) => (
    <Tab key={id} id={id} title={panels?.find((one) => panelKeyOf(one) === key)?.title} shown={panel && shown}>
      {panel && (
        <PluginPanelRenderer
          panel={panel}
          place={place}
          remade={remade}
          client={client}
          httpBaseUrl={normalizeHttpBaseUrl(route?.httpBaseUrl ?? route?.url ?? '') || undefined}
          invokingActionId={runningActionId}
          onInvokeAction={invoke}
          onRequestDangerAction={onRequestDangerAction}
          onMoreRows={loadMoreRows}
        />
      )}
    </Tab>
  ));
}

export function PluginPanelRenderer(props: PluginPanelRendererProps) {
  const {
    panel,
    place,
    client = null,
    httpBaseUrl,
    remade = 0,
    invokingActionId = null,
    onInvokeAction,
    onRequestDangerAction,
    onMoreRows,
  } = props;

  const structured = useMemo(() => extractStructuredPluginPanel(panel), [panel]);
  const qualifiedPanelId = `${panel.pluginId}:${panel.id}`;
  /** The same panel can be on the page of plugins and in the side panel. */
  const formId = useId();
  const panelTitle = structured?.title ?? panel.title;
  const fallbackContent = typeof panel.content === 'string' ? panel.content : '';

  const formKey = useMemo(() => {
    if (!structured?.form) return '';
    return `${qualifiedPanelId}:${structured.form.actionId}:${structured.form.fields.map((f) => `${f.name}=${f.kind}`).join('|')}`;
  }, [qualifiedPanelId, structured?.form]);

  /** Only what the user changed. The other fields say what the plugin gives them now. */
  const [typedValues, setTypedValues] = useTypedPlace<Record<string, string | boolean>>(`typed.plugin ${place ? panelInPlace(place, qualifiedPanelId) : qualifiedPanelId}`, {}, (typed) => (
    Object.fromEntries((structured?.form?.fields ?? []).flatMap(({ name, kind }) => {
      const value = typed[name];
      return value === undefined || (kind !== 'toggle' && kind !== 'select') ? [] : [[name, value]];
    }))
  ));
  const formValues = { ...(structured?.form ? extractInitialFormValues(structured.form) : {}), ...typedValues };
  const [optimisticTabId, setOptimisticTabId] = useState<string | null>(null);
  const [localConfirmAction, setLocalConfirmAction] = useState<PluginPanelDangerRequest | null>(null);
  const [authHtmlDoc, setAuthHtmlDoc] = useState<string | null>(null);
  const [authHtmlLoading, setAuthHtmlLoading] = useState(false);
  const [authHtmlError, setAuthHtmlError] = useState<string | null>(null);
  /** The page in the frame as the plugin gave it. The same one again leaves the frame alone, with what is typed there. */
  const shownHtml = useRef<{ readonly raw: string; readonly styleSheet: string | undefined; readonly remade: number } | null>(null);
  /** The style sheet it was fetched with, for the next page of the same plugin. */
  const keptSheet = useRef<{ readonly address: string; readonly text: string } | null>(null);

  /** Another chat in the same folder has the same page. */
  const latestPlace = useRef(place);
  latestPlace.current = place;

  const isRelayTransport = Boolean(
    client && (
      client.getActiveTransport?.() === 'relay'
      || client.getActiveRoute?.()?.kind === 'relay'
    ),
  );
  const activeBearerToken = client?.getAuthToken?.();
  const hasUiHtml = Boolean(structured?.hasUiHtml);

  const hostGuard = useHostEpoch(client, qualifiedPanelId, () => {
    shownHtml.current = null;
    setAuthHtmlDoc(null);
    setAuthHtmlLoading(false);
    setAuthHtmlError(null);
  });

  useEffect(() => {
    if (!hasUiHtml || !client) {
      shownHtml.current = null;
      setAuthHtmlDoc(null);
      setAuthHtmlLoading(false);
      setAuthHtmlError(null);
      return;
    }
    const req = hostGuard.capture();
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    setAuthHtmlLoading(true);
    setAuthHtmlError(null);

    const fetchText = async (address: string): Promise<string> => {
      const tunnel = isRelayTransport ? client.getRelayTunnel?.() : undefined;
      if (isRelayTransport && !tunnel?.isConnected) throw new NotReachedError();
      const init: RequestInit = {
        method: 'GET',
        headers: activeBearerToken ? { Authorization: `Bearer ${activeBearerToken}` } : {},
        ...(abort ? { signal: abort.signal } : {}),
      };
      const resp = await fromService(tunnel ? tunnel.fetch(address, init) : fetch(address, init), abort?.signal);
      const text = await fromService(resp.text(), abort?.signal);
      if (!resp.ok) throw refusal(resp.status, text);
      return text;
    };

    const isWanted = (): boolean => hostGuard.isCurrent(req) && !abort?.signal.aborted;

    const loadHtml = async (): Promise<void> => {
      try {
        const address = buildPluginPanelHtmlUrl(isRelayTransport ? undefined : httpBaseUrl, panel.pluginId, panel.id);
        const { styleSheetVersion } = panel;
        const sheetAddress = styleSheetVersion === undefined
          ? undefined
          : `${address}?part=style-sheet&version=${encodeURIComponent(styleSheetVersion)}`;
        const fetchSheet = async (from: string): Promise<string> => (keptSheet.current?.address === from ? keptSheet.current.text : fetchText(from));
        const { sessionId, projectId } = latestPlace.current ?? {};
        const ofPage = new URLSearchParams({
          ...(sheetAddress === undefined ? {} : { part: 'page' }),
          ...(sessionId === undefined ? {} : { session: sessionId }),
          ...(projectId === undefined ? {} : { project: projectId }),
        });
        const [rawHtml, styleSheet] = await Promise.all([
          fetchText(`${address}?${ofPage}`),
          sheetAddress === undefined ? undefined : fetchSheet(sheetAddress),
        ]);
        if (!isWanted()) return;
        keptSheet.current = sheetAddress === undefined || styleSheet === undefined ? null : { address: sheetAddress, text: styleSheet };
        const shown = shownHtml.current;
        if (shown?.raw === rawHtml && shown.styleSheet === styleSheet && shown.remade === remade) return;
        const doc = await makePageSafe(rawHtml, {
          allowInlineScripts: true,
          navigationRevokeToken: createNavigationRevokeToken(),
          styleSheet,
        }, abort?.signal);
        if (!isWanted()) return;
        shownHtml.current = { raw: rawHtml, styleSheet, remade };
        setAuthHtmlDoc(doc);
      } catch (err) {
        if (isWanted()) setAuthHtmlError(err instanceof Error ? err.message : String(err));
      } finally {
        if (isWanted()) setAuthHtmlLoading(false);
      }
    };

    void loadHtml();
    return () => {
      abort?.abort();
    };
  }, [activeBearerToken, client, hasUiHtml, hostGuard, httpBaseUrl, isRelayTransport, panel, remade]);

  // The same form again keeps what was typed into it.
  useOnChange([formKey], () => setTypedValues({}));

  useEffect(() => {
    // Which tab is open is up to the plugin when it says so, else to the user.
    if (structured?.tabs.some((tab) => tab.active)) setOptimisticTabId(null);
  }, [structured]);

  useEffect(() => {
    setLocalConfirmAction(null);
  }, [qualifiedPanelId]);

  const activeTabId = useMemo(() => {
    if (!structured || structured.tabs.length === 0) return null;
    if (optimisticTabId && structured.tabs.some((t) => t.id === optimisticTabId)) {
      return optimisticTabId;
    }
    return structured.tabs.find((t) => t.active)?.id ?? structured.tabs[0]?.id ?? null;
  }, [optimisticTabId, structured]);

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
            {panel.worksIn && <div className="gv-muted" style={{ fontSize: 12 }}>Works in {panel.worksIn}</div>}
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
                <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Loading…</div>}>
                  <MarkdownMessage content={structured.markdown} />
                </Suspense>
              </div>
            )}

            {structured.table && <PanelTable table={structured.table} onMoreRows={onMoreRows} />}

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
                  const sent = typedValues;
                  void onInvokeAction?.(qualifiedPanelId, structured.form.actionId, formValues).then((isDone) => {
                    // What was typed since then stays.
                    if (isDone) setTypedValues((now) => Object.fromEntries(Object.entries(now).filter(([name, value]) => sent[name] !== value)));
                  });
                }}
              >
                {structured.form.fields.map((field) => {
                  const inputId = `${formId}-${field.name}`;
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
                            setTypedValues((prev) => ({ ...prev, [field.name]: e.target.checked }))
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
                            setTypedValues((prev) => ({ ...prev, [field.name]: e.target.value }))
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
                          setTypedValues((prev) => ({ ...prev, [field.name]: e.target.value }))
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

            {structured.hasUiHtml && authHtmlError && (
              <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                {authHtmlError}
              </div>
            )}
            {structured.hasUiHtml && (
              authHtmlLoading && authHtmlDoc === null ? (
                <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
                  Loading the page…
                </div>
              ) : authHtmlDoc !== null ? (
                <PageFrame
                  title={panelTitle}
                  panelId={qualifiedPanelId}
                  html={authHtmlDoc}
                  onLeft={() => {
                    shownHtml.current = null;
                    setAuthHtmlDoc(null);
                    setAuthHtmlError('The page tried to go to another address, so it is closed. Plugins can only show pages of their own here.');
                  }}
                  style={{
                    width: '100%',
                    minHeight: 280,
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    background: 'var(--bg-2)',
                  }}
                />
              ) : null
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
          title={`${localConfirmAction.label}?`}
          message="The plugin says that this may delete or change something for good."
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
