import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  BrowserController,
  DefaultCardFieldGuard,
  ManagedChromiumManager,
  readLocalBrowserHistory,
  sanitizeBrowserHistoryTitle,
  sanitizeBrowserHistoryUrl,
} from './index.ts';
import {
  buildControlSnapshot,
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
      value: 'US',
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
      await expect(ctrl.actRef(page.pageId, { ref: 'e3', action: 'select', value: 'CA' })).resolves.toMatchObject({ ok: true });
      expect(selectEl['value']).toBe('CA');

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
      expect(out).toContain('[REDACTED_CARD_FIELD]');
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
});
