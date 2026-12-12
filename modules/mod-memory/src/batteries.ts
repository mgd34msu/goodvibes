import { defineBattery, oneOf, rated, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Memory System One decision batteries lifted from `main@0793f5bee:platform/memory/batteries/**`.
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

export const memoryDecisionBatteries = [
  consolidationSurvivorBattery,
  curatorScoreBattery,
  duplicateAlignmentBattery,
  memoryClassBattery,
] as const;

registerDecisionBatteries(memoryDecisionBatteries);
