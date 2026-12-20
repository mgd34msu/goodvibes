import { concludedAnswer, readingSignal } from '../batteries/battery.ts';
import { checkEachFixture, decisionHeader, fixtureCheck, type FixtureCheck, type NamedDecision } from '../batteries/decision.ts';
import { noul, toJson, type EntryType, type JsonValue, type JudgmentPort, type JudgmentResult, type NoulQuestion, type NoulResponse } from '../port/types.ts';
import { assertBand, type Outcome, type YesNoBand } from '../readings/bands.ts';
import { readYesNo, type YesNoReading } from '../readings/readings.ts';
import { JudgmentContextLimitError, JudgmentError } from '../port/errors.ts';
import { askAs, recordAction, recordReadings, type CallOptions, type PatternHeader } from '../batteries/asking.ts';
import { hashState } from '../log/types.ts';

/** Judging output against a goal: one yes/no per acceptance criterion and one on the goal itself. */
export interface JudgeSpec extends PatternHeader {
  /** Band on each criterion and goal reading. */
  readonly band: YesNoBand;
  readonly fixtures: readonly JudgeFixture[];
  /** Partition questions only after an explicit endpoint token-limit refusal. Every batch retains the complete identical state. */
  readonly partitionOnContextLimit?: boolean;
  /** Permit a goal-only assessment without manufacturing an acceptance criterion. */
  readonly allowGoalOnly?: boolean;
}

export interface JudgeInput {
  readonly goal: string;
  readonly criteria: readonly string[];
  /** The work product being judged: text, a diff, a record, a transcript excerpt. */
  readonly output: JsonValue;
  /** What else the judge may look at: test results, command output, file listings. */
  readonly evidence?: JsonValue;
}

export interface JudgeFixture extends JudgeInput {
  readonly name: string;
  readonly expect: {
    readonly verdict: Exclude<Verdict, 'uncertain'>;
    /** Indexes of criteria that should read as unmet; the rest should read as met. */
    readonly unmet?: readonly number[];
  };
}

export type Verdict = 'pass' | 'fail' | 'uncertain';

export interface Judgment {
  readonly verdict: Verdict;
  readonly outcome: Outcome;
  /** One reading per criterion, in order. */
  readonly criteria: readonly YesNoReading[];
  /** Reading on whether the output fails the goal as a whole. */
  readonly goal: YesNoReading;
  /** Criteria read as unmet, by index. */
  readonly unmet: readonly number[];
  /** Actual decision containing the goal reading; never an invented aggregate ID. */
  readonly decisionId: string | undefined;
  /** Every actual answered decision used by this judgment, in request order. */
  readonly decisionIds: readonly string[];
  /** Actual decision containing each criterion reading, in criterion order. */
  readonly criteriaDecisionIds: readonly (string | undefined)[];
  recordAction(action: string): void;
}

export interface Judge extends NamedDecision {
  judge(port: JudgmentPort, input: JudgeInput, options?: CallOptions): Promise<Judgment>;
}

// The criteria sit in the state beside the goal; each question names its
// criterion by position, so the questions are the same for every call and the
// log keeps no criterion text.
const CRITERION_QUESTION = (index: number): NoulQuestion =>
  noul(
    `Does the work shown by \`output\` and \`evidence\` fail to meet \`criteria[${index}]\`, or lack evidence that it is met? Assess this criterion independently. Actual execution records may establish work performed by the host or another participant.`,
    {
      true: 'The work falls short of the criterion, or the output and evidence do not establish it.',
      false: 'The work or actual host execution meets the criterion, as established by the output and evidence together.',
    },
  );

const GOAL_QUESTION: NoulQuestion = noul('Does the work shown by `output` and `evidence` fail to achieve the assigned `goal`? Assess its substantive result, including obligations not fully expressed by the listed criteria. Context may explain the assigned goal but must not replace it with a larger parent task or later stages outside its scope.', {
  true: 'The work falls short of the goal or does something other than the goal asks.',
  false: 'The work shown by the output and evidence achieves what the goal asks.',
});

/**
 * The verdict a yes/no answer gives one criterion or the goal. The questions
 * ask whether the output falls short, so yes fails: the escalate case is the
 * true case, as the SDE cascade recommends.
 */
const VERDICT_OF_ANSWER: Readonly<Record<string, Verdict>> = { yes: 'fail', no: 'pass' };
const verdictOf = (answer: string): Verdict => VERDICT_OF_ANSWER[answer] ?? 'uncertain';
/** The question name a criterion is asked under. */
const criterionKey = (index: number): string => `criterion_${index}`;

/** Verdicts from worst to best. */
const WORST_FIRST: readonly Verdict[] = ['fail', 'uncertain', 'pass'];

const isActing = (reading: YesNoReading): boolean => reading.outcome === 'act';

/**
 * How a settled verdict reads the readings behind it: a fail acts when one
 * failing reading acts and is backed by the strongest unmet probability; a
 * pass acts only when every reading acts and is backed by the weakest met one.
 */
const SETTLED: Readonly<Record<'fail' | 'pass', { acts(deciding: readonly YesNoReading[]): boolean; signal(strongestUnmet: number): number }>> = {
  fail: { acts: (deciding) => deciding.some(isActing), signal: (p) => p },
  pass: { acts: (deciding) => deciding.every(isActing), signal: (p) => 1 - p },
};

/** The criterion readings and the goal reading a judgment rests on. */
type JudgedReadings = Pick<Judgment, 'criteria' | 'goal'>;
const readingsOf = ({ criteria, goal }: JudgedReadings): YesNoReading[] => [...criteria, goal];

/** Folds criterion and goal readings into one verdict, max-style: the worst reading decides. Also names the unmet criteria. */
export function aggregateJudgment(judged: JudgedReadings): Pick<Judgment, 'verdict' | 'outcome' | 'unmet'> {
  const readings = readingsOf(judged);
  const verdicts = readings.map((reading) => verdictOf(reading.verdict));
  const unmet = judged.criteria.flatMap((_, index) => (verdicts[index] === 'fail' ? [index] : []));
  const verdict = WORST_FIRST.find((candidate) => verdicts.includes(candidate)) ?? 'pass';
  if (verdict === 'uncertain') return { verdict, outcome: 'escalate', unmet };
  const deciding = readings.filter((_, index) => verdicts[index] === verdict);
  return { verdict, outcome: SETTLED[verdict].acts(deciding) ? 'act' : 'confirm', unmet };
}

/** How strongly the readings back the verdict; an uncertain verdict is scored as a pass that did not settle. */
function verdictSignal(judgment: Judgment): number {
  const strongestUnmet = Math.max(...readingsOf(judgment).map((reading) => reading.probability));
  return SETTLED[judgment.verdict === 'fail' ? 'fail' : 'pass'].signal(strongestUnmet);
}

/** The verdicts a settled judgment concludes; uncertain is the absence of one. */
const SETTLED_VERDICTS = { answers: ['pass', 'fail'] } as const;

function fixtureChecks(fixture: JudgeFixture, judgment: Judgment): FixtureCheck[] {
  const checks = [fixtureCheck(fixture.name, 'verdict', fixture.expect.verdict, judgment.verdict, verdictSignal(judgment), judgment.outcome, SETTLED_VERDICTS)];
  if (fixture.expect.unmet === undefined) return checks;
  const expectedUnmet = new Set(fixture.expect.unmet);
  judgment.criteria.forEach((reading, index) => {
    const expected: Verdict = expectedUnmet.has(index) ? 'fail' : 'pass';
    checks.push(
      fixtureCheck(fixture.name, criterionKey(index), expected, verdictOf(concludedAnswer(reading)), readingSignal(reading), reading.outcome, {
        ...SETTLED_VERDICTS,
        question: 'criterion',
      }),
    );
  });
  return checks;
}

/** Throws unless there is at least one criterion to judge against. */
function assertHasCriteria(judge: string, input: JudgeInput, allowGoalOnly = false): void {
  if (input.criteria.length === 0 && !allowGoalOnly) throw new RangeError(`judge ${judge}: nothing to judge without criteria`);
}

function assertJudgeFixture(judge: string, fixture: JudgeFixture, allowGoalOnly = false): void {
  assertHasCriteria(judge, fixture, allowGoalOnly);
  const unmet = fixture.expect.unmet ?? [];
  const missing = unmet.find((index) => fixture.criteria[index] === undefined);
  if (missing !== undefined) throw new RangeError(`judge ${judge}: fixture ${fixture.name} names criterion ${missing}, which does not exist`);
  const passesWithUnmet = fixture.expect.verdict === 'pass' && unmet.length > 0;
  if (passesWithUnmet) throw new RangeError(`judge ${judge}: fixture ${fixture.name} passes with unmet criteria`);
}

function judgeQuestions(criteria: readonly string[]): Record<string, NoulQuestion> {
  return Object.fromEntries([['goal', GOAL_QUESTION], ...criteria.map((_, index) => [criterionKey(index), CRITERION_QUESTION(index)])]);
}

/**
 * The digest of the criteria a judgment read, in order. Every judge call
 * records it with its log entry (`context.commitments.criteria`), so a later
 * proof matches the criteria it holds to the judged ones without the log
 * keeping their text.
 */
export function judgeCriteriaDigest(criteria: readonly string[]): string {
  return hashState(toJson([...criteria]) as EntryType);
}

export function defineJudge(spec: JudgeSpec): Judge {
  const header = decisionHeader(spec);
  assertBand(spec.band);
  for (const fixture of spec.fixtures) assertJudgeFixture(spec.name, fixture, spec.allowGoalOnly);

  const judge: Judge = {
    ...header,
    async judge(port, input, options = {}) {
      assertHasCriteria(spec.name, input, spec.allowGoalOnly);
      const criterionTexts = [...input.criteria];
      // Capture once so an overflow cannot cause later batches to judge changed
      // borrowed evidence. Each transport receives its own identical JSON image.
      const state = toJson({ goal: input.goal, criteria: criterionTexts, output: input.output, ...(input.evidence === undefined ? {} : { evidence: input.evidence }) }) as EntryType;
      const asked = { ...options, commitments: { criteria: judgeCriteriaDigest(criterionTexts) } };
      type Result = JudgmentResult<Record<string, NoulQuestion>>;
      const read = async (questions: Record<string, NoulQuestion>): Promise<Result[]> => {
        options.signal?.throwIfAborted();
        try {
          const result = await askAs(port, header, 'judge', structuredClone(state), structuredClone(questions), asked);
          if (
            !result.answers
            || typeof result.answers !== 'object'
            || Array.isArray(result.answers)
            || JSON.stringify(Object.keys(result.answers).sort()) !== JSON.stringify(Object.keys(questions).sort())
          ) {
            throw new JudgmentError('invalid-response', 'The judge response does not match its exact question batch.', {
              reason: 'malformed-response',
            });
          }
          return [result];
        }
        catch (error) {
          const entries = Object.entries(questions);
          if (!(error instanceof JudgmentContextLimitError) || !spec.partitionOnContextLimit || entries.length < 2) throw error;
          const middle = Math.ceil(entries.length / 2);
          const first = await read(Object.fromEntries(entries.slice(0, middle)));
          const rest = await read(Object.fromEntries(entries.slice(middle)));
          return [...first, ...rest];
        }
      };
      const results = await read(judgeQuestions(criterionTexts));
      const answers: Record<string, NoulResponse> = Object.create(null) as Record<string, NoulResponse>;
      for (const result of results) {
        for (const [key, value] of Object.entries(result.answers)) answers[key] = value;
      }
      const owner = new Map(results.flatMap(result => Object.keys(result.answers).map(key => [key, result.decisionId] as const)));
      const criteria = criterionTexts.map((_, index) => readYesNo(answers[criterionKey(index)]!, spec.band));
      const goal = readYesNo(answers['goal']!, spec.band);
      const decisionIds = results.flatMap(result => result.decisionId ? [result.decisionId] : []);
      if (new Set(decisionIds).size !== decisionIds.length) throw new JudgmentError('unrecorded', 'Distinct judge batches must have distinct recorded decision identities.');
      const criteriaDecisionIds = criterionTexts.map((_, index) => owner.get(criterionKey(index)));
      const { verdict, outcome, unmet } = aggregateJudgment({ criteria, goal });
      for (const result of results) {
        if (results.length === 1) recordReadings(port, result, { verdict, outcome, goal, criteria });
        else recordReadings(port, result, {
          questions: Object.fromEntries(Object.keys(result.answers).map(key => [key, key === 'goal' ? goal : criteria[Number(key.slice('criterion_'.length))]])),
          aggregate: { verdict, outcome, decisionIds },
        });
      }
      return { verdict, outcome, criteria, goal, unmet, decisionId: owner.get('goal'), decisionIds, criteriaDecisionIds,
        recordAction(action) { for (const result of results) recordAction(port, result.decisionId, action); } };
    },
    checkFixtures: (port, options = {}) =>
      checkEachFixture(spec.fixtures, options, async (fixture, run) => fixtureChecks(fixture, await judge.judge(port, fixture, run))),
  };
  return judge;
}
