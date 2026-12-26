import { expect, test, type Page } from './support/pw.ts';
import { startLiveDaemon } from './support/live-daemon.ts';
import { installLoopbackOnlyNetworkGuard } from './support/network-guard.ts';

interface PairedDeviceListResponse {
  readonly devices: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly revoked?: boolean;
  }>;
}

interface ShellSnapshotResponse {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string; readonly path: string }>;
  readonly sessions: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

async function ensureSidebarVisible(page: Page): Promise<void> {
  const sidebar = page.locator('aside.gv-sidebar');
  if (!(await sidebar.isVisible())) {
    await page.locator('button[title="Toggle sidebar (Ctrl+B)"]').click();
    await expect(sidebar).toBeVisible();
  }
}

async function waitForConnected(page: Page): Promise<void> {
  await expect(page.locator('header.gv-topbar input.gv-autonomy-range')).toBeEnabled({ timeout: 15_000 });
  await expect(page.locator('.gv-conn-banner')).toHaveCount(0);
}

test.describe('Live session/project creation, approvals, and remote pairing flows', () => {
  test('creates a workspace project and chat session, shows live WebSocket status, and resolves a live tool approval', async ({ page }, testInfo) => {
    const isPhone = testInfo.project.name === 'phone';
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
    try {
      await page.goto(`${daemon.url}/?token=${encodeURIComponent(daemon.token)}`);
      await waitForConnected(page);

      // 1. Verify live WebSocket status badge and create a workspace project in the sidebar.
      await ensureSidebarVisible(page);
      await expect(page.locator('aside.gv-sidebar .gv-pill-ok')).toHaveText('connected');

      const projectInput = page.locator('aside.gv-sidebar input[placeholder="/path/to/repo"]');
      await projectInput.fill(daemon.dataDir);
      await page.locator('aside.gv-sidebar').getByRole('button', { name: 'Add', exact: true }).click();

      const projectSelect = page.locator('aside.gv-sidebar select[aria-label="Filter by project"]');
      await expect(projectSelect).toBeVisible();
      await expect(projectSelect).toContainText('All Projects (1)');

      // 2. Create a new chat session via the UI and verify it persists in the live daemon.
      await page.locator('aside.gv-sidebar').getByRole('button', { name: /New Chat/i }).click();

      // Wait for session creation to commit in the live daemon SQLite store (and auto-close the drawer on phone).
      let sessionId = '';
      await expect
        .poll(async () => {
          const snapshot = await daemon.rpc<ShellSnapshotResponse>('shell.snapshot');
          sessionId = snapshot.sessions[0]?.id ?? '';
          return snapshot.projects.length >= 1 && snapshot.sessions.length >= 1;
        })
        .toBe(true);
      expect(sessionId).not.toBe('');

      if (isPhone) {
        await expect(page.locator('aside.gv-sidebar')).toHaveCount(0);
      }

      await ensureSidebarVisible(page);
      const firstSessionRow = page.locator('aside.gv-sidebar .gv-session-list .gv-session-select').first();
      await expect(firstSessionRow).toBeVisible();
      await expect(firstSessionRow).toContainText('New chat');

      // Close mobile drawer if needed by tapping the exposed right backdrop strip so Chat view is unobstructed.
      const backdrop = page.locator('button.gv-mobile-backdrop');
      if (await backdrop.isVisible()) {
        await backdrop.click({ position: { x: 350, y: 300 } });
        await expect(page.locator('aside.gv-sidebar')).toHaveCount(0);
      }

      // 3. Trigger a real live approval in the daemon engine and resolve it from the browser UI.
      const triggered = await daemon.triggerApproval({
        sessionId,
        toolName: 'exec',
        command: 'echo goodvibes-e2e-approval',
        summary: 'Run echo goodvibes-e2e-approval',
      });

      const approvalCard = page.locator('.gv-approval-card').first();
      await expect(approvalCard).toBeVisible({ timeout: 10_000 });
      await expect(approvalCard).toContainText('Run echo goodvibes-e2e-approval');

      await approvalCard.getByRole('button', { name: 'Approve Once' }).click();

      // Verify live daemon gate settled as approved (once) and UI cleared the pending card.
      await expect
        .poll(async () => daemon.gateResult(triggered.callId))
        .toMatchObject({ settled: true, allowed: true, scope: 'once' });
      await expect(page.locator('.gv-approval-card')).toHaveCount(0);

      networkGuard.assertNoBlockedRequests();
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  test('enables remote access, generates pairing QR & code, and pairs a second browser over live WebSocket', async ({ page, browser }, testInfo) => {
    const ownerNetworkGuard = await installLoopbackOnlyNetworkGuard(page.context(), 'owner');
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
    const companionContext = await browser.newContext(
      isPhone
        ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
        : { viewport: { width: 1440, height: 900 } },
    );
    const companionNetworkGuard = await installLoopbackOnlyNetworkGuard(companionContext, 'companion');

    try {
      // 1. Owner authenticates and opens Places -> Remote & Pairing.
      await page.goto(`${daemon.url}/?token=${encodeURIComponent(daemon.token)}`);
      await waitForConnected(page);

      await ensureSidebarVisible(page);
      await page.locator('aside.gv-sidebar nav.gv-dest-nav').getByRole('button', { name: 'Places', exact: false }).click();
      await expect(page.getByRole('heading', { name: 'Places, Automation & Infrastructure' })).toBeVisible();

      await page.getByRole('button', { name: /Remote & Pairing/i }).click();

      // Wait for either the module-enable gate or the pairing origin input to finish loading.
      const enableBtn = page.getByRole('button', { name: /Enable mod-remote-access/i });
      const originInput = page.getByLabel('Remote pairing base origin URL');
      await expect(enableBtn.or(originInput)).toBeVisible();
      if (await enableBtn.isVisible()) {
        await enableBtn.click();
      }

      await expect(originInput).toBeVisible();
      await originInput.fill(daemon.url);

      // 2. Generate a real 5-minute single-use pairing code and ISO 18004 QR SVG.
      await page.getByRole('button', { name: /Generate Pairing Code & QR/i }).click();

      const codeEl = page.locator('.gv-dest-root pre.gv-code').first();
      await expect(codeEl).toBeVisible();
      const pairingCode = (await codeEl.textContent())?.trim() ?? '';
      expect(pairingCode.length).toBeGreaterThanOrEqual(6);

      const qrImage = page.locator('img[alt="Pairing QR Code"]');
      await expect(qrImage).toBeVisible();
      const qrSrc = await qrImage.getAttribute('src');
      expect(qrSrc).toContain('data:image/svg+xml');

      // 3. Companion browser opens the `#pair=<code>` handoff link on the daemon origin.
      const companionPage = await companionContext.newPage();
      let companionPaired = false;
      companionPage.on('console', (msg) => {
        if (msg.type() !== 'error') return;
        const text = msg.text();
        // Before redeeming the pairing code, the daemon intentionally rejects the unauthenticated probe with 401.
        if (!companionPaired && (/401 \(Unauthorized\)/.test(text) || /HTTP Authentication failed/.test(text))) {
          return;
        }
        consoleErrors.push(`[companion] ${text}`);
      });
      companionPage.on('pageerror', (err) => {
        pageErrors.push(`[companion] ${err.message}`);
      });

      await companionPage.goto(`${daemon.url}/#pair=${encodeURIComponent(pairingCode)}`);

      // Verify the pairing code is scrubbed from the companion browser URL bar immediately.
      await expect.poll(() => companionPage.url()).not.toContain('pair=');
      expect(companionPage.url()).not.toContain(pairingCode);

      // Verify ConnectionGate opens at the pairing code with the code pre-populated and redeems cleanly.
      const redeemBtn = companionPage.getByRole('button', { name: 'Pair and Connect' });
      await expect(redeemBtn).toBeVisible();
      await expect(redeemBtn).toBeEnabled();
      await redeemBtn.click();

      // Companion browser connects live over WebSocket.
      await waitForConnected(companionPage);
      companionPaired = true;
      await ensureSidebarVisible(companionPage);
      await expect(companionPage.locator('aside.gv-sidebar .gv-pill-ok')).toHaveText('connected');

      // 4. Verify live daemon recorded the paired device.
      await expect
        .poll(async () => {
          const list = await daemon.rpc<PairedDeviceListResponse>('remote.listDevices');
          return list.devices.filter((d) => !d.revoked).length;
        })
        .toBe(1);

      ownerNetworkGuard.assertNoBlockedRequests();
      companionNetworkGuard.assertNoBlockedRequests();
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('\n')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
    } finally {
      await companionContext.close();
      await daemon.stop();
    }
  });
});
