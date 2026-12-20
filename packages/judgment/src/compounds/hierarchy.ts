import { mapLimit } from '../patterns/common.ts';
import { checkEachFixture, decisionHeader, fixtureCheck, type DecisionIdentity, type FixtureCheck, type NamedDecision } from '../batteries/decision.ts';
import { choice, type EntryType, type JudgmentPort } from '../port/types.ts';
import { captureChoiceAnswer } from '../port/answers.ts';
import { JudgmentError } from '../port/errors.ts';
import { LIMITS } from '../port/limits.ts';
import type { Outcome } from '../readings/bands.ts';
import { askAs, recordReadings, type CallOptions, type PatternHeader } from '../batteries/asking.ts';

/** A taxonomy: each label maps to its children; a leaf maps to an empty object. */
export interface Tree {
  readonly [label: string]: Tree;
}

/**
 * Hierarchical walk with a beam (the hierarchical classification cookbook):
 * one Choice per node over its direct children, the best `beamWidth` paths
 * kept by geometric-mean edge probability, every path in the beam expanded
 * in parallel. Deeper evidence can repair an early ambiguous step that a
 * greedy walk would have committed to.
 */
export interface HierarchySpec extends PatternHeader {
  readonly tree: Tree;
  /** The per-node question; defaults to asking for the best direct child. */
  readonly instructions?: EntryType;
  readonly beamWidth: number;
  /** Path score below which the leaf is escalated. */
  readonly actAt: number;
  readonly confirmAt: number;
  readonly fixtures: readonly { readonly name: string; readonly state: EntryType; readonly expect: string }[];
}

export interface WalkPath {
  readonly path: readonly string[];
  /** Geometric mean of the edge probabilities on the path. */
  readonly score: number;
}

export interface Walk {
  readonly best: WalkPath;
  readonly beam: readonly WalkPath[];
  /** Best score over the runner-up's: near 1 is ambiguous, large is clear. */
  readonly separation: number;
  readonly outcome: Outcome;
}

export interface HierarchyWalker extends NamedDecision {
  walk(port: JudgmentPort, state: EntryType, options?: CallOptions): Promise<Walk>;
}

const EPSILON = 1e-9;
const DEFAULT_INSTRUCTIONS = 'Which direct child category best matches this document?';

function subtree(tree: Tree, path: readonly string[]): Tree {
  let node = tree;
  for (const label of path) {
    if (!Object.hasOwn(node, label)) {
      throw new JudgmentError('invalid-response', `hierarchy path references unknown child "${label}"`);
    }
    node = node[label]!;
  }
  return node;
}

function leafPaths(tree: Tree, prefix: readonly string[] = []): string[][] {
  const labels = Object.keys(tree);
  if (labels.length === 0) return [[...prefix]];
  return labels.flatMap((label) => leafPaths(tree[label]!, [...prefix, label]));
}

function assertTree(name: string, tree: Tree, path: readonly string[] = []): void {
  const labels = Object.keys(tree);
  if (labels.length > LIMITS.maxChoiceOptions) {
    throw new RangeError(`hierarchy ${name}: node ${path.join(' > ') || '(root)'} has ${labels.length} children; one Choice takes ${LIMITS.maxChoiceOptions}`);
  }
  for (const label of labels) assertTree(name, tree[label]!, [...path, label]);
}

interface Candidate {
  readonly path: readonly string[];
  readonly logSum: number;
  readonly decisions: number;
}

const scoreOf = (candidate: Candidate): number =>
  candidate.decisions === 0 ? 1 : Math.exp(candidate.logSum / candidate.decisions);

const isLeaf = (tree: Tree, path: readonly string[]): boolean => Object.keys(subtree(tree, path)).length === 0;

/** A path extended by one child; a node with one child decides nothing and does not count. */
function extend(candidate: Candidate, label: string, probabilities: Readonly<Record<string, number>>): Candidate {
  const deciding = Object.keys(probabilities).length > 1;
  const raw = Object.hasOwn(probabilities, label) ? probabilities[label] : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new JudgmentError('invalid-response', `hierarchy received invalid probability for child "${label}"`);
  }
  const logP = deciding ? Math.log(Math.max(raw, EPSILON)) : 0;
  return { path: [...candidate.path, label], logSum: candidate.logSum + logP, decisions: candidate.decisions + (deciding ? 1 : 0) };
}

function outcomeOf(score: number, spec: HierarchySpec): Outcome {
  if (!Number.isFinite(score) || score < 0 || score > 1) return 'escalate';
  if (score >= spec.actAt) return 'act';
  return score >= spec.confirmAt ? 'confirm' : 'escalate';
}

function validateHierarchySpec(spec: HierarchySpec): DecisionIdentity {
  const header = decisionHeader(spec);
  const positiveBeam = Number.isInteger(spec.beamWidth) && spec.beamWidth >= 1;
  if (!positiveBeam) throw new RangeError(`hierarchy ${spec.name}: beamWidth must be a positive integer`);
  if (!(0 <= spec.confirmAt && spec.confirmAt <= spec.actAt && spec.actAt <= 1)) throw new RangeError(`hierarchy ${spec.name}: thresholds must satisfy 0 <= confirmAt <= actAt <= 1`);
  assertTree(spec.name, spec.tree);
  if (Object.keys(spec.tree).length === 0) throw new RangeError(`hierarchy ${spec.name}: the tree is empty`);
  const leaves = new Set(leafPaths(spec.tree).map((path) => path.join(' > ')));
  const offLeaf = spec.fixtures.find((fixture) => !leaves.has(fixture.expect));
  if (offLeaf !== undefined) throw new RangeError(`hierarchy ${spec.name}: fixture ${offLeaf.name} expects a path that is not a leaf`);
  return header;
}

function leafCheck(fixture: HierarchySpec['fixtures'][number], walk: Walk): FixtureCheck {
  const { best, outcome } = walk;
  return fixtureCheck(fixture.name, 'leaf', fixture.expect, best.path.join(' > '), best.score, outcome);
}

/** The probability of each direct child of `path`; a lone child is certain and is not asked. */
async function childProbabilities(port: JudgmentPort, spec: HierarchySpec, state: EntryType, path: readonly string[], options: CallOptions) {
  const labels = Object.keys(subtree(spec.tree, path));
  if (labels.length === 1) {
    const single: Record<string, number> = Object.create(null) as Record<string, number>;
    single[labels[0]!] = 1;
    return single as Readonly<Record<string, number>>;
  }
  const instructions = spec.instructions ?? DEFAULT_INSTRUCTIONS;
  const asked = path.length === 0 ? instructions : { question: instructions, under: path.join(' > ') };
  const criteria: Record<string, null> = Object.create(null) as Record<string, null>;
  for (const label of labels) criteria[label] = null;
  const question = choice(asked, criteria);
  const result = await askAs(port, spec, 'hierarchy', state, { child: question }, options);
  const rawAnswers = result.answers && typeof result.answers === 'object' ? (result.answers as Readonly<Record<string, unknown>>) : undefined;
  const rawChild = rawAnswers && Object.hasOwn(rawAnswers, 'child') ? rawAnswers['child'] : undefined;
  const captured = captureChoiceAnswer(rawChild as Parameters<typeof captureChoiceAnswer>[0], labels);
  if (!labels.includes(captured.choice)) {
    throw new JudgmentError('invalid-response', `hierarchy ${spec.name}: model returned unknown child "${captured.choice}"`);
  }
  const probabilities: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const label of labels) {
    const p = Object.hasOwn(captured.probabilities, label) ? captured.probabilities[label] : undefined;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      throw new JudgmentError('invalid-response', `hierarchy ${spec.name}: missing or invalid probability for child "${label}"`);
    }
    probabilities[label] = p;
  }
  recordReadings(port, result, { path, child: captured.choice, confidence: captured.confidence });
  return probabilities as Readonly<Record<string, number>>;
}

async function expand(port: JudgmentPort, spec: HierarchySpec, state: EntryType, candidate: Candidate, options: CallOptions): Promise<Candidate[]> {
  const probabilities = await childProbabilities(port, spec, state, candidate.path, options);
  return Object.keys(probabilities).map((label) => extend(candidate, label, probabilities));
}

/** Expands every open path in the beam, level by level, keeping the best `beamWidth` until all reach leaves. */
async function beamSearch(port: JudgmentPort, spec: HierarchySpec, state: EntryType, options: CallOptions): Promise<WalkPath[]> {
  let beam: Candidate[] = [{ path: [], logSum: 0, decisions: 0 }];
  for (let open = beam; open.length > 0; open = beam.filter((c) => !isLeaf(spec.tree, c.path))) {
    const done = beam.filter((c) => isLeaf(spec.tree, c.path));
    const expanded = await mapLimit(open, open.length, (candidate) => expand(port, spec, state, candidate, options));
    beam = [...done, ...expanded.flat()].sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, spec.beamWidth);
  }
  return beam.map((candidate) => ({ path: candidate.path, score: scoreOf(candidate) }));
}

function summarizeWalk(ranked: readonly WalkPath[], spec: HierarchySpec): Walk {
  const [best, runnerUp] = ranked as [WalkPath, WalkPath | undefined];
  const separation = runnerUp === undefined ? Number.POSITIVE_INFINITY : best.score / Math.max(runnerUp.score, EPSILON);
  return { best, beam: ranked, separation, outcome: outcomeOf(best.score, spec) };
}

export function defineHierarchyWalker(spec: HierarchySpec): HierarchyWalker {
  const header = validateHierarchySpec(spec);

  const walker: HierarchyWalker = {
    ...header,
    walk: async (port, state, options = {}) => summarizeWalk(await beamSearch(port, spec, state, options), spec),
    checkFixtures: (port, options = {}) =>
      checkEachFixture(spec.fixtures, options, async (fixture, run) => leafCheck(fixture, await walker.walk(port, fixture.state, run))),
  };
  return walker;
}
