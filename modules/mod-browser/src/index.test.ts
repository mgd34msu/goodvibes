import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy-jev';
import { assertSafeBrowserUrl, BrowserController } from './index.ts';

describe('mod-browser', () => {
  test('blocks unsafe schemes & cloud metadata SSRF, extracts text, and taints session exposure', async () => {
    expect(() => assertSafeBrowserUrl('file:///etc/passwd')).toThrow(/unsafe/i);
    expect(() => assertSafeBrowserUrl('http://169.254.169.254/latest/meta-data')).toThrow(/restricted/i);

    const exposure = new ExposureTracker();
    const ctrl = new BrowserController(
      exposure,
      async () => new Response('<html><head><title>Docs</title></head><body><h1>Hello Browser</h1></body></html>', { status: 200 }),
    );
    const page = await ctrl.open('https://example.com/docs', 'sess-1');
    expect(page.title).toBe('Docs');
    expect(page.textExcerpt).toContain('Hello Browser');
    expect(exposure.isExposed('sess-1')).toBe(true);
    expect(ctrl.close(page.pageId)).toBe(true);
  });
});
