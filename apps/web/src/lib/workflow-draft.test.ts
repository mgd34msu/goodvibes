import { expect, test } from 'bun:test';
import { draftOf, stepsOf, withNewStep, withoutStep, type SavedStep, type SavedWorkflow } from './workflow-draft.ts';

const steps: readonly SavedStep[] = [
  { id: 'step-1', name: 'Check', kind: 'prompt', prompt: 'Look', files: ['a.ts'], retry: { maxAttempts: 3 }, timeoutMs: 60_000 },
  { id: 'step-2', name: 'Ask', kind: 'approval', prompt: 'Go on?', choices: ['yes, now', 'no'], dependsOn: ['step-1'] },
  {
    id: 'step-3', name: 'Ship', kind: 'tool', prompt: 'Ships it', toolName: 'exec', toolInput: { cmd: 'ship' }, dependsOn: ['step-1', 'step-2'],
    when: { stepId: 'step-1', op: 'contains', value: 'ok' }, onDependencyFailure: 'fail', placement: { affinity: 'require-remote', fallbackLocal: true },
  },
];
const saved: SavedWorkflow = { id: 'release', name: 'Release', steps };

test('a saved workflow keeps what the form does not show, and its steps find each other under new names', () => {
  const draft = draftOf(saved);
  expect(stepsOf(draft)).toEqual(steps);

  // On the way to its new name the first step has that of the second for a moment.
  const renamed = ['step-2', 'step-2b'].reduce((now, id) => ({ ...now, steps: now.steps.map((step) => (step.key === 1 ? { ...step, id } : step)) }), draft);
  const [, ask, ship] = stepsOf(renamed);
  expect(ask?.dependsOn).toEqual(['step-2b']);
  expect(ship?.dependsOn).toEqual(['step-2b', 'step-2']);
  expect(ship?.when?.stepId).toBe('step-2b');

  expect(withNewStep(withoutStep(draft.steps, 2)).map(({ id }) => id)).toEqual(['step-1', 'step-3', 'step-2']);
});
