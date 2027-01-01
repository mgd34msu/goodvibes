import { defineBattery, isTooLongToRead, JUDGMENT_FAILURE_REASONS, JudgmentError, oneOf, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';
import { firstChars } from '@goodvibes/contracts';

/**
 * What the decision model is asked about tools and their results.
 * Strictly scoped to genuine semantic ambiguity (never deterministic syntax/regex).
 */

export const editTargetBattery = defineBattery({
  name: 'engine.tools.edit-target',
  version: 1,
  description: 'Disambiguates fuzzy edit match candidates when whitespace/AST matching yields multiple sites.',
  accuracyFloor: 0.92,
  items: {
    intended_site: yesNo(
      'Given the file excerpt, surrounding context, and intended edit description, is `candidate` the exact code location the edit intends to modify?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'matching helper function',
      state: { intent: 'Add timeout check to fetchUser', candidate: 'export async function fetchUser(id: string) { return fetch(id); }' },
      expect: { intended_site: 'yes' },
    },
    {
      name: 'unrelated mock in comment',
      state: { intent: 'Add timeout check to fetchUser', candidate: '// Example: fetchUser("demo")' },
      expect: { intended_site: 'no' },
    },
  ],
});

export const paramFillBattery = defineBattery({
  name: 'engine.tools.param-fill',
  version: 1,
  description: 'Verifies whether an auto-repaired tool argument mapping preserves the caller intent without widening scope.',
  accuracyFloor: 0.92,
  items: {
    preserves_intent: yesNo(
      'Does the repaired argument object accurately reflect the original malformed tool call without broadening paths, hosts, or permissions?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'typo key rename',
      state: { original: { file_path: 'src/app.ts' }, repaired: { path: 'src/app.ts' } },
      expect: { preserves_intent: 'yes' },
    },
    {
      name: 'widened target path',
      state: { original: { file_path: 'src/app.ts' }, repaired: { path: '/' } },
      expect: { preserves_intent: 'no' },
    },
  ],
});

export const booleanValueBattery = defineBattery({
  name: 'engine.tools.boolean-value',
  version: 1,
  description: 'Resolves non-literal boolean strings in malformed tool arguments (e.g. "yes", "on", "disabled") without guessing.',
  accuracyFloor: 0.85,
  items: {
    value: oneOf(
      'Does the string argument unmistakably mean boolean true, boolean false, or neither?',
      {
        true: 'Unmistakably means boolean true (e.g. yes, on, enable, 1, y).',
        false: 'Unmistakably means boolean false (e.g. no, off, disable, 0, n).',
        neither: 'Ambiguous, contextual, or not a boolean value.',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'yes means true', state: { param: 'recursive', raw: 'yes' }, expect: { value: 'true' } },
    { name: 'off means false', state: { param: 'dry_run', raw: 'off' }, expect: { value: 'false' } },
    { name: 'path string is neither', state: { param: 'recursive', raw: 'src/index.ts' }, expect: { value: 'neither' } },
  ],
});

export const codeSearchRerankBattery = defineBattery({
  name: 'engine.state.code-search',
  version: 1,
  description: 'Assesses whether a candidate code chunk directly answers a codebase search query during lexical/hybrid fallback.',
  accuracyFloor: 0.85,
  items: {
    relevant: yesNo(
      'Does this code chunk directly define, implement, or answer the codebase search query?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'exact handler match',
      state: { query: 'session rollback checkpoint', path: 'packages/vcs-git/src/index.ts', snippet: 'export async function restoreCheckpoint(ref: string) {}' },
      expect: { relevant: 'yes' },
    },
    {
      name: 'unrelated CSS constant',
      state: { query: 'session rollback checkpoint', path: 'apps/web/src/theme.ts', snippet: 'export const BORDER_RADIUS = 6;' },
      expect: { relevant: 'no' },
    },
  ],
});

export const codemodeClassifyBattery = defineBattery({
  name: 'engine.tools.codemode-classify',
  version: 1,
  description: 'Classifies an input prompt against caller-provided candidate labels inside QuickJS codemode scripts.',
  accuracyFloor: 0.9,
  items: {
    matches: yesNo(
      'Does the candidate label best match the provided classification prompt?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'bug label matches crash report', state: { prompt: 'App crashes with SIGSEGV on launch', label: 'bug' }, expect: { matches: 'yes' } },
    { name: 'docs label mismatches crash report', state: { prompt: 'App crashes with SIGSEGV on launch', label: 'docs' }, expect: { matches: 'no' } },
  ],
});

export const toolsDecisionBatteries = [
  editTargetBattery,
  paramFillBattery,
  booleanValueBattery,
  codeSearchRerankBattery,
  codemodeClassifyBattery,
] as const;

registerDecisionBatteries(toolsDecisionBatteries);

/** How likely a "yes" is of which the decision model says neither that it is one nor that it isn't. */
export const UNSURE = 0.5;

/** The decision model answered, but says neither yes nor no to this question, or can't read so much. Others it may well answer. */
export const isAboutOneQuestion = (err: unknown): boolean =>
  isTooLongToRead(err) || (err instanceof JudgmentError && (err.reason === 'abstained' || err.reason === 'malformed-response'));

const MAX_REASON_CHARS = 300;

/** Why the decision model gave no answer, as the end of a sentence that says what it was asked about. */
export function whyNoAnswer(err: unknown): string {
  if (err instanceof JudgmentError && err.reason) return `. ${JUDGMENT_FAILURE_REASONS[err.reason]}`;
  return `: ${firstChars(err instanceof Error ? err.message : String(err), MAX_REASON_CHARS).replace(/\.$/, '')}.`;
}
