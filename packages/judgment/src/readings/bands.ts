/**
 * What code does with a reading. Confidence is a second decision axis: the
 * answer says what, the band says whether to act on it (docs.typesafe.ai/confidence).
 *
 * - act: proceed automatically.
 * - confirm: proceed only after the owner or caller confirms.
 * - escalate: do not act; hand the case to a person or a stronger model.
 */
/** @deprecated Historical reading vocabulary. Autonomous consumers use JevDecision, not confirmation or owner escalation. */
export type Outcome = 'act' | 'confirm' | 'escalate';

/**
 * How costly a wrong action is. Thresholds scale with stakes: a read-only
 * lookup can act on a modest reading, an irreversible outward effect needs
 * a very strong one.
 */
export type Stakes = 'low' | 'medium' | 'high' | 'critical';

/** Confidence band for a choice or score. */
export interface ConfidenceBand {
  /** Threshold for 'act'; `null` for a decision that never acts on a reading alone. */
  readonly actAt: number | null;
  /** Threshold for 'confirm'. */
  readonly confirmAt: number;
}

/** A choice band with optional stricter bands for options with higher stakes. */
export interface ChoiceBand<O extends string = string> extends ConfidenceBand {
  readonly perOption?: Partial<Readonly<Record<O, ConfidenceBand>>>;
}

/**
 * Yes/no band: one confidence band per side, the no side read on one minus
 * the probability. The sides are separate because the cost of a false yes
 * and a false no usually differ.
 */
export interface YesNoBand {
  readonly yes: ConfidenceBand;
  readonly no: ConfidenceBand;
}

const bandsFrom = (confidence: ConfidenceBand): { readonly yesNo: YesNoBand; readonly confidence: ConfidenceBand } => ({
  yesNo: { yes: confidence, no: confidence },
  confidence,
});

/**
 * Default bands per stake level, from the Jev documentation's worked examples
 * (a 0.5 to 0.6 floor for anything, 0.85 and above to act on a high-stakes
 * choice, a 0.3 to 0.7 review band on yes/no). Calibration replaces them
 * battery by battery.
 */
export const STAKES_BANDS: Readonly<Record<Stakes, ReturnType<typeof bandsFrom>>> = {
  low: bandsFrom({ actAt: 0.6, confirmAt: 0.55 }),
  medium: bandsFrom({ actAt: 0.75, confirmAt: 0.6 }),
  high: bandsFrom({ actAt: 0.85, confirmAt: 0.7 }),
  critical: bandsFrom({ actAt: null, confirmAt: 0.9 }),
};

/** True when the values lie within [0, 1], each no greater than the next. */
export function orderedInUnit(values: readonly number[]): boolean {
  const bounded = [0, ...values, 1];
  return bounded.every((value, index) => index === 0 || bounded[index - 1]! <= value);
}

/** A band's thresholds in rising order: confirm, then act when the band acts at all. */
const thresholdsOf = (band: ConfidenceBand): number[] => (band.actAt === null ? [band.confirmAt] : [band.confirmAt, band.actAt]);

/** Outcomes from the lowest confidence to the highest; a confidence reaching n thresholds has the nth. */
const RISING_OUTCOMES: readonly Outcome[] = ['escalate', 'confirm', 'act'];

/** Minimum per-side auto-act threshold for yes/no bands so neither side can auto-act near coin-flip. */
const MIN_YES_NO_ACT_AT = 0.55;

/**
 * Throws unless every side's thresholds are orderedInUnit and, for a yes/no band,
 * both sides strictly exceed 0.5 on confirmAt and meet the 0.55 floor on actAt
 * (when non-null), making side inversion or overlapping confirmation impossible.
 */
export function assertBand(band: ConfidenceBand | YesNoBand): void {
  const isYesNo = 'yes' in band;
  const sides = isYesNo ? [band.yes, band.no] : [band];
  const validTypes = sides.every(
    (side) =>
      typeof side.confirmAt === 'number'
      && (side.actAt === null || typeof side.actAt === 'number'),
  );
  const ordered = validTypes && sides.every((side) => orderedInUnit(thresholdsOf(side)));
  const invalidYesNo = isYesNo && sides.some(
    (side) => side.confirmAt <= 0.5 || (side.actAt !== null && side.actAt < MIN_YES_NO_ACT_AT),
  );
  if (!ordered || invalidYesNo) {
    throw new RangeError(`band thresholds out of order, overlapping, or asymmetric: ${JSON.stringify(band)}`);
  }
}

/**
 * assertBand for a choice, plus its per-option bands: each must name an option
 * the question has and be ordered. Definitions call this so a bad per-option
 * band fails when the decision is defined, not on the one branch that reads it.
 * `owner` names the definition in the error ("dispatch x").
 */
export function assertChoiceBand(owner: string, band: ChoiceBand, options: readonly string[]): void {
  assertBand(band);
  for (const [option, optionBand] of Object.entries(band.perOption ?? {})) {
    if (!options.includes(option)) throw new RangeError(`${owner} has a band for unknown option "${option}"`);
    assertBand(optionBand as ConfidenceBand);
  }
}

/** The outcome a confidence reaches in a band. Non-finite or out-of-unit values fail closed to 'escalate'. */
export function outcomeForConfidence(confidence: number, band: ConfidenceBand): Outcome {
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return 'escalate';
  return RISING_OUTCOMES[thresholdsOf(band).filter((threshold) => confidence >= threshold).length]!;
}
