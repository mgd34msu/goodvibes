import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { PlacesView } from './PlacesView.tsx';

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

class MockPlacesClient extends GoodVibesClient {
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
  stopImmediatePropagation(): void { this.propagationStopped = true; this.immediatePropagationStopped = true; }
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
  get parentElement(): MiniElement | null { return this.parentNode instanceof MiniElement ? this.parentNode : null; }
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
    while (cur) { path.push(cur); cur = cur.parentNode; }
    const win = this.ownerDocument?.defaultView ?? null;
    if (win) { win.invokeListeners(ev, true); if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented; }
    for (let i = path.length - 1; i >= 0; i -= 1) { path[i]!.invokeListeners(ev, true); if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented; }
    for (let i = 0; i < path.length; i += 1) { if (i > 0 && !ev.bubbles) break; path[i]!.invokeListeners(ev, false); if (ev.immediatePropagationStopped || ev.propagationStopped) return !ev.defaultPrevented; }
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
  findByTestId(testId: string): MiniElement | null {
    const walk = (n: MiniNode): MiniElement | null => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (c.getAttribute('data-testid') === testId) return c;
          const nested = walk(c);
          if (nested) return nested;
        }
      }
      return null;
    };
    return walk(this);
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniWindow {
  readonly document: MiniDocument;
  readonly Node = MiniNode;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly location = {
    href: 'http://127.0.0.1:4878/',
    origin: 'http://127.0.0.1:4878',
    protocol: 'http:',
    host: '127.0.0.1:4878',
    hostname: '127.0.0.1',
    pathname: '/',
    search: '',
    hash: '',
  };
  private readonly listeners = new Map<string, ListenerRecord[]>();
  constructor() { this.document = new MiniDocument(this); }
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
  createElement(tag: string): MiniElement {
    return tag.toLowerCase() === 'iframe' ? new MiniIFrameElement('iframe', this) : new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement { return new MiniElement(tag, this, ns); }
  createTextNode(data: string): MiniText { return new MiniText(data, this); }
  createComment(data: string): MiniComment { return new MiniComment(data, this); }
}

function getReactProps(el: MiniElement): Record<string, unknown> {
  const hit = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  if (!hit || typeof hit[1] !== 'object' || hit[1] === null) return {};
  return hit[1] as Record<string, unknown>;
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

describe('PlacesView R425 passkey step-up scope and channel listener settings hydration', () => {
  test('hydrates 3-way passkey step-up scope and syncs remote.stepUpScope + remote.requireStepUpForMutations', async () => {
    const { rootEl } = installMiniDom();
    const settings = new Map<string, unknown>([
      ['remote.stepUpScope', 'relay'],
      ['remote.requireStepUpForMutations', true],
    ]);
    const client = new MockPlacesClient({
      'remote.listDevices': () => ({ devices: [] }),
      'relay.reachability.status': () => ({ enabled: false, status: 'disabled' }),
      'relay.codes.list': () => ({ codes: [] }),
      'stepup.credentials.list': () => ({ credentials: [{ credentialId: 'cred_1', label: 'Key', algorithm: 'EdDSA' }] }),
      'pairing.companion.list': () => ({ tokens: [] }),
      'settings.allowedOrigins.list': () => ({ addresses: [] }),
      'daemon.addresses': () => ({ addresses: [] }),
      'settings.get': (p) => ({ value: settings.get(String(p?.['key'] ?? '')) }),
      'settings.set': (p) => {
        settings.set(String(p?.['key'] ?? ''), p?.['value']);
        return { ok: true };
      },
    });
    const state: ClientRuntimeState = { ...createInitialClientState(), connection: 'connected' };
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PlacesView client={client} state={state} initialTab="remote" onNotify={() => {}} />);
        await flushMicrotasks();
      });

      const selectEl = rootEl.findByTestId('stepup-scope-select');
      expect(selectEl).not.toBeNull();
      expect(getReactProps(selectEl!)['value']).toBe('relay');

      // Switch to 'all-remote' -> sets requireStepUpForMutations: true then stepUpScope: 'all-remote'
      await act(async () => {
        selectEl!.value = 'all-remote';
        const onChange = getReactProps(selectEl!)['onChange'];
        if (typeof onChange === 'function') await onChange({ target: selectEl, currentTarget: selectEl });
        await flushMicrotasks();
      });
      expect(settings.get('remote.stepUpScope')).toBe('all-remote');
      expect(settings.get('remote.requireStepUpForMutations')).toBe(true);

      // Switch to 'off' -> sets stepUpScope: 'off' and requireStepUpForMutations: false
      await act(async () => {
        selectEl!.value = 'off';
        const onChange = getReactProps(selectEl!)['onChange'];
        if (typeof onChange === 'function') await onChange({ target: selectEl, currentTarget: selectEl });
        await flushMicrotasks();
      });
      expect(settings.get('remote.stepUpScope')).toBe('off');
      expect(settings.get('remote.requireStepUpForMutations')).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('hydrates Telegram, Slack, and Discord persisted allowedSenderIds and quarantineNonOwner from channels.listProfiles', async () => {
    const { rootEl } = installMiniDom();
    const client = new MockPlacesClient({
      'channels.listProfiles': () => ({
        profiles: [
          {
            id: 'ch_tg',
            kind: 'telegram',
            label: 'Owner TG',
            target: '998877',
            enabled: true,
            listenerActive: false,
            allowedSenderIds: ['4242', '4343'],
            quarantineNonOwner: true,
          },
          {
            id: 'ch_slack',
            kind: 'slack',
            label: 'Ops Slack',
            target: 'C012345',
            enabled: true,
            listenerActive: false,
            allowedSenderIds: ['U_OWNER'],
            accountRequired: true,
          },
          {
            id: 'ch_discord',
            kind: 'discord',
            label: 'Ops Discord',
            target: '987654321012345',
            enabled: true,
            listenerActive: false,
            allowedSenderIds: ['D_OWNER'],
            accountRequired: true,
          },
        ],
      }),
      'channels.dlq.list': () => ({ items: [] }),
      'channels.delegated.list': () => ({ reviews: [] }),
      'channels.slack.startSocket': () => ({ started: true }),
    });
    const state: ClientRuntimeState = { ...createInitialClientState(), connection: 'connected' };
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PlacesView client={client} state={state} initialTab="channels" onNotify={() => {}} />);
        await flushMicrotasks();
      });

      const tgInput = rootEl.findByTestId('channel-allowed-senders-ch_tg');
      const slackInput = rootEl.findByTestId('channel-allowed-senders-ch_slack');
      const discordInput = rootEl.findByTestId('channel-allowed-senders-ch_discord');
      expect(tgInput?.value).toBe('4242, 4343');
      expect(slackInput?.value).toBe('U_OWNER');
      expect(discordInput?.value).toBe('D_OWNER');

      // The accounts are saved on the channel, so "Start listening" at Slack sends only the channel
      const startSocketBtn = rootEl.querySelectorAll('button').filter((b) => b.textContent.includes('Start listening'))[1];
      expect(startSocketBtn).toBeDefined();
      await act(async () => {
        startSocketBtn!.click();
        await flushMicrotasks();
      });
      const slackStartCall = client.calls.find((c) => c.method === 'channels.slack.startSocket');
      expect(slackStartCall?.params).toEqual({ channelId: 'ch_slack' });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
