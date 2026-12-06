// Proves: R25 Track B1 security fixes hold across B1-R25-1..B1-R25-5 and in-scope siblings:
//   B1-R25-1: triggers/validation bounds multiplicative ambiguous alternation branching across
//     disjoint literals, disjoint alphabets, nested overlapping alternations, and bounded
//     quantifiers while preserving safe trigger regexes (including disjoint multi-branch alternations).
//   B1-R25-2: payments/host/card-store creates the card metadata parent directory with mode 0o700
//     and the metadata file with mode 0o600 on POSIX.
//   B1-R25-3: runtime/session-spine/client writes the legacy fold completion marker with mode 0o600
//     on POSIX.
//   B1-R25-4: daemon/service-manager-templates redactDefinitionSecrets redacts single-quoted and
//     double-quoted systemd Environment= assignments and same-line/multi-line launchd
//     EnvironmentVariables <key>...</key><string>...</string> entries without corrupting outside keys.
//   B1-R25-5: triggers/extract applySteps guards property lookups with Object.hasOwn so prototype
//     keys ($.constructor, $.toString, $.__proto__, $.valueOf) return null, toJsonValue preserves
//     own __proto__ without mutating prototypes, and triggers/validation guards rejected kind maps.
// Red when: Any of B1-R25-1..B1-R25-5 or their in-scope siblings regress.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretsManager } from '../platform/src/platform/config/secrets.js';
import { DaemonCardStore } from '../platform/src/platform/payments/host/card-store.js';
import { foldLegacySpineStore } from '../platform/src/platform/runtime/session-spine/client.js';
import { redactDefinitionSecrets } from '../platform/src/platform/daemon/service-manager-templates.js';
import { runExtract, toJsonValue } from '../platform/src/platform/triggers/extract.js';
import {
  TriggerDefinitionError,
  validateAction,
  validateProbe,
  validateRegexSource,
} from '../platform/src/platform/triggers/validation.js';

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

describe('R25 Track B1 security fixes', () => {
  test('B1-R25-1: trigger regex admission blocks chained and quantified non-exclusive alternations while preserving safe alternations', () => {
    const disjointLiteralChain = `^${Array.from({ length: 25 }, () => '(?:a|[aA]|[aA0])').join('!')}$`;
    const disjointAlphabetChain = Array.from({ length: 10 }, (_, idx) => {
      const lower = String.fromCharCode(97 + idx);
      const upper = String.fromCharCode(65 + idx);
      return `(${lower}|[${lower}${upper}])`;
    }).join('');
    const manyOverlappingBranches = `(?:${Array.from({ length: 17 }, () => 'a').join('|')})`;
    const caseFoldedChain = Array.from({ length: 5 }, () => '(?:a|A)').join('!');

    const refused: readonly (readonly [string, string?])[] = [
      [disjointLiteralChain],
      [disjointAlphabetChain],
      ['(?:a|[aA])!(?:a|[aA])!(?:a|[aA])!(?:a|[aA])!(?:a|[aA])!'],
      [manyOverlappingBranches],
      ['(?:(?:a|[aA])|(?:[aA]|[aA0]))!(?:(?:a|[aA])|(?:[aA]|[aA0]))!(?:(?:a|[aA])|(?:[aA]|[aA0]))!'],
      ['(?:a|[aA]){1,10}'],
      ['(?:a|[aA]){10}'],
      ['(?:a|[aA]){25}'],
      ['(?:a|[aA])?!(?:a|[aA])?!(?:a|[aA])?!(?:a|[aA])?!(?:a|[aA])?!'],
      [caseFoldedChain, 'i'],
      [`(?i:${caseFoldedChain})`],
    ];

    for (const [pattern, flags] of refused) {
      expect(() => validateRegexSource(pattern, 'extract.pattern', flags), `${pattern} /${flags ?? ''}`).toThrow(TriggerDefinitionError);
    }

    const wideExclusiveAlternation = `^(?:${Array.from({ length: 20 }, (_, idx) => `kw${String(idx).padStart(2, '0')}`).join('|')}):\\s+(\\d+)$`;
    const accepted: readonly (readonly [string, string?])[] = [
      ['(?:ERR|ERROR): (.+)'],
      ['(?:foo|for)!(?:foo|for)!(?:foo|for)!(?:foo|for)!(?:foo|for)!'],
      ['^(?:ERR|ERROR|WARN|WARNING|INFO|INFO2|DEBUG|DEBUGGER):\\s+(\\S+)$'],
      [wideExclusiveAlternation],
      ['(?:a|[aA])!(?:b|[bB])!(?:c|[cC])!(?:d|[dD])'],
    ];

    for (const [pattern, flags] of accepted) {
      expect(validateRegexSource(pattern, 'extract.pattern', flags), `${pattern} /${flags ?? ''}`).toBeInstanceOf(RegExp);
    }
  });

  test('B1-R25-2: DaemonCardStore creates parent directory with mode 0o700 and metadata file with mode 0o600', async () => {
    if (process.platform === 'win32') return;
    const root = makeTempDir('gv-r25-card-store-');
    const manager = new SecretsManager({
      projectRoot: join(root, 'project'),
      globalHome: root,
      surfaceRoot: 'goodvibes',
      policy: 'require_secure',
    });
    const cardsDir = join(root, 'private-payments', 'cards');
    const cardsPath = join(cardsDir, 'payments-cards.json');
    const store = new DaemonCardStore({
      filePath: cardsPath,
      cvvHandling: () => 'prompt',
      secrets: {
        get: (key) => manager.get(key),
        set: async (key, value) => {
          await manager.set(key, value, { scope: 'daemon', medium: 'secure' });
        },
        delete: async (key) => {
          await manager.delete(key, { scope: 'daemon' });
        },
      },
    });

    await store.create({
      label: 'Fixture Card',
      kind: 'virtual',
      number: '4242'.repeat(4),
      expiryMonth: 7,
      expiryYear: 2029,
      cvv: '737',
      cardholderName: 'Pat Fixture',
      issuerCapMinorUnits: null,
    });

    expect(statSync(cardsDir).mode & 0o777).toBe(0o700);
    expect(statSync(cardsPath).mode & 0o777).toBe(0o600);
  });

  test('B1-R25-3: foldLegacySpineStore writes the completed fold marker with mode 0o600', () => {
    if (process.platform === 'win32') return;
    const root = makeTempDir('gv-r25-spine-marker-');
    const storePath = join(root, 'sessions.json');
    const markerPath = join(root, 'fold-marker.json');
    writeFileSync(
      storePath,
      JSON.stringify({ sessions: { 'sess-1': { id: 'sess-1', title: 'Old session', status: 'open' } } }),
    );

    const foldedIds: string[] = [];
    const result = foldLegacySpineStore(
      {
        foldLegacyRecords(records) {
          for (const rec of records) foldedIds.push(rec.sessionId);
        },
      },
      {
        storePath,
        markerPath,
        project: 'proj-r25',
      },
    );

    expect(result).toEqual({ folded: 1, skipped: false });
    expect(foldedIds).toEqual(['sess-1']);
    expect(statSync(markerPath).mode & 0o777).toBe(0o600);
  });

  test('B1-R25-4: redactDefinitionSecrets redacts single/double-quoted systemd Environment= and same-line launchd EnvironmentVariables', () => {
    const systemdUnit = [
      '[Service]',
      'ExecStart=/usr/local/bin/goodvibes-daemon start',
      'Environment=PLAIN_KEY=plain-secret-val',
      'Environment="DOUBLE_KEY=double-secret-val"',
      "Environment='SINGLE_KEY=single-secret-val'",
      "  Environment = 'SPACED_KEY=spaced-secret-val' 'SECOND=second-secret'",
    ].join('\n');

    const redactedSystemd = redactDefinitionSecrets(systemdUnit);
    expect(redactedSystemd).toContain('Environment=PLAIN_KEY=<redacted>');
    expect(redactedSystemd).toContain('Environment="DOUBLE_KEY=<redacted>');
    expect(redactedSystemd).toContain("Environment='SINGLE_KEY=<redacted>");
    expect(redactedSystemd).toContain("  Environment = 'SPACED_KEY=<redacted>");
    expect(redactedSystemd).not.toContain('plain-secret-val');
    expect(redactedSystemd).not.toContain('double-secret-val');
    expect(redactedSystemd).not.toContain('single-secret-val');
    expect(redactedSystemd).not.toContain('spaced-secret-val');
    expect(redactedSystemd).not.toContain('second-secret');
    expect(redactedSystemd).toContain('ExecStart=/usr/local/bin/goodvibes-daemon start');

    const launchdPlist = [
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key><string>sh.goodvibes.daemon</string>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>INLINE_ONE</key><string>inline-secret-1</string>',
      '    <key>INLINE_A</key><string>inline-secret-a</string><key>INLINE_B</key><string>inline-secret-b</string>',
      '    <key>MULTILINE_KEY</key>',
      '    <string>multiline-secret</string>',
      '  </dict>',
      '  <key>WorkingDirectory</key><string>/srv/goodvibes</string>',
      '</dict>',
      '</plist>',
    ].join('\n');

    const redactedLaunchd = redactDefinitionSecrets(launchdPlist);
    expect(redactedLaunchd).toContain('<key>Label</key><string>sh.goodvibes.daemon</string>');
    expect(redactedLaunchd).toContain('<key>INLINE_ONE</key><string>&lt;redacted&gt;</string>');
    expect(redactedLaunchd).toContain(
      '<key>INLINE_A</key><string>&lt;redacted&gt;</string><key>INLINE_B</key><string>&lt;redacted&gt;</string>',
    );
    expect(redactedLaunchd).toContain('<key>MULTILINE_KEY</key>\n    <string>&lt;redacted&gt;</string>');
    expect(redactedLaunchd).toContain('<key>WorkingDirectory</key><string>/srv/goodvibes</string>');
    expect(redactedLaunchd).not.toContain('inline-secret-1');
    expect(redactedLaunchd).not.toContain('inline-secret-a');
    expect(redactedLaunchd).not.toContain('inline-secret-b');
    expect(redactedLaunchd).not.toContain('multiline-secret');

    const singleLineBlock = '<key>EnvironmentVariables</key><dict><key>ONE_LINE</key><string>one-line-secret</string></dict><key>After</key><string>keep-me</string>';
    const redactedOneLine = redactDefinitionSecrets(singleLineBlock);
    expect(redactedOneLine).toBe('<key>EnvironmentVariables</key><dict><key>ONE_LINE</key><string>&lt;redacted&gt;</string></dict><key>After</key><string>keep-me</string>');
  });

  test('B1-R25-5: triggers extract blocks prototype lookups and validation guards rejected kind maps', () => {
    const payload = { status: 'ok', nested: { count: 3 } };

    for (const path of ['$.constructor', '$.toString', '$.__proto__', '$.valueOf', '$.hasOwnProperty', '$.nested.constructor', '$["__proto__"]']) {
      expect(runExtract({ kind: 'jsonpath', path }, payload), path).toBeNull();
    }
    for (const expression of ['.constructor', '.toString', '.__proto__', '.valueOf', '.nested.toString']) {
      expect(runExtract({ kind: 'jq-subset', expression }, payload), expression).toBeNull();
    }

    // Controls: genuine own properties still extract cleanly.
    expect(runExtract({ kind: 'jsonpath', path: '$.status' }, payload)).toBe('ok');
    expect(runExtract({ kind: 'jsonpath', path: '$.nested.count' }, payload)).toBe(3);
    expect(runExtract({ kind: 'jq-subset', expression: '.nested.count' }, payload)).toBe(3);

    // Sibling: toJsonValue preserves an own "__proto__" JSON key without mutating the object's prototype.
    const parsedWithOwnProto = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
    const normalized = toJsonValue(parsedWithOwnProto) as Record<string, unknown>;
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.hasOwn(normalized, '__proto__')).toBe(true);
    expect('polluted' in normalized).toBe(false);
    expect(runExtract({ kind: 'jsonpath', path: '$.__proto__.polluted' }, normalized as never)).toBe(true);

    // Sibling: validateProbe / validateAction treat prototype names as unknown kinds rather than reading Object.prototype functions.
    for (const protoKind of ['toString', 'constructor', 'valueOf']) {
      try {
        validateProbe({ kind: protoKind });
        expect.unreachable('expected TriggerDefinitionError');
      } catch (err) {
        expect(err).toBeInstanceOf(TriggerDefinitionError);
        expect((err as Error).message).toContain('must be one of');
      }
      try {
        validateAction({ kind: protoKind });
        expect.unreachable('expected TriggerDefinitionError');
      } catch (err) {
        expect(err).toBeInstanceOf(TriggerDefinitionError);
        expect((err as Error).message).toContain('must be one of');
      }
    }
  });
});
