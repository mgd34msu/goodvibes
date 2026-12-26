import { memo, useState } from 'react';
import { deletedPaths } from '@goodvibes/client-runtime';
import type { ApprovalRecord } from '@goodvibes/contracts';

/** All paths of a deletion that takes more than its summary names. */
export const DeletedPaths = memo(function DeletedPaths({ deletes }: Pick<ApprovalRecord, 'deletes'>) {
  const [isOpen, setOpen] = useState(false);
  const deleted = deletedPaths({ deletes });
  return deleted === undefined ? null : (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{deleted.title}</summary>
      {isOpen && <pre className="gv-code" tabIndex={0} aria-label={deleted.title} style={{ maxHeight: '40vh', overflowY: 'auto' }}>{deleted.lines.join('\n')}</pre>}
    </details>
  );
});
