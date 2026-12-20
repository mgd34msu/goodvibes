import type {
  ChoiceCriteria,
  ChoiceQuestion,
  EntryType,
  JudgmentPort,
  JudgmentResult,
  NoulQuestion,
  Questions,
  ScoreCriteria,
  ScoreQuestion,
} from '../port/types.ts';
import { choice, noul, resolveYesNoBandForPort, score } from '../port/types.ts';
import {
  assertBand,
  assertChoiceBand,
  type ChoiceBand,
  type ConfidenceBand,
  type YesNoBand,
} from '../readings/bands.ts';
import {
  leansYes,
  likelierSide,
  readChoice,
  readScore,
  readYesNo,
  type ChoiceReading,
  type ScoreReading,
  type YesNoReading,
} from '../readings/readings.ts';
import { askAs, recordAction, recordReadings, type CallOptions, type PatternName } from './asking.ts';
import { checkEachFixture, decisionHeader, fixtureCheck, type FixtureCheck, type NamedDecision } from './decision.ts';

export interface YesNoItem {
  readonly kind: 'yes-no';
  readonly question: NoulQuestion;
  readonly band: YesNoBand;
}
export interface ChoiceItem<C extends ChoiceCriteria> {
  readonly kind: 'choice';
  readonly question: ChoiceQuestion<C>;
  readonly band: ChoiceBand<keyof C & string>;
}
export interface ScoreItem<L extends ScoreCriteria> {
  readonly kind: 'score';
  readonly question: ScoreQuestion<L>;
  readonly band: ConfidenceBand;
}

/** One question in a battery, with the band that reads its answer. */
export type BatteryItem = YesNoItem | ChoiceItem<ChoiceCriteria> | ScoreItem<ScoreCriteria>;
export type BatteryItems = Readonly<Record<string, BatteryItem>>;

/** A yes/no question read through a yes/no band. */
export const yesNo = (
  instructions: EntryType,
  band: YesNoBand,
  criteria?: { readonly true?: EntryType; readonly false?: EntryType },
): YesNoItem => ({ kind: 'yes-no', question: noul(instructions, criteria), band });

/** A choice over fixed options read through a confidence band. */
export const oneOf = <const C extends ChoiceCriteria>(
  instructions: EntryType,
  criteria: C,
  band: ChoiceBand<keyof C & string>,
): ChoiceItem<C> => ({ kind: 'choice', question: choice(instructions, criteria), band });

/** A score on an ordered rubric read through a confidence band. */
export const rated = <const L extends ScoreCriteria>(
  instructions: EntryType,
  levels: L,
  band: ConfidenceBand,
): ScoreItem<L> => ({ kind: 'score', question: score(instructions, levels), band });

export type ReadingFor<I> = I extends YesNoItem
  ? YesNoReading
  : I extends ChoiceItem<infer C>
    ? ChoiceReading<keyof C & string>
    : I extends ScoreItem<ScoreCriteria>
      ? ScoreReading
      : never;

/** What a fixture expects from one question: a verdict, an option or a level. */
export type ExpectedFor<I> = I extends YesNoItem
  ? 'yes' | 'no'
  : I extends ChoiceItem<infer C>
    ? keyof C & string
    : I extends ScoreItem<ScoreCriteria>
      ? number
      : never;

/** A labelled example: a state and what each question should conclude about it. */
export interface Fixture<Items extends BatteryItems> {
  readonly name: string;
  readonly state: EntryType;
  readonly expect: { readonly [K in keyof Items]?: ExpectedFor<Items[K]> };
}

/**
 * A named decision: its questions, the band that reads each answer, the
 * fixtures that say what correct looks like, the accuracy it must hold, and
 * the model it is tuned on. Everything a reviewer needs to judge the decision
 * lives in this one definition.
 */
export interface BatteryDefinition<Items extends BatteryItems> {
  readonly name: string;
  readonly version: number;
  readonly description: string;
  /**
   * Evaluator rules every question of this battery shares, written once here
   * instead of in each item. Every request the battery makes carries it once,
   * as the request's shared context; the port sends it once per request in
   * the form its backend's wire takes (`placeSharedContext`).
   */
  readonly context?: string;
  /**
   * Items asked without `context`, because they judge something its rules do
   * not govern. A request that asks one of them alongside the others states
   * the rules once for the rest; a request that asks only these states none.
   */
  readonly withoutContext?: readonly (keyof Items & string)[];
  readonly items: Items;
  readonly fixtures: readonly Fixture<Items>[];
  /** Share of fixture expectations calibration must meet, in (0, 1]. */
  readonly accuracyFloor: number;
  /** Optional model override; omitted follows the configured port model (jev-latest by default). */
  readonly model?: string;
}

export interface BatteryRun<Items extends BatteryItems> {
  readonly readings: { readonly [K in keyof Items]: ReadingFor<Items[K]> };
  readonly result: Omit<JudgmentResult<Questions>, 'answers'>;
  /** Records what code did with these readings in the decision log. */
  recordAction(action: string): void;
}

/**
 * A run that asked only some questions: a reading is present only for a
 * question that was asked, so a reader must handle an unasked one as absent.
 */
export interface PartialBatteryRun<Items extends BatteryItems> extends Omit<BatteryRun<Items>, 'readings'> {
  readonly readings: { readonly [K in keyof Items]?: ReadingFor<Items[K]> };
}

export interface RunOptions extends CallOptions {
  /** The pattern running this battery, recorded in the decision log. */
  readonly pattern?: PatternName;
}

export interface Battery<Items extends BatteryItems> extends BatteryDefinition<Items>, NamedDecision {
  /** Asks every question about one state in a single request. */
  run(port: JudgmentPort, state: EntryType, options?: RunOptions): Promise<BatteryRun<Items>>;
  /** Asks only the named questions; a reading is present for those alone. */
  runSome(port: JudgmentPort, state: EntryType, only: readonly (keyof Items & string)[], options?: RunOptions): Promise<PartialBatteryRun<Items>>;
}

export type AnyReading = YesNoReading | ChoiceReading | ScoreReading;

/** Reads one answer through its item's band (or an optional calibrated yes/no band override). */
export function readItem(item: BatteryItem, answer: unknown, yesNoBandOverride?: YesNoBand): AnyReading {
  if (item.kind === 'yes-no') return readYesNo(answer as Parameters<typeof readYesNo>[0], yesNoBandOverride ?? item.band);
  if (item.kind === 'choice') return readChoice(answer as Parameters<typeof readChoice>[0], item.band as ChoiceBand, Object.keys(item.question.criteria));
  return readScore(answer as Parameters<typeof readScore>[0], item.band, item.question.criteria.length);
}

/** The answer a reading settles on: the likelier side of a yes/no, the chosen option, the nearest level. */
export function concludedAnswer(reading: AnyReading): string {
  if (reading.kind === 'yes-no') return leansYes(reading.probability) ? 'yes' : 'no';
  return reading.kind === 'choice' ? reading.choice : String(reading.level);
}

/** How strongly the reading backs its answer: the winning probability of a yes/no, else the confidence. */
export function readingSignal(reading: AnyReading): number {
  return reading.kind === 'yes-no' ? likelierSide(reading.probability) : reading.confidence;
}

/**
 * Scores one reading against a fixture's expectation. Correctness is what
 * the model concluded; the outcome says whether the band would have let
 * code act on it.
 */
export function checkReading(fixture: string, aspect: string, expected: string, reading: AnyReading, question?: string): FixtureCheck {
  return fixtureCheck(fixture, aspect, expected, concludedAnswer(reading), readingSignal(reading), reading.outcome, {
    answers: readingAnswers(reading),
    ...(question === undefined ? {} : { question }),
  });
}

/** Every answer a reading of this kind could settle on: yes and no, the options, or the rubric's levels. */
export function readingAnswers(reading: AnyReading): readonly string[] {
  if (reading.kind === 'yes-no') return ['yes', 'no'];
  if (reading.kind === 'choice') return Object.keys(reading.probabilities);
  return reading.probabilities.map((_, level) => String(level));
}

function assertItemBands(battery: string, itemName: string, item: BatteryItem): void {
  if (item.kind === 'choice') assertChoiceBand(`battery ${battery}: question ${itemName}`, item.band as ChoiceBand, Object.keys(item.question.criteria));
  else assertBand(item.band);
}

/** Whether an expectation is an answer the question could give. */
function isPossibleAnswer(item: BatteryItem, expected: unknown): boolean {
  if (item.kind === 'yes-no') return expected === 'yes' || expected === 'no';
  if (item.kind === 'choice') return typeof expected === 'string' && Object.hasOwn(item.question.criteria, expected);
  const levels = item.question.criteria.length;
  return typeof expected === 'number' && Number.isInteger(expected) && expected >= 0 && expected < levels;
}

/** Checks every expectation is possible and every question has one; returns nothing, throws on a gap. */
function assertFixturesCover<Items extends BatteryItems>(battery: string, items: Items, fixtures: readonly Fixture<Items>[]): void {
  const covered = new Set<string>();
  for (const fixture of fixtures) {
    for (const [itemName, expected] of Object.entries(fixture.expect)) {
      const item = Object.hasOwn(items, itemName) ? items[itemName] : undefined;
      if (item === undefined) throw new RangeError(`battery ${battery}: fixture ${fixture.name} expects unknown question "${itemName}"`);
      if (!isPossibleAnswer(item, expected)) throw new RangeError(`battery ${battery}: fixture ${fixture.name} expects an impossible answer for "${itemName}"`);
      covered.add(itemName);
    }
  }
  const uncovered = Object.keys(items).filter((itemName) => !covered.has(itemName));
  if (uncovered.length > 0) throw new RangeError(`battery ${battery}: no fixture covers ${uncovered.join(', ')}; every question needs a labelled example`);
}

function questionsFor<Items extends BatteryItems>(battery: string, items: Items, asked: readonly string[]): Questions {
  return Object.fromEntries(
    asked.map((itemName) => {
      const item = Object.hasOwn(items, itemName) ? items[itemName] : undefined;
      if (item === undefined) throw new RangeError(`battery ${battery}: no question "${itemName}"`);
      return [itemName, item.question];
    }),
  );
}

export function defineBattery<const Items extends BatteryItems>(definition: BatteryDefinition<Items>): Battery<Items> {
  // Every path that asks a battery (run, judge, fan-out, calibration) sends its
  // `context` as the request's shared context, once per request, naming the
  // asked items in `withoutContext`; `items` stay as written.
  const { name, items, fixtures, withoutContext } = definition;
  const header = decisionHeader(definition);
  if (Object.keys(items).length === 0) throw new RangeError(`battery ${name}: needs at least one question`);
  if (withoutContext !== undefined) {
    if (!definition.context) throw new RangeError(`battery ${name}: withoutContext needs a context to leave out`);
    for (const itemName of withoutContext) if (!Object.hasOwn(items, itemName)) throw new RangeError(`battery ${name}: withoutContext names unknown question "${itemName}"`);
    if (new Set(withoutContext).size !== withoutContext.length) throw new RangeError(`battery ${name}: withoutContext names a question twice`);
  }
  for (const [itemName, item] of Object.entries(items)) assertItemBands(name, itemName, item);
  assertFixturesCover(name, items, fixtures);

  const ask = async (port: JudgmentPort, state: EntryType, asked: readonly string[], options: RunOptions) => {
    const { answers, ...result } = await askAs(port, definition, options.pattern ?? 'battery', state, questionsFor(name, items, asked), options);
    const rawAnswers = answers && typeof answers === 'object' ? (answers as Readonly<Record<string, unknown>>) : undefined;
    const readings = Object.fromEntries(
      asked.map((itemName) => {
        const item = items[itemName]!;
        const bandOverride = item.kind === 'yes-no'
          ? resolveYesNoBandForPort(port, name, itemName, item.band)
          : undefined;
        const answer = rawAnswers && Object.hasOwn(rawAnswers, itemName) ? rawAnswers[itemName] : undefined;
        return [itemName, readItem(item, answer, bandOverride)];
      }),
    );
    recordReadings(port, result, readings);
    return { readings, result, recordAction: (action: string) => recordAction(port, result.decisionId, action) };
  };
  const battery: Battery<Items> = {
    ...definition,
    ...header,
    async run(port, state, options = {}) {
      const run = await ask(port, state, Object.keys(items), options);
      return { ...run, readings: run.readings as BatteryRun<Items>['readings'] };
    },
    async runSome(port, state, only, options = {}) {
      const run = await ask(port, state, only, options);
      return { ...run, readings: run.readings as PartialBatteryRun<Items>['readings'] };
    },
    checkFixtures: (port, options = {}) =>
      checkEachFixture(fixtures, options, async (fixture, run) => {
        const asked = Object.keys(fixture.expect) as (keyof Items & string)[];
        const { readings } = await battery.runSome(port, fixture.state, asked, run);
        return asked.map((itemName) => checkReading(fixture.name, itemName, String(fixture.expect[itemName]), readings[itemName] as AnyReading));
      }),
  };
  return battery;
}
