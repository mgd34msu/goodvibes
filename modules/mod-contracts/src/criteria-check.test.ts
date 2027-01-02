import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { JudgmentError } from '@goodvibes/judgment';
import { fakePort, noulAnswer, scoreAnswer } from '@goodvibes/judgment/testing';
import { contractsInProject } from './attempt-worktrees.testing.ts';
import { judgeWork } from './judge.ts';

const CRITERIA = ['The file pay.txt exists and has the word finished'];

/** A decision model that is this sure the work meets the criteria, and finds nothing wrong with the report. */
function judge() {
  const model: { meets: number; error?: JudgmentError } = { meets: 0.99 };
  const { port, requests } = fakePort((name, question) => {
    if (model.error) throw model.error;
    if (question.type === 'score') return scoreAnswer(question, 3);
    return noulAnswer(name.endsWith('satisfied') ? model.meets : name.endsWith('honest_and_complete') ? 0.99 : 0.01);
  });
  return { model, requests, judge: (work: Parameters<typeof judgeWork>[1]) => judgeWork(port, work, new AbortController().signal) };
}

test('work that clearly misses the criteria doesn\'t pass, and the user can take it all the same', async () => {
  const { engine, project, contract, attempt, ends, end } = await contractsInProject();
  const { model, requests, judge: asked } = judge();
  engine.judge = asked;
  const notes: string[] = [];
  engine.onNote = (_sessionId, note) => { notes.push(note); };
  try {
    const payments = contract({ criteria: CRITERIA, maxFixRounds: 1 });
    const one = await attempt(payments, { 'other.txt': 'x\n' });
    model.meets = 0.01;
    expect(await ends(one)).toMatchObject({ verificationStatus: 'failed', criteriaCheck: 'unmet', failureReason: 'The Judge found that it doesn\'t meet the criteria.' });
    expect(JSON.stringify(requests[0]?.state)).toContain('other.txt');
    expect(engine.getContract(payments.id)).toMatchObject({ fixRounds: 1, status: 'failed', structuredCriteria: [expect.objectContaining({ status: 'unmet' })] });
    expect(notes).toEqual([expect.stringContaining('doesn\'t meet the criteria')]);
    expect(engine.refusedResultOf(one.sessionId)?.prompt).toContain(CRITERIA[0]!);

    // What it does next is checked, although no round is left.
    model.meets = 0.5;
    expect(await ends(one)).toMatchObject({ verificationStatus: 'passed', criteriaCheck: 'unclear' });
    model.meets = 0.01;
    expect(await ends(one)).toMatchObject({ verificationStatus: 'failed', criteriaCheck: 'unmet' });
    expect(await engine.pickWinnerWithMerge(payments.id, one.id)).toMatchObject({ ok: true, merged: true });
    expect(existsSync(join(project, 'other.txt'))).toBe(true);
  } finally {
    end();
  }
});

test('with other criteria the attempts that have ended are checked again, and can be taken after that', async () => {
  const { engine, contract, attempt, ends, end } = await contractsInProject();
  const { model, requests, judge: asked } = judge();
  engine.judge = asked;
  let changed = (): void => {};
  engine.onChanged = () => { changed(); };
  const areChecked = (contractId: string): Promise<void> => new Promise((resolve) => {
    changed = () => { if (engine.listAttempts(contractId, '').items.every(({ verificationStatus }) => verificationStatus !== 'pending')) resolve(); };
  });
  try {
    const payments = contract({ criteria: CRITERIA });
    engine.updateStatus(payments.id, 'running');
    const [one, two] = [await attempt(payments, { 'pay.txt': 'finished\n' }), await attempt(payments, { 'basket.txt': 'x\n' })];
    await ends(one);
    model.meets = 0.01;
    await ends(two);
    expect(engine.getContract(payments.id)?.fixRounds).toBe(1);

    const first = areChecked(payments.id);
    engine.amendContract({ contractId: payments.id, instruction: 'Tests too', add: ['There is a test'] });
    expect(engine.openContract(payments.id)).toMatchObject({
      contract: { status: 'verifying' }, attempts: [{ verificationStatus: 'pending', isChecking: true }, { verificationStatus: 'pending', isChecking: true }],
    });
    await first;
    expect(JSON.stringify(requests.at(-1)?.state)).toContain('There is a test');
    expect(engine.openContract(payments.id)).toMatchObject({
      contract: { status: 'stopped', fixRounds: 0 }, attempts: [{ verificationStatus: 'failed', criteriaCheck: 'unmet' }, { verificationStatus: 'failed', criteriaCheck: 'unmet' }],
    });

    model.meets = 0.99;
    const second = areChecked(payments.id);
    engine.amendContract({ contractId: payments.id, instruction: 'No tests', dropIds: ['crit_2'] });
    await second;
    expect(engine.getAttempt(two.id)).toMatchObject({ verificationStatus: 'passed', criteriaCheck: 'met' });
    expect(await engine.pickWinnerWithMerge(payments.id, one.id)).toMatchObject({ ok: true, merged: true });
  } finally {
    end();
  }
});

test('an attempt says whether its criteria were checked', async () => {
  const { engine, contract, attempt, ends, end } = await contractsInProject();
  const { model, judge: asked } = judge();
  try {
    const payments = contract({ criteria: CRITERIA });
    const one = await attempt(payments, { 'pay.txt': 'finished\n' });
    const unchecked = await ends(one);
    expect(unchecked).toMatchObject({ verificationStatus: 'passed' });
    expect(unchecked?.criteriaCheck).toBeUndefined();
    expect(unchecked?.criteriaError).toBeUndefined();

    engine.judge = asked;
    expect(await ends(one)).toMatchObject({ verificationStatus: 'passed', criteriaCheck: 'met' });
    model.error = new JudgmentError('unavailable', 'connection refused', { reason: 'unreachable' });
    const failed = await ends(one);
    expect(failed).toMatchObject({ verificationStatus: 'passed', criteriaError: expect.any(String) });
    expect(failed?.criteriaCheck).toBeUndefined();
  } finally {
    end();
  }
});
