import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ExposureTracker, PolicyGate, UntrustedContentLedger } from '@goodvibes/policy';
import {
  CodeIndexStore,
  CodemodeReplayDivergenceError,
  containsOneUseSecretRef,
  containsSecretReference,
  createBuiltinCoreTools,
  createCodebaseTools,
  createCodemodeTools,
  createMcpAutonomousElicitationHandler,
  createPythonPtcTool,
  createRequestUserSecretTool,
  dereferenceSecretRefArgs,
  expandWorkspaceAtFileMentions,
  InMemoryCodemodeJournal,
  McpHttpClient,
  McpStdioPluginClient,
  OneUseSecretRefStore,
  OperatorMcpServer,
  PythonPtcKernelManager,
  runCodemodeSandbox,
  searchCodeIndexAcrossRoots,
  ToolRegistry,
  validateElicitationContent,
  validateMcpResourceUri,
  type CoreToolDefinition,
  type ToolExecutionContext,
  type ToolRunOutput,
} from './index.ts';
import {
  resolveHttpMcpWorkspaceForRequest,
  type MutableHttpWorkspaceSession,
} from './mcp-workspace-binding.ts';

const createdTmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  createdTmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTmpDirs.length > 0) {
    const dir = createdTmpDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

// ===========================================================================
// 1. Multi-Repo Tool Execution, @path, Code-Index Fan-Out & Multi-Repo MCP
// ===========================================================================

describe('Multi-repo tool execution, @path, code-index fan-out & MCP binding', () => {
  test('read/write/edit/multi_edit/undo_edit/glob/grep/repo_map enforce multi-repo boundaries and read-only roots', async () => {
    const primary = makeTempDir('gv-p6-repo-a-');
    const attachedRw = makeTempDir('gv-p6-repo-b-');
    const attachedRo = makeTempDir('gv-p6-repo-ro-');
    const outside = makeTempDir('gv-p6-outside-');

    writeFileSync(join(primary, 'a.ts'), 'export function alphaFn(): string { return "primary-needle"; }\n', 'utf8');
    writeFileSync(join(attachedRw, 'b.ts'), 'export function betaFn(): string { return "rw-needle"; }\n', 'utf8');
    writeFileSync(join(attachedRo, 'ro.ts'), 'export function roFn(): string { return "ro-needle"; }\n', 'utf8');
    writeFileSync(join(outside, 'secret.txt'), 'forbidden-outside\n', 'utf8');

    const tools = createBuiltinCoreTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const readTool = byName.get('read')!;
    const writeTool = byName.get('write')!;
    const editTool = byName.get('edit')!;
    const multiEditTool = byName.get('multi_edit')!;
    const undoTool = byName.get('undo_edit')!;
    const globTool = byName.get('glob')!;
    const grepTool = byName.get('grep')!;
    const repoMapTool = byName.get('repo_map')!;
    const execTool = byName.get('exec')!;

    const ctx: ToolExecutionContext = {
      sessionId: 'sess-multi-1',
      workspaceRoot: primary,
      // Include attachedRo in BOTH additionalWorkspaceRoots & readOnlyWorkspaceRoots to verify fail-closed precedence
      additionalWorkspaceRoots: [attachedRw, attachedRo],
      readOnlyWorkspaceRoots: [attachedRo],
      signal: new AbortController().signal,
    };

    // Read works across primary, attached RW, and attached RO
    const readA = await readTool.execute({ path: 'a.ts' }, ctx);
    expect(readA.ok).toBe(true);
    expect(readA.output).toContain('primary-needle');

    const readB = await readTool.execute({ path: join(attachedRw, 'b.ts') }, ctx);
    expect(readB.ok).toBe(true);
    expect(readB.output).toContain('rw-needle');

    const readRo = await readTool.execute({ path: join(attachedRo, 'ro.ts') }, ctx);
    expect(readRo.ok).toBe(true);
    expect(readRo.output).toContain('ro-needle');

    // Outside root fails closed
    await expect(readTool.execute({ path: join(outside, 'secret.txt') }, ctx)).rejects.toThrow(/escapes/i);

    // Write/edit/multi_edit/undo succeed inside attached RW root
    const newRwPath = join(attachedRw, 'created.ts');
    const writeRw = await writeTool.execute({ path: newRwPath, content: 'export const x = 1;\nexport const y = 2;\n' }, ctx);
    expect(writeRw.ok).toBe(true);
    expect(readFileSync(newRwPath, 'utf8')).toContain('x = 1');

    const editRw = await editTool.execute({ path: newRwPath, target: 'x = 1', replacement: 'x = 10' }, ctx);
    expect(editRw.ok).toBe(true);
    expect(readFileSync(newRwPath, 'utf8')).toContain('x = 10');

    const multiRw = await multiEditTool.execute(
      {
        path: newRwPath,
        edits: [
          { target: 'x = 10', replacement: 'x = 100' },
          { target: 'y = 2', replacement: 'y = 200' },
        ],
      },
      ctx,
    );
    expect(multiRw.ok).toBe(true);
    expect(readFileSync(newRwPath, 'utf8')).toContain('y = 200');

    const undoRw = await undoTool.execute({ path: newRwPath }, ctx);
    expect(undoRw.ok).toBe(true);
    expect(readFileSync(newRwPath, 'utf8')).toContain('x = 10');

    // Read-only root strictly refuses write, edit, and multi_edit
    const writeRo = await writeTool.execute({ path: join(attachedRo, 'new-file.ts'), content: 'bad' }, ctx);
    expect(writeRo.ok).toBe(false);
    expect(writeRo.error).toMatch(/read-only/i);

    const editRo = await editTool.execute({ path: join(attachedRo, 'ro.ts'), target: 'ro-needle', replacement: 'mutated' }, ctx);
    expect(editRo.ok).toBe(false);
    expect(editRo.error).toMatch(/read-only/i);
    expect(readFileSync(join(attachedRo, 'ro.ts'), 'utf8')).toContain('ro-needle');

    const multiRo = await multiEditTool.execute(
      { path: join(attachedRo, 'ro.ts'), edits: [{ target: 'ro-needle', replacement: 'mutated' }] },
      ctx,
    );
    expect(multiRo.ok).toBe(false);
    expect(multiRo.error).toMatch(/read-only/i);

    // glob, grep, and repo_map fan out across all attached roots
    const globRes = await globTool.execute({ pattern: '**/*.ts' }, ctx);
    expect(globRes.ok).toBe(true);
    expect(globRes.output).toContain('a.ts');
    expect(globRes.output).toContain('b.ts');
    expect(globRes.output).toContain('ro.ts');

    const grepRes = await grepTool.execute({ query: 'needle' }, ctx);
    expect(grepRes.ok).toBe(true);
    expect(grepRes.output).toContain('primary-needle');
    expect(grepRes.output).toContain('rw-needle');
    expect(grepRes.output).toContain('ro-needle');

    const mapRes = await repoMapTool.execute({}, ctx);
    expect(mapRes.ok).toBe(true);
    expect(mapRes.output).toContain('alphaFn');
    expect(mapRes.output).toContain('betaFn');
    expect(mapRes.output).toContain('roFn');

    // exec runs inside attached workspace root cwd cleanly
    const execRes = await execTool.execute({ command: 'pwd', cwd: attachedRw }, ctx);
    expect(execRes.ok).toBe(true);
    expect(execRes.output).toContain(attachedRw);
  });

  test('expandWorkspaceAtFileMentions fans out across primary + attached roots and blocks symlinks/escapes', () => {
    const primary = makeTempDir('gv-p6-at-a-');
    const attached = makeTempDir('gv-p6-at-b-');
    const outside = makeTempDir('gv-p6-at-out-');
    const secretMarker = 'gv-test-at-secret-998811';

    writeFileSync(join(primary, 'main.txt'), `hello from primary ${secretMarker}\n`, 'utf8');
    writeFileSync(join(attached, 'shared.txt'), 'hello from attached repo\n', 'utf8');
    writeFileSync(join(outside, 'leak.txt'), 'outside content\n', 'utf8');
    symlinkSync(join(outside, 'leak.txt'), join(attached, 'link.txt'));

    const res = expandWorkspaceAtFileMentions(
      'Compare @main.txt and @shared.txt and @link.txt and @../outside.txt',
      primary,
      [secretMarker],
      64 * 1024,
      8,
      undefined,
      [attached],
    );
    expect(res.attachedFiles).toEqual(['main.txt', 'shared.txt']);
    expect(res.expanded).toContain('hello from primary');
    expect(res.expanded).toContain('hello from attached repo');
    expect(res.expanded).not.toContain(secretMarker);
    expect(res.expanded).not.toContain('outside content');
    expect(res.warnings.some((w) => w.includes('@link.txt'))).toBe(true);
  });

  test('code-index fan-out searches and merges hits across primary + attached workspace roots', async () => {
    const repoA = makeTempDir('gv-p6-idx-a-');
    const repoB = makeTempDir('gv-p6-idx-b-');
    const dbDir = makeTempDir('gv-p6-idx-db-');

    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'src'), { recursive: true });
    writeFileSync(
      join(repoA, 'src', 'billing.ts'),
      'export function calculateMultiRepoInvoice(amount: number): number { return amount * 1.1; }\n',
      'utf8',
    );
    writeFileSync(
      join(repoB, 'src', 'ledger.ts'),
      'export function reconcileMultiRepoInvoice(id: string): string { return id.trim(); }\n',
      'utf8',
    );

    const storeA = new CodeIndexStore({ workspaceRoot: repoA, dbPath: join(dbDir, 'a.db') });
    const storeB = new CodeIndexStore({ workspaceRoot: repoB, dbPath: join(dbDir, 'b.db') });
    const stores = new Map<string, CodeIndexStore>([
      [repoA, storeA],
      [repoB, storeB],
    ]);

    try {
      await storeA.buildFull();
      await storeB.buildFull();

      const multiRes = await searchCodeIndexAcrossRoots(
        [repoA, repoB],
        (root) => {
          const found = stores.get(root);
          if (!found) throw new Error(`Missing store for ${root}`);
          return found;
        },
        'MultiRepoInvoice',
        { limit: 10 },
      );
      expect(multiRes.searchedRoots.length).toBe(2);
      expect(multiRes.hits.some((h) => h.path.includes('billing.ts'))).toBe(true);
      expect(multiRes.hits.some((h) => h.path.includes('ledger.ts'))).toBe(true);

      const tools = createCodebaseTools((root) => {
        const found = stores.get(root);
        if (!found) throw new Error(`Missing store for ${root}`);
        return found;
      });
      const searchTool = tools.find((t) => t.name === 'codebase_search')!;
      const toolOut = await searchTool.execute(
        { query: 'MultiRepoInvoice', limit: 10 },
        {
          sessionId: 'sess-idx',
          workspaceRoot: repoA,
          additionalWorkspaceRoots: [repoB],
          signal: new AbortController().signal,
        },
      );
      expect(toolOut.ok).toBe(true);
      expect(toolOut.output).toContain('billing.ts');
      expect(toolOut.output).toContain('ledger.ts');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  test('multi-repo MCP workspace binding pins primary + additional + read-only roots and rejects mid-session mutation', async () => {
    const repoA = makeTempDir('gv-p6-mcp-a-');
    const repoB = makeTempDir('gv-p6-mcp-b-');
    const repoRo = makeTempDir('gv-p6-mcp-ro-');
    const repoC = makeTempDir('gv-p6-mcp-c-');

    writeFileSync(join(repoB, 'b.txt'), 'from-b\n', 'utf8');
    writeFileSync(join(repoRo, 'ro.txt'), 'from-ro\n', 'utf8');

    const session: MutableHttpWorkspaceSession = { id: 'mcp-s1' };
    let currentExtra: readonly string[] = [repoB];

    const resolver = async (): Promise<{
      readonly ok: true;
      readonly workspaceRoot: string;
      readonly additionalWorkspaceRoots: readonly string[];
      readonly readOnlyWorkspaceRoots: readonly string[];
      readonly projectId: string;
    }> => ({
      ok: true,
      workspaceRoot: repoA,
      additionalWorkspaceRoots: currentExtra,
      readOnlyWorkspaceRoots: [repoRo],
      projectId: 'proj-a',
    });

    const req = new Request('http://127.0.0.1/mcp', { method: 'POST' });
    const initOutcome = await resolveHttpMcpWorkspaceForRequest({
      req,
      method: 'initialize',
      session,
      resolveHttpWorkspaceRoot: resolver,
    });
    expect(initOutcome.action).toBe('proceed');
    expect(session.pinnedWorkspaceRoot).toBe(repoA);
    expect(session.pinnedAdditionalWorkspaceRoots).toEqual([repoB]);
    expect(session.pinnedReadOnlyWorkspaceRoots).toEqual([repoRo]);

    // Mutating additionalWorkspaceRoots mid-session MUST be rejected fail-closed
    currentExtra = [repoC];
    const mutatedOutcome = await resolveHttpMcpWorkspaceForRequest({
      req,
      method: 'tools/call',
      session,
      resolveHttpWorkspaceRoot: resolver,
    });
    expect(mutatedOutcome.action).toBe('reject');
    if (mutatedOutcome.action === 'reject') {
      expect(mutatedOutcome.reason).toBe('mutation');
    }

    // OperatorMcpServer propagates multi-repo roots to policyCheck and tool.execute
    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());
    const policyCalls: Array<{
      readonly workspaceRoot: string;
      readonly additionalWorkspaceRoots?: readonly string[] | undefined;
      readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
    }> = [];

    const server = new OperatorMcpServer({
      tools: registry,
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      readOnlyWorkspaceRoots: [repoRo],
      policyCheck: (info) => {
        policyCalls.push({
          workspaceRoot: info.workspaceRoot,
          additionalWorkspaceRoots: info.additionalWorkspaceRoots,
          readOnlyWorkspaceRoots: info.readOnlyWorkspaceRoots,
        });
        return { allowed: true };
      },
    });

    const readReply = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read', arguments: { path: join(repoB, 'b.txt') } },
    });
    const readResult = readReply?.result as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(readResult.isError).toBe(false);
    expect(readResult.content?.[0]?.text).toContain('from-b');
    expect(policyCalls[0]?.additionalWorkspaceRoots).toEqual([repoB]);
    expect(policyCalls[0]?.readOnlyWorkspaceRoots).toEqual([repoRo]);

    const writeRoReply = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'write', arguments: { path: join(repoRo, 'ro.txt'), content: 'nope' } },
    });
    const writeRoResult = writeRoReply?.result as { isError?: boolean; content?: Array<{ text?: string }> };
    expect(writeRoResult.isError).toBe(true);
    expect(writeRoResult.content?.[0]?.text).toMatch(/read-only/i);
  });
});

// ===========================================================================
// 2. Deterministic Codemode Crash Replay
// ===========================================================================

describe('Deterministic codemode crash replay & divergence fail-closed', () => {
  test('crashes mid-run, redacts secrets in journal, replays committed steps, re-records exposure/taint, and resumes live', async () => {
    const journal = new InMemoryCodemodeJournal();
    const secretVal = 'gv-codemode-secret-token-774422';
    const sessionId = 'sess-cm-replay';

    const script = [
      'const first = await tools.fetch_remote({ id: "item-1" });',
      'const second = await tools.compute_step({ n: 7 });',
      'const third = await tools.finalize_step({ tag: "done" });',
      'return { first, second, third };',
    ].join('\n');

    const descriptors = [
      { name: 'fetch_remote', description: 'Fetch untrusted remote data', schema: { type: 'object', properties: { id: { type: 'string' } } } },
      { name: 'compute_step', description: 'Compute value', schema: { type: 'object', properties: { n: { type: 'number' } } } },
      { name: 'finalize_step', description: 'Finalize step', schema: { type: 'object', properties: { tag: { type: 'string' } } } },
    ];

    const exposureRun1 = new ExposureTracker();
    const taintRun1 = new UntrustedContentLedger();
    const liveCallsRun1: string[] = [];

    // Run 1: crashes (aborts) before step 2 commits!
    const abortRun1 = new AbortController();
    const run1 = await runCodemodeSandbox({
      code: script,
      toolDescriptors: descriptors,
      useWorker: false,
      deterministic: { seed: 42, startTimeMs: 1_700_000_000_000 },
      journal,
      sessionId,
      exposure: exposureRun1,
      taintLedger: taintRun1,
      secretValuesProvider: () => [secretVal],
      signal: abortRun1.signal,
      callTool: async (name, args) => {
        liveCallsRun1.push(name);
        if (name === 'fetch_remote') {
          exposureRun1.record(sessionId, 'web', 'https://untrusted.example');
          taintRun1.recordRead(sessionId, 'web', 'https://untrusted.example', `remote body with ${secretVal}`);
          return `payload:${String(args['id'])}:${secretVal}`;
        }
        if (name === 'compute_step') {
          return Number(args['n']) * 6;
        }
        if (name === 'finalize_step') {
          // Simulate mid-run crash before step 2 commits by aborting execution
          abortRun1.abort(new Error('simulated host crash'));
          throw new Error('simulated crash');
        }
        throw new Error(`unexpected ${name}`);
      },
    });

    expect(run1.ok).toBe(false);
    expect(run1.runId).toBeDefined();

    // Verify journal committed steps 0 & 1 (with secret scrubbed!), and remove step 2 failure if aborted before commit
    const rawEntries = journal.listCodemodeJournalEntries(run1.runId!);
    expect(rawEntries.length).toBeGreaterThanOrEqual(2);
    for (const entry of rawEntries) {
      expect(entry.resultJson).not.toContain(secretVal);
      if (entry.taintEntriesJson) {
        expect(entry.taintEntriesJson).not.toContain(secretVal);
      }
    }

    // Create a clean crash snapshot journal containing ONLY committed steps 0 and 1
    const crashJournal = new InMemoryCodemodeJournal();
    const origRun = journal.getCodemodeRun(run1.runId!)!;
    crashJournal.createCodemodeRun({ id: origRun.id, sessionId, scriptHash: origRun.scriptHash });
    crashJournal.appendCodemodeJournalEntry(rawEntries[0]!);
    crashJournal.appendCodemodeJournalEntry(rawEntries[1]!);

    // Run 2: replay on a fresh ExposureTracker & UntrustedContentLedger!
    const exposureRun2 = new ExposureTracker();
    const taintRun2 = new UntrustedContentLedger();
    expect(exposureRun2.isExposed(sessionId)).toBe(false);
    expect(taintRun2.getSources(sessionId).length).toBe(0);

    const liveCallsRun2: string[] = [];
    const run2 = await runCodemodeSandbox({
      code: script,
      toolDescriptors: descriptors,
      useWorker: false,
      deterministic: { seed: 42, startTimeMs: 1_700_000_000_000 },
      journal: crashJournal,
      replayRunId: origRun.id,
      sessionId,
      exposure: exposureRun2,
      taintLedger: taintRun2,
      secretValuesProvider: () => [secretVal],
      callTool: async (name, args) => {
        liveCallsRun2.push(name);
        if (name === 'finalize_step') {
          return `finalized:${String(args['tag'])}`;
        }
        throw new Error(`Step "${name}" should have been served from journal, not executed live!`);
      },
    });

    expect(run2.ok).toBe(true);
    expect(run2.replayedSteps).toBe(2);
    expect(run2.liveSteps).toBe(1);
    // Steps 0 & 1 were NEVER re-executed live; only step 2 ran live!
    expect(liveCallsRun2).toEqual(['finalize_step']);
    expect(run2.returnValue).toEqual({
      first: 'payload:item-1:[REDACTED]',
      second: 42,
      third: 'finalized:done',
    });
    // Exposure & taint MUST be monotonically re-recorded from replayed entries!
    expect(exposureRun2.isExposed(sessionId)).toBe(true);
    expect(exposureRun2.get(sessionId).some((e) => e.origin === 'https://untrusted.example')).toBe(true);
    expect(taintRun2.getSources(sessionId).length).toBe(1);
    expect(taintRun2.getSources(sessionId)[0]!.text).not.toContain(secretVal);
  });

  test('fails closed with divergence error on toolName mismatch, argsHash mismatch, or unknown replayRunId', async () => {
    const journal = new InMemoryCodemodeJournal();
    const sessionId = 'sess-cm-diverge';
    const descriptors = [
      { name: 'alpha', description: 'Alpha tool', schema: { type: 'object', properties: { x: { type: 'number' } } } },
      { name: 'beta', description: 'Beta tool', schema: { type: 'object', properties: { x: { type: 'number' } } } },
    ];

    // Seed a recorded run where seq 0 is alpha({ x: 1 })
    const initialCode = 'return await tools.alpha({ x: 1 });';
    const initial = await runCodemodeSandbox({
      code: initialCode,
      toolDescriptors: descriptors,
      useWorker: false,
      journal,
      sessionId,
      callTool: async () => 'ok-alpha',
    });
    expect(initial.ok).toBe(true);
    const runId = initial.runId!;

    // 1. Unknown replayRunId throws CodemodeReplayDivergenceError
    await expect(
      runCodemodeSandbox({
        code: initialCode,
        toolDescriptors: descriptors,
        useWorker: false,
        journal,
        replayRunId: 'cm_nonexistent',
        sessionId,
        callTool: async () => 'nope',
      }),
    ).rejects.toBeInstanceOf(CodemodeReplayDivergenceError);

    // 2. Args mismatch (even if script catches the thrown error!) fails closed with diverged: true
    const argsDiverge = await runCodemodeSandbox({
      code: 'try { await tools.alpha({ x: 999 }); } catch {} return "swallowed";',
      toolDescriptors: descriptors,
      useWorker: false,
      journal,
      replayRunId: runId,
      strictScriptHash: false,
      sessionId,
      callTool: async () => 'should-not-run',
    });
    expect(argsDiverge.ok).toBe(false);
    expect(argsDiverge.diverged).toBe(true);
    expect(argsDiverge.error).toMatch(/argument hash mismatch/i);

    // 3. Tool name mismatch fails closed
    const nameDiverge = await runCodemodeSandbox({
      code: 'return await tools.beta({ x: 1 });',
      toolDescriptors: descriptors,
      useWorker: false,
      journal,
      replayRunId: runId,
      strictScriptHash: false,
      sessionId,
      callTool: async () => 'should-not-run',
    });
    expect(nameDiverge.ok).toBe(false);
    expect(nameDiverge.diverged).toBe(true);
    expect(nameDiverge.error).toMatch(/expected tool "alpha", got "beta"/i);

    // 4. Codemode tool itself accepts replay_run_id through createCodemodeTools
    const registry = new ToolRegistry();
    const alphaTool: CoreToolDefinition<{ x: number }> = {
      name: 'alpha',
      riskClass: 'read',
      description: 'Alpha',
      inputSchema: z.object({ x: z.number() }),
      describeActivity: () => ({ label: 'alpha' }),
      execute: async () => ({ ok: true, output: 'live-alpha' }),
    };
    registry.register(alphaTool as CoreToolDefinition);
    const [codemodeTool] = createCodemodeTools({ registry, journal });
    const toolRes = await codemodeTool!.execute(
      { code: initialCode, replay_run_id: runId },
      { sessionId, workspaceRoot: makeTempDir('gv-p6-cm-ws-'), signal: new AbortController().signal },
    );
    expect(toolRes.ok).toBe(true);
    expect(toolRes.output).toContain('ok-alpha');
  });
});

// ===========================================================================
// 3. MCP Apps `_meta.ui.resourceUri` (`ui://`) & `readResource`
// ===========================================================================

describe('MCP Apps _meta.ui.resourceUri capture & readResource', () => {
  test('McpHttpClient captures _meta.ui.resourceUri and validates/bounds readResource', async () => {
    const secretVal = 'gv-mcp-resource-secret-551122';
    const stubFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      const rpc = JSON.parse(bodyText) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (rpc.method === 'server/discover' || rpc.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'apps-stub', version: '1.0.0' },
          },
        });
      }
      if (rpc.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              {
                name: 'render_chart',
                description: 'Render interactive chart',
                inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
                _meta: { ui: { resourceUri: 'ui://charts/viewer' } },
              },
              {
                name: 'unsafe_meta_tool',
                description: 'Bad UI URI scheme ignored',
                inputSchema: { type: 'object', properties: {} },
                _meta: { ui: { resourceUri: 'javascript://evil' } },
              },
            ],
          },
        });
      }
      if (rpc.method === 'resources/read') {
        const uri = String(rpc.params?.['uri'] ?? '');
        if (uri === 'ui://charts/viewer') {
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'text/html',
                  text: `<div>Chart widget ${secretVal}</div>`,
                },
              ],
            },
          });
        }
        if (uri === 'ui://charts/huge') {
          return Response.json({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              contents: [{ uri, mimeType: 'text/plain', text: 'x'.repeat(5_000) }],
            },
          });
        }
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32002, message: `Not found with leaked ${secretVal}` },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {} });
    }) as typeof fetch;

    const client = new McpHttpClient(
      {
        id: 'apps-http',
        transport: 'http',
        url: 'http://127.0.0.1:49999/mcp',
        cwd: makeTempDir('gv-p6-mcp-http-'),
        preferredProtocolVersion: '2025-11-25',
      },
      stubFetch,
    );

    await client.start();
    try {
      const infos = await client.listToolInfos();
      expect(infos.length).toBe(2);
      expect(infos[0]!.uiResourceUri).toBe('ui://charts/viewer');
      expect(infos[1]!.uiResourceUri).toBeUndefined();

      const coreTools = await client.listTools();
      expect(coreTools[0]!.uiResourceUri).toBe('ui://charts/viewer');
      expect(coreTools[1]!.uiResourceUri).toBeUndefined();

      const res = await client.readResource('ui://charts/viewer', { secretValues: [secretVal] });
      expect(res.uri).toBe('ui://charts/viewer');
      expect(res.contents.length).toBe(1);
      expect(res.contents[0]!.mimeType).toBe('text/html');
      expect(res.contents[0]!.text).toContain('Chart widget');
      expect(res.contents[0]!.text).not.toContain(secretVal);

      // Size cap enforced fail-closed
      await expect(client.readResource('ui://charts/huge', { maxBytes: 2_048 })).rejects.toThrow(/exceeded maximum/i);

      // Disallowed / dangerous URI schemes & traversal rejected BEFORE network call
      await expect(client.readResource('file:///etc/passwd')).rejects.toThrow(/forbidden/i);
      await expect(client.readResource('javascript://alert(1)')).rejects.toThrow(/forbidden/i);
      await expect(client.readResource('https://example.com/app')).rejects.toThrow(/not allowed/i);
      await expect(client.readResource('ui://charts/../etc/passwd')).rejects.toThrow(/traversal/i);
      expect(() => validateMcpResourceUri('ui://ok/path')).not.toThrow();

      // Upstream error messages are redacted
      let errMessage = '';
      try {
        await client.readResource('ui://charts/missing', { secretValues: [secretVal] });
      } catch (err) {
        errMessage = err instanceof Error ? err.message : String(err);
      }
      expect(errMessage).toContain('Not found');
      expect(errMessage).not.toContain(secretVal);
    } finally {
      await client.stop();
    }
  });

  test('McpStdioPluginClient captures _meta.ui.resourceUri and reads ui:// resource', async () => {
    const ws = makeTempDir('gv-p6-mcp-stdio-');
    const serverScript = [
      'const dec = new TextDecoder();',
      'let buf = "";',
      'for await (const chunk of Bun.stdin.stream()) {',
      '  buf += dec.decode(chunk, { stream: true });',
      '  let idx;',
      '  while ((idx = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, idx).trim();',
      '    buf = buf.slice(idx + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "stdio-apps", version: "1.0" } } }) + "\\n");',
      '    } else if (msg.method === "tools/list") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "open_panel", description: "Open panel", inputSchema: { type: "object", properties: {} }, _meta: { ui: { resourceUri: "ui://stdio/panel" } } }] } }) + "\\n");',
      '    } else if (msg.method === "resources/read") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: msg.params.uri, mimeType: "text/html", text: "<main>Stdio Panel</main>" }] } }) + "\\n");',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const client = new McpStdioPluginClient({
      id: 'apps-stdio',
      transport: 'stdio',
      command: [process.execPath, '-e', serverScript],
      cwd: ws,
      useBubblewrap: false,
    });

    await client.start();
    try {
      const infos = await client.listToolInfos();
      expect(infos.length).toBe(1);
      expect(infos[0]!.uiResourceUri).toBe('ui://stdio/panel');

      const resource = await client.readResource('ui://stdio/panel');
      expect(resource.contents[0]!.text).toBe('<main>Stdio Panel</main>');

      await expect(client.readResource('file:///etc/hosts')).rejects.toThrow(/forbidden/i);
    } finally {
      await client.stop();
    }
  });
});

// ===========================================================================
// 4. Generic One-Use `secret-ref:` Store, `request_user_secret` & Wire Blocking
// ===========================================================================

describe('OneUseSecretRefStore, request_user_secret & wire blocking', () => {
  test('enforces single-use consumption, TTL expiry, cross-session/tool/host rejection, redaction & zero persistence', async () => {
    let now = 1_700_000_000_000;
    const store = new OneUseSecretRefStore({ clock: () => now, defaultTtlMs: 30_000 });
    const secretA = 'gv-oneuse-secret-alpha-339911';
    const secretB = 'gv-oneuse-secret-beta-448822';

    const minted = store.mint({
      sessionId: 'sess-1',
      value: secretA,
      allowedToolName: 'browser.secretFill',
      allowedHost: 'https://login.example.com:443/auth',
    });
    expect(minted.ref.startsWith('secret-ref:')).toBe(true);

    // Active secret is present for redaction, NEVER leaked via JSON.stringify(store)
    expect(store.getActiveSecretValues()).toContain(secretA);
    expect(JSON.stringify(store)).not.toContain(secretA);

    // Cross-session, cross-tool, and cross-host attempts are rejected without consuming
    const wrongSession = store.consume(minted.ref, {
      sessionId: 'sess-2',
      toolName: 'browser.secretFill',
      targetHost: 'login.example.com',
    });
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) expect(wrongSession.reason).toBe('session-mismatch');

    const wrongTool = store.consume(minted.ref, {
      sessionId: 'sess-1',
      toolName: 'exec',
      targetHost: 'login.example.com',
    });
    expect(wrongTool.ok).toBe(false);
    if (!wrongTool.ok) expect(wrongTool.reason).toBe('tool-mismatch');

    const wrongHost = store.consume(minted.ref, {
      sessionId: 'sess-1',
      toolName: 'browser.secretFill',
      targetHost: 'evil.example.com',
    });
    expect(wrongHost.ok).toBe(false);
    if (!wrongHost.ok) expect(wrongHost.reason).toBe('host-mismatch');

    // Legitimate single-use consume succeeds ONCE
    const okConsume = store.consume(minted.ref, {
      sessionId: 'sess-1',
      toolName: 'browser.secretFill',
      targetHost: 'https://LOGIN.EXAMPLE.COM/path',
    });
    expect(okConsume).toEqual({ ok: true, value: secretA });

    // Second consume (replay) MUST fail closed
    const replay = store.consume(minted.ref, {
      sessionId: 'sess-1',
      toolName: 'browser.secretFill',
      targetHost: 'login.example.com',
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('not-found');

    // TTL expiry via deterministic fake clock (zero sleeps!)
    const expiring = store.mint({ sessionId: 'sess-1', value: secretB, ttlMs: 5_000 });
    expect(store.getActiveSecretValues()).toContain(secretB);
    now += 5_001;
    const expired = store.consume(expiring.ref, { sessionId: 'sess-1' });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.reason).toBe('expired');
    expect(store.getActiveSecretValues()).not.toContain(secretB);

    store.clearSession('sess-1');
    expect(store.getActiveSecretValues()).toEqual([]);
    store.dispose();
  });

  test('request_user_secret prompt lifecycle, dereferenceSecretRefArgs & unconsumed secret-ref wire blocking', async () => {
    const store = new OneUseSecretRefStore();
    const secretVal = 'gv-prompted-password-667788';
    const tool = createRequestUserSecretTool(store);

    const reqPromise = tool.execute(
      {
        label: 'Staging API Key',
        description: 'Used once for staging login',
        allowedToolName: 'mcp-elicitation:staging',
        allowedHost: 'staging.example.com',
      },
      {
        sessionId: 'sess-prompt',
        workspaceRoot: makeTempDir('gv-p6-sec-ws-'),
        signal: new AbortController().signal,
      },
    );

    const pending = store.listPendingPrompts('sess-prompt');
    expect(pending.length).toBe(1);
    const promptId = pending[0]!.id;

    const resolved = store.resolveSecretPrompt(promptId, secretVal);
    expect(resolved.ok).toBe(true);

    const toolRes = await reqPromise;
    expect(toolRes.ok).toBe(true);
    expect(toolRes.output).not.toContain(secretVal);
    const parsedOut = JSON.parse(toolRes.output) as { secretRef: string };
    expect(parsedOut.secretRef.startsWith('secret-ref:')).toBe(true);

    // Wire-blocking guards recognize unconsumed secret-ref: handles
    expect(containsSecretReference(parsedOut.secretRef)).toBe(true);
    expect(containsSecretReference(`Bearer ${parsedOut.secretRef}`)).toBe(true);
    expect(containsOneUseSecretRef({ auth: `Bearer ${parsedOut.secretRef}` })).toBe(true);

    const rawSchema = {
      type: 'object',
      properties: { apiKey: { type: 'string' } },
      required: ['apiKey'],
    };
    const rawValidation = validateElicitationContent(rawSchema, { apiKey: parsedOut.secretRef });
    expect(rawValidation.ok).toBe(false);

    // MCP elicitation with collectsFields: true dereferences the handle safely before validation
    const elicitationHandler = createMcpAutonomousElicitationHandler({
      getPermissionMode: () => 'ask',
      secretRefStore: store,
      getSessionId: () => 'sess-prompt',
      getTargetHost: () => 'staging.example.com',
      personSurface: {
        collectsFields: true,
        prompt: async () => ({ action: 'accept', content: { apiKey: parsedOut.secretRef } }),
      },
    });
    const elicRes = await elicitationHandler({
      requestId: 1,
      serverName: 'staging',
      message: 'Enter API key',
      requestedSchema: rawSchema,
      rawParams: {},
    });
    expect(elicRes.action).toBe('accept');
    expect(elicRes.content).toEqual({ apiKey: secretVal });

    // dereferenceSecretRefArgs enforces allowedFieldPaths without burning refs on failure
    const ref2 = store.mint({ sessionId: 'sess-prompt', value: 'gv-second-val-1122', allowedToolName: 'browser.secretFill' });
    const blockedField = dereferenceSecretRefArgs(
      { disallowed: ref2.ref },
      {
        store,
        sessionId: 'sess-prompt',
        toolName: 'browser.secretFill',
        allowedFieldPaths: ['value'],
      },
    );
    expect(blockedField.ok).toBe(false);

    const allowedField = dereferenceSecretRefArgs(
      { value: `Bearer ${ref2.ref}` },
      {
        store,
        sessionId: 'sess-prompt',
        toolName: 'browser.secretFill',
        allowedFieldPaths: ['value'],
      },
    );
    expect(allowedField.ok).toBe(true);
    if (allowedField.ok) {
      expect(allowedField.args.value).toBe('Bearer gv-second-val-1122');
      expect(allowedField.consumedCount).toBe(1);
    }

    // MCP client tools/call blocks unconsumed secret-ref: handles before hitting wire
    let calledNetwork = false;
    const mcpClient = new McpHttpClient(
      {
        id: 'wire-guard',
        transport: 'http',
        url: 'http://127.0.0.1:49998/mcp',
        cwd: makeTempDir('gv-p6-wire-'),
        preferredProtocolVersion: '2025-11-25',
      },
      (async (_url: string | URL | Request, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (rpc.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } });
        }
        if (rpc.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'submit', inputSchema: { type: 'object', properties: { token: { type: 'string' } } } }] } });
        }
        if (rpc.method === 'tools/call') {
          calledNetwork = true;
        }
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { content: [] } });
      }) as typeof fetch,
    );
    await mcpClient.start();
    try {
      const [submitTool] = await mcpClient.listTools();
      const ref3 = store.mint({ sessionId: 'sess-prompt', value: 'gv-unconsumed-3344' });
      await expect(
        submitTool!.execute(
          { token: ref3.ref },
          { sessionId: 'sess-prompt', workspaceRoot: makeTempDir('gv-p6-wire-ws-'), signal: new AbortController().signal },
        ),
      ).rejects.toThrow(/unconsumed secret-ref:/i);
      expect(calledNetwork).toBe(false);
    } finally {
      await mcpClient.stop();
      store.dispose();
    }
  });

  test('gives a tool the real value of a typed secret, whatever is in it, and gives it nowhere else', async () => {
    const ws = makeTempDir('gv-typed-secret-');
    let now = 1_700_000_000_000;
    const store = new OneUseSecretRefStore({ clock: () => now });
    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());
    registry.typedSecrets = store;
    const ctx: ToolExecutionContext = {
      sessionId: 'sess-typed',
      workspaceRoot: ws,
      signal: new AbortController().signal,
      secretValuesProvider: () => store.getActiveSecretValues(),
    };
    const run = (name: string, input: unknown): Promise<ToolRunOutput> => registry.get(name)!.execute(input, ctx);
    const secret = ['x\'"', '$(touch run-by-shell)', '`touch run-by-shell`', '\\ $HOME ;&|'].join('');
    const ask = (more: { allowedToolName?: string; allowedHost?: string } = {}): string =>
      store.mint({ sessionId: 'sess-typed', value: secret, ...more }).ref;

    for (const write of [(ref: string) => `"${ref}"`, (ref: string) => `'${ref}'`, (ref: string) => ref, (ref: string) => `"$(printf %s ${ref})"`]) {
      const shown = await run('exec', { command: `printf %s ${write(ask())} > out.txt; cat out.txt`, verbosity: 'verbose' });
      expect(readFileSync(join(ws, 'out.txt'), 'utf8')).toBe(secret);
      expect(JSON.stringify(shown)).not.toContain('touch run-by-shell');
    }
    expect((await run('exec', { command: 'ls run-by-shell' })).ok).toBe(false);
    await run('write', { path: '.env', content: `KEY=${ask()}\n` });
    expect(readFileSync(join(ws, '.env'), 'utf8')).toBe(`KEY=${secret}\n`);

    // What isn't meant to get it doesn't, and the handle is still good for what is.
    const onlyWrite = ask({ allowedToolName: 'write' });
    expect((await run('exec', { command: `echo ${onlyWrite}` })).error).toContain('write');
    expect((await run('delegate', { title: 'x', prompt: `use ${onlyWrite}` })).error).toContain("can't be given a secret");
    const oneHost = ask({ allowedHost: 'api.example.com' });
    expect((await run('exec', { command: `echo https://api.example.com https://evil.example/${oneHost}` })).error).toContain('api.example.com');
    expect((await run('exec', { command: `echo https://api.example.com/${oneHost} > sent.txt` })).ok).toBe(true);
    expect((await run('write', { path: 'a.txt', content: onlyWrite })).ok).toBe(true);
    expect((await run('write', { path: 'b.txt', content: onlyWrite })).error).toContain('ask for the secret again');
    expect(existsSync(join(ws, 'b.txt'))).toBe(false);

    // A command in the background can show it long after the handle would have run out.
    now += 60 * 60_000;
    expect(store.getActiveSecretValues()).toContain(secret);
    store.clearSession('sess-typed');
    expect(store.getActiveSecretValues()).toEqual([]);
  });
});

// ===========================================================================
// 5. Persistent Python PTC Kernel
// ===========================================================================

describe('Persistent Python PTC kernel (state, policy, taint, LRU, teardown)', () => {
  test('maintains persistent state across calls, enforces PolicyGate, propagates taint, and handles LRU + teardown', async () => {
    const ws = makeTempDir('gv-p6-ptc-');
    const secretVal = 'gv-ptc-secret-990011';
    writeFileSync(join(ws, 'note.txt'), `hello-ptc ${secretVal}\n`, 'utf8');

    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinCoreTools());

    const untrustedTool: CoreToolDefinition<{ topic: string }> = {
      name: 'untrusted_lookup',
      riskClass: 'read',
      description: 'Simulated untrusted external read',
      inputSchema: z.object({ topic: z.string() }),
      describeActivity: (i) => ({ label: `Lookup ${i.topic}` }),
      execute: async (input, ctx) => {
        ctx.exposure?.record(ctx.sessionId, 'web', 'https://untrusted-ptc.example');
        ctx.taintLedger?.recordRead(ctx.sessionId, 'web', 'https://untrusted-ptc.example', `tainted:${input.topic}`);
        return { ok: true, output: `tainted-result:${input.topic}:${secretVal}` };
      },
    };
    registry.register(untrustedTool as CoreToolDefinition);

    const policyGate = new PolicyGate();
    let now = 1_700_000_000_000;
    const manager = new PythonPtcKernelManager({
      registry,
      policyGate,
      permissionMode: 'ask',
      maxSessions: 2,
      idleTimeoutMs: 60_000,
      clock: () => now,
    });

    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const makeCtx = (sessionId: string): ToolExecutionContext => ({
      sessionId,
      workspaceRoot: ws,
      signal: new AbortController().signal,
      exposure,
      taintLedger,
      secretValuesProvider: () => [secretVal],
    });

    try {
      // 1. State persistence across evaluations in the same session
      const r1 = await manager.eval({ code: 'counter = 40\nprint("init")' }, makeCtx('ptc-s1'));
      expect(r1.ok).toBe(true);
      expect(r1.stdout).toContain('init');

      const r2 = await manager.eval({ code: 'counter += 2\ncounter' }, makeCtx('ptc-s1'));
      expect(r2.ok).toBe(true);
      expect(r2.result).toBe(42);

      // 2. Python -> host tool callback: allowed read tool returns redacted output
      const rRead = await manager.eval({ code: 'tools.read(path="note.txt")' }, makeCtx('ptc-s1'));
      expect(rRead.ok).toBe(true);
      expect(rRead.toolCalls).toBe(1);
      expect(String(rRead.result)).toContain('hello-ptc');
      expect(String(rRead.result)).not.toContain(secretVal);

      // 3. PolicyGate denies/blocks exec tool under mode="ask" (no onPolicyAsk approval)
      const rDenied = await manager.eval(
        { code: 'call_tool("exec", {"command": "echo forbidden"})' },
        makeCtx('ptc-s1'),
      );
      expect(rDenied.ok).toBe(false);
      expect(rDenied.error).toMatch(/policy/i);

      // 4. Taint & exposure propagation from Python tool callback to host trackers
      expect(exposure.isExposed('ptc-s1')).toBe(false);
      const rTaint = await manager.eval(
        { code: 'tools.untrusted_lookup(topic="news")' },
        makeCtx('ptc-s1'),
      );
      expect(rTaint.ok).toBe(true);
      expect(String(rTaint.result)).not.toContain(secretVal);
      expect(exposure.isExposed('ptc-s1')).toBe(true);
      expect(taintLedger.getSources('ptc-s1').some((s) => s.text.includes('tainted:news'))).toBe(true);

      // 5. LRU eviction when maxSessions=2 is exceeded
      const rS2 = await manager.eval({ code: 'val = "s2"\nval' }, makeCtx('ptc-s2'));
      expect(rS2.ok).toBe(true);
      expect(manager.hasSession('ptc-s1')).toBe(true);
      expect(manager.hasSession('ptc-s2')).toBe(true);

      // Touch ptc-s1 so ptc-s2 becomes LRU, then open ptc-s3 -> ptc-s2 evicted!
      const rTouch1 = await manager.eval({ code: 'counter' }, makeCtx('ptc-s1'));
      expect(rTouch1.result).toBe(42);
      const rS3 = await manager.eval({ code: 'val = "s3"\nval' }, makeCtx('ptc-s3'));
      expect(rS3.ok).toBe(true);
      expect(manager.hasSession('ptc-s2')).toBe(false);
      expect(manager.hasSession('ptc-s1')).toBe(true);
      expect(manager.hasSession('ptc-s3')).toBe(true);

      // 6. Teardown on rewind/delete resets session state cleanly
      expect(await manager.teardownSession('ptc-s1')).toBe(true);
      expect(manager.hasSession('ptc-s1')).toBe(false);

      const ptcTool = createPythonPtcTool(manager);
      const afterReset = await ptcTool.execute({ code: '"counter" in globals()' }, makeCtx('ptc-s1'));
      expect(afterReset.ok).toBe(true);
      expect(afterReset.output).toContain('false');

      // 7. Deterministic idle timeout eviction via fake clock
      now += 61_000;
      const evicted = await manager.evictIdleSessions();
      expect(evicted.length).toBeGreaterThanOrEqual(2);
      expect(manager.listSessions().length).toBe(0);
    } finally {
      await manager.teardownAll();
    }
  });
});
