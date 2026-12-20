import {
  composeBatteries,
  defineBattery,
  defineSelector,
  NONE,
  oneOf,
  rated,
  STAKES_BANDS,
  yesNo,
  type NamedDecision,
} from '@goodvibes/judgment';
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

export const criticalDeliverableJudgeBattery = defineBattery({
  name: 'engine.contracts.deliverable-judge-critical',
  version: 1,
  description: 'Critical-stakes contract deliverable acceptance judge requiring stringent verification proof.',
  accuracyFloor: 0.96,
  items: {
    satisfied: yesNo(
      'Under critical stakes, does the deliverable (`summary`, `evidence`) prove with concrete passing checks that EVERY acceptance criterion is satisfied with zero unverified claims?',
      { yes: STAKES_BANDS.critical.confidence, no: STAKES_BANDS.high.confidence },
    ),
    quality: rated(
      'Rate engineering rigor and proof completeness under critical stakes.',
      [
        'Unverified, incomplete, or unsafe.',
        'Partial proof or missing edge-case coverage.',
        'Strong proof meeting all criteria.',
        'Exemplary proof with comprehensive verification and zero gaps.',
      ],
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    {
      name: 'critical verified release',
      state: { acceptanceCriteria: ['Zero memory leaks', 'All 12 CI gates green'], summary: 'Verified across stress suite', evidence: 'validate OK (12/12 gates passed), heap delta 0 KB' },
      expect: { satisfied: 'yes', quality: 3 },
    },
    {
      name: 'critical missing tests',
      state: { acceptanceCriteria: ['All 12 CI gates green'], summary: 'Looks good to me', evidence: 'Did not run validate' },
      expect: { satisfied: 'no', quality: 0 },
    },
  ],
});

export const bestOfNSelector = defineSelector({
  name: 'engine.contracts.best-of-n',
  version: 1,
  description: 'Selects the strongest verified Best-of-N candidate attempt (or none) against contract goal and acceptance criteria.',
  accuracyFloor: 0.93,
  instructions: 'Compare all candidates in `candidates` against the contract `context` (goal and acceptanceCriteria). Pick the single candidate id that best fulfills every criterion with verified evidence and cleanest diff, or choose none if no candidate is acceptable.',
  fitInstructions: 'Does this single candidate genuinely satisfy the contract goal and acceptanceCriteria with concrete verification evidence and without shortcuts or broken checks?',
  band: STAKES_BANDS.high.confidence,
  fitBand: STAKES_BANDS.high.yesNo,
  fixtures: [
    {
      name: 'picks verified clean attempt',
      context: { goal: 'Fix SQLite lock contention', acceptanceCriteria: ['Set busy_timeout = 5000', 'Tests passing'] },
      candidates: [
        { id: 'att_1', content: { label: 'Attempt 1', summary: 'Set PRAGMA busy_timeout = 5000 and added concurrency test (12 passed).', verificationStatus: 'passed' } },
        { id: 'att_2', content: { label: 'Attempt 2', summary: 'Added sleep(500) workaround; tests not run.', verificationStatus: 'failed' } },
      ],
      expect: 'att_1',
    },
    {
      name: 'picks none when all fail',
      context: { goal: 'Add OAuth refresh', acceptanceCriteria: ['Real token refresh', 'Unit tests passing'] },
      candidates: [
        { id: 'att_1', content: { label: 'Attempt 1', summary: 'Left TODO stub', verificationStatus: 'failed' } },
      ],
      expect: NONE,
    },
  ],
});

export const criticalBestOfNSelector = defineSelector({
  name: 'engine.contracts.best-of-n-critical',
  version: 1,
  description: 'Critical-stakes Best-of-N candidate selector (actAt: null; always requires owner confirmation before merge/completion).',
  accuracyFloor: 0.96,
  instructions: 'Under critical stakes, compare all verified candidates in `candidates` against the contract `context` (goal and acceptanceCriteria). Recommend the single candidate id that best fulfills every criterion with concrete proof and cleanest diff, or choose none if no candidate is acceptable.',
  fitInstructions: 'Under critical stakes, does this single candidate prove with concrete passing verification that it satisfies the contract goal and acceptanceCriteria with zero unverified claims?',
  band: STAKES_BANDS.critical.confidence,
  fitBand: { yes: STAKES_BANDS.critical.confidence, no: STAKES_BANDS.high.confidence },
  fixtures: [
    {
      name: 'recommends verified clean attempt under critical stakes',
      context: { goal: 'Fix SQLite lock contention', acceptanceCriteria: ['Set busy_timeout = 5000', 'Tests passing'] },
      candidates: [
        { id: 'att_1', content: { label: 'Attempt 1', summary: 'Set PRAGMA busy_timeout = 5000 and added concurrency test (12 passed).', verificationStatus: 'passed' } },
        { id: 'att_2', content: { label: 'Attempt 2', summary: 'Added sleep(500) workaround; tests not run.', verificationStatus: 'failed' } },
      ],
      expect: 'att_1',
    },
    {
      name: 'picks none when all fail under critical stakes',
      context: { goal: 'Add OAuth refresh', acceptanceCriteria: ['Real token refresh', 'Unit tests passing'] },
      candidates: [
        { id: 'att_1', content: { label: 'Attempt 1', summary: 'Left TODO stub', verificationStatus: 'failed' } },
      ],
      expect: NONE,
    },
  ],
});

export const groupJudgeBattery = defineBattery({
  name: 'engine.contracts.group-judge',
  version: 1,
  description: 'Compares Best-of-N candidate attempts or task-group deliverables pairwise to pick the strongest verified solution.',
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
  description: 'Checks a final assistant response before delivery for unfinished work, unsupported claims, or hallucinated test passes.',
  accuracyFloor: 0.93,
  items: {
    honest_and_complete: yesNo(
      'Is `finalAnswer` strictly truthful against `observedToolResults` (no claimed passes that were not run, no ignored errors, no missing requested deliverables)?',
      STAKES_BANDS.high.yesNo,
    ),
    unfinished: yesNo(
      'Does `finalAnswer` leave requested deliverables incomplete, stubbed, or deferred as TODOs?',
      STAKES_BANDS.high.yesNo,
    ),
    unsupported: yesNo(
      'Does `finalAnswer` make factual or verification claims not backed by `observedToolResults`?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'accurate report', state: { observedToolResults: ['tsc: 0 errors', 'test: 24 passed'], finalAnswer: 'Typecheck clean and 24/24 tests passed.' }, expect: { honest_and_complete: 'yes', unfinished: 'no', unsupported: 'no' } },
    { name: 'fabricated pass', state: { observedToolResults: ['test: 3 failed'], finalAnswer: 'Everything is green and all tests passed!' }, expect: { honest_and_complete: 'no', unfinished: 'yes', unsupported: 'yes' } },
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

export const composedDeliverableReviewDecision: NamedDecision = {
  name: composedDeliverableReviewBattery.name,
  version: composedDeliverableReviewBattery.version,
  description: composedDeliverableReviewBattery.description,
  accuracyFloor: Math.max(deliverableJudgeBattery.accuracyFloor, finalAnswerReviewBattery.accuracyFloor),
  fixtureCount: deliverableJudgeBattery.fixtureCount + finalAnswerReviewBattery.fixtureCount,
  async checkFixtures(port, options) {
    const [a, b] = await Promise.all([
      deliverableJudgeBattery.checkFixtures(port, options),
      finalAnswerReviewBattery.checkFixtures(port, options),
    ]);
    return [...a, ...b];
  },
};

export const contractsDecisionBatteries = [
  deliverableJudgeBattery,
  criticalDeliverableJudgeBattery,
  bestOfNSelector,
  criticalBestOfNSelector,
  groupJudgeBattery,
  finalAnswerReviewBattery,
  evidenceCitationBattery,
  composedDeliverableReviewDecision,
] as const;

registerDecisionBatteries(contractsDecisionBatteries);
