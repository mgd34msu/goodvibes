import { describe, expect, test } from 'bun:test';
import { defaultTreeAdapter, parse as parseHtml5, type DefaultTreeAdapterTypes } from 'parse5';
import {
  MAX_SANDBOXED_HTML_BYTES,
  MCP_APPS_OPAQUE_CSP,
  PLUGIN_PANEL_HTML_SANDBOX_CSP,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  buildNavigationRevokeBeaconTag,
  buildSandboxedSrcDocCsp,
  decodeHtmlEntities,
  hardenMcpAppServedHtml,
  hardenSandboxedSrcDocHtml,
  inspectSandboxedHtmlDocument,
  isValidMcpAppNavToken,
  stripDangerousSandboxedHtml,
} from './sandbox-html.ts';

function assertCleanParsedAstBothModes(
  html: string,
  expected: {
    readonly expectedCsp?: string | undefined;
    readonly expectDoctype?: boolean | undefined;
    readonly expectNavToken?: string | undefined;
    readonly expectFirstHeadTag?: string | undefined;
  },
): void {
  for (const scriptingEnabled of [true, false]) {
    const doc = parseHtml5(html, { scriptingEnabled });
    const stack: DefaultTreeAdapterTypes.ParentNode[] = [doc];
    let baseCount = 0;
    let nonCspMetaCount = 0;
    const cspValues: string[] = [];

    while (stack.length > 0) {
      const parent = stack.pop()!;
      for (const child of parent.childNodes) {
        if (!defaultTreeAdapter.isElementNode(child)) continue;
        const tag = child.tagName.toLowerCase();
        if (tag === 'base') {
          baseCount += 1;
        } else if (tag === 'meta') {
          const he = child.attrs.find(
            (a) => decodeHtmlEntities(a.name).replace(/[\u0000-\u0020]/g, '').toLowerCase() === 'http-equiv',
          );
          if (he) {
            const val = decodeHtmlEntities(he.value).trim().toLowerCase();
            if (val === 'content-security-policy') {
              const contentAttr = child.attrs.find((a) => a.name.toLowerCase() === 'content');
              cspValues.push(contentAttr?.value ?? '');
            } else {
              nonCspMetaCount += 1;
            }
          }
        }
        stack.push(child);
        if (tag === 'template' && 'content' in child && child.content) {
          stack.push(child.content);
        }
      }
    }

    expect(baseCount).toBe(0);
    expect(nonCspMetaCount).toBe(0);

    const inspection = inspectSandboxedHtmlDocument(html, { scriptingEnabled });
    expect(inspection.baseElementCount).toBe(0);
    expect(inspection.nonCspHttpEquivMetaCount).toBe(0);

    if (expected.expectedCsp !== undefined) {
      expect(cspValues).toEqual([expected.expectedCsp]);
      expect(inspection.cspMetaValues).toEqual([expected.expectedCsp]);
      expect(inspection.firstHeadChildIsCspMeta).toBe(true);
      expect(inspection.firstHeadChildTag).toBe('meta');
    } else {
      expect(cspValues).toEqual([]);
      expect(inspection.cspMetaValues).toEqual([]);
    }

    if (expected.expectDoctype !== undefined) {
      expect(inspection.hasDoctype).toBe(expected.expectDoctype);
    }

    if (expected.expectFirstHeadTag !== undefined) {
      expect(inspection.firstHeadChildTag).toBe(expected.expectFirstHeadTag);
    }

    if (expected.expectNavToken !== undefined) {
      if (expected.expectedCsp !== undefined) {
        expect(inspection.secondHeadChildTag).toBe('script');
        expect(inspection.secondHeadChildText).toContain(expected.expectNavToken);
        expect(inspection.secondHeadChildText).toContain('HTMLDocument.prototype');
        expect(inspection.secondHeadChildText).toContain('c.port1.postMessage.bind(c.port1)');
      } else {
        expect(inspection.firstHeadChildTag).toBe('script');
      }
    }
  }
}

describe('shared WHATWG HTML5 sandbox-html hardening', () => {
  test('authoritative HTTP CSP headers enforce opaque isolation, forms, frames, and base-uri', () => {
    expect(MCP_APPS_OPAQUE_CSP).toContain('sandbox allow-scripts');
    expect(MCP_APPS_OPAQUE_CSP).toContain("default-src 'none'");
    expect(MCP_APPS_OPAQUE_CSP).toContain("script-src 'unsafe-inline'");
    expect(MCP_APPS_OPAQUE_CSP).toContain("style-src 'unsafe-inline'");
    expect(MCP_APPS_OPAQUE_CSP).toContain('img-src data:');
    expect(MCP_APPS_OPAQUE_CSP).toContain("connect-src 'none'");
    expect(MCP_APPS_OPAQUE_CSP).toContain("frame-src 'none'");
    expect(MCP_APPS_OPAQUE_CSP).toContain("form-action 'none'");
    expect(MCP_APPS_OPAQUE_CSP).toContain("base-uri 'none'");
    expect(MCP_APPS_OPAQUE_CSP).toContain(
      "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost",
    );
    expect(MCP_APPS_OPAQUE_CSP).not.toContain('allow-same-origin');
    expect(MCP_APPS_OPAQUE_CSP).not.toContain('allow-top-navigation');

    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain('sandbox allow-scripts allow-forms');
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("default-src 'none'");
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("frame-src 'none'");
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("form-action 'none'");
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain("base-uri 'none'");
    expect(PLUGIN_PANEL_HTML_SANDBOX_CSP).toContain(
      "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://tauri.localhost https://tauri.localhost tauri://localhost",
    );
  });

  test('preserves valid DOCTYPE at byte 0, strips malformed DOCTYPE, and places CSP + bootstrap first in <head>', () => {
    const csp = buildSandboxedSrcDocCsp();
    const token = ['01234567', '89abcdef'].join('').repeat(4);

    // BOM + DOCTYPE -> Standards Mode preserved at byte 0
    const res1 = hardenSandboxedSrcDocHtml('\uFEFF<!DOCTYPE html><html><head><title>App</title></head><body>Hi</body></html>', {
      navigationRevokeToken: token,
    });
    expect(res1.startsWith('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(res1.startsWith('\uFEFF')).toBe(false);
    assertCleanParsedAstBothModes(res1, { expectedCsp: csp, expectDoctype: true, expectNavToken: token });

    // Leading whitespace + lowercase doctype
    const res2 = hardenSandboxedSrcDocHtml('\n  <!doctype html><body>Hi</body>');
    expect(res2.startsWith('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    assertCleanParsedAstBothModes(res2, { expectedCsp: csp, expectDoctype: true });

    // Malformed DOCTYPE with embedded <script> stripped cleanly
    const res3 = hardenSandboxedSrcDocHtml('<!DOCTYPE html<script>evil()</script>');
    expect(res3.startsWith('<html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(res3.toLowerCase()).not.toContain('<!doctype');
    assertCleanParsedAstBothModes(res3, { expectedCsp: csp, expectDoctype: false });

    // Server-side hardenMcpAppServedHtml preserves DOCTYPE at byte 0 and prepends bootstrap script inside <head>
    expect(isValidMcpAppNavToken(token)).toBe(true);
    expect(isValidMcpAppNavToken('short')).toBe(false);
    expect(isValidMcpAppNavToken('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(false);
    const served = hardenMcpAppServedHtml('<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><title>T</title></head><body>OK</body></html>', token);
    expect(served.startsWith('<!DOCTYPE html><html><head><script>')).toBe(true);
    expect(served).not.toContain('evil.example');
    assertCleanParsedAstBothModes(served, { expectDoctype: true, expectNavToken: token, expectFirstHeadTag: 'script' });

    // stripDangerousSandboxedHtml preserves DOCTYPE and strips forbidden elements with zero injected CSP/script
    const stripped = stripDangerousSandboxedHtml('<!DOCTYPE html><base href="https://evil.example"><meta http-equiv="refresh" content="0;url=https://evil.example"><p>OK</p>');
    expect(stripped.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(stripped).toContain('<p>OK</p>');
    expect(stripped).not.toContain('evil.example');
    assertCleanParsedAstBothModes(stripped, { expectDoctype: true });
  });

  test('eliminates all HTML5 §13.2.6 insertion-mode differential bypasses (select, select-in-table, frameset, noscript)', () => {
    const rawtextAndRcdataInSelect = ['style', 'iframe', 'title', 'xmp', 'noembed', 'noframes', 'noscript'] as const;
    const selectInTableBreakers = ['td', 'tr', 'th', 'tbody', 'thead', 'tfoot', 'caption', 'table'] as const;

    const payloads: string[] = [];

    // Bypass A: `in select` ignores RAWTEXT/RCDATA elements (script, comment, and <base> variants)
    for (const tag of rawtextAndRcdataInSelect) {
      payloads.push(
        `<select><${tag}></select><a title="</${tag}><script>"><meta http-equiv="refresh" content="0;url=https://evil.example/${tag}-script"></script>`,
        `<select><${tag}></select><a title="</${tag}><!--"><meta http-equiv="refresh" content="0;url=https://evil.example/${tag}-comment">-->`,
        `<select><${tag}></select><a title="</${tag}><script>"><base href="https://evil.example/${tag}-base"></script>`,
      );
    }

    // Bypass B: `in select in table` start tags close `<select>` and allow foreign `<svg><script>`
    for (const tableTag of selectInTableBreakers) {
      payloads.push(
        `<table><select><${tableTag}><svg><script><meta http-equiv="refresh" content="0;url=https://evil.example/sit-${tableTag}"></script></svg>`,
        `<table><select><${tableTag}><svg><script><base href="https://evil.example/sit-base-${tableTag}"></script></svg>`,
      );
    }

    // Bypass C: `<p><frameset>` with `frameset-ok = not ok`
    payloads.push(
      '<p><frameset><svg><script><meta http-equiv="refresh" content="0;url=https://evil.example/frameset-meta"></script></svg>',
      '<p><frameset><svg><script><base href="https://evil.example/frameset-base"></script></svg>',
    );

    // Bypass D: `<noscript>` with scripting disabled AND enabled + cross-mode mXSS payloads
    payloads.push(
      '<noscript><a title="</noscript><script>"><meta http-equiv="refresh" content="0;url=https://evil.example/ns-script"></script>',
      '<noscript><a title="</noscript><!--"><meta http-equiv="refresh" content="0;url=https://evil.example/ns-comment">-->',
      '<noscript><a title="</noscript><meta http-equiv=refresh content=0;url=https://evil.example/ns-mxss-head>"></noscript>',
      '<body><noscript><a title="</noscript><meta http-equiv=refresh content=0;url=https://evil.example/ns-mxss-body>"></noscript></body>',
      '<body><noscript><p title="</noscript><base href=https://evil.example/ns-mxss-base>"></p></noscript></body>',
    );

    for (const payload of payloads) {
      for (const allowInlineScripts of [true, false]) {
        const expectedCsp = buildSandboxedSrcDocCsp({ allowInlineScripts });
        const out = hardenSandboxedSrcDocHtml(payload, { allowInlineScripts });
        assertCleanParsedAstBothModes(out, { expectedCsp });
      }
      const directOut = stripDangerousSandboxedHtml(payload);
      assertCleanParsedAstBothModes(directOut, {});
    }
  });

  test('eliminates single-, double-, and triple-encoded <noscript> entity mXSS across all 3 entrypoints and both scripting modes', () => {
    const token = ['01234567', '89abcdef'].join('').repeat(4);
    const encodedTagVariants: readonly string[] = [
      // Single-encoded (no breakout and with </noscript> breakout)
      '&lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-1-meta"&gt;',
      '&lt;/noscript&gt;&lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-1-meta-brk"&gt;',
      '&lt;base href="https://evil.example/ns-1-base"&gt;',
      '&lt;/noscript&gt;&lt;base href="https://evil.example/ns-1-base-brk"&gt;',
      // Double-encoded (no breakout and with </noscript> breakout)
      '&amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-2-meta"&amp;gt;',
      '&amp;lt;/noscript&amp;gt;&amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-2-meta-brk"&amp;gt;',
      '&amp;lt;base href="https://evil.example/ns-2-base"&amp;gt;',
      '&amp;lt;/noscript&amp;gt;&amp;lt;base href="https://evil.example/ns-2-base-brk"&amp;gt;',
      // Triple-encoded (no breakout and with </noscript> breakout)
      '&amp;amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-3-meta"&amp;amp;gt;',
      '&amp;amp;lt;/noscript&amp;amp;gt;&amp;amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/ns-3-meta-brk"&amp;amp;gt;',
      '&amp;amp;lt;base href="https://evil.example/ns-3-base"&amp;amp;gt;',
      '&amp;amp;lt;/noscript&amp;amp;gt;&amp;amp;lt;base href="https://evil.example/ns-3-base-brk"&amp;amp;gt;',
    ];

    const containers: ReadonlyArray<(inner: string) => string> = [
      (inner) => `<body><noscript>${inner}</noscript></body>`,
      (inner) => `<svg><foreignObject><noscript>${inner}</noscript></foreignObject></svg>`,
      (inner) => `<template><noscript>${inner}</noscript></template>`,
    ];

    for (const variant of encodedTagVariants) {
      for (const wrap of containers) {
        const payload = wrap(variant);
        for (const allowInlineScripts of [true, false]) {
          const expectedCsp = buildSandboxedSrcDocCsp({ allowInlineScripts });
          const srcDocOut = hardenSandboxedSrcDocHtml(payload, {
            allowInlineScripts,
            ...(allowInlineScripts ? { navigationRevokeToken: token } : {}),
          });
          assertCleanParsedAstBothModes(srcDocOut, {
            expectedCsp,
            ...(allowInlineScripts ? { expectNavToken: token } : {}),
          });
        }

        const servedOut = hardenMcpAppServedHtml(payload, token);
        assertCleanParsedAstBothModes(servedOut, {
          expectNavToken: token,
          expectFirstHeadTag: 'script',
        });

        const strippedOut = stripDangerousSandboxedHtml(payload);
        assertCleanParsedAstBothModes(strippedOut, {});
      }
    }
  });

  test('eliminates all HTML5 quote-desync attribute tokenization payloads', () => {
    const quoteDesyncPayloads: readonly string[] = [
      '<meta x=a" y=">" http-equiv="refresh" content="0;url=https://evil.example/qd1">',
      '<meta a" b=">" http-equiv="refresh" content="0;url=https://evil.example/qd2">',
      '<meta =" http-equiv="refresh" content="0;url=https://evil.example/qd3">',
      "<meta =' http-equiv='refresh' content='0;url=https://evil.example/qd4'>",
      '<meta /=" http-equiv="refresh" content="0;url=https://evil.example/qd5">',
      '<base x=a" y=">" href="https://evil.example/qd6">',
      '<base a" b=">" href="https://evil.example/qd7">',
      '<meta x=a" y=">" http&#x2d;equiv="refresh" content="0;url=https://evil.example/qd8">',
      '<meta x=a" y=">" http&hyphen;equiv="Content-Security-Policy" content="default-src *">',
    ];

    const expectedCsp = buildSandboxedSrcDocCsp();
    for (const payload of quoteDesyncPayloads) {
      const srcDocOut = hardenSandboxedSrcDocHtml(payload);
      expect(srcDocOut).not.toContain('evil.example');
      assertCleanParsedAstBothModes(srcDocOut, { expectedCsp });

      const directOut = stripDangerousSandboxedHtml(payload);
      expect(directOut).not.toContain('evil.example');
      assertCleanParsedAstBothModes(directOut, {});
    }
  });

  test('strips forbidden elements inside <template>, nested <template>, foreign integration points, CDATA, and classic mXSS', () => {
    const payloads: readonly string[] = [
      '<template><meta http-equiv="refresh" content="0;url=https://evil.example/t1"><base href="https://evil.example/t2"></template>',
      '<template><template><meta http-equiv="refresh" content="0;url=https://evil.example/t3"><base href="https://evil.example/t4"></template></template>',
      '<template><noscript><meta http-equiv="refresh" content="0;url=https://evil.example/t5"></noscript></template>',
      '<svg><desc><span></desc><style><meta http-equiv="refresh" content="0;url=https://evil.example/svg-desc"></style></svg>',
      '<svg><foreignObject><span></foreignObject><style><meta http-equiv="refresh" content="0;url=https://evil.example/svg-fo"></style></svg>',
      '<math><mtext><span></mtext><style><meta http-equiv="refresh" content="0;url=https://evil.example/math-mtext"></style></math>',
      '<math><annotation-xml encoding="text/html"><span></annotation-xml><style><meta http-equiv="refresh" content="0;url=https://evil.example/math-ann1"></style></math>',
      '<math><annotation-xml encoding="application/xhtml+xml"><span></annotation-xml><style><base href="https://evil.example/math-ann2"></style></math>',
      '<svg><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.example/cdata-svg">]]></svg>',
      '<math><![CDATA[><base href="https://evil.example/cdata-math">]]></math>',
      '<![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.example/cdata-html">]]>',
      '<svg><style><![CDATA[</style><meta http-equiv="refresh" content="0;url=https://evil.example/cdata-style">]]></style></svg>',
      '<form><math><mtext></form><form><mglyph><style></math><meta http-equiv="refresh" content="0;url=https://evil.example/mxss1">',
      '<math><mtext><table><mglyph><style><!--</style><img title="--><meta http-equiv=refresh content=0;url=https://evil.example/mxss2>">',
    ];

    for (const payload of payloads) {
      for (const allowInlineScripts of [true, false]) {
        const expectedCsp = buildSandboxedSrcDocCsp({ allowInlineScripts });
        const out = hardenSandboxedSrcDocHtml(payload, { allowInlineScripts });
        assertCleanParsedAstBothModes(out, { expectedCsp });
      }
    }
  });

  test('handles 5,000 deeply nested <div> elements iteratively without RangeError and enforces 2 MiB safety cap', () => {
    const deep = `${'<div>'.repeat(5000)}<meta http-equiv="refresh" content="0;url=https://evil.example/deep"><base href="https://evil.example/deep-base">${'</div>'.repeat(5000)}`;
    const out = hardenSandboxedSrcDocHtml(deep);
    expect(out).not.toContain('evil.example');
    assertCleanParsedAstBothModes(out, { expectedCsp: buildSandboxedSrcDocCsp() });

    expect(() => hardenSandboxedSrcDocHtml('a'.repeat(MAX_SANDBOXED_HTML_BYTES + 1))).toThrow(
      SandboxedHtmlTooLargeError,
    );
    expect(() => hardenSandboxedSrcDocHtml('€'.repeat(700_000))).toThrow(
      SandboxedHtmlTooLargeError,
    );
    expect(() => stripDangerousSandboxedHtml('a'.repeat(MAX_SANDBOXED_HTML_BYTES + 1))).toThrow(
      SandboxedHtmlTooLargeError,
    );
    expect(() => buildNavigationRevokeBeaconTag('bad token!</script>')).toThrow(
      SandboxedHtmlHardeningError,
    );
  });

  test('a style sheet comes before the styles of the page, cannot end its element and does not count towards the size', () => {
    const font = 'QUJD'.repeat(MAX_SANDBOXED_HTML_BYTES / 4);
    const styleSheet = `@font-face{font-family:x;src:url("data:font/woff2;base64,${font}")}.a::after{content:"</STYLE><base href='https://evil.example/'><script>1</script>"}`;
    const page = '<!-- <head> --><html lang="<head>"><head><style>.a{color:red}</style></head><body><p class="a">Hello</p></body></html>';
    const token = ['01234567', '89abcdef'].join('').repeat(4);
    for (const [out, before] of [
      [stripDangerousSandboxedHtml(page, { styleSheet }), 0],
      [hardenSandboxedSrcDocHtml(page, { styleSheet }), 1],
      [hardenSandboxedSrcDocHtml(page, { styleSheet, navigationRevokeToken: token }), 2],
    ] as const) {
      const html = parseHtml5(out).childNodes.find((node) => node.nodeName === 'html') as DefaultTreeAdapterTypes.Element;
      const head = html.childNodes.find((node) => node.nodeName === 'head') as DefaultTreeAdapterTypes.Element;
      expect(head.childNodes.map((node) => node.nodeName)).toEqual([...['meta', 'script'].slice(0, before), 'style', 'style']);
      const [sheet] = (head.childNodes[before] as DefaultTreeAdapterTypes.Element).childNodes as DefaultTreeAdapterTypes.TextNode[];
      expect(sheet?.value).toBe(styleSheet.replace('</STYLE>', '<\\/STYLE>'));
      expect(inspectSandboxedHtmlDocument(out)).toMatchObject({ baseElementCount: 0, nonCspHttpEquivMetaCount: 0 });
    }
  });

  test('byte-0 bootstrap locks Document.prototype, HTMLDocument.prototype, document, and pre-binds c.port1.postMessage', async () => {
    const token = ['01234567', '89abcdef'].join('').repeat(4);
    const scriptTag = buildNavigationRevokeBeaconTag(token);
    const scriptBody = scriptTag.replace(/^<script>/, '').replace(/<\/script>$/, '');

    const parentPosts: Array<{ readonly data: unknown; readonly targetOrigin: string; readonly transfer: readonly unknown[] }> = [];
    const winListeners = new Map<string, Array<() => void>>();

    class FakeBaseDocument {
      open(): void { winListeners.clear(); }
      write(): void {}
      writeln(): void {}
    }
    class FakeHtmlDocument extends FakeBaseDocument {
      override open(): void { winListeners.clear(); }
      override write(): void {}
      override writeln(): void {}
    }
    const fakeDoc = new FakeHtmlDocument();
    const fakeWin = {
      parent: {
        postMessage(data: unknown, targetOrigin: string, transfer: readonly unknown[] = []): void {
          parentPosts.push({ data, targetOrigin, transfer });
        },
      },
      addEventListener(type: string, fn: () => void): void {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
    };

    const runner = new Function('window', 'document', 'Document', 'HTMLDocument', scriptBody);
    runner(fakeWin, fakeDoc, FakeBaseDocument, FakeHtmlDocument);

    // 1. All three targets (`Document.prototype`, `HTMLDocument.prototype`, `document`) locked non-writable & non-configurable
    for (const target of [FakeBaseDocument.prototype, FakeHtmlDocument.prototype, fakeDoc]) {
      for (const fnName of ['open', 'write', 'writeln'] as const) {
        const desc = Object.getOwnPropertyDescriptor(target, fnName);
        expect(desc?.writable).toBe(false);
        expect(desc?.configurable).toBe(false);
      }
    }
    for (const fnName of ['open', 'write', 'writeln'] as const) {
      let thrown: unknown = null;
      try {
        fakeDoc[fnName]();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DOMException);
      expect((thrown as DOMException).name).toBe('SecurityError');
    }

    // 2. Tampering MessagePort.prototype.postMessage AFTER byte-0 bootstrap cannot break the pre-bound port1.postMessage
    const portPost = parentPosts.find((p) => {
      const d = p.data as Record<string, unknown>;
      return d['__gvMcpAlivePort'] === token;
    });
    expect(portPost).toBeDefined();
    const transferredPort = portPost!.transfer[0] as MessagePort;
    const origProtoPostMessage = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = () => {
      throw new Error('tampered prototype postMessage should not be invoked by pre-bound port1');
    };
    try {
      const pongNonce = await new Promise<string>((resolve) => {
        transferredPort.onmessage = (ev: MessageEvent) => {
          const d: unknown = ev.data;
          if (d && typeof d === 'object' && '__gvMcpAlivePong' in d) {
            resolve(String((d as { readonly __gvMcpAlivePong?: unknown }).__gvMcpAlivePong));
          }
        };
        transferredPort.start();
        origProtoPostMessage.call(transferredPort, { __gvMcpAlivePing: 'bound-port-nonce-42' });
      });
      expect(pongNonce).toBe('bound-port-nonce-42');
    } finally {
      MessagePort.prototype.postMessage = origProtoPostMessage;
      transferredPort.close();
    }

    // 3. pagehide beacon posts frozen unloading payload once
    for (const fn of winListeners.get('pagehide') ?? []) fn();
    for (const fn of winListeners.get('beforeunload') ?? []) fn();
    const unloadingPosts = parentPosts.filter((p) => {
      const d = p.data as Record<string, unknown>;
      return d['__gvMcpFrameUnloading'] === token;
    });
    expect(unloadingPosts).toHaveLength(1);
  });
});
