import { expect, test, type Page } from './support/pw.ts';
import { startLiveDaemon } from './support/live-daemon.ts';
import { installLoopbackOnlyNetworkGuard } from './support/network-guard.ts';

interface AutonomyStateResponse {
  readonly level: string;
  readonly permissionMode: string;
}

async function ensureSidebarVisible(page: Page): Promise<void> {
  const sidebar = page.locator('aside.gv-sidebar');
  if (!(await sidebar.isVisible())) {
    await page.locator('button[title="Toggle sidebar (Ctrl+B)"]').click();
    await expect(sidebar).toBeVisible();
  }
}

async function openDestination(page: Page, label: 'Chat' | 'Work' | 'Library' | 'Personal' | 'Places'): Promise<void> {
  await ensureSidebarVisible(page);
  await page.locator('aside.gv-sidebar nav.gv-dest-nav').getByRole('button', { name: label, exact: false }).click();
}

async function waitForConnected(page: Page): Promise<void> {
  // Topbar autonomy range slider becomes enabled only when WebSocket connection === 'connected'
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

test.describe('WebUI smoke, navigation, autonomy slider, and responsive layout', () => {
  test('loads live built WebUI via cookie/bearer auth with zero errors, navigates all main views, and persists autonomy slider across reload', async ({ page }, testInfo) => {
    const networkGuard = await installLoopbackOnlyNetworkGuard(page.context(), 'owner');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const daemon = await startLiveDaemon();
    const isPhone = testInfo.project.name === 'phone';

    try {
      // 1. Open live built WebUI served directly by the live local daemon with bearer token bootstrap.
      await page.goto(`${daemon.url}/?token=${encodeURIComponent(daemon.token)}`);
      await waitForConnected(page);

      // Verify bearer token was scrubbed from the browser address bar immediately.
      await expect.poll(() => page.url()).not.toContain('token=');
      expect(page.url()).not.toContain(daemon.token);

      // Verify live WebSocket connection status badge inside sidebar.
      await ensureSidebarVisible(page);
      await expect(page.locator('aside.gv-sidebar .gv-pill-ok')).toHaveText('connected');

      // On phone viewport, close drawer via backdrop and verify touch target dimensions.
      if (isPhone) {
        const toggleBtn = page.locator('button[title="Toggle sidebar (Ctrl+B)"]');
        const navItem = page.locator('aside.gv-sidebar nav.gv-dest-nav .gv-nav-item').first();
        const navBox = await navItem.boundingBox();
        expect(navBox).not.toBeNull();
        expect(navBox!.height).toBeGreaterThanOrEqual(44);

        // Tap the exposed backdrop strip to the right of the 290px mobile drawer to close it.
        await page.locator('button.gv-mobile-backdrop').click({ position: { x: 350, y: 300 } });
        await expect(page.locator('aside.gv-sidebar')).toHaveCount(0);

        const toggleBox = await toggleBtn.boundingBox();
        expect(toggleBox).not.toBeNull();
        expect(toggleBox!.height).toBeGreaterThanOrEqual(44);
        await assertNoHorizontalOverflow(page, 'Chat (phone)');
      }

      // 2. Navigate across all main destinations: Work, Places, Library, Personal, back to Chat.
      await openDestination(page, 'Work');
      await expect(page.getByRole('heading', { name: 'Work & Autonomy' })).toBeVisible();
      if (isPhone) {
        await expect(page.locator('aside.gv-sidebar')).toHaveCount(0);
        await assertNoHorizontalOverflow(page, 'Work (phone)');
      }

      await openDestination(page, 'Places');
      await expect(page.getByRole('heading', { name: 'Places, Automation & Infrastructure' })).toBeVisible();
      if (isPhone) {
        await assertNoHorizontalOverflow(page, 'Places (phone)');
      }

      await openDestination(page, 'Library');
      await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
      if (isPhone) {
        await assertNoHorizontalOverflow(page, 'Library (phone)');
      }

      await openDestination(page, 'Personal');
      await expect(page.getByRole('heading', { name: 'Personal Operations' })).toBeVisible();
      if (isPhone) {
        await assertNoHorizontalOverflow(page, 'Personal (phone)');
      }

      await openDestination(page, 'Chat');
      await expect(page.locator('.gv-chat-root')).toBeVisible();

      // 3. Open Settings modal and exercise Autonomy Slider across off/low/medium/high/max/yolo.
      await ensureSidebarVisible(page);
      await page.locator('aside.gv-sidebar .gv-sidebar-footer').getByRole('button', { name: /Settings/i }).click();
      const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
      await expect(settingsDialog).toBeVisible();

      await settingsDialog.getByRole('button', { name: /Permissions & Jev/i }).click();
      const stopsGroup = settingsDialog.getByRole('group', { name: 'Autonomy stops' });
      await expect(stopsGroup).toBeVisible();

      const nonYoloTransitions: ReadonlyArray<{ readonly label: string; readonly expectedLevel: string }> = [
        { label: 'Off', expectedLevel: 'off' },
        { label: 'Low', expectedLevel: 'low' },
        { label: 'Med', expectedLevel: 'medium' },
        { label: 'High', expectedLevel: 'high' },
        { label: 'Max', expectedLevel: 'max' },
      ];

      for (const step of nonYoloTransitions) {
        await stopsGroup.getByRole('button', { name: step.label, exact: true }).click();
        await expect
          .poll(async () => (await daemon.rpc<AutonomyStateResponse>('autonomy.get')).level)
          .toBe(step.expectedLevel);
      }

      // YOLO! requires explicit confirmation dialog before updating daemon state.
      await stopsGroup.getByRole('button', { name: 'YOLO!', exact: true }).click();
      const yoloDialog = page.getByRole('alertdialog', { name: 'Enable YOLO! Autonomy Mode?' });
      await expect(yoloDialog).toBeVisible();
      await yoloDialog.getByRole('button', { name: 'Enable YOLO!' }).click();
      await expect(yoloDialog).toHaveCount(0);
      await expect
        .poll(async () => (await daemon.rpc<AutonomyStateResponse>('autonomy.get')).level)
        .toBe('yolo');

      // Set final non-YOLO persisted level (`high`), verify live daemon state, then reload browser.
      await stopsGroup.getByRole('button', { name: 'High', exact: true }).click();
      await expect
        .poll(async () => (await daemon.rpc<AutonomyStateResponse>('autonomy.get')).level)
        .toBe('high');
      await expect(page.locator('header.gv-topbar .gv-autonomy-badge')).toHaveText('Auto: High');

      // Close Settings modal cleanly.
      await page.keyboard.press('Escape');
      await expect(settingsDialog).toHaveCount(0);

      // 4. Reload the page (authenticates via HttpOnly cookie / session state without URL token)
      //    and verify autonomy level persisted in the live daemon and UI.
      await page.reload();
      await waitForConnected(page);
      await expect(page.locator('header.gv-topbar .gv-autonomy-badge')).toHaveText('Auto: High');
      await expect(page.locator('header.gv-topbar input.gv-autonomy-range')).toHaveValue('3');

      if (isPhone) {
        await assertNoHorizontalOverflow(page, 'Post-reload (phone)');
      }

      networkGuard.assertNoBlockedRequests();
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('connects automatically on bare local loopback URL without ?token= query parameter', async ({ page }) => {
    const networkGuard = await installLoopbackOnlyNetworkGuard(page.context(), 'owner');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const daemon = await startLiveDaemon();
    try {
      // Open bare http://127.0.0.1:<port>/ with NO ?token= — must auto-connect cleanly!
      await page.goto(`${daemon.url}/`);
      await waitForConnected(page);
      await ensureSidebarVisible(page);
      await expect(page.locator('aside.gv-sidebar .gv-pill-ok')).toHaveText('connected');

      networkGuard.assertNoBlockedRequests();
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});
