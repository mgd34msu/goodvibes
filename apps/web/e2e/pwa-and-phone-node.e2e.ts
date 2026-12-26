import { expect, test } from './support/pw.ts';
import { startLiveDaemon } from './support/live-daemon.ts';
import { installLoopbackOnlyNetworkGuard } from './support/network-guard.ts';

test.describe('PWA manifest, Service Worker lifecycle, offline status, and Phone Node', () => {
  test('serves valid manifest, icons, and SW headers, registers SW, handles beforeinstallprompt and offline state, and renders Phone Node PWA controls', async ({ page }) => {
    const networkGuard = await installLoopbackOnlyNetworkGuard(page.context(), 'owner');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const daemon = await startLiveDaemon();
    try {
      // 1. Verify daemon HTTP headers & payload for PWA manifest, icons, and Service Worker
      const manifestResp = await fetch(`${daemon.url}/manifest.webmanifest`);
      expect(manifestResp.status).toBe(200);
      expect(manifestResp.headers.get('content-type')).toContain('application/manifest+json');
      expect(manifestResp.headers.get('cache-control')).toContain('no-cache');
      const manifest = (await manifestResp.json()) as {
        id: string;
        name: string;
        display: string;
        start_url: string;
        scope: string;
        icons: Array<{ src: string; sizes: string; purpose: string }>;
      };
      expect(manifest.name).toBe('GoodVibes');
      expect(manifest.display).toBe('standalone');
      expect(manifest.icons.some((i) => i.sizes === '192x192' && i.purpose === 'any')).toBe(true);
      expect(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true);

      const icon192 = await fetch(`${daemon.url}/icon-192.png`);
      expect(icon192.status).toBe(200);
      expect(icon192.headers.get('content-type')).toContain('image/png');
      const icon512 = await fetch(`${daemon.url}/icon-512.png`);
      expect(icon512.status).toBe(200);
      expect(icon512.headers.get('content-type')).toContain('image/png');

      const swResp = await fetch(`${daemon.url}/sw.js`);
      expect(swResp.status).toBe(200);
      expect(swResp.headers.get('content-type')).toContain('javascript');
      expect(swResp.headers.get('cache-control')).toContain('no-cache');
      expect(swResp.headers.get('service-worker-allowed')).toBe('/');

      // 2. Open live WebUI, verify PWA <head> tags and active Service Worker registration
      await page.goto(`${daemon.url}/?token=${encodeURIComponent(daemon.token)}`);
      await expect(page.locator('header.gv-topbar input.gv-autonomy-range')).toBeEnabled({ timeout: 15_000 });

      const headMeta = await page.evaluate(() => ({
        manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href'),
        appleIconHref: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'),
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content'),
      }));
      expect(headMeta.manifestHref).toBe('./manifest.webmanifest');
      expect(headMeta.appleIconHref).toBe('./icon-192.png');
      expect(headMeta.themeColor).toBe('#0b0e14');
      expect(headMeta.viewport).toContain('viewport-fit=cover');

      await expect.poll(async () => {
        return page.evaluate(async () => {
          if (!('serviceWorker' in navigator)) return null;
          const reg = await navigator.serviceWorker.getRegistration();
          return reg ? reg.scope : null;
        });
      }, { timeout: 10_000 }).toBe(`${daemon.url}/`);

      // 3. Simulate browser beforeinstallprompt and verify Topbar Install button appears and triggers prompt()
      await page.evaluate(() => {
        let called = 0;
        Reflect.set(window, '__gvInstallPromptCalls', 0);
        const evt = new Event('beforeinstallprompt', { cancelable: true });
        Object.defineProperty(evt, 'prompt', {
          value: async () => {
            called += 1;
            Reflect.set(window, '__gvInstallPromptCalls', called);
          },
        });
        Object.defineProperty(evt, 'userChoice', {
          value: Promise.resolve({ outcome: 'accepted', platform: 'web' }),
        });
        window.dispatchEvent(evt);
      });

      const installBtn = page.locator('header.gv-topbar').getByRole('button', { name: 'Install' });
      await expect(installBtn).toBeVisible();
      await installBtn.click();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, '__gvInstallPromptCalls'))).toBe(1);
      await expect(installBtn).toHaveCount(0);

      // 4. Verify offline/online event updates the Topbar Offline pill immediately
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await expect(page.locator('header.gv-topbar').getByLabel('Browser offline')).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(page.locator('header.gv-topbar').getByLabel('Browser offline')).toHaveCount(0);

      // 5. Places says on its Phone page that the web app is installed on this device
      const sidebar = page.locator('aside.gv-sidebar');
      if (!(await sidebar.isVisible())) {
        await page.locator('button[title="Toggle sidebar (Ctrl+B)"]').click();
        await expect(sidebar).toBeVisible();
      }
      await page.locator('aside.gv-sidebar nav.gv-dest-nav').getByRole('button', { name: 'Places', exact: false }).click();
      await page.getByRole('button', { name: 'Phone', exact: true }).click();
      await expect(page.getByTestId('this-device').getByText('installed', { exact: true })).toBeVisible({ timeout: 10_000 });

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(networkGuard.blockedRequests).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
