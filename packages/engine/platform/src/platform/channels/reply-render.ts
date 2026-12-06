/**
 * Rendering for channel replies: runtime event -> render event -> message body.
 *
 * Split out of reply-pipeline.ts so the pipeline holds the delivery decisions
 * (what to send, when, once) and this module holds the text decisions (what a
 * given surface is allowed to show, and how it reads).
 */
import type { RuntimeEventEnvelope, AnyRuntimeEvent } from '../runtime/events/index.js';
import { splitInlineReasoning } from '../providers/inline-reasoning.js';
import { stripProseCompletionReport } from './completion-report-prose.js';
import { isOwnerFacingRenderEvent, type ChannelRenderAudience } from './render-audience.js';
import {
  describeContractStatus,
  finishWorkstreamLabel,
  rememberWorkstreamLabel,
  workstreamLabel,
  workstreamLabelInline,
  workstreamPlaceSuffix,
} from './workstream-labels.js';
import type {
  ChannelRenderEvent,
  ChannelRenderPhase,
  ChannelRenderPolicy,
  ChannelReasoningVisibility,
} from './types.js';

/**
 * `value` within `limit` characters. A cut says it is one and how much it left
 * out, in the words the delivery cut uses (delivery/shared.ts fitForSurface),
 * on the same line so a one-line status stays one line; never a bare ellipsis.
 */
export function trimText(value: string, limit: number): string {
  const normalized = value.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= limit) return normalized;
  const marker = (omitted: number): string => ` [shortened: ${omitted} characters not shown]`;
  const kept = normalized.slice(0, Math.max(0, limit - marker(normalized.length).length)).trimEnd();
  return `${kept}${marker(normalized.length - kept.length)}`;
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * The human summary of an agent completion report, or null if this is not one.
 *
 * Keyed off the report's OWN discriminators, `version: 1` plus a non-empty
 * `archetype` (see agents/completion-report.ts), never off "this text looks
 * like JSON", so an answer that legitimately is JSON is left untouched.
 */
function readCompletionReportSummary(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const report = value as Record<string, unknown>;
  if (report['version'] !== 1) return null;
  const archetype = report['archetype'];
  if (typeof archetype !== 'string' || archetype.trim().length === 0) return null;
  const summary = typeof report['summary'] === 'string' ? report['summary'].trim() : '';
  if (summary.length > 0) return summary;
  const result = typeof report['result'] === 'string' ? report['result'].trim() : '';
  if (result.length > 0) return result;
  return `${archetype.trim()} finished.`;
}

interface CompletionReportSpan {
  readonly start: number;
  readonly end: number;
  readonly summary: string;
}

/**
 * Locate a completion-report payload inside a body, as a character span.
 *
 * Mirrors the two extraction strategies agents/completion-report.ts uses to
 * READ the report (fenced ```json block, then brace-counting from `"version"`)
 * so the channel recognises exactly what the contract runner recognises.
 */
function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

function findFencedCompletionReportSpan(text: string): CompletionReportSpan | null {
  let cursor = 0;
  let cachedClose = -1;
  while (cursor < text.length) {
    const open = text.indexOf('```json', cursor);
    if (open === -1) return null;
    let pos = open + 7;
    let sawNewline = false;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === '\n') {
        sawNewline = true;
        pos += 1;
        break;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        pos += 1;
        continue;
      }
      break;
    }
    if (!sawNewline) {
      cursor = open + 7;
      continue;
    }
    while (pos < text.length && isAsciiWhitespace(text[pos])) {
      pos += 1;
    }
    if (text[pos] !== '{') {
      cursor = pos;
      continue;
    }
    if (cachedClose < pos) {
      cachedClose = text.indexOf('\n```', pos);
      if (cachedClose === -1) return null;
    }
    let jsonEnd = cachedClose;
    while (jsonEnd > pos && isAsciiWhitespace(text[jsonEnd - 1])) {
      jsonEnd -= 1;
    }
    const fenceEnd = cachedClose + 4;
    if (jsonEnd > pos && text[jsonEnd - 1] === '}') {
      const summary = readCompletionReportSummary(safeParseJson(text.slice(pos, jsonEnd)));
      if (summary !== null) {
        return { start: open, end: fenceEnd, summary };
      }
    }
    cursor = fenceEnd;
  }
  return null;
}

function findCompletionReportSpan(text: string): CompletionReportSpan | null {
  const fenced = findFencedCompletionReportSpan(text);
  if (fenced !== null) return fenced;
  const versionIdx = text.indexOf('"version"');
  if (versionIdx === -1) return null;
  let open = -1;
  for (let i = versionIdx - 1; i >= 0; i -= 1) {
    if (text[i] === '{') {
      open = i;
      break;
    }
  }
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth !== 0) continue;
      const summary = readCompletionReportSummary(safeParseJson(text.slice(open, i + 1)));
      return summary === null ? null : { start: open, end: i + 1, summary };
    }
  }
  return null;
}

/** Bounded so a summary that itself contains `"version"` cannot loop. */
const MAX_COMPLETION_REPORT_REWRITES = 4;

/**
 * Replace any agent completion report with the summary it carries.
 *
 * The report is read by the contract runner, not by the person who asked.
 * It belongs in the transcript, so only the report SPAN is rewritten, prose
 * written around it survives intact.
 *
 * The JSON form is recognised by its own discriminators (`version: 1` and an
 * `archetype`), so it is always replaced. The prose form (`Summary: /
 * Changes: / Decisions:`) is recognised only by its headings, which an
 * ordinary answer uses too: a review answered under Summary / Issues /
 * Verification lost everything but its summary. So the prose pass runs only
 * for a run that was asked for the form, `replyStyle: 'report'`; a
 * conversational run's answer, and any run whose style the caller did not
 * state, is delivered as written.
 *
 * The JSON pass runs first: a report can carry BOTH (prose sections above, a
 * fenced JSON block below), and the JSON pass would otherwise be handed text
 * the prose pass had already truncated.
 */
export function renderWithoutCompletionReport(text: string, replyStyle?: ChannelReplyStyle): string {
  let out = text;
  for (let pass = 0; pass < MAX_COMPLETION_REPORT_REWRITES; pass += 1) {
    const span = findCompletionReportSpan(out);
    if (!span) break;
    out = `${out.slice(0, span.start)}${span.summary}${out.slice(span.end)}`;
  }
  const stripped = replyStyle === 'report' ? stripProseCompletionReport(out) : out;
  return stripped.replace(/\n{3,}/g, '\n\n').trim();
}

/** Whether the run that produced a reply was asked for the completion form (see AgentRecord.replyStyle). */
export type ChannelReplyStyle = 'report' | 'conversational';

/** Options for rendering a reply body. */
export interface ChannelReplyRenderOptions {
  /** The producing run's reply style; absent means the text is delivered as written. */
  readonly replyStyle?: ChannelReplyStyle | undefined;
}

/**
 * Apply the surface's reasoning policy to assistant text that has reasoning
 * baked into it.
 *
 * Backstop for reasoning a provider inlined in the assistant message rather
 * than sending it on a reasoning field. openai-compat splits that at the wire
 * (providers/inline-reasoning.ts) so it arrives as a `reasoning` event, which
 * `eventLine` already governs. This covers what that fix cannot reach: a
 * provider path not yet taught the wire format, whose reasoning would
 * otherwise land verbatim in an ntfy or telephony body, surfaces whose whole
 * policy is `reasoningVisibility: 'suppress'`. Applied here, one place, for
 * every channel surface; no surface re-solves it.
 *
 * `public` is the only visibility that keeps the text as sent, since it is the
 * only one that would have rendered the reasoning anyway.
 */
function assistantTextForVisibility(text: string, reasoningVisibility: ChannelReasoningVisibility): string {
  if (reasoningVisibility === 'public') return text;
  const split = splitInlineReasoning(text);
  if (split.reasoning.length === 0) return text;
  if (split.content.length === 0) {
    // The whole message was reasoning. `summary` still owes the reader
    // something, so it gets a bounded excerpt rather than an empty body;
    // `suppress` and `private` get nothing, which is what they asked for.
    return reasoningVisibility === 'summary' ? `Reasoning: ${trimText(split.reasoning, 220)}` : '';
  }
  return split.content;
}

/**
 * Ceiling for a status arriving as a render EVENT rather than as an explicit
 * progress line. Looser than the progress ceiling because a workstream's
 * opening line legitimately quotes its task; the surface policy trims the
 * final body.
 */
const MAX_EVENT_STATUS_CHARS = 400;

export function eventLine(
  event: ChannelRenderEvent,
  reasoningVisibility: ChannelReasoningVisibility,
  options: ChannelReplyRenderOptions = {},
): string | null {
  // The gate. Everything below this line is text a person in a conversation
  // receives, so nothing written for an operator gets past it, see
  // channels/render-audience.ts for the incident that put it here. Placed at
  // the top of the ONE function every channel's body is built from, rather than
  // in each surface's plugin, so no channel can be fixed and another left.
  if (!isOwnerFacingRenderEvent(event)) return null;
  switch (event.kind) {
    case 'assistant_text': {
      if (!event.text?.trim()) return null;
      const body = assistantTextForVisibility(event.text, reasoningVisibility);
      if (!body.trim()) return null;
      const rendered = renderWithoutCompletionReport(body, options.replyStyle);
      return rendered.length > 0 ? rendered : null;
    }
    case 'reasoning':
      if (reasoningVisibility === 'suppress') return null;
      if (!event.text?.trim()) return null;
      return reasoningVisibility === 'summary'
        ? `Reasoning: ${trimText(event.text, 220)}`
        : `Reasoning: ${event.text.trim()}`;
    case 'tool_start':
      return event.toolName ? `Tool started: ${event.toolName}` : event.text ?? null;
    case 'tool_result':
      return event.toolName
        ? `${event.toolOutcome === 'failed' ? 'Tool failed' : 'Tool finished'}: ${event.toolName}${event.summary ? ` (${event.summary})` : ''}`
        : event.text ?? null;
    case 'plan':
      return event.text ? `Plan: ${event.text}` : null;
    case 'approval':
      return event.text ? `Approval: ${event.text}` : null;
    case 'command_output':
      return event.text ? `Command output: ${event.text}` : null;
    case 'patch':
      return event.text ? `Patch: ${event.text}` : null;
    case 'compaction':
      return event.text ? `Compaction: ${event.text}` : null;
    case 'model':
      return event.provider || event.model
        ? `Model: ${[event.provider, event.model].filter(Boolean).join(' / ')}`
        : event.text ?? null;
    case 'status':
      // Same placeholder rule as an explicit progress line. `AgentRecord.progress`
      // reaches a surface by BOTH routes, handed to deliverProgress by the
      // daemon's poller, and republished as an AGENT_PROGRESS runtime event,
      // so filtering only the first route would leave the second one shipping
      // "Turn 1 · Thinking…" exactly as before.
      return event.text ? channelStatusLine(event.text, MAX_EVENT_STATUS_CHARS) : null;
    case 'error':
      return event.text ? `Error: ${event.text}` : null;
  }
}

/**
 * The hard ceiling on a progress status line. A status line is one short
 * phrase, "Read(src/parse.ts)", "Network error, retrying in 5s…", so this is
 * a backstop, not a budget to fill.
 */
const MAX_PROGRESS_STATUS_CHARS = 160;

/**
 * The turn counter the orchestrator prefixes to every progress line
 * ("Turn 3 · Read(src/parse.ts)").
 *
 * Kept for operator surfaces, removed here. Which turn an agent is on is a
 * fact about the machine, not about the work: nobody reading a phone can do
 * anything with it, and it changes on every tick, which is exactly what
 * defeats the identical-body suppression and turns one exchange into a stack
 * of notifications.
 */
const TURN_COUNTER_PREFIX = /^turn\s+\d+\s*(?:[·:•\-–—]\s*)?/i;

/**
 * Reduce whatever the caller passed as progress to ONE bounded line a person
 * can act on, or null when it says nothing.
 *
 * Newlines are collapsed rather than kept, which is what makes this safe by
 * construction: a caller who wrongly hands over accumulating content cannot
 * turn a progress notification into a growing transcript, because the result
 * is always a single bounded line whose head is stable, so the pipeline's
 * identical-body check suppresses the repeat instead of shipping it.
 *
 * Callers must still pass a STATUS ("what is happening now"), never content:
 * `AgentRecord.progress` is exactly that; the agent's output is not.
 *
 * Whether a line is a placeholder is the producer's fact, not a reading: the
 * orchestrator stamps "Turn N · Thinking…" and its other machine lines
 * `operator` (agents/progress-audience.ts), so they never reach this function,
 * and every notice built from a template here is specific by construction.
 */
export function channelStatusLine(rawText: string, maxChars = MAX_PROGRESS_STATUS_CHARS): string | null {
  const collapsed = rawText.replace(/\s+/g, ' ').trim().replace(TURN_COUNTER_PREFIX, '').trim();
  if (!collapsed) return null;
  return trimText(collapsed, maxChars);
}

function progressStatusLine(explicitText: string, policy: ChannelRenderPolicy): string | null {
  return channelStatusLine(explicitText, Math.min(MAX_PROGRESS_STATUS_CHARS, policy.maxChunkChars));
}

/**
 * The final answer as the reader should see it, untrimmed, or null when the
 * explicit text leaves nothing to show.
 *
 * The final body is the explicit text, so it never passes through `eventLine`;
 * the reasoning policy has to be applied to it here or a suppressed surface
 * receives the model's reasoning as the answer.
 */
function visibleFinalBody(explicitText: string, policy: ChannelRenderPolicy, options: ChannelReplyRenderOptions): string | null {
  if (explicitText.trim().length === 0) return null;
  const visible = assistantTextForVisibility(explicitText, policy.reasoningVisibility);
  if (visible.trim().length === 0) return null;
  return renderWithoutCompletionReport(visible, options.replyStyle);
}

/**
 * Cut `text` into pieces of at most `limit` characters, preferring to break at a
 * blank line, then a line break, then a space, so a long answer arrives as a
 * few readable messages instead of one cut off mid-sentence. No character is
 * dropped except the whitespace at the breaks.
 */
export function splitIntoChunks(text: string, limit: number): string[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  const size = Math.max(1, limit);
  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > size) {
    const window = rest.slice(0, size + 1);
    let cut = window.lastIndexOf('\n\n');
    if (cut < size / 2) cut = window.lastIndexOf('\n');
    if (cut < size / 2) cut = window.lastIndexOf(' ');
    if (cut < size / 2) cut = size;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks.filter((chunk) => chunk.length > 0);
}

/**
 * The message bodies a final reply is delivered as, in order. A text surface
 * gets the whole answer split at `maxChunkChars`; a JSON surface, and any final
 * whose body is built from events rather than an answer, gets the single body
 * `buildRenderedText` produces.
 */
export function buildRenderedFinalParts(
  explicitText: string,
  events: readonly ChannelRenderEvent[],
  policy: ChannelRenderPolicy,
  options: ChannelReplyRenderOptions = {},
): string[] {
  const visible = visibleFinalBody(explicitText, policy, options);
  if (visible !== null && policy.format !== 'json') return splitIntoChunks(visible, policy.maxChunkChars);
  const single = buildRenderedText(explicitText, events, policy, 'final', options);
  return single ? [single] : [];
}

export function buildRenderedText(
  explicitText: string,
  events: readonly ChannelRenderEvent[],
  policy: ChannelRenderPolicy,
  phase: ChannelRenderPhase,
  options: ChannelReplyRenderOptions = {},
): string {
  if (phase === 'final') {
    const visible = visibleFinalBody(explicitText, policy, options);
    if (visible !== null) return trimText(visible, policy.maxChunkChars);
  }
  // A partial answer is not progress. Streaming `assistant_text` fragments into
  // progress notifications is what made each notification a superset of the one
  // before it: the reader watched the answer typed out in pieces and then
  // received the whole thing again in the final. Progress carries what the
  // agent is DOING; the final carries what it SAID, complete, exactly once.
  //
  // This used to be an ntfy-only rule that ALSO covered the final phase, which
  // is what left the owner with "Agent completed in Nms" and never the reply.
  // Reasoning is not special-cased here at all, `reasoningVisibility` already
  // decides it, and ntfy's policy suppresses it.
  const renderableEvents = phase === 'final'
    ? events
    : events.filter((event) => event.kind !== 'assistant_text');
  const eventLines = renderableEvents
    .slice(-policy.maxEventsPerUpdate)
    .map((event) => eventLine(event, policy.reasoningVisibility, options))
    .filter((line): line is string => Boolean(line && line.trim().length > 0));
  // The status line is what the agent is doing RIGHT NOW, so it reads last,
  // the newest thing on a lock screen. On the progress phase this is the only
  // use of explicitText; it used to be dropped on the floor here, which is why
  // `AgentRecord.progress` reached no notification body on any surface.
  const status = phase === 'progress' ? progressStatusLine(explicitText, policy) : null;
  const lines = status ? [...eventLines, status] : eventLines;
  const deduped = lines.filter((line, index) => lines.indexOf(line) === index);
  return trimText(deduped.join('\n'), policy.maxChunkChars);
}

function baseMetadata(envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>): Record<string, unknown> {
  return {
    runtimeType: envelope.type,
    traceId: envelope.traceId,
    source: envelope.source,
    ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
    ...(envelope.taskId ? { taskId: envelope.taskId } : {}),
  };
}

let renderEventSequence = 0;

function renderEvent(
  kind: ChannelRenderEvent['kind'],
  phase: ChannelRenderPhase,
  envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>,
  extras: Partial<ChannelRenderEvent> = {},
): ChannelRenderEvent {
  return {
    // A trace id is shared by every event a context emits and the clock has
    // millisecond resolution, so neither identifies one event. The sequence does;
    // without it a second `status` in the same millisecond reads as already
    // delivered and is dropped from the reply.
    id: `${envelope.traceId ?? 'untraced'}:${kind}:${envelope.ts}:${++renderEventSequence}`,
    kind,
    phase,
    ts: envelope.ts,
    metadata: baseMetadata(envelope),
    ...extras,
  };
}

/** What the renderer may read beyond the event itself. */
export interface ChannelRenderSources {
  /**
   * The task of a contract, read from its record. Names a workstream in every
   * line about it, also when this process did not see it start.
   */
  readonly contractAsk?: ((contractId: string) => string | undefined) | undefined;
}

export function normalizeChannelRenderEventFromRuntime(
  envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>,
  sources: ChannelRenderSources = {},
): ChannelRenderEvent[] {
  const payload = envelope.payload;
  // Read only for the contract events that name their workstream.
  const askOf = (contractId: string): string | undefined => sources.contractAsk?.(contractId);
  switch (payload.type) {
    case 'AGENT_STREAM_DELTA':
      return payload.content.trim().length > 0
        ? [renderEvent('assistant_text', 'progress', envelope, { text: payload.content })]
        : [];
    case 'AGENT_PROGRESS':
      // The audience the emitter stamped, and nothing else. An unstamped
      // progress line resolves to `operator` and is dropped by `eventLine`,
      // which is how `registry, email send` stops being a chat message: the
      // orchestrator's tool-activity lines say `operator`, its retry and
      // model-fallback lines say `owner`. See agents/progress-audience.ts.
      return payload.progress.trim().length > 0
        ? [renderEvent('status', 'progress', envelope, {
          text: payload.progress,
          audience: (payload.audience ?? 'operator') as ChannelRenderAudience,
        })]
        : [];
    case 'AGENT_COMPLETED':
      // The answer, and nothing else.
      //
      // This used to ALSO emit `Agent completed in ${durationMs}ms`, which the
      // pipeline appended under the reply on every completion, operator
      // telemetry pushed to a phone, and the source of the duplicate
      // completion line under every answer. It stays in the activity log and
      // on operator surfaces, which read the runtime event directly.
      //
      // A completion with NO output still emits one final-phase event, and
      // that event carries no text on purpose. Owner ruling: work with nothing
      // to report reports nothing, silence is the correct outcome, not a
      // bare "Done." A textless event renders to an empty body, which the
      // pipeline closes the run out on WITHOUT notifying anyone; an empty
      // event LIST would instead leave the pipeline never told the run ended.
      // (A run that owes a person an answer never reaches here empty: the
      // agent runtime regenerates it and, failing that, substitutes a plain
      // notice, agents/conversational-reply-recovery.ts.)
      return payload.output?.trim()
        ? [renderEvent('assistant_text', 'final', envelope, { text: payload.output })]
        : [renderEvent('status', 'final', envelope)];
    case 'AGENT_FAILED':
      return [renderEvent('error', 'final', envelope, { text: payload.error })];
    case 'AGENT_CANCELLED':
      // Owner-facing: someone who asked for work is owed the news that it
      // stopped, and the reason is written for them rather than about the
      // machine. This is a `status` event, so it says so explicitly, the kind
      // alone denies.
      return [renderEvent('status', 'final', envelope, {
        audience: 'owner',
        text: payload.reason ? `Cancelled: ${payload.reason}` : 'Cancelled',
      })];
    case 'STREAM_DELTA': {
      const events: ChannelRenderEvent[] = [];
      if (payload.content.trim().length > 0) {
        events.push(renderEvent('assistant_text', 'progress', envelope, { text: payload.content }));
      }
      if (payload.reasoning?.trim()) {
        events.push(renderEvent('reasoning', 'progress', envelope, { text: payload.reasoning }));
      }
      return events;
    }
    case 'DRAFT_WITHDRAWN':
      // The streamed text above was withdrawn (the turn moved to another model
      // after it had begun); the person reading it is told the answer is redone.
      return [renderEvent('status', 'progress', envelope, {
        audience: 'owner',
        text: 'That answer was cut off and is being written again; the new one follows.',
      })];
    case 'TOOL_EXECUTING':
      return [renderEvent('tool_start', 'progress', envelope, { toolName: payload.tool, text: payload.tool })];
    case 'TOOL_SUCCEEDED':
      return [renderEvent('tool_result', 'progress', envelope, {
        toolName: payload.tool,
        text: 'Succeeded',
        toolOutcome: 'succeeded',
        summary: `${payload.durationMs}ms`,
      })];
    case 'TOOL_FAILED':
      return [renderEvent('tool_result', 'progress', envelope, {
        toolName: payload.tool,
        text: 'Failed',
        toolOutcome: 'failed',
        summary: payload.error,
      })];
    case 'PLAN_STRATEGY_OVERRIDDEN':
      return [renderEvent('plan', 'progress', envelope, {
        text: payload.strategy ? `Overridden to ${payload.strategy}` : 'Planner override cleared',
      })];
    case 'GATE_REQUESTED':
      return [renderEvent('approval', 'progress', envelope, {
        text: payload.summary ?? `Permission requested for ${payload.tool}`,
      })];
    case 'DECISION_EMITTED':
      return [renderEvent('approval', 'progress', envelope, {
        text: `${payload.approved ? 'Approved' : 'Denied'} ${payload.tool}`,
      })];
    case 'MODEL_FALLBACK':
      // OWNER. Their answer is now coming from a different model, a fact about
      // the reply rather than about the machine, and the same call the
      // orchestrator's own `Model fallback → …` progress line makes.
      return [renderEvent('model', 'progress', envelope, {
        audience: 'owner',
        provider: payload.provider,
        model: `${payload.from} -> ${payload.to}`,
      })];
    case 'COMPACTION_RECEIPT':
      // A skipped or failed compaction is a fact about the machine, not about the
      // owner's request; `error` is owner-facing by kind, so the audience is
      // stamped to keep it off the owner's channel.
      return [renderEvent(payload.outcome === 'applied' ? 'compaction' : 'error', 'progress', envelope, {
        ...(payload.outcome === 'applied' ? {} : { audience: 'operator' as const }),
        text: `compaction ${payload.outcome}: ${payload.tokensBefore}->${payload.tokensAfter} tokens, quality ${payload.qualityGrade}${payload.detail ? `, ${payload.detail}` : ''}`,
      })];
    case 'COMPACTION_CHECK':
    case 'COMPACTION_MICROCOMPACT':
    case 'COMPACTION_COLLAPSE':
    case 'COMPACTION_AUTOCOMPACT':
    case 'COMPACTION_REACTIVE':
    case 'COMPACTION_DONE':
    case 'COMPACTION_FAILED':
      return [renderEvent(payload.type === 'COMPACTION_FAILED' ? 'error' : 'compaction', 'progress', envelope, {
        ...(payload.type === 'COMPACTION_FAILED' ? { audience: 'operator' as const } : {}),
        text: payload.type.replace(/^COMPACTION_/, '').toLowerCase().replace(/_/g, ' '),
      })];
    // The contract family is OWNER-facing, deliberately and by exception.
    //
    // Everything else that names the machine's internals is operator-only, but
    // someone who asked for a long-running piece of work is owed its legs:
    // which stage it reached, whether a check passed, whether a gate failed.
    // That is progress on THEIR work, not telemetry about the process running
    // it, and suppressing it would be the "suppress the message that should
    // have been there" failure rather than the fix.
    //
    // A contract is named by what it is doing, never by its register id, and
    // two that would read the same are counted in words. `payload.contractId`
    // below is only ever a lookup key, see workstream-labels.ts; the words come
    // from the contract's record when `sources` can read it. Unit checks,
    // nudges and the other per-unit events are the operator's and render
    // nothing here.
    case 'CONTRACT_CREATED':
      rememberWorkstreamLabel(payload.contractId, payload.ask);
      // The ask in full, since this is the line that introduces it; the place
      // suffix only when another contract is already running under the same
      // phrase, and it has to come from AFTER the remember call above.
      return [renderEvent('status', 'progress', envelope, {
        audience: 'owner',
        text: `Started work on: ${trimText(payload.ask, 180)}${workstreamPlaceSuffix(payload.contractId)}`
          + (payload.gateProblems === undefined || payload.gateProblems.length === 0 ? '' : `\nGate settings to fix: ${payload.gateProblems.join(' ')}`),
      })];
    case 'CONTRACT_STATUS_CHANGED':
      return [renderEvent('status', 'progress', envelope, {
        audience: 'owner',
        text: `${workstreamLabel(payload.contractId, askOf(payload.contractId))} is now ${describeContractStatus(payload.to)}`,
      })];
    case 'CONTRACT_CHECKED': {
      if (payload.scope === 'unit') return [];
      const passed = payload.result === 'pass';
      const met = payload.criteria.filter((criterion) => criterion.verdict === 'met').length;
      const requirements = payload.criteria.length > 0
        ? `: ${met} of ${payload.criteria.length} requirement${payload.criteria.length === 1 ? '' : 's'} met`
        : '';
      const subject = payload.scope === 'group'
        ? `a part of ${workstreamLabelInline(payload.contractId, askOf(payload.contractId))}`
        : workstreamLabelInline(payload.contractId, askOf(payload.contractId));
      return [renderEvent(passed ? 'status' : 'error', 'progress', envelope, {
        audience: 'owner',
        text: `The check of ${subject} ${passed ? 'passed' : 'found things to fix'}${requirements}`,
      })];
    }
    case 'CONTRACT_ESCALATED': {
      // The question is the owner's to answer, so it goes out as written,
      // except that its fixed opening names the contract by id; the reader
      // gets the contract's name in words instead.
      const idPrefix = `Contract ${payload.contractId} `;
      const question = payload.question.startsWith(idPrefix)
        ? `${workstreamLabel(payload.contractId, askOf(payload.contractId))} ${payload.question.slice(idPrefix.length)}`
        : payload.question;
      return [renderEvent('status', 'progress', envelope, { audience: 'owner', text: question })];
    }
    case 'CONTRACT_COMMITTED':
      // A commit hash is provenance a person can act on, not an internal id.
      switch (payload.status) {
        case 'committed':
          return [renderEvent('status', 'progress', envelope, {
            audience: 'owner',
            text: `Committed the changes for ${workstreamLabelInline(payload.contractId, askOf(payload.contractId))}${payload.hash ? ` as ${payload.hash}` : ''}`,
          })];
        case 'applied':
          return [renderEvent('status', 'progress', envelope, {
            audience: 'owner',
            text: `Applied the changes for ${workstreamLabelInline(payload.contractId, askOf(payload.contractId))} without committing them`,
          })];
        case 'skipped':
          return [renderEvent('status', 'progress', envelope, {
            audience: 'owner',
            text: `Did not commit the changes for ${workstreamLabelInline(payload.contractId, askOf(payload.contractId))}: ${payload.note}`,
          })];
        case 'failed':
          return [renderEvent('error', 'progress', envelope, {
            audience: 'owner',
            text: `Could not commit the changes for ${workstreamLabelInline(payload.contractId, askOf(payload.contractId))}: ${payload.note}`,
          })];
      }
      return [];
    case 'CONTRACT_PASSED': {
      const label = workstreamLabel(payload.contractId, askOf(payload.contractId));
      finishWorkstreamLabel(payload.contractId);
      return [renderEvent('status', 'final', envelope, { audience: 'owner', text: `${label} is done` })];
    }
    case 'CONTRACT_FAILED': {
      const label = workstreamLabel(payload.contractId, askOf(payload.contractId));
      finishWorkstreamLabel(payload.contractId);
      return [renderEvent('error', 'final', envelope, {
        audience: 'owner',
        text: `${label} could not be finished: ${payload.reason}`,
      })];
    }
    case 'CONTRACT_CANCELLED': {
      const label = workstreamLabel(payload.contractId, askOf(payload.contractId));
      finishWorkstreamLabel(payload.contractId);
      return [renderEvent('status', 'final', envelope, {
        audience: 'owner',
        text: `${label} was cancelled: ${payload.reason}`,
      })];
    }
    case 'TURN_COMPLETED':
      return payload.response.trim().length > 0
        ? [renderEvent('assistant_text', 'final', envelope, { text: payload.response })]
        : [];
    case 'TURN_ERROR':
      return [renderEvent('error', 'final', envelope, { text: payload.error })];
    default:
      return [];
  }
}
