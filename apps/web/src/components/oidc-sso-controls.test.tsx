import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRoute,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import { OidcAdminPanel, type OidcRevokedUserItem, type OidcStatusSnapshot } from './OidcSsoControls.tsx';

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

class MockOidcClient extends GoodVibesClient {
  readonly calls: RecordedCall[] = [];
  private readonly handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>;
  private readonly stubState: ClientRuntimeState;
  private readonly stubRoute: ClientRoute;

  constructor(
    handlers: Record<string, (params?: Record<string, unknown>) => unknown | Promise<unknown>>,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.handlers = handlers;
    this.stubState = createInitialClientState();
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

  createElement(tag: string): MiniElement {
    return tag.toLowerCase() === 'iframe' ? new MiniIFrameElement('iframe', this) : new MiniElement(tag, this);
  }
  createElementNS(ns: string, tag: string): MiniElement { return new MiniElement(tag, this, ns); }
  createTextNode(data: string): MiniText { return new MiniText(data, this); }
  createComment(data: string): MiniComment { return new MiniComment(data, this); }
  querySelectorAll(selector: string): MiniElement[] { return this.documentElement.querySelectorAll(selector); }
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

describe('OidcAdminPanel revoked user management', () => {
  test('hydrates revokedUsers from auth.oidc.status, refreshes after revokeUser, and calls auth.oidc.unrevokeUser on Restore click', async () => {
    const { rootEl } = installMiniDom();
    const notifications: Array<{ msg: string; tone?: string | undefined }> = [];

    let revokedList: OidcRevokedUserItem[] = [
      {
        userId: 'user-alice',
        revokedAt: 1700000000000,
        epoch: 1,
        reason: 'offboarded',
      },
    ];

    const client = new MockOidcClient({
      'auth.oidc.status': (): OidcStatusSnapshot => ({
        configured: true,
        enabled: true,
        issuerUrl: 'https://idp.example.test',
        clientId: 'gv-client',
        redirectUri: 'https://gv.example.test/api/auth/oidc/callback',
        revokedUsersCount: revokedList.length,
        revokedUsers: [...revokedList],
      }),
      'auth.oidc.revokeUser': (params) => {
        const userId = String(params?.['userId'] ?? '');
        revokedList = [
          { userId, revokedAt: 1700000005000, epoch: 1 },
          ...revokedList.filter((u) => u.userId !== userId),
        ];
        return { ok: true, userId, epoch: 1, revoked: true };
      },
      'auth.oidc.unrevokeUser': (params) => {
        const userId = String(params?.['userId'] ?? '');
        revokedList = revokedList.filter((u) => u.userId !== userId);
        return { ok: true, userId, epoch: 1, revoked: false, localRevoked: false, wasRevoked: true };
      },
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <OidcAdminPanel
            client={client}
            connected
            onNotify={(msg, tone) => notifications.push({ msg, tone })}
          />,
        );
        await flushMicrotasks();
      });

      // Hydrated revoked user appears with reason and Restore button
      const listEl = rootEl.findByTestId('oidc-revoked-users-list');
      expect(listEl).not.toBeNull();
      expect(listEl?.textContent).toContain('Revoked OIDC Users (1)');
      expect(listEl?.textContent).toContain('user-alice');
      expect(listEl?.textContent).toContain('offboarded');
      expect(rootEl.findByTestId('oidc-unrevoke-btn-user-alice')).not.toBeNull();

      // Revoking a second user refreshes auth.oidc.status and shows user-bob immediately
      const revokeInput = rootEl.querySelectorAll('input').find((i) =>
        i.placeholder.includes('Subject to revoke'),
      );
      expect(revokeInput).toBeDefined();
      const revokeBtn = rootEl.querySelectorAll('button').find((b) =>
        b.textContent.includes('Revoke User'),
      );
      expect(revokeBtn).toBeDefined();

      await act(async () => {
        fireInputChange(revokeInput!, 'user-bob');
        await flushMicrotasks();
      });
      await act(async () => {
        revokeBtn!.click();
        await flushMicrotasks();
      });

      expect(client.calls.some((c) => c.method === 'auth.oidc.revokeUser' && c.params?.['userId'] === 'user-bob')).toBe(true);
      expect(rootEl.findByTestId('oidc-revoked-user-user-bob')).not.toBeNull();
      expect(rootEl.findByTestId('oidc-revoked-users-list')?.textContent).toContain('Revoked OIDC Users (2)');

      // Clicking Restore on user-alice calls auth.oidc.unrevokeUser and refreshes status
      const restoreAliceBtn = rootEl.findByTestId('oidc-unrevoke-btn-user-alice');
      expect(restoreAliceBtn).not.toBeNull();
      await act(async () => {
        restoreAliceBtn!.click();
        await flushMicrotasks();
      });

      expect(client.calls.some((c) => c.method === 'auth.oidc.unrevokeUser' && c.params?.['userId'] === 'user-alice')).toBe(true);
      expect(rootEl.findByTestId('oidc-revoked-user-user-alice')).toBeNull();
      expect(rootEl.findByTestId('oidc-revoked-user-user-bob')).not.toBeNull();
      expect(notifications.some((n) => n.msg.includes('Restored OIDC user user-alice') && n.tone === 'success')).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  test('shows amber warning banner and requires explicit checkbox confirmation before saving OIDC with blank allowlists', async () => {
    const { rootEl } = installMiniDom();
    const client = new MockOidcClient({
      'auth.oidc.status': (): OidcStatusSnapshot => ({
        configured: true,
        enabled: true,
        issuerUrl: 'https://idp.example.test',
        clientId: 'gv-client',
        redirectUri: 'https://gv.example.test/api/auth/oidc/callback',
        defaultRole: 'viewer',
        allowedEmails: [],
        allowedEmailDomains: [],
        openToAllVerifiedAccounts: true,
        warning: 'OIDC SSO is enabled with no allowed emails or email domains configured: any verified account at this identity provider can sign in with defaultRole "viewer".',
      }),
      'auth.oidc.configure': (params) => ({
        ok: true,
        enabled: params?.['enabled'] ?? true,
        issuerUrl: params?.['issuerUrl'],
        clientId: params?.['clientId'],
        redirectUri: params?.['redirectUri'],
        allowedEmails: params?.['allowedEmails'] ?? [],
        allowedEmailDomains: params?.['allowedEmailDomains'] ?? [],
        openToAllVerifiedAccounts:
          (params?.['enabled'] ?? true) === true
          && ((params?.['allowedEmails'] as string[] | undefined)?.length ?? 0) === 0
          && ((params?.['allowedEmailDomains'] as string[] | undefined)?.length ?? 0) === 0,
      }),
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<OidcAdminPanel client={client} connected />);
        await flushMicrotasks();
      });

      // Hydrated unrestricted config immediately displays amber warning banner and confirmation checkbox
      const banner = rootEl.findByTestId('oidc-open-allowlist-warning');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('any verified account');

      const confirmBox = rootEl.findByTestId('oidc-confirm-open-allowlist');
      expect(confirmBox).not.toBeNull();
      expect(confirmBox?.checked).toBe(false);

      const saveBtn = rootEl.querySelectorAll('button').find((b) => b.textContent.includes('Save OIDC Config'));
      expect(saveBtn).toBeDefined();
      expect(saveBtn?.disabled).toBe(true);

      // Checking the confirmation box enables Save and allows saving
      await act(async () => {
        confirmBox!.checked = true;
        const onChange = getReactProps(confirmBox!)['onChange'];
        if (typeof onChange === 'function') onChange({ target: confirmBox, currentTarget: confirmBox });
        await flushMicrotasks();
      });
      expect(saveBtn?.disabled).toBe(false);

      await act(async () => {
        saveBtn!.click();
        await flushMicrotasks();
      });
      expect(client.calls.some((c) => c.method === 'auth.oidc.configure')).toBe(true);

      // Providing an allowed domain hides the confirmation checkbox and keeps Save enabled
      const domainInput = rootEl.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === 'Allowed email domains');
      expect(domainInput).toBeDefined();
      await act(async () => {
        fireInputChange(domainInput!, 'company.test');
        await flushMicrotasks();
      });
      expect(rootEl.findByTestId('oidc-confirm-open-allowlist')).toBeNull();
      expect(saveBtn?.disabled).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
