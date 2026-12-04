import type { RuntimeEventProvenance } from '@goodvibes/engine/platform/platform/runtime/bootstrap';
import { readTreeGlyphSet, TREE_GLYPHS_CONFIG_KEY } from '@goodvibes/engine/platform/platform/runtime/operations';
import { InfiniteBuffer } from './conversation-history.js';
import { createEmptyLine } from '@goodvibes/engine/platform/platform/types/grid';
import type { Line, Cell } from '@goodvibes/engine/platform/platform/types';
import type { SplashOptions } from './splash-lines.js';
import type { ToolCall, ToolResult } from '@goodvibes/engine/platform/platform/types';
import type { ProviderMessage, ContentPart } from '@goodvibes/engine/platform/platform/providers';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { NoticeMeta, TranscriptEventKind, TranscriptReadingOptions } from '@goodvibes/engine/platform/platform/core';
// SystemMessageKind imported from runtime directly to avoid cycle: conversation.ts → system-message-router.ts → conversation.ts
import type { SystemMessageKind } from '@goodvibes/engine/platform/platform/runtime/shell';
import { ConversationManager as PlatformConversationManager, isTranscriptNotice, type BlockMeta as PlatformBlockMeta, } from '@goodvibes/engine/platform/platform/core';
import type { BlockCopy, BlockMeta } from './work-tree-types.js';
import type { ConversationRenderContext } from './conversation-render-context.js';
import type { createConversationRenderer } from './conversation-rendering.js';
/** Notice publication remains owned by the exact history and sink until it settles. */
export type NoticeSink = (content: string, options: {
    readonly restored: boolean;
    readonly runtimeEvent?: RuntimeEventProvenance | undefined;
    /** The writer's declaration (addNotice); a sink shows it as given and reads nothing. */
    readonly notice?: NoticeMeta | undefined;
    /** The notice keyed `notice.key` is taken back (withdrawNotice): its entry is removed, nothing is recorded. */
    readonly withdraw?: boolean | undefined;
    readonly signal: AbortSignal;
}) => void | Promise<void>;
export interface TerminalConversationPresentation {
    readonly renderer: ReturnType<typeof createConversationRenderer>;
    readonly paragraphSpacing: boolean;
    readonly streamThrottleMs: number;
    readonly stickySplash: boolean;
}
import { JudgmentAuthorityRetiredError } from '@goodvibes/engine/errors';
import { MessageLineCache } from './conversation-line-cache.js';
import { SplashGateState } from './conversation-splash-state.js';
import { nearestBlock, resolveTranscriptEventLine, wrapToLine } from './conversation-event-navigation.js';
import { DisplayOnlyOutput } from './conversation-display-only.js';
import { SearchExpansionTracker } from './conversation-search-expansion.js';
import { renderMarkdown } from './renderer/markdown.js';
import type { WorkTreeSources } from './work-tree-sources.js';
import { renderStreamingContinuation } from './work-tree-render.js';
import { WorkTreeController } from './work-tree-focus.js';
import { isWorkTreeFoldKey } from './work-tree-focus.js';
import { type TreeGlyphSetName } from './renderer/lane-graph-glyphs.js';
import { probeUnicodeSupport } from './renderer/lane-graph-glyphs.js';
/**
 * TerminalConversationManager - terminal subclass of the platform's ConversationManager.
 * Adds InfiniteBuffer history, block registry, collapse state, width tracking,
 * dirty flag, display methods, splash screen, error/event navigation, and
 * Line[]-based rendering atop the platform's message management.
 */
// Re-export platform types for backward compatibility
export type { TokenUsage, ConversationMessageSnapshot, ConversationTitleSource, } from '@goodvibes/engine/platform/platform/core';
export type { PlatformBlockMeta };
// BlockMeta is defined in ./conversation-types.ts to avoid a circular dep
// with conversation-rendering.ts; re-exported here for backward compatibility.
export type { BlockMeta, BlockCopy };
// Import internal types needed for rendering helpers
import type { ConversationMessageSnapshot } from '@goodvibes/engine/platform/platform/core';
type Message = ConversationMessageSnapshot;
/**
 * `Orchestrator.usage`'s own type, re-exported under the name this module's
 * callers already use. It was four fields written out here, because the shape
 * was an inferred object literal on the class with no name to import; it has
 * one now.
 */
import type { OrchestratorUsageTotals } from '@goodvibes/engine/platform/platform/core';
export type { OrchestratorUsageTotals };
export { sumConversationUsage } from '@goodvibes/engine/platform/platform/core';
export class TerminalConversationManager extends PlatformConversationManager {
    public history = new InfiniteBuffer();
    /** Replacement identity for asynchronous presentation tied to this history. */
    private replacementGeneration = 0;
    public getReplacementGeneration(): number { return this.replacementGeneration; }
    /** Display-only output kept for redraw (conversation-display-only.ts). */
    private readonly displayOnly = new DisplayOnlyOutput();
    private _getWidth: () => number;
    /** Tracks the rendered width; a change invalidates the full history. */
    private lastRenderedWidth = 0;
    /** When true the buffer needs to be rebuilt before the next display. */
    private dirty = true;
    /** The only reason for `dirty` is the live repaint tick (work-tree-focus.ts): units that drew nothing live are reused as drawn. */
    private dirtyForLiveOnly = false;
    /** The history revision and display start the buffer was last built from. */
    private builtRevision = -1;
    private builtDisplayStart = -1;
    /**
     * Per-message Line[] cache. rebuildHistory() reuses cached lines for
     * messages whose complete render inputs are unchanged, so appending one message
     * to an N-message conversation no longer re-renders all N. A cache-served
     * rebuild is byte-identical to a cold one (pure memoisation).
     */
    private readonly lineCache: MessageLineCache<ConversationRenderContext>;
    /** Optional config manager for display settings. */
    private _configManager: ConfigManager | null = null;
    /** Collapse state: stable key (msg_N) -> collapsed (true = collapsed). */
    private collapseState: Map<string, boolean> = new Map();
    public readonly searchExpansion = new SearchExpansionTracker();
    /** Block registry: track rendered blocks for copy/apply. */
    protected blockRegistry: BlockMeta[] = [];
    /**
     * Absolute message index -> first rendered line index in the history buffer.
     * Keyed by the message's ABSOLUTE position in the full (unsliced) snapshot,
     * appendConversationMessages writes `messageLineRegistry[absoluteIdx]`, not the
     * slice-relative loop counter, so transcript-event navigation
     * (next/prevTranscriptEventLine), whose event.messageIndex is absolute, resolves
     * correctly even after clearDisplay() renders only a tail slice. Holes (indices
     * not currently rendered) read back as undefined and are filtered out by consumers.
     */
    private messageLineRegistry: number[] = [];
    /**
     * Registry of rendered line indices for system messages whose kind is
     * navigable (error-navigation worthy).
     *
     * Kind → navigable mapping:
     *   - 'system'      YES, generic/catch-all messages (failures, provider errors,
     *                         session events); the default for any un-prefixed message
     *   - 'wrfc'        YES, WRFC chain events (failures matter for navigation)
     *   - 'operational' NO , noisy tool/scan/plugin/MCP status; not worth jumping to
     *
     * This replaces the old /error/i substring test, which missed failure phrases
     * like "request failed" / "rate limited" and false-positived on benign info
     * text that happened to contain the word "error".
     */
    private errorLineRegistry: number[] = [];
    /** Maps message index → SystemMessageKind for system-role messages. */
    private messageKindRegistry: Map<number, SystemMessageKind> = new Map();
    /** Streaming block start line in history buffer (for incremental streaming update). */
    private streamingStartLine = -1;
    /**
     * Timestamp of the last renderMarkdown call during streaming.
     * Used to throttle full re-parses to the 16ms render coalescer cadence.
     * Reset to 0 on startStreamingBlock and finalizeStreamingBlock.
     */
    private _lastStreamRenderMs = 0;
    /**
     * Terminal width captured when the current streaming block was anchored.
     * If the width changes mid-stream, updateStreamingBlock forces a rebuild so
     * streamingStartLine is re-anchored to the new buffer (see rebuildHistory).
     * -1 when no stream is active.
     */
    private _streamWidth = -1;
    /**
     * Message index at the time of the last clearDisplay() call.
     * rebuildHistory() renders only messages at or after this index, so the
     * display stays blank for messages added before the clear while LLM history
     * is fully preserved. Persists until the messages are replaced (resetAll, replaceMessagesForLLM, fromJSON). rebuildHistory() never resets this value.
     */
    private _displayFromMessageIndex = 0;
    public suppressSplash: boolean = false;
    private noticeSink: NoticeSink | null = null;
    private noticeLifetime = new AbortController();
    private readonly noticePublications = new Set<Promise<void>>();
    private retireNoticePublications(): void {
        const previous = this.noticeLifetime;
        this.noticeLifetime = new AbortController();
        previous.abort();
    }
    /** Presentation reads belong to this history and end when it is replaced or disposed. */
    public captureHistoryReadingLifetime(): {
        readonly signal: AbortSignal;
        readonly assertCurrent: () => void;
    } {
        const lifetime = this.noticeLifetime;
        return { signal: lifetime.signal, assertCurrent: () => {
                if (lifetime.signal.aborted || this.noticeLifetime !== lifetime)
                    throw new JudgmentAuthorityRetiredError();
            } };
    }
    /** Reads the one message in place; nothing is copied. */
    private publishSystemNotice(index: number, restored: boolean, known: readonly Message[] = this.readMessagesInPlace()): void {
        const sink = this.noticeSink;
        if (!sink)
            return;
        const message = known[index];
        if (!message || message.role !== 'system')
            return;
        // The level stored with the line: the writer's declaration, else the
        // severity saved with an older line, else information. Nothing is read.
        const severity = message.presentation?.severity;
        const notice: NoticeMeta = message.notice ?? { level: severity === 'error' || severity === 'warning' ? severity : 'info' };
        try {
            const result = sink(message.content, { restored, runtimeEvent: message.runtimeEvent, notice, signal: this.noticeLifetime.signal });
            if (result) {
                // A failed publication leaves the line in the history; no unhandled rejection.
                const pending = Promise.resolve(result).catch(() => { });
                this.noticePublications.add(pending);
                void pending.then(() => this.noticePublications.delete(pending));
            }
        }
        catch { /* Keep the notice in conversation history until it can be read. */ }
    }
    /** Await actual ingestion when a caller needs the published notice history. */
    public async whenNoticesSettled(): Promise<void> {
        await Promise.all([...this.noticePublications]);
    }
    private usageHydrator: (() => void) | null = null;
    /** The shell's usage restore adapter, shared by every history replacement. */
    public setUsageHydrator(hydrate: () => void): void {
        this.usageHydrator = hydrate;
    }
    public splashOptions: SplashOptions = {};
    /** Run-sticky dismissal + the splash→transcript edge (conversation-splash-state.ts). */
    private readonly splashGate = new SplashGateState();
    /** Live facts the work tree reads (timings, agent lanes, waiting calls); see work-tree-sources.ts. */
    private workTreeSources: WorkTreeSources = {};
    /** Turn activity at the last build: a change forces a rebuild (a finished turn's header must drop "working"). */
    private builtWhileActive = false;
    /** Whether the terminal draws unicode (term-caps.ts); ascii work-tree glyphs when not. */
    private unicodeCapable = probeUnicodeSupport();
    /** Keyboard focus, live repaint and fold state of the work tree (work-tree-focus.ts). */
    public readonly workTree: WorkTreeController = new WorkTreeController({
        blocks: () => { this.flushHistory(); return this.blockRegistry; },
        collapseState: () => this.collapseState,
        markDirty: () => this.markDirty(),
        markLiveDirty: () => this.markLiveDirty(),
        noteUserTouch: (key) => this.searchExpansion.noteUserTouch(key),
        drewLive: () => this.lineCache.live,
    });
    constructor(getWidth: () => number = () => process.stdout.columns || 80, configManager: ConfigManager | undefined, private readonly presentation: TerminalConversationPresentation) {
        super();
        this._getWidth = getWidth;
        this._configManager = configManager ?? null;
        const renderer = presentation.renderer;
        this.lineCache = new MessageLineCache({
            buildTurnModel: renderer.buildConversationTurnModel,
            drawTurn: renderer.drawConversationTurn,
            drawMessage: renderer.renderConversationMessageUnit,
            messageKind: (context, index) => context.messageKindRegistry?.get(index),
            separator: presentation.paragraphSpacing ? 'prose' : 'all',
        });
    }
    /** Wire in a config manager after construction (e.g. from main.ts). */
    public setConfigManager(cm: ConfigManager): void {
        this._configManager = cm;
    }
    /** Update the width provider so shell layout can own transcript width. */
    public setWidthProvider(getWidth: () => number): void {
        this._getWidth = getWidth;
        this.markDirty();
    }
    // -------------------------------------------------------------------------
    // Overrides: add markDirty() to message mutations
    // -------------------------------------------------------------------------
    public override addUserMessage(content: string | ContentPart[]): void {
        super.addUserMessage(content);
        this.markDirty();
    }
    public override addAssistantMessage(content: string, opts?: {
        toolCalls?: ToolCall[] | undefined;
        reasoningContent?: string | undefined;
        reasoningSummary?: string | undefined;
        usage?: import('@goodvibes/engine/platform/platform/core').TokenUsage | undefined;
        model?: string | undefined;
        provider?: string | undefined;
    } | undefined): void {
        super.addAssistantMessage(content, opts);
        this.markDirty();
    }
    public override addToolResults(results: ToolResult[]): void {
        super.addToolResults(results);
        this.markDirty();
    }
    public override addEventNotice(content: string, runtimeEvent: RuntimeEventProvenance): void {
        // Clear any stale kind entry at the index this message will occupy.
        // undo() splices the tail of this.messages, freeing indices that ARE reused
        // by subsequent adds. Without this delete, a recycled index could carry a
        // stale kind (e.g. 'operational') and silently mis-classify the new message.
        const nextIndex = this.getMessageCount();
        this.messageKindRegistry.delete(nextIndex);
        super.addEventNotice(content, runtimeEvent);
        this.markDirty();
        // A cancelled response was stopped by the person; the turn's own row shows it, so it is not a notice.
        if (runtimeEvent.type !== 'TURN_CANCEL')
            this.publishSystemNotice(nextIndex, false);
    }
    public override addNotice(content: string, meta: NoticeMeta): void {
        const nextIndex = this.getMessageCount();
        if (meta.kind)
            this.messageKindRegistry.set(nextIndex, meta.kind);
        else
            this.messageKindRegistry.delete(nextIndex);
        super.addNotice(content, meta);
        this.markDirty();
        this.publishSystemNotice(nextIndex, false);
    }
    /**
     * A turn's failure and its retry line are rows of the transcript under the
     * turn (turn-failure-actions.ts); they are not published as notices, so they
     * are not counted among the notices.
     */
    public override addTurnFailure(failure: Parameters<PlatformConversationManager['addTurnFailure']>[0]): void {
        this.messageKindRegistry.delete(this.getMessageCount());
        super.addTurnFailure(failure);
        this.markDirty();
    }
    public override addTurnRetry(content: string): void {
        this.messageKindRegistry.delete(this.getMessageCount());
        super.addTurnRetry(content);
        this.markDirty();
    }
    public override addInputNotice(content: string, level?: Parameters<PlatformConversationManager['addInputNotice']>[1]): void {
        const nextIndex = this.getMessageCount();
        this.messageKindRegistry.delete(nextIndex);
        super.addInputNotice(content, level);
        this.markDirty();
        this.publishSystemNotice(nextIndex, false);
    }
    /** Another session took back this one's change: drawn in the transcript and published as a notice. */
    public override addWorkspaceNotice(content: string): void {
        const nextIndex = this.getMessageCount();
        this.messageKindRegistry.delete(nextIndex);
        super.addWorkspaceNotice(content);
        this.markDirty();
        this.publishSystemNotice(nextIndex, false);
    }
    /** A `!` command's output is drawn in the transcript only; it is not a notification. */
    public override addShellOutput(content: string, failed: boolean): void {
        this.messageKindRegistry.delete(this.getMessageCount());
        super.addShellOutput(content, failed);
        this.markDirty();
    }
    /** The keyed notice's condition ended: its entry leaves the notification history and the count. */
    public override withdrawNotice(key: string): void {
        const sink = this.noticeSink;
        if (!sink)
            return;
        try {
            const result = sink('', { restored: false, notice: { level: 'info', key }, withdraw: true, signal: this.noticeLifetime.signal });
            if (result)
                void Promise.resolve(result).catch(() => { });
        }
        catch { /* The entry stays; it is still true that the condition happened. */ }
    }
    /** Where system notices go (core/notices.ts); the transcript draws none but a turn's failure or retry and a `!` command's output (isTranscriptNotice). Absent in bare test conversations. */
    public setNoticeSink(sink: NoticeSink | null): void {
        this.retireNoticePublications();
        this.noticeSink = sink;
    }
    /**
     * addTypedSystemMessage - System message with an explicit kind tag, stored
     * in messageKindRegistry. Like every system message it is a notice: the
     * notice sink shows it, the transcript does not.
     */
    public addTypedSystemMessage(content: string, kind: SystemMessageKind, runtimeEvent?: RuntimeEventProvenance | undefined): void {
        const nextIndex = this.getMessageCount();
        this.messageKindRegistry.set(nextIndex, kind);
        // A line restating a runtime event takes that event's level; any other typed line is information.
        if (runtimeEvent)
            super.addEventNotice(content, runtimeEvent);
        else
            super.addNotice(content, { level: 'info', kind });
        this.markDirty();
        this.publishSystemNotice(nextIndex, false);
    }
    public override undo(): boolean {
        const result = super.undo();
        if (result) {
            this.retireNoticePublications();
            // undo() splices the messages tail at the last user-message index, meaning
            // freed indices CAN be reused by subsequent adds. Purge all registry entries
            // at or after the new message count so a recycled index cannot carry a stale
            // kind from the evicted turn (e.g. 'operational' mis-classifying a bare add
            // as non-navigable, or 'wrfc' wrongly making an operational message navigable).
            const postUndoCount = this.getMessageCount();
            for (const key of this.messageKindRegistry.keys()) {
                if (key >= postUndoCount)
                    this.messageKindRegistry.delete(key);
            }
            this.markDirty();
        }
        return result;
    }
    public override removeMessagesAfter(count: number, options: Parameters<PlatformConversationManager['removeMessagesAfter']>[1] = {}): void {
        if (count < this.getMessageCount())
            this.retireNoticePublications();
        super.removeMessagesAfter(count, options);
        this.markDirty();
    }
    public override redo(): boolean {
        const result = super.redo();
        if (result)
            this.markDirty();
        return result;
    }
    public override markLastUserMessageCancelled(beforeCount?: number | undefined): void {
        super.markLastUserMessageCancelled(beforeCount);
        this.markDirty();
    }
    // -------------------------------------------------------------------------
    // Streaming overrides: add rendering tracking
    // -------------------------------------------------------------------------
    /**
     * startStreamingBlock - Add a placeholder assistant message for incremental display.
     * Called when streaming begins.
     */
    public override startStreamingBlock(): void {
        super.startStreamingBlock();
        this.markDirty();
        // Record the line where the streaming block starts so updates can be incremental.
        // Reset the render throttle so the first delta always renders immediately.
        // The rebuild already treats the placeholder as streaming (its turn ends
        // without a blank row, the text continues under its spine), the same as a
        // rebuild later in the stream does.
        this.streamingStartLine = 0;
        this.flushHistory();
        // The streamed text starts above any display-only draws kept below it.
        this.streamingStartLine = this.history.getLineCount() - this.displayOnly.trailingLineCount;
        this._streamWidth = this._getWidth();
        this._lastStreamRenderMs = 0;
    }
    /**
     * updateStreamingBlock - Update the in-progress streaming block with accumulated content.
     * Called per-delta during streaming. Does NOT trigger a full rebuild, instead it
     * directly updates the history buffer from streamingStartLine onward.
     */
    public override updateStreamingBlock(content: string): void {
        super.updateStreamingBlock(content);
        this.streamedContent = content;
        // Incrementally update the history buffer instead of full rebuild.
        // Throttle renderMarkdown to the 16ms render-coalescer cadence to avoid
        // O(n) parse overhead on every delta token during streaming.
        if (this.streamingStartLine >= 0) {
            // If the terminal was resized mid-stream, force the pending width-change
            // rebuild now. rebuildHistory() re-anchors streamingStartLine to the new
            // buffer (see its streaming branch), so the incremental truncate below
            // targets the correct offset instead of a stale one.
            if (this._getWidth() !== this._streamWidth) {
                this.flushHistory();
            }
            const now = Date.now();
            if (now - this._lastStreamRenderMs >= this.presentation.streamThrottleMs) {
                this._lastStreamRenderMs = now;
                const width = this._getWidth();
                this.history.truncateToLine(this.streamingStartLine);
                this.history.addLines(this.streamingLines(content, width));
                this.displayOnly.drawTrailing(width, () => this.history.getLineCount());
            }
        }
    }
    /**
     * finalizeStreamingBlock - Remove the streaming placeholder.
     * The orchestrator calls addAssistantMessage immediately after with the final content.
     */
    public override finalizeStreamingBlock(): void {
        super.finalizeStreamingBlock();
        this.streamedContent = '';
        this.streamingStartLine = -1;
        this.displayOnly.resetTrailing();
        this._streamWidth = -1;
        this._lastStreamRenderMs = 0;
        this.markDirty();
    }
    /** The text of the reply streaming now, kept so an ended stream can stay on screen while it is checked. */
    private streamedContent = '';
    /** The display-only draw showing a held answer, while its completion check runs. */
    private heldReplySeq: number | undefined;
    /**
     * holdStreamingBlock - The streamed answer leaves the history (no request or
     * check reads it) but stays on screen, drawn display-only where it was, until
     * the answer is committed as a message or withdrawn.
     */
    public override holdStreamingBlock(): void {
        const content = this.streamedContent;
        this.finalizeStreamingBlock();
        this.releaseHeldReply();
        if (!content)
            return;
        this.heldReplySeq = this.displayOnly.keep(this.getMessageCount(), (width) => { this.history.addLines(this.streamingLines(content, width)); });
        this.markDirty();
    }
    /** The interrupted reply stays drawn where it was, display-only, with a line saying it was cut off. */
    public override keepInterruptedReply(content: string): void {
        this.displayOnly.keep(this.getMessageCount(), (width) => {
            this.history.addLines(this.streamingLines(`${content.trimEnd()}\n\n*(interrupted: this reply was not finished and the model will not see it)*`, width));
        });
        this.markDirty();
    }
    public override releaseHeldReply(): void {
        if (this.heldReplySeq === undefined)
            return;
        this.displayOnly.remove(this.heldReplySeq);
        this.heldReplySeq = undefined;
        this.markDirty();
    }
    // -------------------------------------------------------------------------
    // Overrides: reset / replace / branch operations that also affect display
    // -------------------------------------------------------------------------
    /**
     * resetAll - Clear both the display buffer and all conversation messages.
     * This is a full reset; the LLM context is wiped.
     */
    public override resetAll(): void {
        this.retireNoticePublications();
        this.replacementGeneration++;
        super.resetAll();
        this.history.clear();
        this.lineCache.clear();
        this.lastRenderedWidth = 0;
        this.dirty = true;
        this.collapseState.clear();
        this.blockRegistry = [];
        this.messageLineRegistry = [];
        this.errorLineRegistry = [];
        this.messageKindRegistry = new Map();
        this.streamingStartLine = -1;
        this.displayOnly.drop();
        this.workTree.reset();
        this._displayFromMessageIndex = 0; // full reset, show everything on next render
    }
    /** Compaction's replace: the platform keeps every kept message whole (tool calls, model, reasoning); the display rebuilds. */
    public override replaceMessagesForLLM(newMessages: ProviderMessage[]): void {
        this.retireNoticePublications();
        super.replaceMessagesForLLM(newMessages);
        this.history.clear();
        this.lineCache.clear();
        this.lastRenderedWidth = 0;
        this.dirty = true;
        this.messageKindRegistry = new Map();
        this.dropIndexKeyedView(true);
    }
    /**
     * Fold decisions, turn endings, the display start and message kinds are all keyed by message
     * index. When the messages are replaced wholesale those indices name other messages, so the
     * old entries would land on the wrong turn.
     */
    private dropIndexKeyedView(persist: boolean): void {
        for (const key of [...this.collapseState.keys()])
            if (isWorkTreeFoldKey(key))
                this.collapseState.delete(key);
        this.workTree.reset();
        // A resume replaces messages before the session id moves on, so only a same-session replace may save.
        if (persist)
            this.workTree.notifyFoldChange();
        this._displayFromMessageIndex = 0;
    }
    /**
     * switchBranch - Replace the active messages with the stored branch snapshot.
     * Returns true on success, false if the branch does not exist.
     */
    public override switchBranch(name: string): boolean {
        const already = name === this.getCurrentBranch();
        const result = super.switchBranch(name);
        if (result && !already) {
            this.retireNoticePublications();
            this.replacementGeneration++;
            // The other branch's turns sit at these indices now; folds, outcomes and kinds keyed to the old ones must not follow.
            this.messageKindRegistry = new Map();
            this.dropIndexKeyedView(true);
            this.markDirty();
        }
        return result;
    }
    /**
     * mergeBranch - Append all messages from the named branch that come after
     * the fork point.
     * Returns true on success, false if the branch does not exist or the two
     * histories diverged (see checkBranchMerge to tell which).
     */
    public override mergeBranch(name: string): boolean {
        const result = super.mergeBranch(name);
        if (result)
            this.markDirty();
        return result;
    }
    public override navigateToTreeNode(
        nodeId: string,
        options?: {
            readonly summarizeAbandoned?: boolean | undefined;
            readonly customSummary?: string | undefined;
            readonly editUserMessage?: boolean | undefined;
        },
    ): { readonly navigated: boolean; readonly branchSummary?: string | undefined; readonly prefillPrompt?: string | undefined } {
        const result = super.navigateToTreeNode(nodeId, options);
        if (result.navigated) {
            this.retireNoticePublications();
            this.replacementGeneration++;
            this.messageKindRegistry = new Map();
            this.dropIndexKeyedView(true);
            this.markDirty();
        }
        return result;
    }
    /**
     * fromJSON - Restore conversation from persisted data.
     */
    public override fromJSON(data: {
        messages: Message[];
        branches?: Record<string, Message[]> | undefined;
        currentBranch?: string | undefined;
        title?: string | undefined;
        titleSource?: import('@goodvibes/engine/platform/platform/core').ConversationTitleSource | undefined;
        tree?: import('@goodvibes/engine/platform/platform/sessions').SessionTreeState | undefined;
    }): void {
        this.retireNoticePublications();
        this.replacementGeneration++;
        super.fromJSON(data);
        this.messageKindRegistry = new Map();
        this.dropIndexKeyedView(false);
        this.usageHydrator?.();
        // The restored history is a copy of data.messages, index for index; reading the input copies nothing.
        const saved = data.messages ?? [];
        for (let index = 0; index < saved.length; index++) {
            const message = saved[index]!;
            if (message.role === 'system' && message.notice?.kind)
                this.messageKindRegistry.set(index, message.notice.kind);
        }
        // A restored session's notices go back into the history (not counted as unread).
        if (this.noticeSink) {
            const restored = this.readMessagesInPlace();
            for (let index = 0; index < restored.length; index++)
                this.publishSystemNotice(index, true, restored);
        }
        // Output printed over the conversation this one replaces is not about it.
        this.displayOnly.drop();
        this.history.clear();
        this.lineCache.clear();
        this.lastRenderedWidth = 0;
        this.dirty = true;
    }
    // -------------------------------------------------------------------------
    // Terminal display methods
    // -------------------------------------------------------------------------
    public getDisplayBlocks(): Line[] {
        this.flushHistory();
        return this.history.getAllLines();
    }
    /**
     * clearLineCache - Drop every cached per-message Line[] and force a full cold
     * re-render on the next display. The rendered output is unchanged (the cache is
     * a pure memoisation); this only discards the reuse, e.g. to reclaim memory or
     * to assert cache/cold equivalence in tests.
     */
    public clearLineCache(): void {
        this.lineCache.clear();
        this.dirty = true;
    }
    /**
     * getLineCacheSize - Number of per-message Line[] entries currently retained.
     * The cache mark-and-sweeps to the visible message set on every rebuild, so
     * this is bounded by what is on screen, exposed for memory-hygiene assertions.
     */
    public getLineCacheSize(): number {
        return this.lineCache.size;
    }
    /**
     * rebuildHistory - Full rebuild. Called when width changes or on first render.
     * For incremental appends use flushHistory().
     */
    public rebuildHistory(): void {
        this.history.clear();
        this.blockRegistry = [];
        this.messageLineRegistry = [];
        this.errorLineRegistry = [];
        // messageKindRegistry is NOT cleared here: kind info is set at add-time
        // and must survive width-change rebuilds.
        const width = this._getWidth();
        const revision = this.revisionSource.revision();
        // Same history, same display start, same width, and only the repaint tick asked: settled units keep their rows.
        const settled = this.dirtyForLiveOnly && revision === this.builtRevision && this._displayFromMessageIndex === this.builtDisplayStart && width === this.lastRenderedWidth;
        this.lastRenderedWidth = width;
        this.dirty = false;
        this.dirtyForLiveOnly = false;
        this.builtRevision = revision;
        this.builtDisplayStart = this._displayFromMessageIndex;
        this.builtWhileActive = this.workTreeSources.turnActive?.() ?? false;
        this.displayOnly.resetTrailing();
        // Read in place: the display walks the history on every dirty frame, and a copy of it is what that walk used to cost.
        const snapshot = this.readMessagesInPlace();
        // During streaming, the in-progress placeholder (always the last message) is
        // rendered here as EMPTY; the incremental streaming path (updateStreamingBlock)
        // owns its content. This keeps streamingStartLine valid across width-change
        // rebuilds, otherwise the placeholder would be re-rendered with its content at
        // the new width while streamingStartLine still pointed into the old buffer.
        const lastMsg = snapshot[snapshot.length - 1];
        const isStreaming = this.streamingStartLine >= 0 && lastMsg?.role === 'assistant';
        const renderSnapshot = isStreaming
            ? [...snapshot.slice(0, -1), { ...lastMsg, content: '' } as Message]
            : snapshot;
        // When _displayFromMessageIndex > 0, clearDisplay() was called. Only render
        // messages added after the clear, the pre-clear history stays off-screen.
        const displayStart = this._displayFromMessageIndex;
        const visibleSnapshot = displayStart > 0 ? renderSnapshot.slice(displayStart) : renderSnapshot;
        // Tool and system messages are not transcript content: a system message is
        // a notice (the notification history, see core/notices.ts),
        // except the lines the transcript draws itself (isTranscriptNotice).
        const hasDisplayMessage = visibleSnapshot.some((m) => (m.role !== 'tool' && m.role !== 'system') || isTranscriptNotice(m));
        if (!hasDisplayMessage && displayStart === 0 && !this.suppressSplash && !this.splashGate.dismissed && (this.presentation.stickySplash || this.displayOnly.count === 0)) {
            this.addSplashScreen(width);
            this.splashGate.enter();
            return;
        }
        this.splashGate.leave(); // latches the splash→transcript edge for consumeSplashTransition()
        // The in-progress streaming placeholder (rendered EMPTY above via
        // renderSnapshot) is left uncached: its content mutates in place per delta and
        // the incremental streaming path (updateStreamingBlock) owns it.
        const streamingPlaceholderAbsIdx = isStreaming ? snapshot.length - 1 : -1;
        // Display-only draws go back where they were printed: after the unit that
        // holds the last message that existed then. The turn still streaming is
        // last and its text continues below it, so what follows it waits.
        const kept = this.displayOnly.cursor(width);
        kept.through(displayStart - 1);
        this.appendMessages(visibleSnapshot, width, displayStart, streamingPlaceholderAbsIdx, (last, streaming) => { if (!streaming)
            kept.through(last); }, settled);
        if (!isStreaming)
            kept.through(Number.POSITIVE_INFINITY);
        if (isStreaming) {
            // Re-anchor the streaming block to the freshly rebuilt buffer and re-render
            // the in-progress content at the current width, mirroring startStreamingBlock.
            this.streamingStartLine = this.history.getLineCount();
            this._streamWidth = width;
            this._lastStreamRenderMs = 0;
            const streamingContent = lastMsg?.content;
            if (typeof streamingContent === 'string' && streamingContent.length > 0) {
                this.history.addLines(this.streamingLines(streamingContent, width));
            }
            kept.trailStreamed(() => this.history.getLineCount()); // printed this turn: below the streamed text
        }
    }
    /** Keep a display-only draw and draw it now (below streamed text while streaming; over the splash, it retires the splash). */
    private recordDisplayOnly(draw: (width: number) => void): void {
        const seq = this.displayOnly.keep(this.getMessageCount(), draw);
        if (this.splashGate.showing) {
            if (!this.presentation.stickySplash)
                return this.markDirty();
            if (this.splashGate.dismiss())
                return this.rebuildHistory();
        }
        const before = this.history.getLineCount();
        draw(this._getWidth());
        this.displayOnly.noteDrawn(seq, this.history.getLineCount() - before, this.streamingStartLine >= 0);
    }
    /** Display-only draws kept for redraw (all of them until the conversation is cleared). */
    public getDisplayOnlyCount(): number { return this.displayOnly.count; }
    /**
     * flushHistory - Incremental update. Appends only newly added messages.
     * Falls back to a full rebuild when the terminal width has changed.
     */
    public flushHistory(): void {
        const currentWidth = this._getWidth();
        if ((this.workTreeSources.turnActive?.() ?? false) !== this.builtWhileActive)
            this.markDirty();
        if (!this.dirty && currentWidth === this.lastRenderedWidth)
            return;
        this.rebuildHistory();
    }
    public invalidateRenderedLines(): void { this.markDirty(); }
    private markDirty(): void {
        this.dirty = true;
        this.dirtyForLiveOnly = false;
    }
    /** The repaint tick: a rebuild is due, but nothing but the live rows moved unless something else marks the transcript dirty too. */
    private markLiveDirty(): void {
        if (this.dirty)
            return;
        this.dirty = true;
        this.dirtyForLiveOnly = true;
    }
    private renderingContext() {
        return {
            history: this.history,
            blockRegistry: this.blockRegistry,
            collapseState: this.collapseState,
            errorLineRegistry: this.errorLineRegistry,
            messageKindRegistry: this.messageKindRegistry as ReadonlyMap<number, SystemMessageKind>,
            configManager: this._configManager,
            splashOptions: this.splashOptions,
            systemNotices: 'elsewhere' as const,
            isRuntimeMessage: (index: number) => this.isRuntimeMessage(index),
            workTreeSources: this.workTreeSources,
            treeGlyphSet: this.treeGlyphSet(),
            focusId: this.workTree.focus,
            frame: this.workTree.frame,
        };
    }
    /** The work tree's glyph set: display.treeGlyphs, ascii on a terminal without unicode. */
    private treeGlyphSet(): TreeGlyphSetName {
        return readTreeGlyphSet(key => key === TREE_GLYPHS_CONFIG_KEY
            ? Reflect.get(this._configManager?.getRaw().display ?? {}, 'treeGlyphs')
            : undefined, this.unicodeCapable);
    }
    /** Streaming text: under the spine of the turn it belongs to when there is one, else full width. */
    private streamingLines(content: string, width: number): Line[] {
        const tail = this.lineCache.lastTail;
        if (!tail)
            return renderMarkdown(content, width, { isStreaming: true });
        return renderStreamingContinuation(content, width, tail, this.treeGlyphSet(), this.presentation.paragraphSpacing);
    }
    /**
     * Render a slice of messages into the history buffer.
     *
     * @param msgIndexOffset - Absolute index of messages[0] in the full snapshot.
     *   Must equal displayStart when rendering a post-clearDisplay slice so that
     *   the renderer can resolve messageKindRegistry keys (which are absolute)
     *   from its slice-relative loop counter.
     */
    private appendMessages(messages: readonly Message[], width: number, msgIndexOffset = 0, streamingPlaceholderAbsIdx = -1, afterUnit?: ((lastIndex: number, streaming: boolean) => void) | undefined, settled = false): void {
        this.lineCache.renderInto(this.renderingContext(), messages, width, this.messageLineRegistry, msgIndexOffset, streamingPlaceholderAbsIdx, afterUnit, settled);
    }
    // -------------------------------------------------------------------------
    // Work tree (see work-tree-model.ts / work-tree-focus.ts)
    // -------------------------------------------------------------------------
    /** Live facts the work tree draws: timings, agent lanes, the call a prompt is holding. */
    public setWorkTreeSources(sources: WorkTreeSources): void { this.workTreeSources = sources; this.markDirty(); }
    // An agent view (core/agent-view-render.ts) draws with main's sources, glyphs and the agent's lane color.
    public getWorkTreeSources(): WorkTreeSources { return this.workTreeSources; }
    public getTreeGlyphSet(): TreeGlyphSetName { return this.treeGlyphSet(); }
    public laneColorOf(agentId: string): number | undefined { return this.getBlockRegistry().find((b) => b.workTree?.kind === 'lane' && b.workTree.agentId === agentId)?.workTree?.colorIndex; }
    /** Override the unicode probe (tests, and a terminal the caller knows better). */
    public setUnicodeCapable(capable: boolean): void { this.unicodeCapable = capable; this.markDirty(); }
    /** Find the nearest block to a given line index, optionally filtered by type. */
    public findNearestBlock(lineIndex: number, typeFilter?: string | undefined): BlockMeta | null { return nearestBlock(this.blockRegistry, lineIndex, typeFilter); }
    /** isCollapsed - Returns whether the block at blockIndex is collapsed. */
    public isCollapsed(blockIndex: number): boolean {
        const block = this.blockRegistry[blockIndex];
        return block ? this.collapsedNow(block) : false;
    }
    /** Current collapse of a block: an unset bead key is a closed bead; everything else defaults open. */
    private collapsedNow(block: BlockMeta): boolean {
        const stored = this.collapseState.get(block.collapseKey);
        return block.workTree?.kind === 'bead' ? stored !== false : stored ?? false;
    }
    /**
     * getBlockContentAtLine - Find the nearest block to the given line index.
     * Returns the raw content of the block, or null if not found.
     */
    public getBlockContentAtLine(lineIndex: number): string | null {
        return this.findNearestBlock(lineIndex)?.rawContent ?? null;
    }
    /**
     * getDiffAtLine - Find the diff block nearest the given line index.
     * Returns file path and original/updated content for applying.
     */
    public getDiffAtLine(lineIndex: number): {
        filePath: string;
        original: string;
        updated: string;
        unsupported?: string;
    } | null {
        const nearest = this.findNearestBlock(lineIndex, 'diff');
        if (!nearest || !nearest.filePath)
            return null;
        const diff = { filePath: nearest.filePath, original: nearest.diffOriginal ?? '', updated: nearest.diffUpdated ?? '' };
        return nearest.unsupported === undefined ? diff : { ...diff, unsupported: nearest.unsupported };
    }
    /**
     * toggleCollapseAtLine - Toggle the collapse state of the nearest block to the given line.
     * Triggers a rebuild. Returns the blockIndex toggled, or -1 if none found.
     */
    public toggleCollapseAtLine(lineIndex: number): number {
        const nearest = this.findNearestBlock(lineIndex);
        if (!nearest)
            return -1;
        const current = this.collapsedNow(nearest);
        this.collapseState.set(nearest.collapseKey, !current);
        this.searchExpansion.noteUserTouch(nearest.collapseKey);
        this.markDirty();
        if (isWorkTreeFoldKey(nearest.collapseKey))
            this.workTree.notifyFoldChange();
        return nearest.blockIndex;
    }
    /** First rendered line for message `absoluteIdx` (undefined if never
     *  rendered). For a folded tool-group member this is the group's own
     *  header line, not the following message's position, see
     *  messageLineRegistry's doc. Flushes history if dirty. */
    public getMessageLine(absoluteIdx: number): number | undefined {
        this.flushHistory();
        return this.messageLineRegistry[absoluteIdx];
    }
    /** Set a collapseKey's state directly, bypassing block lookup, needed for
     *  a key with no BlockMeta yet (a folded tool-group member's own
     *  `msg_<idx>` key only becomes a real block once its group expands). */
    public setCollapsed(collapseKey: string, collapsed: boolean): void {
        this.collapseState.set(collapseKey, collapsed);
        this.markDirty();
    }
    /** Returns a read-only view of the block registry for external consumers. */
    public getBlockRegistry(): readonly BlockMeta[] {
        return this.blockRegistry;
    }
    /**
     * Number of leading history lines that are finalized and immutable right now.
     * While streaming or while an active turn's tool/work-tree blocks are mutating,
     * lines from the first mutable block onward stay outside this prefix so inline
     * renderers (`--inline` / `--accessible`) keep them in the mutable inline area
     * instead of permanently committing truncated lines to native scrollback.
     */
    public getImmutableHistoryLineCount(): number {
        const total = this.history.getLineCount();
        let limit = total;
        if (this.streamingStartLine >= 0 && this.streamingStartLine < limit) {
            limit = this.streamingStartLine;
        }
        if (this.workTreeSources.turnActive?.()) {
            const count = this.getMessageCount();
            let lastUserIdx = -1;
            for (let i = count - 1; i >= 0; i--) {
                if (this.getMessageAt(i)?.role === 'user') {
                    lastUserIdx = i;
                    break;
                }
            }
            if (lastUserIdx >= 0) {
                for (let i = lastUserIdx + 1; i < count; i++) {
                    const lineStart = this.messageLineRegistry[i];
                    if (lineStart !== undefined && lineStart >= 0 && lineStart < limit) {
                        limit = lineStart;
                        break;
                    }
                }
            }
        }
        return Math.max(0, limit);
    }
    /**
     * getErrorLines - Returns line indices in the rendered history buffer for
     * system messages whose kind is navigable (see NAVIGABLE_KINDS in
     * conversation-rendering.ts: 'system' and 'wrfc'). Operational messages
     * are excluded regardless of message text. Triggers a history flush if dirty.
     */
    public getErrorLines(): number[] {
        this.flushHistory();
        return [...this.errorLineRegistry];
    }
    /**
     * nextErrorLine - Find the next error line after currentLine (wraps around).
     * Returns -1 if there are no error lines.
     */
    public nextErrorLine(currentLine: number): number { return wrapToLine(this.getErrorLines(), currentLine, 'next'); }
    /**
     * prevErrorLine - Find the previous error line before currentLine (wraps around).
     * Returns -1 if there are no error lines.
     */
    public prevErrorLine(currentLine: number): number { return wrapToLine(this.getErrorLines(), currentLine, 'prev'); }
    public async nextTranscriptEventLine(currentLine: number, kind: TranscriptEventKind | 'all' = 'all', options: TranscriptReadingOptions = {}): Promise<number> {
        this.flushHistory();
        const index = await this.getTranscriptEventIndex(options);
        options.lifetime?.assertCurrent();
        this.flushHistory();
        return resolveTranscriptEventLine(index.events, kind, this.messageLineRegistry, currentLine, 'next');
    }
    public async prevTranscriptEventLine(currentLine: number, kind: TranscriptEventKind | 'all' = 'all', options: TranscriptReadingOptions = {}): Promise<number> {
        this.flushHistory();
        const index = await this.getTranscriptEventIndex(options);
        options.lifetime?.assertCurrent();
        this.flushHistory();
        return resolveTranscriptEventLine(index.events, kind, this.messageLineRegistry, currentLine, 'prev');
    }
    public setSplashSuppressed(suppressed: boolean): void {
        if (this.suppressSplash === suppressed)
            return;
        this.suppressSplash = suppressed;
        this.markDirty();
    }
    /** Retire the splash for the run: a chat submission does it (SplashGateState). */
    /** Retire the splash; rebuilt now (not marked dirty) so a command's output logged in the same tick survives the next frame. */
    public dismissSplash(): void { if (this.splashGate.dismiss() && this.splashGate.showing)
        this.rebuildHistory(); }
    /** True while the conversation area is showing the splash (the shell centers it). */
    public isSplashShowing(): boolean { return this.splashGate.showing; }
    /** True once, on the frame the splash gives way to transcript content. */
    public consumeSplashTransition(): boolean { return this.splashGate.consumeTransition(); }
    private addSplashScreen(width: number): void {
        this.presentation.renderer.addConversationSplashScreen(this.renderingContext(), width);
    }
    public textToLines(text: string, width: number, style: Partial<Cell> = {}): Line[] {
        return this.presentation.renderer.conversationTextToLines(text, width, style);
    }
    /** Print display-only text into the transcript (never a message); it survives every rebuild. */
    public log(text: string, style: Partial<Cell> = {}, indent = '      '): void {
        this.recordDisplayOnly((width) => this.presentation.renderer.logConversationText(this.renderingContext(), width, text, style, indent));
    }
    /**
     * Display-only text that later calls replace where it stands (a progress line): returns the
     * function that sets its new text. The line keeps its place among the messages around it.
     */
    public logLive(text: string, style: Partial<Cell> = {}, indent = '      '): (next: string) => void {
        const shown = { text };
        this.recordDisplayOnly((width) => this.presentation.renderer.logConversationText(this.renderingContext(), width, shown.text, style, indent));
        return (next: string) => {
            if (next === shown.text)
                return;
            shown.text = next;
            this.markDirty();
        };
    }
    /** Persistent display-only prose, rewrapped at the current width on every rebuild. */
    public logWrapped(text: string, style: Partial<Cell> = {}): void {
        this.recordDisplayOnly((width) => this.history.addLines(this.presentation.renderer.conversationTextToLines(text, width, style)));
    }
    /**
     * Display-only prose that is one transcript block: the copy key copies `copy.text`, not the
     * lines shown, and bookmarking or saving it keeps the lines shown. Rewrapped on every rebuild.
     * The block takes the transcript's focus (focusedBlockLine).
     */
    public logBlock(text: string, copy: BlockCopy, style: Partial<Cell> = {}): void {
        const collapseKey = `display_block_${++this.displayBlockSeq}`;
        this.recordDisplayOnly((width) => {
            const lines = this.presentation.renderer.conversationTextToLines(text, width, style);
            const startLine = this.history.getLineCount();
            this.history.addLines(lines);
            this.blockRegistry.push({ type: 'tool', rawContent: text, blockIndex: this.blockRegistry.length, startLine, lineCount: lines.length, collapseKey, title: copy.name, copy });
        });
        this.blockFocus = { key: collapseKey, messageCount: this.getMessageCount() };
    }
    private displayBlockSeq = 0;
    /** The block printed by logBlock keeps the transcript's focus until the person scrolls or the conversation moves on. */
    private blockFocus: { readonly key: string; readonly messageCount: number } | null = null;
    /**
     * Where block actions (copy, bookmark, save) act while a block holds the transcript's focus:
     * its first line; null when no block holds it (they act on the block nearest the top line).
     */
    public focusedBlockLine(): number | null {
        const focus = this.blockFocus;
        if (!focus) return null;
        if (this.getMessageCount() !== focus.messageCount) {
            this.blockFocus = null;
            return null;
        }
        this.flushHistory();
        const block = this.blockRegistry.find((entry) => entry.collapseKey === focus.key);
        if (!block) {
            this.blockFocus = null;
            return null;
        }
        return block.startLine;
    }
    /** The person moved the transcript: block actions follow the top line again. */
    public releaseBlockFocus(): void { this.blockFocus = null; }
    /**
     * logToolResultBlock - Append a single tool-call-styled result line to the display
     * history only (never touches the LLM message list), so a slash command's subprocess
     * result (e.g. /test) renders visually identical to a real tool-call result without
     * leaking into model context.
     */
    public logToolResultBlock(toolCall: ToolCall, status: 'done' | 'error', resultSummary: string, durationMs: number, errorMsg?: string | undefined): void {
        this.recordDisplayOnly((width) => this.presentation.renderer.logConversationToolResult(this.renderingContext(), width, toolCall, status, resultSummary, durationMs, errorMsg));
        this.markDirty();
    }
    /**
     * clearDisplay - Clear the visual history buffer without touching the LLM context messages.
     * The next render will show a blank conversation area. Subsequent message additions
     * rebuild the display incrementally from that point forward.
     *
     * Contract:
     * - getDisplayBlocks() returns an empty array immediately after this call.
     * - getMessageSnapshot() is unaffected, full LLM history is preserved.
     * - resetAll() (which clears both display and messages) continues to work.
     * - rebuildHistory() can be called by callers that need a full display rebuild.
     */
    public clearDisplay(): void {
        this.history.clear();
        this.displayOnly.drop();
        this.blockRegistry = [];
        this.blockFocus = null;
        this.messageLineRegistry = [];
        this.errorLineRegistry = [];
        // messageKindRegistry is NOT cleared here. The underlying messages array is
        // preserved by clearDisplay(); kind entries for pre-clear messages are harmless
        // because those messages are hidden by _displayFromMessageIndex and never rendered.
        // Clearing the registry would cause kind loss for pre-clear messages; if
        // resetAll() later restores displayStart to 0, those messages re-render
        // and their kind entries must still be present to suppress navigation.
        // Advance _displayFromMessageIndex to exclude all current messages from display.
        // rebuildHistory() will only render messages added AFTER this point.
        this._displayFromMessageIndex = this.getMessageCount();
        this.dirty = false;
        // Do NOT re-render here, display stays blank until the next message is added.
        // The lastRenderedWidth is kept so subsequent appends use the correct width.
    }
    public noteUserTouch(key: string): void { this.searchExpansion.noteUserTouch(key); }
    public markSearchExpanded(key: string): void { this.searchExpansion.markSearchExpanded(key); }
    public restoreSearchExpansions(): void { this.searchExpansion.restoreOnto(this); }
}
export { parseDiffForApply } from '@goodvibes/engine/platform/platform/core';
