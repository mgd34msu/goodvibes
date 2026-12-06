/**
 * Regression and stall detection over a unit's readings history
 * (docs/design/contract-runner.md section 4.8). All of it is counting and set
 * comparison over recorded verdicts, so it is code: Jev reads each criterion,
 * and this module only compares what was read.
 *
 * - Regression: a criterion whose previous verdict was met (met is only ever
 *   read at act) and whose new verdict is unmet.
 * - Progress: the set of criteria reading met is a strict superset of the
 *   previous check's, or fewer gates fail, or fewer quality problems are read,
 *   or a claims failure cleared.
 * - Stall: `contract.stallLimit` consecutive non-progress checks at triggers
 *   other than turn-end, or one criterion regressed twice, or the unit's nudges
 *   reached `contract.maxNudgesPerUnit`.
 */
import { failedGates } from './gates.js';
import type { ContractUnit, CriterionVerdict, UnitCheck } from './types.js';

/** A criterion that read met and now reads unmet. */
export interface Regression {
  readonly criterionId: string;
  /** The check at which it last read met. */
  readonly metAtCheckId: string;
}

/**
 * The regressions in a new set of verdicts, against each criterion's latest
 * recorded reading. `verdicts` maps criterion ids to this check's verdicts.
 */
export function findRegressions(unit: Pick<ContractUnit, 'criteria'>, verdicts: ReadonlyMap<string, CriterionVerdict>): Regression[] {
  const regressions: Regression[] = [];
  for (const criterion of unit.criteria) {
    const verdict = verdicts.get(criterion.id);
    const previous = criterion.readings.at(-1);
    if (verdict === 'unmet' && previous?.verdict === 'met' && previous.outcome === 'act') regressions.push({ criterionId: criterion.id, metAtCheckId: previous.checkId });
  }
  return regressions;
}

/** How many times each criterion has gone from met to unmet across its readings (optionally limited to `checkIds`). */
export function regressionCounts(unit: Pick<ContractUnit, 'criteria'>, checkIds?: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const criterion of unit.criteria) {
    const readings = checkIds === undefined
      ? criterion.readings
      : criterion.readings.filter((reading) => checkIds.has(reading.checkId));
    let count = 0;
    readings.forEach((reading, index) => {
      const previous = readings[index - 1];
      if (reading.verdict === 'unmet' && reading.outcome === 'act' && previous?.verdict === 'met' && previous.outcome === 'act') count += 1;
    });
    if (count > 0) counts.set(criterion.id, count);
  }
  return counts;
}

/** What progress compares between two checks. */
export interface CheckStanding {
  readonly checkId: string;
  readonly trigger: UnitCheck['trigger'];
  readonly result?: UnitCheck['result'] | undefined;
  /** Ids of the criteria that read met at this check. */
  readonly met: ReadonlySet<string>;
  readonly failingGates: number;
  readonly qualityProblems: number;
  readonly claimsFailed: boolean;
}

/** A recorded check's standing, with the met set rebuilt from the criteria's readings. */
export function standingOf(unit: Pick<ContractUnit, 'criteria'>, check: UnitCheck): CheckStanding {
  const met = new Set(unit.criteria.filter((criterion) => criterion.readings.some((reading) => reading.checkId === check.id && reading.verdict === 'met')).map((criterion) => criterion.id));
  return {
    checkId: check.id,
    trigger: check.trigger,
    result: check.result,
    met,
    failingGates: failedGates(check.gates).length,
    qualityProblems: check.qualityProblems?.length ?? 0,
    claimsFailed: check.problems?.includes('claims') ?? false,
  };
}

function isStrictSuperset(larger: ReadonlySet<string>, smaller: ReadonlySet<string>): boolean {
  return larger.size > smaller.size && [...smaller].every((id) => larger.has(id));
}

/** Whether `current` made progress over `previous` (4.8). A first check has nothing to fall short of. */
export function madeProgress(current: CheckStanding, previous: CheckStanding | undefined): boolean {
  if (previous === undefined) return true;
  return (
    isStrictSuperset(current.met, previous.met) ||
    current.failingGates < previous.failingGates ||
    current.qualityProblems < previous.qualityProblems ||
    (previous.claimsFailed && !current.claimsFailed)
  );
}

export interface StallLimits {
  readonly stallLimit: number;
  readonly maxNudgesPerUnit: number;
}

export type StallReason =
  | { readonly kind: 'no-progress'; readonly checks: number }
  | { readonly kind: 'double-regression'; readonly criterionIds: readonly string[] }
  | { readonly kind: 'nudge-limit'; readonly nudges: number }
  | { readonly kind: 'judgment-budget'; readonly calls: number; readonly budget: number };

/**
 * Whether a unit has stalled once `current` is counted. `current` is the
 * standing of the check being decided and `regressions` its regressions; the
 * unit's recorded checks and readings do not include it yet.
 */
export function detectStall(
  unit: Pick<ContractUnit, 'criteria' | 'checks' | 'nudges'>,
  current: CheckStanding,
  regressions: readonly Regression[],
  limits: StallLimits,
): StallReason | null {
  // An explicit amendment or a prior stall (which handed off to a fresh worker or
  // retry) starts a new correction round so the replacement worker gets its own
  // nudge budget, double-regression tracking, and non-progress streak instead of
  // instant-stalling on check #1.
  let roundStart = 0;
  let hasRoundReset = current.trigger === 'owner-amend';
  if (hasRoundReset) {
    roundStart = unit.checks.length;
  } else {
    for (let index = unit.checks.length - 1; index >= 0; index -= 1) {
      const check = unit.checks[index]!;
      if (check.result === 'stall') {
        roundStart = index + 1;
        hasRoundReset = true;
        break;
      }
      if (check.trigger === 'owner-amend') {
        roundStart = index;
        hasRoundReset = true;
        break;
      }
    }
  }
  const roundChecks = unit.checks.slice(roundStart);
  const roundCheckIds = new Set(roundChecks.map((check) => check.id));

  if (regressions.length > 0) {
    const counts = regressionCounts(unit, hasRoundReset ? roundCheckIds : undefined);
    const regressedNow = new Set<string>();
    for (const regression of regressions) {
      regressedNow.add(regression.criterionId);
      counts.set(regression.criterionId, (counts.get(regression.criterionId) ?? 0) + 1);
    }
    const twice = [...regressedNow].filter((id) => (counts.get(id) ?? 0) >= 2);
    if (twice.length > 0) return { kind: 'double-regression', criterionIds: twice };
  }

  const roundNudges = hasRoundReset
    ? unit.nudges.filter((nudge) => roundCheckIds.has(nudge.checkId)).length
    : unit.nudges.length;
  if (limits.maxNudgesPerUnit > 0 && roundNudges >= limits.maxNudgesPerUnit) return { kind: 'nudge-limit', nudges: roundNudges };

  const judged = unit.criteria.filter(criterion => criterion.disposition === 'judged');
  const settled = roundChecks.filter(check => check.trigger !== 'turn-end'
    && judged.every(criterion => criterion.readings.some(reading => reading.checkId === check.id)))
    .map(check => standingOf(unit, check));
  if (current.trigger !== 'turn-end') settled.push(current);
  let run = 0;
  if (settled.length > 0) {
    const first = settled[0]!;
    let bestMet = new Set(first.met);
    let minFailingGates = first.failingGates;
    let minQualityProblems = first.qualityProblems;
    let everClaimsClean = !first.claimsFailed;
    // Count a check as progress only when it strictly improves over this round's
    // high-water standing, so oscillating values (e.g. qualityProblems 1 -> 0 -> 1 -> 0)
    // cannot infinitely reset the consecutive non-progress streak.
    for (let index = 1; index < settled.length; index += 1) {
      const standing = settled[index]!;
      let improved = false;
      if (isStrictSuperset(standing.met, bestMet)) {
        bestMet = new Set(standing.met);
        improved = true;
      }
      if (standing.failingGates < minFailingGates) {
        minFailingGates = standing.failingGates;
        improved = true;
      }
      if (standing.qualityProblems < minQualityProblems) {
        minQualityProblems = standing.qualityProblems;
        improved = true;
      }
      if (!everClaimsClean && !standing.claimsFailed) {
        everClaimsClean = true;
        improved = true;
      }
      run = improved ? 0 : run + 1;
    }
  }
  return limits.stallLimit > 0 && run >= limits.stallLimit ? { kind: 'no-progress', checks: run } : null;
}

/** A stall reason in words, for the stall event and the decision record. */
export function describeStall(reason: StallReason): string {
  if (reason.kind === 'double-regression') return `criteria regressed twice: ${reason.criterionIds.join(', ')}`;
  if (reason.kind === 'nudge-limit') return `${reason.nudges} nudges sent, the most a unit may receive`;
  if (reason.kind === 'judgment-budget') return `judgment call budget exhausted (${reason.calls} of ${reason.budget} calls)`;
  return `${reason.checks} consecutive checks without progress`;
}

/**
 * How many checks in a row, most recent first and skipping turn-end checks,
 * found nothing wrong except readings that did not settle. This is the count
 * `contract.evidenceNudgeLimit` bounds before the owner is asked to confirm.
 */
export function consecutiveUnsettledChecks(unit: Pick<ContractUnit, 'checks'>): number {
  let count = 0;
  for (let index = unit.checks.length - 1; index >= 0; index -= 1) {
    const check = unit.checks[index]!;
    if (check.trigger === 'turn-end') continue;
    const problems = check.problems ?? [];
    if (problems.length === 1 && problems[0] === 'unshown') count += 1;
    else break;
  }
  return count;
}
