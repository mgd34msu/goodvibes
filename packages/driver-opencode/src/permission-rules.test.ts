import { describe, expect, test } from 'bun:test';
import type { AutonomyLevel } from '@goodvibes/contracts';
import { buildOpenCodePermissionRules } from './session-controls.ts';
import { openCodeV2Rules } from './v2.ts';

type Rule = readonly [action: string, resource: string, effect: string];

/** OpenCode's way to judge a request, in both versions: the last rule that fits counts. */
function judge(rules: readonly Rule[], action: string, resource: string): string {
  const fits = (value: string, pattern: string): boolean =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(value);
  return rules.findLast((rule) => fits(action, rule[0]) && fits(resource, rule[1]))?.[2] ?? 'ask';
}

/** Reading, editing in the folder, reaching another folder, and running a command. */
const judgeAll = (rules: readonly Rule[], shell: string): string => [
  judge(rules, 'read', 'a.ts'),
  judge(rules, 'edit', 'a.ts'),
  judge(rules, 'external_directory', '/etc/*'),
  judge(rules, shell, 'git push'),
].join(' ');

describe('what a level lets OpenCode do', () => {
  test.each([
    ['off', 'allow deny ask ask', 'allow deny ask deny'],
    ['low', 'allow ask ask ask', 'allow deny ask deny'],
    ['medium', 'allow allow ask ask', 'allow allow ask deny'],
    ['high', 'allow ask ask ask', 'allow deny ask deny'],
    ['max', 'allow allow allow allow', 'allow allow allow allow'],
    ['channel', 'ask deny deny deny', 'deny deny deny deny'],
  ])('%s', (level, session, helper) => {
    const isChannel = level === 'channel';
    const policy = buildOpenCodePermissionRules({
      sessionId: 's',
      cwd: '/tmp/ws',
      autonomyLevel: isChannel ? 'max' : level as AutonomyLevel,
      ...(isChannel ? { turnInputParty: { party: 'other' } as const } : {}),
    }, {});
    const byDefault: Rule[] = [['*', '*', 'allow'], ['external_directory', '*', 'ask']];
    const first = policy.permission.map(({ permission, pattern, action }): Rule => [permission, pattern, action]);
    const second = openCodeV2Rules(policy).map(({ action, resource, effect }): Rule => [action, resource, effect]);
    expect(judgeAll([...byDefault, ...first], 'bash')).toBe(session);
    // A helper of OpenCode 1 gets only the denials of its session, and the rules for other folders.
    const handedOn = first.filter(([action, , effect]) => effect === 'deny' || action === 'external_directory');
    expect(judgeAll([...byDefault, ...handedOn], 'bash')).toBe(helper);
    expect(judgeAll([...byDefault, ...second], 'shell')).toBe(session);
  });
});
