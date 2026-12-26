import { afterEach, describe, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  CLIENT_RELAY_PAIRING_PREFIX,
  parseRelayPairingPayload,
  relayBase64UrlEncode,
  type ParsedRelayPairingPayload,
  type RedeemPairingCodeOverRelayOptions,
  type RelayedPairingRedeemResult,
} from '@goodvibes/client-runtime';
import { ConnectionGate } from './Overlays.tsx';
import { resolveInitialRelayAuthMode } from './RelayPairForm.tsx';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());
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
  value = '';
  type = '';
  placeholder = '';

  constructor(tagName: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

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

function findButton(root: MiniElement, matcher: (btn: MiniElement) => boolean, label: string): MiniElement {
  const found = root.querySelectorAll('button').find(matcher);
  if (!found) {
    throw new Error(`Button "${label}" not found`);
  }
  return found;
}

function findInputByAriaLabel(root: MiniElement, ariaLabel: string): MiniElement {
  const found = root.querySelectorAll('input').find((i) => i.getAttribute('aria-label') === ariaLabel);
  if (!found) {
    throw new Error(`Input aria-label="${ariaLabel}" not found`);
  }
  return found;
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

async function makeValidRelayPayload(): Promise<{
  readonly encoded: string;
  readonly parsed: ParsedRelayPairingPayload;
}> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const hash = await crypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from('goodvibes-relay-rid-v1\n'), rawPub]));
  const rid = `rid_${relayBase64UrlEncode(new Uint8Array(hash, 0, 24))}`;
  const payloadObj = {
    p: 1,
    u: 'wss://relay.example.test/ws',
    r: rid,
    k: relayBase64UrlEncode(rawPub),
    c: 'gvrc_cold_pair_webui_1234567890',
    l: 'Home Box',
  };
  const encoded = `${CLIENT_RELAY_PAIRING_PREFIX}${relayBase64UrlEncode(new TextEncoder().encode(JSON.stringify(payloadObj)))}`;
  const parsed = await parseRelayPairingPayload(encoded);
  return { encoded, parsed };
}

describe('RelayPairForm & ConnectionGate cold-pair over relay UX', () => {
  test('resolveInitialRelayAuthMode defaults to pair when pairCode is provided or cold, and token when only token is present', () => {
    expect(resolveInitialRelayAuthMode({ pairCode: 'GVP-1234', token: '' })).toBe('pair');
    expect(resolveInitialRelayAuthMode({ pairCode: 'GVP-1234', token: 'gvdev_existing' })).toBe('pair');
    expect(resolveInitialRelayAuthMode({ pairCode: '', token: '' })).toBe('pair');
    expect(resolveInitialRelayAuthMode({ pairCode: '', token: 'gvdev_existing' })).toBe('token');
  });

  test('ConnectionGate Relay tab redeems a one-time pairing code via redeemPairingCodeOverRelay and connects immediately with the minted token', async () => {
    const { rootEl } = installMiniDom();
    const { encoded, parsed } = await makeValidRelayPayload();
    const redeemCalls: RedeemPairingCodeOverRelayOptions[] = [];
    const relayConnections: Array<{ readonly relay: ParsedRelayPairingPayload; readonly token: string }> = [];

    const stubRedeem = async (opts: RedeemPairingCodeOverRelayOptions): Promise<RelayedPairingRedeemResult> => {
      redeemCalls.push(opts);
      return {
        token: 'gvdev_minted_cold_relay_tok',
        bearerToken: 'gvdev_minted_cold_relay_tok',
        deviceId: 'dev_cold_1',
        deviceName: opts.deviceName,
        principalId: 'client-cold-1',
        scopes: ['session:read', 'session:write'],
        offers: [],
        pairing: parsed,
      };
    };

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            onReconnect={() => {}}
            onReconnectRelay={(relay, token) => {
              relayConnections.push({ relay, token });
            }}
            redeemOverRelay={stubRedeem}
          />,
        );
      });

      // Switch to Relay tab
      const relayTab = findButton(rootEl, (b) => b.textContent.trim() === 'Relay', 'Relay');
      await act(async () => { relayTab.click(); });

      // Cold-pair mode is active by default: fill gvrelay1.* payload, pairing code, and device name
      const payloadInput = findInputByAriaLabel(rootEl, 'Relay pairing payload');
      const pairCodeInput = findInputByAriaLabel(rootEl, 'Relay pairing code');
      const deviceNameInput = findInputByAriaLabel(rootEl, 'Relay device name');

      await act(async () => {
        fireInputChange(payloadInput, encoded);
        fireInputChange(pairCodeInput, 'GVP-COLD-999');
        fireInputChange(deviceNameInput, 'Travel Tablet');
      });

      const submitBtn = findButton(rootEl, (b) => b.getAttribute('data-testid') === 'relay-connect-submit', 'submit');
      expect(submitBtn.textContent).toContain('Pair & Connect via Relay');
      expect(submitBtn.disabled).toBe(false);

      await act(async () => {
        submitBtn.click();
        await flushMicrotasks();
      });

      expect(redeemCalls.length).toBe(1);
      expect(redeemCalls[0]).toEqual({
        pairing: encoded,
        pairCode: 'GVP-COLD-999',
        deviceName: 'Travel Tablet',
      });
      expect(relayConnections.length).toBe(1);
      expect(relayConnections[0]!.token).toBe('gvdev_minted_cold_relay_tok');
      expect(relayConnections[0]!.relay.rendezvousId).toBe(parsed.rendezvousId);
      expect(rootEl.textContent).toContain('Paired via relay');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  test('ConnectionGate Relay tab supports switching to Bearer Token mode and surfaces relay pairing errors cleanly', async () => {
    const { rootEl } = installMiniDom();
    const { encoded, parsed } = await makeValidRelayPayload();
    let redeemCount = 0;
    const relayConnections: Array<{ readonly relay: ParsedRelayPairingPayload; readonly token: string }> = [];

    const failingRedeem = async (): Promise<RelayedPairingRedeemResult> => {
      redeemCount += 1;
      throw new Error('Relayed pairing failed (HTTP 401): Pairing code expired');
    };

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            initialPairCode="GVP-PREFILLED"
            onReconnect={() => {}}
            onReconnectRelay={(relay, token) => {
              relayConnections.push({ relay, token });
            }}
            redeemOverRelay={failingRedeem}
          />,
        );
      });

      // Switch to Relay tab -> initialPairCode keeps cold-pair mode active with code prefilled
      const relayTab = findButton(rootEl, (b) => b.textContent.trim() === 'Relay', 'Relay');
      await act(async () => { relayTab.click(); });

      const payloadInput = findInputByAriaLabel(rootEl, 'Relay pairing payload');
      const pairCodeInput = findInputByAriaLabel(rootEl, 'Relay pairing code');
      expect(pairCodeInput.value).toBe('GVP-PREFILLED');

      await act(async () => { fireInputChange(payloadInput, encoded); });
      const submitBtn = findButton(rootEl, (b) => b.getAttribute('data-testid') === 'relay-connect-submit', 'submit');
      await act(async () => {
        submitBtn.click();
        await flushMicrotasks();
      });

      expect(redeemCount).toBe(1);
      expect(relayConnections.length).toBe(0);
      expect(rootEl.textContent).toContain('Relay pairing failed');
      expect(rootEl.textContent).toContain('Pairing code expired');

      // Switch to Bearer Token mode -> connects directly with existing token without invoking redeemOverRelay
      const tokenModeBtn = findButton(rootEl, (b) => b.getAttribute('data-testid') === 'relay-auth-token', 'Bearer Token');
      await act(async () => { tokenModeBtn.click(); });

      const tokenInput = findInputByAriaLabel(rootEl, 'Relay bearer token');
      await act(async () => { fireInputChange(tokenInput, 'gvdev_existing_token_77'); });

      const connectBtn = findButton(rootEl, (b) => b.getAttribute('data-testid') === 'relay-connect-submit', 'submit');
      expect(connectBtn.textContent).toContain('Connect via Relay');

      await act(async () => {
        connectBtn.click();
        await flushMicrotasks();
      });

      expect(redeemCount).toBe(1);
      expect(relayConnections.length).toBe(1);
      expect(relayConnections[0]!.token).toBe('gvdev_existing_token_77');
      expect(relayConnections[0]!.relay.relayUrl).toBe(parsed.relayUrl);
      expect(relayConnections[0]!.relay.relayCode).toBe(parsed.relayCode);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
