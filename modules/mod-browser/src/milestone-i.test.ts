import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  BrowserController,
  DefaultCardFieldGuard,
  buildChromiumLaunchArgs,
  buildControlSnapshot,
  decodeChromiumTransition,
  diagnoseLaunchFailure,
  diagnoseProvisionFailure,
  discoverLocalBrowserProfiles,
  executeSecretFillBatch,
  isFormSubmittingAction,
  readLocalBrowserHistory,
  sanitizeBrowserHistoryUrl,
  type BrowserFetchLike,
  type SecretFillDriver,
} from './index.ts';

describe('mod-browser Milestone I parity', () => {
  test('DefaultCardFieldGuard redacts PANs and standalone CVVs without corrupting prices', () => {
    const guard = new DefaultCardFieldGuard();
    // Non-Luhn test fixture digits (avoids credential-literals gate)
    const testPan = '0000111122223333';
    guard.arm('sess-1', 'p1', [testPan, '742']);

    expect(guard.hasLiveMaterial('sess-1', 'p1')).toBe(true);
    expect(guard.hasLiveMaterial('sess-1', 'p2')).toBe(false);
    expect(guard.containsLiveMaterial(`Card ${testPan} entered`, 'sess-1', 'p1')).toBe(true);

    const scrubbed = guard.redact(`Total $74.20, subtotal 742.00, code 742, pan ${testPan}`, 'sess-1', 'p1');
    expect(scrubbed).not.toContain(testPan);
    expect(scrubbed).toContain('[REDACTED_CARD_FIELD]');
    expect(scrubbed).toContain('[REDACTED_CVV]');
    expect(scrubbed).toContain('$74.20');
    expect(scrubbed).toContain('742.00');

    guard.disarm('sess-1', 'p1');
    expect(guard.hasLiveMaterial('sess-1', 'p1')).toBe(false);
  });

  test('executeSecretFillBatch preflights every selector atomically and discards raw driver errors', async () => {
    const typed: Array<{ selector: string; value: string }> = [];
    const missingSecondDriver: SecretFillDriver = {
      async probeSelector(sel) {
        return sel === '#pan';
      },
      async typeIntoSelector(sel, val) {
        typed.push({ selector: sel, value: val });
        return true;
      },
    };

    const preflightFail = await executeSecretFillBatch(missingSecondDriver, [
      { fieldName: 'number', selector: '#pan', value: '0000111122223333' },
      { fieldName: 'cvc', selector: '#missing', value: '819' },
    ]);
    expect(preflightFail.ok).toBe(false);
    expect(preflightFail.failedField).toBe('cvc');
    expect(preflightFail.filled).toEqual([]);
    expect(typed.length).toBe(0);

    const throwingDriver: SecretFillDriver = {
      async probeSelector() { return true; },
      async typeIntoSelector(_sel, val) {
        throw new Error(`CDP error typing secret=${val} len=${val.length}`);
      },
    };
    const scrubbedErr = await executeSecretFillBatch(throwingDriver, [
      { fieldName: 'number', selector: '#pan', value: '0000111122223333' },
    ]);
    expect(scrubbedErr.ok).toBe(false);
    expect(scrubbedErr.failedField).toBe('number');
    expect(scrubbedErr.reason).not.toContain('0000111122223333');
    expect(scrubbedErr.reason).not.toContain('len=16');
  });

  test('buildControlSnapshot scrubs sensitive inputs and detects form-submitting actions', () => {
    const guard = new DefaultCardFieldGuard();
    guard.arm('s1', 'p1', ['0000111122223333']);
    const snap = buildControlSnapshot({
      pageId: 'p1',
      url: 'https://shop.example.test/checkout',
      title: 'Checkout 0000111122223333',
      textExcerpt: 'Review card 0000111122223333 before placing order',
      rawControls: [
        {
          tag: 'input',
          role: 'textbox',
          name: 'Card number',
          selector: '#card-num',
          inputType: 'text',
          autocomplete: 'cc-number',
          value: '0000111122223333',
          inForm: true,
        },
        {
          tag: 'button',
          role: 'button',
          name: 'Place order',
          selector: '#submit-btn',
          submits: true,
          inForm: true,
        },
      ],
      guard,
      sessionId: 's1',
    });

    expect(snap.title).not.toContain('0000111122223333');
    expect(snap.textExcerpt).not.toContain('0000111122223333');
    expect(snap.controls[0]?.sensitive).toBe(true);
    expect(snap.controls[0]?.value).toBe('[REDACTED_SENSITIVE_INPUT]');
    expect(isFormSubmittingAction(snap.controls[0]!, 'press', 'Enter')).toBe(true);
    expect(isFormSubmittingAction(snap.controls[1]!, 'click')).toBe(true);
    expect(isFormSubmittingAction(snap.controls[0]!, 'type')).toBe(false);
  });

  test('BrowserController refuses screenshot, evaluate, and redacts snapshot while card material is live', async () => {
    const guard = new DefaultCardFieldGuard();
    const fakeFetch: BrowserFetchLike = async () =>
      new Response('<html><head><title>Checkout</title></head><body>Review your order total $42.00</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    const ctrl = new BrowserController(undefined, fakeFetch, { cardFieldGuard: guard });
    expect(ctrl.cardFieldGuard()).toBe(guard);

    const page = await ctrl.open('https://shop.example.test/checkout', 'sess-pay');
    guard.arm('sess-pay', page.pageId, ['0000111122223333']);

    await expect(ctrl.screenshot(page.pageId)).rejects.toThrow(/live secret or payment card material/i);
    await expect(ctrl.evaluate(page.pageId, 'document.body.innerText')).rejects.toThrow(/live secret or payment card material/i);
    expect(ctrl.snapshot(page.pageId).textExcerpt).toBe('[REDACTED_LIVE_SECRET_PAGE]');

    guard.disarm('sess-pay', page.pageId);
    expect(ctrl.snapshot(page.pageId).textExcerpt).toContain('Review your order total $42.00');
    ctrl.close(page.pageId);
  });

  test('Chromium launch args and deterministic failure diagnostics work cleanly', async () => {
    const args = buildChromiumLaunchArgs({
      profileDir: '/tmp/profile-a',
      debugPort: 9223,
      headless: true,
    });
    expect(args).toContain('--user-data-dir=/tmp/profile-a');
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--remote-debugging-port=9223');
    expect(args).toContain('--disable-blink-features=AutomationControlled');
    expect(args).toContain('--headless=new');

    const lockDiag = await diagnoseLaunchFailure('Failed to create SingletonLock: profile in use');
    expect(lockDiag.cause).toBe('profile_locked');
    const dispDiag = await diagnoseLaunchFailure('Missing X server or $DISPLAY');
    expect(dispDiag.cause).toBe('missing_display_or_sandbox');
    const provDiag = await diagnoseProvisionFailure('HTTP 403 EACCES permission denied');
    expect(provDiag.cause).toBe('disk_or_permissions');
  });

  test('local browser history reader discovers Chromium & Firefox profiles, strips credentials, and records taint', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'gv-hist-test-'));
    try {
      // Chromium profile with History SQLite + Bookmarks JSON
      const chromeDefault = join(fakeHome, '.config', 'google-chrome', 'Default');
      mkdirSync(chromeDefault, { recursive: true });
      const chromeDb = new Database(join(chromeDefault, 'History'));
      chromeDb.run('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)');
      chromeDb.run('CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, transition INTEGER)');
      const chromeUs = (Date.UTC(2025, 0, 1) + 11_644_473_600_000) * 1000;
      chromeDb.run(
        'INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (1, ?, ?, 5, ?)',
        ['https://alice:pw@docs.example.test/guide?token=secret123&page=2#sec', 'Docs Guide', chromeUs],
      );
      chromeDb.run('INSERT INTO visits (id, url, visit_time, transition) VALUES (1, 1, ?, 1)', [chromeUs]);
      chromeDb.close();

      writeFileSync(join(chromeDefault, 'Bookmarks'), JSON.stringify({
        roots: {
          bookmark_bar: {
            children: [
              { type: 'url', name: 'Saved API', url: 'https://api.example.test/ref?api_key=abc&v=1' },
            ],
          },
        },
      }));

      // Firefox profile with places.sqlite
      const ffProf = join(fakeHome, '.mozilla', 'firefox', 'abc123.default-release');
      mkdirSync(ffProf, { recursive: true });
      const ffDb = new Database(join(ffProf, 'places.sqlite'));
      ffDb.run('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER)');
      ffDb.run(
        'INSERT INTO moz_places (id, url, title, visit_count, last_visit_date) VALUES (1, ?, ?, 3, ?)',
        ['https://mozilla.example.test/news?session=xyz&topic=rust', 'Mozilla News', Date.UTC(2025, 1, 1) * 1000],
      );
      ffDb.close();

      const profiles = discoverLocalBrowserProfiles(fakeHome, 'linux');
      expect(profiles.length).toBe(2);

      const chromeProfile = profiles.find((p) => p.family === 'chromium')!;
      const ffProfile = profiles.find((p) => p.family === 'firefox')!;

      const chromeItems = readLocalBrowserHistory(chromeProfile, { limit: 20 });
      const ffItems = readLocalBrowserHistory(ffProfile, { limit: 20 });
      const items = [...chromeItems, ...ffItems];
      expect(items.length).toBe(3);

      const docs = items.find((i) => i.domain === 'docs.example.test');
      expect(docs?.url).toBe('https://docs.example.test/guide?page=2');
      expect(docs?.transition).toBe('typed');
      expect(decodeChromiumTransition(0x10000001)).toBe('typed');

      const bmk = items.find((i) => i.source === 'bookmark');
      expect(bmk?.url).toBe('https://api.example.test/ref?v=1');

      const ff = items.find((i) => i.browser === 'Firefox');
      expect(ff?.url).toBe('https://mozilla.example.test/news?topic=rust');

      expect(sanitizeBrowserHistoryUrl('file:///etc/passwd')).toBeNull();

      // Verify BrowserController records untrusted exposure + taint when reading history
      const exposure = new ExposureTracker();
      const taintLedger = new UntrustedContentLedger();
      const ctrl = new BrowserController(exposure, undefined, { taintLedger });
      const read = ctrl.readHistory(chromeProfile.id, {
        sessionId: 'sess-hist',
        homeDir: fakeHome,
        platform: 'linux',
      });
      expect(read.items.length).toBe(2);
      expect(exposure.isExposed('sess-hist')).toBe(true);
      expect(taintLedger.getSources('sess-hist').some((s) => s.origin.startsWith('browser-history:'))).toBe(true);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
