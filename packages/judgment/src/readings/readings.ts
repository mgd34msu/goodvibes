import type { ChoiceCriteria, ChoiceResponse, NoulResponse, ScoreCriteria, ScoreResponse } from '../port/types.ts';
import { captureChoiceAnswer, captureNoulAnswer, captureScoreAnswer } from '../port/answers.ts';
import {
  assertBand,
  outcomeForConfidence,
  type ChoiceBand,
  type ConfidenceBand,
  type Outcome,
  type YesNoBand,
} from './bands.ts';

/** A yes/no reading: the probability, what it says, and what code may do with it. */
export interface YesNoReading {
  readonly kind: 'yes-no';
  readonly probability: number;
  readonly verdict: 'yes' | 'no' | 'uncertain';
  readonly outcome: Outcome;
}

/** A choice reading over a fixed set of options. */
export interface ChoiceReading<O extends string = string> {
  readonly kind: 'choice';
  readonly choice: O;
  readonly confidence: number;
  readonly probabilities: Readonly<Record<O, number>>;
  readonly outcome: Outcome;
}

/** A score reading on an ordered rubric. */
export interface ScoreReading {
  readonly kind: 'score';
  /** Probability-weighted position on the levels; may fall between two levels. */
  readonly score: number;
  /** The nearest level, for code that needs one outcome. */
  readonly level: number;
  /** Score divided by the top level, for weighting across rubrics of different lengths. */
  readonly normalized: number;
  readonly confidence: number;
  readonly probabilities: readonly number[];
  readonly outcome: Outcome;
}

export type Reading = YesNoReading | ChoiceReading | ScoreReading;

/** Whether a yes/no probability leans yes: yes is the likelier side. Ties lean yes. */
export const leansYes = (p: number): boolean => p >= 0.5;

/** How strongly a yes/no probability backs its likelier side, from 0.5 to 1. */
export const likelierSide = (p: number): number => Math.max(p, 1 - p);

type YesNoConclusion = Pick<YesNoReading, 'verdict' | 'outcome'>;

/** Where a probability falls in a yes/no band: each side acts or confirms only when p leans its way, and ties/middle/invalid escalate. */
function concludeYesNo(p: number, band: YesNoBand): YesNoConclusion {
  if (!Number.isFinite(p) || p < 0 || p > 1) return { verdict: 'uncertain', outcome: 'escalate' };
  if (p > 0.5) {
    const onYes = outcomeForConfidence(p, band.yes);
    return onYes === 'escalate' ? { verdict: 'uncertain', outcome: 'escalate' } : { verdict: 'yes', outcome: onYes };
  }
  if (p < 0.5) {
    const onNo = outcomeForConfidence(1 - p, band.no);
    return onNo === 'escalate' ? { verdict: 'uncertain', outcome: 'escalate' } : { verdict: 'no', outcome: onNo };
  }
  return { verdict: 'uncertain', outcome: 'escalate' };
}

/** A choice or score answer's confidence and what code may do with it under `band`. */
function confident(confidence: number, band: ConfidenceBand): Pick<ScoreReading, 'confidence' | 'outcome'> {
  assertBand(band);
  return { confidence, outcome: outcomeForConfidence(confidence, band) };
}

/** Reads a noul through a yes/no band. */
export function readYesNo(answer: NoulResponse, band: YesNoBand): YesNoReading {
  assertBand(band);
  const probability = captureNoulAnswer(answer);
  return { kind: 'yes-no', probability, ...concludeYesNo(probability, band) };
}

/** Reads a choice through its band, using the chosen option's stricter band when it has one. */
export function readChoice<T extends ChoiceCriteria>(
  answer: ChoiceResponse<T>,
  band: ChoiceBand<keyof T & string>,
  allowedOptions?: readonly (keyof T & string)[],
): ChoiceReading<keyof T & string> {
  assertBand(band);
  const captured = captureChoiceAnswer(answer, allowedOptions);
  const choice = captured.choice as keyof T & string;
  const optionBand = band.perOption && Object.hasOwn(band.perOption, choice) ? band.perOption[choice] : undefined;
  const selectedProb = Object.hasOwn(captured.probabilities, choice) ? captured.probabilities[choice]! : 0;
  const effectiveConfidence = Math.min(captured.confidence, selectedProb);
  return {
    kind: 'choice',
    choice,
    probabilities: captured.probabilities as Readonly<Record<keyof T & string, number>>,
    ...confident(effectiveConfidence, optionBand ?? band),
  };
}

/** Reads a score through a confidence band. */
export function readScore<T extends ScoreCriteria>(
  answer: ScoreResponse<T>,
  band: ConfidenceBand,
  expectedLevels?: number,
): ScoreReading {
  const captured = captureScoreAnswer(answer, expectedLevels);
  const top = captured.probabilities.length - 1;
  return {
    kind: 'score',
    score: captured.score,
    level: Math.round(captured.score),
    normalized: captured.score / top,
    probabilities: captured.probabilities,
    ...confident(captured.confidence, band),
  };
}
