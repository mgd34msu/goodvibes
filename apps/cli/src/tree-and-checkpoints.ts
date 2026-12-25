import { describeLeftAlone } from '@goodvibes/client-runtime';
import type { CheckpointRecord } from '@goodvibes/contracts';
import type { SlashCommandContext } from './commands.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface SessionTreeNodeSummary {
  readonly id?: string | undefined;
  readonly message?: {
    readonly id: string;
    readonly role?: string | undefined;
    readonly content?: string | undefined;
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
    const content = typeof node.message?.content === 'string' ? node.message.content : node.content;
    out.push({
      id,
      ...(typeof node.parentId === 'string' ? { parentId: node.parentId } : {}),
      ...(typeof node.branchId === 'string' ? { branchId: node.branchId } : {}),
      ...(typeof role === 'string' ? { role } : {}),
      ...(typeof content === 'string' ? { content } : {}),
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

/** What every call that puts files back answers about other repositories inside the project. */
export interface RollbackAnswer {
  readonly leftAlone?: readonly string[] | undefined;
}

export interface UndoRewindResult extends RollbackAnswer {
  readonly removedMessages: number;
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

/**
 * Format a list of checkpoints with explicit multi-repo group headers when checkpoints share `groupId`.
 */
export function formatMultiRepoCheckpointList(checkpoints: readonly CheckpointRecord[]): string {
  if (checkpoints.length === 0) return 'No checkpoints in active session.\n';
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
 */
export function formatUndoSummary(res: UndoRewindResult, sshActive: boolean): string {
  let workspaceNote = '';
  if (sshActive) {
    workspaceNote = ', local workspace untouched in --ssh mode';
  } else if (res.workspaceRestored) {
    const repoPart = res.restoredRepos && res.restoredRepos.length > 0
      ? ` across ${res.restoredRepos.length} repo(s): ${res.restoredRepos.map((r) => sanitizeDisplayText(r)).join(', ')}`
      : '';
    const groupPart = res.restoredGroupId ? ` [group:${sanitizeDisplayText(res.restoredGroupId.slice(0, 12))}]` : '';
    workspaceNote = `, workspace files restored${groupPart}${repoPart}`;
  }
  return `Undid last turn (${res.removedMessages} messages removed${workspaceNote}). Use /redo to resend.\n${formatLeftAlone(res)}`;
}

/** The line that names what a restore left alone, or nothing. */
export function formatLeftAlone(res: RollbackAnswer | undefined): string {
  const text = describeLeftAlone(res?.leftAlone);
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
    return 'Session tree has no messages yet.\n';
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
    `Session tree (${nodes.length} node${nodes.length === 1 ? '' : 's'}${activeLeafId ? `, active leaf: ${sanitizeDisplayText(activeLeafId)}` : ''}):`,
  ];
  const visited = new Set<string>();
  const walk = (node: NormalizedCliTreeNode, depth: number): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const indent = '  '.repeat(Math.min(depth, 12));
    const marker = activeLeafId && node.id === activeLeafId ? '*' : '-';
    const roleTag = node.role ? `[${sanitizeDisplayText(node.role)}]` : '';
    const branchTag = node.branchId ? ` (${sanitizeDisplayText(node.branchId)})` : '';
    const snippet = node.content
      ? ` ${sanitizeDisplayText(node.content.replace(/\s+/g, ' ').trim()).slice(0, 72)}`
      : '';
    lines.push(`${indent}${marker} ${sanitizeDisplayText(node.id)} ${roleTag}${branchTag}${snippet}`);
    for (const child of children.get(node.id) ?? []) {
      walk(child, depth + 1);
    }
  };
  for (const root of roots) {
    walk(root, 0);
  }
  for (const node of nodes) {
    if (!visited.has(node.id)) walk(node, 0);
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
      const drv = targetSess?.driverId ?? 'unknown';
      ctx.write(`Refused switching to session ${sanitizeDisplayText(targetId)} (driver "${sanitizeDisplayText(drv)}") while --ssh is active: only "native" driver sessions can run tools over SSH.\n`);
      return;
    }
    ctx.setSessionId(targetId);
    ctx.refreshStatus?.();
    ctx.write(`Switched to branch session ${sanitizeDisplayText(targetId)}.\n`);
    return;
  }

  if (sub === 'label' && args.length >= 2) {
    const title = args.slice(1).join(' ').trim();
    await ctx.client.call('session.update', { sessionId: ctx.sessionId, title });
    ctx.refreshStatus?.();
    ctx.write(`Labeled branch as "${sanitizeDisplayText(title)}".\n`);
    return;
  }

  if (sub === 'switch') {
    const targetLeafId = args[1]?.trim();
    if (!targetLeafId) {
      ctx.write('Usage: /tree switch <targetLeafId>\n');
      return;
    }
    const res = await ctx.client.call<{ activeLeafId?: string; branchId?: string }>('session.branch.switch', {
      sessionId: ctx.sessionId,
      targetLeafId,
    });
    await ctx.client.loadSessionDetail(ctx.sessionId);
    const activeLeaf = res?.activeLeafId ?? targetLeafId;
    const branchSuffix = res?.branchId ? ` (branch ${sanitizeDisplayText(res.branchId)})` : '';
    ctx.write(`Switched session branch to leaf ${sanitizeDisplayText(activeLeaf)}${branchSuffix}.\n`);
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
      : (typeof summaryObj?.summary === 'string' ? summaryObj.summary : '(summary generated)');
    const resolvedBranch = res?.branchId ?? summaryObj?.branchId ?? branchId ?? 'active';
    ctx.write(`Branch summary (${sanitizeDisplayText(resolvedBranch)}):\n${sanitizeDisplayText(summaryText)}\n`);
    return;
  }

  if (sub !== 'list' && sub !== 'show') {
    ctx.write('Usage: /tree [list|show|switch <leafMessageId>|summarize [branchId]|goto <sessionId>|label <title>]\n');
    return;
  }

  const sessions = ctx.client.getState().sessions;
  const activeSess = sessions.find((s) => s.id === ctx.sessionId);
  try {
    const res = await ctx.client.call<SessionTreeResponse>('session.tree', {
      sessionId: ctx.sessionId,
    });
    const nodes = res?.nodes ?? res?.messages ?? res?.tree ?? [];
    if (nodes.length > 0 || sub === 'list') {
      ctx.write(formatSessionTreeOutput(res ?? {}, activeSess?.activeLeafId));
      return;
    }
  } catch {
    // Fall back to session-family listing if older daemon lacks `session.tree`
  }

  const rootId = activeSess?.parentSessionId ?? ctx.sessionId;
  const family = sessions.filter((s) => s.id === rootId || s.parentSessionId === rootId || s.parentSessionId === ctx.sessionId);
  const list = family.length > 0 ? family : sessions.slice(0, 10);
  ctx.write('Conversation Tree:\n');
  for (const s of list) {
    const indent = s.parentSessionId ? '  └─ ' : '● ';
    const marker = s.id === ctx.sessionId ? ' (active)' : '';
    ctx.write(`${indent}${sanitizeDisplayText(s.id)}  ${sanitizeDisplayText(s.title)} [${sanitizeDisplayText(s.driverId)}]${marker}\n`);
  }
}
