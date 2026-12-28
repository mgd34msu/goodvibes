import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { AutomationView } from './AutomationView.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

interface RecordedCall {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

class StubAutomationClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubState: ClientRuntimeState;
  private readonly stubRoute: ClientRoute;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
    this.stubState = { ...createInitialClientState(), connection: 'connected' };
    this.stubRoute = {
      id: 'local',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
    };
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override getActiveRoute(): ClientRoute {
    return this.stubRoute;
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    const handler = this.handlers[method];
    if (!handler) return {} as T;
    return (await handler(params)) as T;
  }

  override subscribeEvents(): () => void {
    return () => {};
  }
}

interface ListenerRecord {
  readonly fn: (ev: MiniEvent) => void;
  readonly capture: boolean;
}

class MiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }

  preventDefault(): void { this.defaultPrevented = true; }
  stopPropagation(): void { this.propagationStopped = true; }
  stopImmediatePropagation(): void {
    this.propagationStopped = true;
    this.immediatePropagationStopped = true;
  }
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
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((r) => r.fn === fn && r.capture === capture);
    if (idx !== -1) list.splice(idx, 1);
  }
  invokeListeners(ev: MiniEvent, capture: boolean): void {
    const list = this.listeners.get(ev.type);
    if (!list) return;
    ev.currentTarget = this;
    for (const rec of [...list]) {
      if (rec.capture !== capture) continue;
      rec.fn(ev);
      if (ev.immediatePropagationStopped) return;
    }
  }
  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this;
    const path: MiniNode[] = [];
    let cur: MiniNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    const win = this.ownerDocument?.defaultView ?? null;
    if (win) {
      win.invokeListeners(ev, true);
      if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented;
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      path[i]!.invokeListeners(ev, true);
      if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented;
    }
    for (let i = 0; i < path.length; i += 1) {
      if (i > 0 && !ev.bubbles) break;
      path[i]!.invokeListeners(ev, false);
      if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented;
    }
    if (win && ev.bubbles) win.invokeListeners(ev, false);
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(data: string, doc: MiniDocument) { super(3, '#text', doc); this.nodeValue = data; }
  get data(): string { return this.nodeValue ?? ''; }
  set data(v: string) { this.nodeValue = v; }
}

class MiniComment extends MiniNode {
  constructor(data: string, doc: MiniDocument) { super(8, '#comment', doc); this.nodeValue = data; }
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  disabled = false;
  hidden = false;
  selected = false;
  defaultSelected = false;
  checked = false;
  defaultChecked = false;
  value = '';
  type = '';
  placeholder = '';

  constructor(tagName: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get options(): MiniElement[] { return this.querySelectorAll('option'); }
  get className(): string { return this.attributes.get('class') ?? ''; }
  set className(v: string) { this.attributes.set('class', v); }
  setAttribute(name: string, value: string): void {
    const k = name.toLowerCase();
    this.attributes.set(k, String(value));
    if (k === 'disabled') this.disabled = true;
    if (k === 'value') this.value = String(value);
    if (k === 'type') this.type = String(value);
    if (k === 'placeholder') this.placeholder = String(value);
  }
  removeAttribute(name: string): void {
    const k = name.toLowerCase();
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  getAttribute(name: string): string | null { return this.attributes.get(name.toLowerCase()) ?? null; }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  querySelectorAll(tag: string): MiniElement[] {
    const upper = tag.toUpperCase();
    const out: MiniElement[] = [];
    const walk = (n: MiniNode): void => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (c.tagName === upper) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniWindow {
  readonly document: MiniDocument;
  readonly Node = MiniNode;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  private readonly listeners = new Map<string, ListenerRecord[]>();

  constructor() {
    this.document = new MiniDocument(this);
  }
  addEventListener(type: string, fn: (ev: MiniEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: MiniEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((r) => r.fn === fn && r.capture === capture);
    if (idx !== -1) list.splice(idx, 1);
  }
  invokeListeners(ev: MiniEvent, capture: boolean): void {
    const list = this.listeners.get(ev.type);
    if (!list) return;
    ev.currentTarget = this;
    for (const rec of [...list]) {
      if (rec.capture !== capture) continue;
      rec.fn(ev);
      if (ev.immediatePropagationStopped) return;
    }
  }
}

class MiniDocument extends MiniNode {
  readonly defaultView: MiniWindow;
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  activeElement: MiniElement;

  constructor(win: MiniWindow) {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.defaultView = win;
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
}

function toDomContainer(el: unknown): Element {
  return el as Element;
}

const origWindow = (globalThis as Record<string, unknown>)['window'];
const origDocument = (globalThis as Record<string, unknown>)['document'];
const origHTMLElement = (globalThis as Record<string, unknown>)['HTMLElement'];
const origNode = (globalThis as Record<string, unknown>)['Node'];
const origActEnv = (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'];

function installMiniDom(): { readonly rootEl: MiniElement } {
  const win = new MiniWindow();
  const rootEl = win.document.createElement('div');
  win.document.body.appendChild(rootEl);
  (globalThis as Record<string, unknown>)['window'] = win;
  (globalThis as Record<string, unknown>)['document'] = win.document;
  (globalThis as Record<string, unknown>)['HTMLElement'] = win.HTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = win.Node;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
  return { rootEl };
}

afterEach(() => {
  (globalThis as Record<string, unknown>)['window'] = origWindow;
  (globalThis as Record<string, unknown>)['document'] = origDocument;
  (globalThis as Record<string, unknown>)['HTMLElement'] = origHTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = origNode;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = origActEnv;
});

describe('AutomationView non-blocking workflows.start and Watchers pause/resume', () => {
  test('Workflows Run button calls non-blocking workflows.start, refreshes workflows.runs, and notifies with runId', async () => {
    const { rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];
    const runsList: Array<{ runId: string; workflowId: string; status: string; startedAt: number }> = [];

    const client = new StubAutomationClient({
      'workflows.list': () => ({
        workflows: [
          {
            id: 'wf_release',
            name: 'Release Check',
            steps: [{ id: 's1', name: 'Build', kind: 'prompt', prompt: 'Run build' }],
          },
        ],
      }),
      'workflows.runs': () => ({ runs: [...runsList] }),
      'workflows.start': (params) => {
        const runId = 'wfrun_async_123';
        runsList.unshift({
          runId,
          workflowId: String(params?.['workflowId'] ?? ''),
          status: 'running',
          startedAt: 1700000000000,
        });
        return { runId, workflowId: params?.['workflowId'], status: 'running' };
      },
    });

    const state: ClientRuntimeState = { ...createInitialClientState(), connection: 'connected' };
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <AutomationView
            client={client}
            state={state}
            activeCwd="/repo"
            initialTab="workflows"
            onOpenChat={() => {}}
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      const runBtn = rootEl.querySelectorAll('button').find((b) => b.textContent.trim() === 'Run');
      expect(runBtn).toBeDefined();

      await act(async () => {
        runBtn!.click();
        await flushMicrotasks();
      });

      const methods = client.calls.map((c) => c.method);
      expect(methods).toContain('workflows.start');
      expect(methods).not.toContain('workflows.run');

      const startIdx = methods.indexOf('workflows.start');
      expect(client.calls[startIdx]?.params).toEqual({ workflowId: 'wf_release' });
      // Refreshes workflows.runs immediately after workflows.start
      expect(methods.slice(startIdx + 1)).toContain('workflows.runs');
      expect(notifications.some((n) => n.msg === 'Started workflow run wfrun_async_123' && n.tone === 'success')).toBe(true);
      expect(rootEl.textContent).toContain('Runs (1)');
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('Watchers tab renders Pause and Resume buttons calling watchers.pause and watchers.resume', async () => {
    const { rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];
    const watcherItems: Array<{ id: string; path: string; label: string; state: 'running' | 'paused' }> = [
      { id: 'watch_1', path: 'package.json', label: 'Deps', state: 'running' },
      { id: 'watch_2', path: 'src/index.ts', label: 'Entry', state: 'paused' },
    ];

    const client = new StubAutomationClient({
      'watchers.list': () => ({ watchers: watcherItems.map((w) => ({ ...w })) }),
      'watchers.pause': (params) => {
        const target = watcherItems.find((w) => w.id === params?.['id']);
        if (target) target.state = 'paused';
        return target ?? {};
      },
      'watchers.resume': (params) => {
        const target = watcherItems.find((w) => w.id === params?.['id']);
        if (target) target.state = 'running';
        return target ?? {};
      },
    });

    const state: ClientRuntimeState = { ...createInitialClientState(), connection: 'connected' };
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <AutomationView
            client={client}
            state={state}
            activeCwd="/repo"
            initialTab="watchers"
            onOpenChat={() => {}}
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      const pauseBtn = rootEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === 'Pause watcher package.json');
      const resumeBtn = rootEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === 'Resume watcher src/index.ts');
      expect(pauseBtn).toBeDefined();
      expect(resumeBtn).toBeDefined();

      // Click Pause on watch_1
      await act(async () => {
        pauseBtn!.click();
        await flushMicrotasks();
      });

      expect(client.calls.some((c) => c.method === 'watchers.pause' && c.params?.['id'] === 'watch_1')).toBe(true);
      expect(notifications.some((n) => n.msg.includes('Paused watcher package.json'))).toBe(true);
      // Now package.json should show a Resume button
      const resumePkgBtn = rootEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === 'Resume watcher package.json');
      expect(resumePkgBtn).toBeDefined();

      // Click Resume on watch_2
      const resumeEntryBtn = rootEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === 'Resume watcher src/index.ts');
      expect(resumeEntryBtn).toBeDefined();
      await act(async () => {
        resumeEntryBtn!.click();
        await flushMicrotasks();
      });

      expect(client.calls.some((c) => c.method === 'watchers.resume' && c.params?.['id'] === 'watch_2')).toBe(true);
      expect(notifications.some((n) => n.msg.includes('Resumed watcher src/index.ts'))).toBe(true);
      // Now src/index.ts should show a Pause button
      const pauseEntryBtn = rootEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('aria-label') === 'Pause watcher src/index.ts');
      expect(pauseEntryBtn).toBeDefined();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
