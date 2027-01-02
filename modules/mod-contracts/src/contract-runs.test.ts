import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import { createAcceptancePolicySnapshot, createContractsModule, type ContractEngine } from './index.ts';

type Options = NonNullable<Parameters<typeof createContractsModule>[1]>;

let db: Database;
const ends: (() => void | Promise<void>)[] = [];
beforeEach(() => { db = new Database(':memory:'); });
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
  db.close();
});

/** The module with its calls and tools, as the daemon has it. */
async function contracts(options: Options = {}) {
  let engine: ContractEngine | null = null;
  const calls = new Map<string, (input: unknown) => Promise<unknown>>();
  const tools = new Map<string, (input: unknown, sessionId?: string, signal?: AbortSignal) => Promise<{ readonly output: string; readonly isError?: boolean | undefined; readonly detail?: string | undefined }>>();
  const module = createContractsModule(db, { ...options, onReady: (ready) => { engine = ready; } });
  const ctx: ModuleContext = {
    registerRpc: (spec) => { calls.set(spec.method, async (input) => spec.handler(spec.inputSchema.parse(input))); },
    registerTool: (spec) => {
      tools.set(spec.name, async (input, sessionId = 'mine', signal) =>
        spec.execute(spec.inputSchema.parse(input), { cwd: '/', workspaceRoot: '/', sessionId, ...(signal ? { signal } : {}) }));
    },
    publishEvent: (event) => ({ seq: 0, eventId: 'event', ts: 0, event }),
  };
  await module.setup(ctx);
  ends.push(() => module.dispose?.());
  return {
    engine: engine! as ContractEngine,
    call: <T>(method: string, input: unknown) => calls.get(method)!(input) as Promise<T>,
    use: (name: string, ...rest: Parameters<NonNullable<ReturnType<typeof tools.get>>>) => tools.get(name)!(...rest),
    dispose: () => module.dispose?.(),
  };
}

const about = { projectId: 'proj', title: 'Payments', goal: 'Build the checkout', criteria: ['pay.txt is there'] };

test('a contract that is over stays as it is', async () => {
  const { engine } = await contracts();
  const { id } = engine.createContract({ ...about, stakes: 'high' });
  const task = engine.addTask({ contractId: id, title: 'First' });
  const attempt = engine.addAttempt({ contractId: id, label: 'One', driverId: 'native', sessionId: 'session-1', summary: 'At work' });
  expect(engine.updateStatus(id, 'cancelled')).toBe(true);
  const before = engine.getContractDetail(id);

  expect(() => engine.amendContract({ contractId: id, instruction: 'Late', add: ['More'], stakes: 'critical' })).toThrow(/cancelled/);
  expect(() => engine.addTask({ contractId: id, title: 'Late' })).toThrow(/cancelled/);
  expect(() => engine.addAttempt({ contractId: id, label: 'Late', driverId: 'native', summary: '' })).toThrow(/cancelled/);
  expect(() => engine.recordCheck({
    contractId: id, scope: 'deliverable', targetId: id, result: 'pass', policy: createAcceptancePolicySnapshot('high'), decisionIds: [], receipt: {},
  })).toThrow(/cancelled/);
  for (const status of ['draft', 'running', 'verifying', 'completed', 'failed', 'cancelled'] as const) expect(engine.updateStatus(id, status)).toBe(false);
  expect(engine.updateCriteriaStatuses(id, 'met')).toBe(false);
  expect(engine.updateTask({ taskId: task.id, status: 'completed' })).toBe(false);
  expect(engine.updateAttempt(attempt.id, { summary: 'Late', verificationStatus: 'passed' })).toBe(false);
  expect(engine.updateAttemptBySession('session-1', { summary: 'Late' })).toBe(false);
  expect(await engine.onPostTurn({ sessionId: 'session-1', status: 'completed', content: 'Late' })).toBeNull();
  expect(engine.getContractDetail(id)).toEqual(before);
});

test('a changed contract keeps the readings of what stayed the same, and no two criteria get one ID', async () => {
  const { engine } = await contracts();
  const { id } = engine.createContract({ ...about, criteria: ['first', 'second', 'third'] });
  engine.updateCriteriaStatuses(id, 'met');
  engine.amendContract({ contractId: id, instruction: 'Less', dropIds: ['crit_2'] });
  engine.amendContract({ contractId: id, instruction: 'More', add: ['fourth'], reword: { crit_3: 'third, in words' } });
  expect(engine.getContract(id)?.structuredCriteria).toMatchObject([
    { id: 'crit_1', text: 'first', status: 'met' },
    { id: 'crit_3', text: 'third, in words', status: 'unread' },
    { id: 'crit_4', text: 'fourth', status: 'unread' },
  ]);
});

test('an agent led by somebody from outside sees the contracts of its own project only', async () => {
  const { engine, use } = await contracts({
    isNonOwnerSession: (id) => id !== 'mine',
    getSessionProjectId: (id) => (id === 'led' ? 'proj' : undefined),
  });
  const own = engine.createContract(about);
  const others = [1, 2, 3].map((n) => engine.createContract({ ...about, projectId: 'secret', title: `Secret ${n}` }));
  db.query('UPDATE mod_contracts SET updated_at = updated_at + 1000 WHERE project_id = ?').run('secret');
  const attempt = engine.addAttempt({ contractId: others[0]!.id, label: 'One', driverId: 'native', summary: 'Secret work' });

  const seen = await use('contract_list', { limit: 2 }, 'led');
  expect(seen.output).toContain(own.id);
  expect(seen.output).not.toContain('Secret');
  expect(await use('contract_list', { attemptId: attempt.id }, 'led')).toMatchObject({ isError: true });
  expect(await use('contract_list', {}, 'nowhere')).toMatchObject({ isError: true });
  expect((await use('contract_list', {})).output).toContain('Secret 3');
});

test('nothing starts for a contract that was cancelled meanwhile', async () => {
  let isMaking = (): void => {};
  let goOn = (): void => {};
  const removed: string[] = [];
  const launched: string[] = [];
  const stopped: string[] = [];
  let launch = async (): Promise<{ readonly sessionId: string }> => ({ sessionId: 'session-1' });
  const { engine, call } = await contracts({
    resolveProjectPath: () => '/srv/project',
    worktreeProvisioner: {
      createWorktree: async ({ attemptId }) => {
        isMaking();
        await new Promise<void>((resolve) => { goOn = resolve; });
        return { worktreePath: `/srv/trees/${attemptId}`, branchName: 'gv/one' };
      },
      diffWorktree: async () => ({ diffStat: '', unifiedDiff: '' }),
      mergeWorktree: async () => ({ ok: true }),
      removeWorktree: async ({ worktreePath }) => { removed.push(worktreePath); },
    },
    launchAttempt: async ({ attemptId = '', onSessionCreated }) => {
      launched.push(attemptId);
      onSessionCreated?.('session-1');
      return launch();
    },
    cancelSession: async (id) => { stopped.push(id); },
  });
  const run = async (end: (id: string) => void) => {
    const { id } = engine.createContract(about);
    const making = new Promise<void>((resolve) => { isMaking = resolve; });
    const running = call('contracts.run', { contractId: id });
    running.catch(() => {});
    await Promise.race([making, running]);
    end(id);
    goOn();
    return running;
  };
  await expect(run((id) => { engine.updateStatus(id, 'cancelled'); })).rejects.toThrow(/cancelled/);
  expect([launched.length, removed.length]).toEqual([0, 1]);

  // A chat that was made, but could not be given its message, does not stay at work.
  launch = async () => { throw new Error('no such model'); };
  await expect(run(() => {})).rejects.toThrow('no such model');
  expect([launched.length, removed.length, stopped]).toEqual([1, 2, ['session-1']]);
});

test('an attempt that ends before its launch does is checked all the same', async () => {
  let engine: ContractEngine | undefined;
  const made = await contracts({
    launchAttempt: async ({ onSessionCreated }) => {
      onSessionCreated?.('fast');
      await engine?.onPostTurn({ sessionId: 'fast', status: 'completed', content: 'All done already.' });
      // A turn of any other chat is no business of a contract.
      expect(await engine?.onPostTurn({ sessionId: 'another', status: 'completed', content: 'Hi' })).toBeNull();
      return { sessionId: 'fast' };
    },
  });
  engine = made.engine;
  const { id } = engine.createContract({ ...about, criteria: [] });
  await made.call('contracts.run', { contractId: id });
  const attempt = engine.getAttemptBySession('fast');
  expect(attempt).toMatchObject({ verificationStatus: 'passed', answer: 'All done already.' });
  expect(await engine.pickWinnerWithMerge(id, attempt!.id)).toEqual({ ok: true, merged: false });
  expect(engine.getContract(id)?.status).toBe('completed');
});

test('a device that may not see the folders of this computer gets no worktree and no path', async () => {
  let isPeer = false;
  const launches: { readonly worktree?: boolean | undefined; readonly worktreePath?: string | undefined }[] = [];
  const { engine, call } = await contracts({
    resolveProjectPath: () => '/srv/project',
    isPeerCaller: () => isPeer,
    shouldStripHostPaths: () => isPeer,
    worktreeProvisioner: {
      createWorktree: async () => { throw new Error('made a worktree'); },
      diffWorktree: async () => ({ diffStat: '', unifiedDiff: '' }),
      mergeWorktree: async () => ({ ok: true }),
      removeWorktree: async () => {},
    },
    launchAttempt: async ({ worktree, worktreePath }) => {
      launches.push({ worktree, worktreePath });
      return { sessionId: `session-${launches.length}` };
    },
  });
  const { id } = engine.createContract(about);
  engine.addAttempt({ contractId: id, label: 'One', driverId: 'native', summary: 'x', worktreePath: '/srv/trees/one', branchName: 'gv/one' });
  isPeer = true;
  await call('contracts.run', { contractId: id });
  expect(launches).toEqual([{ worktree: false, worktreePath: undefined }]);
  expect(JSON.stringify(await call('contracts.detail', { contractId: id }))).not.toContain('/srv/trees');
  isPeer = false;
  expect(JSON.stringify(await call('contracts.detail', { contractId: id }))).toContain('/srv/trees');
});

test('a chat works on one attempt, and only in its own project', async () => {
  const { engine } = await contracts({ getSessionProjectId: (id) => (id === 'elsewhere' ? 'another' : 'proj') });
  const { id } = engine.createContract(about);
  const add = (sessionId: string) => engine.addAttempt({ contractId: id, label: 'One', driverId: 'native', sessionId, summary: 'x' });
  expect(() => add('elsewhere')).toThrow(/in another project than the contract/);
  add('here');
  expect(() => add('here')).toThrow(/works on another attempt already/);
});

test('a claim is checked against the lines it cites', async () => {
  let sure = 0.99;
  const { port, requests } = fakePort(() => noulAnswer(sure));
  const { use } = await contracts({ judgmentPort: () => port });
  const claim = { claim: 'WAL is on', evidenceContent: 'line1\nPRAGMA journal_mode = WAL;\nline3', startLine: 2, endLine: 2 };
  expect(await use('contract_verify_citations', claim)).toMatchObject({ detail: 'supported' });
  sure = 0.01;
  expect(await use('contract_verify_citations', claim)).toMatchObject({ detail: 'unsupported' });
  sure = 0.55;
  expect(await use('contract_verify_citations', claim)).toMatchObject({ detail: 'needs-review', output: expect.stringContaining('PRAGMA') });
  expect(requests).toHaveLength(3);
  await expect(use('contract_verify_citations', { ...claim, endLine: 1 })).rejects.toThrow(/endLine/);
  await expect(use('contract_verify_citations', { claim: 'x', evidenceContent: 'y', endLine: 2 })).rejects.toThrow(/startLine/);
});
