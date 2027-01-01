/** The steps of a workflow run with what each of them wrote. */
import { useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { stateWords, type GoodVibesClient } from '@goodvibes/client-runtime';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { ExpandableText } from './ExpandableText.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** So much of a step stands there before the rest is asked for. */
const STEP_CHARS = 1_000;

export interface WorkflowRunStep {
  readonly stepId: string;
  readonly status: string;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  /** The other machine it runs on, or why it runs here although it was meant for one. */
  readonly where?: string | undefined;
  /** The chat it works in, on whatever machine that is. */
  readonly sessionId?: string | undefined;
}

export interface ChatsOfSteps {
  /** The chats of this service. The one of a step can have been deleted, or be on another machine. */
  readonly chats: ReadonlyArray<{ readonly id: string }>;
  readonly onOpenChat: (sessionId: string) => void;
}

export function WorkflowRunSteps({ client, isConnected, chats, onOpenChat, runId, changes, nameOf }: ChatsOfSteps & {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly runId: string;
  /** Another one whenever a run went on. */
  readonly changes: string;
  readonly nameOf: (stepId: string) => string;
}) {
  const [steps, setSteps] = useState<readonly WorkflowRunStep[]>();
  const { readings, read } = useReadings(client);
  const load = (why: WhyRead): void => {
    void read<{ readonly results?: readonly WorkflowRunStep[] }>('steps', 'workflows.runDetail', { runId }, ({ results = [] }) => setSteps(results), why);
  };
  useReadingByItself(client, isConnected, changes, load);

  return (
    <>
      <LoadStatusLine reading={readings['steps']} what="The steps" onLoad={() => load({ isByPerson: true })} />
      {steps?.map(({ stepId, status, output, error, where, sessionId }) => {
        const wrote = [error, output].filter((part) => part?.trim()).join('\n\n');
        const chat = sessionId === undefined ? undefined : chats.find(({ id }) => id === sessionId);
        return (
          <div key={stepId}>
            <div className="gv-row-between">
              <strong>{nameOf(stepId)}</strong>
              <span className={`gv-pill ${status === 'failed' || status === 'waiting_approval' ? 'gv-pill-warn' : ''}`}>{stateWords(status)}</span>
            </div>
            {where && <div className="gv-muted">{where}</div>}
            {wrote && (
              <div tabIndex={0} style={{ maxHeight: 240, overflowY: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                <ExpandableText id={`step ${runId} ${stepId}`} text={wrote} chars={STEP_CHARS} />
              </div>
            )}
            {chat && (
              <button type="button" className="gv-btn" style={{ marginTop: 4 }} aria-label={`Open Chat of ${nameOf(stepId)}`} onClick={() => onOpenChat(chat.id)}>
                <MessageSquare size={12} /> Open Chat
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
