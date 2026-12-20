import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StrictMode, act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState } from '@goodvibes/client-runtime';
import {
  hasBlockingApprovalOverlay,
  isApprovalCardVisibleInViewport,
  isApprovalHotkeyTargetBlocked,
} from '../lib/approval-hotkey-guard.ts';
import { consumePairingFragment } from '../lib/desktop-bridge.ts';
import {
  hasOpenModal,
  isTopmostModal,
  registerModalFocusEntry,
  renderInModalPortal,
  useModalFocusTrap,
  useModalPortalTarget,
} from '../lib/modal-portal.ts';
import { ArtifactsPanel } from './ArtifactsPanel.tsx';
import { BranchCompareDrawer } from './BranchCompareDrawer.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { CommandPalette, ConfirmDialog, PluginPromptModal, ShortcutsModal, StepUpVerificationModal } from './Overlays.tsx';
import { PairingQrScanner } from './PairingQrScanner.tsx';
import { SettingsModal } from './SettingsModal.tsx';

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;
const origHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
const origElement = (globalThis as { Element?: unknown }).Element;
const origNode = (globalThis as { Node?: unknown }).Node;
const origEvent = (globalThis as { Event?: unknown }).Event;
const origKeyboardEvent = (globalThis as { KeyboardEvent?: unknown }).KeyboardEvent;
const origIsReactActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT;

afterEach(() => {
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = origWindow;
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = origDocument;
  if (origHTMLElement === undefined) delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
  else (globalThis as { HTMLElement?: unknown }).HTMLElement = origHTMLElement;
  if (origElement === undefined) delete (globalThis as { Element?: unknown }).Element;
  else (globalThis as { Element?: unknown }).Element = origElement;
  if (origNode === undefined) delete (globalThis as { Node?: unknown }).Node;
  else (globalThis as { Node?: unknown }).Node = origNode;
  if (origEvent === undefined) delete (globalThis as { Event?: unknown }).Event;
  else (globalThis as { Event?: unknown }).Event = origEvent;
  if (origKeyboardEvent === undefined) delete (globalThis as { KeyboardEvent?: unknown }).KeyboardEvent;
  else (globalThis as { KeyboardEvent?: unknown }).KeyboardEvent = origKeyboardEvent;
  if (origIsReactActEnv === undefined) delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT;
  else (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = origIsReactActEnv;
});

interface FakeElement {
  readonly tagName: string;
  readonly id?: string;
  readonly attrs: Map<string, string>;
  readonly children: FakeElement[];
  parentElement: FakeElement | null;
  isConnected: boolean;
  hidden: boolean;
  disabled: boolean;
  inert: boolean;
  focusCalls: number;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  contains(node: unknown): boolean;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  focus(): void;
}

function createFakeDom() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  let activeElement: FakeElement | null = null;
  const byId = new Map<string, FakeElement>();

  const makeEl = (tagName: string, opts?: { id?: string; attrs?: Record<string, string>; disabled?: boolean }): FakeElement => {
    const attrs = new Map<string, string>(Object.entries(opts?.attrs ?? {}));
    const el: FakeElement = {
      tagName: tagName.toUpperCase(),
      ...(opts?.id ? { id: opts.id } : {}),
      attrs,
      children: [],
      parentElement: null,
      isConnected: true,
      hidden: false,
      disabled: opts?.disabled ?? false,
      inert: false,
      focusCalls: 0,
      setAttribute(name: string, value: string) {
        attrs.set(name.toLowerCase(), value);
      },
      removeAttribute(name: string) {
        attrs.delete(name.toLowerCase());
      },
      getAttribute(name: string) {
        return attrs.get(name.toLowerCase()) ?? null;
      },
      hasAttribute(name: string) {
        return attrs.has(name.toLowerCase());
      },
      contains(node: unknown): boolean {
        if (node === el) return true;
        for (const child of el.children) {
          if (child.contains(node)) return true;
        }
        return false;
      },
      querySelector(selector: string): FakeElement | null {
        const list = el.querySelectorAll(selector);
        return list[0] ?? null;
      },
      querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (node: FakeElement): void => {
          for (const child of node.children) {
            if (selector === '[data-modal-initial-focus]') {
              if (child.hasAttribute('data-modal-initial-focus')) out.push(child);
            } else if (child.tagName === 'BUTTON' || child.tagName === 'INPUT') {
              if (!child.disabled) out.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      focus() {
        el.focusCalls += 1;
        activeElement = el;
      },
    };
    if (opts?.id) byId.set(opts.id, el);
    return el;
  };

  const append = (parent: FakeElement, child: FakeElement): FakeElement => {
    child.parentElement = parent;
    parent.children.push(child);
    return child;
  };

  const doc = {
    get activeElement() {
      return activeElement;
    },
    getElementById(id: string) {
      return byId.get(id) ?? null;
    },
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    dispatch(type: string, ev: Record<string, unknown>) {
      for (const cb of [...(listeners.get(type) ?? [])]) {
        cb(ev);
      }
    },
  };

  (globalThis as { document?: unknown }).document = doc;
  return { doc, makeEl, append, getActive: () => activeElement };
}

describe('modal focus trapping, #root inert, and stacked modal isolation', () => {
  test('marks #root inert, traps Tab/Shift+Tab, redirects focusin escapes, and enforces layer stacking', () => {
    const { doc, makeEl, append, getActive } = createFakeDom();
    const root = makeEl('div', { id: 'root' });
    const bgApproveBtn = append(root, makeEl('button'));
    bgApproveBtn.focus();
    expect(getActive()).toBe(bgApproveBtn);

    // Portaled Settings modal (layer: default) outside #root
    const settingsBackdrop = makeEl('div');
    const settingsDialog = append(settingsBackdrop, makeEl('div', { attrs: { role: 'dialog', 'aria-modal': 'true', tabindex: '-1' } }));
    const settingsFirst = append(settingsDialog, makeEl('button'));
    const settingsLast = append(settingsDialog, makeEl('button'));

    const unregisterSettings = registerModalFocusEntry({
      getBackdrop: () => settingsBackdrop as unknown as HTMLElement,
      getDialog: () => settingsDialog as unknown as HTMLElement,
      layer: 'default',
    });

    // #root is inert and focus moved into Settings dialog (NOT left on background approve button)
    expect(root.inert).toBe(true);
    expect(root.hasAttribute('inert')).toBe(true);
    expect(settingsBackdrop.inert).toBe(false);
    expect(getActive()).toBe(settingsFirst);
    expect(isTopmostModal(settingsDialog as unknown as HTMLElement)).toBe(true);

    // Tab at last focusable wraps to first; Shift+Tab at first wraps to last
    settingsLast.focus();
    let prevented = false;
    doc.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(getActive()).toBe(settingsFirst);

    prevented = false;
    doc.dispatch('keydown', { key: 'Tab', shiftKey: true, preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(getActive()).toBe(settingsLast);

    // Stray focusin outside active dialog snaps focus back into dialog
    doc.dispatch('focusin', { target: bgApproveBtn });
    expect(settingsDialog.contains(getActive())).toBe(true);

    // Open StepUpVerificationModal (layer: stepup) on top of SettingsModal
    const stepUpBackdrop = makeEl('div');
    const stepUpDialog = append(stepUpBackdrop, makeEl('div', { attrs: { role: 'dialog', 'aria-modal': 'true', tabindex: '-1' } }));
    const stepUpClose = append(stepUpDialog, makeEl('button'));
    const stepUpVerify = append(stepUpDialog, makeEl('button', { attrs: { 'data-modal-initial-focus': 'true' } }));

    const unregisterStepUp = registerModalFocusEntry({
      getBackdrop: () => stepUpBackdrop as unknown as HTMLElement,
      getDialog: () => stepUpDialog as unknown as HTMLElement,
      layer: 'stepup',
    });

    // StepUp is topmost, honors data-modal-initial-focus, and marks lower Settings backdrop inert
    expect(isTopmostModal(stepUpDialog as unknown as HTMLElement)).toBe(true);
    expect(isTopmostModal(settingsDialog as unknown as HTMLElement)).toBe(false);
    expect(settingsBackdrop.inert).toBe(true);
    expect(stepUpBackdrop.inert).toBe(false);
    expect(getActive()).toBe(stepUpVerify);
    expect(stepUpClose.focusCalls).toBe(0);

    // Closing StepUp restores Settings backdrop to interactive and re-focuses Settings
    unregisterStepUp();
    expect(settingsBackdrop.inert).toBe(false);
    expect(root.inert).toBe(true);
    expect(isTopmostModal(settingsDialog as unknown as HTMLElement)).toBe(true);
    expect(settingsDialog.contains(getActive())).toBe(true);

    // Closing Settings clears #root inert
    unregisterSettings();
    expect(root.inert).toBe(false);
    expect(root.hasAttribute('inert')).toBe(false);
  });

  test('never marks #root inert if a modal is rendered inside #root without a portal', () => {
    const { makeEl, append } = createFakeDom();
    const root = makeEl('div', { id: 'root' });
    const inlineBackdrop = append(root, makeEl('div'));
    const inlineDialog = append(inlineBackdrop, makeEl('div', { attrs: { role: 'dialog', tabindex: '-1' } }));
    append(inlineDialog, makeEl('button'));

    const unregister = registerModalFocusEntry({
      getBackdrop: () => inlineBackdrop as unknown as HTMLElement,
      getDialog: () => inlineDialog as unknown as HTMLElement,
      layer: 'default',
    });

    expect(root.inert).toBe(false);
    expect(inlineBackdrop.inert).toBe(false);
    unregister();
  });

  test('portaled modals render tabindex="-1", aria-modal="true", and safe initial focus attributes', () => {
    const noop = (): void => {};
    const dangerConfirmHtml = renderToStaticMarkup(
      <ConfirmDialog
        open
        title="Delete Session?"
        message="This cannot be undone."
        confirmLabel="Delete"
        danger
        onCancel={noop}
        onConfirm={noop}
      />,
    );
    expect(dangerConfirmHtml).toContain('role="alertdialog"');
    expect(dangerConfirmHtml).toContain('aria-modal="true"');
    expect(dangerConfirmHtml).toContain('tabindex="-1"');
    // Destructive confirm dialogs focus Cancel first so Enter cannot accidentally confirm
    expect(dangerConfirmHtml).toContain('data-modal-initial-focus="true">Cancel</button>');

    const stepUpHtml = renderToStaticMarkup(
      <StepUpVerificationModal
        open
        prompt={{ promptId: 'stepup_test_1', method: 'WS', path: '/ws/approval.resolve' }}
        client={null}
        onCancel={noop}
        onVerified={noop}
      />,
    );
    expect(stepUpHtml).toContain('role="dialog"');
    expect(stepUpHtml).toContain('tabindex="-1"');
    expect(stepUpHtml).toContain('data-modal-initial-focus="true"');

    const paletteHtml = renderToStaticMarkup(
      <CommandPalette open onClose={noop} client={null} actions={[]} onSelectSession={noop} />,
    );
    expect(paletteHtml).toContain('tabindex="-1"');

    const shortcutsHtml = renderToStaticMarkup(<ShortcutsModal open onClose={noop} />);
    expect(shortcutsHtml).toContain('tabindex="-1"');

    const pluginHtml = renderToStaticMarkup(
      <PluginPromptModal prompt={{ promptId: 'p1', pluginId: 'demo', kind: 'confirm', prompt: 'Proceed?' }} onRespond={noop} />,
    );
    expect(pluginHtml).toContain('tabindex="-1"');

    const qrHtml = renderToStaticMarkup(<PairingQrScanner open onClose={noop} onDetected={noop} />);
    expect(qrHtml).toContain('tabindex="-1"');

    const artifactsHtml = renderToStaticMarkup(<ArtifactsPanel open messages={[]} onClose={noop} onNotify={noop} />);
    expect(artifactsHtml).toContain('tabindex="-1"');

    const branchHtml = renderToStaticMarkup(
      <BranchCompareDrawer open onClose={noop} client={null} activeCwd="/tmp" activeMessages={[]} onNotify={noop} />,
    );
    expect(branchHtml).toContain('tabindex="-1"');

    const pickerHtml = renderToStaticMarkup(
      <ModelPicker
        open
        onClose={noop}
        client={null}
        currentModel=""
        reasoningEffort="medium"
        onSelectModel={noop}
        onChangeReasoningEffort={noop}
      />,
    );
    expect(pickerHtml).toContain('tabindex="-1"');
  });
});

describe('approval hotkey occlusion & drawer guards (MED-1) and fragment fail-closed (MED-4)', () => {
  test('hasBlockingApprovalOverlay blocks visible mobile backdrop and slash listbox, but ignores hidden desktop mobile backdrop', () => {
    const makeDoc = (opts: { mobileVisible?: boolean; hasSlashPopup?: boolean }) => ({
      querySelector(sel: string) {
        if (sel.includes('.gv-slash-popup') && opts.hasSlashPopup) return {};
        if (sel === '.gv-mobile-backdrop' && opts.mobileVisible !== undefined) {
          return {
            hidden: false,
            getBoundingClientRect: () => (opts.mobileVisible
              ? { width: 390, height: 844, top: 0, left: 0, right: 390, bottom: 844 }
              : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
          };
        }
        return null;
      },
    }) as unknown as Document;

    expect(hasBlockingApprovalOverlay(makeDoc({ mobileVisible: true }))).toBe(true);
    expect(hasBlockingApprovalOverlay(makeDoc({ mobileVisible: false }))).toBe(false);
    expect(hasBlockingApprovalOverlay(makeDoc({ hasSlashPopup: true }))).toBe(true);
  });

  test('isApprovalHotkeyTargetBlocked blocks focus inside .gv-sidebar and .gv-slash-popup / listbox', () => {
    const makeTarget = (matchedSelector: string | null) => ({
      tagName: 'BUTTON',
      isContentEditable: false,
      closest: (sel: string) => (matchedSelector && sel.includes(matchedSelector) ? {} : null),
    }) as unknown as Element;

    expect(isApprovalHotkeyTargetBlocked(makeTarget('.gv-sidebar'))).toBe(true);
    expect(isApprovalHotkeyTargetBlocked(makeTarget('.gv-slash-popup'))).toBe(true);
    expect(isApprovalHotkeyTargetBlocked(makeTarget('[role="listbox"]'))).toBe(true);
    expect(isApprovalHotkeyTargetBlocked(makeTarget(null))).toBe(false);
  });

  test('isApprovalCardVisibleInViewport returns false when a fixed drawer occludes the card center via elementFromPoint', () => {
    const coveringSidebar = { contains: () => false };
    const card = {
      getBoundingClientRect: () => ({ top: 400, bottom: 520, left: 20, right: 360, width: 340, height: 120 }),
      closest: () => null,
      contains: () => false,
      ownerDocument: {
        elementFromPoint: () => coveringSidebar,
      },
    } as unknown as HTMLElement;

    expect(isApprovalCardVisibleInViewport(card, { width: 390, height: 844 })).toBe(false);

    const unobstructedCard = {
      getBoundingClientRect: () => ({ top: 400, bottom: 520, left: 20, right: 360, width: 340, height: 120 }),
      closest: () => null,
      contains: (node: unknown) => node === innerBtn,
      ownerDocument: {
        elementFromPoint: () => innerBtn,
      },
    } as unknown as HTMLElement;
    const innerBtn = {};
    expect(isApprovalCardVisibleInViewport(unobstructedCard, { width: 390, height: 844 })).toBe(true);
  });

  test('consumePairingFragment scrubs URL and returns null when explicit daemon URL fails validation', () => {
    const replaced: string[] = [];
    (globalThis as { window?: unknown }).window = {
      location: {
        protocol: 'https:',
        host: 'host-a.example',
        origin: 'https://host-a.example',
        pathname: '/',
        search: '',
        hash: '#pair=code=GVP-HOSTB999&daemon=http://192.168.1.50:4878',
      },
      history: {
        replaceState(_s: unknown, _t: string, url: string) {
          replaced.push(url);
        },
      },
    };

    const parsed = consumePairingFragment();
    expect(parsed).toBeNull();
    expect(replaced).toEqual(['/#/chat']);
  });
});

describe('WebUI surface safety invariants across ChatView, PlacesView, PhoneNodeView, InfraView, InspectorPanels, LibraryView, and App', () => {
  const readWebSrc = (rel: string): string =>
    readFileSync(resolve(import.meta.dir, '..', rel), 'utf8');

  test('PlacesView and PhoneNodeView never call blocking window.confirm and gate destructive push/power actions on ConfirmDialog', () => {
    const placesSrc = readWebSrc('components/PlacesView.tsx');
    const phoneSrc = readWebSrc('components/PhoneNodeView.tsx');

    expect(placesSrc).not.toContain('window.confirm');
    expect(phoneSrc).not.toContain('window.confirm');
    expect(placesSrc).toContain('Release All Keep-Awake Leases?');
    expect(placesSrc).toContain('Unsubscribe from Web Push?');
    expect(placesSrc).toContain('Switch Web Push to This Host?');
    expect(phoneSrc).toContain('Unsubscribe from Web Push?');
    expect(phoneSrc).toContain('Switch Web Push to This Host?');
    expect(phoneSrc).toContain('resetGrants');
  });

  test('InfraView gates browser.close behind ConfirmDialog with an accessible aria-label', () => {
    const infraSrc = readWebSrc('components/InfraView.tsx');
    expect(infraSrc).toContain("title: 'Close Browser Page?'");
    expect(infraSrc).toContain('aria-label={`Close browser page');
  });

  test('ChatView locks slash commands behind sendInFlightRef and InspectorPanels/LibraryView guard workspace & cancelled render races', () => {
    const chatSrc = readWebSrc('components/ChatView.tsx');
    const inspectorSrc = readWebSrc('components/InspectorPanels.tsx');
    const librarySrc = readWebSrc('components/LibraryView.tsx');
    const stepUpQueueSrc = readWebSrc('app/useStepUpQueue.ts');
    const clientPoolSrc = readWebSrc('app/useClientPool.ts');

    // MED-5: in-flight check precedes slash-command branch
    const guardIdx = chatSrc.indexOf('if (!client || sending || sendInFlightRef.current) return;');
    const slashIdx = chatSrc.indexOf("if (!steer && raw.startsWith('/'))");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(slashIdx).toBeGreaterThan(guardIdx);

    // InspectorPanels guards github.pr.list / checks / create with synchronous activeCwdRef and separate generation refs
    expect(inspectorSrc).toContain('ghPrReqGenRef');
    expect(inspectorSrc).toContain('createPrGenRef');
    expect(inspectorSrc).toContain('ghChecksReqGenRef');
    expect(inspectorSrc).toContain('activeCwdRef.current !== reqCwd || ghPrReqGenRef.current !== reqPrGen');
    expect(inspectorSrc).toContain('activeCwdRef.current !== reqCwd || createPrGenRef.current !== reqCreateGen');
    expect(inspectorSrc).toContain('activeCwdRef.current !== reqCwd || ghChecksReqGenRef.current !== reqChecksGen');

    // LOW-9: LibraryView invalidates in-flight templates.render on closeRenderModal
    expect(librarySrc).toContain('renderModalGenRef');
    expect(librarySrc).toContain('renderModalGenRef.current !== reqRenderGen');

    // LOW-1: useStepUpQueue guards handleActiveStepUpCancel with activeGlobalStepUpMatchesHost and useClientPool clears cached WS tickets in connectClient
    expect(stepUpQueueSrc).toContain('if (activeGlobalStepUp && activeGlobalStepUpMatchesHost) {\n      handleGlobalStepUpCancel(activeGlobalStepUp, cancelledPromptId);');
    expect(clientPoolSrc).toContain('clearCachedStepUpWsTickets();\n    cancelAllGlobalStepUps();');
  });
});

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM harness for mounting real React 19 + <StrictMode>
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

  constructor(type: string, init?: { key?: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; bubbles?: boolean; cancelable?: boolean }) {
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
      if (cur.nodeType === 9) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? '';
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const child of [...this.childNodes]) {
      this.removeChild(child);
    }
    if (v && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(v));
    }
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const child of this.childNodes) {
      if (child.contains(other)) return true;
    }
    return false;
  }

  appendChild<T extends MiniNode>(child: T): T {
    return this.insertBefore(child, null);
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    if (ref === null) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      const doc = this.ownerDocument ?? (this instanceof MiniDocument ? this : null);
      if (doc && doc.activeElement && child.contains(doc.activeElement)) {
        doc.setActiveElement(doc.body);
      }
    }
    return child;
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
  // Handle simple :not(...) exclusions used by FOCUSABLE_SELECTOR
  let rest = s;
  const notRegex = /:not\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = notRegex.exec(s)) !== null) {
    if (matchesSimpleSelector(el, m[1]!)) return false;
  }
  rest = rest.replace(notRegex, '').trim();
  // Match tag, #id, .class, [attr], [attr="val"]
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
  if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
  const idMatches = rest.matchAll(/#([a-zA-Z0-9_-]+)/g);
  for (const im of idMatches) {
    if (el.id !== im[1]) return false;
  }
  const classMatches = rest.matchAll(/\.([a-zA-Z0-9_-]+)/g);
  for (const cm of classMatches) {
    if (!el.className.split(/\s+/).includes(cm[1]!)) return false;
  }
  const attrMatches = rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g);
  for (const am of attrMatches) {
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
  value = '';
  checked = false;
  selected = false;
  type = '';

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
    if (!this.isConnected || this.disabled || this.closest('[inert]')) return;
    this.ownerDocument?.setActiveElement(this);
    const ev = new MiniEvent('focusin', { bubbles: true });
    ev.target = this;
    this.ownerDocument?.invokeListeners(ev, true);
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.setActiveElement(this.ownerDocument.body);
    }
  }
}

class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  readonly defaultView: MiniWindow;
  private _activeElement: MiniElement;

  constructor(win: MiniWindow) {
    super(9, '#document', null);
    this.defaultView = win;
    this.documentElement = new MiniElement('html', this);
    this.head = new MiniElement('head', this);
    this.body = new MiniElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this._activeElement = this.body;
  }

  get activeElement(): MiniElement {
    return this._activeElement;
  }

  setActiveElement(el: MiniElement): void {
    this._activeElement = el;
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

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

class MiniIFrameElement extends MiniElement {}

class MiniWindow {
  readonly document: MiniDocument;
  readonly HTMLElement = MiniElement;
  readonly HTMLIFrameElement = MiniIFrameElement;
  readonly Element = MiniElement;
  readonly Node = MiniNode;
  readonly Text = MiniText;
  readonly Comment = MiniComment;
  readonly Document = MiniDocument;
  readonly Event = MiniEvent;
  readonly KeyboardEvent = MiniEvent;
  readonly isSecureContext = true;
  readonly location = {
    protocol: 'http:',
    host: '127.0.0.1:4878',
    hostname: '127.0.0.1',
    origin: 'http://127.0.0.1:4878',
    pathname: '/',
    search: '',
    hash: '',
    href: 'http://127.0.0.1:4878/',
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

  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this.document.activeElement;
    // Capture phase on window -> document
    for (const rec of [...(this.listeners.get(ev.type) ?? [])]) {
      if (!rec.capture) continue;
      ev.currentTarget = this;
      rec.fn(ev);
      if (ev.immediatePropagationStopped) return !ev.defaultPrevented;
    }
    if (ev.propagationStopped) return !ev.defaultPrevented;
    this.document.invokeListeners(ev, true);
    if (ev.propagationStopped) return !ev.defaultPrevented;
    // Bubble phase on document -> window
    this.document.invokeListeners(ev, false);
    if (ev.propagationStopped) return !ev.defaultPrevented;
    for (const rec of [...(this.listeners.get(ev.type) ?? [])]) {
      if (rec.capture) continue;
      ev.currentTarget = this;
      rec.fn(ev);
      if (ev.immediatePropagationStopped) return !ev.defaultPrevented;
    }
    return !ev.defaultPrevented;
  }
}

function installMiniDom(): { readonly win: MiniWindow; readonly doc: MiniDocument; readonly rootEl: MiniElement } {
  const win = new MiniWindow();
  const doc = win.document;
  const rootEl = doc.createElement('div');
  rootEl.id = 'root';
  doc.body.appendChild(rootEl);

  (globalThis as { window?: unknown }).window = win;
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { HTMLElement?: unknown }).HTMLElement = MiniElement;
  (globalThis as { Element?: unknown }).Element = MiniElement;
  (globalThis as { Node?: unknown }).Node = MiniNode;
  (globalThis as { Event?: unknown }).Event = MiniEvent;
  (globalThis as { KeyboardEvent?: unknown }).KeyboardEvent = MiniEvent;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = true;

  return { win, doc, rootEl };
}

describe('M7 & M8: StrictMode focus restoration, stacked child-over-parent focus restoration, and live modal-stack Escape ordering', () => {
  test('M7: conditionally mounted modal (open={true} on initial render) restores focus to trigger under React <StrictMode>', () => {
    const { doc, rootEl } = installMiniDom();

    let setShowScanner!: (v: boolean) => void;
    function Harness() {
      const [showScanner, _setShowScanner] = useState(false);
      setShowScanner = _setShowScanner;
      return (
        <div>
          <button id="open-qr-trigger" type="button">Scan QR</button>
          {showScanner && (
            <PairingQrScanner open onClose={() => _setShowScanner(false)} onDetected={() => {}} />
          )}
        </div>
      );
    }

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      act(() => {
        root.render(
          <StrictMode>
            <Harness />
          </StrictMode>,
        );
      });

      const trigger = doc.getElementById('open-qr-trigger')!;
      trigger.focus();
      expect(doc.activeElement).toBe(trigger);

      // Conditionally mount PairingQrScanner with open={true} inside <StrictMode>
      act(() => {
        setShowScanner(true);
      });
      expect(hasOpenModal()).toBe(true);
      expect(rootEl.inert).toBe(true);
      expect(doc.activeElement).not.toBe(trigger);
      expect(doc.activeElement).not.toBe(doc.body);

      // Unmount PairingQrScanner -> focus MUST return to trigger, NOT document.body!
      act(() => {
        setShowScanner(false);
      });
      expect(hasOpenModal()).toBe(false);
      expect(rootEl.inert).toBe(false);
      expect(doc.activeElement).toBe(trigger);
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  test('M7: closing a stacked child dialog over a parent modal restores focus to the trigger inside the parent modal (or parent modal if trigger unmounted)', () => {
    const { doc, rootEl } = installMiniDom();

    function ParentDialog(props: {
      readonly open: boolean;
      readonly showTrigger: boolean;
      readonly showConfirm: boolean;
      readonly onCancelConfirm: () => void;
    }) {
      const portalTarget = useModalPortalTarget();
      const backdropRef = useRef<HTMLDivElement | null>(null);
      const dialogRef = useRef<HTMLDivElement | null>(null);
      useModalFocusTrap({ open: props.open, backdropRef, dialogRef, portalTarget, layer: 'default' });
      if (!props.open) return null;
      return (
        <>
          {renderInModalPortal(
            <div ref={backdropRef} className="gv-modal-backdrop">
              <div ref={dialogRef} tabIndex={-1} className="gv-modal" role="dialog" aria-modal="true" aria-label="Parent Settings">
                <button id="parent-first-btn" type="button">First</button>
                {props.showTrigger && (
                  <button id="parent-revoke-trigger" type="button">Revoke Rule</button>
                )}
              </div>
            </div>,
            portalTarget,
          )}
          <ConfirmDialog
            open={props.showConfirm}
            title="Revoke Permission Rule?"
            message="Are you sure?"
            danger
            onCancel={props.onCancelConfirm}
            onConfirm={props.onCancelConfirm}
          />
        </>
      );
    }

    let setShowConfirm!: (v: boolean) => void;
    let setShowTrigger!: (v: boolean) => void;
    let setParentOpen!: (v: boolean) => void;
    function Harness() {
      const [parentOpen, _setParentOpen] = useState(false);
      const [showConfirm, _setShowConfirm] = useState(false);
      const [showTrigger, _setShowTrigger] = useState(true);
      setParentOpen = _setParentOpen;
      setShowConfirm = _setShowConfirm;
      setShowTrigger = _setShowTrigger;
      return (
        <div>
          <button id="app-settings-btn" type="button">Open Settings</button>
          <ParentDialog
            open={parentOpen}
            showTrigger={showTrigger}
            showConfirm={showConfirm}
            onCancelConfirm={() => _setShowConfirm(false)}
          />
        </div>
      );
    }

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      act(() => {
        root.render(
          <StrictMode>
            <Harness />
          </StrictMode>,
        );
      });

      const appBtn = doc.getElementById('app-settings-btn')!;
      appBtn.focus();

      // Open parent modal
      act(() => {
        setParentOpen(true);
      });
      const revokeBtn = doc.getElementById('parent-revoke-trigger')!;
      revokeBtn.focus();
      expect(doc.activeElement).toBe(revokeBtn);

      // Open stacked ConfirmDialog over parent modal
      act(() => {
        setShowConfirm(true);
      });
      expect(doc.activeElement).not.toBe(revokeBtn);

      // Cancel ConfirmDialog -> focus MUST return specifically to revokeBtn inside parent modal!
      act(() => {
        setShowConfirm(false);
      });
      expect(doc.activeElement).toBe(revokeBtn);

      // Open ConfirmDialog again, remove trigger (simulating confirmed deletion), close ConfirmDialog ->
      // focus MUST stay inside parent modal (NOT drop to document.body)!
      act(() => {
        setShowConfirm(true);
      });
      act(() => {
        setShowTrigger(false);
        setShowConfirm(false);
      });
      const parentFirst = doc.getElementById('parent-first-btn')!;
      expect(doc.activeElement).toBe(parentFirst);

      // Finally close parent modal -> focus returns to appBtn in #root
      act(() => {
        setParentOpen(false);
      });
      expect(doc.activeElement).toBe(appBtn);
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  test('M8: stacking ShortcutsModal over SettingsModal and pressing Escape closes ShortcutsModal (topmost) while keeping SettingsModal open', () => {
    const { win, rootEl } = installMiniDom();

    let settingsCloseCount = 0;
    let shortcutsCloseCount = 0;
    let paletteCloseCount = 0;
    let artifactsCloseCount = 0;
    let setSettingsOpen!: (v: boolean) => void;
    let setShortcutsOpen!: (v: boolean) => void;
    let setPaletteOpen!: (v: boolean) => void;
    let setArtifactsOpen!: (v: boolean) => void;

    function Harness() {
      const [settingsOpen, _setSettingsOpen] = useState(false);
      const [shortcutsOpen, _setShortcutsOpen] = useState(false);
      const [paletteOpen, _setPaletteOpen] = useState(false);
      const [artifactsOpen, _setArtifactsOpen] = useState(false);
      setSettingsOpen = _setSettingsOpen;
      setShortcutsOpen = _setShortcutsOpen;
      setPaletteOpen = _setPaletteOpen;
      setArtifactsOpen = _setArtifactsOpen;
      return (
        <div>
          <SettingsModal
            open={settingsOpen}
            onClose={() => {
              settingsCloseCount += 1;
              _setSettingsOpen(false);
            }}
            client={null}
            state={createInitialClientState()}
            activeCwd="/tmp"
            theme="dark"
            density="comfortable"
            reducedMotion={false}
            reasoningEffort="medium"
            onChangeTheme={() => {}}
            onChangeDensity={() => {}}
            onChangeReducedMotion={() => {}}
            onChangeReasoningEffort={() => {}}
            onNotify={() => {}}
          />
          <ShortcutsModal
            open={shortcutsOpen}
            onClose={() => {
              shortcutsCloseCount += 1;
              _setShortcutsOpen(false);
            }}
          />
          <CommandPalette
            open={paletteOpen}
            onClose={() => {
              paletteCloseCount += 1;
              _setPaletteOpen(false);
            }}
            client={null}
            actions={[]}
            onSelectSession={() => {}}
          />
          <ArtifactsPanel
            open={artifactsOpen}
            messages={[]}
            onClose={() => {
              artifactsCloseCount += 1;
              _setArtifactsOpen(false);
            }}
            onNotify={() => {}}
          />
        </div>
      );
    }

    const root = createRoot(rootEl as unknown as HTMLElement);
    try {
      act(() => {
        root.render(
          <StrictMode>
            <Harness />
          </StrictMode>,
        );
      });

      // Open SettingsModal first, then stack ShortcutsModal on top
      act(() => {
        setSettingsOpen(true);
      });
      act(() => {
        setShortcutsOpen(true);
      });

      // Press Escape -> MUST close ShortcutsModal (topmost) and keep SettingsModal open!
      let escEvent = new MiniEvent('keydown', { key: 'Escape' });
      act(() => {
        win.dispatchEvent(escEvent);
      });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(shortcutsCloseCount).toBe(1);
      expect(settingsCloseCount).toBe(0);
      expect(hasOpenModal()).toBe(true);

      // Now stack ArtifactsPanel then CommandPalette over SettingsModal
      act(() => {
        setArtifactsOpen(true);
      });
      act(() => {
        setPaletteOpen(true);
      });

      // Escape #1 closes CommandPalette (topmost)
      escEvent = new MiniEvent('keydown', { key: 'Escape' });
      act(() => {
        win.dispatchEvent(escEvent);
      });
      expect(paletteCloseCount).toBe(1);
      expect(artifactsCloseCount).toBe(0);
      expect(settingsCloseCount).toBe(0);

      // Escape #2 closes ArtifactsPanel (now topmost)
      escEvent = new MiniEvent('keydown', { key: 'Escape' });
      act(() => {
        win.dispatchEvent(escEvent);
      });
      expect(artifactsCloseCount).toBe(1);
      expect(settingsCloseCount).toBe(0);

      // Escape #3 finally closes SettingsModal
      escEvent = new MiniEvent('keydown', { key: 'Escape' });
      act(() => {
        win.dispatchEvent(escEvent);
      });
      expect(settingsCloseCount).toBe(1);
      expect(hasOpenModal()).toBe(false);
    } finally {
      act(() => {
        root.unmount();
      });
    }

    // Verify App.tsx no longer uses static Escape priority order over live modalStack
    const appSrc = readFileSync(resolve(import.meta.dir, '..', 'App.tsx'), 'utf8');
    expect(appSrc).not.toContain('if (paletteOpen) { setPaletteOpen(false); return; }');
    expect(appSrc).not.toContain('if (artifactsOpen) { setArtifactsOpen(false); return; }');
    expect(appSrc).not.toContain('if (settingsOpen) { setSettingsOpen(false); return; }');
    expect(appSrc).not.toContain('if (shortcutsOpen) { setShortcutsOpen(false); return; }');
    expect(appSrc).toContain('if (hasOpenModal()) return;');
  });
});
