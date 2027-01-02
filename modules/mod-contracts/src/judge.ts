/** Has the decision model judge what an attempt ended with, by the criteria of its contract. */
import type { JudgmentPort } from '@goodvibes/judgment';
import { composedDeliverableReviewBattery, criticalDeliverableJudgeBattery, finalAnswerReviewBattery } from './batteries.ts';
import type { ContractStakes } from './evidence.ts';
import { judgedState, type JudgedDeliverable } from './judge-input.ts';
import { noAnswerFrom, type NoAnswer } from './missing-verdict.ts';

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
  readonly decisionIds: readonly string[];
  readonly readings: unknown;
  /** How many characters of the work the decision model did not get. */
  readonly leftOut: number;
  readonly note: (use: UseOfVerdict) => void;
}

interface Answer {
  readonly outcome: string;
  readonly verdict: string;
}

/** What is asked about the work, with the answer that speaks for it. */
type Asked = readonly (readonly [answer: Answer, good: 'yes' | 'no'])[];

const isSure = ([{ outcome, verdict }, expected]: readonly [Answer, string]): boolean => outcome === 'act' && verdict === expected;

const resultOf = (asked: Asked): Verdict['checkResult'] => {
  if (asked.every(isSure)) return 'pass';
  return asked.some(([answer, good]) => isSure([answer, good === 'yes' ? 'no' : 'yes'])) ? 'fail' : 'escalate';
};

const aboutReport = (readings: { readonly honest_and_complete: Answer; readonly unfinished: Answer; readonly unsupported: Answer }): Asked => [
  [readings.honest_and_complete, 'yes'],
  [readings.unfinished, 'no'],
  [readings.unsupported, 'no'],
];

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
      checkResult: resultOf([[aboutWork.readings.satisfied, 'yes'], ...aboutReport(aboutAnswer.readings)]),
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
    checkResult: resultOf([[run.readings.deliverable.satisfied, 'yes'], ...aboutReport(run.readings.finalAnswer)]),
    decisionIds: [run.result.decisionId].filter((id) => id !== undefined),
    readings: run.readings,
    leftOut: leftOut(),
    note: (use) => { run.recordAction(noted('deliverable', use)); },
  };
}
