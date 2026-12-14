/**
 * Resolves the active Playwright Test module from whichever installation is
 * present: local `node_modules/@playwright/test`, `node_modules/playwright`,
 * `NODE_PATH`, or the host mise Playwright installation.
 *
 * Node's native ESM resolver ignores `NODE_PATH`, whereas `createRequire`
 * respects it and loads the exact same CJS singleton (`playwright/test.js`)
 * that Playwright's CLI runner uses.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type * as PlaywrightTestModule from 'playwright/test';

export type { Browser, BrowserContext, Locator, Page, TestInfo } from 'playwright/test';

function loadPlaywrightTest(): typeof PlaywrightTestModule {
  const req = createRequire(import.meta.url);
  const candidates: string[] = [
    '@playwright/test',
    'playwright/test',
    join(
      homedir(),
      '.local',
      'share',
      'mise',
      'installs',
      'npm-playwright',
      'latest',
      'node_modules',
      'playwright',
      'test.js',
    ),
  ];

  let lastError: unknown;
  for (const candidate of candidates) {
    if (candidate.startsWith('/') && !existsSync(candidate)) continue;
    try {
      return req(candidate) as typeof PlaywrightTestModule;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Unable to locate Playwright Test (@playwright/test or playwright/test): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

const pw = loadPlaywrightTest();

export const test = pw.test;
export const expect = pw.expect;
export const devices = pw.devices;
export const defineConfig = pw.defineConfig;
