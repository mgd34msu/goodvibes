/** Calls that take long, as every client says it: what is worked on, since when, and what ends it. */
import type { WaitingCall } from './rpc-call-liveness.ts';
import { formatRunning } from './duration-format.ts';
import type { ClientRuntimeState } from './state-reducer.ts';

/** What is worked on, by how the name of the method begins. The first that fits counts. */
const NAMES: readonly (readonly [string, string])[] = [
  ['acp.', 'agents'],
  ['auth.', 'sign-in'],
  ['azdo.', 'Azure DevOps'],
  ['bitbucket.', 'Bitbucket'],
  ['browser.', 'browser'],
  ['calendar.', 'calendar'],
  ['channels.', 'channels'],
  ['cloudflare.', 'Cloudflare'],
  ['compaction.', 'compaction'],
  ['contracts.', 'contract'],
  ['conversations.', 'conversations of other programs'],
  ['daemon.update.', 'update'],
  ['drivers.accounts.', 'accounts'],
  ['drivers.auth.', 'sign-in'],
  ['drivers.mcp.', 'sign-in'],
  ['drivers.models', 'list of models'],
  ['drivers.', 'agents'],
  ['email.', 'mail'],
  ['forgejo.', 'Forgejo'],
  ['git.', 'Git'],
  ['github.', 'GitHub'],
  ['gitlab.', 'GitLab'],
  ['ha.', 'Home Assistant'],
  ['jira.', 'Jira'],
  ['knowledge.', 'knowledge'],
  ['linear.', 'Linear'],
  ['mcp.', 'MCP servers'],
  ['memory.', 'memory'],
  ['models.', 'list of models'],
  ['onepassword.', '1Password'],
  ['payments.', 'purchase'],
  ['plugins.', 'plugins'],
  ['providers.', 'providers'],
  ['session.attached', 'file'],
  ['session.compact', 'compaction'],
  ['session.delete', 'deleting the chat'],
  ['session.detail', 'loading the chat'],
  ['session.export', 'export'],
  ['session.file', 'file'],
  ['session.fork', 'fork'],
  ['session.handoff', 'handoff'],
  ['session.reply', 'loading the chat'],
  ['session.restoreCheckpoint', 'checkpoint'],
  ['session.rewind', 'rewind'],
  ['session.search', 'search'],
  ['skills.', 'skills'],
  ['ssh.', 'SSH'],
  ['support.', 'support bundle'],
  ['tailscale.', 'Tailscale'],
  ['turn.', 'message'],
  ['usage.', 'usage'],
  ['voice.', 'speech'],
  ['watchers.', 'watchers'],
  ['workflows.', 'workflow'],
];

/** All calls for the same thing, or all that wait until the person has done the same. */
export interface WaitingWork {
  /** What is worked on, or all of it with commas in between. */
  readonly name: string;
  readonly since: number;
  /** Whether the work can be stopped. Otherwise only the waiting for it can end. */
  readonly canStop: boolean;
  readonly callIds: readonly string[];
  /** What the person has to do so that it goes on, as a sentence. */
  readonly awaits?: string | undefined;
}

export function waitingWork(calls: readonly WaitingCall[] = []): readonly WaitingWork[] {
  const work = new Map<string, WaitingWork & { readonly names: readonly string[] }>();
  for (const { method, since, canStop, callId, awaits } of calls) {
    const name = NAMES.find(([start]) => method.startsWith(start))?.[1] ?? '';
    const key = awaits ?? `\0${name}`;
    const known = work.get(key);
    const names = [...new Set([...(known?.names ?? []), ...(name ? [name] : [])])];
    work.set(key, {
      names,
      name: names.join(', '),
      since: Math.min(since, known?.since ?? since),
      canStop: canStop && known?.canStop !== false,
      callIds: [...(known?.callIds ?? []), callId],
      awaits,
    });
  }
  return [...work.values()];
}

/** How it stands with it. Without a connection it isn't known what it waits for. */
export function waitingState({ name, awaits }: WaitingWork, connection: ClientRuntimeState['connection']): string {
  if (connection !== 'connected') return `No connection, waiting for the answer${name && `: ${name}`}`;
  if (awaits === undefined) return `Still working${name && `: ${name}`}`;
  return awaits.startsWith(name) ? awaits : `${awaits} Needed for: ${name}`;
}

export const waitingLine = (work: WaitingWork, connection: ClientRuntimeState['connection'], now = Date.now()): string =>
  `${waitingState(work, connection)} · ${formatRunning(now - work.since)}`;

/** GoodVibes was told to end, and still works until something is over. */
export const endingLine = ({ endsAfter }: Pick<ClientRuntimeState, 'endsAfter'>): string | undefined => endsAfter && `GoodVibes is ending. ${endsAfter}`;

/** What the control beside it says. The work of most calls goes on without somebody who waits for it. */
export const stopWaitingLabel = ({ canStop }: WaitingWork): string => (canStop ? 'Stop' : 'Stop waiting');
