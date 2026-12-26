import type { FleetNodeRecord } from '@goodvibes/contracts';

/** What an agent at work is. */
export const AGENT_WORDS: Readonly<Record<FleetNodeRecord['kind'], string>> = {
  session: 'chat',
  subagent: 'subagent',
  'external-harness': 'outside program',
  'background-service': 'background service',
};

const STATE_WORDS: Readonly<Partial<Record<string, string>>> = {
  error: 'failed',
  suspended: 'paused',
  waiting_approval: 'waits for you',
};

/** The state of a chat or an agent as a person says it. */
export const stateWords = (state: string): string => STATE_WORDS[state] ?? state;
