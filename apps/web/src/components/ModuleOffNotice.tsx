/** Stands in the place of something whose module is switched off, with the way to switch it on. */
import { useState, type ReactNode } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { WithFullRights } from '../lib/rights.ts';

export function ModuleOffNotice({ client, call, moduleId, onOn, onError, children }: {
  readonly client: GoodVibesClient | null;
  readonly call: ProgramRpcCall;
  readonly moduleId: string;
  readonly onOn: () => void;
  readonly onError: (err: unknown) => void;
  readonly children: ReactNode;
}) {
  const [isBusy, setBusy] = useState(false);
  return (
    <div className="gv-card">
      <div className="gv-row-wrap">
        <span style={{ flex: 1, minWidth: 200 }}>{children}</span>
        <WithFullRights>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={isBusy || !client}
            onClick={() => {
              setBusy(true);
              call('modules.setEnabled', { moduleId, enabled: true }).then(onOn, onError).finally(() => setBusy(false));
            }}
          >
            Switch on
          </button>
        </WithFullRights>
      </div>
    </div>
  );
}
