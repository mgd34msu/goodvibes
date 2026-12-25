import { expect, test } from 'bun:test';
import { usagePeriod, type UsageHistory } from '@goodvibes/contracts/usage';
import { joinUsage, usageView, type UsageMachineState } from './usage-history.ts';

const REQUEST = usagePeriod('7d', Date.UTC(2026, 0, 20, 12), 'UTC');
const [MONDAY, TUESDAY] = [REQUEST.from, REQUEST.from + 86_400_000];

/** A machine on which Codex answered so many requests on each day, from records in `source`, and GoodVibes itself one. */
function machine(id: string, source: string, readAt: number, unreadFiles: number, days: ReadonlyMap<number, number>): UsageMachineState {
  const history: UsageHistory = {
    ...REQUEST,
    mark: id,
    isPeriodRead: true,
    programs: [{ program: 'codex', name: 'Codex', status: 'read', readAt, unreadFiles, unreadLines: 0, folders: ['/records'] }],
    rows: [
      ...[...days].map(([at, requests]) => ({ program: 'codex', source, at, model: 'gpt-6', speed: 'standard' as const, requests })),
      { program: 'native', at: MONDAY, model: 'gpt-6', speed: 'standard', requests: 1 },
    ],
    counts: [{ program: 'codex', source, conversations: 2 }, { program: 'native', conversations: 1 }],
    projects: [],
    conversations: [],
    leftOutModels: [],
  };
  return { id, name: id, status: 'done', history };
}

test('machines that read the same records are counted once, from the newest whole reading, and the others fill its gaps', () => {
  const states = [
    machine('incomplete', 'shared', 300, 1, new Map([[MONDAY, 7], [TUESDAY, 9]])),
    machine('older', 'shared', 100, 0, new Map([[MONDAY, 4], [TUESDAY, 5]])),
    machine('newest', 'shared', 200, 0, new Map([[MONDAY, 6]])),
    machine('elsewhere', 'its own', 100, 0, new Map([[MONDAY, 10]])),
  ];
  const usage = joinUsage(states, REQUEST)!;
  const { programs } = usageView(usage, 'tokens', new Set());
  expect(new Map(programs.map(({ program, figures, conversations }) => [program, [figures.requests, conversations]]))).toEqual(new Map([
    ['codex', [6 + 5 + 10, 4]],
    ['native', [4, 4]],
  ]));
  expect(usage.countedOnce).toEqual(['codex']);
});
