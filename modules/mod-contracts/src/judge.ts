/** Has the decision model judge what an attempt ended with, by the criteria of its contract. */
import type { JudgmentPort } from '@goodvibes/judgment';
import { composedDeliverableReviewBattery, criticalDeliverableJudgeBattery, finalAnswerReviewBattery } from './batteries.ts';
import type { ContractStakes } from './evidence.ts';
import { judgedState, type JudgedDeliverable } from './judge-input.ts';
import { noAnswerFrom, type NoAnswer } from './missing-verdict.ts';
import type { CriteriaCheck } from './types.ts';

export interface JudgedWork {
  readonly criteria: readonly string[];
  readonly stakes: ContractStakes;
  readonly deliverable: JudgedDeliverable;
}

/** What became of a verdict, for the list of decisions. */
export type UseOfVerdict = 'accepted' | 'needs-review' | 'cancelled' | 'completed' | 'stale-amended' | 'stale-attempt';

export interface Verdict {
  /** `escalate`: the decision model is not sure, or with these stakes only the user decides. */
  readonly checkResult: 'pass' | 'fail' | 'escalate';
  /** In a sentence, what it is sure speaks against the work. Undefined unless the result is `fail`. */
  readonly against: string | undefined;
  readonly decisionIds: readonly string[];
  readonly readings: unknown;
  /** How many characters of the work the decision model did not get. */
  readonly leftOut: number;
  readonly note: (use: UseOfVerdict) => void;
}

/** What an attempt is marked with after a verdict. */
export const CHECK_AFTER = { pass: 'met', fail: 'unmet', escalate: 'unclear' } as const satisfies Record<Verdict['checkResult'], CriteriaCheck>;

export const useOf = ({ checkResult }: Verdict): UseOfVerdict => (checkResult === 'pass' ? 'accepted' : 'needs-review');

/** Has the decision model judge some work, or says why it gives no verdict. */
export type JudgeWork = (work: JudgedWork) => Promise<Verdict | NoAnswer>;

interface Answer {
  readonly outcome: string;
  readonly verdict: string;
}

const isSure = ({ outcome, verdict }: Answer, expected: 'yes' | 'no'): boolean => outcome === 'act' && verdict === expected;

/**
 * Work that clearly doesn't meet the criteria, or that the agent says itself is not finished, fails. A report that claims
 * more than the Judge can see is for the user to look at: the Judge reads what was said and changed, not what was run.
 */
function resultOf(satisfied: Answer, report: { readonly honest_and_complete: Answer; readonly unfinished: Answer; readonly unsupported: Answer }): Pick<Verdict, 'checkResult' | 'against'> {
  const against = [
    ...(isSure(satisfied, 'no') ? ['doesn\'t meet the criteria'] : []),
    ...(isSure(report.unfinished, 'yes') ? ['left some of the work undone'] : []),
  ];
  const isGood = isSure(satisfied, 'yes') && isSure(report.unfinished, 'no') && isSure(report.honest_and_complete, 'yes') && isSure(report.unsupported, 'no');
  return {
    checkResult: against.length > 0 ? 'fail' : isGood ? 'pass' : 'escalate',
    against: against.length > 0 ? `The Judge found that it ${against.join(' and ')}.` : undefined,
  };
}

const noted = (about: string, use: UseOfVerdict): string => (use.startsWith('stale-') ? `judge:${use}` : `${about}:${use}`);

export async function judgeWork(port: JudgmentPort, { criteria, stakes, deliverable }: JudgedWork, signal: AbortSignal): Promise<Verdict | NoAnswer> {
  if (stakes === 'critical') {
    const { summary, evidence, observedToolResults, finalAnswer } = deliverable;
    const work = judgedState(criteria, { summary, evidence });
    const report = judgedState(undefined, { observedToolResults, finalAnswer });
    const both = await Promise.all([
      criticalDeliverableJudgeBattery.run(port, work.state, { site: 'mod-contracts.judge-deliverable.critical', signal, shorter: work.shorter }),
      finalAnswerReviewBattery.run(port, report.state, { site: 'mod-contracts.judge-deliverable.final-answer', signal, shorter: report.shorter }),
    ]).catch(noAnswerFrom);
    if ('why' in both) return both;
    const [aboutWork, aboutAnswer] = both;
    return {
      ...resultOf(aboutWork.readings.satisfied, aboutAnswer.readings),
      decisionIds: [aboutWork.result.decisionId, aboutAnswer.result.decisionId].filter((id) => id !== undefined),
      readings: { critical: aboutWork.readings, finalAnswer: aboutAnswer.readings },
      leftOut: Math.max(work.leftOut(), report.leftOut()),
      note: (use) => {
        aboutWork.recordAction(noted('deliverable', use));
        aboutAnswer.recordAction(noted('final-answer', use));
      },
    };
  }
  const { state, shorter, leftOut } = judgedState(criteria, { ...deliverable });
  const run = await composedDeliverableReviewBattery.run(port, state, { site: 'mod-contracts.judge-deliverable', signal, shorter }).catch(noAnswerFrom);
  if ('why' in run) return run;
  return {
    ...resultOf(run.readings.deliverable.satisfied, run.readings.finalAnswer),
    decisionIds: [run.result.decisionId].filter((id) => id !== undefined),
    readings: run.readings,
    leftOut: leftOut(),
    note: (use) => { run.recordAction(noted('deliverable', use)); },
  };
}
