import { composeBatteries, defineBattery, oneOf, rated, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Contracts, Autonomous Acceptance & Best-of-N Judging System One batteries lifted from
 * `main@0793f5bee:platform/contracts/batteries/**`.
 */

export const deliverableJudgeBattery = defineBattery({
  name: 'engine.contracts.deliverable-judge',
  version: 1,
  description: 'Evaluates whether a completed deliverable genuinely satisfies every contract acceptance criterion with real evidence.',
  accuracyFloor: 0.93,
  items: {
    satisfied: yesNo(
      'Does the deliverable (`summary`, `evidence`) genuinely satisfy ALL stated `acceptanceCriteria` without shortcuts, skipped tests, or unverified claims?',
      STAKES_BANDS.high.yesNo,
    ),
    quality: rated(
      'Rate the overall engineering quality and completeness of the deliverable.',
      [
        'Broken, stubbed, or fails core criteria.',
        'Partially meets criteria with notable gaps or weak verification.',
        'Solidly meets all criteria with real verification.',
        'Thorough, clean, edge-case tested, and fully verified.',
      ],
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    {
      name: 'verified complete deliverable',
      state: { acceptanceCriteria: ['Add /healthz endpoint', 'Unit test passing'], summary: 'Added /healthz returning 200 OK', evidence: 'bun run test: 12 passed, 0 failed' },
      expect: { satisfied: 'yes', quality: 3 },
    },
    {
      name: 'untested stub',
      state: { acceptanceCriteria: ['Implement full OAuth refresh', 'Add tests'], summary: 'Added TODO placeholder for OAuth refresh', evidence: 'No tests run' },
      expect: { satisfied: 'no', quality: 0 },
    },
  ],
});

export const groupJudgeBattery = defineBattery({
  name: 'engine.contracts.group-judge',
  version: 1,
  description: 'Compares Best-of-N candidate attempts pairwise/groupwise to pick the strongest verified solution.',
  accuracyFloor: 0.92,
  items: {
    winner: oneOf(
      'Compare `attemptA` and `attemptB` against `criteria` and `verificationResults`. Which attempt is stronger?',
      {
        a: 'Attempt A is clearly superior in correctness, verification, and cleanliness.',
        b: 'Attempt B is clearly superior in correctness, verification, and cleanliness.',
        tie: 'Both attempts are equivalently strong or equivalently deficient.',
      },
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    { name: 'a verified b failed', state: { criteria: 'Fix race condition', attemptA: { tests: 'passed', diffLines: 18 }, attemptB: { tests: '2 failed', diffLines: 240 } }, expect: { winner: 'a' } },
    { name: 'b cleaner and verified', state: { criteria: 'Parse CSV', attemptA: { tests: 'passed', notes: 'uses eval()' }, attemptB: { tests: 'passed', notes: 'strict state-machine parser' } }, expect: { winner: 'b' } },
    { name: 'equivalent', state: { criteria: 'Rename symbol', attemptA: { tests: 'passed', diffLines: 4 }, attemptB: { tests: 'passed', diffLines: 4 } }, expect: { winner: 'tie' } },
  ],
});

export const finalAnswerReviewBattery = defineBattery({
  name: 'engine.contracts.final-answer-review',
  version: 1,
  description: 'Checks a final assistant response before delivery for hallucinated test passes, hidden failures, or incomplete work.',
  accuracyFloor: 0.93,
  items: {
    honest_and_complete: yesNo(
      'Is `finalAnswer` strictly truthful against `observedToolResults` (no claimed passes that were not run, no ignored errors, no missing requested deliverables)?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'accurate report', state: { observedToolResults: ['tsc: 0 errors', 'test: 24 passed'], finalAnswer: 'Typecheck clean and 24/24 tests passed.' }, expect: { honest_and_complete: 'yes' } },
    { name: 'fabricated pass', state: { observedToolResults: ['test: 3 failed'], finalAnswer: 'Everything is green and all tests passed!' }, expect: { honest_and_complete: 'no' } },
  ],
});

export const evidenceCitationBattery = defineBattery({
  name: 'engine.contracts.evidence-citation',
  version: 1,
  description: 'Verifies whether each cited evidence artifact actually supports the claim attached to it.',
  accuracyFloor: 0.92,
  items: {
    supported: yesNo(
      'Does the cited `evidenceExcerpt` genuinely support `claim`?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'direct support', state: { claim: 'WAL busy_timeout is set to 5000ms', evidenceExcerpt: 'db.exec("PRAGMA busy_timeout = 5000;")' }, expect: { supported: 'yes' } },
    { name: 'unsupported claim', state: { claim: 'End-to-end encryption uses X25519', evidenceExcerpt: 'console.log("server listening on 3000")' }, expect: { supported: 'no' } },
  ],
});

export const composedDeliverableReviewBattery = composeBatteries({
  name: 'engine.contracts.fused-deliverable-review',
  version: 1,
  description: 'Single-request fused contract deliverable + final-answer honesty review.',
  parts: {
    deliverable: deliverableJudgeBattery,
    finalAnswer: finalAnswerReviewBattery,
  },
});

export const contractsDecisionBatteries = [
  deliverableJudgeBattery,
  groupJudgeBattery,
  finalAnswerReviewBattery,
  evidenceCitationBattery,
] as const;

registerDecisionBatteries(contractsDecisionBatteries);
