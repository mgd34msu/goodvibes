import { existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from './e2e/support/pw.ts';

const SUPERVISOR_PORT = process.env['GV_E2E_SUPERVISOR_PORT'] ?? '4891';
const ARTIFACTS_ROOT = join(tmpdir(), 'goodvibes-web-e2e-artifacts');

/**
 * Resolve a local Chromium binary so Playwright runs cleanly offline on Linux
 * machines whose cached Chromium revision differs slightly from the Playwright
 * package's pinned revision.
 */
function resolveChromiumExecutablePath(): string | undefined {
  const explicit = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
  if (explicit && existsSync(explicit)) return explicit;

  const cacheRoots = [
    process.env['PLAYWRIGHT_BROWSERS_PATH'],
    join(homedir(), '.cache', 'ms-playwright'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p));

  for (const cacheRoot of cacheRoots) {
    let entries: string[];
    try {
      entries = readdirSync(cacheRoot);
    } catch {
      continue;
    }
    const chromiumDirs = entries
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => {
        const revA = Number.parseInt(a.slice('chromium-'.length), 10) || 0;
        const revB = Number.parseInt(b.slice('chromium-'.length), 10) || 0;
        return revB - revA;
      });
    for (const dir of chromiumDirs) {
      const candidates = [
        join(cacheRoot, dir, 'chrome-linux64', 'chrome'),
        join(cacheRoot, dir, 'chrome-linux', 'chrome'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  for (const systemBin of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (existsSync(systemBin)) return systemBin;
  }
  return undefined;
}

const chromiumExecutablePath = resolveChromiumExecutablePath();
const isolatedSupervisorHome = join(tmpdir(), `gv-web-e2e-supervisor-home-${process.pid}`);

const supervisorEnv: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && key !== 'GOODVIBES_DAEMON_HOME') {
    supervisorEnv[key] = value;
  }
}
supervisorEnv['GV_E2E_SUPERVISOR_PORT'] = SUPERVISOR_PORT;
supervisorEnv['HOME'] = isolatedSupervisorHome;
supervisorEnv['GOODVIBES_HOME'] = join(isolatedSupervisorHome, '.goodvibes', 'next');
supervisorEnv['GOODVIBES_TEST_ISOLATED'] = '1';
supervisorEnv['GV_E2E_SANDBOX_HOME'] = isolatedSupervisorHome;

export default defineConfig({
  testDir: './e2e',
  // Named *.e2e.ts (NOT *.test.ts) so `scripts/test.ts` never picks these up as Bun unit tests.
  testMatch: '**/*.e2e.ts',
  outputDir: join(ARTIFACTS_ROOT, 'test-output'),
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  workers: 2,
  reporter: [['list'], ['html', { outputFolder: join(ARTIFACTS_ROOT, 'report'), open: 'never' }]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  webServer: {
    command: 'bun --preload ../../scripts/test-network-guard.ts e2e/support/daemon-supervisor.ts',
    url: `http://127.0.0.1:${SUPERVISOR_PORT}/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    stdout: 'pipe',
    stderr: 'pipe',
    env: supervisorEnv,
  },
  use: {
    launchOptions: {
      args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1'],
      ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}),
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'phone',
      use: {
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
