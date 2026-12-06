/**
 * agent-view-render.ts, one agent opened full screen.
 *
 * The agent becomes the session: its own transcript is the spine (drawn by
 * the same lane-graph path as main, conversation-rendering.ts), the agents
 * it spawned branch off it as lanes, and steers you sent that it has not
 * picked up yet sit at the bottom marked as queued. Its lanes are drawn with
 * the color base shifted (lane-graph/paint.ts withLaneColorBase) so its spine
 * keeps the color its lane has in main.
 *
 *   row 0     ◆ engineer · the task · started by main 2m 14s ago
 *   row 1     (blank)
 *   rows      the agent's transcript
 *
 * A contract owner supervises a typed work tree; its planner and unit agents
 * branch off the spine with their own transcripts (buildContractOwnerModel).
 *
 * The thin bar down column 0, the blank rows above and below the body, and
 * the scroll window are the caller's (shell/session-views.ts); this returns
 * every line.
 */
import type { MessageLineCache } from './conversation-line-cache.js';
import { InfiniteBuffer } from './conversation-history.js';
import type { BlockMeta } from './work-tree-types.js';
import { createEmptyLine, type Line } from '@goodvibes/engine/platform/platform/types';
import type { ConversationMessageSnapshot } from '@goodvibes/engine/platform/platform/core';
import type { createConversationRenderer } from './conversation-rendering.js';
import type { ConversationRenderContext } from './conversation-render-context.js';
import { buildContractOwnerModel, type WorkTreePresentation } from './work-tree-model.js';
import { contractIsActive, contractStatusSummary } from './work-tree-contract.js';
import type { DelegatedWorkActivityEntry, DelegatedWorkChildSummary } from '@goodvibes/engine/platform/platform/tools';
import type { AgentLaneInfo, WorkTreeSources } from './work-tree-sources.js';
import { laneColor, withLaneColorBase } from './renderer/lane-graph-paint.js';
import type { TreeGlyphSetName } from './renderer/lane-graph-glyphs.js';
import { renderUserMessage } from './renderer/user-message.js';
import { activeTokens } from './renderer/theme.js';
import { formatElapsed, formatUsd } from './format.js';
import { formatProcessOrigin } from './ps-cli.js';
import { getDisplayWidth, truncateDisplay } from '@goodvibes/engine/platform/platform/utils';
export interface AgentViewInput {
    readonly lineCache?: Pick<MessageLineCache<ConversationRenderContext>, 'renderInto'> | undefined;
    readonly contentCache?: import('./bead-content-cache.js').BeadContentCache | undefined;
    readonly blocks?: BlockMeta[] | undefined;
    readonly width: number;
    readonly agent: AgentLaneInfo;
    /** The agent's transcript (a contract owner's work lives in its contract). */
    readonly messages: readonly ConversationMessageSnapshot[];
    /** The agent's lane color index in main. */
    readonly colorIndex: number;
    /** Who started it: "main" or the parent agent's name. */
    readonly parentName: string;
    /** Main's work-tree sources (timings, spawned agents, waiting calls). */
    readonly sources: WorkTreeSources;
    /** Fold state for this view's beads; kept by the caller across frames. */
    readonly collapse: Map<string, boolean>;
    readonly glyphSet: TreeGlyphSetName;
    readonly frame: number;
    readonly now: number;
    /** Steers sent from this view that the agent has not picked up yet, oldest first. */
    readonly queuedSteers: readonly string[];
}
const TEXT_X = 3;
function put(line: Line, x: number, endX: number, text: string, style: {
    fg: string;
    bold?: boolean | undefined;
}): number {
    let cx = x;
    for (const ch of text) {
        const w = getDisplayWidth(ch);
        if (w <= 0)
            continue;
        if (cx + w > endX || cx >= line.length)
            break;
        line[cx] = { char: ch, fg: style.fg, bg: '', bold: style.bold ?? false, dim: false, underline: false, italic: false, strikethrough: false };
        if (w === 2 && cx + 1 < line.length)
            line[cx + 1] = { ...line[cx]!, char: '' };
        cx += w;
    }
    return cx;
}
function stateText(agent: AgentLaneInfo, parentName: string, now: number): {
    text: string;
    tone: 'faint' | 'good' | 'bad' | 'warn';
} {
    if (agent.contract) {
        const contract = agent.contract;
        return { text: contractStatusSummary(contract), tone: contract.status === 'failed' ? 'bad' : contract.status === 'awaiting-owner' || contract.commit?.status === 'failed' ? 'warn' : contract.status === 'passed' ? 'good' : 'faint' };
    }
    const elapsed = agent.startedAt !== undefined ? formatElapsed(Math.max(0, (agent.completedAt ?? now) - agent.startedAt)) : undefined;
    const started = elapsed !== undefined ? `started by ${parentName} ${elapsed} ago` : `started by ${parentName}`;
    switch (agent.status) {
        case 'running': {
            if (agent.delegatedRun?.state === 'needs-you' || agent.delegatedRun?.state === 'plan-waiting') {
                return { text: `${agent.delegatedRun.state === 'plan-waiting' ? 'plan waiting' : 'needs you'}${elapsed ? ` · ${elapsed}` : ''}`, tone: 'warn' };
            }
            if (agent.delegatedRun?.steps.length) {
                const done = agent.delegatedRun.steps.filter((s) => s.status === 'passed' || s.status === 'completed').length;
                return { text: `${done}/${agent.delegatedRun.steps.length} steps${elapsed ? ` · ${elapsed}` : ''}`, tone: 'faint' };
            }
            return { text: started, tone: 'faint' };
        }
        case 'pending': return { text: `waiting to start · ${started}`, tone: 'faint' };
        case 'completed': {
            const took = agent.startedAt !== undefined && agent.completedAt !== undefined ? ` in ${formatElapsed(agent.completedAt - agent.startedAt)}` : '';
            if (agent.delegatedRun?.steps.length) {
                return { text: `finished${took} · ${agent.delegatedRun.steps.length} step${agent.delegatedRun.steps.length === 1 ? '' : 's'}`, tone: 'good' };
            }
            return { text: `finished${took} · ${agent.toolCallCount} tool${agent.toolCallCount === 1 ? '' : 's'}`, tone: 'good' };
        }
        case 'failed': return { text: `failed${agent.error ? `: ${agent.error.split('\n')[0]}` : ''}`, tone: 'bad' };
        case 'cancelled': return { text: 'stopped', tone: 'warn' };
    }
}
function blankLine(width: number): Line {
    const line = createEmptyLine(width);
    for (const cell of line)
        cell.bg = '';
    return line;
}
function delegatedGlyph(status: string): { readonly glyph: string; readonly tone: 'good' | 'bad' | 'warn' | 'active' | 'faint' } {
    if (status === 'passed' || status === 'completed' || status === 'done')
        return { glyph: '✓', tone: 'good' };
    if (status === 'failed')
        return { glyph: '✕', tone: 'bad' };
    if (status === 'cancelled' || status === 'stopped' || status === 'killed')
        return { glyph: '○', tone: 'warn' };
    if (status === 'awaiting-owner' || status === 'needs-you' || status === 'plan-waiting' || status === 'awaiting-approval')
        return { glyph: '◌', tone: 'warn' };
    if (status === 'running' || status === 'nudged' || status === 'checking' || status === 'fixing' || status === 'thinking' || status === 'executing-tool' || status === 'streaming' || status === 'retrying')
        return { glyph: '◐', tone: 'active' };
    return { glyph: '·', tone: 'faint' };
}
interface LineSink {
    push(...more: Line[]): void;
    readonly length: number;
}
function formatCompactTokens(tokens: number): string {
    if (tokens >= 1_000_000)
        return `${(tokens / 1_000_000).toFixed(1)}M tok`;
    if (tokens >= 1_000)
        return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k tok`;
    return `${tokens} tok`;
}
function formatActivityTime(at: number, startedAt: number | undefined, now: number): string {
    if (startedAt !== undefined && at >= startedAt)
        return `+${formatElapsed(at - startedAt)}`;
    return `${formatElapsed(Math.max(0, now - at))} ago`;
}
function pushAgentClickBlock(input: AgentViewInput, startLine: number, rowId: string, agentId: string, rawContent: string): void {
    if (!input.blocks)
        return;
    input.blocks.push({
        blockIndex: input.blocks.length,
        collapseKey: `agent_row_${rowId}`,
        type: 'tool',
        startLine,
        lineCount: 1,
        rawContent,
        workTree: {
            kind: 'bead',
            id: rowId,
            hasBody: false,
            open: false,
            capped: false,
            agentId,
        },
    });
}
function renderActivityRows(
    lines: LineSink,
    input: AgentViewInput,
    headingText: string,
    entries: readonly DelegatedWorkActivityEntry[],
    limit: number,
    startedAt: number | undefined,
): void {
    if (entries.length === 0)
        return;
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    lines.push(blankLine(input.width));
    const heading = blankLine(input.width);
    put(heading, TEXT_X + 2, end, headingText, { fg: t.textMuted, bold: true });
    lines.push(heading);
    const slice = entries.slice(-limit);
    for (const entry of slice) {
        const row = blankLine(input.width);
        const mark = entry.state ? delegatedGlyph(entry.state) : entry.kind === 'tool' ? { glyph: '⚙', tone: 'active' as const } : { glyph: '·', tone: 'faint' as const };
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg });
        const timeLabel = formatActivityTime(entry.at, startedAt, input.now);
        x = put(row, x + 1, end, timeLabel, { fg: t.textFaint });
        if (entry.agentLabel) {
            x = put(row, x + 1, end, truncateDisplay(entry.agentLabel, 20), { fg: t.textMuted, bold: true });
        }
        const desc = entry.text.replace(/\s+/g, ' ').trim();
        if (desc && x + 2 < end) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            put(row, x + 1, end, truncateDisplay(desc, Math.max(0, end - x - 1)), { fg: t.text });
        }
        lines.push(row);
    }
}
function renderDaemonChildBody(lines: LineSink, input: AgentViewInput): void {
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    const node = input.agent.daemonNode;
    const summary = input.agent.daemonChildSummary;
    const state = node?.state ?? summary?.state ?? input.agent.status;
    const mark = delegatedGlyph(state);
    const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
    const model = node?.model ?? summary?.model;
    const startedAt = node?.startedAt ?? summary?.startedAt ?? input.agent.startedAt;
    const elapsedMs = node?.elapsedMs ?? summary?.elapsedMs ?? (startedAt !== undefined ? Math.max(0, (input.agent.completedAt ?? input.now) - startedAt) : undefined);
    const toolCalls = Math.max(node?.usage?.toolCallCount ?? 0, summary?.toolCalls ?? 0, input.agent.toolCallCount);
    const turns = Math.max(node?.usage?.turnCount ?? 0, summary?.turnCount ?? 0);
    const nodeTokens = node?.usage ? (node.usage.inputTokens + node.usage.outputTokens + node.usage.cacheReadTokens) : 0;
    const summaryTokens = (summary?.inputTokens ?? 0) + (summary?.outputTokens ?? 0) + (summary?.cacheReadTokens ?? 0);
    const tokens = Math.max(nodeTokens, summaryTokens);
    const filesRead = summary?.filesRead ?? 0;
    const filesChanged = summary?.filesChanged ?? 0;
    const fileLabel = filesRead > 0 && filesChanged > 0
        ? `${filesRead} read / ${filesChanged} changed`
        : filesRead > 0
            ? `${filesRead} read`
            : filesChanged > 0
                ? `${filesChanged} changed`
                : undefined;
    const costLabel = input.agent.costUsd !== undefined
        ? formatUsd(input.agent.costUsd, { estimated: input.agent.costEstimated })
        : undefined;
    const rawOriginLabel = node?.origin ? formatProcessOrigin(node.origin) : undefined;
    const originLabel = rawOriginLabel && rawOriginLabel !== '-' ? rawOriginLabel : undefined;

    // Telemetry strip
    const telemetryRow = blankLine(input.width);
    let tx = put(telemetryRow, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: true });
    tx = put(telemetryRow, tx + 1, end, state, { fg: markFg, bold: true });
    const metaParts = [
        model,
        originLabel,
        elapsedMs !== undefined ? formatElapsed(elapsedMs) : undefined,
        toolCalls > 0 ? `${toolCalls} tool${toolCalls === 1 ? '' : 's'}` : undefined,
        turns > 0 ? `${turns} turn${turns === 1 ? '' : 's'}` : undefined,
        tokens > 0 ? formatCompactTokens(tokens) : undefined,
        fileLabel,
        costLabel,
    ].filter((part): part is string => Boolean(part));
    if (metaParts.length > 0 && tx + 3 < end) {
        tx = put(telemetryRow, tx + 1, end, '·', { fg: t.textFaint });
        put(telemetryRow, tx + 1, end, truncateDisplay(metaParts.join(' · '), Math.max(0, end - tx - 1)), { fg: t.textMuted });
    }
    lines.push(telemetryRow);

    if (node?.stall) {
        const stallRow = blankLine(input.width);
        put(stallRow, TEXT_X + 2, end, truncateDisplay(`Quiet for ${formatElapsed(node.stall.quietForMs)} without new daemon output`, Math.max(0, end - TEXT_X - 2)), { fg: t.warning, bold: true });
        lines.push(stallRow);
    }

    // Highlighted current activity row
    const currentActivity = node?.currentActivity?.text?.trim() || summary?.activity?.trim();
    const heardAt = node?.currentActivity?.at ?? summary?.lastActivityAt;
    const isRunning = input.agent.status === 'running' || input.agent.status === 'pending';
    if (currentActivity) {
        lines.push(blankLine(input.width));
        const actRow = blankLine(input.width);
        let ax = put(actRow, TEXT_X + 2, end, '▸', { fg: color, bold: true });
        const heardSuffix = isRunning && heardAt !== undefined
            ? ` · heard ${formatElapsed(Math.max(0, input.now - heardAt))} ago`
            : '';
        const room = Math.max(10, end - ax - 1 - getDisplayWidth(heardSuffix));
        ax = put(actRow, ax + 1, end, truncateDisplay(currentActivity.replace(/\s+/g, ' '), room), { fg: t.text, bold: true });
        if (heardSuffix && ax < end) {
            put(actRow, ax, end, truncateDisplay(heardSuffix, Math.max(0, end - ax)), { fg: t.textFaint });
        }
        lines.push(actRow);
    }

    const feed = input.agent.activityFeed ?? summary?.recentActivity ?? [];
    if (feed.length > 0) {
        renderActivityRows(lines, input, 'Recent activity', feed, 20, startedAt);
    }
    else if (!currentActivity) {
        lines.push(blankLine(input.width));
        const emptyRow = blankLine(input.width);
        put(emptyRow, TEXT_X + 2, end, isRunning ? 'Waiting for daemon agent activity…' : 'No activity recorded for this agent.', { fg: t.textFaint });
        lines.push(emptyRow);
    }
}
function renderDaemonChildrenSection(lines: LineSink, input: AgentViewInput): void {
    const children = input.agent.daemonChildren ?? [];
    const runChildren = input.agent.delegatedRun?.activeChildren ?? [];
    if (children.length === 0 && runChildren.length === 0)
        return;
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    const summaryById = new Map<string, DelegatedWorkChildSummary>(runChildren.map((c) => [c.id, c]));
    lines.push(blankLine(input.width));
    const heading = blankLine(input.width);
    put(heading, TEXT_X + 2, end, 'Active daemon agents', { fg: t.textMuted, bold: true });
    lines.push(heading);
    const seen = new Set<string>();
    for (const child of children) {
        seen.add(child.id);
        const summary = summaryById.get(child.id);
        const mark = delegatedGlyph(child.state);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        const row = blankLine(input.width);
        let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: mark.tone === 'active' });
        const raw = typeof child.raw === 'object' && child.raw !== null ? child.raw as Record<string, unknown> : undefined;
        const role = typeof raw?.['template'] === 'string' && raw['template'].trim() ? raw['template'].trim() : child.label;
        x = put(row, x + 1, end, truncateDisplay(role, 28), { fg: t.text, bold: true });
        const model = child.model ?? summary?.model;
        if (model) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(model, 24), { fg: t.textMuted });
        }
        const toolCalls = Math.max(child.usage?.toolCallCount ?? 0, summary?.toolCalls ?? 0);
        const nodeTokens = child.usage ? (child.usage.inputTokens + child.usage.outputTokens + child.usage.cacheReadTokens) : 0;
        const summaryTokens = (summary?.inputTokens ?? 0) + (summary?.outputTokens ?? 0) + (summary?.cacheReadTokens ?? 0);
        const tokens = Math.max(nodeTokens, summaryTokens);
        const elapsed = child.elapsedMs !== undefined
            ? formatElapsed(child.elapsedMs)
            : child.startedAt !== undefined
                ? formatElapsed(Math.max(0, input.now - child.startedAt))
                : undefined;
        const statParts = [
            toolCalls > 0 ? `${toolCalls}t` : undefined,
            tokens > 0 ? formatCompactTokens(tokens) : undefined,
            elapsed,
        ].filter((part): part is string => Boolean(part));
        const statSuffix = statParts.length > 0 ? statParts.join(' · ') : '';
        const activity = child.currentActivity?.text?.trim() || summary?.activity?.trim() || child.state;
        if (activity) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(activity, Math.max(10, end - x - (statSuffix ? getDisplayWidth(statSuffix) + 4 : 1))), { fg: t.textFaint });
        }
        if (statSuffix && x + 3 < end) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            put(row, x + 1, end, truncateDisplay(statSuffix, Math.max(0, end - x - 1)), { fg: t.textFaint });
        }
        pushAgentClickBlock(input, lines.length, `daemon:${child.id}`, child.id, `${role}${activity ? `: ${activity}` : ''}`);
        lines.push(row);
    }
    for (const child of runChildren) {
        if (seen.has(child.id))
            continue;
        const mark = delegatedGlyph(child.state);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        const row = blankLine(input.width);
        let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: mark.tone === 'active' });
        const roleName = child.role || child.label;
        x = put(row, x + 1, end, truncateDisplay(roleName, 28), { fg: t.text, bold: true });
        if (child.model) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(child.model, 24), { fg: t.textMuted });
        }
        const toolCalls = child.toolCalls ?? 0;
        const tokens = (child.inputTokens ?? 0) + (child.outputTokens ?? 0) + (child.cacheReadTokens ?? 0);
        const elapsed = child.elapsedMs !== undefined
            ? formatElapsed(child.elapsedMs)
            : child.startedAt !== undefined
                ? formatElapsed(Math.max(0, input.now - child.startedAt))
                : undefined;
        const statParts = [
            toolCalls > 0 ? `${toolCalls}t` : undefined,
            tokens > 0 ? formatCompactTokens(tokens) : undefined,
            elapsed,
        ].filter((part): part is string => Boolean(part));
        const statSuffix = statParts.length > 0 ? statParts.join(' · ') : '';
        const activity = child.activity || child.state;
        if (activity) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(activity, Math.max(10, end - x - (statSuffix ? getDisplayWidth(statSuffix) + 4 : 1))), { fg: t.textFaint });
        }
        if (statSuffix && x + 3 < end) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            put(row, x + 1, end, truncateDisplay(statSuffix, Math.max(0, end - x - 1)), { fg: t.textFaint });
        }
        pushAgentClickBlock(input, lines.length, `daemon:${child.id}`, child.id, `${roleName}${activity ? `: ${activity}` : ''}`);
        lines.push(row);
    }
}
function matchStepAgentId(
    step: NonNullable<AgentLaneInfo['delegatedRun']>['steps'][number],
    input: AgentViewInput,
): string | undefined {
    if (step.agentId)
        return step.agentId;
    const run = input.agent.delegatedRun;
    const summaryMatch = run?.activeChildren?.find((child) => child.contractUnitId === step.id);
    if (summaryMatch)
        return summaryMatch.id;
    const unitParent = run?.contractId ? `unit:${run.contractId}:${step.id}` : undefined;
    const nodeMatch = input.agent.daemonChildren?.find((child) => {
        const raw = typeof child.raw === 'object' && child.raw !== null ? child.raw as Record<string, unknown> : undefined;
        return raw?.['contractUnitId'] === step.id || (unitParent !== undefined && child.parentId === unitParent);
    });
    return nodeMatch?.id;
}
function renderDelegatedWorkBody(lines: LineSink, input: AgentViewInput): void {
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    const run = input.agent.delegatedRun;
    const headline = run?.statusLine || run?.planningPhase || input.agent.progress || (input.agent.delegatedWorkId ? 'Running on the daemon...' : '');
    if (headline) {
        const statusRow = blankLine(input.width);
        const mark = delegatedGlyph(run?.state ?? run?.status ?? input.agent.status);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        let x = put(statusRow, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: true });
        put(statusRow, x + 1, end, truncateDisplay(headline, Math.max(0, end - x - 1)), { fg: t.text });
        lines.push(statusRow);
    }
    if (run?.planningPhase && run.planningPhase !== headline && !headline.includes(run.planningPhase)) {
        const phaseRow = blankLine(input.width);
        put(phaseRow, TEXT_X + 4, end, truncateDisplay(run.planningPhase, Math.max(0, end - TEXT_X - 4)), { fg: t.textMuted });
        lines.push(phaseRow);
    }
    if (run?.held) {
        const heldRow = blankLine(input.width);
        put(heldRow, TEXT_X + 2, end, truncateDisplay(`Held back: ${run.held}`, Math.max(0, end - TEXT_X - 2)), { fg: t.warning });
        lines.push(heldRow);
    }
    if (run && run.steps.length > 0) {
        lines.push(blankLine(input.width));
        const done = run.steps.filter((s) => s.status === 'passed' || s.status === 'completed').length;
        const header = blankLine(input.width);
        put(header, TEXT_X + 2, end, `Steps (${done}/${run.steps.length} done)`, { fg: t.textMuted, bold: true });
        lines.push(header);
        for (const step of run.steps) {
            const mark = delegatedGlyph(step.status);
            const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
            const row = blankLine(input.width);
            let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: mark.tone === 'active' });
            const titleText = step.title.replace(/\s+/g, ' ').trim();
            const metaParts = [
                step.role,
                step.model,
                step.status,
                step.activity,
                step.heardAt !== undefined && mark.tone === 'active' ? `heard ${formatElapsed(Math.max(0, input.now - step.heardAt))} ago` : undefined,
            ].filter(Boolean).join(' · ');
            const metaW = metaParts ? getDisplayWidth(metaParts) + 3 : 0;
            const titleRoom = Math.max(12, end - x - 1 - metaW);
            x = put(row, x + 1, end, truncateDisplay(titleText, titleRoom), { fg: mark.tone === 'active' ? t.text : t.textMuted });
            if (metaParts && x + 3 < end) {
                x = put(row, x + 1, end, '·', { fg: t.textFaint });
                put(row, x + 1, end, truncateDisplay(metaParts, Math.max(0, end - x - 1)), { fg: t.textFaint });
            }
            const matchedAgentId = matchStepAgentId(step, input);
            if (matchedAgentId)
                pushAgentClickBlock(input, lines.length, `step:${step.id}`, matchedAgentId, `${titleText} (${step.status})`);
            lines.push(row);
        }
    }
    renderDaemonChildrenSection(lines, input);
    if (run?.recentActivity && run.recentActivity.length > 0) {
        renderActivityRows(lines, input, 'Recent daemon activity', run.recentActivity, 12, input.agent.startedAt);
    }
    if (input.agent.delegatedWorkId) {
        lines.push(blankLine(input.width));
        const hint = blankLine(input.width);
        const contractSuffix = run?.contractId ? ` · contract ${run.contractId}` : '';
        put(hint, TEXT_X + 2, end, truncateDisplay(`Running on daemon (work ${input.agent.delegatedWorkId}${contractSuffix}) · Ctrl+G then m → Work and agents`, Math.max(0, end - TEXT_X - 2)), { fg: t.textFaint });
        lines.push(hint);
    }
}
/** The ◆ head row. */
function headRow(input: AgentViewInput): Line {
    const t = activeTokens();
    const line = createEmptyLine(input.width);
    for (const cell of line)
        cell.bg = '';
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    let x = put(line, TEXT_X, end, '◆', { fg: color, bold: true });
    // A chain owner is named for what it is, as its lane in main is.
    x = put(line, x + 1, end, input.agent.contract ? 'Contract' : input.agent.hostedLabel ?? input.agent.name, { fg: color, bold: true });
    const state = stateText(input.agent, input.parentName, input.now);
    const stateFg = state.tone === 'good' ? t.success : state.tone === 'bad' ? t.error : state.tone === 'warn' ? t.warning : t.textFaint;
    const task = input.agent.task.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
    // The state is kept whole; the task yields its room first.
    const stateW = getDisplayWidth(state.text) + 3;
    const taskRoom = end - x - 3 - stateW;
    if (task && taskRoom >= 8) {
        x = put(line, x + 1, end, '·', { fg: t.textFaint });
        x = put(line, x + 1, end, truncateDisplay(task, taskRoom), { fg: t.textMuted });
    }
    x = put(line, x + 1, end, '·', { fg: t.textFaint });
    put(line, x + 1, end, truncateDisplay(state.text, Math.max(0, end - x - 1)), { fg: stateFg });
    return line;
}
/** Every line of the agent view, top to bottom. */
export function createAgentViewRenderer(renderer: Pick<ReturnType<typeof createConversationRenderer>, 'drawConversationTurn' | 'appendConversationMessages'>, presentation?: WorkTreePresentation | undefined) {
    return function renderAgentView(input: AgentViewInput): Line[] {
        const t = activeTokens();
        // Rows are kept compact; the view builds cells only for the rows it shows (`slice` of the returned array).
        const buffer = new InfiniteBuffer();
        const lines = { push: (...more: Line[]): void => buffer.addLines(more), get length(): number { return buffer.getLineCount(); } };
        lines.push(headRow(input), createEmptyLine(input.width));
        const running = input.agent.contract ? contractIsActive(input.agent.contract) : input.agent.status === 'running' || input.agent.status === 'pending';
        const context: ConversationRenderContext = {
            history: buffer,
            blockRegistry: input.blocks ?? [],
            collapseState: input.collapse,
            errorLineRegistry: [],
            messageKindRegistry: new Map(),
            configManager: null,
            splashOptions: {},
            // The agent's own turns are live while the agent runs, not while main does.
            workTreeSources: { ...input.sources, turnActive: () => running, turnTiming: undefined },
            treeGlyphSet: input.glyphSet,
            focusId: null,
            frame: input.frame,
        };
        const isDaemonChild = Boolean(!input.agent.contract && input.messages.length === 0 && (input.agent.daemonNode || input.agent.daemonChildSummary));
        const hasDelegatedView = Boolean(
            input.agent.delegatedWorkId
            || input.agent.delegatedRun
            || input.agent.progress?.trim()
            || (input.agent.daemonChildren && input.agent.daemonChildren.length > 0),
        );
        if (input.agent.contract) {
            input.contentCache?.begin();
            const model = buildContractOwnerModel({ info: input.agent, sources: context.workTreeSources ?? {}, collapse: input.collapse, beadContentCache: input.contentCache, presentation });
            input.contentCache?.end();
            withLaneColorBase(input.colorIndex, () => {
                const drawn = renderer.drawConversationTurn(context, model, input.width);
                const base = lines.length;
                for (const line of drawn.lines)
                    lines.push(line);
                for (const block of drawn.blocks)
                    context.blockRegistry.push({ ...block, startLine: block.startLine + base });
            });
            renderDaemonChildrenSection(lines, input);
        }
        else if (input.messages.length > 0) {
            withLaneColorBase(input.colorIndex, () => {
                if (input.lineCache)
                    input.lineCache.renderInto(context, [...input.messages], input.width, [], 0, -1);
                else
                    renderer.appendConversationMessages(context, [...input.messages], input.width, []);
            });
        }
        else if (isDaemonChild) {
            renderDaemonChildBody(lines, input);
        }
        else if (hasDelegatedView) {
            renderDelegatedWorkBody(lines, input);
        }
        else {
            const note = blankLine(input.width);
            put(note, TEXT_X + 2, input.width - 3, running ? 'No transcript yet: the agent has not taken a turn.' : 'This agent left no transcript.', { fg: t.textFaint });
            lines.push(note);
        }
        for (const steer of input.queuedSteers) {
            lines.push(createEmptyLine(input.width));
            lines.push(...renderUserMessage(steer, input.width, { bg: t.backgroundPanel, text: t.text, bar: t.secondary }));
            const note = createEmptyLine(input.width);
            for (const cell of note)
                cell.bg = '';
            put(note, TEXT_X + 2, input.width - 3, '⧗ queued · it arrives at the agent\'s next turn', { fg: t.textFaint });
            lines.push(note);
        }
        return buffer.getAllLines();
    };
}
