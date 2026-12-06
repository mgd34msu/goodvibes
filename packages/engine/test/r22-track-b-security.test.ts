// Proves: R22 Track B security fixes hold across B1-R22-1..B1-R22-8, B2-R22-1..B2-R22-9,
// and Track B SQLite/ReDoS siblings:
//   B1-R22-1: triggers/validation refuses bounded/unbounded nested quantifiers, quantified alternations,
//     backreferences, adjacent overlapping quantifiers, multiple wildcards, and long optional chains while
//     preserving legitimate trigger patterns.
//   B1-R22-2 (+ siblings): openSqliteFile, CodeIndexStore, and MemoryVectorStore create new SQLite files
//     with owner-only mode 0o600 (and 0o700 newly created parent dirs) so pre-migration snapshots inherit
//     0o600/0o700 automatically without manual chmod.
//   B1-R22-3: state/memory-file-projection normalizeSummary collapses line breaks linearly and preserves
//     internal multi-space runs.
//   B1-R22-4: payments/notice-delivery readPaymentReply and daemon/work-proposal-reply proposalAnswerLiterally
//     strip trailing punctuation linearly.
//   B1-R22-5: channels/reply-render strips valid fenced completion reports and handles repeated unclosed
//     ```json\n{ openers linearly.
//   B1-R22-6: daemon/lan-https own-certificate checkCertificatePair and readOwnCertificate parse PEM blocks
//     linearly and bound oversized certificate/key file reads.
//   B1-R22-7: daemon/fatal-boot-report describeFatalFailure collapses multiline errors linearly and bounds
//     redaction work; daemon/control-plane-dispatch pathParamsOf handles long slash runs linearly.
//   B1-R22-8: cluster/udp-transport UdpClusterTransport.start cleans up socket and resets state on bind failure.
//   B2-R22-1..B2-R22-9: caldav-parse, knowledge extractors/readability/pdf, email quoted-printable & notice
//     URL defanging, providers rate-limit-headers, integrations/ntfy, voice local-failure-reading, and
//     Track B ReDoS siblings handle valid and adversarial payloads accurately and linearly.
// Red when: Any of B1-R22-1..B1-R22-8, B2-R22-1..B2-R22-9, or sibling guards regress.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { TriggerDefinitionError, validateRegexSource } from '../platform/src/platform/triggers/validation.js';
import { openSqliteFile } from '../platform/src/platform/state/sqlite-file.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { CodeIndexStore } from '../platform/src/platform/state/code-index-store.js';
import { SqliteVecMemoryIndex } from '../platform/src/platform/state/memory-vector-store.js';
import { MemoryEmbeddingProviderRegistry } from '../platform/src/platform/state/memory-embeddings.js';
import { normalizeSummary } from '../platform/src/platform/state/memory-file-projection.js';
import { readPaymentReply } from '../platform/src/platform/payments/notice-delivery.js';
import { proposalAnswerLiterally } from '../platform/src/platform/daemon/work-proposal-reply.js';
import { renderWithoutCompletionReport } from '../platform/src/platform/channels/reply-render.js';
import { checkCertificatePair, readOwnCertificate } from '../platform/src/platform/daemon/lan-https/own-certificate.js';
import { describeFatalFailure } from '../platform/src/platform/daemon/fatal-boot-report.js';
import { UdpClusterTransport } from '../platform/src/platform/cluster/udp-transport.js';
import { parseMultistatus } from '../platform/src/platform/google/caldav-parse.js';
import { extractKnowledgeArtifact } from '../platform/src/platform/knowledge/extractors.js';
import { decodeCompleteTextPart } from '../platform/src/platform/email/imap-bodystructure-complete.js';
import { renderNoticeForChannel } from '../platform/src/platform/email/inbound-notice-channels.js';
import { parseOpenAiResetDurationMs } from '../platform/src/platform/providers/rate-limit-headers.js';
import { containsWildcardHostUrl } from '../platform/src/platform/integrations/ntfy.js';
import { structuredLocalEngineFailure } from '../platform/src/platform/voice/providers/local-failure-reading.js';
import { normalizeDomain } from '../platform/src/platform/google/signup-address.js';
import { extractVerification } from '../platform/src/platform/google/verification-extraction.js';
import { pathParamsOfTemplate } from '../platform/src/platform/daemon/http/route-manifest.js';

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

describe('R22 Track B security fixes', () => {
  test('B1-R22-1: trigger regex admission refuses ReDoS shapes and accepts safe patterns', () => {
    const refused = [
      '(a+){1,40}$',
      '(a{1,5})+$',
      '(a{2,5}){2,5}$',
      '(a|aa)+$',
      '((a|aa)){1,20}$',
      '(\\w+).*?\\1$',
      '(?<w>\\w+).*?\\k<w>$',
      'a+a+a+a+$',
      '(a+)(a+)$',
      'a+b?a+$',
      '\\S+\\s*\\S+$',
      '(a?)+$',
      '.*foo.*bar$',
      'a?a?a?a?a?a?a?a?a?aaaaaaaaa$',
      'a{1,5000}$',
    ];
    for (const pattern of refused) {
      expect(() => validateRegexSource(pattern, 'extract.pattern')).toThrow(TriggerDefinitionError);
    }

    const accepted = [
      'ERROR|FATAL|PANIC',
      '(?:ERROR|WARN): (.+)',
      '^\\d+\\.\\d+\\.\\d+$',
      '^\\[(\\w+)\\]\\s+(\\d+)\\s+ms$',
      'cpu=([0-9]+(?:\\.[0-9]+)?)%',
      'error.*timeout',
      'https?://[\\w.-]+:\\d+',
      '[a-z0-9_-]{1,64}',
      '^(\\w+):\\s*(\\d+)$',
      '^\\s*[+-]?\\d+(?:\\.\\d+)?$',
      '[a-z\\1]',
    ];
    for (const pattern of accepted) {
      expect(validateRegexSource(pattern, 'extract.pattern')).toBeInstanceOf(RegExp);
    }
  });

  test('B1-R22-2 (+ SQLite siblings): file-backed SQLite stores create private 0o600 DBs and 0o700 dirs automatically', async () => {
    const dir = makeTempDir('gv-r22-sqlite-');
    const nestedDir = join(dir, 'private-store');
    const dbPath = join(nestedDir, 'store.db');
    const v1 = [{ toVersion: 1, up: (db: Database) => db.run('CREATE TABLE items (id TEXT PRIMARY KEY)') }];
    const initial = openSqliteFile(dbPath, { migrations: v1 });
    initial.db.run("INSERT INTO items VALUES ('one')");
    initial.close();

    // Without any manual chmodSync, DB is 0o600 and newly created parent dir is 0o700.
    expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    // Pre-migration snapshot automatically sees privateStore=true and locks snapshot + dir down.
    const v2 = [...v1, { toVersion: 2, up: (db: Database) => db.run('ALTER TABLE items ADD COLUMN note TEXT') }];
    const migrated = openSqliteFile(dbPath, { migrations: v2 });
    const snapshotPath = migrated.snapshotPath;
    migrated.close();
    expect(snapshotPath).not.toBeNull();
    expect(existsSync(snapshotPath!)).toBe(true);
    expect(statSync(snapshotPath!).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(snapshotPath!)).mode & 0o777).toBe(0o700);

    // Sibling SQLite stores in state/: CodeIndexStore and SqliteVecMemoryIndex also create 0o600 DBs.
    const configManager = new ConfigManager({
      configDir: join(dir, 'config'),
      workingDir: dir,
      homeDir: join(dir, 'home'),
      surfaceRoot: 'goodvibes',
      daemonTierPath: join(dir, 'daemon', 'settings.json'),
      ownsDaemonTier: true,
    });
    const embeddings = new MemoryEmbeddingProviderRegistry({ configManager });
    const codeDbPath = join(dir, 'code-idx', 'index.db');
    const codeStore = new CodeIndexStore(dir, codeDbPath, embeddings);
    try {
      await codeStore.init();
      expect(statSync(dirname(codeDbPath)).mode & 0o777).toBe(0o700);
      expect(statSync(codeDbPath).mode & 0o777).toBe(0o600);
    } finally {
      codeStore.close();
    }

    const memVecDbPath = join(dir, 'mem-vec', 'vectors.db');
    const memVecStore = new SqliteVecMemoryIndex(memVecDbPath, undefined, embeddings);
    try {
      await memVecStore.init();
      expect(statSync(dirname(memVecDbPath)).mode & 0o777).toBe(0o700);
      expect(statSync(memVecDbPath).mode & 0o777).toBe(0o600);
    } finally {
      memVecStore.close();
    }
  });

  test('B1-R22-3 & B1-R22-4: normalizeSummary, readPaymentReply, and proposalAnswerLiterally preserve behavior linearly', async () => {
    expect(normalizeSummary('  hello  world  ')).toBe('hello  world');
    expect(normalizeSummary('  hello  world \n  foo \r\n\u2028  bar  ')).toBe('hello  world foo bar');
    expect(normalizeSummary(`${' '.repeat(25_000)}done`)).toBe('done');

    expect(await readPaymentReply('approve!!!', 'approval', 'Buy widget?')).toBe('approve');
    expect(await readPaymentReply('deny. .', 'approval', 'Buy widget?')).toBe('deny');
    expect(await readPaymentReply('go!!', 'veto', 'Buy widget?')).toBe('acknowledge');
    expect(await readPaymentReply(`${'.'.repeat(25_000)}approve`, 'approval', 'Buy widget?')).toBeNull();

    expect(proposalAnswerLiterally('  yes!!!  ')).toBe('approve');
    expect(proposalAnswerLiterally('no...')).toBe('reject');
    expect(proposalAnswerLiterally(`${'.'.repeat(25_000)}yes`)).toBe('unsure');
  });

  test('B1-R22-5, B1-R22-6, B1-R22-7: reply-render, own-certificate, fatal-boot-report, and route-manifest handle adversarial payloads', () => {
    const withReport = 'Intro\n```json\n{"version":1,"archetype":"worker","summary":"Task done"}\n```\nOutro';
    expect(renderWithoutCompletionReport(withReport)).toBe('Intro\nTask done\nOutro');
    const unclosedFences = '```json\n{'.repeat(4_000);
    expect(renderWithoutCompletionReport(unclosedFences)).toBe(unclosedFences);

    const repeatedPem = '-----BEGIN CERTIFICATE-----'.repeat(4_000);
    const pemCheck = checkCertificatePair(repeatedPem, '', 'stamp');
    expect(pemCheck.ok).toBe(false);
    expect(pemCheck.problem).toContain('holds no certificate');

    // Oversized own-certificate file is refused cleanly by bounded read.
    const dir = makeTempDir('gv-r22-cert-');
    const bigCert = join(dir, 'big.pem');
    const smallKey = join(dir, 'key.pem');
    writeFileSync(bigCert, 'A'.repeat(1_100_000));
    writeFileSync(smallKey, 'B');
    const oversized = readOwnCertificate({ certFile: bigCert, keyFile: smallKey });
    expect(oversized.ok).toBe(false);
    expect(oversized.problem).toContain('larger than');

    const fatal = describeFatalFailure(new Error(`line1  \n  line2\r\n  line3${'.'.repeat(10)}`));
    expect(fatal).toContain('line1 line2 line3');
    const hugeFatal = describeFatalFailure(new Error(`${' '.repeat(25_000)}boom`));
    expect(hugeFatal.endsWith('…')).toBe(true);

    expect(pathParamsOfTemplate('/api/items/{id}', '/api/items/abc///')).toEqual({ id: 'abc' });
    expect(pathParamsOfTemplate('/api/items/{id}', `${'/'.repeat(10_000)}x`)).toBeUndefined();
  });

  test('B1-R22-8: UdpClusterTransport.start cleans up socket and resets state on bind failure', async () => {
    const transport = new UdpClusterTransport({
      multicastGroup: '239.255.77.77',
      port: 70_000,
      peers: [],
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await expect(transport.start(() => {})).rejects.toThrow();
    // Because this.socket was reset to null on failure, a second start() does NOT silently return early.
    await expect(transport.start(() => {})).rejects.toThrow();
  });

  test('B2-R22-1..B2-R22-9 (+ siblings): XML/CalDAV, knowledge, email, rate-limit, ntfy, voice, and Google helpers parse accurately and linearly', async () => {
    // B2-R22-1: caldav-parse findClosingTag monotonic closeGt cache.
    const adversarialCaldav = `<D:multistatus xmlns:D="DAV:"><D:response>${'</'.repeat(8_000)}>`;
    const caldavResult = parseMultistatus(adversarialCaldav);
    expect(caldavResult).toHaveLength(1);
    expect(caldavResult[0]?.href).toBe('');
    expect(caldavResult[0]?.props).toEqual({});

    // B2-R22-2 & B2-R22-3: knowledge cleanText trailing-space collapse and xmlAttributes.
    const txtExtracted = await extractKnowledgeArtifact(
      { id: 'r22-txt', mimeType: 'text/plain', filename: 'spaces.txt' },
      Buffer.from(`alpha  beta   \n\n\n${' '.repeat(25_000)}!`, 'utf8'),
    );
    expect(txtExtracted.excerpt).toContain('alpha beta');
    expect(txtExtracted.excerpt).toContain('!');

    // B2-R22-4: email quotedPrintable linear trailing whitespace strip.
    const qpNormal = 'Hello   \r\nWorld\t \nLine=3D3  ';
    const decodedNormal = decodeCompleteTextPart(qpNormal, {
      section: '1',
      type: 'text',
      subtype: 'plain',
      filename: '',
      encoding: 'quoted-printable',
      charset: 'utf-8',
      sizeBytes: Buffer.byteLength(qpNormal, 'utf8'),
      isAttachment: false,
    });
    expect(decodedNormal).toBe('Hello\r\nWorld\nLine=3');

    const qpAdversarial = `${' '.repeat(25_000)}a`;
    const decodedAdversarial = decodeCompleteTextPart(qpAdversarial, {
      section: '1',
      type: 'text',
      subtype: 'plain',
      filename: '',
      encoding: 'quoted-printable',
      charset: 'utf-8',
      sizeBytes: Buffer.byteLength(qpAdversarial, 'utf8'),
      isAttachment: false,
    });
    expect(decodedAdversarial).toBe(qpAdversarial);

    // B2-R22-5: email inbound-notice-channels defangUrlForms preserves defanging and runs linearly.
    const defanged = renderNoticeForChannel(
      { title: [{ kind: 'untrusted', text: 'Check https://evil.example/verify and bad.example/go?x=1' }], fields: [] },
      'telegram',
    );
    expect(defanged).toContain('https://\u200bevil.example\u200b/verify');
    expect(defanged).toContain('bad.example\u200b/go?x=1');
    const longHostNotice = renderNoticeForChannel(
      { title: [{ kind: 'untrusted', text: 'a.'.repeat(10_000) }], fields: [] },
      'telegram',
    );
    expect(longHostNotice.length).toBe(20_000);

    // B2-R22-7: providers rate-limit-headers parseOpenAiResetDurationMs.
    expect(parseOpenAiResetDurationMs('1h2m3.5s')).toBe(3_723_500);
    expect(parseOpenAiResetDurationMs('500ms')).toBe(500);
    expect(parseOpenAiResetDurationMs('6m0s')).toBe(360_000);
    expect(parseOpenAiResetDurationMs(`${'1'.repeat(25_000)}x`)).toBeUndefined();

    // B2-R22-8: integrations/ntfy containsWildcardHostUrl.
    expect(containsWildcardHostUrl('Open http://0.0.0.0:8080/app')).toBe(true);
    expect(containsWildcardHostUrl('Open http://127.0.0.1:8080/app')).toBe(false);
    expect(containsWildcardHostUrl('a'.repeat(25_000))).toBe(false);

    // B2-R22-9: voice local-failure-reading ONNXRuntimeError per-line scan.
    expect(structuredLocalEngineFailure({ stderr: 'E [ONNXRuntimeError] : 1 : INVALID_PROTOBUF' }).kind).toBe('model-load-incompatible');
    expect(structuredLocalEngineFailure({ stderr: 'E [ONNXRuntimeError] : 1 : OK\nINVALID_PROTOBUF' }).kind).toBe('failed');
    expect(structuredLocalEngineFailure({ stderr: 'ONNXRuntimeError]'.repeat(5_000) }).kind).toBe('failed');

    // Siblings: Google normalizeDomain & verification-extraction trailing punctuation.
    expect(normalizeDomain('Example.COM...')).toBe('example.com');
    expect(normalizeDomain(`${'.'.repeat(25_000)}example.com`)).toBe(`${'.'.repeat(25_000)}example.com`);
    const verification = extractVerification(
      { messageId: 'msg-r22', deliveredTo: null, toHeaderClaim: '', from: 'noreply@example.com', subject: 'Verify', body: `Click https://example.com/verify?t=1... and https://example.com/${'.'.repeat(10_000)}a` },
      {
        id: 'exp-r22',
        kind: 'signup',
        serviceDomain: 'example.com',
        recipientAddress: 'owner@example.com',
        purpose: 'signup test',
        openedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:15:00.000Z',
        authority: 'evidence-only',
      },
    );
    expect(verification.artifact.kind).toBe('link');
  });
});
