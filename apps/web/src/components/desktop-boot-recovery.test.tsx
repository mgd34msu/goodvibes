import { afterEach, describe, expect, test } from 'bun:test';
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { subscribeDesktopMenuEvents } from '../lib/desktop-bridge.ts';
import { showHosts, THIS_COMPUTER } from '../lib/desktop-hosts.ts';
import { ArtifactsPanel } from './ArtifactsPanel.tsx';
import { DesktopShellSettings } from './DesktopShellSettings.tsx';
import { DiffFileCard } from './DiffFileCard.tsx';
import { ConnectionGate } from './Overlays.tsx';
import { ScreenshotAnnotatorModal } from './ScreenshotAnnotatorModal.tsx';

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
  readonly detail: unknown;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  target: unknown = null;
  currentTarget: unknown = null;

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; detail?: unknown }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? true;
    this.cancelable = init?.cancelable ?? true;
    this.detail = init?.detail;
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
  checked = false;
  selected = false;
  defaultSelected = false;
  tabIndex = 0;

  get options(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement && c.tagName === 'OPTION');
  }

  get length(): number {
    return this.options.length;
  }

  focus(): void {}

  querySelectorAll(): MiniElement[] {
    return [];
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    let cur = other instanceof MiniNode ? other.parentNode : null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  constructor(tagName: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, tagName.toUpperCase(), doc);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', v);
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

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniWindow {
  readonly document: MiniDocument;
  readonly Node = MiniNode;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly location = {
    href: 'tauri://localhost/',
    origin: 'tauri://localhost',
    protocol: 'tauri:',
    host: 'localhost',
    hostname: 'localhost',
    pathname: '/',
    search: '',
    hash: '#/chat',
  };
  readonly __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  private readonly listeners = new Map<string, ListenerRecord[]>();

  constructor(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
    this.document = new MiniDocument(this);
    if (invoke) this.__TAURI_INTERNALS__ = { invoke };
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

  dispatchEvent(ev: MiniEvent | Event): boolean {
    const mini = ev instanceof MiniEvent
      ? ev
      : new MiniEvent(ev.type, {
          bubbles: ev.bubbles,
          cancelable: ev.cancelable,
          detail: 'detail' in ev ? (ev as CustomEvent<unknown>).detail : undefined,
        });
    this.invokeListeners(mini, true);
    if (!mini.immediatePropagationStopped && !mini.propagationStopped) {
      this.invokeListeners(mini, false);
    }
    return !mini.defaultPrevented;
  }
}

class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement;
  readonly body: MiniElement;
  readonly head: MiniElement;
  readonly defaultView: MiniWindow;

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
    return findElements(this.documentElement, (el) => el.getAttribute('id') === id)[0] ?? null;
  }

  querySelectorAll(): MiniElement[] {
    return [];
  }
}

function findElements(root: MiniNode, predicate: (el: MiniElement) => boolean): MiniElement[] {
  const out: MiniElement[] = [];
  const walk = (node: MiniNode): void => {
    for (const child of node.childNodes) {
      if (child instanceof MiniElement) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function findButtonByText(root: MiniNode, text: string): MiniElement {
  const hit = findElements(root, (el) => el.tagName === 'BUTTON' && el.textContent.includes(text))[0];
  if (!hit) throw new Error(`Button containing "${text}" not found in "${root.textContent}"`);
  return hit;
}

function toDomContainer(el: unknown): Element {
  return el as Element;
}

const origGlobals = {
  window: (globalThis as { window?: unknown }).window,
  document: (globalThis as { document?: unknown }).document,
  HTMLElement: (globalThis as { HTMLElement?: unknown }).HTMLElement,
  Node: (globalThis as { Node?: unknown }).Node,
  Event: (globalThis as { Event?: unknown }).Event,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT,
};

function installDom(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): {
  readonly win: MiniWindow;
  readonly doc: MiniDocument;
  readonly rootEl: MiniElement;
} {
  const win = new MiniWindow(invoke);
  const doc = win.document;
  const rootEl = doc.createElement('div');
  doc.body.appendChild(rootEl);
  const g = globalThis as Record<string, unknown>;
  g['window'] = win;
  g['document'] = doc;
  g['HTMLElement'] = MiniElement;
  g['Node'] = MiniNode;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  return { win, doc, rootEl };
}

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(origGlobals)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

describe('Desktop Boot Recovery panel in ConnectionGate', () => {
  test('does not render Desktop Boot Recovery panel in non-Tauri browser environments', () => {
    installDom();
    const html = renderToStaticMarkup(
      <ConnectionGate connection="disconnected" lastError="ECONNREFUSED" onReconnect={() => {}} />,
    );
    expect(html).not.toContain('Service on This Computer');
    expect(html).not.toContain('Restart the Service');
  });

  test('renders diagnostics, updates on goodvibes:daemon-boot-error, and restarts + reconnects on button click', async () => {
    const invoked: string[] = [];
    const reconnects: Array<{ readonly wsUrl: string; readonly token: string }> = [];
    let restartShouldSucceed = false;
    let waiting: { readonly waiting: string; readonly setAsideIn?: string } | undefined;

    const { win, doc, rootEl } = installDom(async (cmd) => {
      invoked.push(cmd);
      if (cmd === 'get_daemon_boot_diagnostics') {
        return {
          logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
          lastError: 'Daemon exited with code 1',
          tailLines: ['[100] Launching local daemon', '[101] Fatal: SQLite locked'],
          daemonAlive: false,
          ...waiting,
        };
      }
      if (cmd === 'start_local_daemon' || cmd === 'restart_local_daemon') {
        if (!restartShouldSucceed) {
          return {
            ok: false,
            message: 'Restart attempt failed: port 4878 busy',
            url: null,
            wsUrl: null,
            logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
            lastError: 'Port 4878 busy',
            tailLines: ['[102] Launching local daemon', '[103] Error: EADDRINUSE 127.0.0.1:4878'],
            daemonAlive: false,
          };
        }
        return {
          ok: true,
          message: 'Started goodvibes-daemon (pid 7777)',
          url: 'http://127.0.0.1:4878',
          wsUrl: 'ws://127.0.0.1:4878/ws',
          logPath: '/home/dev/.goodvibes/v4/logs/desktop-daemon-boot.log',
          lastError: null,
          tailLines: ['[104] GoodVibes daemon listening on 127.0.0.1:4878'],
          daemonAlive: true,
        };
      }
      if (cmd === 'discover_daemon') {
        return {
          pid: 7777,
          host: '127.0.0.1',
          port: 4878,
          url: 'http://127.0.0.1:4878',
          wsUrl: 'ws://127.0.0.1:4878/ws',
          token: 'recovered_tok',
        };
      }
      return null;
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            lastError="Connection refused"
            onReconnect={(wsUrl, token) => reconnects.push({ wsUrl, token })}
          />,
        );
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('Service on This Computer');
      expect(doc.body.textContent).toContain('Daemon exited with code 1');
      expect(doc.body.textContent).toContain('desktop-daemon-boot.log');
      expect(doc.body.textContent).toContain('[101] Fatal: SQLite locked');

      // Live boot error push updates immediately
      await act(async () => {
        win.dispatchEvent(
          new CustomEvent('goodvibes:daemon-boot-error', {
            detail: {
              message: 'Binary missing in PATH',
              logTail: '[105] Boot error: binary missing',
            },
          }),
        );
        await flushMicrotasks();
      });
      expect(invoked).toContain('get_daemon_boot_diagnostics');

      // A failed start updates log tail and error without reconnecting
      expect(doc.body.textContent).not.toContain('Restart the Service');
      const startBtn = findButtonByText(doc.body, 'Start the Service');
      await act(async () => {
        startBtn.click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('Port 4878 busy');
      expect(doc.body.textContent).toContain('[103] Error: EADDRINUSE 127.0.0.1:4878');
      expect(reconnects).toEqual([]);

      // A service that is only starting is no failure
      waiting = { waiting: 'GoodVibes is starting (process 77)…' };
      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:daemon-waiting', { detail: { message: waiting?.waiting } }));
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('GoodVibes is starting (process 77)…');
      expect(doc.body.textContent).not.toContain('Service on This Computer');

      // One that can't open the stored passwords and keys can start without them, once the person has confirmed it
      waiting = {
        waiting: "GoodVibes can't open your stored passwords and API keys: their key is gone from your keychain.",
        setAsideIn: '/home/dev/.goodvibes/v4',
      };
      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:daemon-waiting', { detail: { message: waiting?.waiting } }));
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Start without Passwords and Keys').click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('in a folder in /home/dev/.goodvibes/v4 whose name begins with');
      expect(invoked).not.toContain('start_without_secrets');
      await act(async () => {
        findButtonByText(doc.body, 'Start without Them').click();
        await flushMicrotasks();
      });
      expect(invoked).toContain('start_without_secrets');

      // Successful restart discovers local daemon and triggers reconnect
      restartShouldSucceed = true;
      await act(async () => {
        findButtonByText(doc.body, 'Restart the Service').click();
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('Started goodvibes-daemon');
      expect(doc.body.textContent).toContain('[104] GoodVibes daemon listening on 127.0.0.1:4878');
      expect(reconnects).toEqual([{ wsUrl: 'ws://127.0.0.1:4878/ws', token: 'recovered_tok' }]);
    } finally {
      act(() => root.unmount());
    }
  });

  test('goodvibes:daemon-ready auto-reconnects when disconnected, but preserves pending blockedExternalNotice', async () => {
    const reconnects: Array<{ readonly wsUrl: string; readonly token: string }> = [];
    const { win, rootEl } = installDom(async (cmd) => {
      if (cmd === 'get_daemon_boot_diagnostics') {
        return {
          logPath: '/tmp/desktop-daemon-boot.log',
          lastError: null,
          tailLines: [],
          daemonAlive: false,
        };
      }
      if (cmd === 'discover_daemon') {
        return {
          pid: 8888,
          host: '127.0.0.1',
          port: 4878,
          url: 'http://127.0.0.1:4878',
          wsUrl: 'ws://127.0.0.1:4878/ws',
          token: 'auto_ready_tok',
        };
      }
      return null;
    });

    const root = createRoot(toDomContainer(rootEl));
    try {
      // Blocked external notice prevents auto-reconnect from wiping the security banner
      await act(async () => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            blockedExternalNotice={{ wsUrl: 'wss://evil.example/ws', reason: 'Blocked external URL' }}
            onReconnect={(wsUrl, token) => reconnects.push({ wsUrl, token })}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        win.dispatchEvent(
          new CustomEvent('goodvibes:daemon-ready', {
            detail: { url: 'http://127.0.0.1:4878', wsUrl: 'ws://127.0.0.1:4878/ws' },
          }),
        );
        await flushMicrotasks();
      });
      expect(reconnects).toEqual([]);

      // Without blockedExternalNotice, daemon-ready immediately discovers and reconnects
      await act(async () => {
        root.render(
          <ConnectionGate
            connection="disconnected"
            onReconnect={(wsUrl, token) => reconnects.push({ wsUrl, token })}
          />,
        );
        await flushMicrotasks();
      });
      await act(async () => {
        win.dispatchEvent(
          new CustomEvent('goodvibes:daemon-ready', {
            detail: { url: 'http://127.0.0.1:4878', wsUrl: 'ws://127.0.0.1:4878/ws' },
          }),
        );
        await flushMicrotasks();
      });
      expect(reconnects).toEqual([{ wsUrl: 'ws://127.0.0.1:4878/ws', token: 'auto_ready_tok' }]);
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('Native Menu Event Bridge (open-settings & toggle-inspector)', () => {
  test('native events update React state cleanly, and only while signed in', async () => {
    const { win, doc, rootEl } = installDom();

    function MenuBridgeProbe(props: { readonly signedOut: boolean }) {
      const [settingsOpen, setSettingsOpen] = useState(false);
      const [inspectorOpen, setInspectorOpen] = useState(false);

      useEffect(() => {
        if (props.signedOut) return undefined;
        return subscribeDesktopMenuEvents({
          onOpenSettings: () => setSettingsOpen(true),
          onToggleInspector: () => setInspectorOpen((v) => !v),
        });
      }, [props.signedOut]);

      return (
        <div>
          <span>settings:{settingsOpen ? 'open' : 'closed'}</span>
          <span>inspector:{inspectorOpen ? 'open' : 'closed'}</span>
        </div>
      );
    }

    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(<MenuBridgeProbe signedOut={false} />);
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('settings:closed');
      expect(doc.body.textContent).toContain('inspector:closed');

      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:open-settings'));
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('settings:open');

      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:toggle-inspector'));
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('inspector:open');

      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:toggle-inspector'));
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('inspector:closed');

      // While signedOut, native menu events are ignored
      await act(async () => {
        root.render(<MenuBridgeProbe signedOut />);
        await flushMicrotasks();
      });
      await act(async () => {
        win.dispatchEvent(new CustomEvent('goodvibes:toggle-inspector'));
        await flushMicrotasks();
      });
      expect(doc.body.textContent).toContain('inspector:closed');
    } finally {
      act(() => root.unmount());
    }
  });
});

describe('Desktop Shell v2 WebUI controls (Hosts, Deep Links, Screenshot Annotator, File Reveal/Open)', () => {
  test('DesktopShellSettings wires list/save/switch hosts, deep-link jump, new window, and start daemon', async () => {
    const calls: Array<{ readonly cmd: string; readonly args?: Record<string, unknown> | undefined }> = [];
    const { win, doc, rootEl } = installDom(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'list_desktop_hosts') {
        return {
          activeHostId: 'local',
          hosts: [
            { id: 'local', label: 'Local Daemon', url: 'http://127.0.0.1:4878', routeTier: 'local', isDefault: true },
            { id: 'prod', label: 'Prod Box', url: 'https://prod.tail.ts.net', routeTier: 'tailscale', isDefault: false },
          ],
        };
      }
      if (cmd === 'open_deep_link') return '#/work';
      if (cmd === 'open_new_window') return 'goodvibes-win-2';
      if (cmd === 'start_local_daemon') return { ok: true, message: 'Started goodvibes-daemon (pid 7)', logPath: '', tailLines: [], daemonAlive: true };
      return null;
    });

    const notes: string[] = [];
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <DesktopShellSettings
            desktopInfo={{ version: '4.4.0', platform: 'linux', stateDir: '/home/dev/.goodvibes/v4', isDesktop: true }}
            activeSessionId="sess_42"
            onNotify={(m) => notes.push(m)}
          />,
        );
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('Prod Box');

      const chosen: unknown[] = [];
      win.addEventListener('goodvibes:switch-host', (event) => { chosen.push('detail' in event ? event.detail : undefined); });
      const goThere = findElements(doc.body, (el) => el.tagName === 'BUTTON' && el.textContent.includes('Go There'));
      await act(async () => {
        goThere.at(-1)?.click();
        await flushMicrotasks();
      });
      expect(chosen).toEqual([{ hostId: 'prod' }]);
      await act(async () => {
        findButtonByText(doc.body, 'goodvibes://work').click();
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'New Window').click();
        await flushMicrotasks();
      });
      await act(async () => {
        findButtonByText(doc.body, 'Start the Service').click();
        await flushMicrotasks();
      });

      expect(calls.some((c) => c.cmd === 'list_desktop_hosts')).toBe(true);
      expect(calls.some((c) => c.cmd === 'open_deep_link' && c.args?.['url'] === 'goodvibes://work')).toBe(true);
      expect(calls.some((c) => c.cmd === 'open_new_window')).toBe(true);
      expect(calls.some((c) => c.cmd === 'start_local_daemon')).toBe(true);
    } finally {
      act(() => root.unmount());
    }
  });

  test('ScreenshotAnnotatorModal renders annotation toolbar and attaches PNG data URL', async () => {
    const { doc, rootEl } = installDom();
    const attached: string[] = [];
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <ScreenshotAnnotatorModal
            open
            screenshot={{
              dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              width: 640,
              height: 480,
              bytes: 2048,
            }}
            onClose={() => {}}
            onAttach={(url) => attached.push(url)}
          />,
        );
        await flushMicrotasks();
      });

      expect(doc.body.textContent).toContain('Draw on the Screenshot');
      expect(doc.body.textContent).toContain('640×480');
      expect(doc.body.textContent).toContain('Box');
      expect(doc.body.textContent).toContain('Arrow');

      await act(async () => {
        findButtonByText(doc.body, 'Attach to Chat').click();
        await flushMicrotasks();
      });
      expect(attached).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
    } finally {
      act(() => root.unmount());
    }
  });

  test('DiffFileCard and ArtifactsPanel show Reveal/Open buttons only while the desktop app is on its own computer', async () => {
    // Non-desktop browser hides Reveal/Open buttons
    installDom();
    const webDiffHtml = renderToStaticMarkup(
      <DiffFileCard
        file={{ path: 'src/app.ts', additions: 1, deletions: 0, hunks: [], lines: [] }}
        collapsed={false}
        diffMode="head"
        isStaged={false}
        isUnstaged
        hasSendToChat={false}
        workspaceRoot="/home/dev/repo"
        onToggleCollapse={() => {}}
        onStageFile={() => {}}
        onUnstageFile={() => {}}
        onRevertFile={() => {}}
        onStageHunk={() => {}}
        onUnstageHunk={() => {}}
        onRevertHunk={() => {}}
      />,
    );
    expect(webDiffHtml).not.toContain('Show in Folder');
    expect(webDiffHtml).not.toContain('Open File');

    // Desktop shell shows Reveal/Open buttons and invokes reveal_in_file_manager + open_workspace_file
    const calls: Array<{ readonly cmd: string; readonly args?: Record<string, unknown> | undefined }> = [];
    const { doc, rootEl } = installDom(async (cmd, args) => {
      calls.push({ cmd, args });
      return undefined;
    });
    showHosts({ shownId: THIS_COMPUTER });
    const root = createRoot(toDomContainer(rootEl));
    try {
      await act(async () => {
        root.render(
          <>
            <DiffFileCard
              file={{ path: 'src/app.ts', additions: 1, deletions: 0, hunks: [], lines: [] }}
              collapsed={false}
              diffMode="head"
              isStaged={false}
              isUnstaged
              hasSendToChat={false}
              workspaceRoot="/home/dev/repo"
              onToggleCollapse={() => {}}
              onStageFile={() => {}}
              onUnstageFile={() => {}}
              onRevertFile={() => {}}
              onStageHunk={() => {}}
              onUnstageHunk={() => {}}
              onRevertHunk={() => {}}
            />
            <ArtifactsPanel
              open
              activeCwd="/home/dev/repo"
              messages={[
                {
                  id: 'm1',
                  sessionId: 's1',
                  role: 'assistant',
                  content: '```ts src/util.ts\nexport const ok = true;\n```',
                  createdAt: 1,
                  updatedAt: 1,
                  deliveryState: 'sent',
                },
              ]}
              onClose={() => {}}
              onNotify={() => {}}
            />
          </>,
        );
        await flushMicrotasks();
      });

      const revealDiffBtn = findElements(doc.body, (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Show src/app.ts in its folder')[0];
      const openDiffBtn = findElements(doc.body, (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Open src/app.ts')[0];
      expect(revealDiffBtn).toBeDefined();
      expect(openDiffBtn).toBeDefined();

      await act(async () => {
        revealDiffBtn!.click();
        openDiffBtn!.click();
        findButtonByText(doc.body, 'Show in Folder').click();
        findButtonByText(doc.body, 'Open File').click();
        await flushMicrotasks();
      });

      expect(calls).toEqual([
        { cmd: 'reveal_in_file_manager', args: { path: 'src/app.ts', workspaceRoot: '/home/dev/repo' } },
        { cmd: 'open_workspace_file', args: { path: 'src/app.ts', workspaceRoot: '/home/dev/repo' } },
        { cmd: 'reveal_in_file_manager', args: { path: 'src/util.ts', workspaceRoot: '/home/dev/repo' } },
        { cmd: 'open_workspace_file', args: { path: 'src/util.ts', workspaceRoot: '/home/dev/repo' } },
      ]);

      // The files of another computer are not here
      act(() => showHosts({ shownId: 'server' }));
      expect(doc.body.textContent).not.toContain('Show in Folder');
      expect(findElements(doc.body, (el) => el.getAttribute('aria-label') === 'Open src/app.ts')).toHaveLength(0);
    } finally {
      act(() => root.unmount());
      showHosts({ shownId: undefined });
    }
  });
});
