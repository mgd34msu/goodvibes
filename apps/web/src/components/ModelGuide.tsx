/** What can answer, to choose from while nothing is set up that does. */
import { useState } from 'react';
import { findLocalModel, GUIDE_TITLE, guideText, programsToUse, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { DriverId, DriverStatusRecord } from '@goodvibes/contracts';

/** As wide as the messages and the box they are written in. */
const COLUMN = { width: '100%', maxWidth: 'var(--reading-width)' } as const;

/** The parts of the provider settings that the guide opens. */
export type GuideRow = 'openai-codex' | 'keys' | 'local';

export default function ModelGuide({ client, programs, isKept, onSendNow, onUse, onSetUp, onProblem }: {
  readonly client: GoodVibesClient | null;
  readonly programs: readonly DriverStatusRecord[];
  /** A message was written already, which goes out once something can answer it. */
  readonly isKept: boolean;
  /** Something can answer by now, and the message still stands here. */
  readonly onSendNow?: (() => void) | undefined;
  readonly onUse: (program: DriverId) => void;
  /** Missing for an app that may not change the settings. */
  readonly onSetUp?: ((row: GuideRow) => void) | undefined;
  readonly onProblem: (err: unknown) => void;
}) {
  const [isLooking, setIsLooking] = useState(false);
  const takeLocal = async (): Promise<void> => {
    if (!client || !onSetUp) return;
    setIsLooking(true);
    try {
      if (!await findLocalModel((method, params) => client.call(method, params))) onSetUp('local');
    } catch (err) {
      onProblem(err);
    } finally {
      setIsLooking(false);
    }
  };
  if (onSendNow) {
    return (
      <div className="gv-card" role="status" style={{ ...COLUMN, margin: '0 auto' }}>
        <div className="gv-row-between">
          <span>Something can answer now.</span>
          <button type="button" className="gv-btn gv-btn-accent" onClick={onSendNow}>Send the Message</button>
        </div>
      </div>
    );
  }
  return (
    <div className="gv-card" role="status" style={{ ...COLUMN, margin: isKept ? '0 auto' : '14px auto 0' }}>
      <strong>{GUIDE_TITLE}</strong>
      <span className="gv-muted">{guideText({ isKept, mayChange: onSetUp !== undefined })}</span>
      <div className="gv-row-wrap">
        {programsToUse(programs).map(({ id, label }) => <button key={id} type="button" className="gv-btn" onClick={() => onUse(id)}>{label}</button>)}
        {onSetUp && (
          <>
            <button type="button" className="gv-btn" onClick={() => onSetUp('openai-codex')}>Sign In with ChatGPT</button>
            <button type="button" className="gv-btn" onClick={() => onSetUp('keys')}>Enter an API Key</button>
            <button type="button" className="gv-btn" disabled={isLooking} onClick={() => void takeLocal()}>{isLooking ? 'Looking for One…' : 'Use a Local Model'}</button>
          </>
        )}
      </div>
    </div>
  );
}
