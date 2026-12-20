import { noul, score, type EntryType, type JudgmentResult, type Question, type Questions, type ScoreCriteria } from '../port/types.ts';
import { captureNoulAnswer, captureScoreAnswer } from '../port/answers.ts';

/** What a screening asks: one yes/no per hazard, each naming the action it triggers, and one score on severity. */
export interface PolicyQuestionsSpec<H extends string, A extends string> {
  readonly hazards: Readonly<
    Record<H, { readonly instructions: EntryType; readonly yes: EntryType; readonly no: EntryType; readonly action: A }>
  >;
  readonly severity: { readonly instructions: EntryType; readonly levels: ScoreCriteria };
}

/** What one screening reads: each hazard's probability, and the expected severity level with the model's confidence in it. */
export interface Screening<H extends string> {
  readonly probabilities: Readonly<Record<H, number>>;
  readonly severity: { readonly score: number; readonly confidence: number };
}

type HazardKey = `hazard_${string}`;
/** The question name a hazard's yes/no is asked under. */
const hazardKey = (hazard: string): HazardKey => `hazard_${hazard}`;

/** Every question a screening asks, in one request. */
export function policyQuestions<H extends string, A extends string>(spec: PolicyQuestionsSpec<H, A>, hazards: readonly H[]): Record<string, Question> {
  const questions: Record<string, Question> = { severity: score(spec.severity.instructions, spec.severity.levels) };
  for (const hazard of hazards) {
    const { instructions, yes, no } = spec.hazards[hazard];
    questions[hazardKey(hazard)] = noul(instructions, { true: yes, false: no });
  }
  return questions;
}

/** The hazard probabilities and severity a screening's answers carry. */
export function readScreening<H extends string>(
  answers: JudgmentResult<Questions>['answers'],
  hazards: readonly H[],
  expectedSeverityLevels?: number,
): Screening<H> {
  const rawAnswers = answers && typeof answers === 'object' ? (answers as Readonly<Record<string, unknown>>) : undefined;
  const probabilities: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const hazard of hazards) {
    const key = hazardKey(hazard);
    const raw = rawAnswers && Object.hasOwn(rawAnswers, key) ? rawAnswers[key] : undefined;
    probabilities[hazard] = captureNoulAnswer(raw as Parameters<typeof captureNoulAnswer>[0]);
  }
  const rawSeverity = rawAnswers && Object.hasOwn(rawAnswers, 'severity') ? rawAnswers['severity'] : undefined;
  const { score: level, confidence } = captureScoreAnswer(rawSeverity as Parameters<typeof captureScoreAnswer>[0], expectedSeverityLevels);
  return { probabilities: probabilities as Record<H, number>, severity: { score: level, confidence } };
}
