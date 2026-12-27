/** The tasks of a contract: how far each of them is, what it is called, what it comes after, and deleting it. */
import { useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { aboutDeletingTask, possibleBefore, TASK_STATES, titlesBefore, type ContractTask } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { ConfirmDialog } from './Overlays.tsx';

export type TaskChange = Partial<Pick<ContractTask, 'title' | 'dependsOn' | 'status'>>;

interface TasksProps {
  readonly tasks: readonly ContractTask[];
  /** The contract is over, so they are only shown. */
  readonly isOver: boolean;
  /** Whether it was changed. */
  readonly onChange: (task: ContractTask, change: TaskChange) => Promise<boolean>;
  readonly onDelete: (task: ContractTask) => Promise<void>;
}

interface TaskDraft extends Pick<ContractTask, 'title' | 'dependsOn'> {
  /** As it was when the change began: what is changed elsewhere in the meantime stays. */
  readonly before: ContractTask;
}

function changeOf({ before, title, dependsOn }: TaskDraft): TaskChange {
  const isSame = dependsOn.length === before.dependsOn.length && dependsOn.every((id) => before.dependsOn.includes(id));
  return { ...(title.trim() === before.title ? {} : { title: title.trim() }), ...(isSame ? {} : { dependsOn }) };
}

function TaskForm({ task, tasks, draft, onDraft, onSave }: {
  readonly task: ContractTask;
  readonly tasks: readonly ContractTask[];
  readonly draft: TaskDraft;
  /** Undefined ends it. */
  readonly onDraft: (draft: TaskDraft | undefined) => void;
  readonly onSave: (change: TaskChange) => Promise<boolean>;
}) {
  const [isSaving, setIsSaving] = useState(false);
  const possible = possibleBefore(tasks, task);
  return (
    <form
      className="gv-dest-stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (isSaving || !draft.title.trim()) return;
        setIsSaving(true);
        void onSave(changeOf(draft)).then((isSaved) => {
          setIsSaving(false);
          if (isSaved) onDraft(undefined);
        });
      }}
    >
      <input
        className="gv-input"
        aria-label={`Title of the task ${task.title}`}
        autoFocus
        disabled={isSaving}
        value={draft.title}
        onChange={(e) => onDraft({ ...draft, title: e.target.value })}
      />
      {possible.length > 0 && (
        <div className="gv-row-wrap" role="group" aria-label="Tasks that have to be done first">
          <span className="gv-muted">After:</span>
          {possible.map(({ id, title }) => (
            <label key={id} className="gv-check-label">
              <input
                type="checkbox"
                disabled={isSaving}
                checked={draft.dependsOn.includes(id)}
                onChange={(e) => onDraft({ ...draft, dependsOn: e.target.checked ? [...draft.dependsOn, id] : draft.dependsOn.filter((one) => one !== id) })}
              />
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{title}</span>
            </label>
          ))}
        </div>
      )}
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || !draft.title.trim()}>{isSaving ? 'Saving…' : 'Save'}</button>
        <button type="button" className="gv-btn" disabled={isSaving} onClick={() => onDraft(undefined)}>Cancel</button>
      </div>
    </form>
  );
}

function TaskRow({ task, tasks, isOver, onChange, onAskDelete }: Omit<TasksProps, 'onDelete'> & {
  readonly task: ContractTask;
  readonly onAskDelete: () => void;
}) {
  const { id, title, dependsOn } = task;
  const [draft, setDraft] = usePlaceState<TaskDraft | undefined>(`typed.contracts.task ${id}`, undefined);
  /** The state that was chosen, until the service has it. */
  const [chosen, setChosen] = useState<string>();
  const after = titlesBefore(tasks, task);
  if (draft && !isOver) {
    return <TaskForm task={task} tasks={tasks} draft={draft} onDraft={setDraft} onSave={(change) => onChange(task, change)} />;
  }
  return (
    <div className="gv-row-between" data-row={id}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <strong>{title}</strong>
        {after && <span className="gv-muted" style={{ fontSize: 11 }}> · after {after}</span>}
      </span>
      {isOver ? <span className="gv-pill">{task.status}</span> : (
        <div className="gv-row">
          <select
            className="gv-select"
            aria-label={`State of the task ${title}`}
            value={chosen ?? task.status}
            onChange={(e) => {
              const status = e.target.value;
              setChosen(status);
              void onChange(task, { status }).finally(() => setChosen((now) => (now === status ? undefined : now)));
            }}
          >
            {TASK_STATES.map((state) => <option key={state} value={state}>{state}</option>)}
          </select>
          <button type="button" className="gv-icon-btn" aria-label={`Change the task ${title}`} title="Change" onClick={() => setDraft({ before: task, title, dependsOn })}><Pencil size={13} /></button>
          <button type="button" className="gv-icon-btn" aria-label={`Delete the task ${title}`} title="Delete" onClick={onAskDelete}><Trash2 size={13} /></button>
        </div>
      )}
    </div>
  );
}

export function ContractTasks({ tasks, isOver, onChange, onDelete }: TasksProps) {
  const [leaving, setLeaving] = useState<ContractTask>();
  return (
    <>
      {tasks.map((task) => (
        <TaskRow key={task.id} task={task} tasks={tasks} isOver={isOver} onChange={onChange} onAskDelete={() => setLeaving(task)} />
      ))}
      <ConfirmDialog
        open={leaving !== undefined}
        danger
        title="Delete Task"
        message={leaving ? aboutDeletingTask(tasks, leaving) : ''}
        confirmLabel="Delete Task"
        onCancel={() => setLeaving(undefined)}
        onConfirm={() => {
          setLeaving(undefined);
          if (leaving) void onDelete(leaving);
        }}
      />
    </>
  );
}
