import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { RefusedError, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import {
  evaluateAppGlobalShortcut,
  evaluateChatSearchKeydown,
  isEditableKeyTarget,
} from '../lib/keyboard-shortcut-guards.ts';
import { savePushDeviceId } from '../lib/push-client.ts';
import { StepUpCancelledError, type StepUpChallengePrompt, type StepUpRpcClient } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ArtifactsPanel } from './ArtifactsPanel.tsx';
import { AutomationView } from './AutomationView.tsx';
import { BranchCompareDrawer } from './BranchCompareDrawer.tsx';
import { InfraView } from './InfraView.tsx';
import { InspectorPanels } from './InspectorPanels.tsx';
import { LibraryView } from './LibraryView.tsx';
import { ModelPicker, resolveProviderDisplayName } from './ModelPicker.tsx';
import { ConnectionGate, ShortcutsModal, ToastStack } from './Overlays.tsx';
import { PersonalView } from './PersonalView.tsx';
import { PhoneNodeView, resolveSelectedPushDeviceId } from './PhoneNodeView.tsx';
import { PlacesView } from './PlacesView.tsx';
import { ProgramModelPicker } from './ProgramModelPicker.tsx';
import { SettingsModal } from './SettingsModal.tsx';

const WEB_SRC = join(import.meta.dir, '..');
const readWebSrc = (rel: string): string => readFileSync(join(WEB_SRC, rel), 'utf8');

const EMPTY_STATE: ClientRuntimeState = {
  ...createInitialClientState(),
  connection: 'connected',
};

const noop = (): void => {};

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM harness for mounting real React 19 components
// ---------------------------------------------------------------------------

interface ListenerRecord {
  readonly fn: (ev: MiniEvent) => void;
  readonly capture: boolean;
}

class MiniEvent {
  readonly type: string;
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(
    type: string,
    init?: {
      key?: string;
      shiftKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      altKey?: boolean;
      bubbles?: boolean;
      cancelable?: boolean;
    },
  ) {
    this.type = type;
    this.key = init?.key ?? '';
    this.shiftKey = init?.shiftKey ?? false;
    this.ctrlKey = init?.ctrlKey ?? false;
    this.metaKey = init?.metaKey ?? false;
    this.altKey = init?.altKey ?? false;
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
    if (v && this.ownerDocument) {
      this.appendChild(new MiniText(v, this.ownerDocument));
    }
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
    let cur = other as MiniNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type: string, fn: (ev: MiniEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
    }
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
    if (win && ev.bubbles) {
      win.invokeWindowListeners(ev, false);
    }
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

function matchesSimpleSelector(el: MiniElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s.includes(',')) {
    return s.split(',').some((part) => matchesSimpleSelector(el, part));
  }
  let rest = s;
  const notRegex = /:not\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = notRegex.exec(s)) !== null) {
    if (matchesSimpleSelector(el, m[1]!)) return false;
  }
  rest = rest.replace(notRegex, '').trim();
  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  for (const am of rest.matchAll(attrRegex)) {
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
  rest = rest.replace(attrRegex, '').trim();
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
  hidden = false;
  disabled = false;
  inert = false;
  isContentEditable = false;
  value = '';
  checked = false;
  selected = false;
  type = '';
  placeholder = '';

  get options(): MiniElement[] {
    return this.querySelectorAll('option');
  }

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

  setAttribute(name: string, value: string): void {
    const k = name.toLowerCase();
    this.attributes.set(k, String(value));
    if (k === 'disabled') this.disabled = true;
    if (k === 'hidden') this.hidden = true;
    if (k === 'inert') this.inert = true;
    if (k === 'value') this.value = String(value);
    if (k === 'type') this.type = String(value);
    if (k === 'placeholder') this.placeholder = String(value);
    if (k === 'contenteditable') this.isContentEditable = value === '' || value === 'true';
  }

  removeAttribute(name: string): void {
    const k = name.toLowerCase();
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'hidden') this.hidden = false;
    if (k === 'inert') this.inert = false;
    if (k === 'contenteditable') this.isContentEditable = false;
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
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (matchesSimpleSelector(child, selector)) out.push(child);
          walk(child);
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

class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement;
  readonly body: MiniElement;
  readonly head: MiniElement;
  readonly defaultView: MiniWindow;
  activeElement: MiniElement;

  constructor(win: MiniWindow) {
    super(9, '#document', null);
    this.ownerDocument = this;
    this.defaultView = win;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns);
  }

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }

  createComment(text: string): MiniComment {
    return new MiniComment(text, this);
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

class MiniStorage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }
}

class MiniIFrameElement extends MiniElement {}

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
    protocol: 'https:',
    host: 'phone.tailnet.ts.net',
    hostname: 'phone.tailnet.ts.net',
    origin: 'https://phone.tailnet.ts.net',
    pathname: '/',
    search: '',
    hash: '',
    href: 'https://phone.tailnet.ts.net/',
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
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
    }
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
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
  if (!key) return {};
  return (el as unknown as Record<string, Record<string, unknown>>)[key] ?? {};
}

function fireInputChange(input: MiniElement, nextValue: string): void {
  input.value = nextValue;
  const props = getReactProps(input);
  const onChange = props['onChange'];
  if (typeof onChange === 'function') {
    onChange({ target: input, currentTarget: input });
  }
}

function findButton(root: MiniNode, textMatch: string): MiniElement {
  const buttons = (root as MiniElement).querySelectorAll('button');
  const found = buttons.find((b) => b.textContent.trim().includes(textMatch));
  if (!found) {
    throw new Error(`Button containing "${textMatch}" not found. Available: ${buttons.map((b) => JSON.stringify(b.textContent.trim())).join(', ')}`);
  }
  return found;
}

function findInputByPlaceholder(root: MiniNode, placeholderMatch: string): MiniElement {
  const inputs = (root as MiniElement).querySelectorAll('input');
  const found = inputs.find((i) => (i.getAttribute('placeholder') ?? '').includes(placeholderMatch));
  if (!found) {
    throw new Error(`Input with placeholder containing "${placeholderMatch}" not found.`);
  }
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

function createMiniRoot(rootEl: MiniElement): ReturnType<typeof createRoot> {
  return createRoot(rootEl as unknown as HTMLElement);
}

function makeMockClient(
  callImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  routeUrl = 'wss://phone.tailnet.ts.net/ws',
): GoodVibesClient {
  return {
    call: callImpl,
    getActiveRoute: () => ({ url: routeUrl, httpBaseUrl: 'https://phone.tailnet.ts.net' }),
    onEvent: () => noop,
    subscribe: () => noop,
    getState: () => EMPTY_STATE,
    openDrivers: async () => {},
  } as unknown as GoodVibesClient;
}

afterEach(() => {
  cleanupMiniDom();
});

describe('H2 & L11: Plugin providers without displayName & ModelPicker search fidelity', () => {
  test('resolveProviderDisplayName coalesces displayName -> name -> id safely', () => {
    expect(resolveProviderDisplayName({ id: 'openai', displayName: 'OpenAI' })).toBe('OpenAI');
    expect(resolveProviderDisplayName({ id: 'acme', name: 'Acme LLM (plugin:acme)' })).toBe('Acme LLM (plugin:acme)');
    expect(resolveProviderDisplayName({ id: 'bare-plugin', displayName: undefined, name: '   ' })).toBe('bare-plugin');
  });

  test('ModelPicker renders plugin providers without displayName and filters provider-name / unmatched queries accurately', async () => {
    const { doc, rootEl } = installMiniDom();
    const client = makeMockClient(async (method) => {
      if (method === 'providers.list') {
        return {
          providers: [
            { id: 'anthropic', displayName: 'Anthropic', defaultModels: ['claude-sonnet-4'], configured: true },
            { id: 'groq', displayName: 'Groq', defaultModels: ['llama-3.3-70b-versatile'], configured: true },
            { id: 'acme', name: 'Acme LLM (plugin:acme)', defaultModels: ['acme-v1'], configured: true },
            { id: 'bare-plugin', defaultModels: ['bare-v1'], configured: false },
          ],
        };
      }
      if (method === 'models.catalog') {
        return { models: [], stale: false };
      }
      return {};
    });

    const root = createMiniRoot(rootEl);
    try {
      await act(async () => {
        root.render(
          <ModelPicker
            open
            onClose={noop}
            client={client}
            currentModel="anthropic/claude-sonnet-4"
            reasoningEffort="medium"
            onSelectModel={noop}
            onChangeReasoningEffort={noop}
          />,
        );
        await flushMicrotasks();
      });

      // H2: plugin providers render without throwing TypeError
      const text = doc.body.textContent;
      expect(text).toContain('Acme LLM (plugin:acme)');
      expect(text).toContain('bare-plugin');

      // L11: searching by provider name "groq" shows Groq's models, NOT previously selected Anthropic's models
      const searchInput = findInputByPlaceholder(doc.body, 'Search providers and models');
      await act(async () => {
        fireInputChange(searchInput, 'groq');
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('groq/llama-3.3-70b-versatile');
      expect(doc.body.textContent).not.toContain('anthropic/claude-sonnet-4');

      // L11: searching an unmatched query shows empty results, NOT Anthropic's or Groq's models
      await act(async () => {
        fireInputChange(searchInput, 'zzzzz-no-match');
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('No preset models listed');
      expect(doc.body.textContent).not.toContain('anthropic/claude-sonnet-4');
      expect(doc.body.textContent).not.toContain('groq/llama-3.3-70b-versatile');
    } finally {
      act(() => root.unmount());
    }
  });

  test('a program\'s picker shows its last list at once, then the one it gives now, names a model the account no longer has, and sends back the program\'s own id', async () => {
    const { doc, rootEl } = installMiniDom();
    const asked: unknown[] = [];
    let answer: (list: unknown) => void = noop;
    const client = makeMockClient((method, params) => {
      asked.push([method, params]);
      return params?.['saved']
        ? Promise.resolve({ driverId: 'claude-code', stale: true, models: [{ id: 'opus', displayName: 'Opus (saved)' }] })
        : new Promise((resolve) => { answer = resolve; });
    });
    const picked: Array<string | undefined> = [];
    const root = createMiniRoot(rootEl);
    try {
      await act(async () => {
        root.render(
          <ProgramModelPicker
            client={client}
            program={{ driverId: 'claude-code' }}
            programName="Claude Code"
            currentModel="claude-retired-1"
            onClose={noop}
            onSelectModel={(modelId) => { picked.push(modelId); }}
            options={undefined}
            onChooseOption={noop}
            onOpenOptions={noop}
            onSignIn={noop}
          />,
        );
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('Opus (saved)');

      await act(async () => {
        answer({ driverId: 'claude-code', stale: false, models: [{ id: 'sonnet[1m]', displayName: 'Sonnet, long context' }] });
        await flushMicrotasks();
      });
      expect(doc.body.textContent).not.toContain('Opus (saved)');
      expect(doc.body.textContent).toContain('claude-retired-1, which is not among the models Claude Code lists for your account');
      const row = [...doc.body.querySelectorAll('button')].find((button) => button.textContent.includes('Sonnet, long context'));
      act(() => row?.click());
      expect(picked).toEqual(['sonnet[1m]']);
      expect(asked).toEqual([
        ['drivers.models', { driverId: 'claude-code', saved: true }],
        ['drivers.models', { driverId: 'claude-code' }],
      ]);
    } finally {
      act(() => root.unmount());
    }
  });

  test('SettingsModal renders plugin providers without displayName cleanly (no blank strong tags)', async () => {
    const { doc, rootEl } = installMiniDom();
    const client = makeMockClient(async (method) => {
      if (method === 'providers.list') {
        return {
          providers: [
            { id: 'acme', name: 'Acme LLM (plugin:acme)', defaultModels: ['acme-v1'], configured: true },
            { id: 'bare-plugin', defaultModels: ['bare-v1'], configured: false },
          ],
        };
      }
      if (method === 'modules.list') return { modules: [] };
      if (method === 'settings.list') return { settings: {} };
      if (method === 'permissions.rules.list') return { rules: [] };
      if (method === 'permissions.neverRun.list') return { patterns: [] };
      if (method === 'voice.providers') return { providers: [] };
      if (method === 'drivers.usage') return { usage: [] };
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <SettingsModal
            open
            initialSection="providers"
            onClose={noop}
            client={client}
            state={EMPTY_STATE}
            activeCwd="/tmp/repo"
            reasoningEffort="medium"
            onChangeReasoningEffort={noop}
            theme="dark"
            density="comfortable"
            reducedMotion={false}
            onChangeTheme={noop}
            onChangeDensity={noop}
            onChangeReducedMotion={noop}
            onNotify={noop}
          />,
        );
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('Acme LLM (plugin:acme)');
      expect(doc.body.textContent).toContain('bare-plugin');
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('H4: ConnectionGate Passkey Step-Up Dismiss button & defensive non-string guard', () => {
  test('ConnectionGate Dismiss button invokes onDismissStepUp with 0 arguments (never SyntheticBaseEvent)', () => {
    const { doc, rootEl } = installMiniDom();
    const receivedArgs: unknown[][] = [];
    const prompt: StepUpChallengePrompt = {
      promptId: 'stepup_42',
      code: 'STEP_UP_REQUIRED',
      method: 'POST',
      path: '/rpc/settings.set',
      reason: 'Confirm passkey to update settings',
    };

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      act(() => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            stepUpPrompt={prompt}
            onDismissStepUp={(...args: unknown[]) => {
              receivedArgs.push(args);
            }}
            onReconnect={noop}
          />,
        );
      });

      const dismissBtn = findButton(doc.body, 'Dismiss');
      act(() => {
        dismissBtn.click();
      });

      expect(receivedArgs.length).toBe(1);
      expect(receivedArgs[0]).toEqual([]);
    } finally {
      act(() => root.unmount());
    }
  });

  test('useStepUpRpc handleCancel defensively ignores non-string event objects and cancels pending RPC', async () => {
    const { rootEl } = installMiniDom();
    const stepUpClient: StepUpRpcClient = {
      call: async () => {
        throw new Error(
          JSON.stringify({
            code: 'STEP_UP_REQUIRED',
            reason: 'Passkey required',
          }),
        );
      },
    };

    let hookApi!: ReturnType<typeof useStepUpRpc>;
    function Harness() {
      hookApi = useStepUpRpc(stepUpClient);
      return <div />;
    }

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      act(() => {
        root.render(<Harness />);
      });

      let rejectedErr: unknown = null;
      let pendingRpc!: Promise<unknown>;
      await act(async () => {
        pendingRpc = hookApi.callWithStepUp('settings.set', { key: 'a', value: 'b' }).catch((err) => {
          rejectedErr = err;
        });
        await flushMicrotasks();
      });

      expect(hookApi.pendingPrompt).not.toBeNull();
      const promptId = hookApi.pendingPrompt!.promptId!;

      // Passing a mismatched string promptId must NOT cancel
      act(() => {
        hookApi.handleCancel('stepup_wrong_id');
      });
      expect(hookApi.pendingPrompt?.promptId).toBe(promptId);

      // Passing a leaked SyntheticBaseEvent-like non-string argument MUST cancel cleanly
      await act(async () => {
        hookApi.handleCancel({ type: 'click', nativeEvent: {} } as unknown as string);
        await pendingRpc;
      });
      expect(hookApi.pendingPrompt).toBeNull();
      expect(rejectedErr).toBeInstanceOf(StepUpCancelledError);
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('H5: QR-paired non-admin phone degrades gracefully on 403 remote.listDevices', () => {
  test('resolveSelectedPushDeviceId preserves saved deviceId on empty/403 list and clears when all listed devices are revoked', () => {
    expect(
      resolveSelectedPushDeviceId({
        devices: [],
        savedDeviceId: 'dev-phone-1',
        previousDeviceId: '',
      }),
    ).toBe('dev-phone-1');

    expect(
      resolveSelectedPushDeviceId({
        devices: [{ id: 'dev-phone-1', name: 'Phone', principalId: 'p1', scopes: ['session:read'], revokedAt: 123 }],
        savedDeviceId: 'dev-phone-1',
        previousDeviceId: 'dev-phone-1',
      }),
    ).toBe('');
  });

  test('PlacesView Phone Node & Remote tabs stay rendered with saved paired deviceId on 403 remote.listDevices', async () => {
    const { doc, rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];
    const client = makeMockClient(async (method) => {
      if (method === 'remote.listDevices') {
        throw new RefusedError('FORBIDDEN', 'Paired device "dev-phone-99" lacks "admin" scope required for "remote.listDevices"');
      }
      return {};
    });
    savePushDeviceId('dev-phone-99', client);

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <PlacesView
            client={client}
            state={EMPTY_STATE}
            initialTab="phone"
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      // Phone Node tab MUST render controls & saved device ID (never blank, zero error toasts)
      const phoneText = doc.body.textContent;
      expect(phoneText).toContain('Mobile PWA & Phone Node Capabilities');
      expect(phoneText).toContain('Local Phone-as-Node Runtime');
      expect(phoneText).toContain('dev-phone-99');
      expect(phoneText).toContain('owner/admin permissions');
      expect(notifications.filter((n) => n.tone === 'error')).toEqual([]);

      // Switch to Remote tab — must also render cleanly with saved deviceId & restriction notice
      const remoteTabBtn = findButton(doc.body, 'Remote & Pairing');
      await act(async () => {
        remoteTabBtn.click();
        await flushMicrotasks();
      });
      const remoteText = doc.body.textContent;
      expect(remoteText).toContain('Remote Device Pairing');
      expect(remoteText).toContain('dev-phone-99');
      expect(remoteText).toContain('owner/admin permissions');
      expect(notifications.filter((n) => n.tone === 'error')).toEqual([]);
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('M12 & M13: ChatView search key guards and App global shortcut modal/contenteditable isolation', () => {
  test('M12: evaluateChatSearchKeydown respects XtermTerminal, inspector, modals, popups, and external inputs', () => {
    const makeEl = (tag: string, ancestors: string[], editable = false): Record<string, unknown> => ({
      tagName: tag,
      isContentEditable: editable,
      closest: (sel: string) => {
        const parts = sel.split(',').map((p) => p.trim());
        return parts.some((p) => ancestors.includes(p)) ? {} : null;
      },
    });
    const docWith = (present: string[]) => ({
      querySelector: (sel: string) => {
        const parts = sel.split(',').map((p) => p.trim());
        return parts.some((p) => present.includes(p)) ? ({} as Element) : null;
      },
    });

    const base = {
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      searchOpen: false,
      modalOpen: false,
      doc: docWith([]),
    };

    // Ctrl+F works on normal chat focus
    expect(evaluateChatSearchKeydown({ ...base, key: 'f', ctrlKey: true, target: makeEl('DIV', []) })).toBe('open');
    // Ctrl+F ignored inside XtermTerminal, Inspector, open modal, or with extra modifiers
    expect(evaluateChatSearchKeydown({ ...base, key: 'f', ctrlKey: true, target: makeEl('TEXTAREA', ['.gv-xterm-host']) })).toBe('ignore');
    expect(evaluateChatSearchKeydown({ ...base, key: 'f', ctrlKey: true, activeElement: makeEl('DIV', ['.gv-inspector']) })).toBe('ignore');
    expect(evaluateChatSearchKeydown({ ...base, key: 'f', ctrlKey: true, modalOpen: true })).toBe('ignore');
    expect(evaluateChatSearchKeydown({ ...base, key: 'f', ctrlKey: true, shiftKey: true })).toBe('ignore');

    // Escape closes search when focused inside the search bar itself
    expect(
      evaluateChatSearchKeydown({
        ...base,
        key: 'Escape',
        searchOpen: true,
        target: makeEl('INPUT', ['[data-chat-search="true"]']),
      }),
    ).toBe('close');

    // Escape is NOT hijacked from XtermTerminal, account menu, slash popup, or external input/contenteditable
    expect(
      evaluateChatSearchKeydown({
        ...base,
        key: 'Escape',
        searchOpen: true,
        target: makeEl('TEXTAREA', ['.gv-xterm-host']),
      }),
    ).toBe('ignore');
    expect(
      evaluateChatSearchKeydown({
        ...base,
        key: 'Escape',
        searchOpen: true,
        target: makeEl('INPUT', []),
      }),
    ).toBe('ignore');
    expect(
      evaluateChatSearchKeydown({
        ...base,
        key: 'Escape',
        searchOpen: true,
        target: makeEl('DIV', []),
        doc: docWith(['.gv-account-menu']),
      }),
    ).toBe('ignore');
    expect(
      evaluateChatSearchKeydown({
        ...base,
        key: 'Escape',
        searchOpen: true,
        target: makeEl('DIV', []),
        doc: docWith(['.gv-slash-popup']),
      }),
    ).toBe('ignore');
  });

  test('M13: evaluateAppGlobalShortcut suppresses all global shortcuts while modals are open and respects isContentEditable', () => {
    const editableDiv = { tagName: 'DIV', isContentEditable: true, closest: () => null };
    const plainDiv = { tagName: 'DIV', isContentEditable: false, closest: () => null };

    expect(isEditableKeyTarget(editableDiv)).toBe(true);
    expect(isEditableKeyTarget(plainDiv)).toBe(false);

    const base = {
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      signedOut: false,
      modalOpen: false,
      target: plainDiv,
    };

    // Normal shortcuts work when no modal is open
    expect(evaluateAppGlobalShortcut({ ...base, key: ',', ctrlKey: true })).toBe('settings');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'k', ctrlKey: true })).toBe('palette');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'n', altKey: true })).toBe('new_chat');
    expect(evaluateAppGlobalShortcut({ ...base, key: '?' })).toBe('shortcuts');

    // `?` is suppressed in contentEditable targets
    expect(evaluateAppGlobalShortcut({ ...base, key: '?', target: editableDiv })).toBe('ignore');

    // ALL shortcuts including Ctrl+, are suppressed when any modal is open
    expect(evaluateAppGlobalShortcut({ ...base, key: ',', ctrlKey: true, modalOpen: true })).toBe('ignore');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'k', ctrlKey: true, modalOpen: true })).toBe('ignore');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'n', altKey: true, modalOpen: true })).toBe('ignore');
    expect(evaluateAppGlobalShortcut({ ...base, key: 'a', ctrlKey: true, shiftKey: true, modalOpen: true })).toBe('ignore');
    expect(evaluateAppGlobalShortcut({ ...base, key: '?', modalOpen: true })).toBe('ignore');
  });
});

describe('M14: GitHub on the repository of the open project', () => {
  test('lists load by themselves, also while a pull request is created, and the form is empty once it is there', async () => {
    const { doc, rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];
    let resolveCreate!: () => void;
    const createDeferred = new Promise<void>((res) => {
      resolveCreate = res;
    });
    const pullRequest = { number: 42, title: 'Fix widget', state: 'open', url: 'https://github.com/acme/app/pull/42' };
    const listed: unknown[] = [];
    let created: unknown;

    const client = makeMockClient(async (method, params) => {
      if (method === 'git.status') return { branch: 'feat/test', ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] };
      if (method === 'git.diff') return { diff: '' };
      if (method === 'git.worktree.list') return { worktrees: [] };
      if (method === 'git.checkpoint.list') return { checkpoints: [] };
      if (method === 'git.remotes') {
        return {
          branch: 'feat/test',
          repositories: [{ remote: 'origin', forge: 'github', server: 'https://github.com', isSetUp: true, mainBranch: 'trunk', owner: 'acme', repo: 'app' }],
        };
      }
      if (method === 'github.pr.create') {
        created = params;
        await createDeferred;
        return pullRequest;
      }
      if (method === 'github.pr.list') {
        listed.push(params);
        return { pullRequests: created ? [pullRequest] : [] };
      }
      if (method === 'github.issues.list') return { issues: [{ number: 5, title: 'Widget is askew', state: 'open', url: 'https://github.com/acme/app/issues/5' }] };
      if (method === 'github.checks') return { checks: [{ name: 'build', status: 'completed', conclusion: 'success' }] };
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <InspectorPanels
            client={client}
            state={EMPTY_STATE}
            activeTab="git"
            onSelectTab={noop}
            activeCwd="/tmp/repo"
            onClose={noop}
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      await act(async () => { await flushMicrotasks(); });
      expect(findInputByPlaceholder(doc.body, 'owner/name').value).toBe('acme/app');
      expect(doc.body.textContent).toContain('No pull requests.');
      expect(doc.body.textContent).toContain('#5 Widget is askew');
      expect(doc.body.textContent).toContain('1 passed');
      expect(listed).toEqual([{ owner: 'acme', repo: 'app', cursor: '' }]);

      const titleInput = findInputByPlaceholder(doc.body, 'New pull request: title');
      await act(async () => fireInputChange(titleInput, 'Fix widget'));
      const form = doc.body.querySelector('form[data-testid="forge-new-pull-request"]');
      const submit = getReactProps(form!)['onSubmit'] as (event: { readonly preventDefault: () => void }) => void;
      await act(async () => {
        submit({ preventDefault: noop });
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('Creating…');
      expect(created).toEqual({ owner: 'acme', repo: 'app', title: 'Fix widget', head: 'feat/test', base: 'trunk' });

      await act(async () => {
        resolveCreate();
        await flushMicrotasks();
      });
      await act(async () => { await flushMicrotasks(); });
      expect(doc.body.textContent).not.toContain('Creating…');
      expect(titleInput.value).toBe('');
      expect(doc.body.textContent).toContain('#42 Fix widget');
      expect(notifications).toEqual([{ msg: 'Created the pull request #42: Fix widget', tone: 'success' }]);
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('M15: Mobile SettingsModal backdrop removes padding for full-viewport fit', () => {
  test('SettingsModal renders gv-settings-backdrop and mobile.css zeroes backdrop padding at <= 900px', () => {
    const html = renderToStaticMarkup(
      <SettingsModal
        open
        onClose={noop}
        client={null}
        state={EMPTY_STATE}
        activeCwd="/tmp/repo"
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        theme="dark"
        density="comfortable"
        reducedMotion={false}
        onChangeTheme={noop}
        onChangeDensity={noop}
        onChangeReducedMotion={noop}
        onNotify={noop}
      />,
    );
    expect(html).toContain('gv-modal-backdrop gv-settings-backdrop');

    const mobileCss = readWebSrc('styles/mobile.css');
    expect(mobileCss).toContain('.gv-modal-backdrop.gv-settings-backdrop');
    expect(mobileCss).toContain('.gv-modal-backdrop:has(.gv-settings-modal)');
    expect(mobileCss).toContain('padding: 0;');
  });
});

describe('L12: BranchCompareDrawer reports session.detail loading & error instead of all-deletions diff', () => {
  test('surfaces error banner with Retry and hides fake deletions when session.detail rejects', async () => {
    const { doc, rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];
    const activeSession: SessionRecord = {
      id: 'sess-a',
      title: 'Branch A',
      projectId: 'proj-1',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const siblingSession: SessionRecord = {
      ...activeSession,
      id: 'sess-b',
      title: 'Branch B',
      parentSessionId: 'sess-a',
    };
    const activeMessages: MessageRecord[] = [
      { id: 'm1', sessionId: 'sess-a', role: 'user', content: 'Hello from Branch A', createdAt: 1, updatedAt: 1, deliveryState: 'sent' },
    ];

    const client = makeMockClient(async (method) => {
      if (method === 'session.detail') {
        throw new Error('Session branch B not found');
      }
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <BranchCompareDrawer
            open
            initialMode="chat"
            onClose={noop}
            client={client}
            activeCwd="/tmp/repo"
            activeSession={activeSession}
            activeMessages={activeMessages}
            branchSiblings={[activeSession, siblingSession]}
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      const bodyText = doc.body.textContent;
      expect(bodyText).toContain('The other chat could not be loaded: Session branch B not found');
      expect(bodyText).toContain('Retry');
      expect(bodyText).not.toContain('Hello from Branch A');
      expect(notifications.some((n) => n.msg.includes('Session branch B not found') && n.tone === 'error')).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('L13: Mutation list/panel refreshes across AutomationView, InfraView, and PersonalView', () => {
  test('AutomationView refreshes Linear and Jira issue lists immediately after create', async () => {
    const { doc, rootEl } = installMiniDom();
    const linearIssues: Array<{ id: string; identifier: string; title: string; state: string; url: string }> = [];
    const jiraIssues: Array<{ id: string; key: string; summary: string; status: string }> = [];

    const client = makeMockClient(async (method, params) => {
      if (method === 'modules.list') {
        return {
          modules: [
            { id: 'tracker-linear', enabled: true },
            { id: 'tracker-jira', enabled: true },
          ],
        };
      }
      if (method === 'linear.teams.list') {
        return { teams: [{ id: 'team-eng', key: 'ENG', name: 'Engineering' }] };
      }
      if (method === 'linear.issues.create') {
        expect(params?.['teamId']).toBe('team-eng');
        linearIssues.push({
          id: 'lin-1',
          identifier: 'ENG-101',
          title: String(params?.['title'] ?? ''),
          state: 'Todo',
          url: 'https://linear.app/eng/issue/ENG-101',
        });
        return { id: 'lin-1' };
      }
      if (method === 'linear.issues.list') {
        return { issues: [...linearIssues] };
      }
      if (method === 'jira.issues.create') {
        const issue = { id: 'jira-1', key: 'ENG-202', summary: String(params?.['summary'] ?? ''), status: 'Open' };
        jiraIssues.push(issue);
        return issue;
      }
      if (method === 'jira.issues.search') {
        return { issues: [...jiraIssues] };
      }
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <AutomationView
            client={client}
            state={EMPTY_STATE}
            activeCwd="/tmp/repo"
            onNotify={noop}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Linear').click();
        await flushMicrotasks();
      });

      await act(async () => {
        fireInputChange(findInputByPlaceholder(doc.body, 'Title of the new issue'), 'Ship release notes');
      });
      const create = async (service: string): Promise<void> => {
        const forms = doc.body.querySelectorAll('form').filter((one) => one.textContent.includes(`New Issue on ${service}`));
        const submit = getReactProps(forms[0]!)['onSubmit'] as (event: { readonly preventDefault: () => void }) => void;
        await act(async () => {
          submit({ preventDefault: noop });
          await flushMicrotasks();
        });
        await act(async () => { await flushMicrotasks(); });
      };
      await create('Linear');
      expect(doc.body.textContent).toContain('ENG-101');
      expect(doc.body.textContent).toContain('Ship release notes');

      // Switch to Jira tab and create a Jira issue
      await act(async () => {
        findButton(doc.body, 'Jira').click();
        await flushMicrotasks();
      });
      await act(async () => {
        fireInputChange(findInputByPlaceholder(doc.body, 'Project, as ENG'), 'ENG');
        fireInputChange(findInputByPlaceholder(doc.body, 'Title of the new issue'), 'Audit mobile layout');
      });
      await create('Jira');
      expect(doc.body.textContent).toContain('ENG-202');
      expect(doc.body.textContent).toContain('Audit mobile layout');
    } finally {
      act(() => root.unmount());
    }
  });

  test('InfraView refreshes Cloudflare tunnels list immediately after tunnel create', async () => {
    const { doc, rootEl } = installMiniDom();
    const tunnels: Array<{ id: string; name: string; status: string }> = [];

    const client = makeMockClient(async (method, params) => {
      if (method === 'modules.list') {
        return { modules: [{ id: 'mod-cloudflare', enabled: true }] };
      }
      if (method === 'cloudflare.tunnels.create') {
        tunnels.push({ id: 'tun-1', name: String(params?.['name'] ?? ''), status: 'healthy' });
        return { id: 'tun-1' };
      }
      if (method === 'cloudflare.tunnels.list') {
        return { tunnels: [...tunnels] };
      }
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <InfraView
            client={client}
            state={EMPTY_STATE}
            onNotify={noop}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Cloudflare').click();
        await flushMicrotasks();
      });

      await act(async () => {
        fireInputChange(findInputByPlaceholder(doc.body, 'Account ID'), 'acct-123');
        fireInputChange(findInputByPlaceholder(doc.body, 'New tunnel name'), 'edge-dev');
      });
      await act(async () => {
        findButton(doc.body, 'Create Tunnel').click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('edge-dev');
      expect(doc.body.textContent).toContain('tun-1');
    } finally {
      act(() => root.unmount());
    }
  });

  test('PersonalView clears stale budgetView and payCheckResult when deleting a payment profile', async () => {
    const { doc, rootEl } = installMiniDom();
    let profiles = [
      { id: 'card-1', label: 'Corp Visa', last4: '4242', expMonth: 9, expYear: 2031, spendLimitUsd: 500 },
    ];

    const client = makeMockClient(async (method) => {
      if (method === 'payments.listProfiles') return { profiles: [...profiles] };
      if (method === 'payments.standing.list') return { rules: [] };
      if (method === 'payments.addresses.list') return { addresses: [] };
      if (method === 'payments.windows.list') return { windows: [] };
      if (method === 'payments.checkSpendCap') return { allowed: true, reason: 'within daily cap' };
      if (method === 'payments.budgetStatus') {
        return { dailySpentUsd: 42.5, monthlySpentUsd: 120.0, recent: [] };
      }
      if (method === 'payments.deleteProfile') {
        profiles = [];
        return { ok: true };
      }
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <PersonalView
            client={client}
            state={EMPTY_STATE}
            onNotify={noop}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Payments').click();
        await flushMicrotasks();
      });

      // Open Budget and Check Cap for Corp Visa
      await act(async () => {
        findButton(doc.body, 'Check Limit').click();
        findButton(doc.body, 'Budget').click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('Budget of Corp Visa');
      expect(doc.body.textContent).toContain('Corp Visa: allowed');

      // Delete Corp Visa via ConfirmDialog
      const delBtn = doc.body.querySelector('button[aria-label="Delete card Corp Visa"]');
      expect(delBtn).not.toBeNull();
      await act(async () => {
        delBtn!.click();
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Delete Card').click();
        await flushMicrotasks();
      });

      expect(doc.body.textContent).not.toContain('Budget of Corp Visa');
      expect(doc.body.textContent).not.toContain('Corp Visa: allowed');
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('L14: Accessible aria-label coverage on icon-only buttons and toggle checkboxes', () => {
  test('ArtifactsPanel, ShortcutsModal, ToastStack, ModelPicker, PlacesView schedules, LibraryView, and InspectorPanels expose aria-label', async () => {
    const artifactsHtml = renderToStaticMarkup(
      <ArtifactsPanel open onClose={noop} messages={[]} onNotify={noop} />,
    );
    expect(artifactsHtml).toContain('aria-label="Close the files of this chat"');

    const shortcutsHtml = renderToStaticMarkup(<ShortcutsModal open onClose={noop} />);
    expect(shortcutsHtml).toContain('aria-label="Close keyboard shortcuts"');

    const toastHtml = renderToStaticMarkup(
      <ToastStack toasts={[{ id: 't1', message: 'Saved', tone: 'success' }]} onDismiss={noop} />,
    );
    expect(toastHtml).toContain('aria-label="Dismiss notification"');

    const pickerHtml = renderToStaticMarkup(
      <ModelPicker
        open
        onClose={noop}
        client={null}
        currentModel="openai/gpt-4o"
        reasoningEffort="medium"
        onSelectModel={noop}
        onChangeReasoningEffort={noop}
      />,
    );
    expect(pickerHtml).toContain('aria-label="Close model picker"');

    // Verify PlacesView schedule checkbox & LibraryView skill preview close button & InspectorPanels PR link
    const { doc, rootEl } = installMiniDom();
    const client = makeMockClient(async (method) => {
      if (method === 'schedules.list') {
        return {
          schedules: [{ id: 'sch-1', name: 'Daily Standup', cron: '0 9 * * *', prompt: 'Summary', enabled: true }],
        };
      }
      if (method === 'skills.list') {
        return { skills: [{ id: 'triage', name: 'triage', description: 'Triage bugs' }] };
      }
      if (method === 'skills.read') {
        return { content: '# Triage Skill' };
      }
      if (method === 'git.status') return { branch: 'main', ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [] };
      if (method === 'git.diff') return { diff: '' };
      if (method === 'git.worktree.list') return { worktrees: [] };
      if (method === 'git.checkpoint.list') return { checkpoints: [] };
      if (method === 'git.remotes') {
        return { repositories: [{ remote: 'origin', forge: 'github', server: 'https://github.com', isSetUp: true, owner: 'acme', repo: 'app' }] };
      }
      if (method === 'github.pr.list') {
        return { pullRequests: [{ number: 7, title: 'Improve a11y', state: 'open', url: 'https://github.com/acme/app/pull/7' }] };
      }
      return {};
    });

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      // PlacesView schedule checkbox aria-label
      await act(async () => {
        root.render(<PlacesView client={client} state={EMPTY_STATE} initialTab="schedules" onNotify={noop} />);
        await flushMicrotasks();
      });
      expect(doc.body.querySelector('input[aria-label="Daily Standup is on"]')).not.toBeNull();

      // LibraryView skill preview close button aria-label
      await act(async () => {
        root.render(<LibraryView client={client} state={EMPTY_STATE} activeCwd="/tmp/repo" onInsertPrompt={noop} onNotify={noop} />);
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Skills').click();
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Preview').click();
        await flushMicrotasks();
      });
      expect(doc.body.querySelector('button[aria-label="Close skill preview"]')).not.toBeNull();

      // InspectorPanels external PR link button aria-label
      await act(async () => {
        root.render(
          <InspectorPanels
            client={client}
            state={EMPTY_STATE}
            activeTab="git"
            onSelectTab={noop}
            activeCwd="/tmp/repo"
            onClose={noop}
            onNotify={noop}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => { await flushMicrotasks(); });
      expect(findButton(doc.body, '#7 Improve a11y')).toBeDefined();
      expect(doc.body.querySelector('button[aria-label="Review #7"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});

// Keep PhoneNodeView referenced directly in standalone restricted-list regression check
describe('H5 standalone PhoneNodeView 403 fallback', () => {
  const mountMiniRoot = (el: ReturnType<typeof installMiniDom>['rootEl']) => createRoot(el as unknown as HTMLElement);

  test('standalone PhoneNodeView degrades cleanly without error toast when remote.listDevices returns 403', async () => {
    const { doc, rootEl } = installMiniDom();
    const errors: string[] = [];
    const client = makeMockClient(async (method) => {
      if (method === 'remote.listDevices') {
        throw new RefusedError('FORBIDDEN', 'Paired device "dev-solo-1" lacks "admin" scope required for "remote.listDevices"');
      }
      return {};
    });
    savePushDeviceId('dev-solo-1', client);

    const root = mountMiniRoot(rootEl);
    try {
      await act(async () => {
        root.render(
          <PhoneNodeView
            client={client}
            onNotify={(msg, tone) => {
              if (tone === 'error') errors.push(msg);
            }}
          />,
        );
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('dev-solo-1');
      expect(doc.body.textContent).toContain('owner/admin permissions');
      expect(errors).toEqual([]);
    } finally {
      act(() => root.unmount());
    }
  });

  test('LibraryView skills tab renders governance badges, previews with allowUnapproved, and invokes skills.governance', async () => {
    const { doc, rootEl } = installMiniDom();
    const rpcCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> | undefined }> = [];
    const notifications: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    let skillsState = [
      {
        id: 'deploy-check',
        name: 'Deploy Check',
        description: 'Run release checks',
        path: '/tmp/repo/.goodvibes/skills/deploy-check/SKILL.md',
        enabled: true,
        reviewState: 'approved' as 'draft' | 'approved' | 'rejected',
        sourceTier: 'workspace',
      },
      {
        id: 'draft-skill',
        name: 'Draft Helper',
        description: 'Needs review',
        path: 'db://mod_skills/draft-skill',
        enabled: false,
        reviewState: 'draft' as 'draft' | 'approved' | 'rejected',
        sourceTier: 'db',
      },
    ];

    const client = makeMockClient(async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'skills.list') {
        return { skills: skillsState.map((s) => ({ ...s })) };
      }
      if (method === 'skills.read') {
        return { skill: { name: 'Draft Helper' }, content: '# Draft Helper Body' };
      }
      if (method === 'skills.governance') {
        const id = String(params?.['id'] ?? '');
        skillsState = skillsState.map((s) => {
          if (s.id !== id) return s;
          return {
            ...s,
            ...(typeof params?.['enabled'] === 'boolean' ? { enabled: params['enabled'] } : {}),
            ...(typeof params?.['reviewState'] === 'string'
              ? { reviewState: params['reviewState'] as 'draft' | 'approved' | 'rejected' }
              : {}),
          };
        });
        return skillsState.find((s) => s.id === id) ?? {};
      }
      return {};
    });

    const root = mountMiniRoot(rootEl);
    try {
      await act(async () => {
        root.render(
          <LibraryView
            client={client}
            state={EMPTY_STATE}
            activeCwd="/tmp/repo"
            onInsertPrompt={noop}
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        findButton(doc.body, 'Skills').click();
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('Approved');
      expect(doc.body.textContent).toContain('Draft');
      expect(doc.body.textContent).toContain('Disabled');
      expect(doc.body.textContent).toContain('Kept in GoodVibes');

      // Preview passes allowUnapproved: true
      const previewBtns = doc.body.querySelectorAll('button').filter((b) => b.textContent.includes('Preview'));
      expect(previewBtns.length).toBe(2);
      await act(async () => {
        previewBtns[1]!.click();
        await flushMicrotasks();
      });
      expect(rpcCalls.some((c) => c.method === 'skills.read' && c.params?.['id'] === 'draft-skill' && c.params?.['allowUnapproved'] === true)).toBe(true);
      expect(doc.body.textContent).toContain('# Draft Helper Body');

      // Enable disabled skill via skills.governance
      const enableBtn = doc.body.querySelector('button[aria-label="Enable skill Draft Helper"]');
      expect(enableBtn).not.toBeNull();
      await act(async () => {
        enableBtn!.click();
        await flushMicrotasks();
      });
      expect(rpcCalls.some((c) => c.method === 'skills.governance' && c.params?.['id'] === 'draft-skill' && c.params?.['enabled'] === true)).toBe(true);

      // Approve draft skill via skills.governance
      const approveBtn = doc.body.querySelector('button[aria-label="Approve skill Draft Helper"]');
      expect(approveBtn).not.toBeNull();
      await act(async () => {
        approveBtn!.click();
        await flushMicrotasks();
      });
      expect(rpcCalls.some((c) => c.method === 'skills.governance' && c.params?.['id'] === 'draft-skill' && c.params?.['reviewState'] === 'approved')).toBe(true);

      // Reject approved skill via skills.governance
      const rejectBtn = doc.body.querySelector('button[aria-label="Reject skill Deploy Check"]');
      expect(rejectBtn).not.toBeNull();
      await act(async () => {
        rejectBtn!.click();
        await flushMicrotasks();
      });
      expect(rpcCalls.some((c) => c.method === 'skills.governance' && c.params?.['id'] === 'deploy-check' && c.params?.['reviewState'] === 'rejected')).toBe(true);
      expect(doc.body.textContent).toContain('Rejected');
      expect(notifications.some((n) => n.tone === 'success' && n.msg.includes('Rejected skill Deploy Check'))).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });
});
