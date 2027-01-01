/** How well the decision model decides, and from how many decisions on the person is told, as both apps show it. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { DECISIONS_ARE_KEPT } from '@goodvibes/contracts/decision-model';

interface MeasuredModel {
  readonly target: { readonly endpoint: string; readonly model: string } | null;
  readonly calibrationRecord: {
    readonly at: string;
    readonly passed: boolean;
    readonly decisions: ReadonlyArray<{ readonly name: string; readonly accuracy: number; readonly accuracyFloor: number; readonly passed: boolean }>;
  } | null;
}

interface LastDecisions {
  readonly total: number;
  readonly answered: number;
  readonly failed: number;
  readonly ownerApproved: number;
  readonly ownerDenied: number;
  readonly ownerOverrides: number;
}

interface DecisionResults {
  readonly batteries: ReadonlyArray<{
    readonly battery: string;
    readonly totalReadings: number;
    readonly truthChecks: number;
    readonly accuracy: number | null;
    readonly floor: number | null;
    readonly belowFloor: boolean;
  }>;
}

type Finding = 'ece-high' | 'brier-high' | 'accuracy-below-floor' | 'rolling-accuracy-drop' | 'model-alias-shift';

interface DecisionChanges {
  readonly batteries: ReadonlyArray<{ readonly battery: string; readonly changed: boolean }>;
  readonly statistical: { readonly findings: ReadonlyArray<{ readonly battery: string; readonly kind: Finding }> };
}

interface Limit {
  readonly name: string;
  readonly scope: 'total' | 'battery' | 'site';
  readonly match?: string | undefined;
  readonly kind: 'decisions' | 'wireAttempts' | 'unknownDispatchAttempts';
  readonly maximum: number;
}

export interface DecisionVolume {
  readonly alert:
    | { readonly kind: 'budget-exceeded'; readonly breaches: ReadonlyArray<{ readonly budget: string; readonly actual: number; readonly maximum: number }> }
    | { readonly kind: 'unavailable' }
    | { readonly kind: 'recovered' };
  readonly settings: { readonly enabled: boolean; readonly budgets: readonly Limit[]; readonly windowMs: number };
}

/** What is read for the page, each part by itself. */
export interface DecisionChecks {
  readonly measured: MeasuredModel;
  readonly last: LastDecisions;
  readonly results: DecisionResults;
  readonly changes: DecisionChanges;
  readonly volume: DecisionVolume;
}
export type DecisionCheck = keyof DecisionChecks;

const WEEK_HOURS = 168;

/** The call that gives each part, and what the part is, as a sentence begins with it. */
export const DECISION_CHECKS: Readonly<Record<DecisionCheck, { readonly method: string; readonly params: Record<string, unknown>; readonly what: string }>> = {
  measured: { method: 'decision.calibration', params: {}, what: 'The last measurements' },
  last: { method: 'decision.drift', params: { limit: 100 }, what: 'The last decisions' },
  results: { method: 'observe.judgment.accuracy', params: { windowHours: WEEK_HOURS }, what: 'The results of the last 7 days' },
  changes: { method: 'observe.judgment.drift', params: { windowHours: WEEK_HOURS }, what: 'The changes in the last 7 days' },
  volume: { method: 'observe.judgment.volume', params: {}, what: 'The limits for the number of decisions' },
};

export const DECISION_CHECK_WORDS = {
  title: 'How well the decision model decides',
  week: 'The last 7 days',
  isQuietWeek: 'It answered nothing in the last 7 days.',
  times: 'Times',
  checked: 'Checked',
  right: 'Right',
  needed: 'Needed',
  tell: 'Tell me when it is asked too often',
  isTold: 'You are told from now on.',
  isNotTold: 'You are not told any more.',
  most: 'Most decisions allowed',
  mostHelp: 'Leave it empty for no limit.',
  hours: 'Within how many hours',
} as const;

const FINDINGS: Readonly<Record<Finding, string>> = {
  'ece-high': 'how sure it is does not fit how often it is right',
  'brier-high': 'how sure it is does not fit how often it is right',
  'accuracy-below-floor': 'right less often than it has to be',
  'rolling-accuracy-drop': 'right less often than before',
  'model-alias-shift': 'another version of the model answers',
};

const percent = (share: number): string => `${Math.round(share * 100)}%`;

export function measuredLine({ target, calibrationRecord: record }: MeasuredModel): string {
  if (target === null) return 'No decision model is set.';
  if (record === null) return `${target.model} at ${target.endpoint} was not measured on this computer with the questions it is asked now.`;
  const kinds = record.decisions.length === 1 ? 'one kind' : `${record.decisions.length} kinds`;
  const day = new Date(record.at).toLocaleDateString(DATE_LANGUAGE, { dateStyle: 'medium' });
  const isFine = record.decisions.every(({ passed }) => passed);
  return `${target.model} was measured on ${day} with ${kinds} of decisions. ${isFine ? 'It was right often enough in all of them.' : 'In these it was not right often enough, so there GoodVibes goes by it only when it is very sure:'}`;
}

/** The kinds of decisions in which it was not right often enough when it was measured. */
export const missedKinds = ({ calibrationRecord }: MeasuredModel): ReadonlyArray<{ readonly name: string; readonly line: string }> => (
  calibrationRecord?.decisions.filter(({ passed }) => !passed) ?? []
).map(({ name, accuracy, accuracyFloor }) => ({ name, line: `${percent(accuracy)}, ${percent(accuracyFloor)} are needed` }));

/** What came of the last ones. Missing without any where no decision model is set. */
export function lastDecisionsLine({ total, answered, failed, ownerApproved, ownerDenied, ownerOverrides }: LastDecisions, measured: MeasuredModel | undefined): string | undefined {
  if (total === 0) return measured?.target ? 'It was not asked for a decision yet.' : undefined;
  return `Of the last decisions, ${answered} were answered and ${failed} failed. You allowed ${ownerApproved} yourself, refused ${ownerDenied}, and decided ${ownerOverrides} differently than it did. ${DECISIONS_ARE_KEPT}`;
}

/** What came of one kind of decision in the last days. */
export interface DecisionKind {
  readonly name: string;
  readonly times: number;
  readonly checked: number;
  /** Missing where none was checked. */
  readonly right: string | undefined;
  readonly needed: string | undefined;
  readonly isTooLow: boolean;
  /** What is noticed about it; empty when nothing is. */
  readonly remark: string;
}

/** The kinds of decisions of the last days, the most frequent first. */
export function decisionKinds({ batteries }: DecisionResults, changes: DecisionChanges): readonly DecisionKind[] {
  const remarkOn = (name: string): string => [...new Set([
    ...changes.statistical.findings.filter(({ battery }) => battery === name).map(({ kind }) => FINDINGS[kind]),
    ...(changes.batteries.some(({ battery, changed }) => battery === name && changed) ? ['decides differently than on the days before'] : []),
  ])].join(', ');
  return [...batteries].sort((a, b) => b.totalReadings - a.totalReadings).map(({ battery, totalReadings, truthChecks, accuracy, floor, belowFloor }) => ({
    name: battery,
    times: totalReadings,
    checked: truthChecks,
    right: accuracy === null ? undefined : percent(accuracy),
    needed: floor === null ? undefined : percent(floor),
    isTooLow: belowFloor,
    remark: remarkOn(battery),
  }));
}

const HOUR_MS = 3_600_000;
const MOST_HOURS = 720;

/** As it stands after "in the last". */
const hoursOf = (hours: number): string => (hours === 1 ? 'hour' : `${hours.toLocaleString()} hours`);

const isForAll = ({ scope, kind }: Limit): boolean => scope === 'total' && kind === 'decisions';

/** Whether the person is told, and how it stands with the limits then. */
export function volumeNow({ alert, settings: { enabled, budgets, windowMs } }: DecisionVolume): {
  readonly isTold: boolean;
  readonly line?: string | undefined;
  readonly isWithin: boolean;
} {
  const isTold = enabled && budgets.length > 0;
  const isWithin = alert.kind === 'recovered';
  if (!isTold) return { isTold, isWithin };
  switch (alert.kind) {
    case 'budget-exceeded': return { isTold, isWithin, line: `Too many: ${alert.breaches.map(({ budget, actual, maximum }) => `${budget} ${actual} of at most ${maximum}`).join(', ')}.` };
    case 'unavailable': return { isTold, isWithin, line: 'The decisions could not be counted.' };
    case 'recovered': return { isTold, isWithin, line: `Within your limit in the last ${hoursOf(windowMs / HOUR_MS)}.` };
  }
}

/** The limits that are not for all decisions together. */
export const otherLimits = ({ settings: { budgets } }: DecisionVolume): ReadonlyArray<{ readonly name: string; readonly most: string }> => {
  const forAll = budgets.find(isForAll);
  return budgets.filter((one) => one !== forAll).map(({ name, match, maximum }) => ({ name: match ? `${name} (${match})` : name, most: `at most ${maximum.toLocaleString()}` }));
};

/** What is typed; as it is stored while that is missing. */
export interface TypedLimit {
  readonly most?: string | undefined;
  readonly hours?: string | undefined;
}

export interface LimitAsTyped {
  readonly most: string;
  readonly hours: string;
  readonly problem?: string | undefined;
  /** For `VOLUME_SETTINGS`. */
  readonly settings: Record<string, unknown>;
  /** Said once it is saved. */
  readonly said: string;
}

/** The call that saves the limits, and whether the person is told. */
export const VOLUME_SETTINGS = 'observe.judgment.volume.configure';

/** The limit for all decisions together, typed and stored. A new one is one the person wants to be told about. */
export function limitAsTyped({ settings: { enabled, budgets, windowMs } }: DecisionVolume, typed: TypedLimit): LimitAsTyped {
  const forAll = budgets.find(isForAll);
  const others = budgets.filter((one) => one !== forAll);
  const most = (typed.most ?? String(forAll?.maximum ?? '')).trim();
  const hours = (typed.hours ?? String(windowMs / HOUR_MS)).trim();
  const within = Number(hours);
  const maximum = most === '' ? undefined : Number(most);
  const isTold = (maximum !== undefined && maximum !== forAll?.maximum) || (enabled && (maximum !== undefined || others.length > 0));
  return {
    most,
    hours,
    problem: !/^\d*$/.test(most) || (maximum !== undefined && !Number.isSafeInteger(maximum))
      ? 'Type a whole number, or nothing for no limit.'
      : within > 0 && within <= MOST_HOURS ? undefined : `Type a number of hours up to ${MOST_HOURS}.`,
    settings: {
      enabled: isTold,
      budgets: [...others, ...(maximum === undefined ? [] : [{ name: forAll?.name ?? 'All decisions', scope: 'total', kind: 'decisions', maximum }])],
      windowMs: Math.round(within * HOUR_MS),
    },
    said: maximum === undefined
      ? `Saved. There is no limit${others.length > 0 ? ' for all decisions together' : ''}.`
      : isTold ? `Saved. You are told when there are more than ${maximum.toLocaleString()} in ${within === 1 ? 'one hour' : hoursOf(within)}.` : 'Saved. You are told once you switch it on.',
  };
}
