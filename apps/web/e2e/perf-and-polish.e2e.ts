import { expect, test, type Page } from './support/pw.ts';
import { startLiveDaemon } from './support/live-daemon.ts';
import { installLoopbackOnlyNetworkGuard } from './support/network-guard.ts';

async function ensureSidebarVisible(page: Page): Promise<void> {
  const sidebar = page.locator('aside.gv-sidebar');
  if (!(await sidebar.isVisible())) {
    await page.locator('button[title="Toggle sidebar (Ctrl+B)"]').click();
    await expect(sidebar).toBeVisible();
  }
}

async function openDestination(
  page: Page,
  label: 'Chat' | 'Work' | 'Library' | 'Personal' | 'Places',
): Promise<void> {
  await ensureSidebarVisible(page);
  await page.locator('aside.gv-sidebar nav.gv-dest-nav').getByRole('button', { name: label, exact: false }).click();
}

async function waitForConnected(page: Page): Promise<void> {
  await expect(page.locator('header.gv-topbar input.gv-autonomy-range')).toBeEnabled({ timeout: 15_000 });
  await expect(page.locator('.gv-conn-banner')).toHaveCount(0);
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test.describe('WebUI navigation, keyboard guards, and modal polish', () => {
  test('verifies navigation, zero errors/overflow, modal focus-trap & Escape stacking, and xterm key passthrough', async ({ page }, testInfo) => {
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
    const isPhone = testInfo.project.name === 'phone';

    try {
      await page.goto(`${daemon.url}/?token=${encodeURIComponent(daemon.token)}`);
      await waitForConnected(page);

      // 1. Navigation across all primary views with zero horizontal overflow
      const destinations: ReadonlyArray<{
        readonly nav: 'Work' | 'Places' | 'Library' | 'Personal' | 'Chat';
        readonly heading?: string;
      }> = [
        { nav: 'Work', heading: 'Work & Autonomy' },
        { nav: 'Places', heading: 'Places, Automation & Infrastructure' },
        { nav: 'Library', heading: 'Library' },
        { nav: 'Personal', heading: 'Personal Operations' },
        { nav: 'Chat' },
      ];

      for (const dest of destinations) {
        await openDestination(page, dest.nav);
        if (dest.heading) {
          await expect(page.getByRole('heading', { name: dest.heading })).toBeVisible();
        } else {
          await expect(page.locator('.gv-chat-root')).toBeVisible();
        }
        await assertNoHorizontalOverflow(page, `${dest.nav} (${testInfo.project.name})`);
      }

      // 1b. Verify Phase 5 PlacesView Channels (all 7 kinds) & zero phantom relay.goodvibes.dev
      await openDestination(page, 'Places');
      await page.getByRole('button', { name: 'Channels', exact: true }).click();
      const enableChannelsBtn = page.getByRole('button', { name: 'Enable mod-channels', exact: true });
      const kindSelect = page.getByLabel('Channel kind');
      await expect(enableChannelsBtn.or(kindSelect)).toBeVisible();
      if (await enableChannelsBtn.isVisible()) {
        await enableChannelsBtn.click();
      }
      await expect(kindSelect).toBeVisible();
      await expect(kindSelect).toContainText('WhatsApp');
      await expect(kindSelect).toContainText('ntfy');
      await expect(kindSelect).toContainText('Home Assistant');
      await page.getByRole('button', { name: 'Remote & Pairing', exact: true }).click();
      await expect(page.locator('body')).not.toContainText('relay.goodvibes.dev');
      await openDestination(page, 'Chat');

      // 2. Modal focus-trap & stacked Escape order (Settings -> YOLO! confirm alertdialog)
      await ensureSidebarVisible(page);
      await page.locator('aside.gv-sidebar .gv-sidebar-footer').getByRole('button', { name: /Settings/i }).click();
      const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
      await expect(settingsDialog).toBeVisible();

      // Verify #root is inert while Settings modal is open
      const rootInertWhileOpen = await page.evaluate(() => {
        const root = document.getElementById('root');
        return Boolean(root?.hasAttribute('inert'));
      });
      expect(rootInertWhileOpen).toBe(true);

      // Tab forward & backward several times — focus must stay trapped inside Settings dialog
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(() => {
          const dialog = document.querySelector('[role="dialog"][aria-label="Settings"]');
          return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
        });
        expect(inside, `Tab #${i + 1} escaped Settings modal focus trap`).toBe(true);
      }
      await page.keyboard.press('Shift+Tab');
      const insideAfterShiftTab = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"][aria-label="Settings"]');
        return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
      });
      expect(insideAfterShiftTab).toBe(true);

      // Stack a second modal (YOLO! alertdialog) above Settings
      await settingsDialog.getByRole('button', { name: /Permissions & Jev/i }).click();
      const stopsGroup = settingsDialog.getByRole('group', { name: 'Autonomy stops' });
      await expect(stopsGroup).toBeVisible();
      await stopsGroup.getByRole('button', { name: 'YOLO!', exact: true }).click();

      const yoloDialog = page.getByRole('alertdialog', { name: 'Enable YOLO! Autonomy Mode?' });
      await expect(yoloDialog).toBeVisible();

      // First Escape MUST dismiss ONLY the topmost YOLO! alertdialog, leaving Settings open
      await page.keyboard.press('Escape');
      await expect(yoloDialog).toHaveCount(0);
      await expect(settingsDialog).toBeVisible();
      const focusReturnedToSettings = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"][aria-label="Settings"]');
        return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
      });
      expect(focusReturnedToSettings).toBe(true);

      // Second Escape MUST dismiss Settings and clear #root inert
      await page.keyboard.press('Escape');
      await expect(settingsDialog).toHaveCount(0);
      const rootInertAfterClose = await page.evaluate(() => {
        const root = document.getElementById('root');
        return Boolean(root?.hasAttribute('inert'));
      });
      expect(rootInertAfterClose).toBe(false);

      // 3. xterm key passthrough: Ctrl+B and Ctrl+K inside .gv-xterm-host MUST NOT toggle sidebar or open palette
      // Close mobile drawer if open so Developer Cockpit toggle is unobstructed
      if (isPhone) {
        const backdrop = page.locator('button.gv-mobile-backdrop');
        if (await backdrop.isVisible()) {
          await backdrop.click({ position: { x: 350, y: 300 } });
          await expect(page.locator('aside.gv-sidebar')).toHaveCount(0);
        }
      }

      await page.getByRole('button', { name: 'Toggle Developer Cockpit' }).click();
      const inspector = page.locator('aside.gv-inspector');
      await expect(inspector).toBeVisible();

      await inspector.getByRole('button', { name: 'Terminal', exact: true }).click();
      await inspector.getByRole('button', { name: /New Tab/i }).click();

      const xtermHost = inspector.locator('.gv-xterm-host[data-terminal-surface="true"]');
      await expect(xtermHost).toBeVisible({ timeout: 15_000 });
      const xtermTextarea = xtermHost.locator('textarea.xterm-helper-textarea');
      await expect(xtermTextarea).toBeAttached({ timeout: 15_000 });

      const sidebarVisibleBefore = await page.locator('aside.gv-sidebar').isVisible();
      await xtermTextarea.focus();

      // Press Ctrl+B inside xterm — sidebar state MUST NOT change
      await page.keyboard.press('Control+b');
      expect(await page.locator('aside.gv-sidebar').isVisible()).toBe(sidebarVisibleBefore);

      // Press Ctrl+K inside xterm — Command Palette MUST NOT open
      await page.keyboard.press('Control+k');
      await expect(page.getByRole('dialog', { name: 'Command Palette' })).toHaveCount(0);

      // Verify Session Ops lazy tab loads without console errors
      await inspector.getByRole('button', { name: 'Session Ops', exact: true }).click();
      await expect(inspector.locator('[data-testid="session-ops-panel"]')).toBeVisible({ timeout: 10_000 });

      // Close inspector and verify Ctrl+K works normally outside xterm
      await inspector.getByRole('button', { name: 'Close inspector' }).click();
      await expect(inspector).toHaveCount(0);
      await page.locator('.gv-chat-root').click();
      await page.keyboard.press('Control+k');
      const paletteDialog = page.getByRole('dialog', { name: 'Command Palette' });
      await expect(paletteDialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(paletteDialog).toHaveCount(0);

      await assertNoHorizontalOverflow(page, `Final (${testInfo.project.name})`);
      networkGuard.assertNoBlockedRequests();
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
