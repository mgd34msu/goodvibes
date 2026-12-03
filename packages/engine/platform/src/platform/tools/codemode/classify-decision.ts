import { defineSelector, STAKES_BANDS } from '@goodvibes/judgment';

/**
 * Registered Jev selector decision backing `models.classify(prompt, labels)` inside
 * the sandboxed TypeScript codemode tool.
 */
export const codemodeClassify = defineSelector({
  name: 'engine.tools.codemode-classify',
  version: 1,
  description: 'Classifies a prompt or snippet from a codemode script into one of the caller-supplied labels, or none when no label fits.',
  accuracyFloor: 0.9,
  instructions: 'Read the classification prompt and choose the single best-fitting label from the provided candidates. Choose none if none of the labels accurately fit or the input is ambiguous. Selecting a label grants no permission and runs no action.',
  fitInstructions: 'Does this candidate label accurately classify the prompt according to its full meaning, not just superficial keyword overlap?',
  band: STAKES_BANDS.low.confidence,
  fitBand: STAKES_BANDS.low.yesNo,
  fixtures: [
    {
      name: 'classifies a bug report accurately',
      context: { prompt: 'Stack trace: TypeError cannot read property id of undefined in session-tree.ts line 42' },
      candidates: [
        { id: '0', content: { label: 'bug' } },
        { id: '1', content: { label: 'feature-request' } },
        { id: '2', content: { label: 'documentation' } },
      ],
      expect: '0',
    },
    {
      name: 'classifies a documentation update accurately',
      context: { prompt: 'Clarify the CLI flag examples in docs/headless-run.md for JSON streaming output' },
      candidates: [
        { id: '0', content: { label: 'bug' } },
        { id: '1', content: { label: 'feature-request' } },
        { id: '2', content: { label: 'documentation' } },
      ],
      expect: '2',
    },
    {
      name: 'returns none when no label applies',
      context: { prompt: 'Recipe for sourdough bread with 75 percent hydration and overnight cold proof' },
      candidates: [
        { id: '0', content: { label: 'typescript-error' } },
        { id: '1', content: { label: 'database-migration' } },
      ],
      expect: 'none',
    },
  ],
});
