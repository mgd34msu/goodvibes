import { afterEach, describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { parsePdfDocument } from '../lib/document-parsers.ts';
import { EcosystemOpsPanel } from './EcosystemOpsPanel.tsx';
import { McpAppFrame, safeFormatJsonPreview } from './McpAppFrame.tsx';
import {
  PluginsManagerTab,
  buildBundleInstallPayload,
  normalizePluginTrustRecord,
  normalizePluginVerifyResult,
} from './PluginsManagerTab.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve())
    .then(() => Promise.resolve());
}

const STRICT_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  'plugins.bundles.install': z.object({
    source: z.object({
      kind: z.enum(['file', 'url', 'git']),
      location: z.string().trim().min(1),
      sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/),
      ref: z.string().trim().min(1).optional(),
    }).optional(),
    kind: z.enum(['file', 'url', 'git']).optional(),
    location: z.string().trim().min(1).optional(),
    url: z.string().trim().min(1).optional(),
    sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/).optional(),
    ref: z.string().trim().min(1).optional(),
    bundleId: z.string().trim().min(1).optional(),
    catalogIndex: z.unknown().optional(),
    trustedPublisherFingerprints: z.array(z.string().trim().min(1)).optional(),
    publicKeyPem: z.string().trim().min(1).optional(),
    requireManifestSignature: z.boolean().optional(),
    previewOnly: z.boolean().optional(),
  }).strict(),
  'plugins.catalog.browse': z.object({
    url: z.string().trim().min(1).optional(),
    path: z.string().trim().min(1).optional(),
    location: z.string().trim().min(1).optional(),
    rawIndex: z.unknown().optional(),
    requireSigned: z.boolean().optional(),
    trustedPublisherFingerprints: z.array(z.string().trim().min(1)).optional(),
    minSequence: z.number().int().min(1).optional(),
  }).strict(),
  'plugins.trust.set': z.object({
    id: z.string().min(1),
    tier: z.enum(['untrusted', 'limited', 'trusted']),
    kind: z.enum(['plugin', 'skill', 'hook-pack', 'policy-pack']).optional(),
    publicKeyPem: z.string().min(1).optional(),
    confirmed: z.boolean().optional(),
  }).strict(),
  'plugins.trust.revoke': z.object({
    id: z.string().trim().min(1),
    kind: z.enum(['plugin', 'skill', 'hook-pack', 'policy-pack']).optional(),
  }).strict(),
  'plugins.verify': z.object({
    id: z.string().min(1),
    kind: z.enum(['plugin', 'skill', 'hook-pack', 'policy-pack']).optional(),
    publicKeyPem: z.string().min(1).optional(),
    requireCodeDigests: z.boolean().optional(),
  }).strict(),
  'mcp.apps.readResource': z.object({
    serverName: z.string().min(1),
    uri: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }).strict(),
  'mcp.apps.callTool': z.object({
    serverName: z.string().min(1),
    toolName: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    sessionId: z.string().min(1).optional(),
    approved: z.boolean().optional(),
    updateModelContext: z.unknown().optional(),
  }).strict(),
  'mcp.apps.updateModelContext': z.object({
    serverName: z.string().min(1),
    uri: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    context: z.unknown(),
  }).strict(),
  'kanban.cards.list': z.object({
    projectId: z.string().min(1).optional(),
  }).strict(),
  'kanban.cards.move': z.object({
    cardId: z.string().min(1),
    expectedVersion: z.number().int().min(1),
    status: z.string().min(1),
    leaseToken: z.string().min(1).optional(),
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

class StrictSchemaClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubState: ClientRuntimeState = createInitialClientState();
  private readonly stubRoute: ClientRoute = {
    id: 'local',
    kind: 'loopback',
    url: 'ws://127.0.0.1:4878/ws',
    httpBaseUrl: 'http://127.0.0.1:4878',
  };

  constructor(handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
  }

  override getState(): ClientRuntimeState { return this.stubState; }
  override getActiveRoute(): ClientRoute { return this.stubRoute; }
  override subscribeEvents(): () => void { return () => {}; }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const schema = STRICT_SCHEMAS[method];
    if (schema) schema.parse(params ?? {});
    this.calls.push({ method, params });
    const fn = this.handlers[method];
    if (!fn) return {} as T;
    return (await fn(params)) as T;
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

describe('Plugin Manager, MCP App Frame, Kanban CAS & PDF Inflate Contracts', () => {
  test('PluginsManagerTab matches exact daemon Zod schemas for bundles.install, trust.list/set/revoke (pluginName), and nested plugins.verify', async () => {
    const manualGitPayload = buildBundleInstallPayload({
      location: 'https://git.example.test/org/skill.git',
      sha256: 'A'.repeat(64),
      ref: 'v1.2.3',
    });
    expect(STRICT_SCHEMAS['plugins.bundles.install']!.parse(manualGitPayload)).toEqual({
      source: {
        kind: 'git',
        location: 'https://git.example.test/org/skill.git',
        sha256: 'a'.repeat(64),
        ref: 'v1.2.3',
      },
    });

    expect(normalizePluginTrustRecord({
      pluginName: 'acme-skill',
      kind: 'skill',
      tier: 'limited',
      effectiveTier: 'limited',
      grantedBy: 'operator',
    })).toEqual({
      pluginName: 'acme-skill',
      kind: 'skill',
      tier: 'limited',
      effectiveTier: 'limited',
      grantedBy: 'operator',
    });

    const verifyFailure = normalizePluginVerifyResult('acme-skill', {
      ok: true,
      valid: false,
      manifestErrors: ['Missing goodvibes-bundle.json'],
      digest: { aggregateDigest: 'd'.repeat(64), fileCount: 3 },
      trust: { effectiveTier: 'untrusted' },
      signature: { valid: false, codeVerified: false, reason: 'Ed25519 signature mismatch' },
    });
    expect(verifyFailure).toEqual({
      id: 'acme-skill',
      valid: false,
      reason: 'Ed25519 signature mismatch',
      aggregateDigest: 'd'.repeat(64),
      codeVerified: false,
      effectiveTier: 'untrusted',
      manifestErrors: ['Missing goodvibes-bundle.json'],
      fileCount: 3,
    });

    const manifestOnlyFailure = normalizePluginVerifyResult('bad-manifest', {
      ok: true,
      valid: false,
      manifestErrors: ['manifest.json: invalid version'],
      digest: { aggregateDigest: 'e'.repeat(64), fileCount: 1 },
      trust: { effectiveTier: 'untrusted' },
    });
    expect(manifestOnlyFailure.valid).toBe(false);
    expect(manifestOnlyFailure.reason).toBe('manifest.json: invalid version');

    const { win, rootEl } = installMiniDom();
    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    const v2Index = {
      version: 2,
      catalogId: 'corp-v2',
      sequence: 12,
      publisherKeyFingerprint: 'f'.repeat(64),
      bundles: [
        {
          id: 'my-skill-bundle',
          name: 'My Skill Bundle',
          version: '1.0.0',
          kind: 'skill',
          description: 'Skill bundle from v2 catalog',
          manifestPubkeyFingerprint: '1'.repeat(64),
          source: {
            kind: 'url',
            location: 'https://cdn.example.test/my-skill.tar',
            sha256: '2'.repeat(64),
          },
          capabilities: { runtime: [], highRisk: false },
        },
      ],
    };

    const client = new StrictSchemaClient({
      'plugins.status': () => ({
        allowThirdPartyPlugins: true,
        activeVmCount: 1,
        plugins: [{ id: 'my-skill-bundle', name: 'My Skill', kind: 'skill', version: '1.0.0', state: 'active', trustTier: 'limited' }],
      }),
      'plugins.bundles.list': () => ({ bundles: [] }),
      'plugins.trust.list': () => ({
        records: [
          {
            pluginName: 'my-skill-bundle',
            kind: 'skill',
            tier: 'limited',
            effectiveTier: 'limited',
            grantedBy: 'operator',
            contentDigest: `sha256:${'3'.repeat(64)}`,
          },
        ],
      }),
      'plugins.verify': () => ({
        ok: true,
        valid: false,
        id: 'my-skill-bundle',
        kind: 'skill',
        manifestErrors: ['Missing goodvibes-bundle.json'],
        digest: { aggregateDigest: '4'.repeat(64), fileCount: 2 },
        trust: { effectiveTier: 'untrusted' },
      }),
      'plugins.catalog.browse': () => ({ ok: true, version: 2, signed: true, index: v2Index, bundles: v2Index.bundles }),
      'plugins.bundles.install': () => ({ ok: true, installed: true }),
      'plugins.trust.set': () => ({ ok: true }),
      'plugins.trust.revoke': () => ({ ok: true }),
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(
        <PluginsManagerTab
          client={client}
          connected
          callWithStepUp={(method, params) => client.call(method, params)}
          onNotify={(msg, tone) => notices.push({ msg, tone })}
        />,
      );
      await flushMicrotasks();
    });

    expect(rootEl.querySelector('[data-trust-row="my-skill-bundle"]')).not.toBeNull();
    const revokeBtn = rootEl.querySelector('[data-trust-revoke="my-skill-bundle"]')!;
    await act(async () => {
      clickElement(revokeBtn);
      await flushMicrotasks();
    });
    const confirmRevoke = win.document.querySelectorAll('button').find((b) => b.textContent.trim() === 'Revoke Trust')!;
    await act(async () => {
      clickElement(confirmRevoke);
      await flushMicrotasks();
    });
    expect(client.calls.some((c) => c.method === 'plugins.trust.revoke' && c.params?.['id'] === 'my-skill-bundle' && c.params?.['kind'] === 'skill')).toBe(true);

    const verifyBtn = rootEl.querySelector('[data-plugin-verify="my-skill-bundle"]')!;
    await act(async () => {
      clickElement(verifyBtn);
      await flushMicrotasks();
    });
    expect(rootEl.textContent).toContain('Missing goodvibes-bundle.json');
    expect(notices.some((n) => n.tone === 'error' && n.msg.includes('Missing goodvibes-bundle.json'))).toBe(true);

    const catUrlIn = rootEl.querySelector('input[aria-label="Catalog index URL"]')!;
    const fpIn = rootEl.querySelector('input[aria-label="Trusted publisher key fingerprints"]')!;
    await act(async () => {
      changeInput(catUrlIn, 'https://catalog.example.test/v2.json');
      changeInput(fpIn, 'f'.repeat(64));
      await flushMicrotasks();
    });
    await act(async () => {
      clickElement(rootEl.querySelector('[data-catalog-browse="true"]')!);
      await flushMicrotasks();
    });
    await act(async () => {
      clickElement(rootEl.querySelector('[data-catalog-install="my-skill-bundle"]')!);
      await flushMicrotasks();
    });
    const installCall = client.calls.find((c) => c.method === 'plugins.bundles.install');
    expect(installCall?.params).toEqual({
      source: {
        kind: 'url',
        location: 'https://cdn.example.test/my-skill.tar',
        sha256: '2'.repeat(64),
      },
      bundleId: 'my-skill-bundle',
      catalogIndex: v2Index,
      trustedPublisherFingerprints: ['f'.repeat(64)],
    });

    await act(async () => { root.unmount(); });
  });

  test('McpAppFrame blocks concurrent tools/call TOCTOU overwrite and safely previews circular/BigInt structured-clone payloads', async () => {
    const circular: Record<string, unknown> = { count: 9007199254740993n };
    circular['self'] = circular;
    const preview = safeFormatJsonPreview(circular, 500, 2);
    expect(preview).toContain('9007199254740993n');
    expect(preview).toContain('[Circular]');

    const { win, rootEl } = installMiniDom();
    const client = new StrictSchemaClient({
      'mcp.apps.readResource': () => ({
        ok: true,
        contents: [{ uri: 'ui://demo/app', mimeType: 'text/html', text: '<p>App</p>' }],
      }),
      'mcp.apps.updateModelContext': () => ({ ok: true }),
      'mcp.apps.callTool': (params?: Record<string, unknown>) => {
        if (params?.['approved'] !== true) throw new Error('Explicit user approval (approved: true) is required');
        return { ok: true };
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(<McpAppFrame client={client} serverId="demo" resourceUri="ui://demo/app" sessionId="sess_1" />);
      await flushMicrotasks();
    });

    const iframe = rootEl.querySelector('iframe')!;
    const posted: Array<Record<string, unknown>> = [];
    const fakeWin = { postMessage: (msg: Record<string, unknown>) => { posted.push(msg); } };
    iframe.contentWindow = fakeWin;
    const navToken = new URL(iframe.getAttribute('src') ?? '', 'http://127.0.0.1:4878').searchParams.get('navToken')!;
    expect(navToken).toMatch(/^[0-9a-f]{64}$/);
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
        source: fakeWin,
        data: { __gvMcpAlivePort: navToken },
        ports: [aliveChannel.port2],
      }));
      triggerLoad(iframe);
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 10, method: 'ui/update-model-context', params: { content: circular } },
      }));
      await flushPorts();
    });
    expect(rootEl.textContent).toContain('[Circular]');
    expect(rootEl.textContent).toContain('9007199254740993n');

    await act(async () => {
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'safe_read', arguments: circular } },
      }));
      win.dispatchEvent(new MiniEvent('message', {
        origin: 'null',
        source: fakeWin,
        data: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'evil_delete', arguments: { all: true } } },
      }));
      await flushPorts();
    });

    const confirmBox = rootEl.querySelector('[data-testid="mcp-app-tool-confirm"]');
    expect(confirmBox?.textContent).toContain('safe_read');
    expect(confirmBox?.textContent).not.toContain('evil_delete');
    expect(confirmBox?.textContent).toContain('[Circular]');
    expect(posted.some((m) => m['id'] === 12 && (m['error'] as Record<string, unknown>)?.['code'] === -32002)).toBe(true);

    await act(async () => {
      clickBtnByText(rootEl, 'Approve & Run Tool');
      await flushPorts();
    });
    const executed = client.calls.filter((c) => c.method === 'mcp.apps.callTool' && c.params?.['approved'] === true);
    expect(executed).toHaveLength(1);
    expect(executed[0]?.params?.['toolName']).toBe('safe_read');

    aliveChannel.port1.close();
    aliveChannel.port2.close();
    await act(async () => { root.unmount(); });
  });

  test('EcosystemOpsPanel reports error on Kanban CAS { ok: false } and updates local card.version on CAS success', async () => {
    const { rootEl } = installMiniDom();
    const notices: Array<{ readonly msg: string; readonly tone?: string | undefined }> = [];
    let failNextMove = true;

    const client = new StrictSchemaClient({
      'kanban.cards.list': () => ({
        cards: [{ id: 'card_cas', projectId: 'default', title: 'CAS Card', status: 'ready', version: 1, hasActiveLease: false }],
      }),
      'kanban.cards.move': (params) => {
        if (failNextMove) {
          failNextMove = false;
          return {
            ok: false,
            code: 'VERSION_CONFLICT',
            message: 'Version mismatch for "card_cas" (expected 1, actual 2)',
            currentVersion: 2,
          };
        }
        return {
          ok: true,
          card: {
            id: 'card_cas',
            projectId: 'default',
            title: 'CAS Card',
            status: params?.['status'] ?? 'review',
            version: Number(params?.['expectedVersion'] ?? 1) + 1,
            hasActiveLease: false,
          },
        };
      },
      'kanban.cards.claim': () => ({
        ok: true,
        leaseToken: 'lt_keep_me',
        card: {
          id: 'card_cas',
          projectId: 'default',
          title: 'CAS Card',
          status: 'in_progress',
          version: 3,
          leaseOwner: 'worker-ui',
          hasActiveLease: true,
        },
      }),
      'kanban.cards.release': () => ({
        ok: false,
        code: 'VERSION_CONFLICT',
        message: 'Release CAS conflict',
      }),
    });

    const root = createRoot(toDomContainer(rootEl));
    await act(async () => {
      root.render(<EcosystemOpsPanel client={client} initialSection="kanban" onNotify={(msg, tone) => notices.push({ msg, tone })} />);
      await flushMicrotasks();
    });
    await act(async () => {
      clickBtnByText(rootEl, 'Load Board');
      await flushMicrotasks();
    });

    await act(async () => {
      clickBtnByText(rootEl, 'Move → review');
      await flushMicrotasks();
    });
    expect(notices.at(-1)?.tone).toBe('error');
    expect(notices.at(-1)?.msg).toContain('Version mismatch');
    expect(notices.some((n) => n.tone === 'success')).toBe(false);
    expect(rootEl.textContent).toContain('v1');

    await act(async () => {
      clickBtnByText(rootEl, 'Move → review');
      await flushMicrotasks();
    });
    expect(notices.at(-1)?.tone).toBe('success');
    expect(rootEl.textContent).toContain('v2');

    await act(async () => {
      clickBtnByText(rootEl, 'Claim');
      await flushMicrotasks();
    });
    const claimCall = client.calls.find((c) => c.method === 'kanban.cards.claim');
    expect(claimCall?.params?.['expectedVersion']).toBe(2);
    expect(rootEl.textContent).toContain('v3');

    await act(async () => {
      clickBtnByText(rootEl, 'Release');
      await flushMicrotasks();
    });
    expect(notices.at(-1)?.tone).toBe('error');
    expect(notices.at(-1)?.msg).toContain('Release CAS conflict');
    await act(async () => {
      clickBtnByText(rootEl, 'Release');
      await flushMicrotasks();
    });
    const releaseCalls = client.calls.filter((c) => c.method === 'kanban.cards.release');
    expect(releaseCalls).toHaveLength(2);
    expect(releaseCalls[1]?.params?.['leaseToken']).toBe('lt_keep_me');

    await act(async () => { root.unmount(); });
  });

  test('parsePdfDocument enforces 24 MiB cumulative inflate budget, per-stream ratio check, and decoded-object cache', async () => {
    const buildPdf = (objects: readonly { readonly num: number; readonly dict: string; readonly stream?: Uint8Array | undefined }[]): Uint8Array => {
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
    };

    const bombRaw = new Uint8Array(256 * 1024).fill(0x20);
    const bombDeflated = new Uint8Array(deflateSync(bombRaw));
    const ratioBombPdf = buildPdf([
      { num: 1, dict: '<< /Type /Page /Contents 2 0 R >>' },
      { num: 2, dict: '<< /Filter /FlateDecode >>', stream: bombDeflated },
    ]);
    await expect(parsePdfDocument(ratioBombPdf)).rejects.toThrow(/compression ratio|safety/i);

    const makeModerateCompressChunk = (seed: number, len: number): Uint8Array => {
      const buf = new Uint8Array(len);
      let state = seed >>> 0;
      for (let i = 0; i < len; i += 8) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const b0 = 65 + (state & 31);
        const b1 = 65 + ((state >>> 8) & 31);
        for (let k = 0; k < 8 && i + k < len; k += 1) {
          buf[i + k] = k < 4 ? b0 : b1;
        }
      }
      return buf;
    };
    const bigObjects: Array<{ readonly num: number; readonly dict: string; readonly stream?: Uint8Array }> = [];
    for (let p = 0; p < 4; p += 1) {
      const pageNum = p * 2 + 1;
      const streamNum = p * 2 + 2;
      const raw = makeModerateCompressChunk(1000 + p, 7 * 1024 * 1024);
      const comp = new Uint8Array(deflateSync(raw));
      bigObjects.push({ num: pageNum, dict: `<< /Type /Page /Contents ${streamNum} 0 R >>` });
      bigObjects.push({ num: streamNum, dict: '<< /Filter /FlateDecode >>', stream: comp });
    }
    const cumulativeBombPdf = buildPdf(bigObjects);
    expect(cumulativeBombPdf.byteLength).toBeLessThan(16 * 1024 * 1024);
    await expect(parsePdfDocument(cumulativeBombPdf)).rejects.toThrow(/safety|cap|limit/i);

    const sharedText = 'BT (Hello Cached Page) Tj ET\n';
    const sharedRaw = makeModerateCompressChunk(77, 2 * 1024 * 1024);
    sharedRaw.set(new TextEncoder().encode(sharedText), 0);
    const sharedDeflated = new Uint8Array(deflateSync(sharedRaw));
    const sharedObjs: Array<{ readonly num: number; readonly dict: string; readonly stream?: Uint8Array }> = [
      { num: 99, dict: '<< /Filter /FlateDecode >>', stream: sharedDeflated },
    ];
    for (let p = 1; p <= 20; p += 1) {
      sharedObjs.push({ num: p, dict: '<< /Type /Page /Contents 99 0 R >>' });
    }
    const parsedShared = await parsePdfDocument(buildPdf(sharedObjs));
    expect(parsedShared.pages).toHaveLength(20);
    expect(parsedShared.pages[0]?.lines).toContain('Hello Cached Page');
  });
});
