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
import type { AgentLaneInfo, WorkTreeSources } from './work-tree-sources.js';
import { laneColor, withLaneColorBase } from './renderer/lane-graph-paint.js';
import type { TreeGlyphSetName } from './renderer/lane-graph-glyphs.js';
import { renderUserMessage } from './renderer/user-message.js';
import { activeTokens } from './renderer/theme.js';
import { formatElapsed } from './format.js';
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
function renderDaemonChildrenSection(lines: { push: (...more: Line[]) => void }, input: AgentViewInput): void {
    const children = input.agent.daemonChildren ?? [];
    const runChildren = input.agent.delegatedRun?.activeChildren ?? [];
    if (children.length === 0 && runChildren.length === 0)
        return;
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    lines.push(blankLine(input.width));
    const heading = blankLine(input.width);
    put(heading, TEXT_X + 2, end, 'Active daemon agents', { fg: t.textMuted, bold: true });
    lines.push(heading);
    const seen = new Set<string>();
    for (const child of children) {
        seen.add(child.id);
        const mark = delegatedGlyph(child.state);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        const row = blankLine(input.width);
        let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: mark.tone === 'active' });
        const raw = typeof child.raw === 'object' && child.raw !== null ? child.raw as Record<string, unknown> : undefined;
        const role = typeof raw?.['template'] === 'string' && raw['template'].trim() ? raw['template'].trim() : child.label;
        x = put(row, x + 1, end, truncateDisplay(role, 28), { fg: t.text, bold: true });
        if (child.model) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(child.model, 28), { fg: t.textMuted });
        }
        const elapsed = child.elapsedMs !== undefined
            ? formatElapsed(child.elapsedMs)
            : child.startedAt !== undefined
                ? formatElapsed(Math.max(0, input.now - child.startedAt))
                : undefined;
        const activity = child.currentActivity?.text?.trim() || child.state;
        if (activity) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(activity, Math.max(10, end - x - (elapsed ? elapsed.length + 4 : 1))), { fg: t.textFaint });
        }
        if (elapsed && x + 3 < end) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            put(row, x + 1, end, elapsed, { fg: t.textFaint });
        }
        lines.push(row);
    }
    for (const child of runChildren) {
        if (seen.has(child.id))
            continue;
        const mark = delegatedGlyph(child.state);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        const row = blankLine(input.width);
        let x = put(row, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: mark.tone === 'active' });
        x = put(row, x + 1, end, truncateDisplay(child.role || child.label, 28), { fg: t.text, bold: true });
        if (child.model) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(child.model, 28), { fg: t.textMuted });
        }
        const elapsed = child.elapsedMs !== undefined
            ? formatElapsed(child.elapsedMs)
            : child.startedAt !== undefined
                ? formatElapsed(Math.max(0, input.now - child.startedAt))
                : undefined;
        const activity = child.activity || child.state;
        if (activity) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            x = put(row, x + 1, end, truncateDisplay(activity, Math.max(10, end - x - (elapsed ? elapsed.length + 4 : 1))), { fg: t.textFaint });
        }
        if (elapsed && x + 3 < end) {
            x = put(row, x + 1, end, '·', { fg: t.textFaint });
            put(row, x + 1, end, elapsed, { fg: t.textFaint });
        }
        lines.push(row);
    }
}
function renderDelegatedWorkBody(lines: { push: (...more: Line[]) => void }, input: AgentViewInput): void {
    const t = activeTokens();
    const end = input.width - 3;
    const color = laneColor(input.colorIndex);
    const run = input.agent.delegatedRun;
    const headline = run?.statusLine || input.agent.progress || (input.agent.delegatedWorkId ? 'Running on the daemon...' : '');
    if (headline) {
        const statusRow = blankLine(input.width);
        const mark = delegatedGlyph(run?.state ?? run?.status ?? input.agent.status);
        const markFg = mark.tone === 'good' ? t.success : mark.tone === 'bad' ? t.error : mark.tone === 'warn' ? t.warning : mark.tone === 'active' ? color : t.textFaint;
        let x = put(statusRow, TEXT_X + 2, end, mark.glyph, { fg: markFg, bold: true });
        put(statusRow, x + 1, end, truncateDisplay(headline, Math.max(0, end - x - 1)), { fg: t.text });
        lines.push(statusRow);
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
            lines.push(row);
        }
    }
    renderDaemonChildrenSection(lines, input);
    if (input.agent.delegatedWorkId) {
        lines.push(blankLine(input.width));
        const hint = blankLine(input.width);
        const contractSuffix = run?.contractId ? ` · contract ${run.contractId}` : '';
        put(hint, TEXT_X + 2, end, truncateDisplay(`Running on daemon (work ${input.agent.delegatedWorkId}${contractSuffix}) · Ctrl+G then w opens Work`, Math.max(0, end - TEXT_X - 2)), { fg: t.textFaint });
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
