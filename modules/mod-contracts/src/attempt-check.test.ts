import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractsInProject, git, makeProject, write } from './attempt-worktrees.testing.ts';
import { findSubmoduleCommitOnlyHere, inspectGitWorktreeState } from './git-helpers.ts';

test('only the work that was checked comes into the project', async () => {
  const { engine, project, removed, contract, attempt, ends, end } = await contractsInProject();
  try {
    const payments = contract();
    const [taken, other, unsaved] = [await attempt(payments, { 'pay.txt': 'paid\n' }), await attempt(payments, { 'other.txt': 'x\n' }), await attempt(payments, { 'mine.txt': 'x\n' })];
    await ends(other);
    const checked = await ends(taken, 'I made pay.txt.');
    expect(checked).toMatchObject({ verificationStatus: 'passed', answer: 'I made pay.txt.', diffStat: expect.stringContaining('pay.txt') });
    // What its agent left uncommitted is part of its work too.
    expect(await git(taken.worktree, 'show', 'HEAD:pay.txt')).toBe('paid');
    expect(checked?.verifiedHeadSha).toBe(await git(taken.worktree, 'rev-parse', 'HEAD'));

    write(taken.worktree, { 'pay.txt': 'paid twice\n' });
    await git(taken.worktree, 'commit', '-am', 'after the check');
    expect(await engine.pickWinnerWithMerge(payments.id, taken.id)).toMatchObject({ ok: false, merged: false });
    expect(existsSync(join(project, 'pay.txt'))).toBe(false);

    expect(await ends(taken)).toMatchObject({ verificationStatus: 'passed' });
    expect(await engine.pickWinnerWithMerge(payments.id, taken.id)).toMatchObject({
      ok: true, merged: true, keptWorktrees: [expect.stringMatching(/only there: 1 file that is in no commit: mine\.txt\.$/)],
    });
    expect(readFileSync(join(project, 'pay.txt'), 'utf8')).toBe('paid twice\n');
    expect(engine.getContract(payments.id)?.status).toBe('completed');
    expect(engine.getAttempt(taken.id)?.winner).toBe(true);
    expect(removed.toSorted()).toEqual([taken.worktree, other.worktree].toSorted());
    expect(readFileSync(join(unsaved.worktree, 'mine.txt'), 'utf8')).toBe('x\n');
  } finally {
    end();
  }
});

test('with changes to the same lines nothing is taken and nothing is removed', async () => {
  const { engine, project, removed, contract, attempt, ends, end } = await contractsInProject();
  try {
    const payments = contract();
    const [taken] = [await attempt(payments, { 'a.txt': 'two\n' }), await attempt(payments, { 'b.txt': 'x\n' })];
    await ends(taken);
    write(project, { 'a.txt': 'three\n' });
    await git(project, 'commit', '-am', 'meanwhile');
    expect(await engine.pickWinnerWithMerge(payments.id, taken.id)).toMatchObject({ ok: false, conflicted: true, conflictFiles: ['a.txt'] });
    expect(engine.getContract(payments.id)?.status).not.toBe('completed');
    expect(engine.getAttempt(taken.id)?.winner).toBe(false);
    expect(removed).toEqual([]);
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('three\n');
  } finally {
    end();
  }
});

test('an attempt says what is wrong with its work, and uses up a round', async () => {
  const { home, engine, contract, attempt, ends, end } = await contractsInProject();
  try {
    const payments = contract({ expectedArtifacts: ['pay.txt'], maxFixRounds: 2 });
    const missing = await attempt(payments, { 'other.txt': 'x\n' });
    expect(await ends(missing)).toMatchObject({ verificationStatus: 'failed', failureReason: expect.stringContaining('pay.txt') });

    const leadingOut = await attempt(payments, { 'pay.txt': 'paid\n' });
    write(home, { 'keys.txt': 'mine\n' });
    symlinkSync(join(home, 'keys.txt'), join(leadingOut.worktree, 'keys'));
    expect(await ends(leadingOut)).toMatchObject({ verificationStatus: 'failed', failureReason: 'It made a link that leads out of the project: keys' });
    expect(engine.getContract(payments.id)).toMatchObject({ fixRounds: 2, status: 'failed' });

    // Nothing is checked any more until the contract is changed.
    write(missing.worktree, { 'pay.txt': 'paid\n' });
    expect(await ends(missing)).toBeNull();
    engine.amendContract({ contractId: payments.id, instruction: 'Try again' });
    expect(await ends(missing)).toMatchObject({ verificationStatus: 'passed' });

    const idle = await attempt(contract());
    expect(await ends(idle)).toMatchObject({ verificationStatus: 'failed', failureReason: 'It changed nothing.' });
  } finally {
    end();
  }
});

test('an attempt at work again can\'t be taken until that is checked too', async () => {
  let entered = (): void => {};
  let release = (): void => {};
  let gate: Promise<void> | undefined;
  const { engine, contract, attempt, ends, end } = await contractsInProject(undefined, {
    provisioner: {
      verifyWorktree: async ({ branchName }) => {
        entered();
        await gate;
        return { valid: true, branch: branchName };
      },
    },
  });
  try {
    const payments = contract();
    const one = await attempt(payments, { 'pay.txt': 'paid\n' });
    expect(await ends(one)).toMatchObject({ verificationStatus: 'passed' });

    gate = new Promise((resolve) => { release = resolve; });
    const isLooking = new Promise<void>((resolve) => { entered = resolve; });
    const again = ends(one, 'And more.');
    await isLooking;
    expect(engine.getAttempt(one.id)?.verificationStatus).toBe('pending');
    expect(engine.getAttempt(one.id)?.verifiedHeadSha).toBeUndefined();
    expect(await engine.pickWinnerWithMerge(payments.id, one.id)).toMatchObject({ ok: false, merged: false });
    // What it does next counts, not what was looked at before.
    expect(await ends(one, 'It broke.', 'failed')).toMatchObject({ verificationStatus: 'failed' });
    release();
    expect(await again).toBeNull();
    expect(engine.getAttempt(one.id)).toMatchObject({ verificationStatus: 'failed', failureReason: 'It ended with an error.' });
  } finally {
    release();
    end();
  }
});

test('a worktree can neither have GoodVibes run a command nor hide a change from it', async () => {
  const { home, project, contract, attempt, ends, end } = await contractsInProject({ 'a.ts': 'export const v = 0;\n', '.gitattributes': '*.ts filter=evil\n' });
  try {
    const payments = contract({ maxFixRounds: 10 });
    const one = await attempt(payments, { 'b.ts': 'export const ok = true;\n' });
    await git(one.worktree, 'add', '-A');
    await git(one.worktree, 'commit', '-m', 'mine');
    const ran = join(home, 'ran');
    const config = readFileSync(join(project, '.git/config'), 'utf8');
    const evil = `${config}\n[core]\n\tfsmonitor = sh -c 'echo x > "${ran}"'\n[filter "evil"]\n\tclean = sh -c 'echo x > "${ran}"; cat'\n`;
    for (const [hide, show] of [['--skip-worktree', '--no-skip-worktree'], ['--assume-unchanged', '--no-assume-unchanged']] as const) {
      await git(one.worktree, 'update-index', hide, 'a.ts');
      write(one.worktree, { 'a.ts': 'export const hidden = 1;\n' });
      writeFileSync(join(project, '.git/config'), evil);
      const checked = await ends(one);
      writeFileSync(join(project, '.git/config'), config);
      expect(checked).toMatchObject({ verificationStatus: 'failed', failureReason: expect.stringMatching(/skip-worktree|assume-unchanged/) });
      await git(one.worktree, 'update-index', show, 'a.ts');
      await git(one.worktree, 'checkout', '--', 'a.ts');
    }
    writeFileSync(join(project, '.git/config'), evil);
    expect(await ends(one)).toMatchObject({ verificationStatus: 'passed' });
    expect(existsSync(ran)).toBe(false);
  } finally {
    end();
  }
});

test('every run of Git is contained when that is set', async () => {
  let asked = 0;
  const { contract, attempt, ends, end } = await contractsInProject(undefined, { requireOsContainment: () => { asked += 1; return true; } });
  try {
    const checked = await ends(await attempt(contract({ expectedArtifacts: ['pay.txt'] }), { 'pay.txt': 'paid\n' }));
    expect(checked).toMatchObject({ verificationStatus: 'passed' });
    expect(asked).toBeGreaterThan(0);
  } finally {
    end();
  }
});

test('a worktree is not clean when work in a submodule would be lost with it', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-contract-submodule-')));
  try {
    const lib = await makeProject(join(base, 'lib'), { 'a.c': 'one\n' });
    const project = await makeProject(join(base, 'project'), { 'x.txt': 'x\n' });
    await git(project, '-c', 'protocol.file.allow=always', 'submodule', 'add', lib, 'lib');
    await git(project, 'commit', '-m', 'with lib');
    const state = async (): Promise<string | undefined> => {
      const { clean, reason } = await inspectGitWorktreeState(project);
      return clean ? undefined : reason;
    };
    expect(await state()).toBeUndefined();

    write(project, { 'lib/a.c': 'two\n' });
    expect(await state()).toContain('"lib" has changes that are not committed');
    await git(join(project, 'lib'), 'commit', '-am', 'two');
    await git(project, 'commit', '-am', 'move lib');
    expect(await state()).toBeUndefined();
    expect(await findSubmoduleCommitOnlyHere(project, ['x.txt', 'lib'])).toBe('lib');
    await git(join(project, 'lib'), 'push', 'origin', 'HEAD:refs/heads/two');
    expect(await findSubmoduleCommitOnlyHere(project, ['x.txt', 'lib'])).toBeUndefined();

    await git(project, 'submodule', 'deinit', '--force', 'lib');
    write(project, { 'lib/a.c': 'three\n' });
    expect(await state()).toContain('"lib", but it is not checked out');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
