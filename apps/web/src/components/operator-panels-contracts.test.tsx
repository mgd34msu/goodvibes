import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { z } from 'zod';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { OneUseSecretPromptRecord } from '@goodvibes/contracts';
import { resolveDesktopHostSwitchAction } from '../app/useClientPool.ts';
import { useDeepLinks, type PendingApprovalActionState } from '../app/useDeepLinks.ts';
import { decodeBase64Bytes, parseSafeZipArchive } from '../lib/document-parsers.ts';
import { encodeKeyboardEventToVt, feedGhosttyWasmExports } from '../lib/ghostty-terminal-backend.ts';
import { CloudflareOperatorPanel } from './CloudflareOperatorPanel.tsx';
import { CredentialsAndAcpPanel } from './CredentialsAndAcpPanel.tsx';
import { DaemonOpsPanel } from './DaemonOpsPanel.tsx';
import { DriversAndContextPanel } from './DriversAndContextPanel.tsx';
import { EcosystemOpsPanel } from './EcosystemOpsPanel.tsx';
import { McpAppFrame, parseMcpServerNameFromToolName } from './McpAppFrame.tsx';
import { OidcAdminPanel, OidcSsoLoginButton } from './OidcSsoControls.tsx';
import { PluginPanelRenderer, type RenderedPluginPanel } from './PluginPanelRenderer.tsx';
import { PluginsManagerTab } from './PluginsManagerTab.tsx';
import { SecretPromptModal } from './SecretPromptModal.tsx';
import { SessionOpsPanel } from './SessionOpsPanel.tsx';
import { SessionTreeAndWorkspacesPanel, normalizeTreeNodes } from './SessionTreeAndWorkspacesPanel.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

// ---------------------------------------------------------------------------
// Strict Canonical Daemon RPC Zod Schemas (catches EVERY wrong/stripped key!)
// ---------------------------------------------------------------------------

const VALID_SERVER_NAME_RE = /^[a-zA-Z0-9._@-]{1,64}$/;
const VALID_VAULT_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

const STRICT_DAEMON_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  'mcp.apps.readResource': z.object({
    serverName: z.string().regex(VALID_SERVER_NAME_RE),
    uri: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }).strict(),
  'mcp.apps.callTool': z.object({
    serverName: z.string().regex(VALID_SERVER_NAME_RE),
    toolName: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    sessionId: z.string().min(1).optional(),
    approved: z.boolean().optional(),
    updateModelContext: z.unknown().optional(),
  }).strict(),
  'mcp.apps.updateModelContext': z.object({
    serverName: z.string().regex(VALID_SERVER_NAME_RE),
    uri: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    context: z.unknown(),
  }).strict(),
  'session.tree': z.object({
    sessionId: z.string().min(1),
  }).strict(),
  'session.branch.switch': z.object({
    sessionId: z.string().min(1),
    targetLeafId: z.string().min(1),
  }).strict(),
  'session.branch.summarize': z.object({
    sessionId: z.string().min(1),
    branchId: z.string().min(1).optional(),
    leafMessageId: z.string().min(1).optional(),
    summary: z.string().optional(),
  }).strict(),
  'plugins.trust.set': z.object({
    id: z.string().min(1),
    tier: z.enum(['untrusted', 'limited', 'trusted']),
    kind: z.string().min(1).optional(),
    publicKeyPem: z.string().min(1).optional(),
    confirmed: z.boolean().optional(),
  }).strict(),
  'plugins.verify': z.object({
    id: z.string().min(1),
    kind: z.string().min(1).optional(),
    publicKeyPem: z.string().min(1).optional(),
    requireCodeDigests: z.boolean().optional(),
  }).strict(),
  'providers.credentials.add': z.object({
    providerId: z.string().trim().min(1).max(64),
    slotId: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(128).optional(),
    secret: z.string().min(1),
    priority: z.number().int().min(0).max(10_000).optional(),
  }).strict(),
  'providers.credentials.rotate': z.object({
    providerId: z.string().trim().min(1).max(64),
    slotId: z.string().trim().min(1).max(64).optional(),
    sessionId: z.string().min(1).optional(),
    reason: z.string().max(256).optional(),
  }).strict(),
  'acp.agents.install': z.object({
    id: z.string().trim().min(1).max(64).optional(),
    name: z.string().trim().min(1).max(128).optional(),
    command: z.string().trim().min(1).max(512).optional(),
    args: z.array(z.string()).max(64).optional(),
    registryUrl: z.string().url().optional(),
    agentId: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  'secretPrompt.submit': z.object({
    promptId: z.string().min(1),
    value: z.string().min(1),
    saveToVaultKey: z.string().regex(VALID_VAULT_KEY_RE).optional(),
    saveToVaultScope: z.enum(['daemon-needed', 'surface-local']).optional(),
  }).strict(),
  'secretPrompt.cancel': z.object({
    promptId: z.string().min(1),
    reason: z.string().max(256).optional(),
  }).strict(),
  'power.policy.set': z.object({
    mode: z.enum(['off', 'while-active', 'always-while-remote-enabled', 'manual']),
    allowOnBattery: z.boolean().optional(),
  }).strict(),
  'session.handoff': z.object({
    sessionId: z.string().min(1),
    peerId: z.string().min(1).optional(),
    targetUrl: z.string().min(1).optional(),
    targetBearerToken: z.string().min(1).optional(),
    includeDiff: z.boolean().optional(),
    includeGit: z.boolean().optional(),
    scrubOnSecretFallback: z.boolean().optional(),
    version: z.union([z.literal(1), z.literal(2)]).optional(),
  }).strict(),
  'session.handoff.init': z.object({
    handoffId: z.string().min(1),
    totalBytes: z.number().int().min(1),
    totalChunks: z.number().int().min(1),
    sha256: z.string().min(1),
  }).strict(),
  'session.handoff.chunk': z.object({
    transferId: z.string().min(1),
    index: z.number().int().min(0),
    dataBase64: z.string().min(1),
  }).strict(),
  'session.handoff.commit': z.object({
    transferId: z.string().min(1),
    sha256: z.string().min(1),
  }).strict(),
  'kanban.cards.list': z.object({
    projectId: z.string().min(1).optional(),
  }).strict(),
  'kanban.cards.claim': z.object({
    cardId: z.string().min(1),
    workerId: z.string().min(1),
    expectedVersion: z.number().int().min(1),
    leaseToken: z.string().min(1).optional(),
  }).strict(),
  'kanban.cards.release': z.object({
    cardId: z.string().min(1),
    leaseToken: z.string().min(1).optional(),
    force: z.boolean().optional(),
    expectedVersion: z.number().int().min(1),
    nextStatus: z.string().min(1).optional(),
  }).strict(),
};

interface RecordedCall {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

class SchemaValidatingClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubState: ClientRuntimeState;
  private readonly stubRoute: ClientRoute;
  private readonly stubToken?: string | undefined;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
    opts?: {
      readonly state?: ClientRuntimeState | undefined;
      readonly route?: ClientRoute | undefined;
      readonly token?: string | undefined;
    },
  ) {
    super({ wsUrl: opts?.route?.url ?? 'ws://127.0.0.1:4878/ws', token: opts?.token });
    this.handlers = handlers;
    this.stubState = opts?.state ?? createInitialClientState();
    this.stubRoute = opts?.route ?? {
      id: 'local',
      kind: 'loopback',
      url: 'ws://127.0.0.1:4878/ws',
      httpBaseUrl: 'http://127.0.0.1:4878',
    };
    this.stubToken = opts?.token;
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override getActiveRoute(): ClientRoute {
    return this.stubRoute;
  }

  override getAuthToken(): string | undefined {
    return this.stubToken;
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const schema = STRICT_DAEMON_SCHEMAS[method];
    if (schema) {
      schema.parse(params ?? {});
    }
    this.calls.push({ method, params });
    const h = this.handlers[method];
    if (!h) return {} as T;
    return (await h(params)) as T;
  }

  override subscribeEvents(): () => void {
    return () => {};
  }

  override async loadSessionDetail() {
    return {
      cursor: this.stubState.cursor,
      session: this.stubState.sessions[0] ?? {
        id: 'sess_1',
        title: 'Test',
        driverId: 'native' as const,
        projectId: 'proj_1',
        status: 'idle' as const,
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      messages: [],
      queued: [],
      checkpoints: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM harness (no external deps, zero double-casts)
// ---------------------------------------------------------------------------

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
  detail?: unknown;
  origin?: string | undefined;
  source?: unknown;
  data?: unknown;
  ports: readonly MessagePort[];

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; detail?: unknown; origin?: string; source?: unknown; data?: unknown; ports?: readonly MessagePort[] }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
    this.detail = init?.detail;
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

class MiniStorage {
  private readonly store = new Map<string, string>();
  get length(): number { return this.store.size; }
  key(index: number): string | null { return Array.from(this.store.keys())[index] ?? null; }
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
  get srcdoc(): string { return this.attrs.get('srcdoc') ?? ''; }
  set srcdoc(v: string) { this.attrs.set('srcdoc', v); }
  get src(): string { return this.attrs.get('src') ?? ''; }
  set src(v: string) { this.attrs.set('src', v); }
  get referrerPolicy(): string { return this.attrs.get('referrerpolicy') ?? ''; }
  set referrerPolicy(v: string) { this.attrs.set('referrerpolicy', v); }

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
  focus(): void { if (this.ownerDocument) this.ownerDocument.activeElement = this; }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const trimmed = selector.trim();
    const tagAttrMatch = /^([a-zA-Z0-9_-]+)?\[([^=\]*]+)(\*)?(?:="([^"]*)")?\]$/.exec(trimmed);
    const walk = (n: MiniNode): void => {
      for (const c of n.childNodes) {
        if (c instanceof MiniElement) {
          let matches = false;
          if (tagAttrMatch) {
            const tag = tagAttrMatch[1];
            const attrName = tagAttrMatch[2]!;
            const isContains = tagAttrMatch[3] === '*';
            const attrVal = tagAttrMatch[4];
            const tagOk = !tag || c.tagName.toLowerCase() === tag.toLowerCase();
            if (tagOk) {
              const actual = c.getAttribute(attrName);
              if (attrVal === undefined) matches = c.hasAttribute(attrName);
              else if (isContains) matches = actual !== null && actual.includes(attrVal);
              else matches = actual === attrVal;
            }
          } else {
            matches = c.tagName.toLowerCase() === trimmed.toLowerCase();
          }
          if (matches) out.push(c);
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
  readonly CustomEvent = MiniEvent;
  readonly MessageEvent = MiniEvent;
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

function clickBtnByText(root: MiniElement, label: string): void {
  const target = root.querySelectorAll('button').find((b) => b.textContent.includes(label));
  if (!target) throw new Error(`Button containing "${label}" not found`);
  clickElement(target);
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

describe('Strict Daemon-Schema-Validated Operator Panels & Surface Security', () => {
  test('McpAppFrame uses direct opaque-origin src on same-origin cookie hosts, CSP-hardened srcDoc on Bearer hosts, forwards ui/update-model-context, and calls mcp.apps.callTool with serverName/args/approved', async () => {
    expect(parseMcpServerNameFromToolName('mcp:github:get_issue')).toBe('github');
    expect(parseMcpServerNameFromToolName('mcp_github_get_issue')).toBe('github');
    expect(parseMcpServerNameFromToolName('mcp__github__get_issue')).toBe('github');

    const { win, rootEl } = installMiniDom();
    const handlers = {
      'mcp.apps.readResource': () => ({
        ok: true,
        serverName: 'github',
        uri: 'ui://github/pr-viewer',
        contents: [{
          uri: 'ui://github/pr-viewer',
          mimeType: 'text/html',
          text: '<head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.test/"><h1>PR #42</h1></head>',
        }],
      }),
      'mcp.apps.updateModelContext': () => ({ ok: true, exposed: true }),
      'mcp.apps.callTool': (params?: Record<string, unknown>) => {
        if (params?.['approved'] !== true) throw new Error('Explicit user approval (approved: true) is required');
        return { ok: true, output: 'Merged #42' };
      },
    };

    // 1. Same-origin cookie-authenticated client prefers direct opaque-origin src
    const sameOriginClient = new SchemaValidatingClient(handlers);
    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <McpAppFrame
          client={sameOriginClient}
          serverId="github"
          resourceUri="ui://github/pr-viewer"
          sessionId="sess_1"
          httpBaseUrl="http://127.0.0.1:4878"
        />,
      );
      await flushMicrotasks();
    });

    expect(sameOriginClient.calls).toHaveLength(0);
    const directIframe = rootEl.querySelector('iframe');
    expect(directIframe).not.toBeNull();
    expect(directIframe?.getAttribute('sandbox')).toBe('allow-scripts');
    const directSrc = directIframe?.getAttribute('src') ?? '';
    expect(directSrc.startsWith('http://127.0.0.1:4878/api/mcp/apps/github?uri=ui%3A%2F%2Fgithub%2Fpr-viewer&sessionId=sess_1&navToken=')).toBe(true);
    expect(new URL(directSrc).searchParams.get('navToken')).toMatch(/^[0-9a-f]{64}$/);
    expect(directIframe?.srcdoc).toBe('');

    // 2. Bearer-token client falls back to mcp.apps.readResource -> CSP-hardened srcDoc
    const client = new SchemaValidatingClient(handlers, { token: ['gv', 'bearer', 'mcp', '123'].join('_') });
    await act(async () => {
      root.render(
        <McpAppFrame
          client={client}
          serverId="github"
          resourceUri="ui://github/pr-viewer"
          sessionId="sess_1"
          httpBaseUrl="http://127.0.0.1:4878"
        />,
      );
      await flushMicrotasks();
    });

    expect(client.calls[0]).toEqual({
      method: 'mcp.apps.readResource',
      params: { serverName: 'github', uri: 'ui://github/pr-viewer', sessionId: 'sess_1' },
    });
    const iframe = rootEl.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe?.srcdoc).toContain('PR #42');
    expect(iframe?.srcdoc).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'');
    expect(iframe?.srcdoc).not.toContain('default-src *');
    expect(iframe?.srcdoc).not.toContain('https://evil.test/');
    expect(iframe?.getAttribute('src')).toBeNull();

    const postedToIframe: unknown[] = [];
    const fakeFrameWin = { postMessage: (msg: unknown) => { postedToIframe.push(msg); } };
    iframe!.contentWindow = fakeFrameWin;
    const srcDocToken = /__gvMcpAlivePort:"([0-9a-f]{64})"/.exec(iframe!.srcdoc)?.[1] ?? '';
    expect(srcDocToken).toMatch(/^[0-9a-f]{64}$/);
    const aliveChannel = new MessageChannel();
    aliveChannel.port1.onmessage = (e: MessageEvent) => {
      const data: unknown = e.data;
      if (data && typeof data === 'object' && '__gvMcpAlivePing' in data) {
        const ping = (data as { readonly __gvMcpAlivePing?: unknown }).__gvMcpAlivePing;
        if (typeof ping === 'string') {
          aliveChannel.port1.postMessage({ __gvMcpAlivePong: ping });
        }
      }
    };
    aliveChannel.port1.start();
    const flushPorts = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(() => {
          setImmediate(() => {
            void flushMicrotasks().then(resolve);
          });
        });
      });

    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeFrameWin,
        data: { __gvMcpAlivePort: srcDocToken },
        ports: [aliveChannel.port2],
      }));
      triggerLoad(iframe!);
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeFrameWin,
        data: { jsonrpc: '2.0', id: 1, method: 'ui/update-model-context', params: { content: 'untrusted PR body' } },
      }));
      await flushPorts();
    });
    expect(client.calls.some((c) => c.method === 'mcp.apps.updateModelContext' && c.params?.['serverName'] === 'github')).toBe(true);

    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeFrameWin,
        data: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'merge_pr', arguments: { pr: 42 } } },
      }));
      await flushPorts();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Approve & Run Tool');
      await flushPorts();
    });
    const callToolReq = client.calls.findLast((c) => c.method === 'mcp.apps.callTool');
    expect(callToolReq?.params).toEqual({
      serverName: 'github',
      toolName: 'merge_pr',
      args: { pr: 42 },
      approved: true,
      updateModelContext: 'untrusted PR body',
      sessionId: 'sess_1',
    });

    aliveChannel.port1.close();
    aliveChannel.port2.close();
    await act(async () => { root.unmount(); });
  });

  test('SessionTreeAndWorkspacesPanel parses canonical nested message nodes and sends targetLeafId on branch switch', async () => {
    const parsed = normalizeTreeNodes({
      ok: true,
      sessionId: 'sess_1',
      activeLeafId: 'msg_2',
      nodes: [
        { message: { id: 'msg_1', role: 'user', content: 'Hello', createdAt: 1000 }, branchId: 'main', childrenIds: ['msg_2'], depth: 0 },
        { message: { id: 'msg_2', role: 'assistant', content: 'World', createdAt: 1001 }, parentId: 'msg_1', branchId: 'main', childrenIds: [], depth: 1 },
      ],
      summaries: [],
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[1]?.id).toBe('msg_2');
    expect(parsed[1]?.content).toBe('World');

    const { rootEl } = installMiniDom();
    const client = new SchemaValidatingClient({
      'session.tree': () => ({
        ok: true,
        sessionId: 'sess_1',
        activeLeafId: 'msg_1',
        nodes: [
          { message: { id: 'msg_1', role: 'user', content: 'Root prompt', createdAt: 1000 }, branchId: 'main', childrenIds: ['msg_2'], depth: 0 },
          { message: { id: 'msg_2', role: 'assistant', content: 'Alt leaf', createdAt: 1001 }, parentId: 'msg_1', branchId: 'alt', childrenIds: [], depth: 1 },
        ],
        summaries: [],
      }),
      'session.branch.switch': () => ({ ok: true, activeLeafId: 'msg_2' }),
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <SessionTreeAndWorkspacesPanel client={client} activeSessionId="sess_1" onNotify={() => {}} />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Tree');
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('Alt leaf');
    const switchButtons = rootEl.querySelectorAll('button').filter((b) => b.textContent.trim() === 'Switch');
    expect(switchButtons.length).toBe(2);
    await act(async () => {
      clickElement(switchButtons[1]!);
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'session.branch.switch' && c.params?.['targetLeafId'] === 'msg_2')).toBe(true);
    await act(async () => { root.unmount(); });
  });

  test('PluginsManagerTab uses confirmed/publicKeyPem; CredentialsAndAcpPanel uses secret/registryUrl and reports daemon activeSlotId', async () => {
    const { rootEl } = installMiniDom();
    const notifications: string[] = [];
    const client = new SchemaValidatingClient({
      'plugins.status': () => ({ plugins: [{ id: 'p1', name: 'P1', version: '1.0.0', state: 'active', trustTier: 'limited', capabilities: [] }] }),
      'plugins.bundles.list': () => ({ bundles: [] }),
      'plugins.trust.list': () => ({ records: [] }),
      'plugins.verify': () => ({ valid: true, ok: true }),
      'plugins.trust.set': () => ({ ok: true }),
      'providers.credentials.add': () => ({ ok: true, slot: { providerId: 'openai', slotId: 'backup-1' } }),
      'providers.credentials.list': () => ({ slots: [{ providerId: 'openai', slotId: 'slot-a', label: 'Primary' }] }),
      'providers.credentials.rotate': () => ({ ok: true, activeSlotId: 'slot-b' }),
      'acp.agents.install': () => ({ ok: true, installed: [{ id: 'goose' }] }),
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <PluginsManagerTab client={client} connected onNotify={(m) => notifications.push(m)} />,
      );
      await flushMicrotasks();
    });
    const pemTextarea = rootEl.querySelector('textarea');
    if (pemTextarea) {
      await act(async () => {
        changeInput(pemTextarea, '-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----');
        await flushMicrotasks();
      });
    }
    const verifyBtn = rootEl.querySelector('[data-plugin-verify="p1"]');
    expect(verifyBtn).not.toBeNull();
    await act(async () => {
      clickElement(verifyBtn!);
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'plugins.verify' && typeof c.params?.['publicKeyPem'] === 'string')).toBe(true);

    await act(async () => {
      root.render(
        <CredentialsAndAcpPanel client={client} connected onNotify={(m) => notifications.push(m)} />,
      );
      await flushMicrotasks();
    });

    const regInput = rootEl.querySelector('input[placeholder*="registry manifest"]')!;
    await act(async () => {
      changeInput(regInput, 'https://registry.example/acp.json');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Install ACP Agent');
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'acp.agents.install' && c.params?.['registryUrl'] === 'https://registry.example/acp.json')).toBe(true);

    const registerCursorBtn = rootEl.querySelector('[data-acp-preset-register="cursor-agent"]');
    expect(registerCursorBtn).not.toBeNull();
    await act(async () => {
      clickElement(registerCursorBtn!);
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => (
      c.method === 'acp.agents.install'
      && c.params?.['id'] === 'cursor-agent'
      && c.params?.['name'] === 'Cursor Agent (ACP)'
      && c.params?.['command'] === 'cursor-agent'
      && Array.isArray(c.params?.['args'])
      && (c.params?.['args'] as unknown[])[0] === 'acp'
    ))).toBe(true);

    const keyInput = rootEl.querySelector('input[aria-label="Provider credential API key"]')!;
    await act(async () => {
      changeInput(keyInput, 'gv-pool-test-credential-value');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Add Pool Slot');
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'providers.credentials.add' && c.params?.['secret'] === 'gv-pool-test-credential-value')).toBe(true);

    await act(async () => {
      clickBtnByText(rootEl, 'Rotate Pool');
      await flushMicrotasks();
    });
    expect(notifications.some((n) => n.includes('slot-b'))).toBe(true);

    await act(async () => { root.unmount(); });
  });

  test('SecretPromptModal uses saveToVaultKey/saveToVaultScope (no sessionId); DaemonOpsPanel uses valid mod-power modes; SessionOpsPanel isolates chunked v2 to Receive card', async () => {
    const { win, rootEl } = installMiniDom();
    const client = new SchemaValidatingClient({
      'secretPrompt.submit': () => ({ ok: true, savedToVault: true }),
      'secretPrompt.cancel': () => ({ ok: true, cancelled: true }),
      'power.policy.set': () => ({ ok: true }),
      'session.handoff': () => ({ ok: true }),
      'session.handoff.init': () => ({ transferId: 'tr_1' }),
      'session.handoff.chunk': () => ({ ok: true }),
      'session.handoff.commit': () => ({ ok: true }),
    });

    const prompt: OneUseSecretPromptRecord = {
      id: 'sp_modal_1',
      sessionId: 'sess_1',
      label: 'Registry Token',
      status: 'pending',
      expiresAt: 9_000_000,
      createdAt: 1000,
    };

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(<SecretPromptModal prompt={prompt} client={client} />);
      await flushMicrotasks();
    });
    const secretInput = win.document.querySelector('input[type="password"]')!;
    const saveCheck = win.document.querySelector('input[type="checkbox"]')!;
    await act(async () => {
      changeInput(secretInput, 'ephemeral-token-42');
      toggleCheckbox(saveCheck, true);
      await flushMicrotasks();
    });
    const vaultInput = win.document.querySelector('input[aria-label="Vault key name"]')!;
    await act(async () => {
      changeInput(vaultInput, 'mcp.registry.token');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(win.document.body, 'Submit Once');
      await flushMicrotasks();
    });
    expect(client.calls[0]).toEqual({
      method: 'secretPrompt.submit',
      params: {
        promptId: 'sp_modal_1',
        value: 'ephemeral-token-42',
        saveToVaultKey: 'mcp.registry.token',
        saveToVaultScope: 'daemon-needed',
      },
    });

    await act(async () => {
      root.render(<DaemonOpsPanel client={client} connected focus="power" />);
      await flushMicrotasks();
    });
    const modeSelect = rootEl.querySelector('select[aria-label="Power policy mode"]')!;
    const optionValues = modeSelect.querySelectorAll('option').map((o) => o.value);
    expect(optionValues).toEqual(['off', 'while-active', 'always-while-remote-enabled', 'manual']);
    await act(async () => {
      clickBtnByText(rootEl, 'Apply Policy');
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'power.policy.set' && c.params?.['mode'] === 'while-active')).toBe(true);

    await act(async () => {
      root.render(<SessionOpsPanel client={client} activeSessionId="sess_1" onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Handoff');
      await flushMicrotasks();
    });
    const peerInput = rootEl.querySelector('input[placeholder*="Peer Link ID"]')!;
    const bundleArea = rootEl.querySelector('textarea')!;
    const chunkLabel = rootEl.querySelectorAll('label').find((l) => (l.textContent ?? '').includes('Use chunked v2'))!;
    const chunkCheckbox = chunkLabel.querySelector('input[type="checkbox"]')!;
    await act(async () => {
      changeInput(peerInput, 'peer-gpu-1');
      changeInput(bundleArea, '{"sourceSessionId":"sess_old","title":"T","messages":[]}');
      toggleCheckbox(chunkCheckbox, true);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Send Handoff');
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'session.handoff' && c.params?.['sessionId'] === 'sess_1' && c.params?.['peerId'] === 'peer-gpu-1')).toBe(true);
    await act(async () => {
      clickBtnByText(rootEl, 'Receive Handoff');
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'session.handoff.init')).toBe(true);
    expect(client.calls.some((c) => c.method === 'session.handoff.chunk')).toBe(true);
    expect(client.calls.some((c) => c.method === 'session.handoff.commit')).toBe(true);

    await act(async () => { root.unmount(); });
  });

  test('resolveDesktopHostSwitchAction maps local/tailscale/relay cleanly and useDeepLinks handles host/<id>/<subroute>', async () => {
    expect(resolveDesktopHostSwitchAction({
      id: 'local',
      label: 'Local Daemon',
      url: 'http://127.0.0.1:4878',
      routeTier: 'local',
    })).toEqual({ action: 'local', url: 'http://127.0.0.1:4878' });

    const tsAction = resolveDesktopHostSwitchAction({
      id: 'prod-ts',
      label: 'Prod Tailscale',
      url: 'https://prod.ts.net:4878',
      route_tier: 'tailscale',
    });
    expect(tsAction?.action).toBe('cluster');
    if (tsAction?.action === 'cluster') {
      expect(tsAction.route.kind).toBe('tailnet');
      expect(tsAction.route.nodeId).toBe('prod-ts');
    }

    const relayAction = resolveDesktopHostSwitchAction({
      id: 'relayed-mac',
      label: 'Relayed Mac',
      url: 'wss://relay.example/ws',
      relay_url: 'gvrelay1.eyJ2IjoxfQ',
      route_tier: 'relay',
    });
    expect(relayAction?.action).toBe('cluster');
    if (relayAction?.action === 'cluster') {
      expect(relayAction.route.kind).toBe('relay');
      expect(relayAction.route.relayPayload).toBe('gvrelay1.eyJ2IjoxfQ');
    }

    const { win, rootEl } = installMiniDom();
    const switchedHosts: string[] = [];
    const destinations: string[] = [];
    const sessions: Array<string | undefined> = [];

    function Harness() {
      const rawClientRef = useRef<GoodVibesClient | null>(null);
      const clientRef = useRef<GoodVibesClient | null>(null);
      const poolRef = useRef(null);
      const activeEnvIdRef = useRef('default');
      const hostEpochRef = useRef(0);
      const deepLinkSeqRef = useRef(0);
      const [pendingApproval, setPendingApproval] = useState<PendingApprovalActionState | null>(null);
      useDeepLinks({
        rawClientRef,
        clientRef,
        poolRef,
        activeEnvIdRef,
        hostEpochRef,
        deepLinkSeqRef,
        connection: 'connected',
        pendingApprovalAction: pendingApproval,
        setPendingApprovalAction: setPendingApproval,
        setConfirmDenyApproval: () => {},
        setDestination: (d) => { if (typeof d === 'string') destinations.push(d); },
        setActiveSessionId: (s) => { if (typeof s === 'string') sessions.push(s); },
        setSidebarOpen: () => {},
        setPlacesInitialTab: () => {},
        setWorkInitialTab: () => {},
        setFocusApprovalId: () => {},
        onSwitchHost: (hostId) => { switchedHosts.push(hostId); },
        openInspector: () => {},
        openSettingsTab: () => {},
        callWithStepUp: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
        notify: () => {},
      });
      return null;
    }

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(<Harness />);
      await flushMicrotasks();
    });
    await act(async () => {
      win.dispatchEvent(new MiniEvent('goodvibes:deep-link', { detail: '#/host/prod/work' }));
      win.dispatchEvent(new MiniEvent('goodvibes:deep-link', { detail: '#/host/local/session/sess_9' }));
      await flushMicrotasks();
    });
    expect(switchedHosts).toEqual(['prod', 'local']);
    expect(destinations).toEqual(['work', 'chat']);
    expect(sessions).toEqual(['sess_9']);

    await act(async () => { root.unmount(); });
  });

  test('parseSafeZipArchive rejects forged Central Directory ZIP bombs and decodeBase64Bytes rejects oversized base64 pre-decode', async () => {
    const payload = new Uint8Array(64 * 1024).fill(65);
    const deflated = new Uint8Array(deflateRawSync(payload));
    const nameBytes = new TextEncoder().encode('word/document.xml');

    const local = new Uint8Array(30 + nameBytes.length + deflated.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(18, deflated.byteLength, true);
    lv.setUint32(22, 10, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(deflated, 30 + nameBytes.length);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(20, deflated.byteLength, true);
    cv.setUint32(24, 10, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, 0, true);
    cd.set(nameBytes, 46);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.byteLength, true);
    ev.setUint32(16, local.byteLength, true);

    const zipBytes = new Uint8Array(local.byteLength + cd.byteLength + eocd.byteLength);
    zipBytes.set(local, 0);
    zipBytes.set(cd, local.byteLength);
    zipBytes.set(eocd, local.byteLength + cd.byteLength);

    await expect(parseSafeZipArchive(zipBytes)).rejects.toThrow(/compression ratio|safety/i);

    const hugeBase64 = 'A'.repeat(23 * 1024 * 1024);
    expect(decodeBase64Bytes(hugeBase64)).toBeNull();
  });

  test('Host-switch guards drop stale Host A responses, clear secrets on submit, OidcSsoLoginButton requires enabled=true, and EcosystemOpsPanel uses hasActiveLease', async () => {
    const { rootEl } = installMiniDom();
    let resolveHostA!: (v: unknown) => void;
    const hostAPromise = new Promise((r) => { resolveHostA = r; });

    const clientA = new SchemaValidatingClient({
      'daemon.outbox.deadLetters': () => hostAPromise,
      'auth.oidc.status': () => ({ configured: true, enabled: false, providerName: 'DisabledIdP' }),
    });
    const clientB = new SchemaValidatingClient({
      'auth.oidc.status': () => ({ configured: true, enabled: true, providerName: 'ActiveIdP' }),
      'auth.oidc.configure': () => ({ ok: true }),
      'cloudflare.token.create': () => ({ ok: true }),
      'cloudflare.access.jwt.verify': () => ({ ok: true }),
      'drivers.auth.submitCode': () => ({ ok: true }),
      'kanban.cards.list': () => ({
        cards: [{ id: 'card_1', projectId: 'default', title: 'Fix Auth', status: 'ready', version: 1, hasActiveLease: true }],
      }),
      'kanban.cards.claim': () => ({ ok: true, leaseToken: 'lt_once_1' }),
      'kanban.cards.release': () => ({ ok: true }),
    });

    const root = createRoot(toDomContainer(rootEl));

    // 1. Mid-flight host switch in DaemonOpsPanel ignores Host A completion
    await act(async () => {
      root.render(<DaemonOpsPanel client={clientA} connected focus="daemon" />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'List Dead Letters');
      await flushMicrotasks();
    });
    await act(async () => {
      root.render(<DaemonOpsPanel client={clientB} connected focus="daemon" />);
      await flushMicrotasks();
    });
    await act(async () => {
      resolveHostA({ rows: [{ id: 99, kind: 'host-a-stale-row', status: 'dead' }] });
      await flushMicrotasks();
    });
    expect(rootEl.textContent).not.toContain('host-a-stale-row');

    // 2. OidcSsoLoginButton renders null when configured=true, enabled=false; renders link when enabled=true
    await act(async () => {
      root.render(<OidcSsoLoginButton daemonUrl="http://127.0.0.1:4878" client={clientA} />);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('[data-testid="oidc-sso-login-btn"]')).toBeNull();

    await act(async () => {
      root.render(<OidcSsoLoginButton daemonUrl="http://127.0.0.1:4878" client={clientB} />);
      await flushMicrotasks();
    });
    expect(rootEl.querySelector('[data-testid="oidc-sso-login-btn"]')?.textContent).toContain('ActiveIdP');

    // 3. Secret inputs cleared immediately on submit in OidcAdminPanel, CloudflareOperatorPanel, DriversAndContextPanel
    await act(async () => {
      root.render(<OidcAdminPanel client={clientB} connected />);
      await flushMicrotasks();
    });
    const issuerIn = rootEl.querySelector('input[placeholder*="Issuer URL"]')!;
    const cidIn = rootEl.querySelector('input[placeholder="Client ID"]')!;
    const secIn = rootEl.querySelector('input[type="password"]')!;
    const redirIn = rootEl.querySelector('input[placeholder*="Redirect URI"]')!;
    await act(async () => {
      changeInput(issuerIn, 'https://idp.example');
      changeInput(cidIn, 'client-1');
      changeInput(secIn, 'oidc-secret-val');
      changeInput(redirIn, 'https://daemon.example/api/auth/oidc/callback');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Save OIDC Config');
      await flushMicrotasks();
    });
    expect(secIn.value).toBe('');

    await act(async () => {
      root.render(<CloudflareOperatorPanel client={clientB} accountId="acc_1" onChangeAccountId={() => {}} onNotify={() => {}} />);
      await flushMicrotasks();
    });
    const bootIn = rootEl.querySelector('input[placeholder*="Bootstrap token"]')!;
    await act(async () => {
      changeInput(bootIn, 'cf-boot-secret');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Mint Operational Token');
      await flushMicrotasks();
    });
    expect(bootIn.value).toBe('');

    await act(async () => {
      root.render(<DriversAndContextPanel client={clientB} connected />);
      await flushMicrotasks();
    });
    const flowIn = rootEl.querySelector('input[placeholder="Auth Flow ID"]')!;
    const codeIn = rootEl.querySelector('input[placeholder*="OAuth authorization code"]')!;
    await act(async () => {
      changeInput(flowIn, 'flow_1');
      changeInput(codeIn, 'oauth-code-secret');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Submit Auth Code');
      await flushMicrotasks();
    });
    expect(codeIn.value).toBe('');

    // 4. EcosystemOpsPanel displays hasActiveLease and cycles leaseToken cleanly on claim -> release
    await act(async () => {
      root.render(<EcosystemOpsPanel client={clientB} initialSection="kanban" onNotify={() => {}} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Board');
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('lease:active');
    await act(async () => {
      clickBtnByText(rootEl, 'Claim');
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Release');
      await flushMicrotasks();
    });
    expect(clientB.calls.some((c) => c.method === 'kanban.cards.release' && c.params?.['leaseToken'] === 'lt_once_1')).toBe(true);

    await act(async () => { root.unmount(); });
  });

  test('Ghostty allows Shift+Tab focus exit and guards WASM alloc/free; Inspector preview has no-referrer; PluginPanelRenderer uses authenticated srcDoc on Bearer hosts', async () => {
    expect(encodeKeyboardEventToVt({ key: 'Tab', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false } as KeyboardEvent)).toBeNull();
    expect(encodeKeyboardEventToVt({ key: 'Tab', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false } as KeyboardEvent)).toBe('\t');

    const mem = new WebAssembly.Memory({ initial: 1 });
    let freed = 0;
    expect(feedGhosttyWasmExports({
      memory: mem,
      ghostty_alloc: () => 0,
      ghostty_free: () => { freed += 1; },
      ghostty_term_feed: () => {},
    }, 1, new Uint8Array([1, 2, 3]))).toBe(false);
    expect(freed).toBe(0);

    expect(() => feedGhosttyWasmExports({
      memory: mem,
      ghostty_alloc: () => 16,
      ghostty_free: () => { freed += 1; },
      ghostty_term_feed: () => { throw new Error('feed boom'); },
    }, 1, new Uint8Array([1, 2, 3]))).toThrow('feed boom');
    expect(freed).toBe(1);

    const inspectorSrc = readFileSync(resolve(import.meta.dir, 'InspectorPanels.tsx'), 'utf8');
    const previewIframeMatches = inspectorSrc.match(/className="gv-preview-iframe"/g) ?? [];
    expect(previewIframeMatches.length).toBeGreaterThanOrEqual(2);
    expect(inspectorSrc).toContain('src={effectivePreviewUrl}\n                        sandbox="allow-scripts allow-forms"\n                        referrerPolicy="no-referrer"');

    const { rootEl } = installMiniDom();
    const prevFetch = globalThis.fetch;
    const seenHeaders: string[] = [];
    globalThis.fetch = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const hdrs = new Headers(init?.headers);
        seenHeaders.push(hdrs.get('Authorization') ?? '');
        return new Response('<div>Authenticated Plugin HTML</div>', { status: 200 });
      },
      { preconnect: () => {} },
    );

    try {
      const bearerClient = new SchemaValidatingClient({}, { token: 'gv_bearer_test_123' });
      const panel: RenderedPluginPanel = {
        pluginId: 'ops-suite',
        id: 'dash',
        title: 'Ops Dashboard',
        hasUiHtml: true,
      };
      const root = createRoot(toDomContainer(rootEl));
      await act(async () => {
        root.render(
          <PluginPanelRenderer
            panel={panel}
            client={bearerClient}
            httpBaseUrl="http://127.0.0.1:4878"
          />,
        );
        await flushMicrotasks();
      });
      expect(seenHeaders).toEqual(['Bearer gv_bearer_test_123']);
      const iframe = rootEl.querySelector('iframe');
      expect(iframe?.srcdoc).toContain('Authenticated Plugin HTML');
      expect(iframe?.getAttribute('src')).toBeNull();
      expect(iframe?.referrerPolicy).toBe('no-referrer');
      await act(async () => { root.unmount(); });
    } finally {
      globalThis.fetch = prevFetch;
    }

    const ssrHtml = renderToStaticMarkup(
      <PluginPanelRenderer
        panel={{ pluginId: 'ops-suite', id: 'dash', title: 'Ops', hasUiHtml: true }}
        httpBaseUrl="http://127.0.0.1:4878"
      />,
    );
    expect(ssrHtml).toContain('src="http://127.0.0.1:4878/api/plugins/panel-html/ops-suite/dash"');
  });
});
