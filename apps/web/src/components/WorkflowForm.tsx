/** Making a workflow, and changing a saved one in its row. What is typed is kept until it is saved or thrown away. */
import { useMemo, useState } from 'react';
import { Pencil, Play, Plus, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { mayCall, type ProjectRecord } from '@goodvibes/contracts';
import { takenOut, useKeptForm, useSending } from '../lib/form-draft.ts';
import { FORMS } from '../lib/storage-keys.ts';
import type { OtherMachines } from '../lib/machines.ts';
import { keptIn } from '../lib/draft-copies.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { projectPlaces } from '../lib/form-project.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import {
  alsoLines,
  canFallBack,
  draftOf,
  isFilled,
  isPlaced,
  keptDraft,
  newDraft,
  stepsAtOnce,
  stepsOf,
  withNewStep,
  withoutPart,
  withoutStep,
  type DraftStep,
  type SavedWorkflow,
  type WorkflowDraft,
} from '../lib/workflow-draft.ts';
import { DeleteWorkflow } from './DeleteWorkflow.tsx';
import { MachineChoice, MachinesLine } from './MachineChoice.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ProjectSelect } from './ProjectSelect.tsx';
import { ProjectTag } from './ProjectTag.tsx';

const SMALL = { fontSize: 11 } as const;

interface WorkflowPart {
  readonly client: GoodVibesClient | null;
  readonly hostId: string;
  readonly machines: OtherMachines;
  readonly onSaved: () => Promise<void>;
  readonly onNotify: Notify;
}

const formOf = (saved?: Pick<SavedWorkflow, 'id'>): string => (saved ? `workflow:${saved.id}` : 'workflow');
const stepCount = (steps: { readonly length: number }): string => `${steps.length} step${steps.length === 1 ? '' : 's'}`;

export function WorkflowRow({ saved, projects, isStarting, isBusy, onStart, ...part }: WorkflowPart & {
  readonly saved: SavedWorkflow;
  readonly projects: readonly ProjectRecord[];
  readonly isStarting: boolean;
  readonly isBusy: boolean;
  readonly onStart: () => void;
}) {
  const [isEdited, setIsEdited] = usePlaceState(`workflow.edited.${saved.id}`, false);
  const [isBegun, setIsBegun] = useState(false);
  const [{ draft }] = useKeptForm(part.hostId, formOf(saved));
  const rights = useRights();
  const isEverythingHere = mayDoEverything(rights);
  const isOpen = isEverythingHere && (isEdited || draft !== undefined);
  return (
    <div data-row={saved.id} className="gv-dest-stack" style={{ gap: 6 }}>
      <div className="gv-row-between">
        <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <strong>{saved.name}</strong> <code>({saved.id})</code> · {stepCount(saved.steps)}
          <ProjectTag projects={projects} projectId={saved.projectId} otherwise="runs in the project you start it from" />
        </div>
        <div className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
          {mayCall(rights, 'workflows.start') && (
            <button type="button" className="gv-btn gv-btn-accent" disabled={isBusy} onClick={onStart}>
              <Play size={12} /> {isStarting ? 'Starting…' : 'Run'}
            </button>
          )}
          {isEverythingHere && !isOpen && (
            <button
              type="button"
              className="gv-icon-btn"
              aria-label={`Edit workflow ${saved.name}`}
              title="Edit"
              onClick={() => {
                setIsBegun(true);
                setIsEdited(true);
              }}
            >
              <Pencil size={13} />
            </button>
          )}
          {isEverythingHere && <DeleteWorkflow client={part.client} workflow={saved} onDeleted={part.onSaved} onNotify={part.onNotify} />}
        </div>
      </div>
      {isOpen && <WorkflowForm {...part} saved={saved} isBegun={isBegun} onClose={() => setIsEdited(false)} />}
    </div>
  );
}

/** Changes that were typed for workflows that somebody has deleted since. */
export function ChangesToDeleted({ workflows, ...part }: WorkflowPart & { readonly workflows: readonly SavedWorkflow[] }) {
  const { hostId } = part;
  const ids = useMemo(() => keptIn(`${FORMS}${hostId}:${formOf({ id: '' })}`).filter((id) => workflows.every((one) => one.id !== id)), [hostId, workflows]);
  return ids.map((id) => <ChangeToDeleted key={id} {...part} id={id} />);
}

function ChangeToDeleted({ id, ...part }: WorkflowPart & { readonly id: string }) {
  const [{ draft }] = useKeptForm(part.hostId, formOf({ id }));
  const saved = useMemo(() => keptDraft(draft)?.saved, [draft]);
  if (!saved) return null;
  return (
    <div className="gv-dest-stack" style={{ gap: 6 }}>
      <span>{`"${saved.name}" was deleted while you were changing it. If you save your changes, it is in the list again.`}</span>
      <WorkflowForm {...part} saved={saved} />
    </div>
  );
}

export function WorkflowForm({ client, hostId, machines, saved, workflows = [], projects = [], openProjectId, isBegun = false, onSaved, onClose, onNotify }: WorkflowPart & {
  /** The workflow that is changed, as it is now. */
  readonly saved?: SavedWorkflow | undefined;
  /** Those there are, for a new one. */
  readonly workflows?: readonly SavedWorkflow[];
  /** Where a new one can belong. It is the open one until something is typed. */
  readonly projects?: readonly ProjectRecord[];
  readonly openProjectId?: string | undefined;
  readonly isBegun?: boolean;
  readonly onClose?: () => void;
}) {
  const [{ draft: text }, type] = useKeptForm(hostId, formOf(saved));
  const [isSaving, send] = useSending(`${hostId}:${formOf(saved)}`, onNotify);
  const untouched = useMemo(() => (saved ? draftOf(saved) : newDraft()), [saved]);
  const draft = useMemo(() => keptDraft(text) ?? untouched, [text, untouched]);
  /** What is asked before something else than was opened is replaced. */
  const [question, setQuestion] = useState<string>();
  const { steps, projectId = openProjectId } = draft;

  const change = (next: (now: WorkflowDraft) => Partial<WorkflowDraft>): void => type((typed) => {
    const now = keptDraft(typed['draft']) ?? untouched;
    return { draft: JSON.stringify({ projectId: openProjectId, ...now, ...next(now) } satisfies WorkflowDraft) };
  });
  const updateStep = (key: number, patch: Partial<DraftStep>): void =>
    change((now) => ({ steps: now.steps.map((step) => (step.key === key ? { ...step, ...patch } : step)) }));

  const save = (isReplacing: boolean): void => {
    if (!client || text === undefined) return;
    let definition: SavedWorkflow;
    try {
      definition = { id: draft.id.trim(), name: draft.name.trim(), maxConcurrency: stepsAtOnce(draft), steps: stepsOf(draft) };
    } catch (err) {
      onNotify(errMsg(err), 'error');
      return;
    }
    const isOut = takenOut({ draft: text });
    void send(async () => {
      const now = await client.call<SavedWorkflow>('workflows.define', {
        ...definition,
        // Given as where it was made, a replaced one would keep its project, and the form names this one
        ...(saved || !projectId ? {} : isReplacing && projects.length > 1 ? { projectId } : { from: { projectId } }),
        ...(isReplacing ? { replace: true } : {}),
      });
      type((typed) => {
        const left = isOut(typed);
        const more = keptDraft(left['draft']);
        return more?.saved ? { draft: JSON.stringify({ ...more, saved: now }) } : left;
      });
      onClose?.();
      void onSaved();
      return `Saved "${definition.name}" (${stepCount(definition.steps)})`;
    });
  };
  const press = (): void => {
    if (saved) {
      const isChangedElsewhere = JSON.stringify(saved) !== JSON.stringify(draft.saved);
      if (isChangedElsewhere) setQuestion(`"${saved.name}" was changed somewhere else after you began. Replace it with what you have here?`);
      else save(true);
      return;
    }
    const taken = workflows.find(({ id }) => id === draft.id.trim());
    const elsewhere = taken?.projectId === projectId ? undefined : projects.find(({ id }) => id === taken?.projectId);
    if (taken) setQuestion(`There is a workflow with the short name "${taken.id}": "${taken.name}", ${stepCount(taken.steps)}${elsewhere ? `, in ${elsewhere.name}` : ''}. Replace it?`);
    else save(false);
  };

  return (
    <div className="gv-card" data-kept role="group" aria-label={saved ? `Changes to ${saved.name}` : 'New workflow'}>
      <div className="gv-row-between">
        <strong>{saved ? 'Changes' : 'New Workflow'}</strong>
        <button type="button" className="gv-btn" onClick={() => change((now) => ({ steps: withNewStep(now.steps) }))}>
          <Plus size={12} /> Add Step
        </button>
      </div>
      <div className="gv-row-wrap">
        {!saved && <input className="gv-input" style={{ flex: '1 1 230px', minWidth: 0 }} aria-label="Short name of the workflow" placeholder="Short name, such as release-check" value={draft.id} onChange={(e) => change(() => ({ id: e.target.value }))} />}
        <label className="gv-row gv-muted" style={{ fontSize: 12 }}>
          Steps at the same time
          <input className="gv-input" style={{ width: 64 }} type="number" min={1} max={16} value={draft.atOnce} onChange={(e) => change(() => ({ atOnce: e.target.value }))} />
        </label>
      </div>
      <input className="gv-input" autoFocus={isBegun} aria-label="Title of the workflow" placeholder="Title" value={draft.name} onChange={(e) => change(() => ({ name: e.target.value }))} />
      {steps.map((step, at) => (
        <StepFields
          key={step.key}
          step={step}
          at={at}
          steps={steps}
          machines={machines}
          onChange={(patch) => updateStep(step.key, patch)}
          onRemove={steps.length > 1 ? () => change((now) => ({ steps: withoutStep(now.steps, step.key) })) : undefined}
        />
      ))}
      <MachinesLine {...machines} />
      <ProjectSelect label="Project of the workflow" places={projectPlaces(projects, projectId)} value={saved ? '' : projectId ?? ''} onChange={(id) => change(() => ({ projectId: id }))} />
      <div className="gv-row-wrap">
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isSaving || text === undefined || !isFilled(draft) || steps.some((step) => alsoLines(step, steps).some(({ problem }) => problem))}
          onClick={press}
        >
          {!saved && <Plus size={13} />} {isSaving ? 'Saving…' : saved ? 'Save Changes' : 'Save Workflow'}
        </button>
        {saved && (
          <button
            type="button"
            className="gv-btn"
            onClick={() => {
              type(() => ({ draft: undefined }));
              onClose?.();
            }}
          >
            Cancel
          </button>
        )}
      </div>
      <ConfirmDialog
        open={question !== undefined}
        title="Replace Workflow"
        message={question ?? ''}
        confirmLabel="Replace"
        danger
        onCancel={() => setQuestion(undefined)}
        onConfirm={() => {
          setQuestion(undefined);
          save(true);
        }}
      />
    </div>
  );
}

function StepFields({ step, at, steps, machines: { machines }, onChange, onRemove }: {
  readonly step: DraftStep;
  readonly at: number;
  readonly steps: readonly DraftStep[];
  readonly machines: OtherMachines;
  readonly onChange: (patch: Partial<DraftStep>) => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const number = at + 1;
  const others = steps.filter(({ key, id }) => key !== step.key && id.trim() !== '');
  return (
    <div className="gv-card" style={{ padding: 10, gap: 6 }}>
      <div className="gv-row-between">
        <strong style={{ fontSize: 12 }}>Step {number}</strong>
        {onRemove && (
          <button type="button" className="gv-icon-btn" aria-label={`Remove step ${step.id || number}`} onClick={onRemove}>
            <Trash2 size={12} />
          </button>
        )}
      </div>
      <div className="gv-row-wrap">
        <input
          className="gv-input gv-mono"
          style={{ width: 100 }}
          aria-label={`Step ${number} ID`}
          placeholder={`step-${number}`}
          value={step.id}
          onChange={(e) => onChange({ id: e.target.value })}
        />
        <input
          className="gv-input"
          style={{ flex: '1 1 140px', minWidth: 0 }}
          aria-label={`Step ${number} name`}
          placeholder={`Step ${number} name`}
          value={step.name}
          onChange={(e) => onChange({ name: e.target.value })}
        />
        <select aria-label={`Step ${number} kind`} className="gv-select" value={step.kind} onChange={(e) => onChange({ kind: e.target.value as DraftStep['kind'] })}>
          <option value="prompt">The agent works on it</option>
          <option value="tool">A tool runs</option>
          <option value="approval">You decide</option>
        </select>
      </div>
      <textarea
        className="gv-input"
        rows={2}
        aria-label={`Step ${number} prompt`}
        placeholder={
          step.kind === 'approval'
            ? 'What you are asked before the workflow goes on'
            : step.kind === 'tool'
              ? 'What the step does'
              : 'What the agent should do'
        }
        value={step.prompt}
        onChange={(e) => onChange({ prompt: e.target.value })}
      />
      {step.kind === 'tool' && (
        <div className="gv-row-wrap">
          <input
            className="gv-input gv-mono"
            style={{ flex: '1 1 180px', minWidth: 0 }}
            aria-label={`Step ${number} tool name`}
            placeholder="Tool, such as exec"
            value={step.toolName}
            onChange={(e) => onChange({ toolName: e.target.value })}
          />
          <input
            className="gv-input gv-mono"
            style={{ flex: '1 1 260px', minWidth: 0 }}
            aria-label={`Step ${number} tool input JSON`}
            placeholder='Its input: {"cmd":"bun test"}'
            value={step.toolInputJson}
            onChange={(e) => onChange({ toolInputJson: e.target.value })}
          />
        </div>
      )}
      {step.kind === 'approval' && (
        <input
          className="gv-input"
          aria-label={`Step ${number} approval choices`}
          placeholder="Choices (optional): deploy, hold"
          value={step.choicesText}
          onChange={(e) => onChange({ choicesText: e.target.value })}
        />
      )}
      {others.length > 0 && (
        <div className="gv-row-wrap" style={{ gap: 6, ...SMALL }}>
          <span className="gv-muted">Starts after:</span>
          {others.map(({ key, id }) => (
            <label key={key} className="gv-row" style={{ gap: 3, cursor: 'pointer' }}>
              <input
                type="checkbox"
                aria-label={`Step ${number} depends on ${id.trim()}`}
                checked={step.after.includes(key)}
                onChange={(e) => onChange({ after: e.target.checked ? [...step.after, key] : step.after.filter((one) => one !== key) })}
              />
              <code>{id.trim()}</code>
            </label>
          ))}
        </div>
      )}
      {alsoLines(step, steps).map(({ part, text, problem }) => (
        <div key={part} className="gv-row-between" style={SMALL}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {text}
            {problem && <strong className="gv-text-danger"> {problem}</strong>}
          </span>
          <button type="button" className="gv-icon-btn" aria-label={`Remove from step ${number}: ${text}`} title="Remove" onClick={() => onChange({ also: withoutPart(step.also, part) })}>
            <Trash2 size={12} />
          </button>
        </div>
      ))}
      {(machines.length > 0 || isPlaced(step)) && (
        <div className="gv-row-wrap" style={{ gap: 6, ...SMALL }} data-testid={`workflow-step-placement-${number}`}>
          <MachineChoice label={`Machine of step ${number}`} machines={machines} value={step.nodeId} onChange={(nodeId) => onChange({ nodeId })} />
          <input
            className="gv-input"
            style={{ flex: '1 1 210px', minWidth: 0 }}
            aria-label={`What the machine of step ${number} needs`}
            placeholder="What it needs, such as gpu"
            value={step.needsText}
            onChange={(e) => onChange({ needsText: e.target.value })}
          />
          <select aria-label={`Where step ${number} runs`} className="gv-select" value={step.affinity} onChange={(e) => onChange({ affinity: e.target.value as DraftStep['affinity'] })}>
            <option value="">Runs here unless one is named</option>
            <option value="prefer-remote">Runs on another machine if it can</option>
            <option value="require-remote">Runs only on another machine</option>
            <option value="local">Runs here</option>
          </select>
          {canFallBack(step) && (
            <label className="gv-row" style={{ gap: 4, cursor: 'pointer' }}>
              <input
                type="checkbox"
                aria-label={`Step ${number} runs here if no such machine is free`}
                checked={step.mayRunHere}
                onChange={(e) => onChange({ mayRunHere: e.target.checked })}
              />
              <span>Runs here if no such machine is free</span>
            </label>
          )}
        </div>
      )}
    </div>
  );
}
