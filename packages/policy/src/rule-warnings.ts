/**
 * What a person has to know of a rule they wrote: that it never counts, or only at High, and why. A rule can name what is
 * checked each time by itself, such as `rm -rf` or a folder with keys in it.
 */

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { RiskClass } from '@goodvibes/contracts';
import { rest } from '@goodvibes/sandbox';
import { isSafeRememberedCommandPrefix, SHELL_METACHAR_RE } from './command-expansion.ts';
import { PolicyGate } from './policy-gate.ts';
import type { PolicyDecision, PolicyRequest, RememberedRule } from './policy-types.ts';

interface Known {
  readonly riskClass: RiskClass | undefined;
  readonly remark: Promise<string | undefined>;
}

const known = new WeakMap<RememberedRule, Known>();

/** What to name with programs that do different things, depending on the word behind them. */
const EXAMPLES: ReadonlyMap<string, string> = new Map([
  ['git', 'git status'], ['docker', 'docker ps'], ['podman', 'podman ps'], ['nerdctl', 'nerdctl ps'], ['finch', 'finch ps'],
  ['kubectl', 'kubectl get'], ['oc', 'oc get'], ['npm', 'npm test'], ['pnpm', 'pnpm test'], ['yarn', 'yarn test'], ['cargo', 'cargo test'], ['go', 'go test'],
]);

function whyPrefixIsTooWide(prefix: string): string | undefined {
  if (isSafeRememberedCommandPrefix(prefix)) return undefined;
  if (SHELL_METACHAR_RE.test(prefix) || /['"]/.test(prefix)) {
    return 'a command with quotation marks or signs such as $, ; or > in it is checked each time';
  }
  const [program = '', second] = prefix.split(/\s+/);
  const example = EXAMPLES.get(program);
  if (example !== undefined && (second === undefined || second.startsWith('-'))) return `"${program}" alone says too little. Name what it does, such as "${example}"`;
  if (second?.startsWith('-') && isSafeRememberedCommandPrefix(program)) return `it ends with an option. Take "${program}" alone, or name what comes after it`;
  return 'such commands can do too much, so each one is checked by itself';
}

/** What to add to the path of a rule for something it is about: nothing for a file, a name for a folder, and either where nothing is there yet. */
function usesOf(path: string): readonly string[] {
  try {
    const found = statSync(path, { throwIfNoEntry: false });
    if (found) return [found.isDirectory() ? '/x' : ''];
  } catch {
    // It can't be looked at
  }
  return ['', '/x'];
}

/** Why each use is checked below High. The reasons on a card name one file or command, so they don't fit here. */
function onlyAtHigh({ reachesProduct }: PolicyDecision, isAboutCommands: boolean): string {
  const each = isAboutCommands ? 'each command' : 'each use';
  const why = reachesProduct ? "it can change GoodVibes' own files"
    : isAboutCommands ? 'it can do a lot of harm or use a file with passwords or keys'
    : 'such files hold passwords or keys, or run by themselves later';
  return `It counts only at High. Below that, ${each} is checked by itself, because ${why}.`;
}

async function findOut(rule: RememberedRule, riskClass: RiskClass | undefined): Promise<string | undefined> {
  const { toolName, commandPrefix, pathPrefix, workspaceRoot } = rule;
  const never = (why: string): string => `It never counts: ${why}.`;
  const prefix = commandPrefix?.trim();
  const isAllowed = rule.action === 'allow';
  // What refuses looks for a command in the input of tools from a plugin or an MCP server as well.
  if (prefix && riskClass !== undefined && riskClass !== 'exec' && (isAllowed || riskClass !== 'admin')) {
    return never(`the words of a command count only for tools such as exec, not for ${toolName}`);
  }
  if (!isAllowed) return undefined;
  if (!prefix && riskClass === 'exec') return never('for commands, a rule has to say with which words they start');
  if (riskClass === 'network' || riskClass === 'admin') return never(`what ${toolName} may do doesn't depend on a folder`);
  const tooWide = prefix && whyPrefixIsTooWide(prefix);
  if (tooWide) return never(tooWide);
  // What a program of your own does stands in its file, which can change.
  if (prefix && /^\S*\//.test(prefix)) return undefined;

  // The rest is found out with the check itself, for a command also with something behind it.
  const requests = (prefix ? ['', ' x'] : usesOf(pathPrefix ?? '')).map((more): PolicyRequest => {
    const path = pathPrefix && `${pathPrefix}${prefix ? '/x' : more}`;
    const command = prefix && `${prefix}${more}${path ? ` ${path}` : ''}`;
    return {
      sessionId: 'rule',
      toolName: toolName === '*' ? 'any' : toolName,
      riskClass: riskClass ?? (prefix ? 'exec' : 'write'),
      workspaceRoot: workspaceRoot ?? homedir(),
      summary: command || path || toolName,
      ...(command ? { command, rawInput: { command } } : { targetPaths: [path ?? ''], rawInput: { path } }),
      mode: 'ask',
      turnInputParty: { party: 'owner' },
    };
  });
  const gate = new PolicyGate({ jev: { evaluate: () => Promise.resolve({ verdict: 'ask', reason: '' }) } });
  // A folder such as `src/[slug]` can be gone since the rule was saved.
  if (!gate.remember({ scope: rule.scope, toolName, action: 'allow', commandPrefix, pathPrefix, sessionId: 'rule', ...(workspaceRoot === undefined ? {} : { workspaceRoot }) })) return undefined;
  const check = async (level: Partial<PolicyRequest>): Promise<PolicyDecision[]> => {
    await rest();
    return Promise.all(requests.map((request) => gate.evaluate({ ...request, ...level })));
  };
  const atLow = await check({});
  const last = atLow.findLast(({ action }) => action !== 'allow');
  if (!last || (prefix && atLow.some(({ action }) => action === 'allow'))) return undefined;
  if (last.action === 'deny') return never('such commands are never run, at any level');
  const atHigh = await check({ mode: 'jev-decides', autonomyLevel: 'high' });
  // At High, what only reads is allowed without the rule as well.
  if (atHigh.some(({ action, decidedBy }) => action === 'allow' && decidedBy === 'memory')) return onlyAtHigh(last, prefix !== undefined);
  return rule.scope === 'workspace' ? never('it leads out of the project, so it has to count everywhere') : undefined;
}

/**
 * Says of a rule that it never counts, or only at High, and why. Nothing for one that does, or of which that isn't known.
 * `riskClass` is that of its tool, where there is one with that name.
 */
export function remarkOnRule(rule: RememberedRule, riskClass: RiskClass | undefined): Promise<string | undefined> {
  // What a person keeps on a card is written down so that it counts, and a tool that is allowed as a whole always is.
  if (rule.covers !== undefined || rule.matchKey !== undefined || (!rule.commandPrefix && !rule.pathPrefix)) return Promise.resolve(undefined);
  let found = known.get(rule);
  if (found?.riskClass !== riskClass || found === undefined) {
    found = { riskClass, remark: findOut(rule, riskClass) };
    known.set(rule, found);
  }
  return found.remark;
}
