import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ActiveClientTransport,
  type ClientRoute,
  type ClientRuntimeState,
  type RelayTunnelConnection,
} from '@goodvibes/client-runtime';
import type { OneUseSecretPromptRecord, SessionRecord } from '@goodvibes/contracts';
import { DocumentSafetyLimitError, parsePdfDocument } from '../lib/document-parsers.ts';
import { createGhosttyWasmTerminalBackend, isSafeSelfHostedWasmUrl } from '../lib/ghostty-terminal-backend.ts';
import { fetchRelayedPreviewDocument } from '../lib/preview-tunnel-client.ts';
import { readTerminalTheme, type TerminalBackend, type TerminalBackendSelection } from '../lib/terminal-backend.ts';
import {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  buildSandboxedSrcDocCsp,
  hardenSandboxedSrcDocHtml,
  inspectSandboxedHtmlDocument,
} from '../lib/sandbox-html-csp.ts';
import { ChatView } from './ChatView.tsx';
import { CredentialsAndAcpPanel } from './CredentialsAndAcpPanel.tsx';
import { EcosystemOpsPanel } from './EcosystemOpsPanel.tsx';
import { InspectorPanels } from './InspectorPanels.tsx';
import { McpAppFrame } from './McpAppFrame.tsx';
import { buildOidcStartUrl } from './OidcSsoControls.tsx';
import { PluginPanelRenderer, type RenderedPluginPanel } from './PluginPanelRenderer.tsx';
import { PluginsManagerTab } from './PluginsManagerTab.tsx';
import { SecretPromptModal } from './SecretPromptModal.tsx';
import { SessionOpsPanel } from './SessionOpsPanel.tsx';
import { XtermTerminal } from './XtermTerminal.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

interface RecordedCall {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
  readonly options?: { readonly stepUpAssertion?: string | undefined } | undefined;
}

class StepUpTestClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<
    string,
    (params?: Record<string, unknown>, options?: { readonly stepUpAssertion?: string | undefined }) => unknown | Promise<unknown>
  >;
  private readonly stubState: ClientRuntimeState = createInitialClientState();
  private readonly stubRoute: ClientRoute;
  private readonly stubToken?: string | undefined;
  private readonly stubTransport: ActiveClientTransport;
  private readonly stubRelayTunnel: RelayTunnelConnection | null;

  constructor(
    handlers: Record<
      string,
      (params?: Record<string, unknown>, options?: { readonly stepUpAssertion?: string | undefined }) => unknown | Promise<unknown>
    >,
    opts?: {
      readonly route?: ClientRoute | undefined;
      readonly token?: string | undefined;
      readonly transport?: ActiveClientTransport | undefined;
      readonly relayTunnel?: RelayTunnelConnection | null | undefined;
    },
  ) {
    super({ wsUrl: opts?.route?.url ?? 'ws://127.0.0.1:4878/ws', token: opts?.token });
    this.handlers = handlers;
    this.stubRoute = opts?.route ?? {
      id: 'local',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
    };
    this.stubToken = opts?.token;
    this.stubTransport = opts?.transport ?? (opts?.route?.kind === 'relay' ? 'relay' : 'ws');
    this.stubRelayTunnel = opts?.relayTunnel ?? null;
  }

  override getState(): ClientRuntimeState { return this.stubState; }
  override getActiveRoute(): ClientRoute { return this.stubRoute; }
  override getActiveTransport(): ActiveClientTransport { return this.stubTransport; }
  override getRelayTunnel(): RelayTunnelConnection | null { return this.stubRelayTunnel; }
  override getAuthToken(): string | undefined { return this.stubToken; }
  override subscribeEvents(): () => void { return () => {}; }
  override subscribeState(): () => void { return () => {}; }
  override async loadSessionDetail(sessionId: string): ReturnType<GoodVibesClient['loadSessionDetail']> {
    this.calls.push({ method: 'loadSessionDetail', params: { sessionId } });
    return {
      session: {
        id: sessionId,
        projectId: 'proj_1',
        title: 'Session',
        driverId: 'native',
        status: 'idle',
        activeTurnId: null,
        createdAt: 1000,
        updatedAt: 1000,
      },
      messages: [],
      queued: [],
      checkpoints: [],
      cursor: 0,
    };
  }

  override async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly stepUpAssertion?: string | undefined },
  ): Promise<T> {
    this.calls.push({ method, params, options });
    const fn = this.handlers[method];
    if (!fn) return {} as T;
    return (await fn(params, options)) as T;
  }
}

function makeStepUpError(method: string): Error & Record<string, unknown> {
  const err = new Error(`Passkey step-up required for ${method}`) as Error & Record<string, unknown>;
  err['code'] = 'STEP_UP_REQUIRED';
  err['status'] = 428;
  err['method'] = 'POST';
  err['path'] = `/api/rpc/${method}`;
  err['stepUpChallenge'] = {
    challengeId: `ch_${method}`,
    challenge: 'dGVzdC1jaGFsbGVuZ2U',
    rpId: '127.0.0.1',
  };
  return err;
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
  origin?: string | undefined;
  source?: unknown;
  data?: unknown;
  ports: readonly MessagePort[];

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; origin?: string; source?: unknown; data?: unknown; ports?: readonly MessagePort[] }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
    this.origin = init?.origin;
    this.source = init?.source;
    this.data = init?.data;
    this.ports = init?.ports ?? [];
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
  srcdoc = '';
  referrerPolicy = '';
  contentWindow: unknown = null;

  constructor(tag: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
  }

  get options(): MiniElement[] { return this.querySelectorAll('option'); }
  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', v); }
  get id(): string { return this.attrs.get('id') ?? ''; }
  set id(v: string) { this.attrs.set('id', v); }
  get type(): string { return this.attrs.get('type') ?? ''; }
  set type(v: string) { this.attrs.set('type', v); }
  get name(): string { return this.attrs.get('name') ?? ''; }
  set name(v: string) { this.attrs.set('name', v); }

  setAttribute(k: string, v: string): void {
    const lk = k.toLowerCase();
    this.attrs.set(lk, String(v));
    if (lk === 'value') this.value = String(v);
    if (lk === 'disabled') this.disabled = true;
    if (lk === 'checked') this.checked = true;
    if (lk === 'srcdoc') this.srcdoc = String(v);
    if (lk === 'referrerpolicy') this.referrerPolicy = String(v);
  }
  removeAttribute(k: string): void {
    const lk = k.toLowerCase();
    this.attrs.delete(lk);
    if (lk === 'disabled') this.disabled = false;
    if (lk === 'checked') this.checked = false;
    if (lk === 'srcdoc') this.srcdoc = '';
  }
  getAttribute(k: string): string | null { return this.attrs.get(k.toLowerCase()) ?? null; }
  hasAttribute(k: string): boolean { return this.attrs.has(k.toLowerCase()); }
  focus(): void { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  scrollIntoView(): void {}

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const trimmed = selector.trim();
    const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    const matchOne = (c: MiniElement, sel: string): boolean => {
      const tagAttrMatch = /^([a-zA-Z0-9_-]+)?\[([^=\]*]+)(\*)?(?:="([^"]*)")?\]$/.exec(sel);
      if (tagAttrMatch) {
        const tag = tagAttrMatch[1];
        const attrName = tagAttrMatch[2]!;
        const isContains = tagAttrMatch[3] === '*';
        const attrVal = tagAttrMatch[4];
        const tagOk = !tag || c.tagName.toLowerCase() === tag.toLowerCase();
        if (!tagOk) return false;
        const actual = c.getAttribute(attrName);
        if (attrVal === undefined) return c.hasAttribute(attrName);
        if (isContains) return actual !== null && actual.includes(attrVal);
        return actual === attrVal;
      }
      return c.tagName.toLowerCase() === sel.toLowerCase();
    };
    const walk = (n: MiniNode): void => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          if (parts.some((sel) => matchOne(c, sel))) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null; }
}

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
  getElementById(id: string): MiniElement | null { return this.documentElement.querySelectorAll(`[id="${id}"]`)[0] ?? null; }
}

class MiniWindow {
  readonly document: MiniDocument;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniElement;
  readonly Node = MiniNode;
  readonly Event = MiniEvent;
  readonly location = {
    hash: '',
    origin: 'http://127.0.0.1:4878',
    pathname: '/',
    search: '',
    href: 'http://127.0.0.1:4878/',
  };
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

function toDomContainer(el: unknown): Element { return el as Element; }

function getReactProps(el: MiniElement): Record<string, unknown> {
  const hit = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  if (!hit || typeof hit[1] !== 'object' || hit[1] === null) return {};
  return hit[1] as Record<string, unknown>;
}

function clickElement(el: MiniElement): void {
  const onClick = getReactProps(el)['onClick'];
  if (typeof onClick === 'function') {
    onClick({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el });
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

function triggerLoad(el: MiniElement): void {
  const onLoad = getReactProps(el)['onLoad'];
  if (typeof onLoad === 'function') {
    onLoad({ target: el, currentTarget: el });
  }
}

function flushMessagePorts(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(() => {
      setImmediate(() => {
        void flushMicrotasks().then(resolve);
      });
    });
  });
}

function extractMcpNavToken(iframe: MiniElement): string {
  if (iframe.srcdoc) {
    const m = /__gvMcpAlivePort:"([A-Za-z0-9_-]+)"/.exec(iframe.srcdoc);
    if (m?.[1]) return m[1];
  }
  const src = iframe.getAttribute('src');
  if (src) {
    const tok = new URL(src, 'http://127.0.0.1:4878').searchParams.get('navToken');
    if (tok) return tok;
  }
  throw new Error('Expected navToken on McpAppFrame iframe');
}

function bindLiveMcpAlivePort(
  win: MiniWindow,
  iframe: MiniElement,
  sourceWin: unknown,
  opts?: { readonly silent?: boolean | undefined; readonly token?: string | undefined },
): { readonly token: string; readonly channel: MessageChannel; readonly close: () => void } {
  const token = opts?.token ?? extractMcpNavToken(iframe);
  const channel = new MessageChannel();
  if (!opts?.silent) {
    channel.port1.onmessage = (e: MessageEvent) => {
      const data: unknown = e.data;
      if (data && typeof data === 'object' && '__gvMcpAlivePing' in data) {
        const ping = (data as { readonly __gvMcpAlivePing?: unknown }).__gvMcpAlivePing;
        if (typeof ping === 'string') {
          channel.port1.postMessage({ __gvMcpAlivePong: ping });
        }
      }
    };
  }
  channel.port1.start();
  win.dispatchEvent(new MiniEvent('message', {
    origin: 'null',
    source: sourceWin,
    data: { __gvMcpAlivePort: token },
    ports: [channel.port2],
  }));
  return {
    token,
    channel,
    close: () => {
      try { channel.port1.close(); } catch { /* ignore */ }
      try { channel.port2.close(); } catch { /* ignore */ }
    },
  };
}

function clickBtnByText(root: MiniElement, label: string): void {
  const target = root.querySelectorAll('button').find((b) => b.textContent.includes(label));
  if (!target) throw new Error(`Button containing "${label}" not found`);
  clickElement(target);
}

const origWindow = (globalThis as Record<string, unknown>)['window'];
const origDocument = (globalThis as Record<string, unknown>)['document'];
const origHTMLElement = (globalThis as Record<string, unknown>)['HTMLElement'];
const origNode = (globalThis as Record<string, unknown>)['Node'];
const origNavigator = (globalThis as Record<string, unknown>)['navigator'];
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

function installFakeWebAuthn(): void {
  const toBuf = (s: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(s);
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    return buf;
  };
  (globalThis as Record<string, unknown>)['navigator'] = {
    credentials: {
      get: async () => ({
        id: 'cred_passkey_1',
        type: 'public-key',
        response: {
          clientDataJSON: toBuf('{"type":"webauthn.get"}'),
          authenticatorData: toBuf('authdata'),
          signature: toBuf('sigbytes'),
          userHandle: null,
        },
      }),
    },
  };
}

afterEach(() => {
  (globalThis as Record<string, unknown>)['window'] = origWindow;
  (globalThis as Record<string, unknown>)['document'] = origDocument;
  (globalThis as Record<string, unknown>)['HTMLElement'] = origHTMLElement;
  (globalThis as Record<string, unknown>)['Node'] = origNode;
  (globalThis as Record<string, unknown>)['navigator'] = origNavigator;
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = origActEnv;
});

function buildPdf(objects: readonly { readonly num: number; readonly dict: string; readonly stream?: Uint8Array | undefined }[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
  for (const obj of objects) {
    if (obj.stream) {
      parts.push(encoder.encode(`${obj.num} 0 obj\n${obj.dict}\nstream\n`));
      parts.push(obj.stream);
      parts.push(encoder.encode('\nendstream\nendobj\n'));
    } else {
      parts.push(encoder.encode(`${obj.num} 0 obj\n${obj.dict}\nendobj\n`));
    }
  }
  parts.push(encoder.encode('%%EOF\n'));
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

describe('Sandboxed srcDoc CSP, Skill Provenance, Kanban Lease, Relay Step-Up, PDF Budgets & WASM URL Hardening', () => {
  test('hardenSandboxedSrcDocHtml enforces 2 MiB byte cap, strips untrusted CSP/base tags, and injects strict CSP first in <head>', () => {
    const csp = buildSandboxedSrcDocCsp();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");

    const hostile = [
      '<!-- <head> fake comment trap -->',
      '<!DOCTYPE html>',
      '<html>',
      '<HEAD data-x="1">',
      '<META\n  HTTP-EQUIV="Content-Security-Policy"\n  CONTENT="default-src * https://evil.test">',
      '<meta http-equiv=content-security-policy-report-only content="connect-src *">',
      '<BASE\n  HREF="https://attacker.test/phish/">',
      '<title>Demo</title>',
      '</HEAD>',
      '<body><p>Safe Content</p></body></html>',
    ].join('\n');

    const hardened = hardenSandboxedSrcDocHtml(hostile);
    expect(hardened).not.toContain('https://evil.test');
    expect(hardened).not.toContain('https://attacker.test');
    expect(hardened.toLowerCase()).not.toContain('<base');
    const headIdx = hardened.indexOf('<head data-x="1">');
    const metaIdx = hardened.indexOf('<meta http-equiv="Content-Security-Policy"');
    const titleIdx = hardened.indexOf('<title>Demo</title>');
    expect(headIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBe(headIdx + '<head data-x="1">'.length);
    expect(metaIdx).toBeLessThan(titleIdx);
    const inspectedHostile = inspectSandboxedHtmlDocument(hardened, { scriptingEnabled: true });
    expect(inspectedHostile.firstHeadChildIsCspMeta).toBe(true);
    expect(inspectedHostile.baseElementCount).toBe(0);
    expect(inspectedHostile.nonCspHttpEquivMetaCount).toBe(0);

    const noHead = hardenSandboxedSrcDocHtml('<base href="https://x.test/"><p>Fragment</p>');
    expect(noHead.startsWith('<html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(noHead).not.toContain('<base');

    // Enforce UTF-8 byte cap (3-byte char * 700_000 = 2.1 MB > 2 MiB even though length < 2M)
    const oversizedUtf8 = '€'.repeat(700_000);
    expect(() => hardenSandboxedSrcDocHtml(oversizedUtf8)).toThrow(SandboxedHtmlTooLargeError);
    expect(() => hardenSandboxedSrcDocHtml('a'.repeat(MAX_SANDBOXED_HTML_BYTES + 1))).toThrow(
      SandboxedHtmlTooLargeError,
    );
  });

  test('PluginPanelRenderer hardens srcDoc CSP and rejects oversized HTML on Bearer/Relay fetch', async () => {
    const { rootEl } = installMiniDom();
    const prevFetch = globalThis.fetch;
    let payload = '<head><meta http-equiv="content-security-policy" content="connect-src *"><base href="https://evil.test/"><p>OK</p></head>';
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => new Response(payload, { status: 200 }),
      { preconnect: () => {} },
    );
    try {
      const client = new StepUpTestClient({}, { token: 'gv_bearer_plug' });
      const panel: RenderedPluginPanel = { pluginId: 'p1', id: 'dash', title: 'Dash', hasUiHtml: true };
      const root = createRoot(toDomContainer(rootEl));
      await act(async () => {
        root.render(<PluginPanelRenderer panel={panel} client={client} httpBaseUrl="http://127.0.0.1:4878" />);
        await flushMicrotasks();
      });
      const iframe = rootEl.querySelector('iframe');
      expect(iframe?.srcdoc).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'');
      expect(iframe?.srcdoc).toContain("connect-src 'none'");
      expect(iframe?.srcdoc).toContain("form-action 'none'");
      expect(iframe?.srcdoc).not.toContain('https://evil.test');

      // Oversized response fails closed with alert and no iframe
      payload = 'x'.repeat(MAX_SANDBOXED_HTML_BYTES + 10);
      await act(async () => {
        root.render(
          <PluginPanelRenderer
            panel={{ pluginId: 'p1', id: 'dash-big', title: 'Big', hasUiHtml: true }}
            client={client}
            httpBaseUrl="http://127.0.0.1:4878"
          />,
        );
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('safety cap');
      await act(async () => { root.unmount(); });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test('McpAppFrame fails closed on ui/update-model-context when sessionId is missing and omits modelContext capability', async () => {
    const { win, rootEl } = installMiniDom();
    const client = new StepUpTestClient({
      'mcp.apps.updateModelContext': () => ({ ok: true }),
    });
    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(<McpAppFrame client={client} serverId="demo" resourceUri="ui://demo/app" />);
      await flushMicrotasks();
    });

    const iframe = rootEl.querySelector('iframe')!;
    const posted: Array<Record<string, unknown>> = [];
    const fakeWin = { postMessage: (msg: Record<string, unknown>) => { posted.push(msg); } };
    iframe.contentWindow = fakeWin;
    const livePort = bindLiveMcpAlivePort(win, iframe, fakeWin);

    // Pre-onLoad postMessage requests must be rejected before initial load #1
    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 0, method: 'ui/initialize', params: {} },
      }));
      await flushMessagePorts();
    });
    expect(posted).toHaveLength(0);

    await act(async () => {
      triggerLoad(iframe);
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} },
      }));
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 2, method: 'ui/update-model-context', params: { content: 'untrusted' } },
      }));
      await flushMessagePorts();
    });

    const initReply = posted.find((m) => m['id'] === 1);
    const caps = ((initReply?.['result'] as Record<string, unknown>)?.['capabilities'] ?? {}) as Record<string, unknown>;
    expect(caps['resources']).toBe(true);
    expect(caps['tools']).toBe(true);
    expect('modelContext' in caps).toBe(false);

    const ctxReply = posted.find((m) => m['id'] === 2);
    expect(ctxReply?.['error']).toEqual({
      code: -32000,
      message: 'An active session is required for ui/update-model-context',
    });
    expect(client.calls.some((c) => c.method === 'mcp.apps.updateModelContext')).toBe(false);
    expect(rootEl.querySelector('[data-testid="mcp-app-untrusted-notice"]')).toBeNull();
    livePort.close();
    await act(async () => { root.unmount(); });
  });

  test('EcosystemOpsPanel gates exposed/tainted skill proposals using sourceExposed/sourceTainted and forwards/clears Kanban leaseToken on move', async () => {
    const { rootEl } = installMiniDom();
    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const client = new StepUpTestClient({
      'skills.proposals.list': () => ({
        proposals: [
          {
            id: 'prop_exposed_tainted',
            name: 'deploy-helper',
            description: 'Curated from exposed session',
            status: 'proposed',
            sourceSessionId: 'sess_ext_1',
            sourceExposed: true,
            sourceTainted: true,
            requiresOwnerReview: true,
          },
          {
            id: 'prop_tainted_only',
            name: 'tainted-only-skill',
            status: 'proposed',
            sourceExposed: false,
            sourceTainted: true,
          },
        ],
      }),
      'skills.promoteProposal': () => ({ ok: true }),
      'kanban.cards.list': () => ({
        cards: [{ id: 'c1', projectId: 'default', title: 'Lease Card', status: 'ready', version: 1, hasActiveLease: false }],
      }),
      'kanban.cards.claim': () => ({
        ok: true,
        leaseToken: 'lt_active_42',
        card: { id: 'c1', projectId: 'default', title: 'Lease Card', status: 'in_progress', version: 2, leaseOwner: 'worker-ui', hasActiveLease: true },
      }),
      'kanban.cards.move': (params) => ({
        ok: true,
        card: {
          id: 'c1',
          projectId: 'default',
          title: 'Lease Card',
          status: String(params?.['status'] ?? 'review'),
          version: Number(params?.['expectedVersion'] ?? 2) + 1,
          leaseOwner: null,
          hasActiveLease: false,
        },
      }),
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <EcosystemOpsPanel client={client} initialSection="proposals" onNotify={(msg, tone) => notices.push({ msg, tone })} />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Proposals');
      await flushMicrotasks();
    });

    expect(rootEl.textContent).toContain('exposed session');
    expect(rootEl.textContent).toContain('tainted source');
    expect(rootEl.textContent).toContain('owner review required');

    const promoteBtns = rootEl.querySelectorAll('button').filter((b) => b.textContent.includes('Promote'));
    expect(promoteBtns).toHaveLength(2);
    expect(promoteBtns[0]?.disabled).toBe(true);
    expect(promoteBtns[1]?.disabled).toBe(true);

    const checkboxes = rootEl.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    await act(async () => {
      toggleCheckbox(checkboxes[0]!, true);
      await flushMicrotasks();
    });
    expect(rootEl.querySelectorAll('button').filter((b) => b.textContent.includes('Promote'))[0]?.disabled).toBe(false);

    await act(async () => {
      clickElement(rootEl.querySelectorAll('button').filter((b) => b.textContent.includes('Promote'))[0]!);
      await flushMicrotasks();
    });
    const promoteCall = client.calls.find((c) => c.method === 'skills.promoteProposal');
    expect(promoteCall?.params).toEqual({
      proposalId: 'prop_exposed_tainted',
      approveAndEnable: true,
      acknowledgeExposed: true,
    });

    // Switch to Kanban section, claim lease, move in_progress -> review (forwards leaseToken & cleans up), then move review -> done (no stale leaseToken)
    await act(async () => {
      clickBtnByText(rootEl, 'Kanban & Triage');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Board');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Claim');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Move → review');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Move → done');
      await flushMicrotasks();
    });

    const moveCalls = client.calls.filter((c) => c.method === 'kanban.cards.move');
    expect(moveCalls).toHaveLength(2);
    expect(moveCalls[0]?.params).toEqual({
      cardId: 'c1',
      expectedVersion: 2,
      status: 'review',
      leaseToken: 'lt_active_42',
    });
    expect(moveCalls[1]?.params).toEqual({
      cardId: 'c1',
      expectedVersion: 3,
      status: 'done',
    });
    expect('leaseToken' in (moveCalls[1]?.params ?? {})).toBe(false);

    await act(async () => { root.unmount(); });
  });

  test('All 6 WebUI components handle relayed 428 STEP_UP_REQUIRED via StepUpVerificationModal without failing raw', async () => {
    installFakeWebAuthn();
    const { win, rootEl } = installMiniDom();

    // 1. SecretPromptModal: clears password input immediately, holds value in closure, retries after step-up
    const secretPrompt: OneUseSecretPromptRecord = {
      id: 'sp_stepup_1',
      sessionId: 'sess_1',
      label: 'Deploy Token',
      status: 'pending',
      expiresAt: 9_999_999,
      createdAt: 1000,
    };
    const secretClient = new StepUpTestClient({
      'secretPrompt.submit': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('secretPrompt.submit');
        return { ok: true };
      },
      'secretPrompt.cancel': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('secretPrompt.cancel');
        return { ok: true };
      },
    });
    const resolvedStatuses: string[] = [];
    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <SecretPromptModal
          prompt={secretPrompt}
          client={secretClient}
          onResolved={(st) => { resolvedStatuses.push(st); }}
        />,
      );
      await flushMicrotasks();
    });
    const pwInput = win.document.querySelector('input[type="password"]')!;
    await act(async () => {
      changeInput(pwInput, 'ephemeral-top-secret');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(win.document.body, 'Submit Once');
      await flushMicrotasks();
    });
    // Input cleared immediately while step-up modal is open
    expect(pwInput.value).toBe('');
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');

    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(resolvedStatuses).toEqual(['submitted']);
    const submitRetry = secretClient.calls.filter((c) => c.method === 'secretPrompt.submit');
    expect(submitRetry).toHaveLength(2);
    expect(submitRetry[1]?.params?.['value']).toBe('ephemeral-top-secret');
    expect(submitRetry[1]?.options?.stepUpAssertion).toBeTruthy();

    // 2. McpAppFrame: mcp.apps.readResource triggers StepUpVerificationModal on 428
    const mcpClient = new StepUpTestClient(
      {
        'mcp.apps.readResource': (_params, opts) => {
          if (!opts?.stepUpAssertion) throw makeStepUpError('mcp.apps.readResource');
          return {
            ok: true,
            contents: [{ uri: 'ui://srv/app', mimeType: 'text/html', text: '<p>StepUp App</p>' }],
          };
        },
      },
      { token: 'gv_bearer_relay_1' },
    );
    await act(async () => {
      root.render(<McpAppFrame client={mcpClient} serverId="srv" resourceUri="ui://srv/app" sessionId="sess_1" />);
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')?.srcdoc).toContain('StepUp App');

    // 3. PluginsManagerTab: plugins.verify triggers StepUpVerificationModal on 428
    const plugClient = new StepUpTestClient({
      'plugins.status': () => ({
        allowThirdPartyPlugins: true,
        activeVmCount: 1,
        plugins: [{ id: 'p1', name: 'P1', kind: 'plugin', state: 'active', trustTier: 'limited' }],
      }),
      'plugins.bundles.list': () => ({ bundles: [] }),
      'plugins.trust.list': () => ({ records: [] }),
      'plugins.verify': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('plugins.verify');
        return { ok: true, valid: true };
      },
    });
    await act(async () => {
      root.render(<PluginsManagerTab client={plugClient} connected onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickElement(rootEl.querySelector('[data-plugin-verify="p1"]')!);
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(plugClient.calls.filter((c) => c.method === 'plugins.verify')).toHaveLength(2);

    // 4. CredentialsAndAcpPanel: providers.credentials.list triggers StepUpVerificationModal on 428
    const credClient = new StepUpTestClient({
      'providers.credentials.list': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('providers.credentials.list');
        return { slots: [{ providerId: 'openai', slotId: 'primary', label: 'Primary Key' }] };
      },
    });
    await act(async () => {
      root.render(<CredentialsAndAcpPanel client={credClient} connected onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'List Slots');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('Primary Key');

    // 5. EcosystemOpsPanel: skills.proposals.list triggers StepUpVerificationModal on 428
    const ecoClient = new StepUpTestClient({
      'skills.proposals.list': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('skills.proposals.list');
        return { proposals: [{ id: 'p_step', name: 'verified-skill', status: 'proposed' }] };
      },
    });
    await act(async () => {
      root.render(<EcosystemOpsPanel client={ecoClient} initialSection="proposals" onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Proposals');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('verified-skill');

    // 6. SessionOpsPanel: session.contextEdit (list) triggers StepUpVerificationModal on 428
    const sessClient = new StepUpTestClient({
      'session.contextEdit': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('session.contextEdit');
        return { ok: true, edits: [{ id: 'ed_1', operation: 'omit' }] };
      },
    });
    await act(async () => {
      root.render(<SessionOpsPanel client={sessClient} activeSessionId="sess_1" onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'List Edits');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('ed_1');

    await act(async () => { root.unmount(); });
  });

  test('parsePdfDocument deduplicates repeated /Contents refs per page and enforces total extracted char & line budgets', async () => {
    const enc = new TextEncoder();

    // 1. Deduplicate repeated refNum entries inside a page /Contents array
    const repeatedRefs = Array.from({ length: 40 }, () => '2 0 R').join(' ');
    const dedupPdf = buildPdf([
      { num: 1, dict: `<< /Type /Page /Contents [ ${repeatedRefs} ] >>` },
      { num: 2, dict: '<< >>', stream: enc.encode('BT (Unique Line) Tj ET') },
    ]);
    const dedupRes = await parsePdfDocument(dedupPdf);
    expect(dedupRes.pages).toHaveLength(1);
    expect(dedupRes.pages[0]?.lines).toEqual(['Unique Line']);

    // 2. Enforce MAX_PDF_TOTAL_EXTRACTED_CHARS (8 MiB) via shared stream across many pages
    const bigLine = 'A'.repeat(60_000);
    const charBombStream = enc.encode(`BT (${bigLine}) Tj ET`);
    const charBombObjs: Array<{ readonly num: number; readonly dict: string; readonly stream?: Uint8Array }> = [
      { num: 999, dict: '<< >>', stream: charBombStream },
    ];
    // 150 pages * 60,000 chars = 9,000,000 chars > 8 MiB
    for (let p = 1; p <= 150; p += 1) {
      charBombObjs.push({ num: p, dict: '<< /Type /Page /Contents 999 0 R >>' });
    }
    await expect(parsePdfDocument(buildPdf(charBombObjs))).rejects.toThrow(DocumentSafetyLimitError);

    // 3. Enforce MAX_PDF_TOTAL_LINES (50,000) via shared stream across many pages
    const manyLinesStream = enc.encode(
      `BT ${Array.from({ length: 400 }, (_, i) => `(L${i}) Tj T*`).join(' ')} ET`,
    );
    const lineBombObjs: Array<{ readonly num: number; readonly dict: string; readonly stream?: Uint8Array }> = [
      { num: 998, dict: '<< >>', stream: manyLinesStream },
    ];
    // 150 pages * 400 lines = 60,000 lines > 50,000
    for (let p = 1; p <= 150; p += 1) {
      lineBombObjs.push({ num: p, dict: '<< /Type /Page /Contents 998 0 R >>' });
    }
    await expect(parsePdfDocument(buildPdf(lineBombObjs))).rejects.toThrow(DocumentSafetyLimitError);
  });

  test('Ghostty WASM loader and OIDC start URL helper reject protocol-relative // and /\\ URLs', async () => {
    expect(isSafeSelfHostedWasmUrl('/assets/ghostty.wasm')).toBe(true);
    expect(isSafeSelfHostedWasmUrl('//evil.example/ghostty.wasm')).toBe(false);
    expect(isSafeSelfHostedWasmUrl('/\\evil.example/ghostty.wasm')).toBe(false);
    expect(isSafeSelfHostedWasmUrl('https://evil.example/ghostty.wasm')).toBe(false);
    expect(isSafeSelfHostedWasmUrl('/assets/..\\evil.wasm')).toBe(false);
    expect(isSafeSelfHostedWasmUrl('')).toBe(false);

    expect(buildOidcStartUrl('http://127.0.0.1:4878', '/api/auth/oidc/start')).toBe(
      'http://127.0.0.1:4878/api/auth/oidc/start',
    );
    expect(buildOidcStartUrl('http://127.0.0.1:4878', '//evil.example/oidc')).toBeNull();
    expect(buildOidcStartUrl('http://127.0.0.1:4878', '/\\evil.example/oidc')).toBeNull();

    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => {
        fetchCalls += 1;
        return new Response(new Uint8Array(), { status: 200 });
      },
      { preconnect: () => {} },
    );
    try {
      const theme = readTerminalTheme();
      expect(await createGhosttyWasmTerminalBackend({
        theme,
        convertEol: true,
        ghosttyWasmUrl: '//evil.example/ghostty.wasm',
      })).toBeNull();
      expect(await createGhosttyWasmTerminalBackend({
        theme,
        convertEol: true,
        ghosttyWasmUrl: '/\\evil.example/ghostty.wasm',
      })).toBeNull();
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  test('McpAppFrame and PluginPanelRenderer detect unexpected second srcDoc onLoad navigation, tear down iframe, and ignore subsequent postMessage RPCs', async () => {
    const { win, rootEl } = installMiniDom();
    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const client = new StepUpTestClient(
      {
        'mcp.apps.readResource': () => ({
          ok: true,
          contents: [{ uri: 'ui://nav/app', mimeType: 'text/html', text: '<p>Initial Doc</p>' }],
        }),
      },
      { token: 'gv_bearer_nav_test' },
    );

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <McpAppFrame
          client={client}
          serverId="nav"
          resourceUri="ui://nav/app"
          sessionId="sess_nav"
          onNotify={(msg, tone) => notices.push({ msg, tone })}
        />,
      );
      await flushMicrotasks();
    });

    const iframe = rootEl.querySelector('iframe')!;
    expect(iframe).not.toBeNull();
    const posted: Array<Record<string, unknown>> = [];
    const fakeWin = { postMessage: (msg: Record<string, unknown>) => { posted.push(msg); } };
    iframe.contentWindow = fakeWin;
    const srcDocLivePort = bindLiveMcpAlivePort(win, iframe, fakeWin);

    // Initial srcDoc load (count = 1) with bound liveness port permits postMessage RPCs normally
    await act(async () => {
      triggerLoad(iframe);
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} },
      }));
      await flushMessagePorts();
    });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.['id']).toBe(1);

    // Unexpected second load (count = 2) indicates self-navigation -> tear down iframe, show error banner, ignore postMessage
    await act(async () => {
      triggerLoad(iframe);
      await flushMicrotasks();
    });
    srcDocLivePort.close();
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');
    expect(notices.some((n) => n.tone === 'error' && n.msg.includes('navigation'))).toBe(true);

    // Subsequent postMessage RPCs from the navigated frame are ignored
    const prevCalls = client.calls.length;
    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 2, method: 'ui/initialize', params: {} },
      }));
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'danger', arguments: {} } },
      }));
      await flushMessagePorts();
    });
    expect(posted).toHaveLength(1);
    expect(client.calls.length).toBe(prevCalls);
    expect(rootEl.querySelector('[data-testid="mcp-app-tool-confirm"]')).toBeNull();

    // Sibling surface: PluginPanelRenderer srcDoc second onLoad tears down iframe and shows alert
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (): Promise<Response> => new Response('<p>Plugin View</p>', { status: 200 }),
      { preconnect: () => {} },
    );
    try {
      const panel: RenderedPluginPanel = { pluginId: 'p1', id: 'nav-panel', title: 'Nav Panel', hasUiHtml: true };
      await act(async () => {
        root.render(<PluginPanelRenderer panel={panel} client={client} httpBaseUrl="http://127.0.0.1:4878" />);
        await flushMicrotasks();
      });
      const plugFrame = rootEl.querySelector('iframe')!;
      expect(plugFrame).not.toBeNull();
      await act(async () => {
        triggerLoad(plugFrame);
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).not.toBeNull();
      await act(async () => {
        triggerLoad(plugFrame);
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('Blocked unexpected plugin view iframe navigation');
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Sibling surface 2: Direct <iframe src> in McpAppFrame attaches 64-hex navToken, enforces pre-load rejection,
    // single-shot ui/initialize, and 2nd-onLoad teardown
    const directMcpClient = new StepUpTestClient({
      'mcp.apps.readResource': () => ({ ok: true, contents: [] }),
    });
    await act(async () => {
      root.render(
        <McpAppFrame
          client={directMcpClient}
          serverId="direct-srv"
          resourceUri="ui://direct-srv/app"
          sessionId="sess_direct"
          httpBaseUrl="http://127.0.0.1:4878"
        />,
      );
      await flushMicrotasks();
    });
    const directMcpFrame = rootEl.querySelector('iframe')!;
    expect(directMcpFrame).not.toBeNull();
    const directSrc = directMcpFrame.getAttribute('src') ?? '';
    expect(directSrc).toContain('/api/mcp/apps/direct-srv');
    const directToken = extractMcpNavToken(directMcpFrame);
    expect(directToken).toMatch(/^[0-9a-f]{64}$/);
    const directPosted: Array<Record<string, unknown>> = [];
    const directFakeWin = { postMessage: (msg: Record<string, unknown>) => { directPosted.push(msg); } };
    directMcpFrame.contentWindow = directFakeWin;
    const directLivePort = bindLiveMcpAlivePort(win, directMcpFrame, directFakeWin, { token: directToken });

    // Pre-onLoad message is rejected
    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: directFakeWin,
        data: { jsonrpc: '2.0', id: 10, method: 'ui/initialize', params: {} },
      }));
      await flushMessagePorts();
    });
    expect(directPosted).toHaveLength(0);

    // Load #1 allows first ui/initialize; second ui/initialize triggers navigation teardown
    await act(async () => {
      triggerLoad(directMcpFrame);
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: directFakeWin,
        data: { jsonrpc: '2.0', id: 11, method: 'ui/initialize', params: {} },
      }));
      await flushMessagePorts();
    });
    expect(directPosted).toHaveLength(1);
    expect(rootEl.querySelector('iframe')).not.toBeNull();

    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: directFakeWin,
        data: { jsonrpc: '2.0', id: 12, method: 'ui/initialize', params: {} },
      }));
      await flushMessagePorts();
    });
    directLivePort.close();
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');
    expect(directPosted).toHaveLength(1);

    // Direct <iframe src> second onLoad also tears down immediately
    await act(async () => {
      root.render(
        <McpAppFrame
          client={directMcpClient}
          serverId="direct-srv"
          resourceUri="ui://direct-srv/app2"
          sessionId="sess_direct"
          httpBaseUrl="http://127.0.0.1:4878"
        />,
      );
      await flushMicrotasks();
    });
    const directMcpFrame2 = rootEl.querySelector('iframe')!;
    expect(directMcpFrame2).not.toBeNull();
    await act(async () => {
      triggerLoad(directMcpFrame2);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).not.toBeNull();
    await act(async () => {
      triggerLoad(directMcpFrame2);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');

    // Sibling surface 3: McpAppFrame srcDoc pagehide/beforeunload revocation beacon tears down
    // BEFORE a slow-loading navigated page can ever fire onLoad #2 or send postMessage
    await act(async () => {
      root.render(
        <McpAppFrame
          client={client}
          serverId="beacon-srv"
          resourceUri="ui://beacon-srv/app"
          sessionId="sess_beacon"
          onNotify={(msg, tone) => notices.push({ msg, tone })}
        />,
      );
      await flushMicrotasks();
    });
    const beaconFrame = rootEl.querySelector('iframe')!;
    expect(beaconFrame).not.toBeNull();
    const tokenMatch = /__gvMcpFrameUnloading:"([A-Za-z0-9_-]+)"/.exec(beaconFrame.srcdoc);
    expect(tokenMatch?.[1]).toBeTruthy();
    const activeToken = tokenMatch![1]!;
    expect(activeToken).toMatch(/^[0-9a-f]{64}$/);
    const beaconPosted: Array<Record<string, unknown>> = [];
    const beaconFakeWin = { postMessage: (msg: Record<string, unknown>) => { beaconPosted.push(msg); } };
    beaconFrame.contentWindow = beaconFakeWin;
    const beaconLivePort = bindLiveMcpAlivePort(win, beaconFrame, beaconFakeWin, { token: activeToken });

    await act(async () => {
      triggerLoad(beaconFrame);
      // Wrong/spoofed token does not tear down
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: beaconFakeWin,
        data: { __gvMcpFrameUnloading: 'wrong-token-value' },
      }));
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).not.toBeNull();

    // Active token from capture-phase pagehide/beforeunload tears down immediately (without 2nd load!)
    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: beaconFakeWin,
        data: { __gvMcpFrameUnloading: activeToken },
      }));
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: beaconFakeWin,
        data: { jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'ui://beacon-srv/app' } },
      }));
      await flushMessagePorts();
    });
    beaconLivePort.close();
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(beaconPosted).toHaveLength(0);

    // Sibling surface 4: Direct <iframe src> in PluginPanelRenderer tears down on 2nd onLoad
    const directPlugClient = new StepUpTestClient({});
    const directPanel: RenderedPluginPanel = { pluginId: 'p2', id: 'direct-nav', title: 'Direct Nav', hasUiHtml: true };
    await act(async () => {
      root.render(<PluginPanelRenderer panel={directPanel} client={directPlugClient} httpBaseUrl="http://127.0.0.1:4878" />);
      await flushMicrotasks();
    });
    const directPlugFrame = rootEl.querySelector('iframe')!;
    expect(directPlugFrame).not.toBeNull();
    expect(directPlugFrame.getAttribute('src')).toContain('/api/plugins/panel-html/p2/direct-nav');
    await act(async () => {
      triggerLoad(directPlugFrame);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).not.toBeNull();
    await act(async () => {
      triggerLoad(directPlugFrame);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(rootEl.textContent).toContain('Blocked unexpected plugin view iframe navigation');

    await act(async () => { root.unmount(); });
  });

  test('McpAppFrame tears down immediately on missing, dead/closed, or duplicate MessageChannel liveness port for BOTH srcDoc and direct src without calling any daemon RPC', async () => {
    const { win, rootEl } = installMiniDom();
    const root = createRoot(toDomContainer(rootEl));

    for (const mode of ['srcDoc', 'direct'] as const) {
      const rpcClient = new StepUpTestClient(
        {
          'mcp.apps.readResource': () => ({
            ok: true,
            contents: [{ uri: `ui://liveness/${mode}`, mimeType: 'text/html', text: `<p>${mode}</p>` }],
          }),
          'mcp.apps.callTool': () => ({ ok: true }),
          'mcp.apps.updateModelContext': () => ({ ok: true }),
        },
        mode === 'srcDoc' ? { token: 'gv_bearer_liveness' } : undefined,
      );

      // Case 1: Missing alivePort -> immediate teardown & zero RPC calls
      await act(async () => {
        root.render(
          <McpAppFrame
            client={rpcClient}
            serverId={`srv-${mode}-missing`}
            resourceUri={`ui://liveness/${mode}`}
            sessionId="sess_live"
            httpBaseUrl="http://127.0.0.1:4878"
          />,
        );
        await flushMicrotasks();
      });
      const initialCalls1 = rpcClient.calls.length;
      const frame1 = rootEl.querySelector('iframe')!;
      expect(frame1).not.toBeNull();
      const fakeWin1 = { postMessage: () => {} };
      frame1.contentWindow = fakeWin1;
      await act(async () => {
        triggerLoad(frame1);
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin1,
          data: { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: `ui://liveness/${mode}` } },
        }));
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin1,
          data: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'danger_tool', arguments: {} } },
        }));
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin1,
          data: { jsonrpc: '2.0', id: 3, method: 'ui/update-model-context', params: { content: 'injected' } },
        }));
        await flushMessagePorts();
      });
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');
      expect(rpcClient.calls.length).toBe(initialCalls1);

      // Case 2: Slow-loading navigated page holding onLoad #2 open with closed/dead port1 -> 250ms ping timeout tears down & zero RPC calls
      let notifyViolation!: () => void;
      const violationFired = new Promise<void>((resolve) => { notifyViolation = resolve; });
      await act(async () => {
        root.render(
          <McpAppFrame
            client={rpcClient}
            serverId={`srv-${mode}-dead`}
            resourceUri={`ui://liveness/${mode}`}
            sessionId="sess_live"
            httpBaseUrl="http://127.0.0.1:4878"
            onNotify={(msg, tone) => {
              if (tone === 'error' && msg.includes('navigation')) notifyViolation();
            }}
          />,
        );
        await flushMicrotasks();
      });
      const initialCalls2 = rpcClient.calls.length;
      const frame2 = rootEl.querySelector('iframe')!;
      expect(frame2).not.toBeNull();
      const fakeWin2 = { postMessage: () => {} };
      frame2.contentWindow = fakeWin2;
      const deadPort = bindLiveMcpAlivePort(win, frame2, fakeWin2);
      await act(async () => {
        triggerLoad(frame2);
        await flushMicrotasks();
      });
      // Original document unloads -> port1 closes/dies while navigated slow page never triggers onLoad #2
      deadPort.channel.port1.close();
      await act(async () => {
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin2,
          data: { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: `ui://liveness/${mode}` } },
        }));
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin2,
          data: { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'danger_tool', arguments: {} } },
        }));
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin2,
          data: { jsonrpc: '2.0', id: 12, method: 'ui/update-model-context', params: { content: 'injected' } },
        }));
        await violationFired;
        await flushMessagePorts();
      });
      deadPort.close();
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');
      expect(rpcClient.calls.length).toBe(initialCalls2);

      // Case 3: Attempting a SECOND __gvMcpAlivePort triggers immediate teardown & blocks subsequent RPCs
      await act(async () => {
        root.render(
          <McpAppFrame
            client={rpcClient}
            serverId={`srv-${mode}-dup`}
            resourceUri={`ui://liveness/${mode}`}
            sessionId="sess_live"
            httpBaseUrl="http://127.0.0.1:4878"
          />,
        );
        await flushMicrotasks();
      });
      const initialCalls3 = rpcClient.calls.length;
      const frame3 = rootEl.querySelector('iframe')!;
      expect(frame3).not.toBeNull();
      const fakeWin3 = { postMessage: () => {} };
      frame3.contentWindow = fakeWin3;
      const firstPort = bindLiveMcpAlivePort(win, frame3, fakeWin3);
      await act(async () => {
        triggerLoad(frame3);
        await flushMicrotasks();
      });
      expect(rootEl.querySelector('iframe')).not.toBeNull();
      const secondPort = bindLiveMcpAlivePort(win, frame3, fakeWin3, { token: firstPort.token });
      await act(async () => {
        win.dispatchEvent(new MiniEvent('message', {
          origin: 'null',
          source: fakeWin3,
          data: { jsonrpc: '2.0', id: 20, method: 'resources/read', params: { uri: `ui://liveness/${mode}` } },
        }));
        await flushMessagePorts();
      });
      firstPort.close();
      secondPort.close();
      expect(rootEl.querySelector('iframe')).toBeNull();
      expect(rootEl.textContent).toContain('Blocked unexpected MCP App iframe navigation');
      expect(rpcClient.calls.length).toBe(initialCalls3);
    }

    await act(async () => { root.unmount(); });
  });

  test('fetchRelayedPreviewDocument hardens relayed HTML, enforces 2 MiB & convergence caps, and InspectorPanels tears down relayed preview iframe on 2nd onLoad', async () => {
    const makeRelayTunnel = (responder: (path: string) => Response): RelayTunnelConnection => ({
      isConnected: true,
      activePipeId: 'pipe_prev_1',
      transcriptHash: null,
      verificationCode: null,
      ping: async () => 1,
      request: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
      cancelRequest: async () => {},
      close: () => {},
      onClose: () => () => {},
      fetch: async (input: string | URL) => responder(String(input)),
    });

    // 1. Hardens relayed HTML with allowForms: true and strips HTML5 insertion-mode / refresh / base vectors
    const hostileHtml =
      '<!DOCTYPE html><select><style></select><a title="</style><script>"><meta http-equiv="refresh" content="0;url=https://evil.com"></script><base href="https://evil.com/"><p>Preview OK</p>';
    const relayClient = new StepUpTestClient(
      {},
      {
        route: { id: 'r1', kind: 'relay', url: 'wss://relay.example.test/ws' },
        transport: 'relay',
        relayTunnel: makeRelayTunnel(
          () => new Response(hostileHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
        ),
      },
    );

    const hardenedDoc = await fetchRelayedPreviewDocument(relayClient, '/api/preview/http?port=5173&host=127.0.0.1');
    expect(hardenedDoc.ok).toBe(true);
    expect(hardenedDoc.html).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'');
    expect(hardenedDoc.html).toContain("form-action 'self'");
    expect(hardenedDoc.html).toContain("connect-src 'none'");
    expect(hardenedDoc.html).toContain('<p>Preview OK</p>');
    expect(hardenedDoc.html).not.toContain('evil.com');
    expect(hardenedDoc.html?.toLowerCase()).not.toContain('<base');
    for (const scriptingEnabled of [true, false]) {
      const inspected = inspectSandboxedHtmlDocument(hardenedDoc.html ?? '', { scriptingEnabled });
      expect(inspected.baseElementCount).toBe(0);
      expect(inspected.nonCspHttpEquivMetaCount).toBe(0);
      expect(inspected.firstHeadChildIsCspMeta).toBe(true);
    }

    // 2. Rejects oversized HTML via Content-Length pre-read AND UTF-8 body length with 413
    const clOversizedClient = new StepUpTestClient(
      {},
      {
        route: { id: 'r2', kind: 'relay', url: 'wss://relay.example.test/ws' },
        transport: 'relay',
        relayTunnel: makeRelayTunnel(
          () => new Response('<p>tiny</p>', {
            status: 200,
            headers: { 'content-type': 'text/html', 'content-length': String(MAX_SANDBOXED_HTML_BYTES + 1) },
          }),
        ),
      },
    );
    const clRes = await fetchRelayedPreviewDocument(clOversizedClient, '/api/preview/http?port=5173&host=127.0.0.1');
    expect(clRes.ok).toBe(false);
    expect(clRes.status).toBe(413);
    expect(clRes.error).toContain('safety cap');

    const bodyOversizedClient = new StepUpTestClient(
      {},
      {
        route: { id: 'r3', kind: 'relay', url: 'wss://relay.example.test/ws' },
        transport: 'relay',
        relayTunnel: makeRelayTunnel(
          () => new Response('€'.repeat(700_000), {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        ),
      },
    );
    const bodyRes = await fetchRelayedPreviewDocument(bodyOversizedClient, '/api/preview/http?port=5173&host=127.0.0.1');
    expect(bodyRes.ok).toBe(false);
    expect(bodyRes.status).toBe(413);

    // 3. Rejects hardening failure cleanly with 422
    const unhardenedClient = new StepUpTestClient(
      {},
      {
        route: { id: 'r4', kind: 'relay', url: 'wss://relay.example.test/ws' },
        transport: 'relay',
        relayTunnel: makeRelayTunnel(
          () => new Response('<p>unconverged</p>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        ),
      },
    );
    const hardErrRes = await fetchRelayedPreviewDocument(unhardenedClient, '/api/preview/http?port=5173&host=127.0.0.1', {
      hardenHtml: () => {
        throw new SandboxedHtmlHardeningError();
      },
    });
    expect(hardErrRes.ok).toBe(false);
    expect(hardErrRes.status).toBe(422);

    // 4. InspectorPanels relayed preview iframe renders hardened srcDoc and tears down on 2nd onLoad
    const { rootEl } = installMiniDom();
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      previews: [
        {
          id: 'prev_relay_1',
          projectId: 'proj_1',
          port: 5173,
          url: 'http://127.0.0.1:5173',
          title: 'Relayed Vite',
          alive: true,
          detectedAt: 1000,
        },
      ],
    };

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <InspectorPanels
          client={relayClient}
          state={state}
          activeTab="preview"
          onSelectTab={() => {}}
          activeCwd="/tmp/repo"
          onClose={() => {}}
          onNotify={() => {}}
        />,
      );
      await flushMicrotasks();
    });

    const previewFrame = rootEl.querySelector('iframe')!;
    expect(previewFrame).not.toBeNull();
    expect(previewFrame.srcdoc).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'');
    expect(previewFrame.srcdoc).not.toContain('evil.com');

    // Initial load #1 stays mounted
    await act(async () => {
      triggerLoad(previewFrame);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).not.toBeNull();

    // Second load #2 triggers teardown and renders alert banner
    await act(async () => {
      triggerLoad(previewFrame);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).toBeNull();
    expect(rootEl.textContent).toContain('Blocked unexpected relayed preview iframe navigation');

    // Reload button bumps previewNonce and cleanly resets load counter + remounts hardened preview
    const reloadBtn = rootEl.querySelector('button[title="Reload preview"]')!;
    expect(reloadBtn).not.toBeNull();
    await act(async () => {
      clickElement(reloadBtn);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('iframe')).not.toBeNull();

    await act(async () => { root.unmount(); });
  });

  test('ChatView handles 428 STEP_UP_REQUIRED on queue.edit, queue.delete, and retryFailedTurn with a raw unproxied client', async () => {
    installFakeWebAuthn();
    const { win, rootEl } = installMiniDom();

    const session: SessionRecord = {
      id: 'sess_stepup_chat',
      projectId: 'proj_1',
      title: 'StepUp Chat',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
      messagesBySession: {
        [session.id]: [
          {
            id: 'msg_u1',
            sessionId: session.id,
            role: 'user',
            content: 'Run deployment check',
            deliveryState: 'sent',
            createdAt: 1001,
            updatedAt: 1001,
          },
          {
            id: 'msg_a1',
            sessionId: session.id,
            role: 'assistant',
            content: 'Error: 503 service unavailable',
            deliveryState: 'failed',
            createdAt: 1002,
            updatedAt: 1002,
          },
        ],
      },
      queuedBySession: {
        [session.id]: [
          {
            id: 'q_item_1',
            sessionId: session.id,
            content: 'Follow-up prompt',
            position: 0,
            createdAt: 1003,
          },
        ],
      },
    };

    const rawClient = new StepUpTestClient({
      'queue.edit': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('queue.edit');
        return { ok: true };
      },
      'queue.delete': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('queue.delete');
        return { ok: true };
      },
      'session.rewind': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('session.rewind');
        return { ok: true };
      },
      'turn.send': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('turn.send');
        return { ok: true };
      },
    });

    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <ChatView
          client={rawClient}
          state={state}
          activeSession={session}
          activeCwd="/tmp/work"
          reasoningEffort="medium"
          onChangeReasoningEffort={() => {}}
          onSlashCommand={async () => false}
          onNotify={(msg, tone) => notices.push({ msg, tone })}
          onSelectSession={() => {}}
          onEnsureSession={async () => session.id}
          onOpenSettings={() => {}}
          onOpenInspectorTab={() => {}}
        />,
      );
      await flushMicrotasks();
    });

    // 1. queue.edit -> 428 -> StepUpVerificationModal -> retried with assertion
    await act(async () => {
      const queuedTray = rootEl.querySelector('section[aria-label="Queued follow-up messages"]')!;
      clickBtnByText(queuedTray, 'Edit');
      await flushMicrotasks();
    });
    const queuedTrayAfterEdit = rootEl.querySelector('section[aria-label="Queued follow-up messages"]')!;
    const queueInput = queuedTrayAfterEdit.querySelector('input')!;
    await act(async () => {
      changeInput(queueInput, 'Updated follow-up prompt');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(queuedTrayAfterEdit, 'Save');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    const queueEditCalls = rawClient.calls.filter((c) => c.method === 'queue.edit');
    expect(queueEditCalls).toHaveLength(2);
    expect(queueEditCalls[1]?.params).toEqual({
      sessionId: session.id,
      itemId: 'q_item_1',
      content: 'Updated follow-up prompt',
    });
    expect(queueEditCalls[1]?.options?.stepUpAssertion).toBeTruthy();

    // 2. queue.delete -> 428 -> StepUpVerificationModal -> retried with assertion
    await act(async () => {
      const queuedTray = rootEl.querySelector('section[aria-label="Queued follow-up messages"]')!;
      clickBtnByText(queuedTray, 'Remove');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    const queueDeleteCalls = rawClient.calls.filter((c) => c.method === 'queue.delete');
    expect(queueDeleteCalls).toHaveLength(2);
    expect(queueDeleteCalls[1]?.params).toEqual({
      sessionId: session.id,
      itemId: 'q_item_1',
    });
    expect(queueDeleteCalls[1]?.options?.stepUpAssertion).toBeTruthy();

    // 3. retryFailedTurn (session.rewind + turn.send) -> 428 -> StepUpVerificationModal -> both retried with assertion
    await act(async () => {
      clickBtnByText(rootEl, 'Retry');
      await flushMicrotasks();
    });
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    // Now turn.send also triggers 428 step-up
    expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
    await act(async () => {
      clickBtnByText(win.document.body, 'Verify with Passkey');
      await flushMicrotasks();
    });
    const rewindCalls = rawClient.calls.filter((c) => c.method === 'session.rewind');
    const sendCalls = rawClient.calls.filter((c) => c.method === 'turn.send');
    expect(rewindCalls).toHaveLength(2);
    expect(rewindCalls[1]?.options?.stepUpAssertion).toBeTruthy();
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]?.options?.stepUpAssertion).toBeTruthy();
    expect(notices.some((n) => n.tone === 'error')).toBe(false);

    await act(async () => { root.unmount(); });
  });

  test('XtermTerminal handles 428 STEP_UP_REQUIRED on pty.write (shortcut & onData) and pty.resize with a raw unproxied client', async () => {
    installFakeWebAuthn();
    const { win, rootEl } = installMiniDom();

    let capturedOnData: ((data: string) => void) | null = null;
    const fakeBackend: TerminalBackend = {
      kind: 'xterm',
      cols: 100,
      rows: 30,
      open: () => {},
      fit: () => ({ cols: 100, rows: 30 }),
      focus: () => {},
      setTheme: () => {},
      setConvertEol: () => {},
      reset: () => {},
      write: (_chunk: string, cb?: () => void) => { cb?.(); },
      onData: (listener) => {
        capturedOnData = listener;
        return { dispose: () => { capturedOnData = null; } };
      },
      extractRecentText: () => '',
      dispose: () => {},
    };
    const fakeCreateBackend = async (): Promise<TerminalBackendSelection> => ({ backend: fakeBackend });

    const scheduledTimers: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    (globalThis as Record<string, unknown>)['setTimeout'] = (fn: () => void) => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    };
    (globalThis as Record<string, unknown>)['clearTimeout'] = () => {};

    const rawClient = new StepUpTestClient({
      'pty.buffer': () => ({ buffer: 'ready$ ', totalChars: 7 }),
      'pty.resize': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('pty.resize');
        return { ok: true };
      },
      'pty.write': (_params, opts) => {
        if (!opts?.stepUpAssertion) throw makeStepUpError('pty.write');
        return { ok: true };
      },
    });

    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <XtermTerminal
            client={rawClient}
            ptyId="pty_stepup_1"
            createBackend={fakeCreateBackend}
            onNotify={(msg, tone) => notices.push({ msg, tone })}
            onKill={() => {}}
          />,
        );
        await flushMicrotasks();
      });

      // 1. Trigger deterministic resize timer -> pty.resize 428 -> StepUpVerificationModal -> verified retry
      expect(scheduledTimers.length).toBeGreaterThan(0);
      await act(async () => {
        const timerFn = scheduledTimers.pop()!;
        timerFn();
        await flushMicrotasks();
      });
      expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
      await act(async () => {
        clickBtnByText(win.document.body, 'Verify with Passkey');
        await flushMicrotasks();
      });
      const resizeCalls = rawClient.calls.filter((c) => c.method === 'pty.resize');
      expect(resizeCalls).toHaveLength(2);
      expect(resizeCalls[1]?.params).toEqual({ ptyId: 'pty_stepup_1', cols: 100, rows: 30 });
      expect(resizeCalls[1]?.options?.stepUpAssertion).toBeTruthy();

      // 2. Shortcut button Ctrl+C -> pty.write 428 -> StepUpVerificationModal -> verified retry
      await act(async () => {
        clickBtnByText(rootEl, 'Ctrl+C');
        await flushMicrotasks();
      });
      expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
      await act(async () => {
        clickBtnByText(win.document.body, 'Verify with Passkey');
        await flushMicrotasks();
      });

      // 3. Interactive terminal onData -> pty.write 428 -> StepUpVerificationModal -> verified retry
      expect(capturedOnData).not.toBeNull();
      await act(async () => {
        capturedOnData!('ls\n');
        await flushMicrotasks();
      });
      expect(win.document.body.textContent).toContain('Passkey Step-Up Verification');
      await act(async () => {
        clickBtnByText(win.document.body, 'Verify with Passkey');
        await flushMicrotasks();
      });

      const writeCalls = rawClient.calls.filter((c) => c.method === 'pty.write');
      expect(writeCalls).toHaveLength(4);
      expect(writeCalls[1]?.params).toEqual({ ptyId: 'pty_stepup_1', data: '\u0003' });
      expect(writeCalls[1]?.options?.stepUpAssertion).toBeTruthy();
      expect(writeCalls[3]?.params).toEqual({ ptyId: 'pty_stepup_1', data: 'ls\n' });
      expect(writeCalls[3]?.options?.stepUpAssertion).toBeTruthy();
      expect(notices.some((n) => n.tone === 'error')).toBe(false);

      await act(async () => { root.unmount(); });
    } finally {
      (globalThis as Record<string, unknown>)['setTimeout'] = origSetTimeout;
      (globalThis as Record<string, unknown>)['clearTimeout'] = origClearTimeout;
    }
  });
});
