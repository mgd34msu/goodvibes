/**
 * What `delegate` and `delegate_wait` tell the model, and what people see of it: the id of the agent and how it ended are
 * for the model, which has nothing else to go by. The conversation keeps the text of the model.
 */
import { failureInWords, WAIT_IS_OVER, worksInCopy } from '@goodvibes/contracts';
import type { DelegateToolResponse, DelegateWaitResponse } from './index.ts';

const NOTHING = '(empty subagent output)';

/** The wait for an agent was ended, with the reply it was made in or by itself, and the agent goes on. */
export const NOT_WAITED_FOR = 'working';

const IN_COPY = '\nIt works in a copy of the project. When it is done, `delegate_bring` brings what it has done into the project.';

export function agentBegun({ sessionId, status, summary, hostNodeId, worktreePath, branchName }: DelegateToolResponse): string {
  const places = [
    ...(hostNodeId ? [`node=${hostNodeId}`] : []),
    ...(worktreePath ? [`worktree=${worktreePath}`] : []),
    ...(branchName ? [`branch=${branchName}`] : []),
  ];
  return `Spawned child session ${sessionId} (${status})${places.length > 0 ? ` [${places.join(', ')}]` : ''}${summary ? `: ${summary}` : ''}${worksInCopy({ worktreePath, branchName }) ? IN_COPY : ''}`;
}

export function agentAnswer({ sessionId, status, content, worktreePath, branchName }: DelegateWaitResponse, timeoutMs: number | undefined): string {
  const about = [
    `subagent ${sessionId}`,
    `status=${status}`,
    ...(worktreePath ? [`worktree=${worktreePath}`] : []),
    ...(branchName ? [`branch=${branchName}`] : []),
  ].join(' ');
  const hint = status === 'timeout' ? `, it still works after timeoutMs (${timeoutMs}), without timeoutMs the call waits until it is done`
    : status === NOT_WAITED_FOR ? `, only this wait for it was ended, the subagent was not stopped and goes on, delegate_wait with ${sessionId} waits for its answer again, what it has written so far follows`
      : worksInCopy({ worktreePath, branchName }) ? ', what it has changed is in its copy of the project, `delegate_bring` brings that into the project' : '';
  return `[${about}${hint}]\n${content || NOTHING}`;
}

const BEGUN = /^Spawned child session \S+ \([^)\n]*\)(?: \[(.*?)\])?(?:: ([^]*))?$/;
const ANSWER = /^(?:Error: [^\n]{0,100}\n)?\[subagent \S{1,100} status=(\w+)[^\n]*\]\n([^]*)$/;

/** The text of one of the two above, or of any other tool, as people see it. */
export function toolTextForPeople(text: string): string {
  const [, status, content = ''] = ANSWER.exec(text) ?? [];
  const written = content === NOTHING ? '' : content;
  switch (status) {
    case undefined: break;
    case 'failed': return failureInWords(written.replace(/^Error: /, '')) || 'It did not say why.';
    case 'deleted': return 'The agent was deleted.';
    case 'cancelled': return ['The agent was stopped.', written].filter(Boolean).join('\n\n');
    case 'timeout': return written || 'The agent has written nothing so far.';
    case NOT_WAITED_FOR: return [`${WAIT_IS_OVER} Its answer will be in its own chat, and you can ask for it here.`, written].filter(Boolean).join('\n\n');
    default: return written || 'The agent has written nothing.';
  }
  const hasCopy = text.endsWith(IN_COPY);
  const begun = BEGUN.exec(hasCopy ? text.slice(0, -IN_COPY.length) : text);
  if (!begun) return text;
  const [, places = '', summary] = begun;
  const folder = /(?:^|, )worktree=(.*?)(?:, branch=|$)/.exec(places)?.[1];
  const branch = /(?:^|, )branch=(.*)$/.exec(places)?.[1];
  return [
    summary,
    folder && `It works in ${hasCopy ? `a copy of the project at ${folder}` : folder}${branch ? `, on the branch ${branch}` : ''}.`,
    hasCopy && 'What it does comes into the project once it is brought in. You can do that too, at its row under Fleet.',
  ].filter(Boolean).join('\n') || 'The agent has begun.';
}
