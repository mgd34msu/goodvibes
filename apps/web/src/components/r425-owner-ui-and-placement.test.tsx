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
import { InspectorPanels } from './InspectorPanels.tsx';
import { PersonalView } from './PersonalView.tsx';
import { SessionOpsPanel } from './SessionOpsPanel.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

const CONNECTED_STATE: ClientRuntimeState = {
  ...createInitialClientState(),
  connection: 'connected',
};

interface RecordedCall {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

class MockUiClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubRoute: ClientRoute;
  private readonly customState: ClientRuntimeState;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
    stateOverride: ClientRuntimeState = CONNECTED_STATE,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
    this.customState = stateOverride;
    this.stubRoute = {
      id: 'local',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
    };
  }

  override getState(): ClientRuntimeState {
    return this.customState;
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
  readonly key: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(type: string, init?: { key?: string; bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.key = init?.key ?? '';
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.propagationStopped = true;
  }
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
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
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
  contains(other: unknown): boolean {
    let cur: MiniNode | null = other instanceof MiniNode ? other : null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
      win.invokeWindowListeners(ev, true);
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
    if (win && ev.bubbles) win.invokeWindowListeners(ev, false);
    return !ev.defaultPrevented;
  }
}

class MiniText extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(3, '#text', doc);
    this.nodeValue = data;
  }
  get data(): string {
    return this.nodeValue ?? '';
  }
  set data(v: string) {
    this.nodeValue = v;
  }
}

class MiniComment extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(8, '#comment', doc);
    this.nodeValue = data;
  }
}

function matchesSelector(el: MiniElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s.includes(',')) return s.split(',').some((part) => matchesSelector(el, part));
  let rest = s;
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  for (const am of rest.matchAll(attrRe)) {
    const attrName = am[1]!.toLowerCase();
    const expected = am[2];
    if (attrName === 'disabled') {
      if (!el.disabled && !el.hasAttribute('disabled')) return false;
    } else if (attrName === 'type') {
      if ((el.type || el.getAttribute('type')) !== expected) return false;
    } else if (expected === undefined) {
      if (!el.hasAttribute(attrName)) return false;
    } else if (el.getAttribute(attrName) !== expected) {
      return false;
    }
  }
  rest = rest.replace(attrRe, '').trim();
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
  if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
  for (const im of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
    if (el.id !== im[1]) return false;
  }
  for (const cm of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!el.className.split(/\s+/).includes(cm[1]!)) return false;
  }
  return true;
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  disabled = false;
  hidden = false;
  inert = false;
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

  get id(): string {
    return this.attributes.get('id') ?? '';
  }
  set id(v: string) {
    this.attributes.set('id', v);
  }
  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
  }
  get options(): MiniElement[] {
    return this.querySelectorAll('option');
  }
  setAttribute(name: string, value: string): void {
    const k = name.toLowerCase();
    this.attributes.set(k, String(value));
    if (k === 'disabled') this.disabled = true;
    if (k === 'hidden') this.hidden = true;
    if (k === 'inert') this.inert = true;
    if (k === 'value') this.value = String(value);
    if (k === 'type') this.type = String(value);
    if (k === 'placeholder') this.placeholder = String(value);
  }
  removeAttribute(name: string): void {
    const k = name.toLowerCase();
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'hidden') this.hidden = false;
    if (k === 'inert') this.inert = false;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string): boolean {
    const k = name.toLowerCase();
    if (k === 'inert') return this.inert || this.attributes.has(k);
    if (k === 'disabled') return this.disabled || this.attributes.has(k);
    return this.attributes.has(k);
  }
  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode): void => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (matchesSelector(c, selector)) out.push(c);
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
  focus(): void {
    if (!this.ownerDocument || !this.isConnected || this.disabled || this.closest('[inert]')) return;
    this.ownerDocument.activeElement = this;
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
}

class MiniStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, val: string): void {
    this.map.set(key, String(val));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

class MiniIFrameElement extends MiniElement {}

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
    return new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }
  createTextNode(data: string): MiniText {
    return new MiniText(data, this);
  }
  createComment(data: string): MiniComment {
    return new MiniComment(data, this);
  }
  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel: string): MiniElement | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): MiniElement[] {
    return this.documentElement.querySelectorAll(sel);
  }
}

class MiniWindow {
  readonly document: MiniDocument;
  readonly localStorage = new MiniStorage();
  readonly sessionStorage = new MiniStorage();
  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly Document = MiniDocument;
  readonly Event = MiniEvent;
  readonly KeyboardEvent = MiniEvent;
  readonly isSecureContext = true;
  readonly innerWidth = 1280;
  readonly innerHeight = 800;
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

  constructor() {
    this.document = new MiniDocument(this);
  }
  getComputedStyle(): { display: string; visibility: string } {
    return { display: 'block', visibility: 'visible' };
  }
  matchMedia(): { matches: boolean; addEventListener(): void; removeEventListener(): void } {
    return { matches: false, addEventListener() {}, removeEventListener() {} };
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
  invokeWindowListeners(ev: MiniEvent, capture: boolean): void {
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
    return this.document.activeElement.dispatchEvent(ev);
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

function fireChange(input: MiniElement, nextValue: string): void {
  input.value = nextValue;
  const onChange = getReactProps(input)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: input, currentTarget: input });
  }
}

function fireCheckbox(input: MiniElement, nextChecked: boolean): void {
  input.checked = nextChecked;
  const onChange = getReactProps(input)['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: input, currentTarget: input });
  }
}

function findButtonByText(root: MiniElement, textMatch: string): MiniElement {
  const btns = root.querySelectorAll('button');
  const found = btns.find((b) => b.textContent.trim() === textMatch || b.textContent.trim().includes(textMatch));
  if (!found) {
    throw new Error(`Button "${textMatch}" not found. Available: ${btns.map((b) => JSON.stringify(b.textContent.trim())).join(', ')}`);
  }
  return found;
}

function findByAriaLabel(root: MiniElement, label: string): MiniElement {
  const found = root.querySelector(`[aria-label="${label}"]`);
  if (!found) {
    throw new Error(`Element with aria-label="${label}" not found.`);
  }
  return found;
}

function installMiniDom(): { readonly doc: MiniDocument; readonly rootEl: MiniElement } {
  const win = new MiniWindow();
  const doc = win.document;
  const rootEl = doc.createElement('div');
  rootEl.id = 'root';
  doc.body.appendChild(rootEl);

  const g = globalThis as Record<string, unknown>;
  g['window'] = win;
  g['document'] = doc;
  g['localStorage'] = win.localStorage;
  g['sessionStorage'] = win.sessionStorage;
  g['HTMLElement'] = MiniElement;
  g['Element'] = MiniElement;
  g['Node'] = MiniNode;
  g['Event'] = MiniEvent;
  g['KeyboardEvent'] = MiniEvent;
  g['CustomEvent'] = MiniEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;

  return { doc, rootEl };
}

function cleanupMiniDom(): void {
  const g = globalThis as Record<string, unknown>;
  delete g['window'];
  delete g['document'];
  delete g['localStorage'];
  delete g['sessionStorage'];
  delete g['HTMLElement'];
  delete g['Element'];
  delete g['Node'];
  delete g['Event'];
  delete g['KeyboardEvent'];
  delete g['CustomEvent'];
  delete g['IS_REACT_ACT_ENVIRONMENT'];
}

afterEach(() => {
  cleanupMiniDom();
});

describe('R425 Owner UI Controls, Cluster Placement & SessionOps Secure-Context Guard', () => {
  test('PersonalView wires owner.notes.{list,add} + owner.undo, occasions.plans.{list,save,delete}, and email.expectations.{list,add}', async () => {
    const { doc, rootEl } = installMiniDom();
    const notes: Array<{ id: string; section: string; text: string; disclosure: string; createdAt: number }> = [
      { id: 'onote_1', section: 'preferences', text: 'Prefers concise diffs', disclosure: 'open', createdAt: 1000 },
    ];
    const plans: Array<{ id: string; title: string; startIso: string; endIso?: string; destination?: string; notes?: string; createdAt: number }> = [
      { id: 'plan_1', title: 'Tokyo Summit', startIso: '2026-10-01T00:00:00.000Z', destination: 'Tokyo', createdAt: 1000 },
    ];
    const expectations: Array<{ id: string; label: string; fromPattern?: string; subjectPattern?: string; expiresAt: number; createdAt: number }> = [];

    const client = new MockUiClient({
      'calendar.range': () => ({ events: [] }),
      'calendar.accounts.list': () => ({ accounts: [] }),
      'calendar.subscriptions.list': () => ({ subscriptions: [] }),
      'owner.get': () => ({ profile: { displayName: 'Ada', email: 'ada@example.test', timezone: 'UTC' } }),
      'owner.notes.list': () => ({ notes: [...notes] }),
      'owner.notes.add': (p) => {
        const added = {
          id: 'onote_2',
          section: String(p?.['section'] ?? 'general'),
          text: String(p?.['text'] ?? ''),
          disclosure: String(p?.['disclosure'] ?? 'closed'),
          createdAt: 2000,
        };
        notes.unshift(added);
        return added;
      },
      'owner.undo': () => {
        const popped = notes.shift();
        return { undoneId: popped?.id ?? null };
      },
      'occasions.list': () => ({ occasions: [] }),
      'occasions.plans.list': () => ({ plans: [...plans] }),
      'occasions.plans.save': (p) => {
        const saved = {
          id: 'plan_2',
          title: String(p?.['title'] ?? ''),
          startIso: `${String(p?.['startIso'] ?? '')}T00:00:00.000Z`,
          ...(typeof p?.['destination'] === 'string' ? { destination: p['destination'] } : {}),
          createdAt: 2000,
        };
        plans.push(saved);
        return saved;
      },
      'occasions.plans.delete': (p) => {
        const idx = plans.findIndex((pl) => pl.id === p?.['id']);
        if (idx >= 0) plans.splice(idx, 1);
        return { deleted: idx >= 0 };
      },
      'email.list': () => ({ messages: [], total: 0 }),
      'email.accounts.list': () => ({ accounts: [] }),
      'email.expectations.list': () => ({ expectations: [...expectations] }),
      'email.expectations.add': (p) => {
        const added = {
          id: 'exp_1',
          label: String(p?.['label'] ?? ''),
          ...(typeof p?.['fromPattern'] === 'string' ? { fromPattern: p['fromPattern'] } : {}),
          ...(typeof p?.['subjectPattern'] === 'string' ? { subjectPattern: p['subjectPattern'] } : {}),
          expiresAt: Date.now() + 3_600_000,
          createdAt: Date.now(),
        };
        expectations.push(added);
        return added;
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PersonalView client={client} state={CONNECTED_STATE} onNotify={() => {}} />);
        await flushMicrotasks();
      });

      // 1. Owner Profile tab: owner.notes.list, owner.notes.add, owner.undo
      await act(async () => {
        findButtonByText(rootEl, 'Owner Profile').click();
        await flushMicrotasks();
      });
      expect(client.calls.some((c) => c.method === 'owner.notes.list')).toBe(true);
      expect(rootEl.textContent).toContain('Prefers concise diffs');

      await act(async () => {
        fireChange(findByAriaLabel(rootEl, 'Owner note section'), 'work');
        fireChange(findByAriaLabel(rootEl, 'Owner note disclosure'), 'closed');
        fireChange(findByAriaLabel(rootEl, 'Owner note text'), 'On-call on Tuesdays');
      });
      await act(async () => {
        findButtonByText(rootEl, 'Add Note').click();
        await flushMicrotasks();
      });
      const addNoteCall = client.calls.find((c) => c.method === 'owner.notes.add');
      expect(addNoteCall?.params).toEqual({
        section: 'work',
        text: 'On-call on Tuesdays',
        disclosure: 'closed',
      });

      await act(async () => {
        findButtonByText(rootEl, 'Undo Last Change').click();
        await flushMicrotasks();
      });
      expect(client.calls.some((c) => c.method === 'owner.undo')).toBe(true);

      // 2. Dates tab: occasions.plans.{list,save,delete}
      await act(async () => {
        findButtonByText(rootEl, 'Dates').click();
        await flushMicrotasks();
      });
      expect(client.calls.some((c) => c.method === 'occasions.plans.list')).toBe(true);
      expect(rootEl.textContent).toContain('Tokyo Summit');

      for (const [field, value] of [
        ['Name of the plan', 'Kyoto Trip'],
        ['First day of the plan', '2026-11-10'],
        ['Where the plan goes to', 'Kyoto'],
      ] as const) await act(async () => {
        fireChange(findByAriaLabel(rootEl, field), value);
      });
      await act(async () => {
        findButtonByText(rootEl, 'Add Plan').click();
        await flushMicrotasks();
      });
      const savePlanCall = client.calls.find((c) => c.method === 'occasions.plans.save');
      expect(savePlanCall?.params).toEqual({
        title: 'Kyoto Trip',
        startIso: '2026-11-10',
        destination: 'Kyoto',
      });

      await act(async () => {
        findByAriaLabel(rootEl, 'Delete Tokyo Summit').click();
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Delete Plan').click();
        await flushMicrotasks();
      });
      expect(client.calls.find((c) => c.method === 'occasions.plans.delete')?.params).toEqual({ id: 'plan_1' });

      // 3. Mail tab: email.expectations.{list,add}
      await act(async () => {
        findButtonByText(rootEl, 'Mail').click();
        await flushMicrotasks();
      });
      expect(client.calls.some((c) => c.method === 'email.expectations.list')).toBe(true);

      await act(async () => {
        fireChange(findByAriaLabel(rootEl, 'Email expectation label'), 'Invoice Reply');
        fireChange(findByAriaLabel(rootEl, 'Email expectation from pattern'), 'billing.acme.test');
        fireChange(findByAriaLabel(rootEl, 'Email expectation subject pattern'), 'invoice');
      });
      await act(async () => {
        findButtonByText(rootEl, 'Add Expectation').click();
        await flushMicrotasks();
      });
      const addExpCall = client.calls.find((c) => c.method === 'email.expectations.add');
      expect(addExpCall?.params?.['label']).toBe('Invoice Reply');
      expect(addExpCall?.params?.['fromPattern']).toBe('billing.acme.test');
      expect(addExpCall?.params?.['subjectPattern']).toBe('invoice');
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('InspectorPanels wires fleet.pause, fleet.resume, delegate.spawn cluster placement, and github.pr.review', async () => {
    const { rootEl } = installMiniDom();
    const fleetState: ClientRuntimeState = {
      ...CONNECTED_STATE,
      fleet: [
        {
          id: 'node_running',
          sessionId: 'sess_1',
          kind: 'subagent',
          driverId: 'native',
          label: 'Active Worker',
          status: 'running',
          isBackgroundService: false,
          updatedAt: Date.now(),
        },
        {
          id: 'node_paused',
          sessionId: 'sess_2',
          kind: 'subagent',
          driverId: 'native',
          label: 'Paused Worker',
          status: 'waiting',
          isBackgroundService: false,
          updatedAt: Date.now(),
        },
      ],
    };
    const client = new MockUiClient(
      {
        'fleet.pause': () => ({ ok: true }),
        'fleet.resume': () => ({ ok: true }),
        'delegate.spawn': () => ({ sessionId: 'sess_remote_1', hostNodeId: 'gpu-box' }),
        'git.status': () => ({ branch: 'main', dirty: false, totalAdditions: 0, totalDeletions: 0, files: [] }),
        'git.diff': () => ({ diff: '' }),
        'git.worktree.list': () => ({ worktrees: [] }),
        'github.pr.review': () => ({ id: 99, state: 'APPROVED', url: 'https://github.com/acme/repo/pull/7' }),
      },
      fleetState,
    );

    const root = createRoot(toDomContainer(rootEl));
    try {
      // 1. Fleet tab: Pause + Resume + Subagent Cluster Placement
      await act(async () => {
        root.render(
          <InspectorPanels
            client={client}
            state={fleetState}
            activeTab="fleet"
            onSelectTab={() => {}}
            activeCwd="/tmp/repo"
            activeProjectId="proj_1"
            activeSessionId="sess_main"
            onClose={() => {}}
            onNotify={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      await act(async () => {
        findButtonByText(rootEl, 'Pause').click();
        findButtonByText(rootEl, 'Resume').click();
        await flushMicrotasks();
      });
      expect(client.calls.find((c) => c.method === 'fleet.pause')?.params).toEqual({ nodeId: 'node_running' });
      expect(client.calls.find((c) => c.method === 'fleet.resume')?.params).toEqual({ nodeId: 'node_paused' });

      const titleInput = rootEl.querySelector('input[placeholder="Subagent task title..."]')!;
      const promptArea = rootEl.querySelector('textarea[placeholder="Prompt for child subagent..."]')!;
      await act(async () => {
        fireChange(titleInput, 'GPU Run');
        fireChange(promptArea, 'Execute CUDA tests');
        fireChange(findByAriaLabel(rootEl, 'Target cluster node ID'), 'gpu-box');
        fireChange(findByAriaLabel(rootEl, 'Required cluster capabilities'), 'gpu, docker');
        fireCheckbox(findByAriaLabel(rootEl, 'Fallback local if remote node unavailable'), false);
      });
      await act(async () => {
        findButtonByText(rootEl, 'Spawn Subagent').click();
        await flushMicrotasks();
      });
      expect(client.calls.find((c) => c.method === 'delegate.spawn')?.params).toEqual({
        projectId: 'proj_1',
        parentSessionId: 'sess_main',
        title: 'GPU Run',
        prompt: 'Execute CUDA tests',
        driverId: 'native',
        targetNodeId: 'gpu-box',
        placement: {
          nodeId: 'gpu-box',
          requiredCapabilities: ['gpu', 'docker'],
          fallbackLocal: false,
        },
      });

      // 2. Git tab: Submit PR Review (`github.pr.review`)
      await act(async () => {
        root.render(
          <InspectorPanels
            client={client}
            state={fleetState}
            activeTab="git"
            onSelectTab={() => {}}
            activeCwd="/tmp/repo"
            activeProjectId="proj_1"
            activeSessionId="sess_main"
            onClose={() => {}}
            onNotify={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      const repoInput = rootEl.querySelector('input[placeholder="owner/repo"]')!;
      await act(async () => {
        fireChange(repoInput, 'acme/repo');
        fireChange(findByAriaLabel(rootEl, 'PR number for review'), '7');
        fireChange(findByAriaLabel(rootEl, 'PR review verdict'), 'APPROVE');
        fireChange(findByAriaLabel(rootEl, 'PR review body'), 'LGTM!');
      });
      await act(async () => {
        findButtonByText(rootEl, 'Submit PR Review').click();
        await flushMicrotasks();
      });
      expect(client.calls.find((c) => c.method === 'github.pr.review')?.params).toEqual({
        owner: 'acme',
        repo: 'repo',
        number: 7,
        event: 'APPROVE',
        body: 'LGTM!',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('AutomationView Workflow Step editor sends schema-compliant cluster placement to workflows.define', async () => {
    const { rootEl } = installMiniDom();
    const client = new MockUiClient({
      'workflows.list': () => ({ workflows: [] }),
      'workflows.runs': () => ({ runs: [] }),
      'workflows.define': () => ({ id: 'wf-gpu' }),
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <AutomationView
            client={client}
            state={CONNECTED_STATE}
            activeCwd="/tmp/repo"
            initialTab="workflows"
            onNotify={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      await act(async () => {
        fireChange(rootEl.querySelector('input[placeholder="Workflow ID (e.g. release-check)"]')!, 'wf-gpu');
        fireChange(rootEl.querySelector('input[placeholder="Display name"]')!, 'GPU Pipeline');
        fireChange(findByAriaLabel(rootEl, 'Step 1 name'), 'Train');
        fireChange(findByAriaLabel(rootEl, 'Step 1 prompt'), 'Run training');
        fireChange(findByAriaLabel(rootEl, 'Step 1 target node ID'), 'worker-a100');
        fireChange(findByAriaLabel(rootEl, 'Step 1 required capabilities'), 'gpu, high-mem');
        fireChange(findByAriaLabel(rootEl, 'Step 1 placement affinity'), 'require-remote');
        fireCheckbox(findByAriaLabel(rootEl, 'Step 1 fallback local'), false);
      });
      await act(async () => {
        findButtonByText(rootEl, 'Save Workflow').click();
        await flushMicrotasks();
      });

      const defineCall = client.calls.find((c) => c.method === 'workflows.define');
      expect(defineCall?.params).toEqual({
        id: 'wf-gpu',
        name: 'GPU Pipeline',
        maxConcurrency: 4,
        steps: [
          {
            id: 'step-1',
            name: 'Train',
            kind: 'prompt',
            prompt: 'Run training',
            placement: {
              nodeId: 'worker-a100',
              requiredCapabilities: ['gpu', 'high-mem'],
              affinity: 'require-remote',
              fallbackLocal: false,
            },
          },
        ],
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('SessionOpsPanel refuses chunked handoff when crypto.subtle is unavailable instead of sending all-zero SHA-256', async () => {
    const { rootEl } = installMiniDom();
    const notifications: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const client = new MockUiClient({});

    const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      value: {},
      configurable: true,
      writable: true,
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <SessionOpsPanel
            client={client}
            state={CONNECTED_STATE}
            activeSessionId="sess_1"
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      await act(async () => {
        findButtonByText(rootEl, 'Handoff').click();
        await flushMicrotasks();
      });

      const payloadArea = rootEl.querySelector('textarea')!;
      const checkboxes = rootEl.querySelectorAll('input[type="checkbox"]');
      const chunkedToggle = checkboxes[checkboxes.length - 1]!;
      await act(async () => {
        fireChange(payloadArea, '{"sourceSessionId":"sess_1","title":"Handed Off","messages":[]}');
        fireCheckbox(chunkedToggle, true);
      });
      await act(async () => {
        findButtonByText(rootEl, 'Receive Handoff').click();
        await flushMicrotasks();
      });

      expect(client.calls.some((c) => c.method === 'session.handoff.init')).toBe(false);
      expect(notifications.some((n) => n.tone === 'error' && n.msg.includes('secure context'))).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      if (origCryptoDesc) {
        Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
      }
    }
  });
});
