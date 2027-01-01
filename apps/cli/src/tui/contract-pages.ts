/** The pages above a work contract in the terminal app: its title and goal, its tasks, and the questions before it is cancelled or deleted. */
import {
  aboutDeletingTask,
  aboutEnding,
  contractChange,
  draftOfCriteria,
  isContractOver,
  isRefused,
  newIdempotencyKey,
  possibleBefore,
  TASK_NOT_CHANGED,
  TASK_STATES,
  titlesBefore,
  unchangeableReason,
  type ChangeableContract,
  type ContractAbout,
  type ContractTask,
} from '@goodvibes/client-runtime';
import type { AttemptSteps } from './attempt-screen.ts';
import type { ContractChangeScreen } from './contract-change.ts';
import { doneNotice, markFor } from './modals/notice.ts';
import { askFirst } from './page-components.ts';
import { PagesScreen, stillDoing, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionState } from './tui-state.ts';

interface TaskPage {
  readonly at: 'task' | 'state' | 'before' | 'delete-task';
  readonly id: string;
}
export type ContractPage = { readonly at: 'about' | 'tasks' | 'cancel' | 'delete' } | TaskPage;
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What the screen of the contract does for these pages. */
export interface ContractSteps extends Pick<AttemptSteps, 'leave' | 'reload' | 'tellAfterLeaving'> {
  /** The contract was deleted: closes what is open of it, and says so. */
  gone(text: string, mark: (text: string) => string): void;
}

export class ContractPages extends PagesScreen<ContractPage> {
  readonly name = 'Work Contract';
  /** What was typed and is not saved. */
  private typed: Partial<ContractAbout> = {};
  private acting: string | undefined;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** It keeps the contract and its tasks up to date. */
    readonly from: ContractChangeScreen,
    first: ContractPage,
    private readonly steps: ContractSteps,
  ) {
    super(tui, renderNow, first);
  }

  protected leave(): void {
    this.steps.leave();
  }

  /** The contract changes with `change`. Each page keeps the row that is selected. */
  update(change: () => void): void {
    this.keepingRows(change);
  }

  protected override isFilledIn({ at }: ContractPage): boolean {
    const { contract } = this.from;
    return at === 'about' && contract !== undefined && !this.aboutChange(contract).isEmpty;
  }

  protected view(page: ContractPage): View {
    const { contract } = this.from;
    if (!contract) return { title: '…', lines: [{ text: 'Loading…' }], rows: [] };
    switch (page.at) {
      case 'about': return this.aboutView(contract);
      case 'tasks': return this.tasksView(contract);
      case 'cancel': return this.cancelView(contract);
      case 'delete': return askFirst({
        title: `Delete ${contract.title}?`,
        about: aboutEnding(contract, 'delete'),
        label: 'Delete it',
        back: () => this.back(),
        act: () => this.deleteContract(contract),
      });
      default: return this.taskPage(contract, page);
    }
  }

  private aboutChange(contract: ChangeableContract): ReturnType<typeof contractChange> {
    const { title = contract.title, goal = contract.goal } = this.typed;
    return contractChange(contract, draftOfCriteria(contract), { title, goal });
  }

  private aboutView(contract: ChangeableContract): View {
    const reason = unchangeableReason(contract);
    if (reason) return { title: 'Title and Goal', lines: [{ text: reason }], rows: [] };
    const { title = contract.title, goal = contract.goal } = this.typed;
    const { isEmpty, problem } = this.aboutChange(contract);
    return {
      title: 'Title and Goal',
      lines: [{ text: 'Saving gives the contract new rounds. Attempts at work go on with what they were told.' }],
      rows: [
        this.field({ id: 'title', label: 'Title', value: title }, (text) => { this.typed = { ...this.typed, title: text }; }),
        this.field({ id: 'goal', label: 'What is to be reached', value: goal, isLong: true }, (text) => { this.typed = { ...this.typed, goal: text }; }),
        {
          id: 'save',
          label: 'Save',
          detail: problem ?? (isEmpty ? 'Nothing is changed.' : undefined),
          isMuted: isEmpty || problem !== undefined,
          run: () => { if (!isEmpty && !problem) this.saveAbout(contract); },
        },
      ],
    };
  }

  private tasksView(contract: ChangeableContract): View {
    const { tasks } = this.from;
    const isOver = isContractOver(contract);
    return {
      title: `Tasks of ${contract.title}`,
      lines: [{ text: tasks.length === 0 ? 'It has no tasks.' : 'Every attempt is told the tasks. How far each of them is, you say yourself.' }],
      rows: [
        ...tasks.map((task): Row => {
          const after = titlesBefore(tasks, task);
          return {
            id: task.id,
            label: task.title,
            right: task.status,
            ...(after ? { detail: `after ${after}` } : {}),
            ...(isOver ? {} : { run: () => this.open({ at: 'task', id: task.id }) }),
          };
        }),
        ...(isOver ? [] : [{ id: 'new', label: 'New task', run: () => this.typeNewTask() }]),
      ],
    };
  }

  private typeNewTask(): void {
    this.edit({
      label: 'New task',
      before: '',
      enter: 'add',
      save: (_, text) => {
        this.screen.editor = undefined;
        if (text.trim()) this.add(text.trim());
      },
    });
  }

  private taskPage(contract: ChangeableContract, { at, id }: TaskPage): View {
    const { tasks } = this.from;
    const task = tasks.find((one) => one.id === id);
    if (!task) return { title: 'Task', lines: [{ text: 'This task was deleted.', isWarning: true }], rows: [] };
    if (isContractOver(contract)) return { title: task.title, lines: [{ text: unchangeableReason(contract) ?? '' }], rows: [] };
    switch (at) {
      case 'task': return this.taskView(task);
      case 'state': return {
        title: `How far is ${task.title}?`,
        lines: [],
        rows: TASK_STATES.map((status): Row => ({
          id: status, label: status, ...(status === task.status ? { right: 'now' } : {}), run: () => this.change(task, { status }, () => this.back()),
        })),
      };
      case 'before': return this.beforeView(task);
      case 'delete-task': return askFirst({
        title: `Delete ${task.title}?`, about: aboutDeletingTask(tasks, task), label: 'Delete it', back: () => this.back(), act: () => this.deleteTask(task),
      });
    }
  }

  private taskView(task: ContractTask): View {
    const { id, title, status } = task;
    const { tasks } = this.from;
    return {
      title,
      lines: [],
      rows: [
        this.field({ id: 'title', label: 'Title', value: title }, (text) => { if (text) this.change(task, { title: text }); }),
        { id: 'state', label: 'State', right: status, run: () => this.open({ at: 'state', id }, Math.max(0, TASK_STATES.findIndex((state) => state === status))) },
        ...(possibleBefore(tasks, task).length > 0
          ? [{ id: 'before', label: 'Comes after', detail: titlesBefore(tasks, task) || 'nothing', run: () => this.open({ at: 'before', id }) }]
          : []),
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-task', id }) },
      ],
    };
  }

  private beforeView(task: ContractTask): View {
    const { title, dependsOn } = task;
    const possible = possibleBefore(this.from.tasks, task);
    return {
      title: `Tasks before ${title}`,
      lines: possible.length === 0 ? [{ text: 'There is no other task it could come after.' }] : [],
      rows: possible.map(({ id, title: label }): Row => {
        const isBefore = dependsOn.includes(id);
        return {
          id,
          label,
          ...(isBefore ? { right: 'done first' } : {}),
          run: () => this.change(task, { dependsOn: isBefore ? dependsOn.filter((one) => one !== id) : [...dependsOn, id] }),
        };
      }),
    };
  }

  private cancelView(contract: ChangeableContract): View {
    const title = `Cancel ${contract.title}?`;
    if (isContractOver(contract)) return { title, lines: [{ text: unchangeableReason(contract) ?? '' }], rows: [] };
    return askFirst({ title, about: aboutEnding(contract, 'cancel'), label: 'Cancel it', back: () => this.back(), act: () => this.cancel(contract) });
  }

  /** Says it here, or where the person is by then. */
  private tell(text: string, mark: (said: string) => string): void {
    if (this.isOver()) this.steps.tellAfterLeaving(text, mark);
    else this.say(mark(text));
  }

  /** Does one thing after the other and says what came of it. `ended` runs before that, when its page is still open. */
  private act(doing: string, work: () => Promise<string | undefined>, ended?: () => void): void {
    const openAgain = this.openAgain();
    if (this.acting !== undefined) {
      openAgain();
      this.say(this.acting === doing ? `${doing}…` : stillDoing(this.acting));
      return;
    }
    this.acting = doing;
    const { page } = this;
    const spendAgain = this.tui.onePress.spend();
    this.say(`${doing}…`);
    void work().finally(() => {
      this.acting = undefined;
      spendAgain();
    }).then((said) => {
      if (said === undefined) return;
      if (!this.isOver() && this.page === page) ended?.();
      this.tell(said, doneNotice);
    }, (err: unknown) => {
      // Reading it again finds that it is gone, and leads back to the list
      if (isRefused(err, 'CONTRACT_NOT_FOUND') && !this.isOver()) this.steps.reload();
      else {
        openAgain();
        this.tell(messageOf(err), markFor(err));
      }
    });
  }

  private saveAbout(contract: ChangeableContract): void {
    const { instruction, title, goal } = this.aboutChange(contract);
    this.act('Saving', async () => {
      await this.client.call('contracts.amend', { contractId: contract.id, instruction, title, goal }, { idempotencyKey: newIdempotencyKey() });
      this.typed = {};
      return 'Changed the contract. It has new rounds.';
    }, () => this.back());
  }

  private cancel({ id, title }: ChangeableContract): void {
    this.act('Cancelling', async () => {
      const { updated } = await this.client.call<{ updated: boolean }>(
        'contracts.updateStatus', { contractId: id, status: 'cancelled' }, { idempotencyKey: newIdempotencyKey() },
      );
      return updated ? `Cancelled "${title}"` : `"${title}" was over already.`;
    }, () => this.back());
  }

  private deleteContract({ id, title }: ChangeableContract): void {
    this.act('Deleting', async () => {
      await this.client.call('contracts.delete', { contractId: id }, { idempotencyKey: newIdempotencyKey() });
      this.steps.gone(`Deleted "${title}"`, doneNotice);
      return undefined;
    });
  }

  private add(title: string): void {
    this.act('Adding it', async () => {
      await this.client.call('contracts.tasks.add', { contractId: this.from.contractId, title }, { idempotencyKey: newIdempotencyKey() });
      return `Added "${title}"`;
    });
  }

  private change({ id }: ContractTask, change: Partial<Pick<ContractTask, 'title' | 'dependsOn' | 'status'>>, ended?: () => void): void {
    this.act('Saving', async () => {
      const { updated } = await this.client.call<{ updated: boolean }>('contracts.tasks.update', { taskId: id, ...change }, { idempotencyKey: newIdempotencyKey() });
      if (!updated) throw new Error(TASK_NOT_CHANGED);
      return 'Saved';
    }, ended);
  }

  private deleteTask({ id, title }: ContractTask): void {
    this.act('Deleting', async () => {
      const { deleted } = await this.client.call<{ deleted: boolean }>('contracts.tasks.delete', { taskId: id }, { idempotencyKey: newIdempotencyKey() });
      if (!deleted) throw new Error(TASK_NOT_CHANGED);
      return `Deleted "${title}"`;
    }, () => this.back(2));
  }
}
