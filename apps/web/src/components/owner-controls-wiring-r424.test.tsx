import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { LibraryView } from './LibraryView.tsx';
import { PersonalView } from './PersonalView.tsx';
import { PlacesView } from './PlacesView.tsx';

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

class MockOwnerControlsClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubRoute: ClientRoute;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
    this.stubRoute = {
      id: 'local',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
    };
  }

  override getState(): ClientRuntimeState {
    return CONNECTED_STATE;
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
  const notRe = /:not\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = notRe.exec(s)) !== null) {
    if (matchesSelector(el, m[1]!)) return false;
  }
  rest = rest.replace(notRe, '').trim();
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  for (const am of rest.matchAll(attrRe)) {
    const attrName = am[1]!.toLowerCase();
    const expected = am[2];
    if (attrName === 'disabled') {
      if (!el.disabled && !el.hasAttribute('disabled')) return false;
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
  get tabIndex(): number {
    const raw = this.attributes.get('tabindex');
    return raw === undefined ? -1 : Number(raw);
  }
  set tabIndex(v: number) {
    this.attributes.set('tabindex', String(v));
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
    this.ownerDocument.invokeListeners(new MiniEvent('focusin', { bubbles: true }), true);
  }
  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
  getBoundingClientRect(): { top: number; left: number; bottom: number; right: number; width: number; height: number } {
    return { top: 0, left: 0, bottom: 24, right: 120, width: 120, height: 24 };
  }
}

class MiniStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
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
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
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
    return tag.toLowerCase() === 'iframe' ? new MiniIFrameElement('iframe', this) : new MiniElement(tag, this);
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

function fireCheckboxChange(input: MiniElement, nextChecked: boolean): void {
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

/** The field that stands under a label. */
function findField(root: MiniElement, tag: 'input' | 'textarea', label: string): MiniElement {
  const found = root.querySelectorAll('label').find((one) => one.textContent.startsWith(label))?.querySelector(tag);
  if (!found) throw new Error(`No ${tag} under the label "${label}".`);
  return found;
}

function installMiniDom(): { readonly win: MiniWindow; readonly doc: MiniDocument; readonly rootEl: MiniElement } {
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

  return { win, doc, rootEl };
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

describe('R424-B4 Owner Controls Wiring', () => {
  test('PersonalView Calendar wires calendar.rsvp and calendar.importIcs and refreshes events', async () => {
    const { doc, rootEl } = installMiniDom();
    let rangeFetches = 0;
    const events: Array<{
      id: string;
      title: string;
      startIso: string;
      endIso: string;
      attendees: Array<{ email: string; status: 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION' }>;
    }> = [
      {
        id: 'ev_design_sync',
        title: 'Design Review',
        startIso: '2026-06-01T15:00:00.000Z',
        endIso: '2026-06-01T16:00:00.000Z',
        attendees: [{ email: 'owner@example.test', status: 'NEEDS-ACTION' }],
      },
    ];

    const client = new MockOwnerControlsClient({
      'calendar.range': () => {
        rangeFetches += 1;
        return { events: [...events] };
      },
      'calendar.accounts.list': () => ({
        accounts: [{ id: 'acc_1', label: 'Primary', provider: 'google-oauth', emailOrUser: 'owner@example.test' }],
      }),
      'calendar.subscriptions.list': () => ({ subscriptions: [] }),
      'calendar.rsvp': (params) => {
        const status = String(params?.['status']) as 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';
        const email = String(params?.['attendeeEmail']);
        events[0] = { ...events[0]!, attendees: [{ email, status }] };
        return events[0];
      },
      'calendar.importIcs': () => {
        events.push({
          id: 'ev_ics_1',
          title: 'Imported Summit',
          startIso: '2026-06-02T10:00:00.000Z',
          endIso: '2026-06-02T11:00:00.000Z',
          attendees: [],
        });
        return { imported: 1 };
      },
    });

    const notices: string[] = [];
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PersonalView client={client} state={CONNECTED_STATE} onNotify={(m) => notices.push(m)} />);
        await flushMicrotasks();
      });

      expect(rangeFetches).toBe(1);
      expect(doc.body.textContent).toContain('Design Review');

      // Accept with the address of the linked account
      const acceptBtn = findByAriaLabel(doc.body, 'Accept: Design Review');
      await act(async () => {
        acceptBtn.click();
        await flushMicrotasks();
      });
      const rsvpCall = client.calls.find((c) => c.method === 'calendar.rsvp');
      expect(rsvpCall?.params).toEqual({
        eventId: 'ev_design_sync',
        attendeeEmail: 'owner@example.test',
        status: 'ACCEPTED',
      });
      expect(rangeFetches).toBe(2);

      // Answer "Maybe" with another address
      const rsvpEmailInput = findByAriaLabel(doc.body, 'Answer invitations as');
      await act(async () => {
        fireChange(rsvpEmailInput, 'alt@example.test');
        await flushMicrotasks();
      });
      const tentativeBtn = findByAriaLabel(doc.body, 'Maybe: Design Review');
      await act(async () => {
        tentativeBtn.click();
        await flushMicrotasks();
      });
      const rsvpCalls = client.calls.filter((c) => c.method === 'calendar.rsvp');
      expect(rsvpCalls[1]?.params).toEqual({
        eventId: 'ev_design_sync',
        attendeeEmail: 'alt@example.test',
        status: 'TENTATIVE',
      });
      expect(rangeFetches).toBe(3);

      // Import ICS payload
      const icsSample = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Imported Summit\r\nDTSTART:20260602T100000Z\r\nDTEND:20260602T110000Z\r\nEND:VEVENT\r\nEND:VCALENDAR';
      const calIdInput = findField(doc.body, 'input', 'Calendar the events go to');
      const icsTextarea = findField(doc.body, 'textarea', 'Or paste the text of an .ics file');
      await act(async () => {
        fireChange(calIdInput, 'team-cal');
        fireChange(icsTextarea, icsSample);
        await flushMicrotasks();
      });
      const importBtn = findButtonByText(doc.body, 'Import Text');
      await act(async () => {
        importBtn.click();
        await flushMicrotasks();
      });

      const importCall = client.calls.find((c) => c.method === 'calendar.importIcs');
      expect(importCall?.params).toEqual({
        ics: icsSample,
        calendarId: 'team-cal',
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      expect(rangeFetches).toBe(4);
      expect(doc.body.textContent).toContain('Imported Summit');
    } finally {
      act(() => root.unmount());
    }
  });

  test('PersonalView Occasions wires occasions.edit, occasions.gifts.list, and occasions.gifts.add', async () => {
    const { doc, rootEl } = installMiniDom();
    const occasions = [
      {
        id: 'occ_alex',
        title: "Alex's Birthday",
        kind: 'birthday' as const,
        month: 4,
        day: 12,
        actionKind: 'gift-giving' as const,
        notes: 'Likes coffee',
      },
    ];
    const gifts: Array<{ id: string; occasionId: string; year: number; item: string; priceUsd?: number; notes?: string; createdAt: number }> = [
      { id: 'gift_1', occasionId: 'occ_alex', year: 2025, item: 'Pour-over kettle', priceUsd: 65, createdAt: 1_700_000_000_000 },
    ];

    const client = new MockOwnerControlsClient({
      'calendar.range': () => ({ events: [] }),
      'calendar.accounts.list': () => ({ accounts: [] }),
      'calendar.subscriptions.list': () => ({ subscriptions: [] }),
      'occasions.list': () => ({ occasions: [...occasions] }),
      'occasions.edit': (params) => {
        occasions[0] = {
          ...occasions[0]!,
          title: String(params?.['title'] ?? occasions[0]!.title),
          month: Number(params?.['month'] ?? occasions[0]!.month),
          day: Number(params?.['day'] ?? occasions[0]!.day),
          notes: String(params?.['notes'] ?? ''),
        };
        return occasions[0];
      },
      'occasions.gifts.list': () => ({ gifts: [...gifts] }),
      'occasions.gifts.add': (params) => {
        const created = {
          id: 'gift_2',
          occasionId: String(params?.['occasionId']),
          year: Number(params?.['year']),
          item: String(params?.['item']),
          ...(params?.['priceUsd'] !== undefined ? { priceUsd: Number(params['priceUsd']) } : {}),
          ...(params?.['notes'] !== undefined ? { notes: String(params['notes']) } : {}),
          createdAt: 1_710_000_000_000,
        };
        gifts.push(created);
        return created;
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PersonalView client={client} state={CONNECTED_STATE} onNotify={() => {}} />);
        await flushMicrotasks();
      });

      await act(async () => {
        findButtonByText(doc.body, 'Dates').click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain("Alex's Birthday");

      // Open inline edit and submit occasions.edit
      await act(async () => {
        findByAriaLabel(doc.body, "Edit Alex's Birthday").click();
        await flushMicrotasks();
      });
      for (const [field, value] of [
        ["Name of Alex's Birthday", "Alex's Milestone Birthday"],
        ["Month of Alex's Birthday", '5'],
        ["Day of Alex's Birthday", '14'],
        ["Notes on Alex's Birthday", 'Likes espresso'],
      ] as const) await act(async () => {
        fireChange(findByAriaLabel(doc.body, field), value);
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Save Changes').click();
        await flushMicrotasks();
      });

      const editCall = client.calls.find((c) => c.method === 'occasions.edit');
      expect(editCall?.params).toEqual({
        id: 'occ_alex',
        title: "Alex's Milestone Birthday",
        kind: 'birthday',
        month: 5,
        day: 14,
        actionKind: 'gift-giving',
        notes: 'Likes espresso',
      });
      expect(doc.body.textContent).toContain("Alex's Milestone Birthday");

      // Open Gifts panel -> loads occasions.gifts.list
      await act(async () => {
        findByAriaLabel(doc.body, "Gifts for Alex's Milestone Birthday").click();
        await flushMicrotasks();
      });
      const listGiftsCall = client.calls.find((c) => c.method === 'occasions.gifts.list');
      expect(listGiftsCall?.params).toEqual({ occasionId: 'occ_alex' });
      expect(doc.body.textContent).toContain('Pour-over kettle');

      // Record a new gift -> calls occasions.gifts.add and refreshes gifts list
      for (const [field, value] of [
        ['Year of the gift', '2026'],
        ['Gift', 'Burr grinder'],
        ['Price of the gift in dollars', '149.5'],
        ['Notes on the gift', 'Matte black'],
      ] as const) await act(async () => {
        fireChange(findByAriaLabel(doc.body, field), value);
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Add Gift').click();
        await flushMicrotasks();
      });

      const addGiftCall = client.calls.find((c) => c.method === 'occasions.gifts.add');
      expect(addGiftCall?.params).toEqual({
        occasionId: 'occ_alex',
        year: 2026,
        item: 'Burr grinder',
        priceUsd: 149.5,
        notes: 'Matte black',
      });
      expect(client.calls.filter((c) => c.method === 'occasions.gifts.list').length).toBe(2);
      expect(doc.body.textContent).toContain('Burr grinder');
    } finally {
      act(() => root.unmount());
    }
  });

  test('PersonalView Payments wires payments.windows.cancel on pending and approved windows only', async () => {
    const { doc, rootEl } = installMiniDom();
    const windows = [
      {
        id: 'win_pending',
        sessionId: 'sess_1',
        profileId: 'pay_1',
        merchantName: 'Acme Store',
        merchantDomain: 'acme.example',
        summary: 'USB-C Dock',
        currency: 'USD',
        totalMinor: 4999,
        amountUsd: 49.99,
        state: 'pending_approval',
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_600_000,
      },
      {
        id: 'win_approved',
        sessionId: 'sess_1',
        profileId: 'pay_1',
        merchantName: 'Beta Shop',
        merchantDomain: 'beta.example',
        summary: 'Keyboard',
        currency: 'USD',
        totalMinor: 12_000,
        amountUsd: 120,
        state: 'approved',
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_600_000,
      },
      {
        id: 'win_confirmed',
        sessionId: 'sess_1',
        profileId: 'pay_1',
        merchantName: 'Done Mart',
        merchantDomain: 'done.example',
        summary: 'Completed Order',
        currency: 'USD',
        totalMinor: 1900,
        amountUsd: 19,
        state: 'confirmed',
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_600_000,
      },
    ];

    const client = new MockOwnerControlsClient({
      'calendar.range': () => ({ events: [] }),
      'calendar.accounts.list': () => ({ accounts: [] }),
      'calendar.subscriptions.list': () => ({ subscriptions: [] }),
      'payments.listProfiles': () => ({ profiles: [] }),
      'payments.addresses.list': () => ({ addresses: [] }),
      'payments.standing.list': () => ({ rules: [] }),
      'payments.windows.list': () => ({ windows: [...windows] }),
      'payments.windows.cancel': (params) => {
        const wid = String(params?.['windowId']);
        const idx = windows.findIndex((w) => w.id === wid);
        if (idx >= 0) windows[idx] = { ...windows[idx]!, state: 'cancelled' };
        return windows[idx];
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<PersonalView client={client} state={CONNECTED_STATE} onNotify={() => {}} />);
        await flushMicrotasks();
      });

      await act(async () => {
        findButtonByText(doc.body, 'Payments').click();
        await flushMicrotasks();
      });

      // Terminal confirmed window has NO Cancel button
      expect(doc.body.querySelector('[aria-label="Cancel: the purchase at Done Mart"]')).toBeNull();

      // Active approved window HAS Cancel button and calls payments.windows.cancel
      const cancelApproved = findByAriaLabel(doc.body, 'Cancel: the purchase at Beta Shop');
      await act(async () => {
        cancelApproved.click();
        await flushMicrotasks();
      });
      const cancelCall = client.calls.find((c) => c.method === 'payments.windows.cancel');
      expect(cancelCall?.params).toEqual({ windowId: 'win_approved' });
      expect(client.calls.filter((c) => c.method === 'payments.windows.list').length).toBe(2);
      // Once cancelled, the cancel button disappears on Beta Shop
      expect(doc.body.querySelector('[aria-label="Cancel: the purchase at Beta Shop"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });

  test('LibraryView Skills wires skills.delete (DB-only), skills.ledger, and skills.rollback', async () => {
    const { doc, rootEl } = installMiniDom();
    const skills = [
      {
        id: 'skill_db_1',
        name: 'Release Checklist',
        description: 'DB-backed release helper',
        path: 'db://mod_skills/skill_db_1',
        enabled: true,
        reviewState: 'approved' as const,
        sourceTier: 'db',
      },
      {
        id: 'skill_ws_1',
        name: 'Workspace Lint',
        description: 'Workspace file skill',
        path: '/repo/.goodvibes/skills/lint/SKILL.md',
        enabled: true,
        reviewState: 'approved' as const,
        sourceTier: 'workspace',
      },
    ];
    const ledgerEntries: Array<{
      readonly entryId: string;
      readonly seq: number;
      readonly skillId: string;
      readonly action: string;
      readonly prevSha256: string | null;
      readonly nextSha256: string | null;
      readonly sourceTier: string;
      readonly sourcePath: string;
      readonly actor: string;
      readonly reason?: string | undefined;
      readonly rollbackOfEntryId?: string | undefined;
      readonly createdAt: number;
    }> = [
      {
        entryId: 'sled_002',
        seq: 2,
        skillId: 'skill_db_1',
        action: 'update',
        prevSha256: 'aaaa1111bbbb2222',
        nextSha256: 'cccc3333dddd4444',
        sourceTier: 'db',
        sourcePath: 'db://mod_skills/skill_db_1',
        actor: 'admin',
        reason: 'Tightened release steps',
        createdAt: 1_710_000_000_000,
      },
    ];

    const client = new MockOwnerControlsClient({
      'memory.list': () => ({ memories: [] }),
      'memory.consolidation.receipts': () => ({ receipts: [] }),
      'skills.discover': () => ({ skills }),
      'skills.list': () => ({ skills: [...skills] }),
      'skills.proposals.list': () => ({ proposals: [] }),
      'skills.ledger': () => ({ entries: [...ledgerEntries] }),
      'skills.rollback': (params) => {
        ledgerEntries.unshift({
          entryId: 'sled_003',
          seq: 3,
          skillId: 'skill_db_1',
          action: 'rollback',
          prevSha256: 'cccc3333dddd4444',
          nextSha256: 'aaaa1111bbbb2222',
          sourceTier: 'db',
          sourcePath: 'db://mod_skills/skill_db_1',
          actor: String(params?.['actor'] ?? 'webui'),
          rollbackOfEntryId: String(params?.['entryId']),
          createdAt: 1_710_000_050_000,
        });
        return { rolledBackEntryId: params?.['entryId'] };
      },
      'skills.delete': (params) => {
        const idx = skills.findIndex((s) => s.id === params?.['id']);
        if (idx >= 0) skills.splice(idx, 1);
        return { deleted: idx >= 0 };
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <LibraryView
            client={client}
            state={CONNECTED_STATE}
            activeCwd="/repo"
            onNotify={() => {}}
            onInsertPrompt={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      await act(async () => {
        findButtonByText(doc.body, 'Skills').click();
        await flushMicrotasks();
      });

      // Workspace skill has NO Delete button; DB-backed skill DOES
      expect(doc.body.querySelector('[aria-label="Delete skill Workspace Lint"]')).toBeNull();
      expect(doc.body.querySelector('[aria-label="Delete skill Release Checklist"]')).not.toBeNull();

      // Open History -> calls skills.ledger
      await act(async () => {
        findByAriaLabel(doc.body, 'History for skill Release Checklist').click();
        await flushMicrotasks();
      });
      const ledgerCall = client.calls.find((c) => c.method === 'skills.ledger');
      expect(ledgerCall?.params).toEqual({ skillId: 'skill_db_1', project: '', limit: 100, offset: 0 });
      expect(doc.body.textContent).toContain('sled_002');

      // Click Rollback -> confirm dialog -> calls skills.rollback and refreshes
      await act(async () => {
        findByAriaLabel(doc.body, 'Go back to before change 2 of Release Checklist').click();
        await flushMicrotasks();
      });
      const rollbackDialog = doc.body.querySelector('[role="alertdialog"]');
      expect(rollbackDialog).not.toBeNull();
      const confirmRollbackBtn = rollbackDialog!.querySelector('.gv-btn-danger');
      expect(confirmRollbackBtn).not.toBeNull();
      await act(async () => {
        confirmRollbackBtn!.click();
        await flushMicrotasks();
      });
      const rollbackCall = client.calls.find((c) => c.method === 'skills.rollback');
      expect(rollbackCall?.params).toEqual({ entryId: 'sled_002', actor: 'webui' });
      expect(client.calls.filter((c) => c.method === 'skills.ledger').length).toBe(2);
      expect(doc.body.textContent).toContain('sled_003');

      // Click Delete on DB-backed skill -> confirm dialog -> calls skills.delete and refreshes
      await act(async () => {
        findByAriaLabel(doc.body, 'Delete skill Release Checklist').click();
        await flushMicrotasks();
      });
      const deleteDialog = doc.body.querySelector('[role="alertdialog"]');
      expect(deleteDialog).not.toBeNull();
      const confirmDeleteBtn = deleteDialog!.querySelector('.gv-btn-danger');
      expect(confirmDeleteBtn).not.toBeNull();
      await act(async () => {
        confirmDeleteBtn!.click();
        await flushMicrotasks();
      });
      const deleteCall = client.calls.find((c) => c.method === 'skills.delete');
      expect(deleteCall?.params).toEqual({ id: 'skill_db_1', project: '' });
      expect(doc.body.textContent).not.toContain('Release Checklist');
    } finally {
      act(() => root.unmount());
    }
  });

  test('PlacesView Cluster Mesh Group wires cluster.group.forget and cluster.group.rotateKeys', async () => {
    const { doc, rootEl } = installMiniDom();
    let keyGeneration = 1;
    let members = [
      { nodeId: 'node_local', label: 'Primary Mac', version: '4.2.3', revoked: false },
      { nodeId: 'node_worker_1', label: 'GPU Box', version: '4.2.3', revoked: false },
      { nodeId: 'node_old', label: 'Retired Box', version: '4.2.0', revoked: true },
    ];

    const client = new MockOwnerControlsClient({
      'cluster.status': () => ({
        group: {
          inGroup: true,
          nodeId: 'node_local',
          label: 'Primary Mac',
          version: '4.2.3',
          groupId: 'grp_home',
          groupName: 'home-lab',
          keyGeneration,
          synced: true,
          members: [...members],
        },
        mesh: { listening: null, connectedPeers: [] },
        workerCount: 2,
      }),
      'cluster.listNodes': () => ({ nodes: [] }),
      'cluster.routes': () => ({ routes: [] }),
      'ssh.hosts.list': () => ({ hosts: [] }),
      'tailscale.status': () => ({ installed: false, running: false, peers: [] }),
      'cloudflare.status': () => ({ configured: false }),
      'cluster.group.rotateKeys': (params) => {
        keyGeneration += 1;
        return {
          keyGeneration,
          ...(params?.['rotateJoinKey'] ? { newJoinKey: 'gv_join_rotated_test_key' } : {}),
        };
      },
      'cluster.group.forget': (params) => {
        const target = String(params?.['targetNodeId']);
        keyGeneration += 1;
        members = members.map((m) => (m.nodeId === target ? { ...m, revoked: true } : m));
        return { ok: true, keyGeneration };
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <PlacesView
            client={client}
            state={CONNECTED_STATE}
            initialTab="infra"
            onNotify={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      // Local and already-revoked members do NOT have Forget Member buttons; active remote member DOES
      expect(doc.body.querySelector('[aria-label="Forget cluster member node_local"]')).toBeNull();
      expect(doc.body.querySelector('[aria-label="Forget cluster member node_old"]')).toBeNull();
      expect(doc.body.querySelector('[aria-label="Forget cluster member node_worker_1"]')).not.toBeNull();

      // Toggle "Rotate join key" and click "Rotate Keys"
      const rotateCheckbox = findByAriaLabel(doc.body, 'Rotate join key');
      await act(async () => {
        fireCheckboxChange(rotateCheckbox, true);
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Rotate Keys').click();
        await flushMicrotasks();
      });
      const rotateCall = client.calls.find((c) => c.method === 'cluster.group.rotateKeys');
      expect(rotateCall?.params).toEqual({ rotateJoinKey: true });
      expect(doc.body.textContent).toContain('gv_join_rotated_test_key');
      expect(doc.body.textContent).toContain('gen 2');

      // Enter optional reason and click Forget Member on node_worker_1 -> confirm dialog -> calls cluster.group.forget
      const reasonInput = findByAriaLabel(doc.body, 'Reason for forgetting member');
      await act(async () => {
        fireChange(reasonInput, 'decommissioned');
        await flushMicrotasks();
      });
      await act(async () => {
        findByAriaLabel(doc.body, 'Forget cluster member node_worker_1').click();
        await flushMicrotasks();
      });
      const forgetDialog = doc.body.querySelector('[role="alertdialog"]');
      expect(forgetDialog).not.toBeNull();
      const confirmForgetBtn = forgetDialog!.querySelector('.gv-btn-danger');
      expect(confirmForgetBtn).not.toBeNull();
      await act(async () => {
        confirmForgetBtn!.click();
        await flushMicrotasks();
      });
      const forgetCall = client.calls.find((c) => c.method === 'cluster.group.forget');
      expect(forgetCall?.params).toEqual({
        targetNodeId: 'node_worker_1',
        reason: 'decommissioned',
      });
      expect(doc.body.querySelector('[aria-label="Forget cluster member node_worker_1"]')).toBeNull();
      expect(doc.body.textContent).toContain('gen 3');

      // Also verify manual Forget Member by Node ID form
      await act(async () => {
        fireChange(findByAriaLabel(doc.body, 'Target member node ID to forget'), 'node_manual_peer');
        fireChange(findByAriaLabel(doc.body, 'Reason for forgetting member'), 'lost-laptop');
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Forget').click();
        await flushMicrotasks();
      });
      const manualForgetDialog = doc.body.querySelector('[role="alertdialog"]');
      expect(manualForgetDialog).not.toBeNull();
      const confirmManualForgetBtn = manualForgetDialog!.querySelector('.gv-btn-danger');
      expect(confirmManualForgetBtn).not.toBeNull();
      await act(async () => {
        confirmManualForgetBtn!.click();
        await flushMicrotasks();
      });
      const forgetCalls = client.calls.filter((c) => c.method === 'cluster.group.forget');
      expect(forgetCalls[1]?.params).toEqual({
        targetNodeId: 'node_manual_peer',
        reason: 'lost-laptop',
      });
    } finally {
      act(() => root.unmount());
    }
  });
});
