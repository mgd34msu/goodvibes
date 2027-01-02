import { existsSync } from 'node:fs';
import type { ContractEngine } from './engine.ts';
import type { ContractAttemptSessions, OpenAttempt } from './types.ts';

const STOPPED = 'Stopped by a restart of GoodVibes.';

/** Whether an attempt whose session a restart interrupted goes on there. */
export const canGoOn = ({ goesOn, worktreePath }: OpenAttempt): boolean => goesOn && (worktreePath === undefined || existsSync(worktreePath));

/**
 * Attempts that were at work when the daemon stopped go on; one that can't says that it stopped. An attempt that had
 * finished, but was not judged any more, is judged now.
 */
export async function pickUpAttempts(
  engine: ContractEngine,
  sessions: ContractAttemptSessions,
  isActive: () => boolean,
): Promise<void> {
  engine.stopAttemptsOfBackup(sessions.isPaused);
  // Listed right away: what is launched while the daemon starts is none of these.
  const open = engine.listOpenAttempts();
  if (open.length === 0) return;
  await sessions.ready();
  await Promise.all(open.map(async (attempt) => {
    if (!isActive() || engine.getAttempt(attempt.id)?.verificationStatus !== 'pending') return;
    try {
      await pickUp(engine, sessions, attempt);
    } catch (err) {
      if (isActive()) engine.stopAttempt(attempt.id, `${STOPPED} ${err instanceof Error ? err.message : String(err)}`);
    }
  }));
}

async function pickUp(engine: ContractEngine, sessions: ContractAttemptSessions, attempt: OpenAttempt): Promise<void> {
  const { sessionId } = attempt;
  const session = sessionId === undefined ? undefined : sessions.state(sessionId);
  if (session?.at === 'work') return;
  const isAnswered = engine.getAttempt(attempt.id)?.answer !== undefined;
  // It had ended and was checked again when GoodVibes stopped, as the contract was changed after that. Its chat can have been deleted.
  const wasCheckedAgain = session?.at === 'end'
    ? isAnswered && session.status === 'completed' && engine.listAmendments(attempt.contractId, 1).some(({ createdAt }) => createdAt > session.endedAt)
    : isAnswered && session?.at === 'gone';
  if (wasCheckedAgain) {
    await engine.checkAgain([attempt.id]);
    return;
  }
  if (sessionId !== undefined && session?.at === 'end') {
    await engine.onPostTurn({ sessionId, status: session.status, content: session.content });
    return;
  }
  if (sessionId !== undefined && session?.at === 'interrupted' && canGoOn(attempt)) {
    const refusal = sessions.goOn(sessionId);
    if (refusal !== undefined) engine.stopAttempt(attempt.id, refusal);
    return;
  }
  engine.stopAttempt(attempt.id, STOPPED);
}
