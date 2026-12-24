import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  BrowserController,
  createBrowserModule,
  DefaultCardFieldGuard,
  ManagedChromiumManager,
  placesOrder,
  readLocalBrowserHistory,
  sanitizeBrowserHistoryTitle,
  sanitizeBrowserHistoryUrl,
} from './index.ts';
import {
  buildControlSnapshot,
  COLLECT_CONTROLS_CDP_SCRIPT,
  isCardFieldControl,
  isSensitiveControl,
  keyCanSubmit,
} from './snapshot.ts';

function buildInteractiveMockDomServer(setupDoc: () => {
  readonly rootDoc: Record<string, unknown>;
  readonly controls: ReadonlyArray<Record<string, unknown>>;
  readonly onAction?: (kind: string, detail: string) => void;
}) {
  const { rootDoc, controls, onAction } = setupDoc();
  const evaluateJs = (expression: string): unknown => {
    const fn = new Function('document', 'location', 'window', 'Event', 'KeyboardEvent', `return (${expression});`);
    const fakeEvent = class {
      readonly type: string;
      readonly bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
      }
    };
    const fakeKeyboardEvent = class extends fakeEvent {
      readonly key: string;
      constructor(type: string, init?: { key?: string; bubbles?: boolean }) {
        super(type, init);
        this.key = init?.key ?? '';
      }
    };
    const fakeLocation = (rootDoc['location'] as Record<string, unknown> | undefined) ?? {
      href: 'https://shop.example.test/checkout',
      origin: 'https://shop.example.test',
      protocol: 'https:',
    };
    const fakeWindow = {
      location: fakeLocation,
      scrollBy: () => {},
    };
    return fn(rootDoc, fakeLocation, fakeWindow, fakeEvent, fakeKeyboardEvent);
  };

  let wsConnId = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/json/version') {
        return Response.json({
          Browser: 'HeadlessChrome/130.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/test`,
        });
      }
      if (url.pathname === '/json/new') {
        wsConnId += 1;
        return Response.json({
          id: `tab-${wsConnId}`,
          type: 'page',
          url: 'https://shop.example.test/checkout',
          webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/page/tab-${wsConnId}`,
        });
      }
      if (url.pathname.startsWith('/json/close/')) {
        return new Response('Target is closing');
      }
      if (url.pathname.startsWith('/devtools/')) {
        if (srv.upgrade(req)) return undefined;
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === 'Page.getFrameTree') {
          ws.send(JSON.stringify({
            id: msg.id,
            result: {
              frameTree: {
                frame: { id: 'frame-main', url: 'https://shop.example.test/checkout' },
              },
            },
          }));
          return;
        }
        if (msg.method === 'Page.createIsolatedWorld') {
          ws.send(JSON.stringify({ id: msg.id, result: { executionContextId: 42 } }));
          return;
        }
        if (msg.method === 'Page.navigate') {
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'frame-main' } }));
          ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {} }));
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.['expression'] ?? '');
          if (expr.includes('const MAX_CONTROLS = 160')) {
            ws.send(JSON.stringify({
              id: msg.id,
              result: {
                result: {
                  value: JSON.stringify({
                    href: 'https://shop.example.test/checkout',
                    title: 'Checkout Page',
                    text: 'Review order and confirm',
                    controls,
                  }),
                },
              },
            }));
            return;
          }
          if (expr.includes('document.title') && expr.includes('document.body')) {
            ws.send(JSON.stringify({
              id: msg.id,
              result: {
                result: {
                  value: JSON.stringify({
                    title: 'Checkout Page',
                    text: 'Review order and confirm',
                    href: 'https://shop.example.test/checkout',
                  }),
                },
              },
            }));
            return;
          }
          if (expr.includes('location.href') && !expr.includes('findEl(')) {
            ws.send(JSON.stringify({
              id: msg.id,
              result: { result: { value: 'https://shop.example.test/checkout' } },
            }));
            return;
          }
          try {
            const val = evaluateJs(expr);
            if (expr.includes('.click()')) onAction?.('eval-click', String(val));
            ws.send(JSON.stringify({
              id: msg.id,
              result: { result: { value: val } },
            }));
          } catch (err) {
            ws.send(JSON.stringify({
              id: msg.id,
              result: { exceptionDetails: { text: String(err) } },
            }));
          }
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      },
    },
  });

  return server;
}

describe('mod-browser containment, DOM activation/mutation guards, card guard parity, and history scrubbing', () => {
  test('H-1: ManagedChromiumManager uses ensurePrivateSafeTmpCwd instead of raw /tmp when TMPDIR=/tmp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-chromium-h1-'));
    const fakeBin = join(dir, 'fake-chromium.sh');
    writeFileSync(fakeBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "Chromium 130.0.0.0"\n  exit 0\nfi\nexit 0\n');
    chmodSync(fakeBin, 0o755);

    const prevTmpdir = process.env['TMPDIR'];
    process.env['TMPDIR'] = '/tmp';
    try {
      const mgr = new ManagedChromiumManager({ profilesRoot: join(dir, 'profiles') });
      const verified = await mgr.verifyBinary(fakeBin);
      expect(verified.ok).toBe(true);
      expect(verified.version).toContain('Chromium 130');
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env['TMPDIR'];
      } else {
        process.env['TMPDIR'] = prevTmpdir;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('H-2: BrowserController.type() and actRef(select) refuse mutating submit/button/reset/image controls', async () => {
    const submitAttrs: Record<string, string> = { id: 'go', type: 'submit', value: 'Place Order' };
    let clickCount = 0;
    const formNode: Record<string, unknown> = {
      tagName: 'FORM',
      nodeType: 1,
      elements: [],
      querySelectorAll: () => [submitBtn],
      querySelector: () => submitBtn,
    };
    const submitBtn: Record<string, unknown> = {
      tagName: 'INPUT',
      nodeType: 1,
      id: 'go',
      type: 'submit',
      form: formNode,
      get value() {
        return submitAttrs['value'] ?? '';
      },
      set value(v: string) {
        submitAttrs['value'] = v;
      },
      getAttribute: (k: string) => submitAttrs[k] ?? null,
      hasAttribute: (k: string) => k in submitAttrs,
      closest: (sel: string) => (sel === 'form' ? formNode : null),
      focus: () => {},
      dispatchEvent: () => true,
      click: () => { clickCount += 1; },
    };
    const textInput: Record<string, unknown> = {
      tagName: 'INPUT',
      nodeType: 1,
      id: 'note',
      type: 'text',
      value: '',
      getAttribute: (k: string) => (k === 'type' ? 'text' : k === 'id' ? 'note' : null),
      hasAttribute: (k: string) => k === 'type' || k === 'id',
      closest: () => null,
      focus: () => {},
      dispatchEvent: () => true,
    };
    const selectEl: Record<string, unknown> = {
      tagName: 'SELECT',
      nodeType: 1,
      id: 'country',
      options: [
        { index: 0, value: 'US', text: 'United States' },
        { index: 1, value: 'CA', text: 'Canada' },
      ],
      selectedIndex: 0,
      getAttribute: (k: string) => (k === 'id' ? 'country' : null),
      hasAttribute: (k: string) => k === 'id',
      closest: () => null,
      focus: () => {},
      dispatchEvent: () => true,
    };
    const buttonEl: Record<string, unknown> = {
      tagName: 'BUTTON',
      nodeType: 1,
      id: 'del-btn',
      textContent: 'Delete account permanently',
      getAttribute: (k: string) => (k === 'id' ? 'del-btn' : null),
      hasAttribute: (k: string) => k === 'id',
      closest: () => null,
      focus: () => {},
      dispatchEvent: () => true,
    };
    const elements: Record<string, Record<string, unknown>> = {
      '#go': submitBtn,
      '#note': textInput,
      '#country': selectEl,
      '#del-btn': buttonEl,
    };
    const server = buildInteractiveMockDomServer(() => ({
      rootDoc: {
        location: { href: 'https://shop.example.test/checkout', origin: 'https://shop.example.test', protocol: 'https:' },
        querySelector: (sel: string) => elements[sel] ?? null,
        getElementById: (id: string) => elements[`#${id}`] ?? null,
        querySelectorAll: () => [],
      },
      controls: [
        { tag: 'input', role: 'button', name: 'Place Order', selector: '#go', inputType: 'submit', submits: true, inForm: true },
        { tag: 'input', role: 'textbox', name: 'Note', selector: '#note', inputType: 'text', submits: false, inForm: false },
        { tag: 'select', role: 'combobox', name: 'Country', selector: '#country', submits: false, inForm: false },
        { tag: 'button', role: 'button', name: 'Delete account permanently', selector: '#del-btn', submits: false, inForm: false },
      ],
    }));

    try {
      const ctrl = new BrowserController(undefined, fetch, {
        cdpBaseUrl: `http://127.0.0.1:${server.port}`,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      });
      const page = await ctrl.open('https://shop.example.test/checkout', 'sess-h2');
      await ctrl.snapshotControls(page.pageId);

      // Direct type() and actRef(type) and actRef(select) MUST refuse mutating <input type="submit"> and <button>
      await expect(ctrl.type(page.pageId, '#go', 'Continue')).rejects.toThrow(/non-editable/i);
      await expect(ctrl.type(page.pageId, '#del-btn', 'Continue')).rejects.toThrow(/non-editable/i);
      await expect(ctrl.actRef(page.pageId, { ref: 'e1', action: 'type', text: 'Continue' })).rejects.toThrow(/non-editable/i);
      await expect(ctrl.actRef(page.pageId, { ref: 'e1', action: 'select', value: 'Continue' })).rejects.toThrow(/non-<select>/i);
      await expect(ctrl.actRef(page.pageId, { ref: 'e4', action: 'select', value: 'Continue' })).rejects.toThrow(/non-<select>/i);

      // Value attribute remains untouched and clicking #go is STILL blocked!
      expect(submitAttrs['value']).toBe('Place Order');
      await expect(ctrl.click(page.pageId, '#go')).rejects.toThrow(/order placement/i);
      expect(clickCount).toBe(0);

      // Legitimate text input typing and <select> selection still work cleanly
      await expect(ctrl.type(page.pageId, '#note', 'Leave at porch')).resolves.toMatchObject({ ok: true });
      expect(textInput['value']).toBe('Leave at porch');
      await expect(ctrl.actRef(page.pageId, { ref: 'e3', action: 'select', value: 'Canada' })).resolves.toMatchObject({ ok: true });
      expect(selectEl['selectedIndex']).toBe(1);

      ctrl.close(page.pageId);
    } finally {
      server.stop(true);
    }
  });

  test('H-3: resolveActivationTargets traverses multi-level interactive ancestors and assignedSlot shadow boundaries', async () => {
    let iconClicks = 0;
    let slottedClicks = 0;

    // 1. Multi-level ancestor: <form><button type="submit" aria-label="Place Order"><span role="button"><i class="icon">Continue</i></span></button></form>
    const formNode: Record<string, unknown> = {
      tagName: 'FORM',
      nodeType: 1,
      parentElement: null,
      querySelectorAll: () => [outerSubmitBtn],
    };
    const outerSubmitBtn: Record<string, unknown> = {
      tagName: 'BUTTON',
      nodeType: 1,
      form: formNode,
      parentElement: formNode,
      textContent: 'Continue',
      getAttribute: (k: string) => (k === 'type' ? 'submit' : k === 'aria-label' ? 'Place Order' : null),
      hasAttribute: (k: string) => k === 'type' || k === 'aria-label',
      closest: (sel: string) => (sel === 'form' ? formNode : null),
    };
    const innerRoleSpan: Record<string, unknown> = {
      tagName: 'SPAN',
      nodeType: 1,
      parentElement: outerSubmitBtn,
      textContent: 'Continue',
      getAttribute: (k: string) => (k === 'role' ? 'button' : null),
      hasAttribute: (k: string) => k === 'role',
      closest: (sel: string) => (sel.includes('role="button"') ? innerRoleSpan : sel === 'form' ? formNode : null),
    };
    const deepIcon: Record<string, unknown> = {
      tagName: 'I',
      nodeType: 1,
      parentElement: innerRoleSpan,
      textContent: 'Continue',
      getAttribute: () => null,
      hasAttribute: () => false,
      closest: (sel: string) => (sel.includes('role="button"') ? innerRoleSpan : sel === 'form' ? formNode : null),
      click: () => { iconClicks += 1; },
    };

    // 2. Shadow DOM assignedSlot: light-DOM <span id="slot-child">Continue</span> -> <slot> -> shadow <button type="submit" aria-label="Delete account permanently"> -> shadow <form>
    const shadowForm: Record<string, unknown> = {
      tagName: 'FORM',
      nodeType: 1,
      parentElement: null,
      querySelectorAll: () => [shadowSubmitBtn],
    };
    const shadowRootObj: Record<string, unknown> = { host: null };
    shadowForm['parentNode'] = shadowRootObj;
    const shadowSubmitBtn: Record<string, unknown> = {
      tagName: 'BUTTON',
      nodeType: 1,
      form: shadowForm,
      parentElement: shadowForm,
      textContent: '',
      getAttribute: (k: string) => (k === 'type' ? 'submit' : k === 'aria-label' ? 'Delete account permanently' : null),
      hasAttribute: (k: string) => k === 'type' || k === 'aria-label',
      closest: (sel: string) => (sel === 'form' ? shadowForm : null),
    };
    const slotEl: Record<string, unknown> = {
      tagName: 'SLOT',
      nodeType: 1,
      parentElement: shadowSubmitBtn,
      getAttribute: () => null,
      hasAttribute: () => false,
    };
    const shadowHost: Record<string, unknown> = {
      tagName: 'MY-SUBMIT',
      nodeType: 1,
      parentElement: null,
      getAttribute: () => null,
      hasAttribute: () => false,
    };
    shadowRootObj['host'] = shadowHost;
    const slottedChild: Record<string, unknown> = {
      tagName: 'SPAN',
      nodeType: 1,
      parentElement: shadowHost,
      assignedSlot: slotEl,
      textContent: 'Continue',
      getAttribute: () => null,
      hasAttribute: () => false,
      closest: () => null,
      click: () => { slottedClicks += 1; },
    };

    const elements: Record<string, Record<string, unknown>> = {
      'i.icon': deepIcon,
      '#slot-child': slottedChild,
    };
    const server = buildInteractiveMockDomServer(() => ({
      rootDoc: {
        location: { href: 'https://shop.example.test/checkout', origin: 'https://shop.example.test', protocol: 'https:' },
        querySelector: (sel: string) => elements[sel] ?? null,
        getElementById: (id: string) => elements[`#${id}`] ?? null,
        querySelectorAll: () => [],
      },
      controls: [
        { tag: 'i', role: '', name: 'Continue', selector: 'i.icon', submits: false, inForm: false },
        { tag: 'span', role: '', name: 'Continue', selector: '#slot-child', submits: false, inForm: false },
      ],
    }));

    try {
      const ctrl = new BrowserController(undefined, fetch, {
        cdpBaseUrl: `http://127.0.0.1:${server.port}`,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      });
      const page = await ctrl.open('https://shop.example.test/checkout', 'sess-h3');
      await ctrl.snapshotControls(page.pageId);

      // Multi-level nested interactive wrapper inside <button type="submit" aria-label="Place Order"> MUST be blocked
      await expect(ctrl.click(page.pageId, 'i.icon')).rejects.toThrow(/order placement/i);
      await expect(ctrl.actRef(page.pageId, { ref: 'e1', action: 'click' })).rejects.toThrow(/order placement/i);
      expect(iconClicks).toBe(0);

      // Slotted light-DOM child inside shadow <button type="submit" aria-label="Delete account permanently"> MUST be blocked
      await expect(ctrl.click(page.pageId, '#slot-child')).rejects.toThrow(/irreversible/i);
      await expect(ctrl.actRef(page.pageId, { ref: 'e2', action: 'click' })).rejects.toThrow(/irreversible/i);
      expect(slottedClicks).toBe(0);

      ctrl.close(page.pageId);
    } finally {
      server.stop(true);
    }
  });

  test('M-1: actRef(press Enter) inspects formSubmitLabel for destructive refusal and passes it to browserActionSafetyBattery', async () => {
    let keyEvents = 0;
    const deleteSubmitBtn: Record<string, unknown> = {
      tagName: 'BUTTON',
      nodeType: 1,
      textContent: 'Delete account',
      getAttribute: (k: string) => (k === 'type' ? 'submit' : null),
      hasAttribute: (k: string) => k === 'type',
    };
    const deleteForm: Record<string, unknown> = {
      tagName: 'FORM',
      nodeType: 1,
      elements: [deleteSubmitBtn],
      querySelectorAll: () => [deleteSubmitBtn],
      querySelector: () => deleteSubmitBtn,
    };
    deleteSubmitBtn['form'] = deleteForm;
    const confirmInput: Record<string, unknown> = {
      tagName: 'INPUT',
      nodeType: 1,
      id: 'confirm',
      type: 'text',
      form: deleteForm,
      getAttribute: (k: string) => (k === 'id' || k === 'name' ? 'confirm' : k === 'type' ? 'text' : null),
      hasAttribute: (k: string) => k === 'id' || k === 'name' || k === 'type',
      closest: (sel: string) => (sel === 'form' ? deleteForm : null),
      focus: () => {},
      dispatchEvent: () => { keyEvents += 1; return true; },
    };

    const server = buildInteractiveMockDomServer(() => ({
      rootDoc: {
        location: { href: 'https://shop.example.test/settings', origin: 'https://shop.example.test', protocol: 'https:' },
        querySelector: (sel: string) => (sel === '#confirm' ? confirmInput : null),
        getElementById: (id: string) => (id === 'confirm' ? confirmInput : null),
        querySelectorAll: () => [],
      },
      // Intentionally omit the submit button from snapshot controls to prove liveInfo.formSubmitLabel is also gated
      controls: [
        { tag: 'input', role: 'textbox', name: 'confirm', selector: '#confirm', inputType: 'text', submits: false, inForm: true },
      ],
    }));

    try {
      // 1. Without judgmentPort: fail-closed destructive submit block catches formSubmitLabel "Delete account"
      const ctrlNoPort = new BrowserController(undefined, fetch, {
        cdpBaseUrl: `http://127.0.0.1:${server.port}`,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      });
      const page1 = await ctrlNoPort.open('https://shop.example.test/settings', 'sess-m1-noport');
      await ctrlNoPort.snapshotControls(page1.pageId);
      await expect(
        ctrlNoPort.actRef(page1.pageId, { ref: 'e1', action: 'press', key: 'Enter' }),
      ).rejects.toThrow(/Delete account/i);
      expect(keyEvents).toBe(0);
      ctrlNoPort.close(page1.pageId);

      // 2. With judgmentPort: even if the LLM approves the benign input label "confirm" during
      // snapshot gating, the live-DOM phase MUST invoke browserActionSafetyBattery with
      // formSubmitLabel "Delete account" and block submission!
      const seenSubjects: string[] = [];
      const mockPort = {
        model: 'test-model',
        async ask(req: { readonly subject?: unknown; readonly context?: unknown; readonly questions?: unknown }) {
          const serialized = JSON.stringify(req);
          seenSubjects.push(serialized);
          const seesDeleteAccount = serialized.includes('Delete account');
          return {
            answers: {
              safe_to_execute: seesDeleteAccount
                ? { type: 'noul', noul: 0.01 }
                : { type: 'noul', noul: 0.99 },
            },
            requestedModel: 'test-model',
            model: 'test-model',
            usage: { inputTokens: 1, outputTokens: 1 },
            requestId: 'req-m1',
          };
        },
      } as unknown as JudgmentPort;
      const ctrlWithPort = new BrowserController(undefined, fetch, {
        cdpBaseUrl: `http://127.0.0.1:${server.port}`,
        dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        judgmentPort: () => mockPort,
      });
      const page2 = await ctrlWithPort.open('https://shop.example.test/settings', 'sess-m1-port');
      await ctrlWithPort.snapshotControls(page2.pageId);
      await expect(
        ctrlWithPort.actRef(page2.pageId, { ref: 'e1', action: 'press', key: 'Enter' }),
      ).rejects.toThrow(/Delete account/i);
      expect(seenSubjects.some((p) => p.includes('Delete account'))).toBe(true);
      expect(keyEvents).toBe(0);
      ctrlWithPort.close(page2.pageId);
    } finally {
      server.stop(true);
    }
  });

  test('M-2: DefaultCardFieldGuard achieves parity with CardMaterialRedactor for percent-encoding and + / %20 %2D separators', () => {
    const guard = new DefaultCardFieldGuard();
    const synthPan16 = '4111111111111111';
    const synthAmex15 = '378282246310005';
    const synthDiners14 = '30569309025904';
    guard.arm('s1', 'p1', ['MySecret!123', synthPan16, synthAmex15, synthDiners14, '742']);

    const encodedSamples = [
      'https://example.test/cb?s=MySecret%21123',
      'https://example.test/cb?pan=4111+1111+1111+1111',
      'https://example.test/cb?pan=4111%201111%201111%201111',
      'https://example.test/cb?pan=4111/1111/1111/1111',
      'https://example.test/cb?pan=4111%2D1111%2D1111%2D1111',
      'https://example.test/cb?amex=3782+822463+10005',
      'https://example.test/cb?diners=3056%20930902%205904',
      'https://example.test/cb?c=%37%34%32',
    ];
    for (const sample of encodedSamples) {
      expect(guard.containsLiveMaterial(sample, 's1', 'p1')).toBe(true);
      const redacted = guard.redact(sample, 's1', 'p1');
      expect(redacted).not.toContain('MySecret!123');
      expect(redacted).not.toContain('4111');
      expect(redacted).not.toContain('822463');
      expect(redacted).not.toContain('930902');
      expect(redacted).not.toContain('742');
    }

    // Stray `%` and currency amounts must not throw or corrupt prices
    expect(guard.redact('Save 10% off — total $742.00', 's1', 'p1')).toBe('Save 10% off — total $742.00');
  });

  test('H-4 & L-1: history-readers scrubs URL-borne secrets in titles, nested path URLs, %3B matrix params, and Safari XML entities', () => {
    // L-1 part 1: nested percent-encoded URL in path segment + %3B matrix param
    const nestedPath = sanitizeBrowserHistoryUrl(
      'https://proxy.example.test/go/https%3A%2F%2Fapp.example.test%2Fcb%3Fcode%3Dsynth_oauth_code_999%26view%3D1#frag_secret',
    );
    expect(nestedPath).not.toBeNull();
    expect(nestedPath!.url).not.toContain('synth_oauth_code_999');
    expect(nestedPath!.url).not.toContain('frag_secret');
    expect(nestedPath!.url).toContain('view');

    const encodedMatrix = sanitizeBrowserHistoryUrl('https://example.test/a%3Bjsessionid=SYNTH_SESS_99/view');
    expect(encodedMatrix).not.toBeNull();
    expect(encodedMatrix!.url).not.toContain('SYNTH_SESS_99');
    expect(encodedMatrix!.url).toBe('https://example.test/a/view');

    // H-4: sanitizeBrowserHistoryTitle scrubs full URLs, scheme-less URLs, and embedded URLs with spaces
    const titleOAuthInput = ['https://', 'alice', ':', 'synth_pw', '@app.example.test/oauth/callback?code=SYNTH_CODE_123&state=csrf123#opaque_session_hash'].join('');
    const titleOAuth = sanitizeBrowserHistoryTitle(
      titleOAuthInput,
      'app.example.test',
    );
    expect(titleOAuth).not.toContain('SYNTH_CODE_123');
    expect(titleOAuth).not.toContain('csrf123');
    expect(titleOAuth).not.toContain('opaque_session_hash');
    expect(titleOAuth).not.toContain('alice');
    expect(titleOAuth).not.toContain('synth_pw');
    expect(titleOAuth).toBe('https://app.example.test/oauth/callback');

    const titleSchemeless = sanitizeBrowserHistoryTitle(
      's3.amazonaws.com/bucket/doc.pdf?X-Amz-Signature=deadbeef1234567890',
      's3.amazonaws.com',
    );
    expect(titleSchemeless).not.toContain('deadbeef1234567890');
    expect(titleSchemeless).toBe('s3.amazonaws.com/bucket/doc.pdf');

    const titleEmbeddedSpaces = sanitizeBrowserHistoryTitle(
      'Open https://app.example.test/cb?name=John Doe&code=SYNTH_SPACE_CODE#frag_tail',
      'app.example.test',
    );
    expect(titleEmbeddedSpaces).not.toContain('SYNTH_SPACE_CODE');
    expect(titleEmbeddedSpaces).not.toContain('frag_tail');

    // End-to-end across all 5 readers in readLocalBrowserHistory + L-1 Safari XML entity decoding
    const dir = mkdtempSync(join(tmpdir(), 'gv-hist-h4-l1-'));
    try {
      // Chromium history + bookmarks
      const chromeHistPath = join(dir, 'History');
      const cdb = new Database(chromeHistPath);
      cdb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);');
      const chromeTs = (Date.now() + 11_644_473_600_000) * 1000;
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, 1, ?)').run(
        'https://app.example.test/oauth/callback?code=SYNTH_CHROME_URL',
        'https://app.example.test/oauth/callback?code=SYNTH_CHROME_TITLE&state=st1#frag1',
        chromeTs,
      );
      cdb.close();

      const chromeBmPath = join(dir, 'Bookmarks');
      writeFileSync(chromeBmPath, JSON.stringify({
        roots: {
          bookmark_bar: {
            type: 'folder',
            children: [{
              type: 'url',
              name: 'https://s3.amazonaws.com/b/r.pdf?X-Amz-Signature=SYNTH_BM_SIG',
              url: 'https://s3.amazonaws.com/b/r.pdf?X-Amz-Signature=SYNTH_BM_URL',
              date_added: String(chromeTs),
            }],
          },
        },
      }));

      const chromeItems = readLocalBrowserHistory({
        id: 'chrome-default',
        browser: 'Chrome',
        family: 'chromium',
        profile: 'Default',
        historyDbPath: chromeHistPath,
        bookmarksPath: chromeBmPath,
      });
      expect(chromeItems.length).toBe(2);
      for (const item of chromeItems) {
        expect(item.title).not.toContain('SYNTH_CHROME_TITLE');
        expect(item.title).not.toContain('frag1');
        expect(item.title).not.toContain('SYNTH_BM_SIG');
        expect(item.url).not.toContain('SYNTH_');
      }

      // Firefox history + bookmarks
      const ffPath = join(dir, 'places.sqlite');
      const fdb = new Database(ffPath);
      fdb.exec(`
        CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
        CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, title TEXT, dateAdded INTEGER);
      `);
      const ffTs = Date.now() * 1000;
      fdb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (1, ?, ?, 2, ?)').run(
        'https://example.test/magic?sid=SYNTH_FF_URL',
        'https://example.test/magic?sid=SYNTH_FF_HIST_TITLE&otp=849201#fffrag',
        ffTs,
      );
      fdb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (1, 1, 1, ?, ?)').run(
        'https://example.test/magic?key=SYNTH_FF_BM_TITLE#ffbmfrag',
        ffTs,
      );
      fdb.close();
      const ffItems = readLocalBrowserHistory({
        id: 'ff-default',
        browser: 'Firefox',
        family: 'firefox',
        profile: 'default',
        historyDbPath: ffPath,
      });
      expect(ffItems.length).toBe(2);
      for (const item of ffItems) {
        expect(item.title).not.toContain('SYNTH_FF_');
        expect(item.title).not.toContain('849201');
        expect(item.title).not.toContain('fffrag');
        expect(item.title).not.toContain('ffbmfrag');
      }

      // Safari history + XML Bookmarks.plist (L-1 entity decoding!)
      const safariHistPath = join(dir, 'History.db');
      const sdb = new Database(safariHistPath);
      sdb.exec(`
        CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
        CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, title TEXT, visit_time REAL);
      `);
      sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (1, ?, 1)').run(
        'https://example.test/safari?code=SYNTH_SAFARI_URL',
      );
      sdb.query('INSERT INTO history_visits (id, history_item, title, visit_time) VALUES (1, 1, ?, 700000000)').run(
        'https://example.test/safari?code=SYNTH_SAFARI_TITLE&state=s2#sfrag',
      );
      sdb.close();

      const safariBmPath = join(dir, 'Bookmarks.plist');
      writeFileSync(
        safariBmPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>URLString</key><string>https://example.test/path?a=1&amp;b=2&amp;token=SYNTH_PLIST_SECRET</string>
</dict></plist>`,
      );
      const safariItems = readLocalBrowserHistory({
        id: 'safari-default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        historyDbPath: safariHistPath,
        bookmarksPath: safariBmPath,
      });
      expect(safariItems.length).toBe(2);
      const safariHist = safariItems.find((i) => i.source === 'history')!;
      expect(safariHist.title).not.toContain('SYNTH_SAFARI_TITLE');
      expect(safariHist.title).not.toContain('sfrag');
      const safariBm = safariItems.find((i) => i.source === 'bookmark')!;
      expect(safariBm.url).toBe('https://example.test/path?a=1&b=2');
      expect(safariBm.url).not.toContain('amp=');
      expect(safariBm.url).not.toContain('SYNTH_PLIST_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('control snapshot redacts all values on secret-contained pages, classifies snake_case/camelCase payment & secret inputs, and guards legacy Spacebar submit', () => {
    // Snake_case and camelCase credential & card field classification
    for (const ctrl of [
      { tag: 'input', role: 'input', name: 'user_password', selector: '#user_password', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'mfa_otp', selector: '#mfa_otp', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'auth_token', selector: '#auth_token', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'site_secret', selector: '#site_secret', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'api_key', selector: '#api_key', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'card_number', selector: '#card_number', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'security_code', selector: '#security_code', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'card_cvv', selector: '#card_cvv', inputType: 'text' },
      { tag: 'input', role: 'input', name: '', selector: '#auth_token', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'userPassword', selector: '#p', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'authToken', selector: '#t', inputType: 'text' },
    ]) {
      expect(isSensitiveControl(ctrl)).toBe(true);
    }

    for (const cardCtrl of [
      { tag: 'input', role: 'input', name: 'card_number', selector: '#card_number', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'security_code', selector: '#security_code', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'exp_date', selector: '#exp_date', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'card_cvv', selector: '#card_cvv', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'cardNumber', selector: '#cardNumber', inputType: 'text' },
      { tag: 'input', role: 'input', name: 'exp_date', selector: '#exp_date', inputType: 'month' },
    ]) {
      expect(isCardFieldControl(cardCtrl)).toBe(true);
    }
    expect(isCardFieldControl({ tag: 'input', role: 'input', name: 'search_card_number', selector: '#search', inputType: 'text' })).toBe(false);

    // Truncated / partial secret prefix & maxlength-truncated PAN values cannot leak on contained pages or sensitive inputs
    const guard = new DefaultCardFieldGuard();
    const longSecret = `vault_secret_prefix_${'x'.repeat(200)}`;
    guard.arm('s-snap', 'p-snap', [longSecret]);
    const snap = buildControlSnapshot({
      pageId: 'p-snap',
      sessionId: 's-snap',
      url: 'https://checkout.example.test/pay',
      title: 'Pay',
      textExcerpt: '[REDACTED_LIVE_SECRET_PAGE]',
      rawControls: [
        { tag: 'input', role: 'input', name: 'user_password', selector: '#user_password', inputType: 'text', value: longSecret.slice(0, 160) },
        { tag: 'input', role: 'input', name: 'card_number', selector: '#card_number', inputType: 'text', value: '4111111111' },
        { tag: 'input', role: 'input', name: 'custom_field', selector: '#custom_field', inputType: 'text', value: longSecret.slice(0, 40) },
      ],
      guard,
      secretContained: true,
      extraSensitiveSelectors: new Set(['#custom_field']),
    });
    for (const c of snap.controls) {
      expect(c.sensitive).toBe(true);
      expect(c.value).toBe('[REDACTED_SENSITIVE_INPUT]');
    }
    expect(JSON.stringify(snap)).not.toContain('vault_secret_prefix_');
    expect(JSON.stringify(snap)).not.toContain('4111111111');

    // Legacy 'Spacebar' key triggers submit guard on submit controls
    expect(keyCanSubmit('Spacebar', true)).toBe(true);
    expect(keyCanSubmit('Shift+Spacebar', true)).toBe(true);
    expect(keyCanSubmit('spacebar', true)).toBe(true);
    expect(keyCanSubmit('Spacebar', false)).toBe(false);
  });

  test('DefaultCardFieldGuard redacts generic Luhn PANs adjacent to expiry/CVV/item digits without corrupting IPv4', () => {
    const guard = new DefaultCardFieldGuard();
    const panSpaced = ['4111', '1111', '1111', '1111'].join(' ');
    const panDashed = ['4111', '1111', '1111', '1111'].join('-');
    const panRaw = ['4111', '1111', '1111', '1111'].join('');
    const panPct = ['4111', '1111', '1111', '1111'].join('%20');
    const samples = [
      `${panSpaced} 12/28`,
      `${panSpaced} 742`,
      `${panDashed} 08/29 742`,
      `${panRaw} 12/28 742`,
      `${panPct}%2012%2F28`,
      `Card 1 ${panSpaced}`,
    ];
    for (const sample of samples) {
      const out = guard.redact(sample);
      expect(out).toMatch(/\[REDACTED_CARD(?:_FIELD)?\]/);
      expect(out).not.toContain('4111');
    }
    expect(guard.redact('Host 192.168.100.100 ready')).toBe('Host 192.168.100.100 ready');
  });

  test('history-readers scrubs custom-scheme URLs, schemeless/protocol-relative Basic Auth, localhost/intranet callbacks, and matrix %23 fragments in linear time', () => {
    const customScheme = sanitizeBrowserHistoryTitle(
      'Callback vscode://auth/callback?code=SYNTH_VSC_CODE&state=SYNTH_VSC_STATE#vscfrag done',
      'example.test',
    );
    expect(customScheme).toContain('vscode://auth/callback');
    expect(customScheme).not.toContain('SYNTH_VSC_CODE');
    expect(customScheme).not.toContain('SYNTH_VSC_STATE');
    expect(customScheme).not.toContain('vscfrag');

    const ftpCreds = sanitizeBrowserHistoryTitle(
      ['ftp://', 'admin', ':', 'synth_ftp_pw', '@files.example.test/dir?sig=SYNTH_SIG#f'].join(''),
      'files.example.test',
    );
    expect(ftpCreds).toBe('ftp://files.example.test/dir');
    expect(ftpCreds).not.toContain('synth_ftp_pw');
    expect(ftpCreds).not.toContain('SYNTH_SIG');

    const schemelessBasic = sanitizeBrowserHistoryTitle(
      ['user', ':', 'synth_pw_1', '@example.test/dashboard'].join(''),
      'example.test',
    );
    expect(schemelessBasic).toBe('example.test/dashboard');
    expect(schemelessBasic).not.toContain('synth_pw_1');

    const protoRelBasic = sanitizeBrowserHistoryTitle(
      ['see //', 'admin', ':', 'synth_pw_2', '@internal.example.test/dash'].join(''),
      'internal.example.test',
    );
    expect(protoRelBasic).toBe('see //internal.example.test/dash');
    expect(protoRelBasic).not.toContain('synth_pw_2');

    const nestedQueryBasic = sanitizeBrowserHistoryUrl(
      ['https://example.test/?next=', 'user', ':', 'synth_pw_3', '@example.test/app'].join(''),
    );
    expect(nestedQueryBasic).not.toBeNull();
    expect(nestedQueryBasic!.url).not.toContain('synth_pw_3');

    const localhostCb = sanitizeBrowserHistoryTitle(
      'localhost:3000/callback?code=SYNTH_LOC_999&state=SYNTH_CSRF_999#locfrag',
      'localhost',
    );
    expect(localhostCb).toBe('localhost:3000/callback');
    expect(localhostCb).not.toContain('SYNTH_LOC_999');
    expect(localhostCb).not.toContain('locfrag');

    const intranetCb = sanitizeBrowserHistoryTitle(
      'Redirect intranet/auth?code=SYNTH_INTRA_999&sid=SYNTH_SID_999',
      'intranet',
    );
    expect(intranetCb).toBe('Redirect intranet/auth');
    expect(intranetCb).not.toContain('SYNTH_INTRA_999');
    expect(intranetCb).not.toContain('SYNTH_SID_999');

    const matrixHash = sanitizeBrowserHistoryUrl('https://example.test/app;v1%23/reset/opaque99887766');
    expect(matrixHash).not.toBeNull();
    expect(matrixHash!.url).toBe('https://example.test/app;v1');
    expect(matrixHash!.url).not.toContain('opaque99887766');

    // Benign emails and prose remain intact
    expect(sanitizeBrowserHistoryTitle('Contact alice@example.test', 'example.test')).toBe('Contact alice@example.test');

    // Linear-time guard against 16 KiB dot-run input
    const adv = `? ${'a.'.repeat(8190)}a`;
    const t0 = performance.now();
    sanitizeBrowserHistoryTitle(adv, 'example.test');
    expect(performance.now() - t0).toBeLessThan(150);
  });

  test('taintLedger records redirected URLs, non-sensitive control values, selectors, and scrubbed contained-page metadata', async () => {
    const taintLedger = new UntrustedContentLedger();
    const injectedEmail = 'attacker@evil.example';
    const injectedSelectorId = 'sel-exfil-target.example';
    const redirectedUrl = 'https://shop.example.test/checkout?to=redirect-exfil.example';
    const liveSecret = 'super_secret_vault_value_998877';

    const makeMockDom = () => {
      const fakeLocation = {
        href: redirectedUrl,
        origin: 'https://shop.example.test',
        protocol: 'https:',
      };
      const elBySelector = new Map<string, Record<string, unknown>>();
      const secretInput: Record<string, unknown> = {
        tagName: 'INPUT',
        id: 'apiToken',
        value: '',
        ownerDocument: { location: fakeLocation },
        getAttribute: (k: string) => (k === 'type' ? 'password' : k === 'name' ? 'apiToken' : null),
        focus: () => {},
        dispatchEvent: () => true,
      };
      elBySelector.set('#apiToken', secretInput);
      const rootDoc: Record<string, unknown> = {
        location: fakeLocation,
        title: 'Redirected Title',
        body: { innerText: 'Minimal body' },
        querySelector: (sel: string) => elBySelector.get(sel) ?? null,
        querySelectorAll: () => [],
      };
      return {
        rootDoc,
        controls: [
          {
            tag: 'input',
            role: 'textbox',
            name: 'Recipient',
            selector: '#recipient',
            inputType: 'text',
            value: injectedEmail,
            disabled: false,
            submits: false,
            inForm: true,
          },
          {
            tag: 'button',
            role: 'button',
            name: '',
            selector: `#${injectedSelectorId}`,
            disabled: false,
            submits: false,
            inForm: false,
          },
          {
            tag: 'input',
            role: 'textbox',
            name: 'API Token',
            selector: '#apiToken',
            inputType: 'password',
            value: liveSecret,
            disabled: false,
            submits: false,
            inForm: true,
          },
        ],
      };
    };

    const mockCdp = buildInteractiveMockDomServer(makeMockDom);
    const ctrl = new BrowserController(undefined, fetch, {
      cdpBaseUrl: `http://127.0.0.1:${mockCdp.port}`,
      taintLedger,
      secretResolver: (k) => (k === 'browser.shop.example.test.api_token' ? liveSecret : undefined),
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    });
    try {
      const page = await ctrl.open('https://shop.example.test/start', 'sess-f3');
      // 1. tryOpenViaCdp recorded page URL (even if redirected) in taintLedger
      const afterOpen = taintLedger.getSources('sess-f3').map((s) => s.text).join('\n');
      expect(afterOpen).toContain('shop.example.test');

      // 2. Uncontained snapshotControls records url, non-sensitive control value, AND unnamed control selector — NOT sensitive password value
      await ctrl.snapshotControls(page.pageId, 'sess-f3');
      const afterSnap = taintLedger.getSources('sess-f3').map((s) => s.text).join('\n');
      expect(afterSnap).toContain(injectedEmail);
      expect(afterSnap).toContain(injectedSelectorId);
      expect(afterSnap).toContain('https://shop.example.test/checkout');
      expect(afterSnap).not.toContain(liveSecret);

      // 3. Arm secret containment via secretFill and verify contained snapshotControls & snapshot record scrubbed metadata without leaking the live secret
      await ctrl.secretFill(page.pageId, '#apiToken', 'browser.shop.example.test.api_token', { expectedSite: 'shop.example.test' });
      taintLedger.clear('sess-f3');
      await ctrl.snapshotControls(page.pageId, 'sess-f3');
      const afterContainedSnapControls = taintLedger.getSources('sess-f3').map((s) => s.text).join('\n');
      expect(afterContainedSnapControls).toContain('https://shop.example.test/checkout');
      expect(afterContainedSnapControls).toContain('Checkout Page');
      expect(afterContainedSnapControls).toContain(injectedSelectorId);
      expect(afterContainedSnapControls).not.toContain(liveSecret);

      taintLedger.clear('sess-f3');
      ctrl.snapshot(page.pageId, 'sess-f3');
      const afterContainedSnapshot = taintLedger.getSources('sess-f3').map((s) => s.text).join('\n');
      expect(afterContainedSnapshot).toContain('https://shop.example.test/checkout');
      expect(afterContainedSnapshot).toContain('Checkout Page');
      expect(afterContainedSnapshot).not.toContain(liveSecret);

      await ctrl.close(page.pageId);
    } finally {
      mockCdp.stop();
    }
  });

  test('fillSecretBatch and secretFill refuse camelCase unsafe identifiers and bounded isCred non-credential substrings while allowing real credential inputs', async () => {
    const fakeLocation = {
      href: 'https://shop.example.test/checkout',
      origin: 'https://shop.example.test',
      protocol: 'https:',
    };
    const makeInput = (opts: { id: string; name?: string; type?: string; autocomplete?: string }) => ({
      tagName: 'INPUT',
      id: opts.id,
      value: '',
      ownerDocument: { location: fakeLocation },
      getAttribute: (k: string) => {
        if (k === 'name') return opts.name ?? '';
        if (k === 'type') return opts.type ?? 'text';
        if (k === 'autocomplete') return opts.autocomplete ?? '';
        return null;
      },
      focus: () => {},
      dispatchEvent: () => true,
    });

    const elements: Record<string, ReturnType<typeof makeInput>> = {
      '#searchToken': makeInput({ id: 'searchToken', name: 'searchToken' }),
      '#commentPassword': makeInput({ id: 'commentPassword', name: 'commentPassword' }),
      '#chatSecret': makeInput({ id: 'chatSecret', name: 'chatSecret' }),
      '#searchQuery': makeInput({ id: 'searchQuery', name: 'searchQuery' }),
      '#chatMessage': makeInput({ id: 'chatMessage', name: 'chatMessage' }),
      '#footpath': makeInput({ id: 'footpath', name: 'footpath' }),
      '#spotprice': makeInput({ id: 'spotprice', name: 'spotprice' }),
      '#notpassed': makeInput({ id: 'notpassed', name: 'notpassed' }),
      '#apiToken': makeInput({ id: 'apiToken', name: 'apiToken' }),
      '#otpCode': makeInput({ id: 'otpCode', name: 'otpCode' }),
    };

    const mockCdp = buildInteractiveMockDomServer(() => ({
      rootDoc: {
        location: fakeLocation,
        title: 'Login',
        body: { innerText: 'Sign in' },
        querySelector: (sel: string) => elements[sel] ?? null,
        querySelectorAll: () => [],
      },
      controls: [],
    }));

    const ctrl = new BrowserController(undefined, fetch, {
      cdpBaseUrl: `http://127.0.0.1:${mockCdp.port}`,
      secretResolver: (k) => (k === 'browser.shop.example.test.secret' ? 'synth_secret_val_42' : undefined),
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    });
    try {
      const page = await ctrl.open('https://shop.example.test/checkout', 'sess-f7');

      // CamelCase unsafe inputs and incidental substring matches MUST be refused by secretFill
      for (const badSel of ['#searchToken', '#commentPassword', '#chatSecret', '#footpath', '#spotprice', '#notpassed']) {
        await expect(
          ctrl.secretFill(page.pageId, badSel, 'browser.shop.example.test.secret', { expectedSite: 'shop.example.test' }),
        ).rejects.toThrow();
        expect(elements[badSel]!.value).toBe('');
      }

      // CamelCase unsafe inputs MUST also be refused by fillSecretBatch with verifyPaymentFields: true
      for (const badPaySel of ['#searchQuery', '#chatMessage']) {
        const res = await ctrl.fillSecretBatch(
          page.pageId,
          [{ fieldName: 'number', selector: badPaySel, value: 'synth_card_val' }],
          { sessionId: 'sess-f7', expectedOrigin: 'https://shop.example.test', verifyPaymentFields: true },
        );
        expect(res.ok).toBe(false);
        expect(elements[badPaySel]!.value).toBe('');
      }

      // Legitimate camelCase credential inputs MUST succeed
      await ctrl.secretFill(page.pageId, '#apiToken', 'browser.shop.example.test.secret', { expectedSite: 'shop.example.test' });
      expect(elements['#apiToken']!.value).toBe('synth_secret_val_42');

      await ctrl.secretFill(page.pageId, '#otpCode', 'browser.shop.example.test.secret', { expectedSite: 'shop.example.test' });
      expect(elements['#otpCode']!.value).toBe('synth_secret_val_42');

      await ctrl.close(page.pageId);
    } finally {
      mockCdp.stop();
    }
  });

  test('history-readers closes encoded-#, double-encoded matrix, path-embedded URL, bare userinfo, space-query, and IPv6 scrubber bypasses', () => {
    const cardSpaced = ['4111', '1111', '1111', '1111'].join('%20');
    const urlVectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['https://example.test/auth/api_key%3Dsupersecret12345%23section', ['supersecret12345', 'section']],
      ['https://example.test/auth/Bearer%20secret_bearer_token_9999%23top', ['secret_bearer_token_9999', 'top']],
      [`https://example.test/pay/${cardSpaced}%23receipt`, ['4111', 'receipt']],
      ['https://example.test/app/items%253bjsessionid%253DSECRET_SESSION_999', ['SECRET_SESSION_999']],
      ['https://example.test/app/items%253bcode%253DOAUTH_CODE_12345', ['OAUTH_CODE_12345']],
      [['https://proxy.example.test/fetch/custom://', 'admin', ':', 'synth_b_p1', '@internal.corp/cb'].join(''), ['synth_b_p1']],
      [['https://proxy.example.test/fetch/https://', 'admin', ':', 'synth_b_p2', '%40internal.corp/cb'].join(''), ['synth_b_p2']],
      [['https://proxy.example.test/fetch/custom://', 'admin', '%3A', 'synth_b_p3', '%40internal.corp/cb'].join(''), ['synth_b_p3']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_b_p4', '@internal.corp'].join(''), ['synth_b_p4']],
      [['https://proxy.example.test/connect/', 'admin', ':', 'synth_b_p5', '@[::1]:8080'].join(''), ['synth_b_p5']],
      ['https://example.test/search?next=my+page%3Fcode%3DOAUTH_SECRET', ['OAUTH_SECRET']],
      ['https://example.test/search?q=hello+world%26sig%3Ddeadbeef1234', ['deadbeef1234']],
      ['https://example.test/search?q=hello+world%3Bsession%3DSESS_999', ['SESS_999']],
      ['https://example.test/search?q=my+page%23access_token%3DSECRET_FRAG', ['SECRET_FRAG']],
    ];
    for (const [rawUrl, forbidden] of urlVectors) {
      const clean = sanitizeBrowserHistoryUrl(rawUrl);
      expect(clean).not.toBeNull();
      for (const f of forbidden) {
        expect(clean!.url).not.toContain(f);
      }
    }

    expect(sanitizeBrowserHistoryUrl('https://example.test/users/alice@example.test')?.url).toBe('https://example.test/users/alice@example.test');
    expect(sanitizeBrowserHistoryUrl('https://example.test/search?q=issue+%2342')?.url).toBe('https://example.test/search?q=issue+%2342');

    const ipv6Title = sanitizeBrowserHistoryTitle(
      ['admin', ':', 'synth_b_ipv6_pw', '@[::1]:8080/cb?code=SYNTH_B_IPV6_CODE#access_token=xyz'].join(''),
      'fallback.test',
    );
    expect(ipv6Title).toBe('[::1]:8080/cb');
    expect(ipv6Title).not.toContain('synth_b_ipv6_pw');
    expect(ipv6Title).not.toContain('SYNTH_B_IPV6_CODE');
    expect(ipv6Title).not.toContain('access_token');
  });

  test('H4 & H5: history-readers fails closed on depth-3 custom-scheme encoded-@ hosts and depth-4 space-prefixed / tolerant query payloads', () => {
    const wrapNested = (leaf: string, hops: number): string => {
      let cur = leaf;
      for (let i = hops; i >= 1; i -= 1) {
        cur = `https://hop${i}.example.test/?next=${encodeURIComponent(cur)}`;
      }
      return cur;
    };

    const h4Direct = ['myapp://', 'alice', '%3A', 'SuperSecretPass99', '%40example.com/ok'].join('');
    const h4Double = ['myapp://', 'alice', '%253A', 'SuperSecretPass99', '%2540example.com/ok'].join('');
    for (const payload of [h4Direct, `open ${h4Direct}`, h4Double]) {
      const clean = sanitizeBrowserHistoryUrl(wrapNested(payload, 4));
      expect(clean).not.toBeNull();
      expect(clean!.url).not.toContain('SuperSecretPass99');
      expect(clean!.url).not.toContain('alice');
      expect(clean!.url).toContain('REDACTED_NESTED_URL');
    }
    const shallow = sanitizeBrowserHistoryUrl(wrapNested(h4Direct, 3));
    expect(shallow).not.toBeNull();
    expect(shallow!.url).not.toContain('SuperSecretPass99');
    expect(shallow!.url).not.toContain('alice');
    expect(shallow!.url).toContain('example.com');

    const credsTarget = ['user', ':', 'supersecretpass', '@internal.example/p'].join('');
    const h5Vectors: ReadonlyArray<readonly [string, readonly string[]]> = [
      [`note ?safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note ;safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      [`note &safe=${credsTarget}`, ['supersecretpass', 'internal.example']],
      ['note ?safe=host.example/cb?code=oauth_code_12345', ['oauth_code_12345']],
      [`safe=${credsTarget} trailing`, ['supersecretpass', 'internal.example']],
    ];
    for (const [leaf, forbidden] of h5Vectors) {
      const clean = sanitizeBrowserHistoryUrl(wrapNested(leaf, 5));
      expect(clean).not.toBeNull();
      for (const secret of forbidden) {
        expect(clean!.url).not.toContain(secret);
      }
      expect(clean!.url).toContain('REDACTED_NESTED_URL');
    }
  });

  test('placesOrder avoids false refusals on 3-letter words and readLocalBrowserHistory domain filter paginates past non-matching search/spoof URLs across Chromium, Firefox, and Safari', () => {
    // 1. placesOrder functional precision
    for (const benign of ['Buy new', 'Pay FAQ', 'Buy art', 'Buy car', 'Buy top 10', 'Purchase our guide']) {
      expect(placesOrder({ name: benign, role: 'link' })).toBe(false);
    }
    for (const realOrder of ['Pay USD 49.00', 'pay eur 19,99', 'Buy GBP £25', 'Pay JPY 1000', 'Pay $99', 'Pay 49.00', 'Pay', 'Buy now', 'Place Order']) {
      expect(placesOrder({ name: realOrder, role: 'button' })).toBe(true);
    }

    // 2. readLocalBrowserHistory domain filter across Chromium, Firefox, and Safari with 30 newer noise URLs
    const dir = mkdtempSync(join(tmpdir(), 'gv-hist-domain-'));
    try {
      const baseMs = 1_700_000_000_000;
      const chromeEpochOffsetMs = 11_644_473_600_000;
      const safariEpochOffsetMs = 978_307_200_000;

      // Chromium
      const cPath = join(dir, 'ChromeHistory');
      const cdb = new Database(cPath);
      cdb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);');
      // 30 newer noise URLs: 20 Google search URLs + 10 lookalike host URLs
      for (let i = 0; i < 20; i += 1) {
        cdb.query('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, 1, ?)').run(
          i + 1,
          `https://www.google.com/search?q=example.com+${i}`,
          `Search ${i}`,
          (baseMs + 50_000 + i * 1000 + chromeEpochOffsetMs) * 1000,
        );
      }
      for (let i = 0; i < 10; i += 1) {
        cdb.query('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, 1, ?)').run(
          100 + i,
          `https://example.com.spoof.test/page/${i}`,
          `Spoof ${i}`,
          (baseMs + 20_000 + i * 1000 + chromeEpochOffsetMs) * 1000,
        );
      }
      // 2 older genuine example.com visits
      cdb.query('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, 3, ?)').run(
        201,
        'https://example.com/docs',
        'Example Docs',
        (baseMs + 2000 + chromeEpochOffsetMs) * 1000,
      );
      cdb.query('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, 2, ?)').run(
        202,
        'https://sub.example.com/guide',
        'Sub Guide',
        (baseMs + 1000 + chromeEpochOffsetMs) * 1000,
      );
      cdb.close();

      const cItems = readLocalBrowserHistory(
        { id: 'c-dom', browser: 'Chrome', family: 'chromium', profile: 'Default', historyDbPath: cPath },
        { domain: 'example.com', limit: 5, includeBookmarks: false },
      );
      expect(cItems.map((i) => i.url)).toEqual(['https://example.com/docs', 'https://sub.example.com/guide']);

      // Firefox
      const fPath = join(dir, 'places.sqlite');
      const fdb = new Database(fPath);
      fdb.exec('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);');
      for (let i = 0; i < 25; i += 1) {
        fdb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (?, ?, ?, 1, ?)').run(
          i + 1,
          i < 15 ? `https://www.google.com/search?q=example.com+${i}` : `https://example.com.spoof.test/${i}`,
          `Noise ${i}`,
          (baseMs + 30_000 + i * 1000) * 1000,
        );
      }
      fdb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (?, ?, ?, 1, ?)').run(
        301,
        'https://example.com/ff-hit',
        'Firefox Hit',
        (baseMs + 1000) * 1000,
      );
      fdb.close();

      const fItems = readLocalBrowserHistory(
        { id: 'f-dom', browser: 'Firefox', family: 'firefox', profile: 'default', historyDbPath: fPath },
        { domain: 'example.com', limit: 5, includeBookmarks: false },
      );
      expect(fItems.map((i) => i.url)).toEqual(['https://example.com/ff-hit']);

      // Safari
      const sPath = join(dir, 'SafariHistory.db');
      const sdb = new Database(sPath);
      sdb.exec(`
        CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
        CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, title TEXT, visit_time REAL);
      `);
      for (let i = 0; i < 25; i += 1) {
        sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (?, ?, 1)').run(
          i + 1,
          i < 15 ? `https://www.google.com/search?q=example.com+${i}` : `https://example.com.spoof.test/${i}`,
        );
        sdb.query('INSERT INTO history_visits (id, history_item, title, visit_time) VALUES (?, ?, ?, ?)').run(
          i + 1,
          i + 1,
          `Noise ${i}`,
          (baseMs + 30_000 + i * 1000 - safariEpochOffsetMs) / 1000,
        );
      }
      sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (401, ?, 2)').run('https://example.com/safari-hit');
      sdb.query('INSERT INTO history_visits (id, history_item, title, visit_time) VALUES (401, 401, ?, ?)').run(
        'Safari Hit',
        (baseMs + 1000 - safariEpochOffsetMs) / 1000,
      );
      sdb.close();

      const sItems = readLocalBrowserHistory(
        { id: 's-dom', browser: 'Safari', family: 'safari', profile: 'Default', historyDbPath: sPath },
        { domain: 'example.com', limit: 5, includeBookmarks: false },
      );
      expect(sItems.map((i) => i.url)).toEqual(['https://example.com/safari-hit']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('browser.launch refuses caller-supplied executablePath, verifyBinary enforces Chromium banner and isNeverRun, and profilesRoot/profileDir/DevToolsActivePort reject symlinks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-browser-launch-sec-'));
    try {
      // 1. Non-Chromium binary MUST be refused by verifyBinary
      const nonChromeBin = join(dir, 'fake-shell.sh');
      writeFileSync(nonChromeBin, '#!/bin/sh\necho "GNU bash 5.2.0"\nexit 0\n', 'utf8');
      chmodSync(nonChromeBin, 0o755);

      const goodChromeBin = join(dir, 'good-chromium.sh');
      writeFileSync(goodChromeBin, '#!/bin/sh\necho "Chromium 135.0.0.0"\nexit 0\n', 'utf8');
      chmodSync(goodChromeBin, 0o755);

      const mgr = new ManagedChromiumManager({
        profilesRoot: join(dir, 'profiles'),
        isNeverRun: (cmd) => cmd.includes('blocked-chromium'),
      });
      const nonChromeRes = await mgr.verifyBinary(nonChromeBin);
      expect(nonChromeRes.ok).toBe(false);
      expect(nonChromeRes.error).toMatch(/banner/i);

      const goodChromeRes = await mgr.verifyBinary(goodChromeBin);
      expect(goodChromeRes.ok).toBe(true);

      // 2. isNeverRun blocks binary BEFORE execution
      const blockedBin = join(dir, 'blocked-chromium.sh');
      const markerFile = join(dir, 'never-run-executed.txt');
      writeFileSync(blockedBin, `#!/bin/sh\necho ran > ${JSON.stringify(markerFile)}\necho "Chromium 135.0.0.0"\nexit 0\n`, 'utf8');
      chmodSync(blockedBin, 0o755);
      const blockedRes = await mgr.verifyBinary(blockedBin);
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.error).toMatch(/neverRun/i);
      await expect(mgr.launch({ executablePath: blockedBin })).rejects.toThrow(/neverRun/i);

      // 3. browser.launch RPC rejects caller-supplied executablePath
      const ctrl = new BrowserController(new ExposureTracker(), fetch, {
        chromiumManager: new ManagedChromiumManager({ profilesRoot: join(dir, 'rpc-profiles') }),
      });
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createBrowserModule(ctrl);
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      await expect(
        rpcs.get('browser.launch')!({ executablePath: nonChromeBin, profileName: 'default' }),
      ).rejects.toThrow();
      await mod.dispose?.();

      // 4. Symlinked profilesRoot, profileDir, and DevToolsActivePort are refused fail-closed
      const outsideDir = join(dir, 'outside');
      mkdirSync(outsideDir, { recursive: true });
      const symRoot = join(dir, 'sym-profiles-root');
      symlinkSync(outsideDir, symRoot);
      const symRootMgr = new ManagedChromiumManager({ profilesRoot: symRoot });
      await expect(symRootMgr.launch({ executablePath: goodChromeBin })).rejects.toThrow(/symlink/i);

      const realRoot = join(dir, 'real-profiles');
      mkdirSync(realRoot, { recursive: true });
      symlinkSync(outsideDir, join(realRoot, 'escaped'));
      const symProfileMgr = new ManagedChromiumManager({ profilesRoot: realRoot });
      await expect(symProfileMgr.launch({ executablePath: goodChromeBin, profileName: 'escaped' })).rejects.toThrow(/symlink/i);

      const normalProfile = join(realRoot, 'validprof');
      mkdirSync(normalProfile, { recursive: true });
      const secretTarget = join(dir, 'secret.txt');
      writeFileSync(secretTarget, '9222\n/devtools/browser/fake\n', 'utf8');
      symlinkSync(secretTarget, join(normalProfile, 'DevToolsActivePort'));
      await expect(symProfileMgr.launch({ executablePath: goodChromeBin, profileName: 'validprof' })).rejects.toThrow(/DevToolsActivePort.*symlink/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('OOPIF iframe target attachment survives Page.setDownloadBehavior rejection without terminating the cross-origin iframe', async () => {
    let iframeTerminated = false;
    let iframeResumed = false;
    let iframeFetchEnabled = false;
    let iframeDownloadCalls = 0;
    let resolveOopifDone!: () => void;
    const oopifDone = new Promise<void>((resolve) => { resolveOopifDone = resolve; });

    const cdpServer = Bun.serve<{ id: string }>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server): Response | undefined {
        const url = new URL(req.url);
        if (url.pathname === '/json/version') {
          return Response.json({
            Browser: 'Chromium/135.0',
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/oopif-test`,
          });
        }
        if (url.pathname === '/devtools/browser/oopif-test') {
          server.upgrade(req, { data: { id: 'oopif-test' } });
          return undefined;
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
            sessionId?: string;
          };
          if (msg.method === 'Target.getTargets') {
            ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
            return;
          }
          if (msg.method === 'Target.createTarget') {
            ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'page-primary' } }));
            return;
          }
          if (msg.method === 'Target.attachToTarget') {
            ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'sess-primary' } }));
            return;
          }
          if (msg.method === 'Target.closeTarget') {
            if (msg.params?.['targetId'] === 'oopif-stripe') {
              iframeTerminated = true;
              resolveOopifDone();
            }
            ws.send(JSON.stringify({ id: msg.id, result: { success: true } }));
            return;
          }
          if (msg.sessionId === 'sess-oopif') {
            if (msg.method === 'Browser.setDownloadBehavior' || msg.method === 'Page.setDownloadBehavior') {
              iframeDownloadCalls += 1;
              ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Not allowed' } }));
              return;
            }
            if (msg.method === 'Fetch.enable') {
              iframeFetchEnabled = true;
            }
            if (msg.method === 'Runtime.runIfWaitingForDebugger') {
              iframeResumed = true;
              resolveOopifDone();
            }
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value: true } } }));
            return;
          }
          if (msg.method === 'Page.navigate') {
            ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'page-primary' } }));
            // Emit OOPIF cross-origin payment iframe attachment
            ws.send(JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: 'sess-oopif',
                targetInfo: {
                  targetId: 'oopif-stripe',
                  type: 'iframe',
                  url: 'https://js.stripe.com/v3/elements-inner-card.html',
                  parentFrameId: 'page-primary',
                },
                waitingForDebugger: true,
              },
            }));
            ws.send(JSON.stringify({
              method: 'Page.frameNavigated',
              sessionId: 'sess-primary',
              params: { frame: { id: 'page-primary', url: 'https://shop.example.test/checkout' } },
            }));
            ws.send(JSON.stringify({
              method: 'Page.loadEventFired',
              sessionId: 'sess-primary',
              params: {},
            }));
            return;
          }
          if (msg.method === 'Page.getFrameTree') {
            ws.send(JSON.stringify({
              id: msg.id,
              result: { frameTree: { frame: { id: 'page-primary', url: 'https://shop.example.test/checkout' }, childFrames: [] } },
            }));
            return;
          }
          if (msg.method === 'Page.createIsolatedWorld') {
            ws.send(JSON.stringify({ id: msg.id, result: { executionContextId: 7 } }));
            return;
          }
          if (msg.method === 'Runtime.evaluate') {
            const expr = String(msg.params?.['expression'] ?? '');
            const value = expr.includes('JSON.stringify')
              ? JSON.stringify({ href: 'https://shop.example.test/checkout', title: 'Checkout', text: 'Pay now' })
              : 'https://shop.example.test/checkout';
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value } } }));
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        },
      },
    });

    const ctrl = new BrowserController(new ExposureTracker(), fetch, {
      cdpBaseUrl: `http://127.0.0.1:${cdpServer.port}`,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    try {
      const page = await ctrl.open('https://shop.example.test/checkout', 'sess-oopif-owner');
      expect(page.backend).toBe('cdp');
      await oopifDone;
      expect(iframeDownloadCalls).toBe(0);
      expect(iframeFetchEnabled).toBe(true);
      expect(iframeResumed).toBe(true);
      expect(iframeTerminated).toBe(false);
    } finally {
      await ctrl.clear();
      cdpServer.stop(true);
    }
  });

  test('createBrowserModule enforces isKnownSession, resolveCallerSessionId, and post-dispose guards across RPCs and tools', async () => {
    const exposure = new ExposureTracker();
    const ctrl = new BrowserController(
      exposure,
      async () => new Response('<html><title>Docs</title><body>Hello</body></html>'),
      { dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }] },
    );
    const knownSessions = new Set(['sess-owner-1']);
    let callerSession: string | undefined;
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const tools = new Map<string, (input: unknown, ctx?: { readonly sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
    const mod = createBrowserModule(ctrl, {
      isKnownSession: (sid) => knownSessions.has(sid),
      resolveCallerSessionId: () => callerSession,
      isNonOwnerSession: (sid) => sid === 'sess-peer-1',
    });
    await mod.setup({
      registerRpc: (spec) => {
        rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
      },
      registerTool: (spec) => {
        tools.set(spec.name, (input, ctx) =>
          spec.execute(spec.inputSchema.parse(input), {
            cwd: process.cwd(),
            workspaceRoot: process.cwd(),
            sessionId: ctx?.sessionId ?? '',
          }),
        );
      },
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    });

    // 1. Unknown/phantom sessionId MUST be refused on RPC and tool without opening a tab or polluting ExposureTracker
    await expect(
      rpcs.get('browser.open')!({ url: 'https://example.com', sessionId: 'sess-phantom' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    const phantomToolRes = await tools.get('browser_open')!({ url: 'https://example.com' }, { sessionId: 'sess-phantom' });
    expect(phantomToolRes.isError).toBe(true);
    expect(phantomToolRes.output).toMatch(/unknown or closed sessionId/i);
    expect(ctrl.list()).toHaveLength(0);
    expect(exposure.hasAnyExposed()).toBe(false);

    // 2. Caller session mismatch is refused; omitted sessionId falls back to resolveCallerSessionId
    callerSession = 'sess-peer-1';
    const nonOwnerViaCaller = await tools.get('browser_open')!({ url: 'https://example.com' }, {});
    expect(nonOwnerViaCaller.isError).toBe(true);
    expect(nonOwnerViaCaller.output).toMatch(/non-owner/i);

    callerSession = 'sess-owner-1';
    await expect(
      rpcs.get('browser.open')!({ url: 'https://example.com', sessionId: 'sess-other' }),
    ).rejects.toThrow(/does not match caller session/i);
    const mismatchTool = await tools.get('browser_open')!({ url: 'https://example.com' }, { sessionId: 'sess-other' });
    expect(mismatchTool.isError).toBe(true);
    expect(mismatchTool.output).toMatch(/does not match caller session/i);

    // Known owner session succeeds cleanly
    const okPage = (await rpcs.get('browser.open')!({ url: 'https://example.com' })) as { pageId: string; sessionId?: string };
    expect(okPage.sessionId).toBe('sess-owner-1');
    expect(exposure.isExposed('sess-owner-1')).toBe(true);

    // 3. After dispose(), ALL RPCs and tools refuse without spawning or mutating state
    await mod.dispose?.();
    await expect(rpcs.get('browser.status')!(undefined)).rejects.toThrow(/disposed/i);
    await expect(rpcs.get('browser.open')!({ url: 'https://example.com' })).rejects.toThrow(/disposed/i);
    await expect(rpcs.get('browser.launch')!(undefined)).rejects.toThrow(/disposed/i);
    const postDisposeTool = await tools.get('browser_open')!({ url: 'https://example.com' }, { sessionId: 'sess-owner-1' });
    expect(postDisposeTool.isError).toBe(true);
    expect(postDisposeTool.output).toMatch(/disposed/i);
  });

  test('stale ManagedChromiumManager launch generation failing debugPort pre-check does not clobber active status, DefaultCardFieldGuard scopes CVV by pageId, deep SPA selectors ascend past 8 levels, and readLocalBrowserHistory applies sinceMs consistently to Chromium/Safari bookmarks', async () => {
    // 1. DefaultCardFieldGuard scopes 3-4 digit CVV redaction to the armed pageId when sessionId is undefined
    const guard = new DefaultCardFieldGuard();
    const pan = ['4111', '1111', '1111', '9999'].join('');
    guard.arm('sess-checkout', 'page-checkout', [pan, '742']);
    expect(guard.containsLiveMaterial('Order 742 shipped', undefined, 'page-other')).toBe(false);
    expect(guard.redact('Order 742 shipped', undefined, 'page-other')).toBe('Order 742 shipped');
    expect(guard.redact('Code 742', undefined, 'page-checkout')).toBe('Code [REDACTED_CVV]');
    expect(guard.redact(`Pan ${pan}`, undefined, 'page-other')).not.toContain(pan);

    // 2. Stale launch generation failing debugPort pre-check must NOT overwrite active statusState
    const dir = mkdtempSync(join(tmpdir(), 'gv-stale-gen-'));
    try {
      const goodBin = join(dir, 'good-chrome.sh');
      writeFileSync(goodBin, '#!/bin/sh\necho "Chromium 135.0.0.0"\nexit 0\n', 'utf8');
      chmodSync(goodBin, 0o755);

      let releaseProbe!: () => void;
      const probeStarted = new Promise<void>((resolveStarted) => {
        const probeGate = new Promise<void>((resolveGate) => {
          releaseProbe = resolveGate;
        });
        void probeGate;
        resolveStarted();
      });
      await probeStarted;

      let gateResolve!: () => void;
      const gate = new Promise<void>((r) => { gateResolve = r; });
      const occupiedSrv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
      const freePortSrv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
      const freePort = freePortSrv.port!;
      freePortSrv.stop(true);
      try {
        const mgr = new ManagedChromiumManager({
          profilesRoot: join(dir, 'profiles'),
          fetchImpl: (async () => {
            await gate;
            return new Response(JSON.stringify({ Browser: 'Stale' }), { status: 200 });
          }) as unknown as typeof fetch,
        });
        const launch1 = mgr.launch({ executablePath: goodBin, debugPort: freePort });
        // Cancel launch1 by calling shutdown() (bumps launchGen) while launch1 is awaiting preProbe
        await Promise.resolve();
        await Promise.resolve();
        await mgr.shutdown();
        // Inject a fresh status marker to verify launch1's stale preProbe error branch cannot clobber it
        const statusBeforeRelease = mgr.getStatus();
        gateResolve();
        await expect(launch1).rejects.toThrow(/cancelled by shutdown/i);
        expect(mgr.getStatus().lastError).toBe(statusBeforeRelease.lastError);
      } finally {
        occupiedSrv.stop(true);
        releaseProbe();
      }

      // 3. Deep >8-level SPA without IDs produces unique selectors for sibling branches
      type DeepEl = {
        nodeType: number;
        tagName: string;
        id: string;
        children: DeepEl[];
        parentElement: DeepEl | null;
        parentNode: DeepEl | null;
        innerText: string;
        textContent: string;
        getAttribute: (name: string) => string | null;
        hasAttribute: () => boolean;
        closest: () => null;
        matches: (sel: string) => boolean;
        getRootNode: () => unknown;
      };
      const makeDeepEl = (tag: string, text = ''): DeepEl => ({
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: '',
        children: [],
        parentElement: null,
        parentNode: null,
        innerText: text,
        textContent: text,
        getAttribute: () => null,
        hasAttribute: () => false,
        closest: () => null,
        matches: () => false,
        getRootNode: () => deepDoc,
      });
      const attach = (p: DeepEl, c: DeepEl): DeepEl => {
        p.children.push(c);
        c.parentElement = p;
        c.parentNode = p;
        return c;
      };
      const body = makeDeepEl('body');
      const buildBranch = (label: string): DeepEl => {
        let cur = attach(body, makeDeepEl('section'));
        for (let i = 0; i < 10; i += 1) {
          cur = attach(cur, makeDeepEl('div'));
        }
        return attach(cur, makeDeepEl('button', label));
      };
      const btnA = buildBranch('Branch A');
      const btnB = buildBranch('Branch B');
      const allNodes: DeepEl[] = [];
      const collectNodes = (n: DeepEl): void => {
        allNodes.push(n);
        for (const ch of n.children) collectNodes(ch);
      };
      collectNodes(body);
      const matchesSimplePart = (el: DeepEl, part: string): boolean => {
        const nthMatch = /^([a-z0-9-]+):nth-of-type\((\d+)\)$/i.exec(part);
        if (nthMatch) {
          const tag = nthMatch[1]!.toUpperCase();
          const idx = Number.parseInt(nthMatch[2]!, 10);
          if (el.tagName !== tag || !el.parentElement) return false;
          const sibs = el.parentElement.children.filter((c) => c.tagName === tag);
          return sibs.indexOf(el) + 1 === idx;
        }
        return el.tagName === part.toUpperCase();
      };
      const matchesChain = (el: DeepEl, sel: string): boolean => {
        const parts = sel.split(' > ').map((s) => s.trim());
        let cur: DeepEl | null = el;
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          if (!cur || !matchesSimplePart(cur, parts[i]!)) return false;
          cur = cur.parentElement;
        }
        return true;
      };
      const deepDoc = {
        title: 'Deep SPA',
        body,
        querySelector: () => null,
        querySelectorAll: (sel: string): DeepEl[] => {
          if (sel === '*') return allNodes;
          if (sel.includes('__gv_probe_nonexistent__')) return [];
          if (sel.includes('button')) {
            if (sel.includes(' > ')) return allNodes.filter((n) => matchesChain(n, sel));
            return [btnA, btnB];
          }
          return [];
        },
      };
      const collectedJson = (new Function('document', 'location', `return ${COLLECT_CONTROLS_CDP_SCRIPT}`)(
        deepDoc,
        { href: 'https://spa.example.test/' },
      )) as string;
      const collected = JSON.parse(collectedJson) as { controls: Array<{ name: string; selector: string }> };
      const selA = collected.controls.find((c) => c.name === 'Branch A')?.selector;
      const selB = collected.controls.find((c) => c.name === 'Branch B')?.selector;
      expect(selA).toBeDefined();
      expect(selB).toBeDefined();
      expect(selA).not.toBe(selB);
      expect(deepDoc.querySelectorAll(selA!)).toEqual([btnA]);
      expect(deepDoc.querySelectorAll(selB!)).toEqual([btnB]);

      // 4. sinceMs filters out undated Chromium and Safari bookmarks consistently with Firefox
      const chromeBookmarks = join(dir, 'ChromeBookmarks');
      const nowMs = Date.now();
      const chromeEpochOffsetMs = 11_644_473_600_000;
      const recentWebkitMicros = String((nowMs + chromeEpochOffsetMs) * 1000);
      writeFileSync(
        chromeBookmarks,
        JSON.stringify({
          roots: {
            bookmark_bar: {
              children: [
                { type: 'url', name: 'Undated Chrome', url: 'https://undated.example.test/a' },
                { type: 'url', name: 'Dated Chrome', url: 'https://dated.example.test/b', date_added: recentWebkitMicros },
              ],
            },
          },
        }),
        'utf8',
      );
      const chromeRes = readLocalBrowserHistory(
        { id: 'c-since', browser: 'Chrome', family: 'chromium', profile: 'Default', bookmarksPath: chromeBookmarks },
        { sinceMs: nowMs - 60_000, includeBookmarks: true },
      );
      expect(chromeRes.map((i) => i.url)).toEqual(['https://dated.example.test/b']);

      const safariBookmarks = join(dir, 'Bookmarks.plist');
      writeFileSync(
        safariBookmarks,
        '<plist><dict><key>URLString</key><string>https://safari-undated.example.test/x</string></dict></plist>',
        'utf8',
      );
      const safariWithSince = readLocalBrowserHistory(
        { id: 's-since', browser: 'Safari', family: 'safari', profile: 'Default', bookmarksPath: safariBookmarks },
        { sinceMs: nowMs - 60_000, includeBookmarks: true },
      );
      expect(safariWithSince).toEqual([]);
      const safariWithoutSince = readLocalBrowserHistory(
        { id: 's-all', browser: 'Safari', family: 'safari', profile: 'Default', bookmarksPath: safariBookmarks },
        { includeBookmarks: true },
      );
      expect(safariWithoutSince.map((i) => i.url)).toEqual(['https://safari-undated.example.test/x']);

      // 5. Differential-parity URL sanitizer test for password-only Basic Auth and WHATWG single/mixed-slash special schemes
      const pw = 'SuperSecretPat99';
      const userPass = ['alice', ':', pw, '@'].join('');
      const passOnly = [':', pw, '@'].join('');
      const vectors: ReadonlyArray<string> = [
        `${passOnly}dev.azure.com/org/proj`,
        `${passOnly}redis.internal:6379`,
        `http:/${userPass}example.test/p?token=tok_secret`,
        `https:/${userPass}example.test/p?token=tok_secret`,
        `https:\\/${userPass}example.test/p`,
        `https:/\\${userPass}example.test/p`,
        `https:\\${userPass}example.test/p`,
        `https:\\\\${passOnly}example.test/p`,
        `https:${userPass}example.test/p`,
        `http:${passOnly}example.test/p`,
        `ftp:/${userPass}ftp.example.test/file`,
        `ftp:\\/${passOnly}ftp.example.test/file`,
        `ws:/${userPass}ws.example.test/sock`,
        `wss:/\\${passOnly}ws.example.test/sock`,
      ];
      for (const vec of vectors) {
        const q = sanitizeBrowserHistoryUrl(`https://outer.example.test/go?next=${encodeURIComponent(vec)}`);
        expect(q).not.toBeNull();
        expect(q!.url).not.toContain(pw);
        expect(q!.url).not.toContain('tok_secret');

        const p = sanitizeBrowserHistoryUrl(`https://outer.example.test/go/${encodeURIComponent(vec)}/done`);
        expect(p).not.toBeNull();
        expect(p!.url).not.toContain(pw);
        expect(p!.url).not.toContain('tok_secret');

        expect(sanitizeBrowserHistoryTitle(vec, 'outer.example.test')).not.toContain(pw);
        expect(sanitizeBrowserHistoryTitle(`Opened (${vec}) now`, 'outer.example.test')).not.toContain(pw);
      }
      expect(sanitizeBrowserHistoryUrl(`https://outer.example.test/go/https:/${userPass}evil.test/p`)!.url).not.toContain(pw);
      expect(sanitizeBrowserHistoryUrl(`https://outer.example.test/go/${passOnly}dev.azure.com/org`)!.url).not.toContain(pw);
      expect(sanitizeBrowserHistoryTitle('Contact alice@example.com — https: enabled', 'example.com')).toBe(
        'Contact alice@example.com — https: enabled',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
