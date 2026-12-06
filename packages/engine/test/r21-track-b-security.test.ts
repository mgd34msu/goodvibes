// Proves: R21 Track B security fixes hold across B1-R21-2 and B2-1..B2-12 plus blast-radius guards:
//   B1-R21-2: Pre-migration SQLite snapshots inherit 0o600 owner-only mode, tighten snapshot dir to 0o700, and publish atomically with no leftover .partial-* files.
//   B2-1 & B2-8: google/caldav-parse parses self-closing elements with attributes accurately and scans unclosed tags linearly.
//   B2-2: knowledge extractors/readability/pdf cleanText and angle-tag stripping handle unclosed `<` and space runs linearly.
//   B2-3: knowledge/pdf-extractor fallback literal string extraction handles balanced, nested, salvaged, and unclosed `(` streams linearly.
//   B2-5 + blast radius: email IMAP FLAGS/SECTION_MARKER/extractFetchSectionBytes and sender-claim parse cleanly without quadratic backtracking.
//   B2-6: integrations/slack slackMentionedUserIds parses mentions and handles unclosed `<@A|` linearly.
//   B2-7: intelligence/import-graph extracts relative specifiers across multi-line/re-export/alias forms and handles repeated `import ` linearly.
//   B2-9: providers/tool-formats extractTextToolCalls parses valid delimiter variants and handles unclosed sentinels linearly.
//   B2-10: mcp/server/workspace-providers extracts template parameters and handles unclosed `${A:-` linearly.
//   B2-11 + blast radius: google/browser-readings rejects private iCal URLs and handles repeated `/calendar/ical/` linearly.
//   B2-12: voice/spoken-turn/speech-markdown strips links, images, and bold underscores accurately and handles unclosed markers linearly.
// Red when: Any of B1-R21-2, B2-1..B2-3, B2-5..B2-12, or the sibling blast-radius fixes regress.

import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { openSqliteFile } from '../platform/src/platform/state/sqlite-file.js';
import { snapshotStoreFile, storeSnapshotDir } from '../platform/src/platform/state/store-snapshots.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { ControlPlaneGateway } from '../platform/src/platform/control-plane/gateway.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { DaemonListenerController } from '../platform/src/platform/daemon/facade-listener.js';
import { DaemonTransportEventsHelper } from '../platform/src/platform/daemon/transport-events.js';
import type { ResolvedDaemonFacadeRuntime } from '../platform/src/platform/daemon/facade-types.js';
import type { DaemonControlPlaneHelper } from '../platform/src/platform/daemon/control-plane.js';
import type { DaemonSurfaceDeliveryHelper } from '../platform/src/platform/daemon/surface-delivery.js';
import { createJudgmentRuntimeScope } from '../platform/src/platform/runtime/judgment-runtime-scope.js';
import type { TransportEvent } from '../platform/src/events/index.js';
import { parseMultistatus } from '../platform/src/platform/google/caldav-parse.js';
import { admitGoogleControlMetadata, GoogleReadingError } from '../platform/src/platform/google/browser-readings.js';
import { extractKnowledgeArtifact } from '../platform/src/platform/knowledge/extractors.js';
import { extractFetchFlags, extractFetchSection, extractFetchSectionBytes } from '../platform/src/platform/email/imap-bodystructure.js';
import { describeSenderClaimNeutrally } from '../platform/src/platform/email/sender-claim.js';
import { slackMentionedUserIds } from '../platform/src/platform/integrations/slack.js';
import { extractRelativeSpecifiersForTest } from '../platform/src/platform/intelligence/import-graph.js';
import { extractTextToolCalls } from '../platform/src/platform/providers/tool-formats.js';
import { createWorkspaceMcpPromptProvider } from '../platform/src/platform/mcp/server/workspace-providers.js';
import { stripMarkdownForSpeech } from '../platform/src/platform/voice/spoken-turn/speech-markdown.js';

const tempDirs: string[] = [];
const cleanupCallbacks: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    await cleanupCallbacks.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestListener(opts: {
  readonly dir: string;
  readonly handleRequest: (req: Request) => Promise<Response>;
  readonly rejectPort?: number | undefined;
}): Promise<{
  readonly configManager: ConfigManager;
  readonly runtimeBus: RuntimeEventBus;
  readonly listener: DaemonListenerController;
  readonly boundAddresses: Array<{ readonly hostname: string; readonly port: number }>;
}> {
  const configManager = new ConfigManager({
    configDir: join(opts.dir, 'config'),
    workingDir: opts.dir,
    homeDir: join(opts.dir, 'home'),
    surfaceRoot: 'goodvibes',
    daemonTierPath: join(opts.dir, 'daemon', 'settings.json'),
    ownsDaemonTier: true,
  });
  configManager.setDaemonValues({
    'controlPlane.hostMode': 'local',
    'controlPlane.host': '127.0.0.1',
    'controlPlane.enabled': false,
    'controlPlane.tls.mode': 'off',
    'controlPlane.lanHttps.enabled': false,
  });
  const runtimeBus = new RuntimeEventBus();
  const controlPlaneGateway = new ControlPlaneGateway({ runtimeBus });
  const boundAddresses: Array<{ readonly hostname: string; readonly port: number }> = [];
  // Wrap real Bun.serve so loopback sockets carry real HTTP traffic through trackAnswer/stop(false)
  // without binding 0.0.0.0 (which the ordinary test runner's network fence intentionally blocks).
  const serveFactory = ((serveOptions: Parameters<typeof Bun.serve>[0]) => {
    const requestedHost = String((serveOptions as { hostname?: string }).hostname ?? '127.0.0.1');
    const requestedPort = Number((serveOptions as { port?: number }).port ?? 0);
    if (opts.rejectPort !== undefined && requestedPort === opts.rejectPort) {
      throw new Error(`EADDRINUSE: ${requestedHost}:${requestedPort}`);
    }
    const server = Bun.serve({
      ...serveOptions,
      hostname: '127.0.0.1',
    } as Parameters<typeof Bun.serve>[0]);
    boundAddresses.push({ hostname: requestedHost, port: server.port ?? requestedPort });
    return server;
  }) as typeof Bun.serve;

  let listener!: DaemonListenerController;
  const transportEvents = new DaemonTransportEventsHelper({
    runtimeBus,
    hookDispatcher: null,
    get host() { return listener.boundHost; },
    get port() { return listener.boundPort; },
    tlsState: () => listener.tlsState,
  });
  const controlPlaneHelper = {
    tryUpgradeControlPlaneWebSocket: () => null,
    handleControlPlaneWebSocketOpen: () => {},
    handleControlPlaneWebSocketMessage: async () => {},
    handleControlPlaneWebSocketClose: () => {},
  } as unknown as DaemonControlPlaneHelper;
  const surfaceDeliveryHelper = {} as unknown as DaemonSurfaceDeliveryHelper;
  const runtime = {
    configManager,
    controlPlaneGateway,
    runtimeBus,
    host: '127.0.0.1',
    port: 0,
    serveFactory,
    routeBindings: null,
    runtimeServices: {},
  } as unknown as ResolvedDaemonFacadeRuntime;

  listener = new DaemonListenerController({
    runtime,
    judgmentRuntime: createJudgmentRuntimeScope(),
    isEnabled: () => true,
    isTornDown: () => false,
    getSurfaceDeliveryHelper: () => surfaceDeliveryHelper,
    getTransportEventsHelper: () => transportEvents,
    getControlPlaneHelper: () => controlPlaneHelper,
    handleRequest: opts.handleRequest,
    restartToApply: () => null,
  });
  cleanupCallbacks.push(async () => {
    listener.detachConfigWatcher();
    listener.fenceRestart();
    listener.beginStopTransition();
    await listener.detachControlPlaneListener();
  });

  const session = await listener.prepareInitialBinding(listener.currentTransition);
  const acquired = await session.acquire();
  expect(acquired).not.toBeNull();
  configManager.setDaemonValues({ 'controlPlane.port': listener.boundPort });
  listener.attachControlPlaneConfigWatcher();
  return { configManager, runtimeBus, listener, boundAddresses };
}

describe('R21 Track B security fixes', () => {
  test('B1-R21-1: widening local -> network inside an active HTTP request (trackAnswer) does not deadlock behind afterAnswers, and swap bind failure emits TRANSPORT_CONNECTED', async () => {
    const dir = makeTempDir('gv-r21-listener-');
    let configManager!: ConfigManager;
    let runtimeBus!: RuntimeEventBus;
    let listener!: DaemonListenerController;

    const started = await startTestListener({
      dir,
      handleRequest: async (req) => {
        if (new URL(req.url).pathname === '/widen') {
          const bound = new Promise<void>((resolve) => {
            const stops: (() => void)[] = [];
            const done = (transportId: unknown): void => {
              if (!String(transportId ?? '').startsWith('daemon:http')) return;
              for (const stop of stops) stop();
              resolve();
            };
            stops.push(
              runtimeBus.on<Extract<TransportEvent, { type: 'TRANSPORT_CONNECTED' }>>('TRANSPORT_CONNECTED', (env) => done(env.payload?.transportId)),
              runtimeBus.on<Extract<TransportEvent, { type: 'TRANSPORT_TERMINAL_FAILURE' }>>('TRANSPORT_TERMINAL_FAILURE', (env) => done(env.payload?.transportId)),
            );
          });
          configManager.setDaemonValues({
            'controlPlane.hostMode': 'network',
            'web.hostMode': 'network',
            'controlPlane.enabled': true,
          });
          await bound;
          return new Response(JSON.stringify({ host: listener.boundHost, port: listener.boundPort }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    configManager = started.configManager;
    runtimeBus = started.runtimeBus;
    listener = started.listener;

    const initialPort = listener.boundPort;
    expect(listener.boundHost).toBe('127.0.0.1');

    // A real HTTP request running inside trackAnswer widens to network and awaits TRANSPORT_CONNECTED.
    const response = await fetch(`http://127.0.0.1:${initialPort}/widen`);
    expect(response.status).toBe(200);
    const body = await response.json() as { readonly host: string; readonly port: number };
    expect(body.host).toBe('0.0.0.0');
    expect(body.port).toBe(initialPort);
    expect(listener.boundHost).toBe('0.0.0.0');
    expect(started.boundAddresses.map((addr) => addr.hostname)).toEqual(['127.0.0.1', '0.0.0.0']);

    // Swap bind failure path: reject the candidate port so swapping to it fails, and verify TRANSPORT_CONNECTED still fires.
    const swapDir = makeTempDir('gv-r21-swap-');
    const rejectedPort = initialPort === 41234 ? 41235 : 41234;
    const swapStarted = await startTestListener({
      dir: swapDir,
      rejectPort: rejectedPort,
      handleRequest: async () => new Response('ok'),
    });
    const swapInitialPort = swapStarted.listener.boundPort;
    const swapConnected = new Promise<void>((resolve) => {
      const stop = swapStarted.runtimeBus.on<Extract<TransportEvent, { type: 'TRANSPORT_CONNECTED' }>>('TRANSPORT_CONNECTED', (env) => {
        if (String(env.payload?.transportId ?? '').startsWith('daemon:http')) {
          stop();
          resolve();
        }
      });
    });
    swapStarted.configManager.setDaemonValues({
      'controlPlane.port': rejectedPort,
      'controlPlane.hostMode': 'network',
      'controlPlane.enabled': true,
    });
    await swapConnected;
    expect(swapStarted.listener.boundHost).toBe('127.0.0.1');
    expect(swapStarted.listener.boundPort).toBe(swapInitialPort);
  });
  test('B1-R21-2: pre-migration SQLite snapshot inherits 0o600 mode, secures snapshot dir to 0o700, and leaves no partial files', () => {
    const dir = makeTempDir('gv-r21-sqlite-');
    const dbPath = join(dir, 'private.db');
    const v1 = [{ toVersion: 1, up: (db: Database) => db.run('CREATE TABLE secrets (id TEXT PRIMARY KEY)') }];
    const initial = openSqliteFile(dbPath, { migrations: v1 });
    initial.db.run("INSERT INTO secrets VALUES ('alpha')");
    initial.close();
    chmodSync(dbPath, 0o600);

    const v2 = [...v1, { toVersion: 2, up: (db: Database) => db.run('ALTER TABLE secrets ADD COLUMN note TEXT') }];
    const migrated = openSqliteFile(dbPath, { migrations: v2 });
    const snapshotPath = migrated.snapshotPath;
    migrated.close();

    expect(snapshotPath).not.toBeNull();
    expect(existsSync(snapshotPath!)).toBe(true);
    expect(statSync(snapshotPath!).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(snapshotPath!)).mode & 0o777).toBe(0o700);
    const dirEntries = readdirSync(storeSnapshotDir(dbPath));
    expect(dirEntries.some((name) => name.includes('.partial-'))).toBe(false);

    // Control: snapshotStoreFile also preserves 0o700 snapshot dir and 0o600 file permissions.
    const manualSnapshot = snapshotStoreFile(dbPath, 'manual');
    expect(manualSnapshot).not.toBeNull();
    expect(statSync(manualSnapshot!).mode & 0o777).toBe(0o600);
    expect(statSync(storeSnapshotDir(dbPath)).mode & 0o777).toBe(0o700);
  });

  test('B2-1 & B2-8: caldav-parse handles self-closing XML elements with attributes and unclosed tags linearly', () => {
    const xml = `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
      <D:response>
        <D:href>/cal/event1.ics</D:href>
        <D:propstat>
          <D:status>HTTP/1.1 200 OK</D:status>
          <D:prop>
            <D:displayname xml:lang="en"/>
            <D:resourcetype xmlns:D="DAV:"><D:collection/><C:calendar/></D:resourcetype>
            <C:calendar-data>BEGIN:VCALENDAR\nEND:VCALENDAR</C:calendar-data>
          </D:prop>
        </D:propstat>
      </D:response>
    </D:multistatus>`;
    const parsed = parseMultistatus(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.props.displayname).toBe('');
    expect(parsed[0]?.props['calendar-data']).toBe('BEGIN:VCALENDAR\nEND:VCALENDAR');
    expect(parsed[0]?.props.resourcetype).toBe('collection,calendar');

    // Adversarial unclosed tags must terminate cleanly without hanging.
    expect(parseMultistatus('<D:multistatus xmlns:D="DAV:">' + '<response '.repeat(4000))).toEqual([]);
  });

  test('B2-2 & B2-3: XML/PDF extractors handle adversarial unclosed tags, whitespace runs, and unclosed PDF literal strings', async () => {
    const xmlPayload = '<root><item>Hello</item>' + '<'.repeat(20_000) + ' '.repeat(20_000);
    const xmlExtracted = await extractKnowledgeArtifact(
      { id: 'art-xml', mimeType: 'application/xml', filename: 'sample.xml' },
      Buffer.from(xmlPayload, 'utf8'),
    );
    expect(xmlExtracted.extractorId).toBe('xml');
    expect(xmlExtracted.excerpt).toContain('Hello');

    // Malformed PDF forcing fallback raw-stream parser: balanced + nested + salvaged-after-unclosed + unclosed parens.
    const pdfPayload = '%PDF-1.4\n1 0 obj\n<< /Length 200 >>\nstream\n'
      + '(Hello (nested) world) Tj\n'
      + '(unclosed ' + '('.repeat(8000) + ' (Salvaged text) Tj\n'
      + 'endstream\nendobj\n';
    const pdfExtracted = await extractKnowledgeArtifact(
      { id: 'art-pdf', mimeType: 'application/pdf', filename: 'fallback.pdf' },
      Buffer.from(pdfPayload, 'utf8'),
    );
    expect(pdfExtracted.extractorId).toBe('pdf-raw');
    expect(pdfExtracted.excerpt).toContain('Hello (nested) world');
    expect(pdfExtracted.excerpt).toContain('Salvaged text');
  });

  test('B2-5 + blast radius: IMAP FLAGS, section markers, and sender-claim parse accurately on valid and hostile lines', () => {
    expect(extractFetchFlags('* 12 FETCH (UID 99 FLAGS (\\Seen $Important))')).toBe('\\Seen $Important');
    expect(extractFetchFlags('* 1 FETCH (XFLAGS (ignored) FLAGS (\\Deleted))')).toBe('\\Deleted');
    expect(extractFetchFlags('* 1 FETCH ' + 'FLAGS ('.repeat(4000))).toBeUndefined();

    expect(extractFetchSection(['* 1 FETCH (BODY[TEXT] "hello world")'])).toBe('hello world');
    expect(extractFetchSection(['* 1 FETCH (' + 'BODY['.repeat(4000)])).toBe('');
    expect(extractFetchSectionBytes([{ syntax: 'BODY['.repeat(4000), literalBytes: new Uint8Array([1, 2]) }])).toBeNull();

    const claim = describeSenderClaimNeutrally('"Alice > Bob" <alice@example.com>');
    expect(claim.claimedDisplayName).toBe('Alice > Bob');
    expect(claim.claimedAddress).toBe('alice@example.com');
    const hostileClaim = describeSenderClaimNeutrally('<'.repeat(10_000));
    expect(hostileClaim.claimedDisplayName).toBe('');
  });

  test('B2-6: slackMentionedUserIds parses mentions and handles unclosed <@A| sequences linearly', () => {
    expect(slackMentionedUserIds('Ping <@U123|alice> and <@u456>')).toEqual(['U123', 'U456']);
    expect(slackMentionedUserIds('<@A|'.repeat(10_000))).toEqual([]);
  });

  test('B2-7: import-graph extracts relative specifiers across multi-line/re-export/alias forms and hostile keyword runs', () => {
    const sample = [
      'import {\n  alpha,\n  beta,\n} from "./multi.js";',
      'export type { Gamma } from "./types.js";',
      'export { x as import } from "./aliased.js";',
      'import "./side-effect.js";',
      'const mod = require("./cjs.js");',
      'export const val = 1',
      'import next from "./after-nosemi.js"',
      'import "external-pkg";',
    ].join('\n');
    expect(extractRelativeSpecifiersForTest(sample).sort()).toEqual([
      './after-nosemi.js',
      './aliased.js',
      './cjs.js',
      './multi.js',
      './side-effect.js',
      './types.js',
    ]);
    expect(extractRelativeSpecifiersForTest('import '.repeat(10_000))).toEqual([]);
  });

  test('B2-9: extractTextToolCalls parses valid delimiter tool calls and handles unclosed sentinels linearly', () => {
    const valid = 'Prefix <|tool_call_begin|>functions.search:0<|tool_call_argument_begin|>{"q":"hi"}<|tool_call_end|> Suffix';
    const parsed = extractTextToolCalls(valid);
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]?.name).toBe('search');
    expect(parsed.cleanedContent).toBe('Prefix  Suffix');

    const unclosedBegin = extractTextToolCalls('<|tool_call_begin|>functions.'.repeat(3000));
    expect(unclosedBegin.toolCalls).toEqual([]);
    const unclosedArgs = extractTextToolCalls('<|tool_call_begin|>functions.a:0<|tool_call_argument_begin|>'.repeat(2000));
    expect(unclosedArgs.toolCalls).toEqual([]);
  });

  test('B2-10: workspace MCP prompt provider extracts template variables and handles unclosed ${VAR:- linearly', async () => {
    const dir = makeTempDir('gv-r21-mcp-');
    const templatesDir = join(dir, '.goodvibes', 'templates');
    mkdirSync(templatesDir, { recursive: true });
    writeFileSync(
      join(templatesDir, 'review.md'),
      '---\ndescription: Review template\n---\nCheck {{target}} with ${MODE:-strict} and ' + '${UNCLOSED:-'.repeat(4000),
      'utf8',
    );
    const provider = createWorkspaceMcpPromptProvider({ workingDirectory: dir, homeDirectory: dir });
    const prompts = await provider.listPrompts();
    const review = prompts.find((p) => p.name === 'template:review');
    expect(review).toBeDefined();
    expect(review?.arguments?.map((a) => a.name)).toEqual(['target', 'MODE']);
  });

  test('B2-11 blast radius: google/browser-readings rejects private iCal URLs and handles repeated /calendar/ical/ linearly', () => {
    expect(() => admitGoogleControlMetadata('https://calendar.google.com/calendar/ical/user%40gmail.com/private-deadbeef/basic.ics'))
      .toThrow(GoogleReadingError);
    expect(() => admitGoogleControlMetadata('/calendar/ical/'.repeat(4000))).not.toThrow();
  });

  test('B2-12: speech-markdown strips links, images, and bold underscores accurately and handles unclosed markers linearly', () => {
    expect(stripMarkdownForSpeech('See __bold__, snake__case, ___triple___, [label](https://example.com), ![alt](img.png), and [![nested](a.png)](https://b)'))
      .toBe('See bold, snake__case, triple, label, alt, and nested');
    expect(stripMarkdownForSpeech(' __a'.repeat(5000))).toBe(' __a'.repeat(5000));
    expect(stripMarkdownForSpeech('![a]('.repeat(5000))).toBe('![a]('.repeat(5000));
    expect(stripMarkdownForSpeech('[a]('.repeat(5000))).toBe('[a]('.repeat(5000));
  });
});
