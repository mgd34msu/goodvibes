import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { ExposureTracker } from '@goodvibes/policy';
import { sanitizeBrowserHistoryUrl } from './history-readers.ts';
import { assertSafeBrowserUrl, BrowserController, createBrowserModule } from './index.ts';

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

  test('trims/rejects whitespace sessionId, enforces assertOwnerSession fail-closed on omitted sessionId and all browser RPCs', async () => {
    const exposure = new ExposureTracker();
    const ctrl = new BrowserController(
      exposure,
      async () => new Response('<html><head><title>Docs</title></head><body>Hello</body></html>', { status: 200 }),
    );
    const seenSessionIds: string[] = [];
    const mod = createBrowserModule(() => ctrl, {
      isNonOwnerSession: (sid) => {
        seenSessionIds.push(sid);
        return sid === '' || sid === 'peer-sess';
      },
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
      registerTool: () => {},
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    } as ModuleContext);

    // Padded non-owner sessionId is trimmed and blocked
    await expect(rpcs.get('browser.open')!({ url: 'https://example.com', sessionId: ' peer-sess ' })).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.history.read')!({ profileId: 'chrome:Default', sessionId: ' peer-sess ' })).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.list')!({ sessionId: ' peer-sess ' })).rejects.toThrow(/non-owner/i);

    // Whitespace-only sessionId is rejected by Zod .trim().min(1)
    await expect(rpcs.get('browser.history.read')!({ profileId: 'chrome:Default', sessionId: '   ' })).rejects.toThrow();
    await expect(rpcs.get('browser.list')!({ sessionId: '   ' })).rejects.toThrow();

    // Omitted sessionId calls isNonOwnerSession('') and fails closed when callback rejects empty sessionId
    await expect(rpcs.get('browser.status')!(undefined)).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.shutdown')!(undefined)).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.launch')!(undefined)).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.history.profiles')!(undefined)).rejects.toThrow(/non-owner/i);
    await expect(rpcs.get('browser.list')!(undefined)).rejects.toThrow(/non-owner/i);

    // Bare query/hash redirect scrubbing parity in history-readers
    const cleanedHash = sanitizeBrowserHistoryUrl('https://idp.example.com/login?returnTo=%23access_token%3DSECRET_H');
    expect(cleanedHash).not.toBeNull();
    expect(cleanedHash!.url).not.toContain('SECRET_H');
    const cleanedQuery = sanitizeBrowserHistoryUrl('https://idp.example.com/login?next=%3Fcode%3DSECRET_Q%26ok%3D1');
    expect(cleanedQuery).not.toBeNull();
    expect(cleanedQuery!.url).not.toContain('SECRET_Q');

    await mod.dispose?.();
  });
});
