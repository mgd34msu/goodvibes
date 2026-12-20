import { checkEachFixture, decisionHeader, fixtureCheck, type FixtureCheck, type NamedDecision } from '../batteries/decision.ts';
import { askAs, recordReadings, type CallOptions, type PatternHeader } from '../batteries/asking.ts';
import { choice, noul, type JudgmentPort, type JudgmentResult, type Question, type Questions } from '../port/types.ts';
import { captureChoiceAnswer, captureNoulAnswer } from '../port/answers.ts';
import { orderedInUnit } from '../readings/bands.ts';
import {
  BLOCK_TYPES,
  CALLOUT_KINDS,
  HEADING_LEVELS,
  joinableLines,
  markerType,
  mergeLines,
  splitLines,
  type Block,
  type BlockType,
  type CalloutKind,
  type HeadingLevel,
  type JoinBars,
  type Line,
  type Merged,
} from './structure-blocks.ts';

/**
 * Structure recovery (the structure recovery cookbook): plain text that lost
 * its formatting is rebuilt in two requests. The first asks, for each pair of
 * adjacent lines, whether the line break split a sentence, and code merges
 * the lines into blocks; the second classifies each block (with heading
 * level, step order and callout kind asked alongside and read only when the
 * type makes them relevant). Blank lines and explicit markers are read in
 * code and never sent. Every character of the output comes from the input.
 */
export interface StructureSpec extends PatternHeader {
  /** Join probability needed after a line with no sentence-ending punctuation. */
  readonly joinAfterDangling: number;
  /** Join probability needed after a line ending in terminal punctuation. */
  readonly joinAfterTerminal: number;
  readonly fixtures: readonly { readonly name: string; readonly text: string; readonly expect: readonly BlockType[] }[];
}

export interface StructureRecovery extends NamedDecision {
  recover(port: JudgmentPort, text: string, options?: CallOptions): Promise<readonly Block[]>;
}

/** Blocks longer than this cannot render as a heading, so their heading level is not asked. */
const HEADING_MAX_CHARS = 90;
const ID_DIGITS = 3;
const lineId = (index: number) => `L${String(index).padStart(ID_DIGITS, '0')}`;
const blockId = (index: number) => `B${String(index).padStart(ID_DIGITS, '0')}`;

const tag = (items: readonly Pick<Line, 'text' | 'gap'>[], id: (index: number) => string) =>
  items.map((item, index) => ({
    id: id(index),
    ...(item.gap ? { blankLineBefore: true } : {}),
    text: item.text,
  }));

function stitchQuestions(lines: readonly Line[]): Record<string, Question> {
  return Object.fromEntries(
    joinableLines(lines).map((index) => [
      lineId(index),
      // The lines are tagged with their ids in the state; the question names
      // the pair by id, so line text is sent once and never kept in the log.
      noul(
        `Does line ${lineId(index)} continue a sentence that line ${lineId(index - 1)} leaves unfinished, so the line break between them falls inside one sentence?`,
        { true: `The line break falls inside one sentence: ${lineId(index)} continues it`, false: `${lineId(index)} starts a new sentence, item, heading, or thought of its own` },
      ),
    ]),
  );
}

function blockQuestions(block: Merged, index: number): [string, Question][] {
  const id = blockId(index);
  const questions: [string, Question][] = [
    [`step_${id}`, noul(`Is block ${id} an instruction in a sequence where the order of the items matters?`)],
    [`callout_${id}`, choice(`What kind of aside is block ${id}?`, CALLOUT_KINDS)],
  ];
  if (markerType(block.text) === undefined) questions.push([`type_${id}`, choice(`What kind of content is block ${id}?`, BLOCK_TYPES)]);
  if (block.text.length <= HEADING_MAX_CHARS) {
    questions.push([`hlevel_${id}`, choice(`As a heading, what level would block ${id} occupy in this document's structure?`, HEADING_LEVELS)]);
  }
  return questions;
}

type WireAnswers = JudgmentResult<Questions>['answers'];

const BLOCK_TYPE_KEYS = Object.keys(BLOCK_TYPES);
const HEADING_LEVEL_KEYS = Object.keys(HEADING_LEVELS);
const CALLOUT_KIND_KEYS = Object.keys(CALLOUT_KINDS);

const ownAnswer = (answers: WireAnswers, key: string): unknown =>
  answers && typeof answers === 'object' && Object.hasOwn(answers, key)
    ? (answers as Readonly<Record<string, unknown>>)[key]
    : undefined;

const choiceAt = (answers: WireAnswers, key: string, allowedOptions: readonly string[]): ReturnType<typeof captureChoiceAnswer> =>
  captureChoiceAnswer(ownAnswer(answers, key) as Parameters<typeof captureChoiceAnswer>[0], allowedOptions);
const optionalChoiceAt = (answers: WireAnswers, key: string, allowedOptions: readonly string[]): ReturnType<typeof captureChoiceAnswer> | undefined =>
  answers && typeof answers === 'object' && Object.hasOwn(answers, key)
    ? captureChoiceAnswer((answers as Readonly<Record<string, unknown>>)[key] as Parameters<typeof captureChoiceAnswer>[0], allowedOptions)
    : undefined;
const yesAt = (answers: WireAnswers, key: string): number =>
  captureNoulAnswer(ownAnswer(answers, key) as Parameters<typeof captureNoulAnswer>[0]);

function toBlock(block: Merged, index: number, answers: WireAnswers): Block {
  const id = blockId(index);
  const marked = markerType(block.text);
  const asked = marked === undefined ? choiceAt(answers, `type_${id}`, BLOCK_TYPE_KEYS) : undefined;
  return {
    ...block,
    type: marked ?? (asked!.choice as BlockType),
    confidence: marked === undefined ? asked!.confidence : 1,
    headingLevel: (optionalChoiceAt(answers, `hlevel_${id}`, HEADING_LEVEL_KEYS)?.choice ?? 'section') as HeadingLevel,
    step: yesAt(answers, `step_${id}`),
    callout: choiceAt(answers, `callout_${id}`, CALLOUT_KIND_KEYS).choice as CalloutKind,
  };
}

async function stitch(port: JudgmentPort, spec: StructureSpec, lines: readonly Line[], options: CallOptions): Promise<Record<number, number>> {
  const questions = stitchQuestions(lines);
  if (Object.keys(questions).length === 0) return {};
  const result = await askAs(port, spec, 'structure.stitch', tag(lines, lineId), questions, options);
  const joins = Object.fromEntries(Object.keys(questions).map((id) => [Number(id.slice(1)), yesAt(result.answers, id)]));
  recordReadings(port, result, { joins });
  return joins;
}

async function classify(port: JudgmentPort, spec: StructureSpec, merged: readonly Merged[], options: CallOptions): Promise<Block[]> {
  const questions = Object.fromEntries(merged.flatMap(blockQuestions));
  const result = await askAs(port, spec, 'structure.classify', tag(merged, blockId), questions, options);
  const blocks = merged.map((block, index) => toBlock(block, index, result.answers));
  recordReadings(port, result, { types: blocks.map((block) => block.type) });
  return blocks;
}

function typesCheck(fixture: StructureSpec['fixtures'][number], blocks: readonly Block[]): FixtureCheck {
  const got = blocks.map((block) => block.type).join(',');
  const weakest = blocks.length === 0 ? 1 : Math.min(...blocks.map((block) => block.confidence));
  return fixtureCheck(fixture.name, 'types', fixture.expect.join(','), got, weakest, 'act');
}

export function defineStructureRecovery(spec: StructureSpec): StructureRecovery {
  const header = decisionHeader(spec);
  const bars: JoinBars = { afterDangling: spec.joinAfterDangling, afterTerminal: spec.joinAfterTerminal };
  const barsOrdered = bars.afterDangling > 0 && orderedInUnit([bars.afterDangling, bars.afterTerminal]);
  if (!barsOrdered) throw new RangeError(`structure ${spec.name}: needs 0 < joinAfterDangling <= joinAfterTerminal <= 1`);

  const recovery: StructureRecovery = {
    ...header,
    async recover(port, text, options = {}) {
      const lines = splitLines(text);
      if (lines.length === 0) return [];
      const joins = await stitch(port, spec, lines, options);
      return classify(port, spec, mergeLines(lines, joins, bars), options);
    },
    checkFixtures: (port, options = {}) =>
      checkEachFixture(spec.fixtures, options, async (fixture, run) => typesCheck(fixture, await recovery.recover(port, fixture.text, run))),
  };
  return recovery;
}
