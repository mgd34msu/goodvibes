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
  if (sessionId !== undefined && session?.at === 'end') {
    // After an amendment a finished attempt is open again until someone judges it by the new criteria.
    const amended = engine.listAmendments(attempt.contractId, 1).some((a) => a.createdAt > session.endedAt);
    if (!amended) await engine.onPostTurn({ sessionId, status: session.status, content: session.content });
    return;
  }
  if (sessionId !== undefined && session?.at === 'interrupted' && canGoOn(attempt)) {
    const refusal = sessions.goOn(sessionId);
    if (refusal !== undefined) engine.stopAttempt(attempt.id, refusal);
    return;
  }
  engine.stopAttempt(attempt.id, STOPPED);
}
