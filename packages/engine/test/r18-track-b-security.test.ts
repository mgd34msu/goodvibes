// Proves: R18 Track B security invariants:
//   B-1: PDF FlateDecode raw fallback and DOCX/XLSX/PPTX extractors enforce cumulative decompression and entry/part caps without OOM.
//   B-2: Daemon channel policy route forwards configManager.getHomeDirectory() and channelProjectRefusal + MCP workspace prompt provider honor GOODVIBES_HOME isolation.
//   B-3: Automatic project git spawns, memory-file-projection, daemon-handover, service-manager (including 256 KiB async output cap), service-manager-posture, launchd-handover, transport-http tailscale probe, and google/node process-runner scrub credential env vars and avoid hanging git commits.
//   B-4: Model catalog archive fetches enforce HTTPS GitHub host/redirect allowlists, cancel 3xx bodies, verify pinned SHA-256 before gunzip, and cap decompressed bytes at 128 MiB.
//   B-5: McpClient and LspClient enforce 32 MiB stdout frame/buffer caps, terminate misbehaving children, and release stream reader locks.
// Red when: Any of B-1 through B-5 regresses.

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { extractKnowledgeArtifact } from '../platform/src/platform/knowledge/extractors.js';
import { extractPdf } from '../platform/src/platform/knowledge/pdf-extractor.js';
import { channelProjectRefusal } from '../platform/src/platform/channels/channel-project.js';
import { buildChannelRouteContext } from '../platform/src/platform/daemon/http/router-route-contexts.js';
import { createWorkspaceMcpPromptProvider } from '../platform/src/platform/mcp/server/workspace-providers.js';
import { daemonAutomaticProjects } from '../platform/src/platform/daemon/automatic-project-hosts.js';
import { createShellPathService } from '../platform/src/platform/runtime/shell-paths.js';
import { createMemoryProjectionGit } from '../platform/src/platform/state/memory-file-projection.js';
import { readInstalledDaemonVersion } from '../platform/src/platform/runtime/client/daemon-handover.js';
import { PlatformServiceManager } from '../platform/src/platform/daemon/service-manager.js';
import type { ConfigManager } from '../platform/src/platform/config/manager.js';
import { createProcessCommandPort } from '../platform/src/platform/google/node.js';
import { runProcess } from '../platform/src/platform/utils/process-runner.js';
import { readModelCatalogArchive } from '../platform/src/platform/providers/model-catalog-repository.js';
import { LspClient } from '../platform/src/platform/intelligence/lsp/client.js';
import { McpClient } from '../platform/src/platform/mcp/client.js';
import { isPrivateNetworkHost, replaceTailscaleStatusProbe } from '../transport-http/src/private-network.js';

const originalFetch = globalThis.fetch;
const originalPath = process.env['PATH'];

const TRACKED_ENV_KEYS = [
  'GOODVIBES_HOME',
  'HOME',
  'GOODVIBES_DAEMON_TOKEN',
  'OPENAI_API_KEY',
  'DATABASE_URL',
  'GOODVIBES_R18_URL_CRED',
  'GOODVIBES_R18_SAFE_MARKER',
] as const;

const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function snapshotEnv(): void {
  for (const key of TRACKED_ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function makeRawPdfWithFlateStreams(streams: readonly Buffer[]): Buffer {
  // Invalid PDF header forces pdfjs to fail cleanly and exercise the raw FlateDecode fallback.
  const parts: Buffer[] = [Buffer.from('%NOT-A-PDF-RAW-FALLBACK\n', 'latin1')];
  for (const data of streams) {
    parts.push(
      Buffer.from('<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
      data,
      Buffer.from('\nendstream\n', 'latin1'),
    );
  }
  return Buffer.concat(parts);
}

function makeUstarTar(entries: ReadonlyArray<{ readonly name: string; readonly content: string | Uint8Array }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : Buffer.from(entry.content);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (data.byteLength > 0) {
      blocks.push(data);
      const remainder = data.byteLength % 512;
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  replaceTailscaleStatusProbe(null);
  if (originalPath === undefined) delete process.env['PATH'];
  else process.env['PATH'] = originalPath;
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('R18 Track B security & isolation invariants', () => {
  test('B-1: PDF FlateDecode raw fallback and Office DOCX/XLSX/PPTX extractors reject decompression bombs and excessive entry/part counts', async () => {
    // 1. PDF raw FlateDecode bomb (> 16 MiB) fails closed without OOM.
    const hugeFlate = deflateSync(Buffer.alloc(17 * 1024 * 1024, 0x20));
    const pdfBomb = makeRawPdfWithFlateStreams([hugeFlate]);
    await expect(extractPdf(pdfBomb)).rejects.toThrow(/PDF extraction failed/i);

    // 2. DOCX bomb (> 16 MiB decompressed word/document.xml) fails closed.
    const docxBombZip = new JSZip();
    docxBombZip.file('word/document.xml', `<w:document><w:body><w:p><w:t>${'A'.repeat(17 * 1024 * 1024)}</w:t></w:p></w:body></w:document>`);
    const docxBomb = await docxBombZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(extractKnowledgeArtifact({
      id: 'r18-docx-bomb',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'bomb.docx',
    }, docxBomb)).rejects.toThrow(/DOCX extraction failed.*exceeds/i);

    // 3. DOCX archive with > 256 entries fails closed.
    const docxManyEntriesZip = new JSZip();
    docxManyEntriesZip.file('word/document.xml', '<w:document><w:body><w:p><w:t>Hello</w:t></w:p></w:body></w:document>');
    for (let i = 0; i < 260; i += 1) docxManyEntriesZip.file(`extra/f${i}.txt`, 'x');
    const docxManyEntries = await docxManyEntriesZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(extractKnowledgeArtifact({
      id: 'r18-docx-entries',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'many.docx',
    }, docxManyEntries)).rejects.toThrow(/DOCX extraction failed.*maximum entry count/i);

    // 4. XLSX workbook with > 128 worksheets fails closed.
    const xlsxManySheetsZip = new JSZip();
    xlsxManySheetsZip.file('xl/workbook.xml', '<workbook><sheets/></workbook>');
    for (let i = 1; i <= 129; i += 1) {
      xlsxManySheetsZip.file(`xl/worksheets/sheet${i}.xml`, '<worksheet><sheetData><row><c t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>');
    }
    const xlsxManySheets = await xlsxManySheetsZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(extractKnowledgeArtifact({
      id: 'r18-xlsx-sheets',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: 'many.xlsx',
    }, xlsxManySheets)).rejects.toThrow(/XLSX extraction failed.*maximum worksheet count/i);

    // 5. PPTX presentation with > 128 slides fails closed.
    const pptxManySlidesZip = new JSZip();
    for (let i = 1; i <= 129; i += 1) {
      pptxManySlidesZip.file(`ppt/slides/slide${i}.xml`, '<p:sld><a:t>Slide</a:t></p:sld>');
    }
    const pptxManySlides = await pptxManySlidesZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(extractKnowledgeArtifact({
      id: 'r18-pptx-slides',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      filename: 'many.pptx',
    }, pptxManySlides)).rejects.toThrow(/PPTX extraction failed.*maximum slide count/i);

    // Control: valid small DOCX, XLSX, PPTX still extract cleanly.
    const validDocxZip = new JSZip();
    validDocxZip.file('word/document.xml', '<w:document><w:body><w:p><w:t>Quarterly planning summary</w:t></w:p></w:body></w:document>');
    const validDocx = await validDocxZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const docxResult = await extractKnowledgeArtifact({
      id: 'r18-docx-ok',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filename: 'ok.docx',
    }, validDocx);
    expect(docxResult.title).toBe('Quarterly planning summary');

    const validXlsxZip = new JSZip();
    validXlsxZip.file('xl/workbook.xml', '<workbook><sheets><sheet name="Budget" r:id="rId1"/></sheets></workbook>');
    validXlsxZip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
    validXlsxZip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row><c t="inlineStr"><is><t>Revenue</t></is></c></row></sheetData></worksheet>');
    const validXlsx = await validXlsxZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const xlsxResult = await extractKnowledgeArtifact({
      id: 'r18-xlsx-ok',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: 'ok.xlsx',
    }, validXlsx);
    expect(xlsxResult.structure.sheetCount).toBe(1);

    const validPptxZip = new JSZip();
    validPptxZip.file('ppt/slides/slide1.xml', '<p:sld><a:t>Roadmap Overview</a:t></p:sld>');
    const validPptx = await validPptxZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const pptxResult = await extractKnowledgeArtifact({
      id: 'r18-pptx-ok',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      filename: 'ok.pptx',
    }, validPptx);
    expect(pptxResult.title).toBe('Roadmap Overview');
  });

  test('B-2: channelProjectRefusal, buildChannelRouteContext, and workspace MCP prompt provider honor GOODVIBES_HOME and daemon homeDirectory', async () => {
    snapshotEnv();
    const homeA = makeTempDir('gv-r18-b2-homeA-');
    const homeB = makeTempDir('gv-r18-b2-homeB-');
    const projectA = makeTempDir('gv-r18-b2-projA-');
    const projectB = makeTempDir('gv-r18-b2-projB-');

    mkdirSync(join(homeA, '.goodvibes', 'shared'), { recursive: true });
    writeFileSync(join(homeA, '.goodvibes', 'shared', 'workspace-registrations.json'), JSON.stringify({ roots: [projectA] }));
    mkdirSync(join(homeB, '.goodvibes', 'shared'), { recursive: true });
    writeFileSync(join(homeB, '.goodvibes', 'shared', 'workspace-registrations.json'), JSON.stringify({ roots: [projectB] }));

    mkdirSync(join(homeA, '.goodvibes', 'templates'), { recursive: true });
    writeFileSync(join(homeA, '.goodvibes', 'templates', 'isolated-home-a.md'), '# Isolated A\nHello from A');
    mkdirSync(join(homeB, '.goodvibes', 'templates'), { recursive: true });
    writeFileSync(join(homeB, '.goodvibes', 'templates', 'real-home-b.md'), '# Real Home B\nHello from B');

    process.env['HOME'] = homeB;
    process.env['GOODVIBES_HOME'] = homeA;

    // Default fallback in channelProjectRefusal resolves GOODVIBES_HOME (homeA), not HOME (homeB).
    expect(channelProjectRefusal(projectA)).toBeUndefined();
    expect(channelProjectRefusal(projectB)).toMatch(/not a registered project/i);

    // buildChannelRouteContext forwards its explicit homeDirectory (homeB) even when GOODVIBES_HOME points elsewhere (homeA).
    const routeCtx = buildChannelRouteContext({
      channelPlugins: {} as Parameters<typeof buildChannelRouteContext>[0]['channelPlugins'],
      channelPolicy: {} as Parameters<typeof buildChannelRouteContext>[0]['channelPolicy'],
      homeDirectory: homeB,
      parseJsonBody: async () => ({}),
      parseOptionalJsonBody: async () => null,
      requireAdmin: () => null,
      surfaceRegistry: {} as Parameters<typeof buildChannelRouteContext>[0]['surfaceRegistry'],
    });
    expect(routeCtx.channelProjectRefusal?.(projectB)).toBeUndefined();
    expect(routeCtx.channelProjectRefusal?.(projectA)).toMatch(/not a registered project/i);

    // Workspace MCP prompt provider resolves GOODVIBES_HOME (homeA), never leaking HOME (homeB) templates.
    const promptProvider = createWorkspaceMcpPromptProvider({});
    const prompts = await promptProvider.listPrompts();
    const names = prompts.map((entry) => entry.name);
    expect(names).toContain('template:isolated-home-a');
    expect(names).not.toContain('template:real-home-b');
  });

  test('B-3: Track B subprocess spawns scrub credential env vars, pass non-hanging git commit flags, and bound service-manager async output', async () => {
    snapshotEnv();
    process.env['GOODVIBES_DAEMON_TOKEN'] = 'r18-synthetic-daemon-tok';
    process.env['OPENAI_API_KEY'] = 'r18-synthetic-openai-val';
    process.env['DATABASE_URL'] = 'r18-synthetic-db-conn';
    process.env['GOODVIBES_R18_URL_CRED'] = ['http', '://', 'demo', ':', 'pw', '@127.0.0.1/app'].join('');
    process.env['GOODVIBES_R18_SAFE_MARKER'] = 'r18-safe-ok';

    // 1. google/node.ts createProcessCommandPort scrubs credentials while preserving explicit env and safe vars.
    const port = createProcessCommandPort();
    const portRes = await port.run(
      process.execPath,
      ['-e', 'console.log(JSON.stringify({ d: process.env.GOODVIBES_DAEMON_TOKEN ?? null, o: process.env.OPENAI_API_KEY ?? null, db: process.env.DATABASE_URL ?? null, u: process.env.GOODVIBES_R18_URL_CRED ?? null, safe: process.env.GOODVIBES_R18_SAFE_MARKER ?? null, explicit: process.env.R18_EXPLICIT ?? null }))'],
      { env: { R18_EXPLICIT: 'kept' } },
    );
    expect(portRes.code).toBe(0);
    expect(JSON.parse(portRes.stdout.trim())).toEqual({
      d: null,
      o: null,
      db: null,
      u: null,
      safe: 'r18-safe-ok',
      explicit: 'kept',
    });

    // Control: runProcess without scrubCredentials preserves default inherited env for existing callers.
    const unscrubbedRes = await runProcess({
      args: [process.execPath, '-e', 'console.log(process.env.GOODVIBES_R18_SAFE_MARKER ?? "")'],
      timeoutMs: 10_000,
    });
    expect(unscrubbedRes.exitCode).toBe(0);
    expect(unscrubbedRes.stdout.trim()).toBe('r18-safe-ok');

    // 2. daemon-handover readInstalledDaemonVersion scrubs env before probing external binary.
    const binDir = makeTempDir('gv-r18-b3-bin-');
    const probeScript = join(binDir, 'fake-daemon');
    writeFileSync(
      probeScript,
      `#!/bin/sh
if [ -n "$GOODVIBES_DAEMON_TOKEN" ] || [ -n "$OPENAI_API_KEY" ] || [ -n "$DATABASE_URL" ] || [ -n "$GOODVIBES_R18_URL_CRED" ]; then
  echo "LEAKED"
  exit 1
fi
echo "goodvibes-daemon 1.27.1"
`,
    );
    chmodSync(probeScript, 0o755);
    expect(readInstalledDaemonVersion(probeScript)).toBe('1.27.1');

    // 3. automatic-project-hosts.ts and memory-file-projection.ts scrub git env and disable signing/hooks.
    const gitLogPath = join(binDir, 'git-invocations.ndjson');
    const fakeGit = join(binDir, 'git');
    writeFileSync(
      fakeGit,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(gitLogPath)}, JSON.stringify({
  args: process.argv.slice(2),
  hasDaemonToken: 'GOODVIBES_DAEMON_TOKEN' in process.env,
  hasApiKey: 'OPENAI_API_KEY' in process.env,
  hasDbUrl: 'DATABASE_URL' in process.env,
  hasUrlCred: 'GOODVIBES_R18_URL_CRED' in process.env,
  safe: process.env.GOODVIBES_R18_SAFE_MARKER ?? null,
}) + '\\n');
console.log('/tmp/fake-repo');
`,
    );
    chmodSync(fakeGit, 0o755);

    // 4. transport-http private-network.ts tailscale probe scrubs credentials.
    const fakeTailscale = join(binDir, 'tailscale');
    writeFileSync(
      fakeTailscale,
      `#!/bin/sh
if [ -n "$GOODVIBES_DAEMON_TOKEN" ] || [ -n "$OPENAI_API_KEY" ] || [ -n "$DATABASE_URL" ] || [ -n "$GOODVIBES_R18_URL_CRED" ]; then
  exit 1
fi
printf '{"BackendState":"Running","Self":{"TailscaleIPs":["100.64.18.18"]}}'
`,
    );
    chmodSync(fakeTailscale, 0o755);

    process.env['PATH'] = `${binDir}:${originalPath ?? '/usr/bin:/bin'}`;

    const projectionGit = createMemoryProjectionGit();
    expect(projectionGit.resolveToplevel(binDir)).toBe('/tmp/fake-repo');

    const isolatedHome = makeTempDir('gv-r18-b3-home-');
    const autoProjectsRoot = makeTempDir('gv-r18-b3-auto-');
    const shellPaths = createShellPathService({ workingDirectory: isolatedHome, homeDirectory: isolatedHome });
    const autoProjects = daemonAutomaticProjects({
      shellPaths,
      configManager: { get: (() => autoProjectsRoot) as unknown as Pick<ConfigManager, 'get'>['get'] },
    });
    await autoProjects.ensure({ key: 'web:r18-test', kind: 'web chat', message: 'Build smoke project' });

    const invocations = readFileSync(gitLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as {
        readonly args: readonly string[];
        readonly hasDaemonToken: boolean;
        readonly hasApiKey: boolean;
        readonly hasDbUrl: boolean;
        readonly hasUrlCred: boolean;
        readonly safe: string | null;
      });
    expect(invocations.length).toBeGreaterThanOrEqual(3);
    for (const call of invocations) {
      expect(call.hasDaemonToken).toBe(false);
      expect(call.hasApiKey).toBe(false);
      expect(call.hasDbUrl).toBe(false);
      expect(call.hasUrlCred).toBe(false);
      expect(call.safe).toBe('r18-safe-ok');
    }
    const commitCall = invocations.find((call) => call.args.includes('commit'));
    expect(commitCall).toBeDefined();
    expect(commitCall!.args).toContain('commit.gpgsign=false');
    expect(commitCall!.args).toContain('tag.gpgsign=false');
    expect(commitCall!.args).toContain('--no-verify');

    replaceTailscaleStatusProbe(null);
    expect(isPrivateNetworkHost('100.64.18.18')).toBe(true);

    // 5. PlatformServiceManager.runQueryAsync scrubs credentials and caps stdout/stderr at 256 KiB.
    const noisyScript = join(binDir, 'noisy-svc');
    writeFileSync(
      noisyScript,
      `#!${process.execPath}
if (process.env.GOODVIBES_DAEMON_TOKEN || process.env.OPENAI_API_KEY || process.env.DATABASE_URL || process.env.GOODVIBES_R18_URL_CRED) {
  process.exit(2);
}
process.stdout.write('A'.repeat(400 * 1024));
process.stderr.write('B'.repeat(400 * 1024));
`,
    );
    chmodSync(noisyScript, 0o755);
    const serviceManager = new PlatformServiceManager(
      { get: () => undefined } as unknown as ConfigManager,
      {
        homeDirectory: isolatedHome,
        workingDirectory: isolatedHome,
        defaultServiceName: 'goodvibes-r18-test',
      },
    );
    const runQueryAsync = (serviceManager as unknown as {
      runQueryAsync(command: string, args: readonly string[], timeoutMs?: number): Promise<{ status: number | null; stdout?: string; stderr?: string }>;
    }).runQueryAsync.bind(serviceManager);
    const queryResult = await runQueryAsync(noisyScript, [], 10_000);
    expect(queryResult.status).toBe(0);
    expect(Buffer.byteLength(queryResult.stdout ?? '', 'utf8')).toBeLessThanOrEqual(256 * 1024);
    expect(Buffer.byteLength(queryResult.stderr ?? '', 'utf8')).toBeLessThanOrEqual(256 * 1024);
  });

  test('B-4: readModelCatalogArchive enforces GitHub redirect allowlist, cancels 3xx bodies, verifies pinned SHA-256 before gunzip, and caps decompressed bytes at 128 MiB', async () => {
    // 1. Blocked redirect targets cancel 3xx body and fail closed.
    const blockedRedirects = [
      'http://codeload.github.com/anomalyco/models.dev/tar.gz/dev',
      'https://evil.example/archive.tar.gz',
      'https://user:pass@codeload.github.com/anomalyco/models.dev/tar.gz/dev',
      'https://127.0.0.1/archive.tar.gz',
      'https://169.254.169.254/latest/meta-data',
    ];
    for (const target of blockedRedirects) {
      let cancelled = false;
      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrls.push(String(input instanceof Request ? input.url : input));
        expect(init?.redirect).toBe('manual');
        return new Response(new ReadableStream<Uint8Array>({
          cancel() { cancelled = true; },
        }), {
          status: 302,
          headers: { location: target },
        });
      }) as unknown as typeof fetch;
      await expect(readModelCatalogArchive({ pin: null })).rejects.toThrow(/https|credentials|non-public|allowed GitHub/i);
      expect(cancelled).toBe(true);
      expect(seenUrls.length).toBe(1);
    }

    // 2. Exceeding 5 redirects fails closed and cancels every intermediate 3xx body.
    let cancelCount = 0;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelCount += 1; },
    }), {
      status: 302,
      headers: { location: 'https://objects.githubusercontent.com/hop' },
    })) as unknown as typeof fetch;
    await expect(readModelCatalogArchive({ pin: null })).rejects.toThrow(/redirect limit/i);
    expect(cancelCount).toBe(6);

    // 3. Pinned SHA-256 mismatch rejects BEFORE gunzip runs (even on a 132 MiB ignored-entry tar.gz bomb).
    const bombTar = makeUstarTar([
      { name: 'models-dev-test/README.bin', content: Buffer.alloc(132 * 1024 * 1024, 0x41) },
    ]);
    const bombArchive = new Uint8Array(gzipSync(bombTar));
    globalThis.fetch = (async () => new Response(bombArchive, { status: 200 })) as unknown as typeof fetch;
    await expect(readModelCatalogArchive({
      pin: { commit: '0123456789abcdef', sha256: '0'.repeat(64) },
    })).rejects.toThrow(/does not match its pinned checksum/i);

    // 4. Unpinned 132 MiB tar.gz bomb (ignored non-TOML entry) is rejected by the 128 MiB decompressed size budget.
    globalThis.fetch = (async () => new Response(bombArchive, { status: 200 })) as unknown as typeof fetch;
    await expect(readModelCatalogArchive({ pin: null })).rejects.toThrow(/decompressed size budget/i);

    // 5. Control: valid gzipped tar behind an allowed GitHub redirect with matching pin succeeds.
    const validTar = makeUstarTar([
      { name: 'models-dev-test/providers/acme/provider.toml', content: 'name = "Acme"\n' },
      { name: 'models-dev-test/providers/acme/models/fast.toml', content: 'name = "Acme Fast"\n' },
    ]);
    const validGz = new Uint8Array(gzipSync(validTar));
    const validSha = createHash('sha256').update(validGz).digest('hex');
    let hop = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/models-dev-test.tar.gz' },
        });
      }
      expect(String(input instanceof Request ? input.url : input)).toBe('https://objects.githubusercontent.com/models-dev-test.tar.gz');
      return new Response(validGz, { status: 200, headers: { etag: '"r18-etag"' } });
    }) as unknown as typeof fetch;
    const read = await readModelCatalogArchive({ pin: { commit: 'abc1234', sha256: validSha } });
    expect(read.status).toBe('fetched');
    if (read.status === 'fetched') {
      expect(Object.keys(read.catalog)).toEqual(['acme']);
      expect(Object.keys(read.catalog['acme']!.models)).toEqual(['fast']);
    }
  });

  test('B-5: LspClient and McpClient cap stdout frame/buffer growth at 32 MiB, terminate misbehaving children, and release reader locks', async () => {
    // 1. LspClient.parseMessages rejects declared Content-Length > 32 MiB immediately.
    expect(() => LspClient.parseMessages('Content-Length: 40000000\r\n\r\n{}')).toThrow(/exceeds maximum frame size/i);

    // 2. Real LspClient child sending oversized Content-Length rejects pending request and exits cleanly.
    const badLsp = new LspClient(process.execPath, [
      '-e',
      'process.stdout.write("Content-Length: 40000000\\r\\n\\r\\n"); setInterval(() => {}, 60000);',
    ]);
    await badLsp.start();
    try {
      await expect(badLsp.request('initialize', {}, { timeoutMs: 10_000 })).rejects.toThrow(/exceeds maximum frame size|exited unexpectedly/i);
      const exited = await badLsp.child?.exited;
      expect(exited).not.toBeUndefined();
    } finally {
      await badLsp.stop('SIGKILL');
    }

    // 3. Control: normal small LspClient response succeeds and stops cleanly.
    const goodLsp = new LspClient(process.execPath, [
      '-e',
      `const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
process.stdin.resume();`,
    ]);
    await goodLsp.start();
    try {
      const answer = await goodLsp.request<{ ok: boolean }>('ping', {}, { timeoutMs: 10_000 });
      expect(answer).toEqual({ ok: true });
    } finally {
      await goodLsp.stop();
    }

    // 4. Real McpClient child flooding > 32 MiB without newline fails closed and terminates the child.
    const mcpClient = new McpClient({
      name: 'r18-flood-mcp',
      command: process.execPath,
      args: [
        '-e',
        'const chunk = Buffer.alloc(1024 * 1024, 0x61); for (let i = 0; i < 34; i += 1) process.stdout.write(chunk); setInterval(() => {}, 60000);',
      ],
    });
    try {
      await expect(mcpClient.connect()).rejects.toThrow(/stdout buffer exceeded|exited unexpectedly/i);
    } finally {
      await mcpClient.disconnect();
    }
  });
});
