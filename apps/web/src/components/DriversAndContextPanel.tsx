/** What the settings of the programs have below them: the context windows of the models and the ACP agents. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { Notify } from '../lib/use-client-calls.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { AcpAgentsPanel } from './AcpAgentsPanel.tsx';
import { ContextWindows } from './ContextWindows.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface DriversAndContextPanelProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify: Notify;
}

export function DriversAndContextPanel({ client, connected, onNotify }: DriversAndContextPanelProps) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  return (
    <div className="gv-dest-stack" data-testid="drivers-and-context-panel">
      <ContextWindows client={client} call={callWithStepUp} isConnected={connected} onNotify={onNotify} />
      <AcpAgentsPanel client={client} call={callWithStepUp} connected={connected} onNotify={onNotify} />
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
