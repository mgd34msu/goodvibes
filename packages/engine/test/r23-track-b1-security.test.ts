// Proves: R23 Track B1 security fixes hold across B1-R23-1..B1-R23-6 and Shard B1 siblings:
//   B1-R23-1: triggers/validation refuses literal-separated overlapping quantifiers (`a+aa+`, `\S+a\S+`,
//     `a?aa?`) and unrolled overlapping alternation chains (`(?:a|aa)(?:a|aa)...`, `(?:a|)(?:a|)`) while
//     preserving legitimate trigger patterns.
//   B1-R23-2: web-search/providers/duckduckgo parseOrganicResults and stripTags parse valid DuckDuckGo Lite
//     HTML accurately and handle 120 KB unclosed `<a ` / 80 KB unclosed `<td ` / `<span ` payloads linearly.
//   B1-R23-3: Shard B1 trailing-quantifier helpers (transport, daemon-api, cloudflare, channels, cluster,
//     daemon, triggers, artifacts) normalize valid and adversarial 25 KB repeated-char inputs linearly.
//   B1-R23-4: control-plane/routes/calendar-composition joinIcs extracts top-level VEVENT blocks bounded
//     strictly by full lines, preserving events containing `END:VEVENT` in SUMMARY/LOCATION/DESCRIPTION,
//     preserving events at EOF without trailing newline, and scanning unclosed `BEGIN:VEVENT` lines linearly.
//   B1-R23-5: SQLiteStore, RecordLog, resolveNodeIdentity, and restoreStoreSnapshot create parent directories
//     with owner-only 0o700 mode, and restoreStoreSnapshot tightens restored live DBs and parked copies to
//     0o600 even when the snapshot or prior DB was 0o644.
//   B1-R23-6: daemon/service-manager-templates windowsTaskRun rejects `%`, `"`, and control chars in command
//     and args when env vars route through `cmd.exe /d /s /c`, quotes words containing `cmd.exe` metacharacters
//     (`&|<>^()!`), and quotes long backslash runs in `windowsWord` linearly.
// Red when: Any of B1-R23-1..B1-R23-6 or in-scope Shard B1 sibling guards regress.

import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { TriggerDefinitionError, validateRegexSource } from '../platform/src/platform/triggers/validation.js';
import { triggerSlug } from '../platform/src/platform/triggers/watch-definition.js';
import { createDuckDuckGoProvider } from '../platform/src/platform/web-search/providers/duckduckgo.js';
import { joinIcs } from '../platform/src/platform/control-plane/routes/calendar-composition.js';
import { SQLiteStore } from '../platform/src/platform/state/sqlite-store.js';
import { openRecordLog } from '../platform/src/platform/state/record-log.js';
import { openSqliteFile } from '../platform/src/platform/state/sqlite-file.js';
import { restoreStoreSnapshot, snapshotStoreFile } from '../platform/src/platform/state/store-snapshots.js';
import { resolveNodeIdentity } from '../platform/src/platform/cluster/identity.js';
import { renderWindowsCommand, windowsCreateArgs, type ManagedServiceDefinition } from '../platform/src/platform/daemon/service-manager-templates.js';
import { fromBase64Url, toBase64Url } from '../transport-core/src/relay/crypto.js';
import { normalizeBaseUrl as normalizeTransportBaseUrl } from '../transport-http/src/paths.js';
import { isPrivateNetworkHost } from '../transport-http/src/private-network.js';
import { deriveZoneHostname, normalizeHostname, stripTrailingSlash } from '../platform/src/platform/cloudflare/utils.js';
import { normalizeBaseUrl as normalizeDeliveryBaseUrl } from '../platform/src/platform/channels/delivery/shared.js';
import { ntfySurface } from '../platform/src/platform/cluster/surface-id.js';
import { lanHttpsInstallLink } from '../platform/src/platform/daemon/lan-https/page.js';
import { machineLabel } from '../platform/src/platform/daemon/lan-https/secure-address.js';
import { guessMimeType } from '../platform/src/platform/artifacts/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R23 Track B1 security fixes', () => {
  test('B1-R23-1: trigger regex admission refuses literal-separated overlapping quantifiers and overlapping alternation chains', () => {
    const refused = [
      `${'a+a'.repeat(12)}b`,
      `${'\\S+a'.repeat(12)}b`,
      `${'(?:a|aa)'.repeat(32)}b`,
      `${'a?a'.repeat(12)}b`,
      '(?:a|ab)(?:b|bc)',
      `${'(?:a|)'.repeat(12)}b`,
      '(?:|)',
      '[a-z]+a[a-z]+',
    ];
    for (const pattern of refused) {
      expect(() => validateRegexSource(pattern, 'extract.pattern'), pattern).toThrow(TriggerDefinitionError);
    }

    const accepted = [
      'ERROR|FATAL|PANIC',
      '(?:ERROR|WARN): (.+)',
      '(?:ERR|ERROR): (.+)',
      '(?:foo|for)(?:foo|for)',
      '^\\d+\\.\\d+\\.\\d+$',
      '^\\[(\\w+)\\]\\s+(\\d+)\\s+ms$',
      'cpu=([0-9]+(?:\\.[0-9]+)?)%',
      'error.*timeout',
      'https?://[\\w.-]+:\\d+',
      '[a-z0-9_-]{1,64}',
      '^(\\w+):\\s*(\\d+)$',
      '^\\s*[+-]?\\d+(?:\\.\\d+)?$',
    ];
    for (const pattern of accepted) {
      expect(validateRegexSource(pattern, 'extract.pattern'), pattern).toBeInstanceOf(RegExp);
    }
  });

  test('B1-R23-2: DuckDuckGo lite parser extracts valid results and handles unclosed tags linearly', async () => {
    const validHtml = [
      '<table>',
      '<tr><td valign="top">1.&nbsp;</td>',
      '<td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1" class="result-link">Example <b>Docs</b> &amp; Guide</a></td></tr>',
      '<tr><td></td><td class=\'result-snippet\'>Fast <em>linear</em> parsing &nbsp;works.</td></tr>',
      '<tr><td></td><td><span class="link-text">example.com/docs</span></td></tr>',
      '<tr><td valign=\'top\'>2. &nbsp;</td>',
      '<td><a class=\'result-link\' href="https://second.example/page">Second Result</a></td></tr>',
      '<tr><td></td><td class="result-snippet">Another snippet</td></tr>',
      '<tr><td></td><td><span class=\'link-text\'>second.example/page</span></td></tr>',
      '</table>',
    ].join('\n');

    const runWithHtml = async (html: string) => {
      const provider = createDuckDuckGoProvider({
        fetcher: async () => ({
          success: true,
          summary: { total: 1, succeeded: 1, failed: 0 },
          results: [{ url: 'https://lite.duckduckgo.com/lite/', status: 200, content: html }],
        }),
      });
      return provider.search({ query: 'test', includeInstantAnswer: false });
    };

    const valid = await runWithHtml(validHtml);
    expect(valid.results).toHaveLength(2);
    expect(valid.results[0]).toMatchObject({
      rank: 1,
      url: 'https://example.com/docs?a=1',
      title: 'Example Docs & Guide',
      snippet: 'Fast linear parsing works.',
      displayUrl: 'example.com/docs',
      domain: 'example.com',
    });
    expect(valid.results[1]).toMatchObject({
      rank: 2,
      url: 'https://second.example/page',
      title: 'Second Result',
      snippet: 'Another snippet',
      displayUrl: 'second.example/page',
      domain: 'second.example',
    });

    // Adversarial unclosed tag payloads (120 KB `<a `, 80 KB `<td `, `<span `, unclosed `<a>` and `<`).
    const unclosedAnchors = await runWithHtml(`No results ${'<a '.repeat(40_000)}`);
    expect(unclosedAnchors.results).toHaveLength(0);

    const unclosedCells = await runWithHtml(
      `<a class="result-link" href="https://example.com/one">One</a>${'<td '.repeat(20_000)}${'<span '.repeat(10_000)}`,
    );
    expect(unclosedCells.results).toHaveLength(1);
    expect(unclosedCells.results[0]?.title).toBe('One');
    expect(unclosedCells.results[0]?.snippet).toBeUndefined();
    expect(unclosedCells.results[0]?.displayUrl).toBeUndefined();

    const unclosedResultLinks = await runWithHtml(`No results ${'<a class="result-link">'.repeat(5_000)}`);
    expect(unclosedResultLinks.results).toHaveLength(0);

    const unclosedAnglesInSnippet = await runWithHtml(
      `<a class="result-link" href="https://example.com/two">Two</a><td class="result-snippet">${'<'.repeat(20_000)}tail</td>`,
    );
    expect(unclosedAnglesInSnippet.results).toHaveLength(1);
    expect(unclosedAnglesInSnippet.results[0]?.snippet?.endsWith('tail')).toBe(true);
  });

  test('B1-R23-3: Shard B1 linear trailing-character helpers handle normal and adversarial inputs', () => {
    const encoded = toBase64Url(new Uint8Array([1, 2, 3, 4]));
    expect(Array.from(fromBase64Url(`${encoded}==`))).toEqual([1, 2, 3, 4]);
    expect(() => fromBase64Url(`${'='.repeat(25_000)}!`)).toThrow();

    expect(normalizeTransportBaseUrl('https://example.com/api///')).toBe('https://example.com/api');
    expect(normalizeTransportBaseUrl(`https://example.com/${'/'.repeat(25_000)}end`)).toBe(`https://example.com/${'/'.repeat(25_000)}end`);

    expect(isPrivateNetworkHost('127.0.0.1...')).toBe(true);
    expect(isPrivateNetworkHost(`${'.'.repeat(25_000)}example.com`)).toBe(false);

    expect(stripTrailingSlash('https://example.com///')).toBe('https://example.com');
    expect(stripTrailingSlash(`${'/'.repeat(25_000)}x`)).toBe(`${'/'.repeat(25_000)}x`);
    expect(normalizeHostname('App.Example.COM...')).toBe('app.example.com');
    expect(normalizeHostname(`${'.'.repeat(25_000)}example.com`)).toBe(`${'.'.repeat(25_000)}example.com`);
    expect(deriveZoneHostname('---my-host---', 'example.com...')).toBe('my-host.example.com');
    expect(deriveZoneHostname(`${'-'.repeat(25_000)}a`, 'example.com')).toBe('a.example.com');

    expect(normalizeDeliveryBaseUrl('https://hook.example///')).toBe('https://hook.example');
    expect(normalizeDeliveryBaseUrl(`${'/'.repeat(25_000)}x`)).toBe(`${'/'.repeat(25_000)}x`);

    expect(ntfySurface('https://ntfy.sh///', 'alerts')).toEqual({ kind: 'ntfy', discriminator: 'https://ntfy.sh/alerts' });
    expect(lanHttpsInstallLink('https://192.168.1.5:8443///', 'AB:CD')).toContain('https://192.168.1.5:8443/');
    expect(triggerSlug(`${'-'.repeat(25_000)}watch`)).toBe('watch');
    expect(machineLabel(`${'-'.repeat(25_000)}box`, 'fallback')).toBe('box');
    expect(guessMimeType('report.PDF')).toBe('application/pdf');
    expect(guessMimeType(`${'.'.repeat(25_000)}`)).toBe('application/octet-stream');
  });

  test('B1-R23-4: joinIcs parses top-level VEVENT lines strictly without dropping or corrupting events', () => {
    const first = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:first-1',
      'SUMMARY:Mentions END:VCALENDAR in summary',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

    const secondWithEmbeddedMarkers = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:second-1',
      'SUMMARY:Meeting about END:VEVENT handling',
      'LOCATION:Room BEGIN:VEVENT / END:VEVENT',
      'DESCRIPTION:First line',
      ' END:VEVENT',
      'BEGIN:VALARM',
      'TRIGGER:-PT10M',
      'ACTION:DISPLAY',
      'DESCRIPTION:Reminder',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

    const joined = joinIcs(first, secondWithEmbeddedMarkers);
    expect(joined).toContain('UID:first-1');
    expect(joined).toContain('UID:second-1');
    expect(joined).toContain('SUMMARY:Meeting about END:VEVENT handling');
    expect(joined).toContain('LOCATION:Room BEGIN:VEVENT / END:VEVENT');
    expect(joined).toContain(' END:VEVENT\r\nBEGIN:VALARM');
    expect(joined.indexOf('UID:second-1')).toBeLessThan(joined.lastIndexOf('\r\nEND:VCALENDAR'));

    // Event at EOF with no trailing newline is preserved and cleanly terminated before END:VCALENDAR.
    const secondNoTrailingNewline = 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:eof-1\nSUMMARY:No final newline\nEND:VEVENT';
    const joinedEof = joinIcs('BEGIN:VCALENDAR\nEND:VCALENDAR\n', secondNoTrailingNewline);
    expect(joinedEof).toContain('BEGIN:VEVENT\nUID:eof-1\nSUMMARY:No final newline\nEND:VEVENT\nEND:VCALENDAR\n');

    // Adversarial unclosed BEGIN:VEVENT flood finishes linearly and leaves `first` intact.
    const flood = 'BEGIN:VEVENT\n'.repeat(20_000);
    expect(joinIcs(first, flood)).toBe(first);
  });

  test('B1-R23-5: state/cluster stores create 0o700 parent dirs and restoreStoreSnapshot tightens restored DBs to 0o600', async () => {
    const dir = makeTempDir('gv-r23-perms-');

    // SQLiteStore creates nested parent dir as 0o700 and DB file as 0o600.
    const sqliteDir = join(dir, 'sqlite-nested');
    const sqlitePath = join(sqliteDir, 'state.db');
    const store = new SQLiteStore(sqlitePath);
    try {
      await store.init((db) => {
        db.run('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
      });
      expect(statSync(sqliteDir).mode & 0o777).toBe(0o700);
      expect(statSync(sqlitePath).mode & 0o777).toBe(0o600);
    } finally {
      store.close();
    }

    // openRecordLog creates nested parent dir as 0o700 and log file as 0o600.
    const logDir = join(dir, 'log-nested');
    const logPath = join(logDir, 'events.jsonl');
    const log = openRecordLog<{ readonly id: string }>(logPath, { key: (r) => r.id, fsync: 'batch' });
    try {
      log.append({ id: 'one' });
      expect(statSync(logDir).mode & 0o777).toBe(0o700);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
    } finally {
      log.close();
    }

    // resolveNodeIdentity creates nested parent dir as 0o700 and node-id file as 0o600.
    const idDir = join(dir, 'cluster-nested');
    const identity = resolveNodeIdentity({ stateDirectory: idDir });
    expect(identity.created).toBe(true);
    expect(statSync(idDir).mode & 0o777).toBe(0o700);
    expect(statSync(identity.filePath).mode & 0o777).toBe(0o600);

    // restoreStoreSnapshot creates 0o700 target dir and tightens both restored DB and parked pre-restore copy to 0o600.
    const sourceDir = join(dir, 'snap-src');
    const sourceDbPath = join(sourceDir, 'items.db');
    const migrations = [{ toVersion: 1, up: (db: Database) => db.run('CREATE TABLE items (id TEXT PRIMARY KEY)') }];
    const opened = openSqliteFile(sourceDbPath, { migrations });
    opened.db.run("INSERT INTO items VALUES ('alpha')");
    opened.close();

    const snapshotPath = snapshotStoreFile(sourceDbPath, 'manual');
    expect(snapshotPath).not.toBeNull();
    // Simulate a legacy/world-readable 0o644 snapshot file.
    chmodSync(snapshotPath!, 0o644);
    expect(statSync(snapshotPath!).mode & 0o777).toBe(0o644);

    // Case A: restoring into a brand-new nested directory creates 0o700 dir and 0o600 live DB.
    const restoreDir = join(dir, 'restore-new');
    const restoredDbPath = join(restoreDir, 'items.db');
    restoreStoreSnapshot(restoredDbPath, snapshotPath!);
    expect(statSync(restoreDir).mode & 0o777).toBe(0o700);
    expect(statSync(restoredDbPath).mode & 0o777).toBe(0o600);

    // Case B: restoring over a 0o644 live DB tightens both the restored live DB and the parked copy to 0o600.
    chmodSync(restoredDbPath, 0o644);
    const secondRestore = restoreStoreSnapshot(restoredDbPath, snapshotPath!);
    expect(statSync(restoredDbPath).mode & 0o777).toBe(0o600);
    expect(secondRestore.keptCurrentAt).not.toBeNull();
    expect(existsSync(secondRestore.keptCurrentAt!)).toBe(true);
    expect(statSync(secondRestore.keptCurrentAt!).mode & 0o777).toBe(0o600);
  });

  test('B1-R23-6: Windows task command guards cmd.exe metacharacters, rejects %/quotes/control chars, and quotes backslashes linearly', () => {
    const baseDef: ManagedServiceDefinition = {
      name: 'goodvibes-daemon',
      description: 'GoodVibes daemon',
      command: 'C:\\GoodVibes\\goodvibes.exe',
      args: ['start', '--foreground'],
      workingDirectory: 'C:\\GoodVibes',
      env: {},
      restartOnFailure: true,
    };

    // Without env vars: clean words remain unquoted; long backslash runs quote linearly.
    const noEnvArgs = windowsCreateArgs(baseDef);
    expect(noEnvArgs[6]).toBe('C:\\GoodVibes\\goodvibes.exe start --foreground');

    const manySlashes = `${'\\'.repeat(25_000)} `;
    const quotedSlashes = windowsCreateArgs({ ...baseDef, args: [manySlashes] })[6];
    expect(quotedSlashes).toBe(`C:\\GoodVibes\\goodvibes.exe "${manySlashes}"`);

    // With env vars (`cmd.exe /d /s /c`): clean words stay unquoted, metachar words get quoted.
    const withCleanEnv = windowsCreateArgs({
      ...baseDef,
      env: { GOODVIBES_HOME: 'C:\\Users\\alice\\.goodvibes' },
    });
    expect(withCleanEnv[6]).toBe('cmd.exe /d /s /c "set "GOODVIBES_HOME=C:\\Users\\alice\\.goodvibes"&& C:\\GoodVibes\\goodvibes.exe start --foreground"');

    const withMetaPath = windowsCreateArgs({
      ...baseDef,
      command: 'C:\\Users\\R&D\\goodvibes.exe',
      args: ['start', '--label', 'a|b', '--out', 'x>y', '--group', '(1)', '--caret', 'a^b', '--bang', 'a!b'],
      env: { GOODVIBES_HOME: 'C:\\gv' },
    });
    expect(withMetaPath[6]).toBe(
      'cmd.exe /d /s /c "set "GOODVIBES_HOME=C:\\gv"&& "C:\\Users\\R&D\\goodvibes.exe" start --label "a|b" --out "x>y" --group "(1)" --caret "a^b" --bang "a!b""',
    );
    expect(renderWindowsCommand({
      ...baseDef,
      command: 'C:\\Users\\R&D\\goodvibes.exe',
      env: { GOODVIBES_HOME: 'C:\\gv' },
    })).toContain('schtasks /Create /SC ONLOGON /TN "goodvibes-daemon" /TR ');

    // With env vars: `%`, `"`, and control chars in command or args are rejected.
    const badWords = ['C:\\%TEMP%\\evil.exe', 'foo"&calc', 'bad\targ', 'bad\x01arg'];
    for (const bad of badWords) {
      expect(() => windowsCreateArgs({ ...baseDef, command: bad, env: { GOODVIBES_HOME: 'C:\\gv' } })).toThrow();
      expect(() => windowsCreateArgs({ ...baseDef, args: ['start', bad], env: { GOODVIBES_HOME: 'C:\\gv' } })).toThrow();
    }
  });
});
