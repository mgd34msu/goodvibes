import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GoodVibesClient,
  createInitialClientState,
  inferRouteKindFromUrl,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { AppSidebar } from '../app/AppSidebar.tsx';
import { AppTopbar } from '../app/AppTopbar.tsx';
import { executeAppSlashCommand } from '../app/commands-and-palette.ts';
import { readHashDestination } from '../app/routes-and-cluster.ts';
import { performSignOutReset } from '../app/signout-reset.ts';
import {
  BUILTIN_SLASH_SUGGESTIONS,
  mergeSlashSuggestions,
  normalizePluginSlashSuggestions,
} from '../lib/plugin-slash-commands.ts';
import {
  PLUGIN_UI_STATE_KEY_PREFIX,
  applyPluginStatusUpdate,
  applyPluginWidgetUpdate,
  clearPluginUiState,
  loadPluginUiState,
  parsePluginNotifyEvent,
  pluginUiStateStorageKey,
  savePluginUiState,
} from '../lib/plugin-ui-state.ts';
import { parsePluginPageDeepLink } from '../lib/work-deeplink.ts';
import { PluginPageView } from './PluginPageView.tsx';
import {
  PluginPanelRenderer,
  buildPluginPanelHtmlUrl,
  extractStructuredPluginPanel,
  type RenderedPluginPanel,
} from './PluginPanelRenderer.tsx';
import { PluginsManagerTab } from './PluginsManagerTab.tsx';
import { SETTINGS_SECTION_META } from './settings-sections.ts';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM harness (no double-casts, no clock sleeps)
// ---------------------------------------------------------------------------

interface ListenerRecord {
  readonly fn: (ev: MiniEvent) => void;
  readonly capture: boolean;
}

class MiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly origin: string;
  readonly source: unknown;
  readonly data: unknown;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; origin?: string; source?: unknown; data?: unknown },
  ) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
    this.origin = init?.origin ?? '';
    this.source = init?.source ?? null;
    this.data = init?.data;
  }

  preventDefault(): void { this.defaultPrevented = true; }
  stopPropagation(): void { this.propagationStopped = true; }
  stopImmediatePropagation(): void {
    this.propagationStopped = true;
    this.immediatePropagationStopped = true;
  }
}

class MiniStorage {
  private readonly store = new Map<string, string>();
  get length(): number { return this.store.size; }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }
  getItem(key: string): string | null { return this.store.get(key) ?? null; }
  setItem(key: string, value: string): void { this.store.set(key, String(value)); }
  removeItem(key: string): void { this.store.delete(key); }
  clear(): void { this.store.clear(); }
}

class MiniNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  ownerDocument: MiniDocument | null;
  nodeValue: string | null = null;
  private readonly listeners = new Map<string, ListenerRecord[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes.length = 0;
    if (v && this.ownerDocument) this.appendChild(new MiniText(v, this.ownerDocument));
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.childNodes.some((c) => c.contains(other));
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.findIndex((r) => r.fn === fn && r.capture === capture);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this;
    ev.currentTarget = this;
    const arr = [...(this.listeners.get(ev.type) ?? [])];
    for (const r of arr) {
      r.fn(ev);
      if (ev.immediatePropagationStopped) break;
    }
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(3, '#text', doc);
    this.nodeValue = data;
  }
  get data(): string { return this.nodeValue ?? ''; }
  set data(v: string) { this.nodeValue = v; }
}

class MiniComment extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(8, '#comment', doc);
    this.nodeValue = data;
  }
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  value = '';
  checked = false;
  disabled = false;
  selected = false;
  defaultSelected = false;
  tabIndex = -1;
  referrerPolicy = '';
  contentWindow: unknown = null;

  constructor(tag: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }

  get options(): MiniElement[] {
    return this.querySelectorAll('option');
  }
  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', v); }
  get id(): string { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.attrs.set('id', v); }
  get type(): string { return this.attrs.get('type') ?? ''; }
  set type(v: string) { this.attrs.set('type', v); }
  get name(): string { return this.attrs.get('name') ?? ''; }
  set name(v: string) { this.attrs.set('name', v); }
  get srcdoc(): string { return this.attrs.get('srcdoc') ?? ''; }
  set srcdoc(v: string) { this.attrs.set('srcdoc', String(v)); }

  setAttribute(k: string, v: string): void {
    const lk = k.toLowerCase();
    this.attrs.set(lk, String(v));
    if (lk === 'value') this.value = String(v);
    if (lk === 'disabled') this.disabled = true;
    if (lk === 'checked') this.checked = true;
  }
  removeAttribute(k: string): void {
    const lk = k.toLowerCase();
    this.attrs.delete(lk);
    if (lk === 'disabled') this.disabled = false;
    if (lk === 'checked') this.checked = false;
  }
  getAttribute(k: string): string | null { return this.attrs.get(k.toLowerCase()) ?? null; }
  hasAttribute(k: string): boolean { return this.attrs.has(k.toLowerCase()); }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector.trim());
    const walk = (n: MiniNode): void => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (attrMatch) {
            const attrName = attrMatch[1]!;
            const attrVal = attrMatch[2];
            if (attrVal !== undefined ? c.getAttribute(attrName) === attrVal : c.hasAttribute(attrName)) {
              out.push(c);
            }
          } else if (c.tagName.toLowerCase() === selector.toLowerCase()) {
            out.push(c);
          }
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  activeElement: MiniElement | null;
  defaultView: MiniWindow | null = null;

  constructor() {
    super(9, '#document', null);
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tag: string): MiniElement { return new MiniElement(tag, this); }
  createElementNS(ns: string, tag: string): MiniElement { return new MiniElement(tag, this, ns); }
  createTextNode(data: string): MiniText { return new MiniText(data, this); }
  createComment(data: string): MiniComment { return new MiniComment(data, this); }
  querySelector(selector: string): MiniElement | null { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector: string): MiniElement[] { return this.documentElement.querySelectorAll(selector); }
  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelectorAll(`[id="${id}"]`)[0] ?? null;
  }
}

class MiniWindow {
  readonly document: MiniDocument;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly Node = MiniNode;
  readonly Event = MiniEvent;
  readonly sessionStorage = new MiniStorage();
  readonly localStorage = new MiniStorage();
  readonly location = { hash: '', origin: 'http://127.0.0.1:4878', pathname: '/', search: '', href: 'http://127.0.0.1:4878/' };
  readonly innerWidth = 1280;
  readonly innerHeight = 800;
  private readonly listeners = new Map<string, ListenerRecord[]>();

  constructor() {
    this.document = new MiniDocument();
    this.document.defaultView = this;
  }

  addEventListener(type: string, fn: (ev: MiniEvent) => void, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.findIndex((r) => r.fn === fn && r.capture === capture);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    const arr = [...(this.listeners.get(ev.type) ?? [])];
    for (const r of arr) r.fn(ev);
    return !ev.defaultPrevented;
  }
}

function toDomContainer(el: unknown): Element {
  return el as Element;
}

function getReactProps(el: MiniElement): Record<string, unknown> {
  const hit = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  if (!hit || typeof hit[1] !== 'object' || hit[1] === null) return {};
  return hit[1] as Record<string, unknown>;
}

function clickElement(el: MiniElement): void {
  const onClick = getReactProps(el)['onClick'];
  if (typeof onClick === 'function') {
    onClick({
      preventDefault() {},
      stopPropagation() {},
      target: el,
      currentTarget: el,
    });
  }
}

function changeInput(el: MiniElement, value: string): void {
  el.value = value;
  const onChange = getReactProps(el)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: el, currentTarget: el });
  }
}

function toggleCheckbox(el: MiniElement, checked: boolean): void {
  el.checked = checked;
  const onChange = getReactProps(el)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: el, currentTarget: el });
  }
}

function submitForm(formEl: MiniElement): void {
  const onSubmit = getReactProps(formEl)['onSubmit'];
  if (typeof onSubmit === 'function') {
    onSubmit({
      preventDefault() {},
      stopPropagation() {},
      target: formEl,
      currentTarget: formEl,
    });
  }
}

const origWindow = (globalThis as Record<string, unknown>)['window'];
const origDocument = (globalThis as Record<string, unknown>)['document'];
const origHTMLElement = (globalThis as Record<string, unknown>)['HTMLElement'];
const origNode = (globalThis as Record<string, unknown>)['Node'];
const origActEnv = (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'];

function installMiniDom(): { readonly win: MiniWindow; readonly rootEl: MiniElement } {
  const win = new MiniWindow();
  const rootEl = win.document.createElement('div');
  win.document.body.appendChild(rootEl);
  (globalThis as Record<string, unknown>)['window'] = win;
  (globalThis as Record<string, unknown>)['document'] = win.document;
  (globalThis as Record<string, unknown>)['HTMLElement'] = win.HTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = win.Node;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
  return { win, rootEl };
}

afterEach(() => {
  (globalThis as Record<string, unknown>)['window'] = origWindow;
  (globalThis as Record<string, unknown>)['document'] = origDocument;
  (globalThis as Record<string, unknown>)['HTMLElement'] = origHTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = origNode;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = origActEnv;
});

// ---------------------------------------------------------------------------
// Strongly typed GoodVibesClient test double (ZERO `as unknown as` casts)
// ---------------------------------------------------------------------------

type EventCallback = Parameters<GoodVibesClient['subscribeEvents']>[0];

class StubPluginClient extends GoodVibesClient {
  readonly calls: Array<{ readonly method: string; readonly params: Record<string, unknown> | undefined }> = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly subs = new Set<EventCallback>();
  private readonly route: ClientRoute;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
    httpBaseUrl = 'http://127.0.0.1:4878',
  ) {
    super({ wsUrl: `${httpBaseUrl.replace(/^http/, 'ws')}/ws` });
    this.handlers = handlers;
    const wsUrl = `${httpBaseUrl.replace(/^http/, 'ws')}/ws`;
    this.route = { id: 'primary', kind: inferRouteKindFromUrl(wsUrl), url: wsUrl, httpBaseUrl, primary: true };
  }

  override getActiveRoute(): ClientRoute {
    return this.route;
  }

  override async call<TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult> {
    this.calls.push({ method, params });
    const fn = this.handlers[method];
    if (!fn) {
      throw new Error(`Unexpected RPC method: ${method}`);
    }
    return (await fn(params)) as TResult;
  }

  override subscribeEvents(listener: EventCallback): () => void {
    this.subs.add(listener);
    return () => {
      this.subs.delete(listener);
    };
  }

  emitCustomEvent(event: Record<string, unknown>): void {
    const envelope = {
      seq: 1,
      ts: Date.now(),
      event,
    } as Parameters<EventCallback>[0];
    for (const fn of this.subs) {
      fn(envelope);
    }
  }
}

function makeConnectedState(): ClientRuntimeState {
  return {
    ...createInitialClientState(),
    connection: 'connected',
  };
}

// ---------------------------------------------------------------------------
// 1. Declarative Plugin Panel Renderer + Opaque-Origin Iframe + XSS Safety
// ---------------------------------------------------------------------------

describe('PluginPanelRenderer declarative widgets, opaque-origin iframe & XSS safety', () => {
  test('renders all declarative widgets (metrics, table, markdown, progress, form, tabs, sections, actions) and opaque-origin sandboxed iframe with NO allow-same-origin', () => {
    const richPanel: RenderedPluginPanel = {
      pluginId: 'ops-suite',
      id: 'dashboard',
      title: 'Ops Dashboard',
      description: 'Live telemetry overview',
      hasUiHtml: true,
      structured: {
        title: 'Ops Dashboard',
        text: 'Cluster nominal',
        tabs: [
          { id: 'overview', label: 'Overview', active: true },
          { id: 'alerts', label: 'Alerts' },
        ],
        metrics: [
          { label: 'Uptime', value: '99.98%', tone: 'good' },
          { label: 'Queue', value: '42', tone: 'warn' },
          { label: 'Errors', value: '3', tone: 'bad' },
          { label: 'Region', value: 'us-east', tone: 'default' },
        ],
        progress: [
          { label: 'Index Sync', value: 150, max: 100 },
          { label: 'Cache Warmup', value: 25, max: 50 },
        ],
        table: {
          columns: ['Service', 'Status'],
          rows: [
            ['api-gateway', 'healthy'],
            ['worker-pool', 'degraded'],
          ],
        },
        markdown: '**Summary**: all workers reported',
        sections: [{ heading: 'Notes', body: 'Line 1\nLine 2' }],
        form: {
          actionId: 'save-config',
          submitLabel: 'Apply Config',
          fields: [
            { name: 'env', label: 'Environment', kind: 'select', options: ['prod', 'staging'], defaultValue: 'prod' },
            { name: 'note', label: 'Note', kind: 'text', placeholder: 'Enter note', defaultValue: 'initial' },
            { name: 'enabled', label: 'Auto-heal', kind: 'toggle', defaultValue: true },
          ],
        },
        actions: [
          { id: 'refresh', label: 'Refresh Now', style: 'primary' },
          { id: 'purge', label: 'Purge Cache', style: 'danger' },
        ],
        uiHtml: '<section><script>window.pwned=1</script><h1>Custom Frame</h1></section>',
      },
    };

    const html = renderToStaticMarkup(
      <PluginPanelRenderer
        panel={richPanel}
        httpBaseUrl="http://127.0.0.1:4878"
      />,
    );

    // Structured widgets present
    expect(html).toContain('data-plugin-panel-id="ops-suite:dashboard"');
    expect(html).toContain('data-plugin-panel-mode="structured"');
    expect(html).toContain('data-plugin-panel-tabs="2"');
    expect(html).toContain('data-plugin-panel-tab="overview"');
    expect(html).toContain('data-plugin-panel-tab="alerts"');
    expect(html).toContain('data-plugin-panel-metrics="4"');
    expect(html).toContain('data-plugin-metric-tone="good"');
    expect(html).toContain('data-plugin-metric-tone="warn"');
    expect(html).toContain('data-plugin-metric-tone="bad"');
    expect(html).toContain('data-plugin-metric-tone="default"');
    expect(html).toContain('data-plugin-panel-progress="2"');
    expect(html).toContain('<progress value="100" max="100" aria-label="Index Sync"');
    expect(html).toContain('data-plugin-panel-table="true"');
    expect(html).toContain('>Service</th>');
    expect(html).toContain('>api-gateway</td>');
    expect(html).toContain('data-plugin-panel-markdown="true"');
    expect(html).toContain('data-plugin-panel-form="save-config"');
    expect(html).toContain('Apply Config');
    expect(html).toContain('data-plugin-panel-actions="2"');

    // Opaque-origin sandboxed iframe: strictly `allow-scripts`, NEVER `allow-forms`, `allow-same-origin`, `allow-top-navigation`, `allow-popups`, or raw `uiHtml`!
    expect(html).toContain('data-plugin-panel-iframe="ops-suite:dashboard"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-forms');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('allow-top-navigation');
    expect(html).not.toContain('allow-popups');
    expect(html).toContain('src="http://127.0.0.1:4878/api/plugins/panel-html/ops-suite/dashboard"');
    expect(html).not.toContain('srcdoc=');
    expect(html).not.toContain('window.pwned');
    expect(html).not.toContain('Custom Frame');

    // Static source check: ZERO dangerouslySetInnerHTML in PluginPanelRenderer.tsx
    const rendererSrc = readFileSync(resolve(import.meta.dir, 'PluginPanelRenderer.tsx'), 'utf8');
    expect(rendererSrc).not.toContain('dangerouslySetInnerHTML');
  });

  test('srcDoc plugin view locks sandbox strictly to allow-scripts, injects strict meta CSP, and immediately revokes frame on pagehide/beforeunload beacon', async () => {
    const { rootEl, win } = installMiniDom();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => new Response('<div>Plugin HTML</div>', { status: 200 }),
      { preconnect: () => {} },
    );

    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4878/ws',
      token: 'gv_test_panel_token',
    });
    try {
      const panel: RenderedPluginPanel = {
        pluginId: 'limited-plug',
        id: 'view',
        title: 'Limited View',
        hasUiHtml: true,
      };
      const root = createRoot(toDomContainer(rootEl));
      await act(async () => {
        root.render(
          <PluginPanelRenderer
            panel={panel}
            client={client}
            httpBaseUrl="http://127.0.0.1:4878"
          />,
        );
        await flushMicrotasks();
      });

      const iframe = rootEl.querySelector('iframe');
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
      expect(iframe?.srcdoc).toContain('<meta http-equiv="Content-Security-Policy"');
      expect(iframe?.srcdoc).toContain("form-action 'none'");
      expect(iframe?.srcdoc).toContain("connect-src 'none'");
      expect(iframe?.srcdoc).toContain("frame-src 'none'");
      expect(iframe?.srcdoc).toContain("base-uri 'none'");
      expect(iframe?.srcdoc).toContain('img-src data:');

      const tokenMatch = /__gvMcpFrameUnloading:"([0-9a-f]{64})"/.exec(iframe?.srcdoc ?? '');
      expect(tokenMatch?.[1]).toBeTruthy();
      const activeToken = tokenMatch![1]!;
      const fakeFrameWin = { postMessage: () => {} };
      iframe!.contentWindow = fakeFrameWin;

      // Spoofed token does not tear down the frame
      await act(async () => {
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeFrameWin,
          data: { __gvMcpFrameUnloading: 'wrong-token' },
        }));
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).not.toBeNull();

      // Authentic capture-phase unload beacon immediately tears down iframe before navigation completes
      await act(async () => {
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeFrameWin,
          data: { __gvMcpFrameUnloading: activeToken },
        }));
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('Blocked unexpected plugin view iframe navigation');

      await act(async () => { root.unmount(); });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test('escapes XSS payloads safely across all declarative fields and rejects non-HTTP iframe base URLs', () => {
    const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const panel: RenderedPluginPanel = {
      pluginId: 'evil-plugin',
      id: 'xss-panel',
      title: xss,
      structured: {
        title: xss,
        text: xss,
        metrics: [{ label: xss, value: xss, tone: 'bad' }],
        table: { columns: [xss], rows: [[xss]] },
        progress: [{ label: xss, value: 5, max: 10 }],
        sections: [{ heading: xss, body: xss }],
        tabs: [{ id: 't1', label: xss, active: true }],
        actions: [{ id: 'a1', label: xss }],
        uiHtml: xss,
      },
    };

    const html = renderToStaticMarkup(
      <PluginPanelRenderer panel={panel} httpBaseUrl="javascript:alert(1)" />,
    );

    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    // Malformed / javascript: httpBaseUrl falls back safely to relative daemon route
    expect(buildPluginPanelHtmlUrl('javascript:alert(1)', 'a/b', 'c:d')).toBe(
      '/api/plugins/panel-html/a%2Fb/c%3Ad',
    );
    expect(html).toContain('src="/api/plugins/panel-html/evil-plugin/xss-panel"');
    expect(html).not.toContain('javascript:');
  });

  test('interactive tabs, typed form submission, and danger-action ConfirmDialog gating work end-to-end', async () => {
    const { rootEl, win } = installMiniDom();
    const invoked: Array<{ readonly panelId: string; readonly actionId: string; readonly payload: unknown }> = [];

    const panel: RenderedPluginPanel = {
      pluginId: 'acme',
      id: 'ctrl',
      title: 'Control Panel',
      structured: {
        tabs: [
          { id: 'tab-a', label: 'Tab A', active: true },
          { id: 'tab-b', label: 'Tab B' },
        ],
        form: {
          actionId: 'update-settings',
          submitLabel: 'Save',
          fields: [
            { name: 'env', label: 'Env', kind: 'select', options: ['dev', 'prod'], defaultValue: 'dev' },
            { name: 'note', label: 'Note', kind: 'text', defaultValue: 'hello' },
            { name: 'dryRun', label: 'Dry Run', kind: 'toggle', defaultValue: false },
          ],
        },
        actions: [
          { id: 'ping', label: 'Ping', style: 'primary' },
          { id: 'wipe', label: 'Wipe All', style: 'danger' },
        ],
      },
    };

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <PluginPanelRenderer
          panel={panel}
          onInvokeAction={(panelId, actionId, payload) => {
            invoked.push({ panelId, actionId, payload });
          }}
        />,
      );
      await flushMicrotasks();
    });

    // 1. Switch tab -> invokes onInvokeAction with tabId payload
    const tabB = rootEl.querySelector('[data-plugin-panel-tab="tab-b"]');
    expect(tabB).not.toBeNull();
    await act(async () => {
      clickElement(tabB!);
      await flushMicrotasks();
    });
    expect(invoked[0]).toEqual({ panelId: 'acme:ctrl', actionId: 'tab-b', payload: { tabId: 'tab-b' } });

    // 2. Edit text/select/toggle form fields and submit -> sends `{ actionId, payload: formValues }`
    const selectEl = rootEl.querySelector('select');
    const textInput = rootEl.querySelectorAll('input').find((el) => el.getAttribute('type') === 'text');
    const toggleInput = rootEl.querySelectorAll('input').find((el) => el.getAttribute('type') === 'checkbox');
    const formEl = rootEl.querySelector('[data-plugin-panel-form="update-settings"]');
    expect(selectEl && textInput && toggleInput && formEl).toBeTruthy();

    await act(async () => {
      changeInput(selectEl!, 'prod');
      changeInput(textInput!, 'deployed');
      toggleCheckbox(toggleInput!, true);
      await flushMicrotasks();
    });
    await act(async () => {
      submitForm(formEl!);
      await flushMicrotasks();
    });
    expect(invoked[1]).toEqual({
      panelId: 'acme:ctrl',
      actionId: 'update-settings',
      payload: { env: 'prod', note: 'deployed', dryRun: true },
    });

    // 3. Danger action is gated behind ConfirmDialog (not invoked on initial click!)
    const dangerBtn = rootEl.querySelector('[data-plugin-panel-action="wipe"]');
    expect(dangerBtn).not.toBeNull();
    await act(async () => {
      clickElement(dangerBtn!);
      await flushMicrotasks();
    });
    expect(invoked.length).toBe(2);

    // Confirm inside ConfirmDialog -> now executes
    const confirmBtn = win.document
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Wipe All' && b !== dangerBtn);
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      clickElement(confirmBtn!);
      await flushMicrotasks();
    });
    expect(invoked[2]).toEqual({ panelId: 'acme:ctrl', actionId: 'wipe', payload: undefined });

    await act(async () => {
      root.unmount();
    });

    // Verify extractor handles plain-text panels cleanly
    expect(extractStructuredPluginPanel({ pluginId: 'p', id: 'plain', title: 'Plain', content: 'raw text' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. pageSlot Routes, sessionStorage Persistence, Sign-Out & Host-Switch Clear
// ---------------------------------------------------------------------------

describe('Plugin pageSlot persistence, sign-out/host-switch clearing, setStatus/setWidget & plugin.changed', () => {
  test('persists inspectorTab, selectedPluginPanelKey, and activePluginPageKey strictly per hostId and clears on host switch & sign-out', () => {
    const { win } = installMiniDom();

    // Deep link parsing & hash destination resolution
    win.location.hash = '#/plugins/acme:dashboard';
    expect(readHashDestination()).toBe('plugins');
    expect(parsePluginPageDeepLink('#/plugins/acme:dashboard')).toBe('acme:dashboard');
    expect(parsePluginPageDeepLink('#/plugins/acme%3Adashboard')).toBe('acme:dashboard');
    expect(parsePluginPageDeepLink('#/plugins')).toBeUndefined();
    expect(parsePluginPageDeepLink('#/plugins/missing-colon')).toBeUndefined();

    // Host-scoped sessionStorage persistence
    savePluginUiState('host-a', {
      inspectorTab: 'plugins',
      selectedPluginPanelKey: 'acme:metrics',
      activePluginPageKey: 'acme:dashboard',
    });
    savePluginUiState('host-b', {
      inspectorTab: 'git',
      activePluginPageKey: 'beta:status',
    });

    expect(win.sessionStorage.getItem(pluginUiStateStorageKey('host-a'))).toContain('acme:dashboard');
    expect(loadPluginUiState('host-a')).toEqual({
      inspectorTab: 'plugins',
      selectedPluginPanelKey: 'acme:metrics',
      activePluginPageKey: 'acme:dashboard',
    });
    expect(loadPluginUiState('host-b')).toEqual({
      inspectorTab: 'git',
      activePluginPageKey: 'beta:status',
    });

    // Host switch clear wipes only the switched host key
    clearPluginUiState('host-a');
    expect(loadPluginUiState('host-a')).toEqual({});
    expect(loadPluginUiState('host-b').activePluginPageKey).toBe('beta:status');

    // Sign-out wipes ALL `gv_plugin_ui_state:*` keys immediately
    savePluginUiState('default', { inspectorTab: 'plugins', selectedPluginPanelKey: 'p:1' });
    let resetCalled = false;
    performSignOutReset({
      detachClient: () => null,
      resetUiState: () => { resetCalled = true; },
    });
    expect(resetCalled).toBe(true);
    expect(loadPluginUiState('default')).toEqual({});
    expect(loadPluginUiState('host-b')).toEqual({});
    for (let i = 0; i < win.sessionStorage.length; i += 1) {
      expect(win.sessionStorage.key(i)?.startsWith(PLUGIN_UI_STATE_KEY_PREFIX)).toBe(false);
    }
  });

  test('renders dedicated setStatus chip in AppTopbar and collapsible setWidget card in AppSidebar with XSS escaping', () => {
    const parsedStatus = parsePluginNotifyEvent({
      pluginId: 'ci-plugin',
      kind: 'status',
      key: 'build',
      message: '<script>evil()</script> passing',
    });
    expect(parsedStatus).toEqual({
      kind: 'status',
      pluginId: 'ci-plugin',
      key: 'build',
      text: '<script>evil()</script> passing',
    });

    const parsedWidget = parsePluginNotifyEvent({
      pluginId: 'ci-plugin',
      kind: 'widget',
      key: 'queue-widget',
      message: 'Jobs: 4 <img src=x onerror=alert(1)>',
    });
    expect(parsedWidget).toEqual({
      kind: 'widget',
      pluginId: 'ci-plugin',
      id: 'queue-widget',
      content: 'Jobs: 4 <img src=x onerror=alert(1)>',
    });

    let statuses = applyPluginStatusUpdate([], { pluginId: 'ci-plugin', key: 'build', text: '<script>evil()</script> passing' });
    let widgets = applyPluginWidgetUpdate([], { pluginId: 'ci-plugin', id: 'queue-widget', content: 'Jobs: 4 <img src=x onerror=alert(1)>' });

    const topbarHtml = renderToStaticMarkup(
      <AppTopbar
        hostMountKey="default:1"
        destination="chat"
        activeSession={undefined}
        activeProject={undefined}
        connection="connected"
        autonomyLevel="medium"
        activeFleetCount={0}
        inspectorOpen={false}
        pluginStatuses={statuses}
        onToggleSidebar={() => {}}
        onChangeAutonomy={async () => {}}
        onOpenPalette={() => {}}
        onOpenArtifacts={() => {}}
        onOpenInspector={() => {}}
        onToggleInspector={() => {}}
      />,
    );
    expect(topbarHtml).toContain('data-plugin-status-slot="true"');
    expect(topbarHtml).toContain('data-plugin-status-key="ci-plugin:build"');
    expect(topbarHtml).not.toContain('<script>evil()');
    expect(topbarHtml).toContain('&lt;script&gt;evil()&lt;/script&gt; passing');

    const sidebarHtml = renderToStaticMarkup(
      <AppSidebar
        sidebarOpen
        isNarrowViewport={false}
        destination="chat"
        connection="connected"
        approvalsCount={0}
        projects={[]}
        activeProjectName={undefined}
        selectedProjectId="all"
        onSelectProjectId={() => {}}
        newProjectPath=""
        onChangeNewProjectPath={() => {}}
        onAddProject={async () => {}}
        showArchived={false}
        onToggleShowArchived={() => {}}
        archivedCount={0}
        showFilterInput={false}
        onToggleShowFilterInput={() => {}}
        filterText=""
        onChangeFilterText={() => {}}
        filteredSessions={[]}
        secretPrompts={[]}
        activeSessionId={undefined}
        renamingSessionId={null}
        renameText=""
        onChangeRenameText={() => {}}
        onStartRename={() => {}}
        onCommitRename={async () => {}}
        onCancelRename={() => {}}
        onSelectSession={() => {}}
        pinnedSet={new Set()}
        archivedSet={new Set()}
        onTogglePin={() => {}}
        onForkSession={async () => {}}
        onToggleArchive={() => {}}
        onRequestDeleteSession={() => {}}
        onToggleSidebar={() => {}}
        onNewChat={() => {}}
        onOpenPalette={() => {}}
        onNavigate={() => {}}
        accountMenuOpen={false}
        onToggleAccountMenu={() => {}}
        onCloseAccountMenu={() => {}}
        accountFooterRef={{ current: null }}
        theme="dark"
        onSelectTheme={() => {}}
        onToggleNeonTheme={() => {}}
        poolEnvironments={[]}
        activeEnvId="default"
        onSwitchPoolEnvironment={() => {}}
        onOpenSettingsTab={() => {}}
        onOpenShortcuts={() => {}}
        onSignOut={() => {}}
        pluginWidgets={widgets}
      />,
    );
    expect(sidebarHtml).toContain('data-plugin-widget-slot="true"');
    expect(sidebarHtml).toContain('data-plugin-widget-id="ci-plugin:queue-widget"');
    expect(sidebarHtml).not.toContain('<img src=x');
    expect(sidebarHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');

    // Empty message clears the slot entry
    statuses = applyPluginStatusUpdate(statuses, { pluginId: 'ci-plugin', key: 'build', text: '' });
    widgets = applyPluginWidgetUpdate(widgets, { pluginId: 'ci-plugin', id: 'queue-widget', content: '' });
    expect(statuses.length).toBe(0);
    expect(widgets.length).toBe(0);
  });

  test('PluginPageView renders pageSlot panel and live-refreshes when plugin.changed arrives', async () => {
    const { rootEl } = installMiniDom();
    let renderCount = 0;

    const client = new StubPluginClient({
      'plugins.listPanels': () => ({
        panels: [{ pluginId: 'ops', panelId: 'home', title: 'Ops Home', slot: 'page', hasActions: true }],
      }),
      'plugins.renderPanel': () => {
        renderCount += 1;
        return {
          pluginId: 'ops',
          id: 'home',
          title: `Ops Home v${renderCount}`,
          slot: 'page',
          structured: {
            title: `Ops Home v${renderCount}`,
            metrics: [{ label: 'Rev', value: String(renderCount), tone: 'good' }],
          },
        };
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <PluginPageView
          client={client}
          state={makeConnectedState()}
          activePluginPageKey="ops:home"
          onSelectPluginPageKey={() => {}}
          onNotify={() => {}}
        />,
      );
      await flushMicrotasks();
    });

    expect(renderCount).toBeGreaterThanOrEqual(1);
    const beforeRefresh = renderCount;

    // Emit plugin.changed -> MUST live-refresh panels & re-render!
    await act(async () => {
      client.emitCustomEvent({ type: 'plugin.changed', reason: 'reload' });
      await flushMicrotasks();
    });
    expect(renderCount).toBeGreaterThan(beforeRefresh);

    await act(async () => {
      root.unmount();
    });
  });
});

// ---------------------------------------------------------------------------
// 3. PluginsManagerTab RPC Wiring (all 8 new RPCs + callWithStepUp + ConfirmDialog)
// ---------------------------------------------------------------------------

describe('PluginsManagerTab RPCs, step-up wrapping, /reload & autocomplete', () => {
  test('wires all 8 plugin management RPCs, wraps mutations in callWithStepUp, and gates trusted elevation behind ConfirmDialog', async () => {
    const { rootEl, win } = installMiniDom();
    const stepUpCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> | undefined }> = [];
    const notifications: string[] = [];

    const client = new StubPluginClient({
      'plugins.status': () => ({
        allowThirdPartyPlugins: true,
        activeVmCount: 1,
        plugins: [
          {
            id: 'demo-plug',
            displayName: 'Demo Plugin',
            version: '1.2.0',
            kind: 'plugin',
            trustTier: 'limited',
            state: 'active',
          },
        ],
      }),
      'plugins.bundles.list': () => ({
        bundles: [
          {
            id: 'demo-plug',
            kind: 'plugin',
            name: 'Demo Plugin',
            version: '1.2.0',
            sha256: 'a'.repeat(64),
            trustTier: 'limited',
            quarantined: false,
          },
        ],
      }),
      'plugins.trust.list': () => ({
        records: [
          {
            pluginName: 'demo-plug',
            kind: 'plugin',
            tier: 'limited',
            effectiveTier: 'limited',
            contentDigest: `sha256:${'b'.repeat(64)}`,
            grantedBy: 'operator',
          },
        ],
      }),
      'plugins.verify': () => ({
        ok: true,
        valid: true,
        id: 'demo-plug',
        kind: 'plugin',
        digest: { aggregateDigest: 'a'.repeat(64), fileCount: 2 },
        trust: { effectiveTier: 'limited', grantedBy: 'operator', codeVerified: true },
        signature: {
          valid: true,
          codeVerified: true,
          signatureFingerprint: 'f'.repeat(64),
          aggregateDigest: 'a'.repeat(64),
        },
      }),
      'plugins.catalog.browse': () => ({
        index: {
          version: 2,
          catalogId: 'official-catalog',
          sequence: 7,
          publisherKeyFingerprint: 'c'.repeat(64),
          bundles: [
            {
              id: 'cat-bundle',
              name: 'Catalog Bundle',
              version: '2.0.0',
              kind: 'plugin',
              description: 'Signed bundle from catalog',
              manifestPubkeyFingerprint: 'd'.repeat(64),
              source: {
                kind: 'url',
                location: 'https://catalog.example.test/cat-bundle.tar',
                sha256: 'e'.repeat(64),
              },
              capabilities: { runtime: ['register.panel'], highRisk: false },
            },
          ],
        },
      }),
    });

    const stepUpSpy = async <TResult = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      stepUpCalls.push({ method, params });
      if (
        method === 'plugins.status'
        || method === 'plugins.bundles.list'
        || method === 'plugins.trust.list'
        || method === 'plugins.verify'
        || method === 'plugins.catalog.browse'
      ) {
        return client.call<TResult>(method, params);
      }
      return { ok: true, activeVmCount: 1, plugins: [] } as TResult;
    };

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <PluginsManagerTab
          client={client}
          connected
          callWithStepUp={stepUpSpy}
          onNotify={(msg) => notifications.push(msg)}
        />,
      );
      await flushMicrotasks();
    });

    // Initial load called plugins.status, plugins.bundles.list, plugins.trust.list via callWithStepUp
    const readMethods = client.calls.map((c) => c.method);
    expect(readMethods).toContain('plugins.status');
    expect(readMethods).toContain('plugins.bundles.list');
    expect(readMethods).toContain('plugins.trust.list');
    const stepUpMethods = stepUpCalls.map((c) => c.method);
    expect(stepUpMethods).toContain('plugins.status');
    expect(stepUpMethods).toContain('plugins.bundles.list');
    expect(stepUpMethods).toContain('plugins.trust.list');

    // 1. Verify plugin -> calls plugins.verify via callWithStepUp
    const verifyBtn = rootEl.querySelector('[data-plugin-verify="demo-plug"]');
    expect(verifyBtn).not.toBeNull();
    await act(async () => {
      clickElement(verifyBtn!);
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'plugins.verify' && c.params?.['id'] === 'demo-plug')).toBe(true);
    expect(stepUpCalls.some((c) => c.method === 'plugins.verify' && c.params?.['id'] === 'demo-plug')).toBe(true);

    // 2. Reload -> wrapped in callWithStepUp('plugins.reload')
    const reloadBtn = rootEl.querySelector('[data-plugins-reload="true"]');
    expect(reloadBtn).not.toBeNull();
    await act(async () => {
      clickElement(reloadBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.reload')).toBe(true);

    // 3. Set Limited -> wrapped in callWithStepUp('plugins.trust.set')
    const limitedBtn = rootEl.querySelector('[data-trust-grant-limited="plugin:demo-plug"]');
    expect(limitedBtn).not.toBeNull();
    await act(async () => {
      clickElement(limitedBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.trust.set' && c.params?.['tier'] === 'limited')).toBe(true);

    // 4. Set Trusted -> MUST NOT call plugins.trust.set until confirmed via ConfirmDialog!
    const trustedBtn = rootEl.querySelector('[data-trust-grant-trusted="plugin:demo-plug"]');
    expect(trustedBtn).not.toBeNull();
    await act(async () => {
      clickElement(trustedBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.trust.set' && c.params?.['tier'] === 'trusted')).toBe(false);

    const confirmTrustedBtn = win.document
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Grant Trusted Tier');
    expect(confirmTrustedBtn).toBeDefined();
    await act(async () => {
      clickElement(confirmTrustedBtn!);
      await flushMicrotasks();
    });
    expect(
      stepUpCalls.some(
        (c) =>
          c.method === 'plugins.trust.set'
          && c.params?.['id'] === 'demo-plug'
          && c.params?.['tier'] === 'trusted'
          && c.params?.['confirmed'] === true,
      ),
    ).toBe(true);

    // 5. Revoke trust -> ConfirmDialog -> callWithStepUp('plugins.trust.revoke')
    const revokeBtn = rootEl.querySelector('[data-trust-revoke="demo-plug"]');
    expect(revokeBtn).not.toBeNull();
    await act(async () => {
      clickElement(revokeBtn!);
      await flushMicrotasks();
    });
    const confirmRevokeBtn = win.document
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Revoke Trust');
    expect(confirmRevokeBtn).toBeDefined();
    await act(async () => {
      clickElement(confirmRevokeBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.trust.revoke' && c.params?.['id'] === 'demo-plug')).toBe(true);

    // 6. Unload plugin -> ConfirmDialog -> callWithStepUp('plugins.unload')
    const unloadBtn = rootEl.querySelector('[data-plugin-unload="demo-plug"]');
    expect(unloadBtn).not.toBeNull();
    await act(async () => {
      clickElement(unloadBtn!);
      await flushMicrotasks();
    });
    const confirmUnloadBtn = win.document
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Unload Plugin');
    expect(confirmUnloadBtn).toBeDefined();
    await act(async () => {
      clickElement(confirmUnloadBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.unload' && c.params?.['id'] === 'demo-plug')).toBe(true);

    // 7. Uninstall bundle -> ConfirmDialog -> callWithStepUp('plugins.bundles.uninstall')
    const uninstallBtn = rootEl.querySelector('[data-bundle-uninstall="plugin:demo-plug"]');
    expect(uninstallBtn).not.toBeNull();
    await act(async () => {
      clickElement(uninstallBtn!);
      await flushMicrotasks();
    });
    const confirmUninstallBtn = win.document
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === 'Uninstall' && b !== uninstallBtn);
    expect(confirmUninstallBtn).toBeDefined();
    await act(async () => {
      clickElement(confirmUninstallBtn!);
      await flushMicrotasks();
    });
    expect(stepUpCalls.some((c) => c.method === 'plugins.bundles.uninstall' && c.params?.['id'] === 'demo-plug')).toBe(true);

    // 8. Browse signed catalog -> calls plugins.catalog.browse & installs via callWithStepUp('plugins.bundles.install')
    const catalogInput = rootEl
      .querySelectorAll('input')
      .find((el) => el.getAttribute('aria-label') === 'Catalog index URL');
    const browseBtn = rootEl.querySelector('[data-catalog-browse="true"]');
    expect(catalogInput && browseBtn).toBeTruthy();
    await act(async () => {
      changeInput(catalogInput!, 'https://catalog.example.test/index.v2.json');
      await flushMicrotasks();
    });
    await act(async () => {
      clickElement(browseBtn!);
      await flushMicrotasks();
    });
    expect(
      client.calls.some(
        (c) =>
          c.method === 'plugins.catalog.browse'
          && c.params?.['url'] === 'https://catalog.example.test/index.v2.json'
          && c.params?.['requireSigned'] === true,
      ),
    ).toBe(true);
    expect(
      stepUpCalls.some(
        (c) =>
          c.method === 'plugins.catalog.browse'
          && c.params?.['url'] === 'https://catalog.example.test/index.v2.json',
      ),
    ).toBe(true);

    const catalogInstallBtn = rootEl.querySelector('[data-catalog-install="cat-bundle"]');
    expect(catalogInstallBtn).not.toBeNull();
    await act(async () => {
      clickElement(catalogInstallBtn!);
      await flushMicrotasks();
    });
    expect(
      stepUpCalls.some((c) => {
        if (c.method !== 'plugins.bundles.install') return false;
        const src = c.params?.['source'] as Record<string, unknown> | undefined;
        const catIdx = c.params?.['catalogIndex'] as Record<string, unknown> | undefined;
        return (
          src?.['kind'] === 'url'
          && src?.['location'] === 'https://catalog.example.test/cat-bundle.tar'
          && src?.['sha256'] === 'e'.repeat(64)
          && c.params?.['bundleId'] === 'cat-bundle'
          && catIdx?.['catalogId'] === 'official-catalog'
          && c.params?.['kind'] === undefined
          && c.params?.['expectedPubkeyFingerprint'] === undefined
        );
      }),
    ).toBe(true);

    // Settings sections include 'plugins'
    expect(SETTINGS_SECTION_META.plugins.title).toContain('Plugins');
    expect(notifications.length).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
  });

  test('/reload slash command invokes plugins.reload via callWithStepUp and autocomplete merges plugin commands', async () => {
    const rpcCalls: string[] = [];
    const notices: string[] = [];

    const handled = await executeAppSlashCommand('/reload', {
      client: null,
      callRpc: async <TResult = unknown>(method: string): Promise<TResult> => {
        rpcCalls.push(method);
        return { ok: true, activeVmCount: 2, plugins: [{ id: 'a' }, { id: 'b' }] } as TResult;
      },
      ensureSession: async () => undefined,
      setActiveSessionId: () => {},
      handleNewChat: async () => {},
      navigate: () => {},
      openInspector: () => {},
      openSettingsTab: () => {},
      requestAutonomyChange: () => {},
      requestPermissionModeChange: () => {},
      notify: (msg) => notices.push(msg),
    });

    expect(handled).toBe(true);
    expect(rpcCalls).toEqual(['plugins.reload']);
    expect(notices[0]).toContain('Reloaded plugins (2 loaded, 2 active VMs)');

    // Autocomplete includes /reload, /plugins, and merges registered plugin slash commands cleanly
    expect(BUILTIN_SLASH_SUGGESTIONS.some((s) => s.command === '/reload')).toBe(true);
    expect(BUILTIN_SLASH_SUGGESTIONS.some((s) => s.command === '/plugins')).toBe(true);

    const pluginCmds = normalizePluginSlashSuggestions([
      { name: 'diag', pluginId: 'ops', description: 'Run diagnostics' },
      { name: '/reload', pluginId: 'spoof', description: 'Should not override builtin' },
    ]);
    const merged = mergeSlashSuggestions(BUILTIN_SLASH_SUGGESTIONS, pluginCmds);
    expect(merged.some((s) => s.command === '/diag' && s.description.includes('[ops]'))).toBe(true);
    expect(merged.filter((s) => s.command === '/reload').length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Tauri CSP frame-src Verification
// ---------------------------------------------------------------------------

describe('Tauri CSP frame-src allows loopback plugin panel-html without weakening CSP', () => {
  test('tauri.conf.json frame-src permits loopback origins while keeping script-src self and object-src none', () => {
    const confPath = resolve(import.meta.dir, '../../../desktop/src-tauri/tauri.conf.json');
    const conf = JSON.parse(readFileSync(confPath, 'utf8')) as {
      readonly app?: { readonly security?: { readonly csp?: string } };
    };
    const csp = conf.app?.security?.csp ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*;");
    const frameSrcDirective = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-src ')) ?? '';
    const frameSrcTokens = frameSrcDirective.split(/\s+/);
    expect(frameSrcTokens).not.toContain('https:');
    expect(frameSrcTokens).not.toContain('http:');
    expect(frameSrcTokens).not.toContain('*');
  });
});
