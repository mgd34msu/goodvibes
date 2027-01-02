/** The service itself: its version, how its last starts and updates went, what was not delivered, and keeping it awake. */
import { useEffect, useState } from 'react';
import { Server } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { WithFullRights } from '../lib/rights.ts';
import { isUpToDate, useReadings } from '../lib/use-readings.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { GoodVibesUpdate } from './GoodVibesUpdate.tsx';
import { OutboxList } from './OutboxList.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { PowerControls } from './PowerControls.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface Starts {
  readonly failedStartTimestamps: readonly number[];
  readonly rejectedVersion?: string | undefined;
  readonly receipts: ReadonlyArray<{ readonly at: number; readonly message: string }>;
}

const SMALL = { fontSize: 12 } as const;

const at = (time: number): string => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

export function DaemonOpsPanel({ client, connected, listChanges, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly listChanges: ClientRuntimeState['listChanges'];
  readonly onNotify: Notify;
}) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const { readings, read } = useReadings(client);
  const [starts, setStarts] = useState<Starts>();
  const readStarts = (): void => void read('starts', 'daemon.boot.status', {}, setStarts);

  useEffect(() => {
    if (connected) readStarts();
  }, [client, connected]);
  useOnChange([client], () => setStarts(undefined));

  const receipts = [...starts?.receipts ?? []].reverse();
  const failed = starts?.failedStartTimestamps.length ?? 0;
  return (
    <div className="gv-dest-stack" data-testid="daemon-ops-panel">
      <div className="gv-card gv-dest-stack" style={{ gap: 6 }}>
        <strong className="gv-row"><Server size={14} /> GoodVibes on this computer</strong>
        <GoodVibesUpdate client={client} connected={connected} callWithStepUp={callWithStepUp} onNotify={onNotify} />
        <LoadStatusLine reading={readings['starts']} what="The last starts and updates" onLoad={readStarts} />
        {failed > 0 && <div className="gv-banner-warn" style={SMALL}>It crashed {failed === 1 ? 'once' : `${failed} times`} right after a start.</div>}
        {starts?.rejectedVersion && (
          <div className="gv-muted" style={SMALL}>Version {starts.rejectedVersion} did not run here and is not installed again by itself.</div>
        )}
        {isUpToDate(readings['starts']) && receipts.length === 0 && <div className="gv-muted" style={SMALL}>No updates and no trouble at the start so far.</div>}
        {receipts.length > 0 && (
          <div className="gv-long-list" style={{ maxHeight: 220, gap: 4, ...SMALL }}>
            {receipts.map((receipt, index) => (
              <div key={`${receipt.at} ${index}`}><span className="gv-muted">{at(receipt.at)}:</span> {receipt.message}</div>
            ))}
          </div>
        )}
      </div>
      <WithFullRights>
        <OutboxList list="failed" changes={listChanges?.undelivered} client={client} call={callWithStepUp} isConnected={connected} onNotify={onNotify} />
      </WithFullRights>
      <PowerControls client={client} call={callWithStepUp} isConnected={connected} changes={listChanges?.power} onNotify={onNotify} />
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
