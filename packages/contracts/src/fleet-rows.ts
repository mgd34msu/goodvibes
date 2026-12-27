/** Which rows of the fleet are listed as agents. Without zod, so the web app's first load stays small. */
import type { FleetNodeRecord } from './core-records.ts';

type Row = Pick<FleetNodeRecord, 'id' | 'sessionId' | 'status'>;

/** Whether an agent works, or goes on once it is answered or resumed. */
export const isAtWork = ({ status }: Pick<FleetNodeRecord, 'status'>): boolean => status === 'running' || status === 'waiting';

/** The row of an agent that works in a chat of its own. */
export const agentRowId = (sessionId: string): string => `sub_${sessionId}`;

/**
 * One row for each agent. Every chat has a row too: beside the row of the agent that works in it, it would be the same
 * agent once more, and while nothing goes on in it, it is no agent at work.
 */
export function agentRows<T extends Row>(nodes: readonly T[]): readonly T[] {
  const ids = new Set(nodes.map(({ id }) => id));
  return nodes.filter((node) => node.sessionId === undefined || node.id !== `session:${node.sessionId}`
    || (isAtWork(node) && !ids.has(agentRowId(node.sessionId))));
}
