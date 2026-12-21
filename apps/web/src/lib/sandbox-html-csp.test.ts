import { describe, expect, test } from 'bun:test';
import {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
  buildNavigationRevokeBeaconTag,
  buildSandboxedSrcDocCsp,
  decodeHtmlEntities,
  hardenSandboxedSrcDocHtml,
} from './sandbox-html-csp.ts';

describe('sandbox-html-csp', () => {
  test('unconditionally prepends CSP at index 0 after optional BOM and at most one strict leading DOCTYPE', () => {
    const csp = buildSandboxedSrcDocCsp();
    const expectedTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

    // BOM + strict leading DOCTYPE
    const withBomAndDoctype = '\uFEFF<!DOCTYPE html><html><head><title>App</title></head><body>Hi</body></html>';
    const res1 = hardenSandboxedSrcDocHtml(withBomAndDoctype);
    expect(res1.startsWith(`<!DOCTYPE html>${expectedTag}`)).toBe(true);
    expect(res1.startsWith('\uFEFF')).toBe(false);

    // Leading whitespace + DOCTYPE
    const withWsAndDoctype = '\n  <!doctype html><body>Hi</body>';
    const res2 = hardenSandboxedSrcDocHtml(withWsAndDoctype);
    expect(res2.startsWith(`<!doctype html>${expectedTag}`)).toBe(true);

    // Unclosed DOCTYPE (no `>`) does NOT delay CSP injection
    const unclosedDoctype = '<!DOCTYPE html\nno closing bracket';
    const res3 = hardenSandboxedSrcDocHtml(unclosedDoctype);
    expect(res3.startsWith(expectedTag)).toBe(true);

    // Malformed DOCTYPE with embedded `<script>` unconditionally terminates at the very first `>`
    const malformedDoctype = '<!DOCTYPE html<script>evil()</script>';
    const res3b = hardenSandboxedSrcDocHtml(malformedDoctype);
    expect(res3b.startsWith(`<!DOCTYPE html<script>${expectedTag}`)).toBe(true);

    // Leading comments, <html>, or <head> are NEVER skipped
    const leadingComment = '<!-- leading --><!DOCTYPE html><html><head></head><body>Hi</body></html>';
    const res4 = hardenSandboxedSrcDocHtml(leadingComment);
    expect(res4.startsWith(expectedTag)).toBe(true);
    expect(res4.indexOf(expectedTag)).toBe(0);
    expect(res4.indexOf('<!-- leading -->')).toBe(expectedTag.length);

    const leadingHtml = '<html><head><title>T</title></head><body>B</body></html>';
    const res5 = hardenSandboxedSrcDocHtml(leadingHtml);
    expect(res5.startsWith(`${expectedTag}<html><head>`)).toBe(true);
  });

  test('is immune to HTML5 abrupt comment and comment-end-bang tokenizer differentials', () => {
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
      expect(out.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'')).toBe(true);
      expect(out).not.toContain('https://attacker.test');
      expect(out.toLowerCase()).not.toContain('refresh');
      expect(out.toLowerCase()).not.toContain('<base');
      expect(out).not.toContain('default-src *');
    }
  });

  test('is immune to unquoted attribute values containing quotes (HTML5 §13.2.5.38)', () => {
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
    ];

    for (const input of cases) {
      const out = hardenSandboxedSrcDocHtml(input);
      expect(out.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'')).toBe(true);
      expect(out).not.toContain('https://attacker.test');
      expect(out.toLowerCase()).not.toContain('<base');
      expect(out.toLowerCase()).not.toContain('</base');
      expect(out.toLowerCase()).not.toContain('refresh');
      expect(out).not.toContain('default-src *');
      expect(out).toContain('<p>ok</p>'.slice(0, input.includes('<p>ok</p>') ? 9 : 0));
    }
  });

  test('strips ALL <meta http-equiv=...> directives including entity-encoded names and values, while preserving benign <meta>', () => {
    expect(decodeHtmlEntities('&#x72;efresh')).toBe('refresh');
    expect(decodeHtmlEntities('&#x43;ontent-Security-Policy')).toBe('Content-Security-Policy');
    expect(decodeHtmlEntities('http&#x2d;equiv')).toBe('http-equiv');
    expect(decodeHtmlEntities('http&hyphen;equiv')).toBe('http-equiv');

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
    expect(out.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'')).toBe(true);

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
    // Only our single injected CSP http-equiv tag remains
    const httpEquivMatches = out.match(/http-equiv/gi) ?? [];
    // 1 in our injected CSP meta tag + 1 harmlessly inside content="mentions http-equiv=refresh safely"
    expect(httpEquivMatches).toHaveLength(2);
  });

  test('handles raw-text, RCDATA, script-data, noscript, foreign content, and tag-reconstruction evasions cleanly', () => {
    // 1. Quotes inside <script>, <style>, <textarea>, <title>, <xmp>, <noscript> cannot swallow subsequent <meta>/<base>
    const rawTextVectors: readonly string[] = [
      '<script>const s = "<meta x=\\"";</script><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<script><!--><script>1</script><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<style>/* <meta x=" */</style><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<textarea><meta x="</textarea><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<title><meta x="</title><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<xmp>"</xmp><base href="https://attacker.test/">',
      '<noscript>"</noscript><meta http-equiv="refresh" content="0;url=https://attacker.test/">',
      '<noscript><meta http-equiv="refresh" content="0;url=https://attacker.test/"></noscript>',
      '<svg><title><meta http-equiv="refresh" content="0;url=https://attacker.test/"></title></svg>',
    ];

    for (const input of rawTextVectors) {
      const out = hardenSandboxedSrcDocHtml(input);
      expect(out).not.toContain('https://attacker.test');
      expect(out.toLowerCase()).not.toContain('<base');
    }

    // 2. Legitimate JS string inside <script> is preserved without corrupting script body
    const legitScript = '<script>const label = "<base> demo";</script><p>ok</p>';
    const legitOut = hardenSandboxedSrcDocHtml(legitScript);
    expect(legitOut).toContain('const label = "<base> demo";');
    expect(legitOut).toContain('<p>ok</p>');

    // 3. Tag reconstruction via nested stripped tags is impossible
    const reconstructed1 = hardenSandboxedSrcDocHtml('<<base>meta http-equiv="refresh" content="0;url=https://attacker.test/">');
    expect(reconstructed1.toLowerCase()).not.toContain('<meta http-equiv="refresh"');
    expect(reconstructed1.toLowerCase()).not.toContain('<base');

    const reconstructed2 = hardenSandboxedSrcDocHtml('<<meta http-equiv="refresh">base href="https://attacker.test/">');
    expect(reconstructed2.toLowerCase()).not.toContain('<base');
  });

  test('eliminates HTML5 foreign-content integration point, CDATA, RAWTEXT/RCDATA, and multi-pass state desyncs', () => {
    // All 6 PoC vectors + sibling integration-point and nested-layer vectors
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
      // PoC 1: SVG HTML integration point (<desc>) breakout desync
      '<svg><desc><span></desc><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      // PoC 2: MathML text integration point (<mtext>) breakout desync
      '<math><mtext><span></mtext><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      // PoC 3: SVG <![CDATA[...]]> desync (HTML5 §13.2.5.69)
      '<svg><![CDATA[><span><style>]]><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      // PoC 4: SVG integration point RAWTEXT </svg> decrement desync
      '<svg><desc><style></svg></style></desc><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      // PoC 5a: 8-layer foreign + stripped <meta> + RAWTEXT/script nesting
      buildLayeredForeignPayload(8),
      // PoC 5b: 12-layer foreign + stripped <meta> + RAWTEXT/script nesting
      buildLayeredForeignPayload(12),
      // PoC 6: <base> breakout via foreign integration point
      '<svg><desc><span></desc><style><b><base href="https://evil.com"></style></svg>',
      // Sibling integration points: <math><annotation-xml encoding="text/html|application/xhtml+xml"> & <svg><foreignObject>
      '<math><annotation-xml encoding="text/html"><span></annotation-xml><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      '<math><annotation-xml encoding="application/xhtml+xml"><span></annotation-xml><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></math>',
      '<svg><foreignObject><span></foreignObject><style><meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      // Foreign ancestor open across <script> inside integration point and special-element </svg> guard
      '<svg><desc><p></svg></desc><script><meta http-equiv="refresh" content="0;url=https://evil.com"></script></svg>',
      // Foreign <style> attribute containing </style> + unclosed quote followed by live <meta>
      '<svg><style><a b="</style><meta x=\'"> <meta http-equiv="refresh" content="0;url=https://evil.com"></style></svg>',
      // Direct non-script RAWTEXT/RCDATA stripping
      '<style><base href="https://evil.com"></style>',
      '<textarea><meta http-equiv="refresh" content="0;url=https://evil.com"></textarea>',
      '<title><meta http-equiv="refresh" content="0;url=https://evil.com"></title>',
      '<iframe srcdoc="x"><base href="https://evil.com"></iframe>',
      // Foreign breakout end tags (</br>, </p>), outer HTML element closure (<div><svg></div>),
      // HTML5 <select>/<frameset> foreign-element suppression, and cross-boundary CDATA tails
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
    ];

    for (const input of vectors) {
      const out = hardenSandboxedSrcDocHtml(input);
      expect(out.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'')).toBe(true);
      expect(out).not.toContain('evil.com');
      expect(out.toLowerCase()).not.toContain('<meta http-equiv="refresh"');
      expect(out.toLowerCase()).not.toContain('<base');
    }

    // Clean <![CDATA[...]]> containing NO `<` and NO `>` is preserved verbatim
    const cleanStyleCdata = '<style><![CDATA[ .a { color: red } ]]></style><p>Safe</p>';
    const preservedStyle = hardenSandboxedSrcDocHtml(cleanStyleCdata);
    expect(preservedStyle).toContain('<style><![CDATA[ .a { color: red } ]]></style>');
    expect(preservedStyle).toContain('<p>Safe</p>');

    const cleanSvgStyleCdata = '<svg><style><![CDATA[ .a { color: red } ]]></style></svg>';
    const preservedSvgStyle = hardenSandboxedSrcDocHtml(cleanSvgStyleCdata);
    expect(preservedSvgStyle).toContain('<style><![CDATA[ .a { color: red } ]]></style>');
  });

  test('fails closed with SandboxedHtmlHardeningError on non-convergence, excessive nesting, or invalid revoke token, and injects hardened byte-0 bootstrap', async () => {
    // Non-convergence throws SandboxedHtmlHardeningError instead of returning unstripped HTML
    expect(() =>
      hardenSandboxedSrcDocHtml('<base href="https://evil.com">', { maxStripPasses: 1 }),
    ).toThrow(SandboxedHtmlHardeningError);

    // Pathological unclosed raw-text nesting throws SandboxedHtmlHardeningError without stack overflow
    expect(() => hardenSandboxedSrcDocHtml('<style>'.repeat(80))).toThrow(SandboxedHtmlHardeningError);

    // Pathological open HTML element nesting throws SandboxedHtmlHardeningError
    expect(() => hardenSandboxedSrcDocHtml('<div>'.repeat(2100))).toThrow(SandboxedHtmlHardeningError);

    // Invalid navigation revoke token fails closed
    expect(() =>
      hardenSandboxedSrcDocHtml('<p>ok</p>', { navigationRevokeToken: 'bad token!</script>' }),
    ).toThrow(SandboxedHtmlHardeningError);

    // Valid 64-hex navigation revoke token injects document.open lock + pagehide/beforeunload beacon + MessageChannel liveness port at byte 0
    const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const withBeacon = hardenSandboxedSrcDocHtml('<!DOCTYPE html><script>window.evil=1;</script>', {
      navigationRevokeToken: token,
    });
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${buildSandboxedSrcDocCsp()}">`;
    expect(withBeacon.startsWith(`<!DOCTYPE html>${cspMeta}<script>`)).toBe(true);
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
    const fakeDoc = new FakeDocument();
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
    runner(fakeWin, fakeDoc, FakeDocument, FakeDocument);

    // 1. document.open / write / writeln are locked non-writable & non-configurable and throw SecurityError
    for (const fnName of ['open', 'write', 'writeln'] as const) {
      let thrown: unknown = null;
      try {
        fakeDoc[fnName]();
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DOMException);
      expect((thrown as DOMException).name).toBe('SecurityError');
      const desc = Object.getOwnPropertyDescriptor(fakeDoc, fnName);
      expect(desc?.writable).toBe(false);
      expect(desc?.configurable).toBe(false);
      const protoDesc = Object.getOwnPropertyDescriptor(FakeDocument.prototype, fnName);
      expect(protoDesc?.writable).toBe(false);
      expect(protoDesc?.configurable).toBe(false);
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
  });

  test('enforces byte cap and CSP option flags', () => {
    expect(buildSandboxedSrcDocCsp({ allowForms: true, allowInlineScripts: false })).not.toContain('script-src');
    expect(buildSandboxedSrcDocCsp({ allowForms: true })).toContain("form-action 'self'");
    expect(() => hardenSandboxedSrcDocHtml('a'.repeat(MAX_SANDBOXED_HTML_BYTES + 1))).toThrow(
      SandboxedHtmlTooLargeError,
    );
  });
});
