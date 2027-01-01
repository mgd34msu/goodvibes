import { describeLeftAlone, type RestoreAnswer } from '@goodvibes/client-runtime';
import { firstChars, shownMessage, type CheckpointRecord, type MessageRecord, type OwnTurnReason } from '@goodvibes/contracts';
import type { SlashCommandContext } from './commands.ts';
import { plainLines, sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { CHAT_OVER_SSH } from './tui/settings-toggles.ts';

export interface SessionTreeNodeSummary {
  readonly id?: string | undefined;
  readonly message?: {
    readonly id: string;
    readonly role?: string | undefined;
    readonly content?: string | undefined;
    /** Set when a program began the turn by itself, and nobody wrote it. */
    readonly ownTurn?: OwnTurnReason | undefined;
    /** Set on what the assistant was told had happened. Nobody wrote that either. */
    readonly happened?: MessageRecord['happened'];
    readonly isSummary?: boolean | undefined;
    readonly createdAt?: number | undefined;
  } | undefined;
  readonly parentId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly role?: string | undefined;
  readonly content?: string | undefined;
  readonly childrenIds?: readonly string[] | undefined;
  readonly depth?: number | undefined;
}

interface NormalizedCliTreeNode {
  readonly id: string;
  readonly parentId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly role?: string | undefined;
  readonly content?: string | undefined;
}

function normalizeCliTreeNodes(raw: readonly SessionTreeNodeSummary[]): NormalizedCliTreeNode[] {
  const out: NormalizedCliTreeNode[] = [];
  for (const node of raw) {
    if (!node || typeof node !== 'object') continue;
    const id = typeof node.message?.id === 'string'
      ? node.message.id
      : (typeof node.id === 'string' ? node.id : '');
    if (!id) continue;
    const role = typeof node.message?.role === 'string' ? node.message.role : node.role;
    const { ownTurn, happened } = node.message ?? {};
    const content = typeof node.message?.content === 'string' ? node.message.content : node.content;
    out.push({
      id,
      ...(typeof node.parentId === 'string' ? { parentId: node.parentId } : {}),
      ...(typeof node.branchId === 'string' ? { branchId: node.branchId } : {}),
      ...(typeof role === 'string' ? { role: ownTurn || happened ? 'note' : role } : {}),
      ...(typeof content === 'string' ? { content: shownMessage({ role: role ?? 'assistant', content, ownTurn, happened, isSummary: node.message?.isSummary }) } : {}),
    });
  }
  return out;
}

export interface SessionTreeResponse {
  readonly activeLeafId?: string | undefined;
  readonly nodes?: readonly SessionTreeNodeSummary[] | undefined;
  readonly messages?: readonly SessionTreeNodeSummary[] | undefined;
  readonly tree?: readonly SessionTreeNodeSummary[] | undefined;
}

export interface UndoRewindResult extends RestoreAnswer {
  readonly removedMessages: number;
  /** Those the chat no longer shows either, which another of its branches goes through. */
  readonly keptMessages?: number | undefined;
  readonly workspaceRestored?: boolean | undefined;
  readonly restoredGroupId?: string | undefined;
  readonly restoredRepos?: readonly string[] | undefined;
}

/**
 * Format a single checkpoint line, surfacing multi-repo `groupId`, `repoPath`, and `projectId`
 * metadata whenever present.
 */
export function formatCheckpointLine(cp: CheckpointRecord): string {
  const tags: string[] = [];
  if (cp.groupId) tags.push(`group:${sanitizeDisplayText(cp.groupId.slice(0, 12))}`);
  if (cp.repoPath) tags.push(`repo:${sanitizeDisplayText(cp.repoPath)}`);
  else if (cp.projectId) tags.push(`project:${sanitizeDisplayText(cp.projectId)}`);
  const suffix = tags.length > 0 ? `  [${tags.join(' ')}]` : '';
  return `  ${sanitizeDisplayText(cp.id)}  ${sanitizeDisplayText(cp.commitSha.slice(0, 8))}  ${sanitizeDisplayText(cp.label)}${suffix}`;
}

/** The checkpoints of a chat that Git still has, or those known here when the service can't be asked for them. */
export async function checkpointsOf(client: SlashCommandContext['client'], sessionId: string): Promise<readonly CheckpointRecord[]> {
  const known = (): readonly CheckpointRecord[] => client.getState().checkpointsBySession[sessionId] ?? [];
  try {
    const res = await client.call<{ readonly checkpoints: readonly CheckpointRecord[] } | undefined>('session.checkpoints', { sessionId });
    return res?.checkpoints ?? known();
  } catch (err) {
    // Then it isn't known whether there are any.
    if (known().length === 0) throw err;
    return known();
  }
}

/**
 * Format a list of checkpoints with explicit multi-repo group headers when checkpoints share `groupId`.
 */
export function formatMultiRepoCheckpointList(checkpoints: readonly CheckpointRecord[]): string {
  if (checkpoints.length === 0) return 'This chat has no checkpoints.\n';
  const groupCounts = new Map<string, number>();
  for (const cp of checkpoints) {
    if (cp.groupId) groupCounts.set(cp.groupId, (groupCounts.get(cp.groupId) ?? 0) + 1);
  }
  const hasGroups = [...groupCounts.values()].some((c) => c > 1) || checkpoints.some((cp) => Boolean(cp.groupId || cp.repoPath));
  if (!hasGroups) {
    return `${checkpoints.map((cp) => formatCheckpointLine(cp)).join('\n')}\n`;
  }
  const lines: string[] = [];
  const emittedGroups = new Set<string>();
  for (const cp of checkpoints) {
    if (cp.groupId && !emittedGroups.has(cp.groupId)) {
      emittedGroups.add(cp.groupId);
      const members = checkpoints.filter((c) => c.groupId === cp.groupId);
      lines.push(`Group ${sanitizeDisplayText(cp.groupId)} (${members.length} repo checkpoint${members.length === 1 ? '' : 's'}):`);
      for (const member of members) {
        lines.push(`  ${formatCheckpointLine(member).trimStart()}`);
      }
    } else if (!cp.groupId) {
      lines.push(formatCheckpointLine(cp));
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Format `/undo` result summary including multi-repo checkpoint group details when present.
 * @param whyFilesStay unset when the files were to be put back too
 */
export function formatUndoSummary(res: UndoRewindResult, whyFilesStay: string | undefined): string {
  // The line below it says why the chat stayed.
  if (res.onlyFiles) return 'The files are back as they were before your last message.';
  const undone = `Your last message was taken back (${takenBack(res)}).`;
  if (whyFilesStay) return `${undone} ${whyFilesStay}, so files stayed as they are.`;
  // The line below it says which files stayed, and why.
  if (!res.workspaceRestored && res.gone?.length) return undone;
  if (!res.workspaceRestored) return `${undone} The files stayed as they are: there is no checkpoint from before it.`;
  const folders = (res.restoredRepos ?? []).map((r) => sanitizeDisplayText(r)).join(', ');
  return `${undone} The files are back as they were before it${folders ? `: ${folders}` : ''}.`;
}

export const messageCount = (count: number): string => (count === 1 ? '1 message' : `${count} messages`);

/** How many messages the chat no longer shows, and how many of them another branch still has. */
export const takenBack = ({ removedMessages, keptMessages = 0 }: UndoRewindResult): string =>
  `${messageCount(removedMessages + keptMessages)} in all${keptMessages > 0 ? `, ${keptMessages} of them stay in another branch: /tree shows it` : ''}`;

/** What is said when a chat shows other messages from now on, by the event that tells of it. */
export function otherMessagesText(isShortened: boolean | undefined): string {
  if (isShortened === undefined) return 'This is another branch of the chat now';
  return isShortened ? 'This chat was shortened' : 'The messages from before the chat was shortened are back';
}

/** The line that names what a restore left alone, or nothing. */
export function formatLeftAlone(res: RestoreAnswer | undefined): string {
  const text = describeLeftAlone(res);
  return text ? `${sanitizeDisplayText(text)}.\n` : '';
}

/**
 * Format a non-linear session tree into indented terminal lines.
 */
export function formatSessionTreeOutput(res: SessionTreeResponse, fallbackActiveLeafId?: string): string {
  const rawNodes = res.nodes ?? res.messages ?? res.tree ?? [];
  const nodes = normalizeCliTreeNodes(rawNodes);
  const activeLeafId = res.activeLeafId ?? fallbackActiveLeafId;
  if (nodes.length === 0) {
    return 'This chat has no messages yet.\n';
  }
  const byId = new Map<string, NormalizedCliTreeNode>();
  const children = new Map<string, NormalizedCliTreeNode[]>();
  const roots: NormalizedCliTreeNode[] = [];
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (node.parentId && byId.has(node.parentId)) {
      const list = children.get(node.parentId) ?? [];
      list.push(node);
      children.set(node.parentId, list);
    } else {
      roots.push(node);
    }
  }

  const lines: string[] = [
    `The branches of this chat (${messageCount(nodes.length)}${activeLeafId && byId.has(activeLeafId) ? `, now at ${sanitizeDisplayText(activeLeafId)}` : ''}):`,
  ];
  const visited = new Set<string>();
  // A list instead of a function that calls itself: a long chat is as deep as it has messages.
  const waiting = [...roots, ...nodes].reverse().map((node) => ({ node, depth: 0 }));
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const { node, depth } = next;
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    const indent = '  '.repeat(Math.min(depth, 12));
    const marker = activeLeafId && node.id === activeLeafId ? '*' : '-';
    const roleTag = node.role ? `[${sanitizeDisplayText(node.role)}]` : '';
    const branchTag = node.branchId ? ` (${sanitizeDisplayText(node.branchId)})` : '';
    const snippet = node.content
      ? ` ${firstChars(sanitizeDisplayText(node.content.replace(/\s+/g, ' ').trim()), 72)}`
      : '';
    lines.push(`${indent}${marker} ${sanitizeDisplayText(node.id)} ${roleTag}${branchTag}${snippet}`);
    for (const child of (children.get(node.id) ?? []).reverse()) waiting.push({ node: child, depth: depth + 1 });
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Execute `/tree [list|show|switch <leafId>|summarize [branchId]|goto <sessionId>|label <title>]`.
 */
export async function runTreeSlashCommand(args: readonly string[], ctx: SlashCommandContext): Promise<void> {
  const sub = (args[0] ?? 'list').trim().toLowerCase();
  if (sub === 'goto' && args[1]) {
    const targetId = args[1];
    const detail = await ctx.client.loadSessionDetail(targetId);
    const targetSess = detail?.session ?? ctx.client.getState().sessions.find((s) => s.id === targetId);
    if (ctx.sshActive && (!targetSess || targetSess.driverId !== 'native')) {
      ctx.write(`${CHAT_OVER_SSH}\n`);
      return;
    }
    ctx.setSessionId(targetId);
    ctx.refreshStatus?.();
    ctx.write(`You are in the chat ${sanitizeDisplayText(targetId)} now.\n`);
    return;
  }

  if (sub === 'label' && args.length >= 2) {
    const title = args.slice(1).join(' ').trim();
    await ctx.client.call('session.update', { sessionId: ctx.sessionId, title });
    ctx.refreshStatus?.();
    ctx.write(`The chat is called "${sanitizeDisplayText(title)}" now.\n`);
    return;
  }

  if (sub === 'switch') {
    const targetLeafId = args[1]?.trim();
    if (!targetLeafId) {
      ctx.write('Usage: /tree switch <targetLeafId>\n');
      return;
    }
    const change = () => ctx.client.call<{ activeLeafId?: string; branchId?: string }>('session.branch.switch', {
      sessionId: ctx.sessionId,
      targetLeafId,
    });
    const load = async (): ReturnType<typeof change> => {
      const switched = await change();
      await ctx.client.loadSessionDetail(ctx.sessionId);
      return switched;
    };
    const res = await (ctx.sayingItself?.(load) ?? load());
    const activeLeaf = res?.activeLeafId ?? targetLeafId;
    const branchSuffix = res?.branchId ? ` in the branch ${sanitizeDisplayText(res.branchId)}` : '';
    ctx.write(`The chat goes on from the message ${sanitizeDisplayText(activeLeaf)}${branchSuffix}.\n`);
    return;
  }

  if (sub === 'summarize') {
    const branchId = args[1]?.trim();
    const res = await ctx.client.call<{
      readonly summary?: string | { readonly summary?: string | undefined; readonly branchId?: string | undefined } | undefined;
      readonly branchId?: string | undefined;
      readonly record?: { readonly summary?: string | undefined; readonly branchId?: string | undefined } | undefined;
    }>(
      'session.branch.summarize',
      {
        sessionId: ctx.sessionId,
        ...(branchId ? { branchId } : {}),
      },
    );
    const summaryObj = res?.summary && typeof res.summary === 'object' ? res.summary : res?.record;
    const summaryText = typeof res?.summary === 'string'
      ? res.summary
      : (typeof summaryObj?.summary === 'string' ? summaryObj.summary : 'The summary was made.');
    const resolvedBranch = res?.branchId ?? summaryObj?.branchId ?? branchId;
    ctx.write(`Summary of ${resolvedBranch ? `the branch ${sanitizeDisplayText(resolvedBranch)}` : 'this branch'}:\n${plainLines(summaryText).join('\n')}\n`);
    return;
  }

  if (sub !== 'list' && sub !== 'show') {
    ctx.write('Usage: /tree [list|show|switch <leafMessageId>|summarize [branchId]|goto <sessionId>|label <title>]\n');
    return;
  }

  const tree = await ctx.client.call<SessionTreeResponse>('session.tree', { sessionId: ctx.sessionId });
  ctx.write(formatSessionTreeOutput(tree, ctx.client.getState().sessions.find((s) => s.id === ctx.sessionId)?.activeLeafId));
}
