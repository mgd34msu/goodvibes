/** The control that deletes a workflow. The question before says what goes with it and what still needs it. */
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { aboutDeletingWorkflow, type WorkflowUse } from '@goodvibes/contracts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ConfirmDialog } from './Overlays.tsx';

export function DeleteWorkflow({ client, workflow: { id, name }, onDeleted, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly workflow: { readonly id: string; readonly name: string };
  readonly onDeleted: () => Promise<void>;
  readonly onNotify: Notify;
}) {
  const [use, setUse] = useState<WorkflowUse>();
  const close = (): void => setUse(undefined);
  const { run } = useClientCalls(client, onNotify, close);
  return (
    <>
      <button type="button" className="gv-icon-btn" aria-label={`Delete workflow ${name}`} title="Delete" onClick={() => void run((c) => c.call<WorkflowUse>('workflows.usedBy', { id }), setUse)}>
        <Trash2 size={13} />
      </button>
      <ConfirmDialog
        open={use !== undefined}
        title="Delete Workflow"
        message={[`Delete "${name}"?`, ...(use ? aboutDeletingWorkflow(use) : [])].join(' ')}
        confirmLabel="Delete"
        danger
        onCancel={close}
        onConfirm={() => {
          close();
          void run((c) => c.call('workflows.delete', { id }), async () => {
            await onDeleted();
            onNotify(`Deleted "${name}"`, 'success');
          });
        }}
      />
    </>
  );
}
