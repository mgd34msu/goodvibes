/** The question before a workflow is deleted, as a page of the terminal app that is opened from their list. */
import { aboutDeletingWorkflow, type WorkflowUse } from '@goodvibes/contracts';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import { doneNotice, failure } from './modals/notice.ts';
import type { ResourceInspectorItem } from './modals.ts';
import { PagesScreen, type View } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

export class WorkflowScreen extends PagesScreen<{ readonly at: 'delete' }> {
  readonly name = 'Workflows';

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** Where Esc leads back to. */
    readonly list: InspectorModal,
    private readonly workflow: ResourceInspectorItem,
    private readonly use: WorkflowUse,
  ) {
    super(tui, renderNow, { at: 'delete' });
  }

  /** The list or this page is still open. */
  private readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  protected leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  protected view(): View<unknown> {
    const { id, label } = this.workflow;
    return {
      title: `Delete ${label}?`,
      lines: aboutDeletingWorkflow(this.use).map((text) => ({ text })),
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        {
          id: 'delete',
          label: 'Delete',
          isDanger: true,
          decides: true,
          run: () => this.attempt(async () => {
            await this.call('workflows.delete', { id });
            this.leave(doneNotice(`Deleted "${label}"`));
            if (await reloadList(this.tui, this.list, this.isShown)) this.renderNow();
          }),
        },
      ],
    };
  }
}

/** Asks what still needs it, and then whether it may go. */
export function askToDeleteWorkflow(tui: TuiSessionState, { renderNow }: Pick<TuiSessionActions, 'renderNow'>, list: InspectorModal, workflow: ResourceInspectorItem): void {
  const { client, hostGen } = tui;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === list;
  client.call<WorkflowUse>('workflows.usedBy', { id: workflow.id }).then(
    (use) => { if (isShown()) new WorkflowScreen(tui, renderNow, list, workflow, use).show(); },
    (err: unknown) => {
      if (!isShown()) return;
      list.statusNotice = failure(err, `"${workflow.label}" could not be deleted`);
      renderNow();
    },
  );
}
