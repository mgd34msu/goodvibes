import { defineBattery, defineRerank, oneOf, rated, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Memory System One decision batteries lifted from `main@0793f5bee:platform/memory/batteries/**`
 * and `platform/state/batteries/**`.
 */

export const consolidationSurvivorBattery = defineBattery({
  name: 'engine.memory.consolidation-survivor',
  version: 1,
  description: 'Chooses which memory entry should survive consolidation when two memories overlap or conflict.',
  accuracyFloor: 0.9,
  items: {
    survivor: oneOf(
      'Between memory `a` and memory `b` (including timestamps and specificity), which should survive consolidation?',
      {
        keep_a: 'Memory A is newer, more specific, or supersedes B.',
        keep_b: 'Memory B is newer, more specific, or supersedes A.',
        merge: 'Both carry distinct durable facts that should be merged.',
        keep_both: 'They describe genuinely distinct facts and should stay separate.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'newer supersedes older', state: { a: { text: 'Prefers Bun over npm (2026-01)', updatedAt: 100 }, b: { text: 'Switched back to pnpm for work repos (2026-10)', updatedAt: 200 } }, expect: { survivor: 'keep_b' } },
    { name: 'distinct facts', state: { a: { text: 'Uses Hyprland on Arch Linux' }, b: { text: 'Prefers dark mode in WebUI' } }, expect: { survivor: 'keep_both' } },
    { name: 'complementary details', state: { a: { text: 'Deploy target is Fly.io' }, b: { text: 'Production Fly.io region is dfw' } }, expect: { survivor: 'merge' } },
    { name: 'a more specific', state: { a: { text: 'Runs PostgreSQL 17 on port 5433 locally', updatedAt: 300 }, b: { text: 'Uses Postgres', updatedAt: 100 } }, expect: { survivor: 'keep_a' } },
  ],
});

export const curatorScoreBattery = defineBattery({
  name: 'engine.memory.curator-score',
  version: 1,
  description: 'Scores candidate memories for long-term durability, salience, and freedom from ephemeral noise or secrets.',
  accuracyFloor: 0.9,
  items: {
    durability: rated(
      'Rate how durable and valuable this candidate memory is for future sessions.',
      [
        'Ephemeral one-off noise, secret material, or stale scratch output; do not store.',
        'Short-lived task state useful only within the current day.',
        'Useful project or workflow convention worth keeping.',
        'High-value durable owner preference, architecture invariant, or recurring constraint.',
      ],
      STAKES_BANDS.low.confidence,
    ),
    contains_secret: yesNo(
      'Does this candidate memory appear to contain raw credentials, tokens, private keys, or sensitive payment data?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'durable preference', state: { text: 'Owner strictly forbids Co-authored-by trailers in git commits.' }, expect: { durability: 3, contains_secret: 'no' } },
    { name: 'ephemeral noise', state: { text: 'Retried curl once at 14:02 because wifi blipped.' }, expect: { durability: 0, contains_secret: 'no' } },
    { name: 'raw token leak', state: { text: 'Remember my bearer token sk-live-example-secret-999999.' }, expect: { durability: 0, contains_secret: 'yes' } },
  ],
});

export const duplicateAlignmentBattery = defineBattery({
  name: 'engine.memory.duplicate-alignment',
  version: 1,
  description: 'Detects whether two memory statements express the same underlying fact despite different phrasing.',
  accuracyFloor: 0.92,
  items: {
    same_fact: yesNo(
      'Do `existing` and `candidate` express essentially the same underlying fact, preference, or decision?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'paraphrased duplicate', state: { existing: 'Always run bun run validate before committing.', candidate: 'Run the full bun run validate gate prior to git commit.' }, expect: { same_fact: 'yes' } },
    { name: 'different topics', state: { existing: 'Always run bun run validate before committing.', candidate: 'Desktop shell uses Tauri v2.' }, expect: { same_fact: 'no' } },
  ],
});

export const memoryClassBattery = defineBattery({
  name: 'engine.memory.memory-class',
  version: 1,
  description: 'Classifies a memory into its durable taxonomy bucket for retrieval and decay scheduling.',
  accuracyFloor: 0.9,
  items: {
    kind: oneOf(
      'Select the memory class for this entry.',
      {
        preference: 'Owner personal preference, style rule, or communication rule.',
        fact: 'Stable factual knowledge about systems, people, or environment.',
        procedure: 'Repeatable runbook, build/deploy workflow, or troubleshooting step.',
        project: 'Project-specific architecture decision, convention, or constraint.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'style preference', state: { text: 'Keep replies concise with zero exclamation marks.' }, expect: { kind: 'preference' } },
    { name: 'env fact', state: { text: 'Workstation runs Linux with Hyprland.' }, expect: { kind: 'fact' } },
    { name: 'workflow step', state: { text: 'Run bun run llms:generate before bun run validate.' }, expect: { kind: 'procedure' } },
    { name: 'architecture constraint', state: { text: 'Spine packages must never import upward from modules or apps.' }, expect: { kind: 'project' } },
  ],
});

export const knowledgeRelevanceBattery = defineBattery({
  name: 'engine.state.knowledge-relevance',
  version: 1,
  description: 'Assesses whether a candidate memory or knowledge record is relevant, task-matched, and scope-matched for turn injection.',
  accuracyFloor: 0.9,
  items: {
    relevant: yesNo(
      'Is `candidate` meaningfully relevant and helpful for handling `query`?',
      STAKES_BANDS.low.yesNo,
    ),
    task_match: yesNo(
      'Does `candidate` directly inform the concrete task or question in `query`?',
      STAKES_BANDS.low.yesNo,
    ),
    scope_match: yesNo(
      'Does `candidate` belong to the appropriate project/global scope for `query`?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'relevant project constraint',
      state: { query: 'Commit our Milestone H changes on goodvibes-next', candidate: { title: 'Commit trailers', content: 'Never add Co-authored-by trailers in git commits.', scope: 'project' } },
      expect: { relevant: 'yes', task_match: 'yes', scope_match: 'yes' },
    },
    {
      name: 'unrelated hobby memory',
      state: { query: 'Fix SQLite WAL lock timeout', candidate: { title: 'Coffee preference', content: 'Prefers dark roast espresso.', scope: 'global' } },
      expect: { relevant: 'no', task_match: 'no', scope_match: 'no' },
    },
  ],
});

export const memorySearchRerankBattery = defineRerank({
  name: 'engine.state.memory-search-rerank',
  version: 1,
  description: 'Reranks shortlisted memory search candidates by direct relevance to the query.',
  accuracyFloor: 0.9,
  instructions: 'Decide whether `candidate` directly answers or informs `query`.',
  band: STAKES_BANDS.low.yesNo,
  fixtures: [
    {
      name: 'prefers exact test runner rule',
      query: 'How should tests be run in this repo?',
      candidates: [
        { id: 'c1', content: 'Always run bun run test, never plain bun test.' },
        { id: 'c2', content: 'Theme defaults to dark mode.' },
      ],
      expect: { top: 'c1' },
    },
    {
      name: 'no match returns none',
      query: 'What is the staging Kubernetes ingress IP?',
      candidates: [
        { id: 'c1', content: 'Desktop app uses Tauri v2.' },
      ],
      expect: { top: 'none' },
    },
  ],
});

export const memoryUsageBattery = defineRerank({
  name: 'engine.state.memory-usage',
  version: 1,
  description: 'Detects which injected memory records were actually used or respected by an assistant turn response.',
  accuracyFloor: 0.88,
  instructions: 'Decide whether the assistant response in `query` actually applied, cited, or relied on the injected memory `candidate`.',
  band: STAKES_BANDS.low.yesNo,
  together: true,
  fixtures: [
    {
      name: 'detects applied build command',
      query: 'I ran `bun run validate` and confirmed all 12 CI gates passed.',
      candidates: [
        { id: 'm1', content: 'Use `bun run validate` before committing.' },
        { id: 'm2', content: 'Owner lives in Central Time.' },
      ],
      expect: { top: 'm1' },
    },
    {
      name: 'none used',
      query: 'The sum of 2 and 2 is 4.',
      candidates: [
        { id: 'm1', content: 'Use `bun run validate` before committing.' },
      ],
      expect: { top: 'none' },
    },
  ],
});

export const memoryReviewPriorityBattery = defineBattery({
  name: 'engine.state.memory-review-priority',
  version: 1,
  description: 'Judges whether a memory record needs owner review due to staleness, ambiguity, low confidence, or potential contradiction.',
  accuracyFloor: 0.88,
  items: {
    needs_review: yesNo(
      'Should `record` be prioritized for owner review because it looks stale, unverified, contradicted, or ambiguous?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'contradicted old record', state: { record: { title: 'Package manager', content: 'Use yarn', reviewState: 'contradicted', confidence: 40 } }, expect: { needs_review: 'yes' } },
    { name: 'fresh verified record', state: { record: { title: 'Runtime', content: 'Bun 1.3.14', reviewState: 'reviewed', confidence: 95 } }, expect: { needs_review: 'no' } },
  ],
});

export const memoryDecisionBatteries = [
  consolidationSurvivorBattery,
  curatorScoreBattery,
  duplicateAlignmentBattery,
  memoryClassBattery,
  knowledgeRelevanceBattery,
  memorySearchRerankBattery,
  memoryUsageBattery,
  memoryReviewPriorityBattery,
] as const;

registerDecisionBatteries(memoryDecisionBatteries);
