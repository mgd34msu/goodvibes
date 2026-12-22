import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { InspectorPanels } from './InspectorPanels.tsx';
import { SessionOpsPanel } from './SessionOpsPanel.tsx';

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

class MockUiClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubState: ClientRuntimeState;
  private readonly stubRoute: ClientRoute;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
    stateOverride?: Partial<ClientRuntimeState>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
    this.stubState = {
      ...createInitialClientState(),
      connection: 'connected',
      ...stateOverride,
    };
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
  constructor(_data: string, doc: MiniDocument) { super(8, '#comment', doc); }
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
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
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
  hasAttribute(name: string): boolean { return this.attributes.has(name.toLowerCase()); }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(tag: string): MiniElement[] {
    if (tag.startsWith('[') || tag.includes(',')) return [];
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
  readonly location = {
    href: 'https://app.example.test/',
    origin: 'https://app.example.test',
    protocol: 'https:',
    host: 'app.example.test',
    hostname: 'app.example.test',
    pathname: '/',
    search: '',
    hash: '',
  };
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
  getElementById(id: string): MiniElement | null {
    const walk = (n: MiniNode): MiniElement | null => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (c.getAttribute('id') === id) return c;
          const found = walk(c);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }
}

function getReactProps(el: MiniElement): Record<string, unknown> {
  const hit = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  if (!hit || typeof hit[1] !== 'object' || hit[1] === null) return {};
  return hit[1] as Record<string, unknown>;
}

function toDomContainer(el: unknown): Element {
  return el as Element;
}

function fireInputChange(input: MiniElement, nextValue: string): void {
  input.value = nextValue;
  const onChange = getReactProps(input)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: input, currentTarget: input });
  }
}

function fireCheckboxChange(input: MiniElement, nextChecked: boolean): void {
  input.checked = nextChecked;
  const onChange = getReactProps(input)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: input, currentTarget: input });
  }
}

const origWindow = (globalThis as Record<string, unknown>)['window'];
const origDocument = (globalThis as Record<string, unknown>)['document'];
const origHTMLElement = (globalThis as Record<string, unknown>)['HTMLElement'];
const origNode = (globalThis as Record<string, unknown>)['Node'];
const origActEnv = (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'];

function installMiniDom(): { readonly rootEl: MiniElement; readonly bodyEl: MiniElement } {
  const win = new MiniWindow();
  const rootEl = win.document.createElement('div');
  rootEl.setAttribute('id', 'root');
  win.document.body.appendChild(rootEl);
  (globalThis as Record<string, unknown>)['window'] = win;
  (globalThis as Record<string, unknown>)['document'] = win.document;
  (globalThis as Record<string, unknown>)['HTMLElement'] = win.HTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = win.Node;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
  return { rootEl, bodyEl: win.document.body };
}

afterEach(() => {
  (globalThis as Record<string, unknown>)['window'] = origWindow;
  (globalThis as Record<string, unknown>)['document'] = origDocument;
  (globalThis as Record<string, unknown>)['HTMLElement'] = origHTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = origNode;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = origActEnv;
});

describe('R424-B3 WebUI Handoff Target Bearer Token & Checkpoint Restore', () => {
  test('SessionOpsPanel requires masked Target Bearer Token for Target URL, sends git/scrub flags, and clears token after submit', async () => {
    const { rootEl } = installMiniDom();
    const client = new MockUiClient({
      'session.handoff': () => ({ ok: true, handoffId: 'ho_1' }),
    });
    const notifications: string[] = [];

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <SessionOpsPanel
            client={client}
            activeSessionId="sess_ho_1"
            onNotify={(m) => notifications.push(m)}
          />,
        );
      });

      // Switch to Handoff sub-tab
      const handoffTabBtn = rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Handoff'));
      expect(handoffTabBtn).toBeDefined();
      await act(async () => { handoffTabBtn!.click(); });

      // Fill in Target URL (no Peer Link ID)
      const urlInput = rootEl.querySelectorAll('input').find((i) => i.placeholder.includes('Target URL'));
      expect(urlInput).toBeDefined();
      await act(async () => { fireInputChange(urlInput!, 'https://peer.example.test:4878'); });

      // Masked password input for Target Bearer Token MUST appear, and Send Handoff MUST be disabled while token is empty
      const tokenInput = rootEl.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === 'Target Bearer Token');
      expect(tokenInput).toBeDefined();
      expect(tokenInput!.type).toBe('password');

      const sendBtn = rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Send Handoff'));
      expect(sendBtn).toBeDefined();
      expect(sendBtn!.disabled).toBe(true);

      // Toggle Include Git state (default true) & Scrub secrets on fallback (default false -> true)
      const checkboxes = rootEl.querySelectorAll('input').filter((i) => i.type === 'checkbox');
      const includeGitCb = checkboxes[0];
      const scrubCb = checkboxes[1];
      expect(includeGitCb?.checked).toBe(true);
      expect(scrubCb?.checked).toBe(false);
      await act(async () => { fireCheckboxChange(scrubCb!, true); });

      // Enter bearer token -> Send Handoff becomes enabled
      await act(async () => { fireInputChange(tokenInput!, 'synthetic-peer-bearer-val'); });
      expect(sendBtn!.disabled).toBe(false);

      // Submit handoff -> passes targetBearerToken, includeGit, scrubOnSecretFallback and clears token input after submit!
      await act(async () => {
        sendBtn!.click();
        await flushMicrotasks();
      });

      const hoCall = client.calls.find((c) => c.method === 'session.handoff');
      expect(hoCall).toBeDefined();
      expect(hoCall!.params).toEqual({
        sessionId: 'sess_ho_1',
        targetUrl: 'https://peer.example.test:4878',
        targetBearerToken: 'synthetic-peer-bearer-val',
        includeDiff: true,
        includeGit: true,
        scrubOnSecretFallback: true,
        version: 2,
      });

      // Token input cleared from memory after submit
      const tokenAfter = rootEl.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === 'Target Bearer Token');
      expect(tokenAfter?.value).toBe('');
      expect(notifications.some((m) => m.includes('Completed thread handoff'))).toBe(true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  test('InspectorPanels restores checkpoints whose repoPath differs from activeCwd (subdirectory & attached repos)', async () => {
    const { rootEl, bodyEl } = installMiniDom();
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      checkpointsBySession: {
        sess_sub_1: [
          {
            id: 'cp_attached_1',
            sessionId: 'sess_sub_1',
            label: 'Attached Repo Snapshot',
            refName: 'refs/goodvibes/checkpoints/sess_sub_1/cp_attached_1',
            commitSha: '1234567890abcdef1234567890abcdef12345678',
            repoPath: '/workspace/attached-repo',
            createdAt: 1_700_000_000_000,
          },
        ],
      },
    };
    const client = new MockUiClient(
      {
        'git.status': () => ({ branch: 'main', dirty: false, totalAdditions: 0, totalDeletions: 0, files: [] }),
        'git.diff': () => ({ diff: '' }),
        'git.worktree.list': () => ({ worktrees: [] }),
        'session.restoreCheckpoint': () => ({ ok: true }),
      },
      state,
    );
    const notifications: string[] = [];

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <InspectorPanels
            client={client}
            state={state}
            activeTab="git"
            onSelectTab={() => {}}
            activeCwd="/workspace/primary-repo/packages/web"
            activeSessionId="sess_sub_1"
            onClose={() => {}}
            onNotify={(m) => notifications.push(m)}
          />,
        );
        await flushMicrotasks();
      });

      // Click Restore on the checkpoint whose repoPath (/workspace/attached-repo) !== activeCwd (/workspace/primary-repo/packages/web)
      const restoreBtn = rootEl.querySelectorAll('button').find((b) => b.textContent.trim() === 'Restore');
      expect(restoreBtn).toBeDefined();
      await act(async () => { restoreBtn!.click(); });

      // Confirm in portal dialog -> MUST invoke session.restoreCheckpoint (not silently return!)
      const confirmBtn = bodyEl.querySelectorAll('button').find((b) => b.textContent.trim() === 'Restore Checkpoint');
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn!.click();
        await flushMicrotasks();
      });

      const restoreCall = client.calls.find((c) => c.method === 'session.restoreCheckpoint');
      expect(restoreCall).toBeDefined();
      expect(restoreCall!.params).toEqual({
        sessionId: 'sess_sub_1',
        checkpointId: 'cp_attached_1',
      });
      expect(notifications.some((m) => m.includes('Restored checkpoint 12345678'))).toBe(true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
