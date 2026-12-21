import { describe, expect, test } from 'bun:test';
import {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  buildNavigationRevokeBeaconTag,
  buildSandboxedSrcDocCsp,
  decodeHtmlEntities,
  hardenSandboxedSrcDocHtml,
  inspectSandboxedHtmlDocument,
  stripDangerousSandboxedHtml,
} from './sandbox-html-csp.ts';

function assertCleanBothModes(
  html: string,
  expectedCsp: string,
  opts?: { readonly expectDoctype?: boolean | undefined; readonly expectNavToken?: string | undefined },
): void {
  for (const scriptingEnabled of [true, false]) {
    const info = inspectSandboxedHtmlDocument(html, { scriptingEnabled });
    expect(info.baseElementCount).toBe(0);
    expect(info.nonCspHttpEquivMetaCount).toBe(0);
    expect(info.cspMetaValues).toEqual([expectedCsp]);
    expect(info.firstHeadChildIsCspMeta).toBe(true);
    expect(info.firstHeadChildTag).toBe('meta');
    if (opts?.expectDoctype !== undefined) {
      expect(info.hasDoctype).toBe(opts.expectDoctype);
    }
    if (opts?.expectNavToken !== undefined) {
      expect(info.secondHeadChildTag).toBe('script');
      expect(info.secondHeadChildText).toContain(opts.expectNavToken);
    }
  }
}

describe('sandbox-html-csp', () => {
  test('preserves valid DOCTYPE at byte 0, strips malformed DOCTYPE, and places authoritative CSP first in <head>', () => {
    const csp = buildSandboxedSrcDocCsp();
    const expectedTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

    // BOM + strict leading DOCTYPE
    const withBomAndDoctype = '\uFEFF<!DOCTYPE html><html><head><title>App</title></head><body>Hi</body></html>';
    const res1 = hardenSandboxedSrcDocHtml(withBomAndDoctype);
    expect(res1.startsWith(`<!DOCTYPE html><html><head>${expectedTag}`)).toBe(true);
    expect(res1.startsWith('\uFEFF')).toBe(false);
    assertCleanBothModes(res1, csp, { expectDoctype: true });

    // Leading whitespace + DOCTYPE
    const withWsAndDoctype = '\n  <!doctype html><body>Hi</body>';
    const res2 = hardenSandboxedSrcDocHtml(withWsAndDoctype);
    expect(res2.startsWith(`<!DOCTYPE html><html><head>${expectedTag}`)).toBe(true);
    assertCleanBothModes(res2, csp, { expectDoctype: true });

    // Unclosed DOCTYPE still places CSP first in <head>
    const unclosedDoctype = '<!DOCTYPE html\nno closing bracket';
    const res3 = hardenSandboxedSrcDocHtml(unclosedDoctype);
    expect(res3).toContain(`<head>${expectedTag}`);
    assertCleanBothModes(res3, csp);

    // Malformed DOCTYPE with embedded `<script>` is stripped cleanly
    const malformedDoctype = '<!DOCTYPE html<script>evil()</script>';
    const res3b = hardenSandboxedSrcDocHtml(malformedDoctype);
    expect(res3b.startsWith(`<html><head>${expectedTag}`)).toBe(true);
    expect(res3b.toLowerCase()).not.toContain('<!doctype');
    assertCleanBothModes(res3b, csp, { expectDoctype: false });

    // Leading comment before DOCTYPE does NOT fool <head> insertion
    const leadingComment = '<!-- leading --><!DOCTYPE html><html><head></head><body>Hi</body></html>';
    const res4 = hardenSandboxedSrcDocHtml(leadingComment);
    expect(res4).toContain(`<html><head>${expectedTag}</head>`);
    assertCleanBothModes(res4, csp, { expectDoctype: true });

    const leadingHtml = '<html><head><title>T</title></head><body>B</body></html>';
    const res5 = hardenSandboxedSrcDocHtml(leadingHtml);
    expect(res5.startsWith(`<html><head>${expectedTag}<title>T</title>`)).toBe(true);
    assertCleanBothModes(res5, csp, { expectDoctype: false });
  });

  test('is immune to HTML5 abrupt comment and comment-end-bang tokenizer differentials', () => {
    const csp = buildSandboxedSrcDocCsp();
    const cases: readonly string[] = [
      '<!--><meta http-equiv="refresh" content="0;url=https://attacker.test/"><p>ok</p>',
      '<!---><meta http-equiv="refresh" content="0;url=https://attacker.test/"><p>ok</p>',
      '<!-- --!><meta http-equiv="refresh" content="0;url=https://attacker.test/"><base href="https://attacker.test/"><p>ok</p>',
      '<!--><base href="https://attacker.test/"><script>1</script>',
      '<!---><base href="https://attacker.test/">',
      '<!-- foo --!><meta http-equiv="Content-Security-Policy" content="default-src *">',
    ];

    for (const input of cases) {
      const out = hardenSandboxedSrcDocHtml(input);
      assertCleanBothModes(out, csp);
      expect(out).not.toContain('https://attacker.test');
      expect(out.toLowerCase()).not.toContain('refresh');
      expect(out.toLowerCase()).not.toContain('<base');
      expect(out).not.toContain('default-src *');
    }
  });

  test('is immune to unquoted attribute values & quote-desync payloads (HTML5 §13.2.5.33 / §13.2.5.38)', () => {
    const csp = buildSandboxedSrcDocCsp();
    const cases: readonly string[] = [
      '<html x=a"><meta http-equiv="refresh" content="0;url=https://attacker.test/"><p>ok</p>',
      '<head x=a"><meta http-equiv="refresh" content="0;url=https://attacker.test/"><p>ok</p>',
      '<base x=a" href="https://attacker.test/"><p>ok</p>',
      '<base x=a\' href=\'https://attacker.test/\'><p>ok</p>',
      '</base x=a"><p>ok</p>',
      '<meta x=a" http-equiv=refresh content="0;url=https://attacker.test/"><p>ok</p>',
      '<meta x=a\' http-equiv="Content-Security-Policy" content="default-src *"><p>ok</p>',
      '<meta/http-equiv=refresh content="0;url=https://attacker.test/">',
      '<meta a="1"http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<meta x=a" y=">" http-equiv="refresh" content="0;url=https://attacker.test/qd1">',
      '<meta a" b=">" http-equiv="refresh" content="0;url=https://attacker.test/qd2">',
      '<meta =" http-equiv="refresh" content="0;url=https://attacker.test/qd3">',
      "<meta =' http-equiv='refresh' content='0;url=https://attacker.test/qd4'>",
      '<meta /=" http-equiv="refresh" content="0;url=https://attacker.test/qd5">',
    ];

    for (const input of cases) {
      const out = hardenSandboxedSrcDocHtml(input);
      assertCleanBothModes(out, csp);
      expect(out).not.toContain('https://attacker.test');
      expect(out.toLowerCase()).not.toContain('<base');
      expect(out.toLowerCase()).not.toContain('</base');
      expect(out.toLowerCase()).not.toContain('refresh');
      expect(out).not.toContain('default-src *');
      if (input.includes('<p>ok</p>')) {
        expect(out).toContain('<p>ok</p>');
      }
    }
  });

  test('strips ALL <meta http-equiv=...> directives including entity-encoded names and values, while preserving benign <meta>', () => {
    expect(decodeHtmlEntities('&#x72;efresh')).toBe('refresh');
    expect(decodeHtmlEntities('&#x43;ontent-Security-Policy')).toBe('Content-Security-Policy');
    expect(decodeHtmlEntities('http&#x2d;equiv')).toBe('http-equiv');
    expect(decodeHtmlEntities('http&hyphen;equiv')).toBe('http-equiv');

    const csp = buildSandboxedSrcDocCsp();
    const hostile = [
      '<!DOCTYPE html>',
      '<html><head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta name="description" content="mentions http-equiv=refresh safely">',
      '<meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<meta http-equiv="&#x72;efresh" content="0;url=https://attacker.test/hex">',
      '<meta http-equiv="&#114;efresh" content="0;url=https://attacker.test/dec">',
      '<meta http-equiv="&#x43;ontent-Security-Policy" content="default-src *">',
      '<meta http-equiv="content-security-policy-report-only" content="connect-src *">',
      '<meta http-equiv="set-cookie" content="session=hijacked">',
      '<meta http-equiv="location" content="https://attacker.test/loc">',
      '<meta http&#x2d;equiv="refresh" content="0;url=https://attacker.test/attr-hex">',
      '<meta http&hyphen;equiv="refresh" content="0;url=https://attacker.test/attr-named">',
      '<base href="https://attacker.test/base/"></base>',
      '</head><body><p>Clean Body</p></body></html>',
    ].join('\n');

    const out = hardenSandboxedSrcDocHtml(hostile);
    expect(out.startsWith('<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'')).toBe(true);
    assertCleanBothModes(out, csp, { expectDoctype: true });

    // Benign meta tags preserved
    expect(out).toContain('<meta charset="utf-8">');
    expect(out).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(out).toContain('<meta name="description" content="mentions http-equiv=refresh safely">');
    expect(out).toContain('<p>Clean Body</p>');

    // All hostile <meta http-equiv> and <base> tags stripped
    expect(out).not.toContain('https://attacker.test');
    expect(out).not.toContain('default-src *');
    expect(out).not.toContain('connect-src *');
    expect(out).not.toContain('set-cookie');
    expect(out).not.toContain('session=hijacked');
    expect(out.toLowerCase()).not.toContain('<base');
    expect(out.toLowerCase()).not.toContain('</base');
  });

  test('eliminates all four HTML5 §13.2.6 insertion-mode differential bypass classes across both scripting modes', () => {
    const rawtextInSelect = ['style', 'iframe', 'title', 'xmp', 'noembed', 'noframes', 'noscript'] as const;
    const tableBreakers = ['td', 'tr', 'th', 'tbody', 'thead', 'tfoot', 'caption', 'table'] as const;

    const bypasses: string[] = [];

    // Bypass A: `in select` ignores RAWTEXT/RCDATA elements
    for (const tag of rawtextInSelect) {
      bypasses.push(
        `<select><${tag}></select><a title="</${tag}><script>"><meta http-equiv="refresh" content="0;url=https://evil.example/a-${tag}-s"></script>`,
        `<select><${tag}></select><a title="</${tag}><!--"><meta http-equiv="refresh" content="0;url=https://evil.example/a-${tag}-c">-->`,
        `<select><${tag}></select><a title="</${tag}><script>"><base href="https://evil.example/a-${tag}-b"></script>`,
      );
    }

    // Bypass B: `in select in table` table start tags close `<select>`
    for (const t of tableBreakers) {
      bypasses.push(
        `<table><select><${t}><svg><script><meta http-equiv="refresh" content="0;url=https://evil.example/b-${t}"></script></svg>`,
      );
    }

    // Bypass C: `<p><frameset>` (`frameset-ok = not ok`)
    bypasses.push(
      '<p><frameset><svg><script><meta http-equiv="refresh" content="0;url=https://evil.example/c-meta"></script></svg>',
      '<p><frameset><svg><script><base href="https://evil.example/c-base"></script></svg>',
    );

    // Bypass D: `<noscript>` with `allowInlineScripts: false` and `true` + cross-mode mXSS
    bypasses.push(
      '<noscript><a title="</noscript><script>"><meta http-equiv="refresh" content="0;url=https://evil.example/d-s"></script>',
      '<noscript><a title="</noscript><!--"><meta http-equiv="refresh" content="0;url=https://evil.example/d-c">-->',
      '<noscript><a title="</noscript><meta http-equiv=refresh content=0;url=https://evil.example/d-mxss>"></noscript>',
      '<body><noscript><a title="</noscript><meta http-equiv=refresh content=0;url=https://evil.example/d-mxss-body>"></noscript></body>',
    );

    for (const payload of bypasses) {
      for (const allowInlineScripts of [true, false]) {
        const expectedCsp = buildSandboxedSrcDocCsp({ allowInlineScripts });
        const out = hardenSandboxedSrcDocHtml(payload, { allowInlineScripts });
        assertCleanBothModes(out, expectedCsp);
      }
    }

    // Single-, double-, and triple-encoded <noscript> entity mXSS payloads across body, svg foreignObject, and template
    const noscriptEntityVariants: readonly string[] = [
      '&lt;meta http-equiv="refresh" content="0;url=https://evil.example/e1-meta"&gt;',
      '&lt;/noscript&gt;&lt;meta http-equiv="refresh" content="0;url=https://evil.example/e1-meta-brk"&gt;',
      '&lt;/noscript&gt;&lt;base href="https://evil.example/e1-base-brk"&gt;',
      '&amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/e2-meta"&amp;gt;',
      '&amp;lt;/noscript&amp;gt;&amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/e2-meta-brk"&amp;gt;',
      '&amp;lt;/noscript&amp;gt;&amp;lt;base href="https://evil.example/e2-base-brk"&amp;gt;',
      '&amp;amp;lt;/noscript&amp;amp;gt;&amp;amp;lt;meta http-equiv="refresh" content="0;url=https://evil.example/e3-meta-brk"&amp;amp;gt;',
      '&amp;amp;lt;/noscript&amp;amp;gt;&amp;amp;lt;base href="https://evil.example/e3-base-brk"&amp;amp;gt;',
    ];
    for (const variant of noscriptEntityVariants) {
      const wrapped = [
        `<body><noscript>${variant}</noscript></body>`,
        `<svg><foreignObject><noscript>${variant}</noscript></foreignObject></svg>`,
        `<template><noscript>${variant}</noscript></template>`,
      ];
      for (const payload of wrapped) {
        for (const allowInlineScripts of [true, false]) {
          const expectedCsp = buildSandboxedSrcDocCsp({ allowInlineScripts });
          const out = hardenSandboxedSrcDocHtml(payload, { allowInlineScripts });
          assertCleanBothModes(out, expectedCsp);
        }
        const stripped = stripDangerousSandboxedHtml(payload);
        for (const scriptingEnabled of [true, false]) {
          const info = inspectSandboxedHtmlDocument(stripped, { scriptingEnabled });
          expect(info.baseElementCount).toBe(0);
          expect(info.nonCspHttpEquivMetaCount).toBe(0);
        }
      }
    }
  });

  test('handles raw-text, RCDATA, script-data, noscript, foreign content, template, CDATA, and deep nesting cleanly', () => {
    const csp = buildSandboxedSrcDocCsp();
    const buildLayeredForeignPayload = (layers: number): string => {
      const tags = ['style', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea', 'title', 'script'];
      let prefix = '';
      let suffix = '';
      for (let k = 0; k < layers; k += 1) {
        const tag = tags[k % tags.length]!;
        prefix += `<svg><meta http-equiv="x"><${tag}>`;
        suffix = `</${tag}></svg>${suffix}`;
      }
      return `${prefix}<meta http-equiv="refresh" content="0;url=https://evil.com">${suffix}`;
    };

    const vectors: readonly string[] = [
      '<script>const s = "<meta x=\\"";</script><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<script><!--><script>1</script><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<style>/* <meta x=" */</style><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<textarea><meta x="</textarea><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<title><meta x="</title><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<xmp>"</xmp><base href="https://evil.com/">',
      '<noscript>"</noscript><meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<noscript><meta http-equiv="refresh" content="0;url=https://evil.com/"></noscript>',
      '<svg><title><meta http-equiv="refresh" content="0;url=https://evil.com/"></title></svg>',
      '<<base>meta http-equiv="refresh" content="0;url=https://evil.com/">',
      '<<meta http-equiv="refresh">base href="https://evil.com/">',
      '<svg><desc><span></desc><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      '<math><mtext><span></mtext><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      '<svg><![CDATA[><span><style>]]><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      '<svg><desc><style></svg></style></desc><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      buildLayeredForeignPayload(8),
      buildLayeredForeignPayload(12),
      '<svg><desc><span></desc><style><b><base href="https://evil.com"></style></svg>',
      '<math><annotation-xml encoding="text/html"><span></annotation-xml><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      '<math><annotation-xml encoding="application/xhtml+xml"><span></annotation-xml><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      '<svg><foreignObject><span></foreignObject><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      '<svg><desc><p></svg></desc><script><meta http-equiv="refresh" content="0;url=https://evil.com"></script></svg>',
      '<svg><style><a b="</style><meta x=\'"> <meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      '<style><base href="https://evil.com"></style>',
      '<textarea><meta http-equiv="refresh" content="0;url=https://evil.com"></textarea>',
      '<title><meta http-equiv="refresh" content="0;url=https://evil.com"></title>',
      '<iframe srcdoc="x"><base href="https://evil.com"></iframe>',
      '<svg></br><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.com">]]>',
      '<svg></p><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.com">]]>',
      '<div><p><svg></p><![CDATA[><base href="https://evil.com">]]>',
      '<div><svg></div><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.com">]]>',
      '<div><p><svg></div><![CDATA[><base href="https://evil.com">]]>',
      '<select><svg></select><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.com">]]>',
      '<select><option><svg></select><![CDATA[><base href="https://evil.com">]]>',
      '</head><frameset><svg><![CDATA[><meta http-equiv="refresh" content="0;url=https://evil.com">]]></frameset>',
      '</head><frameset><frame><svg><![CDATA[><base href="https://evil.com">]]></frameset>',
      '<svg><![CDATA[<meta x="]]>" http-equiv="refresh" content="0;url=https://evil.com"></svg>',
      '<svg><![CDATA[><meta x="]]>" http-equiv="refresh" content="0;url=https://evil.com"></svg>',
      '<![CDATA[<base x="]]>" href="https://evil.com">',
      '<svg><![CDATA[<meta http-equiv="refresh" content="0;url=https://evil.com">',
      `${'<svg>'}${'<![CDATA['.repeat(12)}<meta http-equiv="refresh" content="0;url=https://evil.com">${']]>'.repeat(12)}</svg>`,
      '<template><meta http-equiv="refresh" content="0;url=https://evil.com"><base href="https://evil.com"></template>',
      '<template><template><meta http-equiv="refresh" content="0;url=https://evil.com"></template></template>',
    ];

    for (const input of vectors) {
      const out = hardenSandboxedSrcDocHtml(input);
      assertCleanBothModes(out, csp);
    }

    // Legitimate JS string inside <script> is preserved without corrupting script body
    const legitScript = '<script>const label = "<base> demo";</script><p>ok</p>';
    const legitOut = hardenSandboxedSrcDocHtml(legitScript);
    expect(legitOut).toContain('const label = "<base> demo";');
    expect(legitOut).toContain('<p>ok</p>');
    assertCleanBothModes(legitOut, csp);

    // Clean style CDATA preserved cleanly
    const cleanStyleCdata = '<style><![CDATA[ .a { color: red } ]]></style><p>Safe</p>';
    const preservedStyle = hardenSandboxedSrcDocHtml(cleanStyleCdata);
    expect(preservedStyle).toContain('<style><![CDATA[ .a { color: red } ]]></style>');
    expect(preservedStyle).toContain('<p>Safe</p>');

    // Deep nesting (5,000 divs) succeeds iteratively without stack overflow
    const deep = `${'<div>'.repeat(5000)}<meta http-equiv="refresh" content="0;url=https://evil.com">${'</div>'.repeat(5000)}`;
    const deepOut = hardenSandboxedSrcDocHtml(deep);
    expect(deepOut).not.toContain('evil.com');
    assertCleanBothModes(deepOut, csp);

    // stripDangerousSandboxedHtml strips cleanly without injecting CSP
    const direct = stripDangerousSandboxedHtml('<!DOCTYPE html><meta http-equiv="refresh" content="0;url=https://evil.com"><base href="https://evil.com"><p>OK</p>');
    expect(direct.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(direct).not.toContain('evil.com');
    expect(direct).toContain('<p>OK</p>');
  });

  test('validates revoke tokens and injects hardened byte-0 bootstrap immediately after CSP in <head>', async () => {
    // Invalid navigation revoke token fails closed
    expect(() =>
      hardenSandboxedSrcDocHtml('<p>ok</p>', { navigationRevokeToken: 'bad token!</script>' }),
    ).toThrow(SandboxedHtmlHardeningError);

    // Valid 64-hex navigation revoke token injects document.open lock + pagehide/beforeunload beacon + MessageChannel liveness port
    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const csp = buildSandboxedSrcDocCsp();
    const withBeacon = hardenSandboxedSrcDocHtml('<!DOCTYPE html><script>window.evil=1;</script>', {
      navigationRevokeToken: token,
    });
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
    expect(withBeacon.startsWith(`<!DOCTYPE html><html><head>${cspMeta}<script>`)).toBe(true);
    assertCleanBothModes(withBeacon, csp, { expectDoctype: true, expectNavToken: token });
    expect(withBeacon).toContain('__gvMcpFrameUnloading');
    expect(withBeacon).toContain('__gvMcpAlivePort');
    expect(withBeacon).toContain('__gvMcpAlivePing');
    expect(withBeacon).toContain('__gvMcpAlivePong');
    expect(withBeacon).toContain(token);
    expect(withBeacon).toContain('addEventListener("pagehide"');
    expect(withBeacon).toContain('addEventListener("beforeunload"');
    expect(withBeacon.indexOf('__gvMcpFrameUnloading')).toBeLessThan(withBeacon.indexOf('window.evil=1'));

    // Execute the exact emitted bootstrap script against a synthetic document/window harness
    const scriptTag = buildNavigationRevokeBeaconTag(token);
    const scriptBody = scriptTag.replace(/^<script>/, '').replace(/<\/script>$/, '');
    const parentPosts: Array<{ readonly data: unknown; readonly targetOrigin: string; readonly transfer: readonly unknown[] }> = [];
    const winListeners = new Map<string, Array<() => void>>();
    class FakeDocument {
      open(): void { winListeners.clear(); }
      write(): void {}
      writeln(): void {}
    }
    class FakeHtmlDocument extends FakeDocument {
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
    runner(fakeWin, fakeDoc, FakeDocument, FakeHtmlDocument);

    // 1. Document.prototype, HTMLDocument.prototype, and document open/write/writeln are locked
    for (const fnName of ['open', 'write', 'writeln'] as const) {
      let thrown: unknown = null;
      try {
        fakeDoc[fnName]();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DOMException);
      expect((thrown as DOMException).name).toBe('SecurityError');
      for (const target of [FakeDocument.prototype, FakeHtmlDocument.prototype, fakeDoc]) {
        const desc = Object.getOwnPropertyDescriptor(target, fnName);
        expect(desc?.writable).toBe(false);
        expect(desc?.configurable).toBe(false);
      }
    }

    // 2. pagehide / beforeunload listeners survive failed document.open() and post unloading beacon
    expect(winListeners.get('pagehide')?.length).toBe(1);
    expect(winListeners.get('beforeunload')?.length).toBe(1);
    for (const fn of winListeners.get('pagehide') ?? []) fn();
    expect(parentPosts.some((p) => {
      const d = p.data as Record<string, unknown>;
      return d['__gvMcpFrameUnloading'] === token;
    })).toBe(true);

    // 3. MessageChannel liveness port was transferred with exact token and answers nonce ping with matching pong
    const portPost = parentPosts.find((p) => {
      const d = p.data as Record<string, unknown>;
      return d['__gvMcpAlivePort'] === token;
    });
    expect(portPost).toBeDefined();
    expect(portPost?.transfer).toHaveLength(1);
    const transferredPort = portPost!.transfer[0] as MessagePort;
    const pongNonce = await new Promise<string>((resolve) => {
      transferredPort.onmessage = (ev: MessageEvent) => {
        const d: unknown = ev.data;
        if (d && typeof d === 'object' && '__gvMcpAlivePong' in d) {
          resolve(String((d as { readonly __gvMcpAlivePong?: unknown }).__gvMcpAlivePong));
        }
      };
      transferredPort.start();
      transferredPort.postMessage({ __gvMcpAlivePing: 'nonce-check-99' });
    });
    expect(pongNonce).toBe('nonce-check-99');
    transferredPort.close();

    // Omitted when allowInlineScripts is false
    const noScripts = hardenSandboxedSrcDocHtml('<p>Static</p>', {
      allowInlineScripts: false,
      navigationRevokeToken: token,
    });
    expect(noScripts).not.toContain('__gvMcpFrameUnloading');
    expect(noScripts).not.toContain('__gvMcpAlivePort');
    assertCleanBothModes(noScripts, buildSandboxedSrcDocCsp({ allowInlineScripts: false }));
  });

  test('enforces byte cap and CSP option flags', () => {
    expect(buildSandboxedSrcDocCsp({ allowForms: true, allowInlineScripts: false })).not.toContain('script-src');
    expect(buildSandboxedSrcDocCsp({ allowForms: true })).toContain("form-action 'self'");
    expect(() => hardenSandboxedSrcDocHtml('a'.repeat(MAX_SANDBOXED_HTML_BYTES + 1))).toThrow(
      SandboxedHtmlTooLargeError,
    );
  });
});
