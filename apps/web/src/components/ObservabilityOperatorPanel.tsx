/** What GoodVibes measures: the time of replies and tools, and how the decision model does. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { MEASUREMENT_WORDS, MEASURING_MODULE, type SendingStatus } from '@goodvibes/client-runtime/measurements';
import type { SessionRecord } from '@goodvibes/contracts';
import { useSwitchings } from '../lib/use-changes.ts';
import { useReadings } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { DecisionChecks } from './DecisionChecks.tsx';
import { MeasurementsSent } from './MeasurementsSent.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { RecordedSteps } from './RecordedSteps.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { ManualUsageForm } from './ManualUsageForm.tsx';

export function ObservabilityOperatorPanel({ client, connected, sessions, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly sessions: readonly SessionRecord[];
  readonly onNotify: Notify;
}) {
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { readings, read } = useReadings(client);
  const [sending, setSending] = useState<SendingStatus>();
  /** Counts up when measuring is switched on: then everything is read again. */
  const [turn, setTurn] = useState(0);
  const isOff = readings['sending']?.isOff === true;

  const readSending = (): void => void read('sending', 'observe.otlp.status', {}, setSending);
  const switchings = useSwitchings();
  useEffect(() => {
    if (connected) readSending();
  }, [client, connected, turn, switchings]);
  useOnChange([client], () => setSending(undefined));
  // What waits is sent by itself, and the program that takes it can go away or come back at any time.
  const isSending = sending?.enabled === true;
  useEffect(() => {
    if (!isSending || !connected) return undefined;
    const timer = setInterval(readSending, 5_000);
    return () => clearInterval(timer);
  }, [client, connected, isSending]);

  const all = { client, isConnected: connected, call: callWithStepUp, onNotify };
  return (
    <div key={turn} className="gv-dest-stack" data-testid="observability-operator-panel">
      {isOff && (
        <ModuleOffNotice client={client} call={callWithStepUp} moduleId={MEASURING_MODULE} onOn={() => setTurn(turn + 1)} onError={tellError}>
          {MEASUREMENT_WORDS.isOff}
        </ModuleOffNotice>
      )}
      <RecordedSteps client={client} isConnected={connected} sessions={sessions} />
      <DecisionChecks {...all} />
      {!isOff && <LoadStatusLine reading={readings['sending']} what="The settings for sending" onLoad={readSending} />}
      {!isOff && sending && <MeasurementsSent {...all} status={sending} onStatus={setSending} />}
      {!isOff && <ManualUsageForm {...all} sessions={sessions} />}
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
