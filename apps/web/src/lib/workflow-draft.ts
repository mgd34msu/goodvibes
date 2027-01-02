/** What is typed into the form of a workflow, from a saved one and back. */
import { formatElapsed } from '@goodvibes/client-runtime';

export interface SavedStep {
  readonly id: string;
  readonly name: string;
  readonly kind?: 'prompt' | 'tool' | 'approval';
  readonly prompt: string;
  readonly toolName?: string;
  readonly toolInput?: Readonly<Record<string, unknown>>;
  readonly choices?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly when?: { readonly stepId: string; readonly op: 'equals' | 'contains' | 'matches' | 'truthy' | 'failed'; readonly value?: string };
  readonly onDependencyFailure?: 'skip' | 'run' | 'fail';
  readonly retry?: { readonly maxAttempts: number };
  readonly files?: readonly string[];
  readonly timeoutMs?: number;
  readonly placement?: {
    readonly nodeId?: string;
    readonly requiredCapabilities?: readonly string[];
    readonly affinity?: 'prefer-remote' | 'require-remote' | 'local';
    readonly fallbackLocal?: boolean;
  };
}

export interface SavedWorkflow {
  readonly id: string;
  readonly name: string;
  readonly projectId?: string;
  readonly maxConcurrency?: number;
  readonly steps: readonly SavedStep[];
}

/** What a step can have that the form has no field for. */
type Also = Pick<SavedStep, 'onDependencyFailure' | 'retry' | 'files' | 'timeoutMs'> & {
  /** The step its condition looks at, by its key. */
  readonly when?: Omit<NonNullable<SavedStep['when']>, 'stepId'> & { readonly key: number };
};

export interface DraftStep {
  /** Stays when its short name is changed, so that the others still find it. */
  readonly key: number;
  readonly id: string;
  readonly name: string;
  readonly kind: NonNullable<SavedStep['kind']>;
  readonly prompt: string;
  readonly toolName: string;
  readonly toolInputJson: string;
  readonly choicesText: string;
  /** The keys of the steps it starts after. */
  readonly after: readonly number[];
  readonly nodeId: string;
  readonly needsText: string;
  readonly affinity: '' | NonNullable<NonNullable<SavedStep['placement']>['affinity']>;
  readonly mayRunHere: boolean;
  readonly also: Also;
  /** As it was saved: what isn't changed is given back as it is there. */
  readonly saved?: SavedStep | undefined;
}

export interface WorkflowDraft {
  readonly id: string;
  readonly name: string;
  readonly atOnce: string;
  readonly steps: readonly DraftStep[];
  /** Where a new one belongs: the project that was open when it was begun, or the one chosen for it. */
  readonly projectId?: string | undefined;
  /** The saved workflow it is a change of. */
  readonly saved?: SavedWorkflow | undefined;
}

const listText = (items: readonly string[] = []): string => items.join(', ');
const inputText = (input: SavedStep['toolInput']): string => (input ? JSON.stringify(input) : '');

/** One more step, called by the first number that is free. */
export function withNewStep(steps: readonly DraftStep[]): readonly DraftStep[] {
  const names = new Set(steps.map(({ id }) => id.trim()));
  let number = 1;
  while (names.has(`step-${number}`)) number += 1;
  return [...steps, {
    key: Math.max(0, ...steps.map(({ key }) => key)) + 1,
    id: `step-${number}`,
    name: '',
    kind: 'prompt',
    prompt: '',
    toolName: '',
    toolInputJson: '',
    choicesText: '',
    after: [],
    nodeId: '',
    needsText: '',
    affinity: '',
    mayRunHere: true,
    also: {},
  }];
}

export const withoutStep = (steps: readonly DraftStep[], key: number): readonly DraftStep[] =>
  steps.filter((step) => step.key !== key).map((step) => ({ ...step, after: step.after.filter((one) => one !== key) }));

export const newDraft = (): WorkflowDraft => ({ id: '', name: '', atOnce: '4', steps: withNewStep([]) });

export function draftOf(saved: SavedWorkflow): WorkflowDraft {
  const keys = new Map(saved.steps.map(({ id }, at) => [id, at + 1]));
  return {
    id: saved.id,
    name: saved.name,
    atOnce: String(saved.maxConcurrency ?? 4),
    saved,
    steps: saved.steps.map((step, at): DraftStep => {
      const { when, onDependencyFailure, retry, files, timeoutMs, placement = {} } = step;
      return {
        key: at + 1,
        id: step.id,
        name: step.name,
        kind: step.kind ?? 'prompt',
        prompt: step.prompt,
        toolName: step.toolName ?? '',
        toolInputJson: inputText(step.toolInput),
        choicesText: listText(step.choices),
        after: (step.dependsOn ?? []).flatMap((id) => keys.get(id) ?? []),
        nodeId: placement.nodeId ?? '',
        needsText: listText(placement.requiredCapabilities),
        affinity: placement.affinity ?? '',
        mayRunHere: placement.fallbackLocal ?? true,
        also: {
          ...(when ? { when: { key: keys.get(when.stepId) ?? 0, op: when.op, ...(when.value === undefined ? {} : { value: when.value }) } } : {}),
          ...(onDependencyFailure ? { onDependencyFailure } : {}),
          ...(retry ? { retry } : {}),
          ...(files ? { files } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        saved: step,
      };
    }),
  };
}

/** Whether a step may run here instead of on another machine: not when it always runs here, or never does. */
export function canFallBack({ affinity, nodeId, needsText }: DraftStep): boolean {
  if (affinity) return affinity === 'prefer-remote';
  return nodeId !== '' || needsText.trim() !== '';
}

export const isPlaced = (step: DraftStep): boolean => step.affinity !== '' || step.nodeId !== '' || step.needsText.trim() !== '';

export const isFilled = ({ id, name, steps }: WorkflowDraft): boolean => id.trim() !== '' && name.trim() !== ''
  && steps.every((step) => step.id.trim() && step.name.trim() && step.prompt.trim() && (step.kind !== 'tool' || step.toolName.trim()));

/** What the browser has kept of a form. Nothing when it can't be read any more. */
export function keptDraft(text: string | undefined): WorkflowDraft | undefined {
  try {
    const draft = JSON.parse(text ?? 'null') as WorkflowDraft | null;
    return draft?.steps ? draft : undefined;
  } catch {
    return undefined;
  }
}

export interface AlsoLine {
  readonly part: keyof Also;
  readonly text: string;
  /** Why the workflow can't be saved with it. */
  readonly problem?: string;
}

export const withoutPart = (also: Also, part: keyof Also): Also => Object.fromEntries(Object.entries(also).filter(([name]) => name !== part)) as Also;

/** What a step has besides what is in its fields. */
export function alsoLines({ also: { when, onDependencyFailure, retry, files, timeoutMs } }: DraftStep, steps: readonly DraftStep[]): readonly AlsoLine[] {
  const lines: AlsoLine[] = [];
  if (when) {
    const step = steps.find(({ key }) => key === when.key);
    const result = `Runs only if the result of ${step ? `"${step.name.trim() || step.id.trim()}"` : 'a step that is no longer here'}`;
    lines.push({
      part: 'when',
      text: when.op === 'failed' ? `Runs only if ${step ? `"${step.name.trim() || step.id.trim()}"` : 'a step that is no longer here'} has failed`
        : when.op === 'truthy' ? `${result} is not empty, "false" or "0"`
          : `${result} ${when.op === 'equals' ? 'is' : when.op === 'contains' ? 'contains' : 'fits the pattern'} "${when.value ?? ''}"`,
      ...(step ? {} : { problem: 'Remove this condition, or cancel the change.' }),
    });
  }
  if (onDependencyFailure === 'run') lines.push({ part: 'onDependencyFailure', text: 'Runs also when a step before it has failed' });
  if (onDependencyFailure === 'fail') lines.push({ part: 'onDependencyFailure', text: 'Counts as failed when a step before it has failed' });
  if (retry) lines.push({ part: 'retry', text: `Is tried up to ${retry.maxAttempts} times` });
  if (files?.length) lines.push({ part: 'files', text: `Waits for earlier steps that write ${listText(files)}` });
  if (timeoutMs !== undefined) lines.push({ part: 'timeoutMs', text: `Is ended after ${formatElapsed(timeoutMs)}` });
  return lines;
}

const toolInputOf = ({ id, toolInputJson, saved }: DraftStep): SavedStep['toolInput'] => {
  if (toolInputJson.trim() === '') return undefined;
  if (saved?.toolInput && toolInputJson === inputText(saved.toolInput)) return saved.toolInput;
  let input: unknown;
  try {
    input = JSON.parse(toolInputJson);
  } catch {
    throw new Error(`What the tool of step "${id}" gets is not valid JSON`);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`What the tool of step "${id}" gets has to be a JSON object`);
  return input as Record<string, unknown>;
};

/** A comma ends an item, but not inside one that was saved with it, such as "yes, now". */
function itemsOf(text: string, saved: readonly string[] = []): readonly string[] {
  if (text === listText(saved)) return saved;
  const parts = text.split(',');
  const withComma = saved.filter((item) => item.includes(',')).sort((a, b) => b.length - a.length);
  const items: string[] = [];
  for (let at = 0, next = 0; at < parts.length; at = next) {
    next = at + 1;
    let item = parts[at]!.trim();
    for (const whole of withComma) {
      const end = at + whole.split(',').length;
      if (parts.slice(at, end).join(',').trim() !== whole) continue;
      item = whole;
      next = end;
      break;
    }
    if (item) items.push(item);
  }
  return items;
}

function placementOf(step: DraftStep): SavedStep['placement'] {
  const { nodeId, needsText, affinity, mayRunHere } = step;
  const saved = step.saved?.placement;
  if (nodeId === (saved?.nodeId ?? '') && needsText === listText(saved?.requiredCapabilities)
    && affinity === (saved?.affinity ?? '') && mayRunHere === (saved?.fallbackLocal ?? true)) return saved;
  if (!isPlaced(step)) return undefined;
  const needs = itemsOf(needsText, saved?.requiredCapabilities);
  return {
    ...(nodeId ? { nodeId } : {}),
    ...(needs.length > 0 ? { requiredCapabilities: needs } : {}),
    ...(affinity ? { affinity } : {}),
    ...(canFallBack(step) && !mayRunHere ? { fallbackLocal: false } : {}),
  };
}

/** As `stepsOf`, for how many of them may run at the same time. */
export function stepsAtOnce({ atOnce }: WorkflowDraft): number {
  const count = Number(atOnce);
  if (!Number.isInteger(count) || count < 1 || count > 16) throw new Error('From 1 to 16 steps can run at the same time');
  return count;
}

/** The steps as the service takes them. Throws what to tell the person when something in them can't be. */
export function stepsOf({ steps }: WorkflowDraft): readonly SavedStep[] {
  const names = new Map(steps.map(({ key, id }) => [key, id.trim()]));
  return steps.map((step): SavedStep => {
    const { kind } = step;
    const { when, ...also } = step.also;
    const toolInput = kind === 'tool' ? toolInputOf(step) : undefined;
    const choices = kind === 'approval' ? itemsOf(step.choicesText, step.saved?.choices) : [];
    const dependsOn = step.after.flatMap((key) => names.get(key) ?? []);
    const watched = when && names.get(when.key);
    const placement = placementOf(step);
    return {
      id: step.id.trim(),
      name: step.name.trim(),
      kind,
      prompt: step.prompt.trim(),
      ...(kind === 'tool' ? { toolName: step.toolName.trim() } : {}),
      ...(toolInput ? { toolInput } : {}),
      ...(choices.length > 0 ? { choices } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(when && watched !== undefined ? { when: { stepId: watched, op: when.op, ...(when.value === undefined ? {} : { value: when.value }) } } : {}),
      ...also,
      ...(placement ? { placement } : {}),
    };
  });
}
