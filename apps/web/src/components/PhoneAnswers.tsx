/** What the agent asks of this device: whether it may, and what is only sent with a press because the passkey is needed for it. */
import { useEffect, useState } from 'react';
import { askedOfDevice, type PhoneNodeExecutor, type UnsentPhoneAnswer } from '../lib/phone-node.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** What the agent would get, as the person can check it. */
function Contents({ capability, result }: UnsentPhoneAnswer) {
  if (!result.ok) return <span>Would be sent: that it didn&apos;t work. {result.error}</span>;
  const output = result.output;
  if (typeof output === 'string') {
    return output === '' ? <span>Would be sent: that nothing was copied.</span> : (
      <>
        <span>Would be sent:</span>
        <pre className="gv-code" style={{ margin: 0, maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{output}</pre>
      </>
    );
  }
  const {
    latitude, longitude, accuracy, imageDataUrl, captureUnavailableReason,
  }: Readonly<Record<string, unknown>> = output && typeof output === 'object' ? { ...output } : {};
  if (typeof latitude === 'number' && typeof longitude === 'number') {
    const within = typeof accuracy === 'number' ? `, within ${Math.round(accuracy)} m` : '';
    return <span>Would be sent: {latitude.toFixed(5)}, {longitude.toFixed(5)}{within}.</span>;
  }
  if (typeof imageDataUrl === 'string') {
    return (
      <>
        <span>Would be sent:</span>
        <img src={imageDataUrl} alt="The picture for the agent" style={{ maxWidth: '100%', maxHeight: 200, objectFit: 'contain' }} />
      </>
    );
  }
  if (typeof captureUnavailableReason === 'string') return <span>Would be sent: that there is no picture. {captureUnavailableReason}</span>;
  if (capability === 'notify') return <span>Would be sent: that it was shown.</span>;
  return <span>Would be sent: {result.error ?? 'that it was done.'}</span>;
}

export function PhoneAnswers({ client, executor, onNotify }: {
  readonly client: GoodVibesClient;
  readonly executor: PhoneNodeExecutor;
  readonly onNotify: Notify;
}) {
  const [questions, setQuestions] = useState(() => executor.getQuestions());
  const [answers, setAnswers] = useState(() => executor.getUnsentAnswers());
  const [sending, setSending] = useState<string>();
  useEffect(() => {
    const show = (): void => {
      setQuestions(executor.getQuestions());
      setAnswers(executor.getUnsentAnswers());
    };
    show();
    return executor.subscribe(show);
  }, [executor]);
  useEffect(() => {
    const next = Math.min(...answers.map(({ expiresAtMs }) => expiresAtMs ?? Infinity));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => executor.forgetOverdueAnswers(), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [answers, executor]);

  const send = async (workId: string): Promise<void> => {
    setSending(workId);
    try {
      await executor.sendAnswer(client, workId);
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    } finally {
      setSending(undefined);
    }
  };

  return (
    <>
      {questions.map(({ workId, capability, notification }) => (
        <div key={workId} className="gv-toast info gv-phone-answer" role="group" aria-label={askedOfDevice(capability)}>
          <strong>{askedOfDevice(capability)}</strong>
          {notification !== undefined && <span>{notification}</span>}
          <span className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => executor.decide(workId, true)}>Allow</button>
            <button type="button" className="gv-btn" onClick={() => executor.decide(workId, false)}>Don&apos;t allow</button>
          </span>
        </div>
      ))}
      {answers.map((answer) => (
        <div key={answer.workId} className="gv-toast info gv-phone-answer" role="group" aria-label={askedOfDevice(answer.capability)}>
          <strong>{askedOfDevice(answer.capability)}</strong>
          <Contents {...answer} />
          <span className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={sending !== undefined} onClick={() => void send(answer.workId)}>Send</button>
            <button type="button" className="gv-btn" disabled={sending === answer.workId} onClick={() => void executor.dropAnswer(client, answer.workId)}>Don&apos;t send</button>
          </span>
        </div>
      ))}
    </>
  );
}
