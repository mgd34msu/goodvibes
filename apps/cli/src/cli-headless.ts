import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { approvalChoices, isNotReached, isRefused, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import { addCosts, ApprovalAnswerSchema, firstChars, NO_MODEL_YET, NOTHING_SHOWN, pluginScreenAfter, PURCHASE_TOOL, saysKeyNotGiven, saysNoAgent, saysNoKeyYet, saysNoProvider, saysProviderSetting, saysToolsFailed, shownMessage, type ApprovalAnswer, type ApprovalRecord, type EventEnvelope, type MessageRecord, type PluginQuestion, type SessionDetailSnapshot, type TurnUsage } from '@goodvibes/contracts';
import { emitUsageError, formatHostForUrl, type ParsedCliArgs } from './cli-args.ts';
import { runningService } from './cli-daemon-bootstrap.ts';
import {
  exitCodeForStopReason,
  HEADLESS_SCHEMA_VERSION,
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  validateIntakeBinding,
  type HeadlessStopReason,
  type IntakeBinding,
  type NativeIntakeJournalRecord,
} from './intake-journal.ts';
import { HeadlessSteps, stepsOfReplies } from './headless-steps.ts';
import { pluginLineIn } from './plugin-ui-events.ts';
import { StreamingDeltaDeduplicator } from './stream-dedup.ts';
import { sanitizeDisplayText, StreamingAnsiStripper, stripAllAnsi } from './tui/ansi-sanitize.ts';
import { filesNotice, type NamedInMessage } from './tui-helpers.ts';
import { wasStopped } from './command-failure-text.ts';
import { unrefTimer } from '@goodvibes/contracts';
import { ANSWER_BEGINS_ANEW, GivenText, type GivenPiece } from '@goodvibes/contracts/partial-answer-text';
import { saysNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import type { TurnOutcome } from '@goodvibes/contracts/chunked-rpc';
import { endAsInterrupted, endSignals } from '@goodvibes/sandbox/program-end';

function validateHeadlessSchemaOutput(
  finalContent: string,
  parsedSchemaObj: Record<string, unknown>,
): string | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(finalContent.trim());
  } catch {
    return 'Model output is not valid JSON matching --schema';
  }
  const expectedType = typeof parsedSchemaObj['type'] === 'string' ? parsedSchemaObj['type'] : undefined;
  const matchesSchemaType = (val: unknown, t: string): boolean => {
    if (t === 'object') return Boolean(val && typeof val === 'object' && !Array.isArray(val));
    if (t === 'array') return Array.isArray(val);
    if (t === 'string') return typeof val === 'string';
    if (t === 'boolean') return typeof val === 'boolean';
    if (t === 'null') return val === null;
    if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
    if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
    return true;
  };
  if (expectedType && !matchesSchemaType(parsedJson, expectedType)) {
    return `Model output does not match --schema type "${expectedType}"`;
  }
  if (Array.isArray(parsedSchemaObj['required']) && parsedSchemaObj['required'].length > 0) {
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      return 'Model output must be a JSON object to satisfy --schema required fields';
    }
    const rec = parsedJson as Record<string, unknown>;
    const missing = parsedSchemaObj['required'].filter((k): k is string => typeof k === 'string' && !Object.hasOwn(rec, k));
    if (missing.length > 0) {
      return `Missing required --schema fields: ${missing.join(', ')}`;
    }
  }
  return null;
}

/**
 * What a run gives of a reply that was written in `parts`: all of it. With `--schema`, the last part where only that one
 * fits: an agent that was paused or told something may begin its JSON anew.
 */
function answerOf(parts: readonly string[], schema: Record<string, unknown> | undefined): { readonly content: string; readonly schemaError?: string } {
  const content = parts.filter(Boolean).join('\n\n');
  const schemaError = schema && content.trim() ? validateHeadlessSchemaOutput(content, schema) : null;
  if (!schema || !schemaError) return { content };
  const last = parts.at(-1) ?? '';
  return validateHeadlessSchemaOutput(last, schema) ? { content, schemaError } : { content: last };
}

export interface HeadlessIntakePrepReady {
  readonly kind: 'ready';
  readonly intakeJournal: NativeConversationIntakeJournal;
  readonly tryBuildLocalIntakeBinding: (
    explicitEndpoint?: string,
  ) => Promise<{ readonly ok: true; readonly binding: IntakeBinding } | { readonly ok: false; readonly error: string }>;
  readonly parsed: ParsedCliArgs;
  readonly resolvedRunPrompt: string;
  readonly parsedSchemaObj?: Record<string, unknown> | undefined;
  readonly resumedIntakeRecord?: NativeIntakeJournalRecord | undefined;
  readonly resolvedIntakeBinding?: IntakeBinding | undefined;
  readonly explicitResumeSessionId?: string | undefined;
}

export type HeadlessIntakePrepResult =
  | { readonly kind: 'exit'; readonly exitCode: number }
  | HeadlessIntakePrepReady;

/**
 * Handle `--intake-status`, `--intake-cancel`, and pre-daemon headless prompt / schema validation
 * BEFORE starting any daemon or creating a session.
 */
export async function prepareHeadlessIntakeAndPrompt(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly stdinText?: string | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<HeadlessIntakePrepResult> {
  const { cwd, dataDir, stdinText, out, errOut } = input;
  let parsed = input.parsed;
  const intakeJournal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));

  const resolveIntakeEndpoint = async (explicitEndpoint?: string): Promise<string> => {
    if (explicitEndpoint) return explicitEndpoint;
    if (!parsed.standalone && parsed.port === undefined && parsed.hostname === undefined) {
      const disc = await runningService(dataDir);
      if (disc) {
        return disc.url ?? disc.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
      }
    }
    return `http://${formatHostForUrl(parsed.hostname ?? '127.0.0.1')}:${parsed.port ?? 4878}`;
  };
  const buildLocalIntakeBinding = (endpointOverride: string): IntakeBinding =>
    validateIntakeBinding({
      endpoint: endpointOverride,
      projectId: basename(cwd) || 'workspace',
      workspace: cwd,
      principalId: process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner',
    });
  const tryBuildLocalIntakeBinding = async (
    explicitEndpoint?: string,
  ): Promise<{ readonly ok: true; readonly binding: IntakeBinding } | { readonly ok: false; readonly error: string }> => {
    try {
      const endpoint = await resolveIntakeEndpoint(explicitEndpoint);
      return { ok: true, binding: buildLocalIntakeBinding(endpoint) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const emitIntakeUnknownError = (msg: string): number => {
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', error: msg })}\n`);
    } else {
      errOut(`Error: ${sanitizeDisplayText(msg)}\n`);
    }
    return exitCodeForStopReason('native-unknown');
  };

  if (parsed.intakeStatus) {
    const bindingRes = await tryBuildLocalIntakeBinding();
    if (!bindingRes.ok) {
      return { kind: 'exit', exitCode: emitUsageError(`A run can't start here: ${bindingRes.error}`, parsed.output, out, errOut) };
    }
    const report = intakeJournal.inspectStatus(bindingRes.binding);
    const failed = report.status === 'invalid' || report.status === 'unavailable';
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: !failed, stopReason: 'completed', intake: report })}\n`);
    } else {
      const message = report.record ? sanitizeDisplayText(report.record.command.text) : '';
      const shown = firstChars(message, 200);
      out(`${stripAllAnsi(report.message)}\n${message ? `Its message: ${shown}${shown === message ? '' : `… (${message.length} characters)`}\n` : ''}`);
    }
    return { kind: 'exit', exitCode: failed ? 1 : 0 };
  }

  if (parsed.intakeCancel) {
    const bindingRes = await tryBuildLocalIntakeBinding();
    if (!bindingRes.ok) {
      return { kind: 'exit', exitCode: emitUsageError(`A run can't start here: ${bindingRes.error}`, parsed.output, out, errOut) };
    }
    const binding = bindingRes.binding;
    let cutOff: readonly NativeIntakeJournalRecord[];
    try {
      cutOff = intakeJournal.cutOff(binding);
    } catch (err) {
      if (err instanceof NativeIntakeJournalError && err.code === 'mismatch') {
        let didReset = false;
        try {
          didReset = intakeJournal.resetCorruptJournal();
        } catch (resetErr) {
          return {
            kind: 'exit',
            exitCode: emitIntakeUnknownError(
              `What was kept of the runs that were cut off can't be read, and could not be removed: ${resetErr instanceof Error ? resetErr.message : String(resetErr)}`,
            ),
          };
        }
        if (!didReset) {
          return {
            kind: 'exit',
            exitCode: emitIntakeUnknownError(
              'Another run changed it at the same moment. Try again: goodvibes run --intake-status',
            ),
          };
        }
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: true, stopReason: 'native-cancelled', cancelled: true, resetJournal: true })}\n`);
        } else {
          out("What was kept of the runs that were cut off could not be read. It is removed.\n");
        }
        return { kind: 'exit', exitCode: exitCodeForStopReason('native-cancelled') };
      }
      return {
        kind: 'exit',
        exitCode: emitIntakeUnknownError(
          `What was kept of the runs that were cut off can't be read: ${err instanceof Error ? err.message : String(err)}`,
        ),
      };
    }
    const [existing] = cutOff;
    if (!existing) {
      return { kind: 'exit', exitCode: emitUsageError('No run was cut off in this folder.', parsed.output, out, errOut) };
    }
    const left = cutOff.length - 1;
    try {
      intakeJournal.remove(binding, existing.command.requestId, existing.command.inputId);
    } catch (err) {
      return {
        kind: 'exit',
        exitCode: emitIntakeUnknownError(
          `The run that was cut off could not be forgotten: ${err instanceof Error ? err.message : String(err)}`,
        ),
      };
    }
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: true, stopReason: 'native-cancelled', cancelled: true, requestId: existing.command.requestId, runsLeft: left })}\n`);
    } else {
      out(`The run that was cut off is forgotten.${left > 0 ? ` ${left} more of this folder ${left === 1 ? 'is' : 'are'} kept: goodvibes run --intake-status` : ''}\n`);
    }
    return { kind: 'exit', exitCode: exitCodeForStopReason('native-cancelled') };
  }

  let resolvedRunPrompt = '';
  let parsedSchemaObj: Record<string, unknown> | undefined;
  let resumedIntakeRecord: NativeIntakeJournalRecord | undefined;
  let resolvedIntakeBinding: IntakeBinding | undefined;
  const explicitResumeSessionId = parsed.resumeSessionId;

  if (parsed.command === 'run') {
    if (parsed.intakeRetry || parsed.intakeResume) {
      const bindingRes = await tryBuildLocalIntakeBinding();
      if (!bindingRes.ok) {
        return { kind: 'exit', exitCode: emitUsageError(`A run can't start here: ${bindingRes.error}`, parsed.output, out, errOut) };
      }
      resolvedIntakeBinding = bindingRes.binding;
      let existing: NativeIntakeJournalRecord | undefined;
      try {
        const cutOff = intakeJournal.cutOff(resolvedIntakeBinding);
        existing = (parsed.intakeRetry ? cutOff.find((record) => record.state === 'captured') : undefined) ?? cutOff[0];
      } catch (err) {
        return {
          kind: 'exit',
          exitCode: emitUsageError(
            `What was kept of the runs that were cut off can't be read: ${err instanceof Error ? err.message : String(err)}`,
            parsed.output,
            out,
            errOut,
          ),
        };
      }
      if (!existing) {
        return {
          kind: 'exit',
          exitCode: emitUsageError(
            'No run was cut off in this folder.',
            parsed.output,
            out,
            errOut,
          ),
        };
      }
      if (parsed.intakeRetry && existing.state !== 'captured') {
        return {
          kind: 'exit',
          exitCode: emitUsageError(
            'The message of this run was sent already. To go on with it, or for the answer that came: goodvibes run --intake-resume',
            parsed.output,
            out,
            errOut,
          ),
        };
      }
      resumedIntakeRecord = existing;
      resolvedRunPrompt = existing.command.text;
      if (!parsed.resumeSessionId && existing.sessionId) {
        parsed = { ...parsed, resumeSessionId: existing.sessionId };
      }
    } else {
      try {
        if (parsed.promptFile) {
          resolvedRunPrompt = parsed.promptFile === '-'
            ? (stdinText ?? await new Response(Bun.stdin.stream()).text())
            : readFileSync(resolve(cwd, parsed.promptFile), 'utf8');
        } else {
          resolvedRunPrompt = parsed.prompt ?? '';
        }
      } catch (err) {
        return {
          kind: 'exit',
          exitCode: emitUsageError(
            `The file of --prompt-file could not be read: ${err instanceof Error ? err.message : String(err)}`,
            parsed.output,
            out,
            errOut,
          ),
        };
      }
    }
    if (!resolvedRunPrompt.trim()) {
      return {
        kind: 'exit',
        exitCode: emitUsageError('Give the message, as in goodvibes run "<message>", or a file with it: --prompt-file <path|->', parsed.output, out, errOut),
      };
    }
    if (parsed.schema) {
      let schemaText = parsed.schema.trim();
      if (!schemaText.startsWith('{')) {
        try {
          schemaText = readFileSync(resolve(cwd, schemaText), 'utf8').trim();
        } catch (err) {
          return {
            kind: 'exit',
            exitCode: emitUsageError(
              `The file of --schema could not be read: ${err instanceof Error ? err.message : String(err)}`,
              parsed.output,
              out,
              errOut,
            ),
          };
        }
      }
      try {
        const sObj = JSON.parse(schemaText) as unknown;
        if (!sObj || typeof sObj !== 'object' || Array.isArray(sObj)) {
          return { kind: 'exit', exitCode: emitUsageError('--schema takes a JSON schema, or a file with one.', parsed.output, out, errOut) };
        }
        parsedSchemaObj = sObj as Record<string, unknown>;
      } catch {
        return { kind: 'exit', exitCode: emitUsageError('What --schema was given is no JSON.', parsed.output, out, errOut) };
      }
      resolvedRunPrompt = `${resolvedRunPrompt}\n\nRespond ONLY with valid JSON conforming to this schema:\n${schemaText}`;
    }
  }

  return {
    kind: 'ready',
    intakeJournal,
    tryBuildLocalIntakeBinding,
    parsed,
    resolvedRunPrompt,
    ...(parsedSchemaObj ? { parsedSchemaObj } : {}),
    ...(resumedIntakeRecord ? { resumedIntakeRecord } : {}),
    ...(resolvedIntakeBinding ? { resolvedIntakeBinding } : {}),
    ...(explicitResumeSessionId ? { explicitResumeSessionId } : {}),
  };
}

/** Nothing is known of the reply. */
const NOT_KNOWN: TurnOutcome = { state: 'gone', replies: [] };

/** What became of the reply to a run's message, also where it went on in other turns: after a restart, a pause or an instruction. */
async function outcomeOfRun(client: GoodVibesClient, sessionId: string, { messageId, turnId, command }: NativeIntakeJournalRecord): Promise<TurnOutcome> {
  const idInChat = async (): Promise<string | undefined> => {
    // The connection was lost before the service said which message it is.
    const { messages, queued } = await client.call<Pick<SessionDetailSnapshot, 'messages' | 'queued'>>('session.detail', { sessionId });
    const mine = messages.filter((message) => message.role === 'user');
    if (turnId !== undefined) return mine.find((message) => message.turnId === turnId)?.id;
    // The files that it names came into it at the service.
    const asked = shownMessage({ content: command.text }).trim();
    return [...mine, ...queued].findLast((message) => shownMessage(message).trim() === asked)?.id;
  };
  const id = messageId ?? await idInChat();
  return id === undefined ? NOT_KNOWN : client.call<TurnOutcome>('turn.outcome', { sessionId, messageId: id }, { isRepeatable: true });
}

/**
 * Reconcile `--intake-resume` BEFORE `session.fork`, `session.setOverrides`, or `permissions.rules.add`
 * so an in-flight driver turn is NEVER stopped or mutated before checking its live status, and an already-dispatched
 * intake (`state: 'turn' | 'processing'`) NEVER silently falls through to re-dispatch duplicate side effects.
 * Returns an exit code when reconciliation finishes the invocation, or `null` to continue normal dispatch.
 */
export async function reconcileHeadlessIntakeResume(input: {
  readonly client: GoodVibesClient;
  readonly parsed: ParsedCliArgs;
  readonly intakeJournal: NativeConversationIntakeJournal;
  readonly effectiveIntakeBinding: IntakeBinding;
  readonly resumedIntakeRecord: NativeIntakeJournalRecord;
  readonly parsedSchemaObj?: Record<string, unknown> | undefined;
  readonly isTty?: boolean | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { client, parsed, intakeJournal, effectiveIntakeBinding, resumedIntakeRecord, parsedSchemaObj, isTty, out, errOut } = input;
  if (resumedIntakeRecord.state === 'blocked' || resumedIntakeRecord.state === 'refused') {
    const stopReason = resumedIntakeRecord.state === 'blocked' ? 'native-blocked' : 'native-refused';
    const msg = `The message of this run was refused${resumedIntakeRecord.reason ? ` (${resumedIntakeRecord.reason})` : ''}. To forget it: goodvibes run --intake-cancel`;
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason, ...(resumedIntakeRecord.sessionId ? { sessionId: resumedIntakeRecord.sessionId } : {}), error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return exitCodeForStopReason(stopReason);
  }
  if (resumedIntakeRecord.state === 'cancelled' || resumedIntakeRecord.state === 'associated') {
    const stopReason = resumedIntakeRecord.state === 'cancelled' ? 'native-cancelled' : 'native-associated';
    try {
      intakeJournal.remove(
        effectiveIntakeBinding,
        resumedIntakeRecord.command.requestId,
        resumedIntakeRecord.command.inputId,
      );
    } catch { /* ignore */ }
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: true, stopReason, ...(resumedIntakeRecord.sessionId ? { sessionId: resumedIntakeRecord.sessionId } : {}), requestId: resumedIntakeRecord.command.requestId })}\n`);
    } else {
      out('The run was ended already, so there is nothing to go on with.\n');
    }
    return exitCodeForStopReason(stopReason);
  }
  const alreadyDispatched = resumedIntakeRecord.state === 'turn' || resumedIntakeRecord.state === 'processing';
  if (alreadyDispatched && resumedIntakeRecord.sessionId) {
    const { sessionId } = resumedIntakeRecord;
    const { state, replies, error, isCutOff } = await outcomeOfRun(client, sessionId, resumedIntakeRecord).catch((err: unknown) => {
      if (wasStopped(err)) throw err;
      return NOT_KNOWN;
    });
    if (state === 'waiting' || state === 'running') {
      const msg = `The run is still going on in the chat ${sanitizeDisplayText(sessionId)}. Try again when it is done.`;
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', sessionId, error: msg })}\n`);
      } else {
        errOut(`Error: ${msg}\n`);
      }
      return exitCodeForStopReason('native-unknown');
    }
    if (state !== 'gone') {
      try {
        intakeJournal.remove(
          effectiveIntakeBinding,
          resumedIntakeRecord.command.requestId,
          resumedIntakeRecord.command.inputId,
        );
      } catch { /* ignore */ }
      const { content, schemaError } = answerOf(replies.map((reply) => reply.content), state === 'completed' ? parsedSchemaObj : undefined);
      const end = ((): { readonly stopReason: HeadlessStopReason; readonly why?: string } => {
        if (state === 'failed') return { stopReason: classifyTurnFailureStopReason(error ?? ''), why: error || 'The answer broke off.' };
        if (isCutOff) return { stopReason: 'error', why: `GoodVibes ended before the answer was done, and it doesn't go on by itself. To go on: goodvibes --resume ${sanitizeDisplayText(sessionId)}` };
        if (state === 'cancelled') return { stopReason: 'cancelled', why: 'Stopped before the end.' };
        if (!content.trim()) return { stopReason: 'empty_response', why: 'Model returned an empty response' };
        return schemaError ? { stopReason: 'schema_error', why: schemaError } : { stopReason: 'native-recorded' };
      })();
      const { stopReason, why } = end;
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({
          schemaVersion: HEADLESS_SCHEMA_VERSION,
          ...(parsed.output === 'stream-json' ? { type: 'TURN_RESULT' } : {}),
          ok: why === undefined,
          stopReason,
          ...(stopReason === 'cancelled' ? { cancelled: true } : {}),
          sessionId,
          content,
          ...(why === undefined ? {} : { error: why }),
          ...stepsOfReplies(replies),
        })}\n`);
      } else {
        const stdoutIsTty = isTty ?? Boolean(process.stdout.isTTY);
        if (content.trim() && !schemaError) out(`${stdoutIsTty ? stripAllAnsi(content) : content}\n`);
        if (why !== undefined) errOut(`${stopReason === 'cancelled' ? '' : 'Error: '}${stripAllAnsi(why)}\n`);
      }
      return exitCodeForStopReason(stopReason);
    }
  }
  // Fail-closed idempotency invariant: if the intake was already dispatched to the daemon (`turn` or `processing`),
  // NEVER silently re-dispatch a second `turn.send`!
  if (alreadyDispatched) {
    const msg = `The message was sent, but no answer came. It isn't sent again by itself, since what it asked for may be done in part.${resumedIntakeRecord.sessionId ? ` Look at the chat: goodvibes --resume ${sanitizeDisplayText(resumedIntakeRecord.sessionId)}` : ''}\nTo forget the run: goodvibes run --intake-cancel`;
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', ...(resumedIntakeRecord.sessionId ? { sessionId: resumedIntakeRecord.sessionId } : {}), error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return exitCodeForStopReason('native-unknown');
  }
  return null;
}

/** One line of `stream-json`: the event as it came, without the text so far when that wasn't wanted. */
export function streamJsonLine(env: EventEnvelope, omitAccumulated: boolean): string {
  const isDelta = env.event.type === 'turn.delta' || env.event.type === 'turn.thinking_delta';
  const event = isDelta && omitAccumulated ? { ...env.event, accumulated: undefined, content: undefined } : env.event;
  return `${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ...env, event })}\n`;
}

/** What became of a chat in which nothing goes on any more. Only a move to another computer closes one. */
function endOfChat(event: EventEnvelope['event']): 'was deleted' | 'was moved to another computer' | undefined {
  if (event.type === 'session.deleted') return 'was deleted';
  return event.type === 'session.updated' && event.session.status === 'closed' ? 'was moved to another computer' : undefined;
}

export function classifyTurnFailureStopReason(errorMessage: string): HeadlessStopReason {
  if (saysToolsFailed(errorMessage)) return 'error';
  const lower = errorMessage.toLowerCase();
  if (
    lower.includes('context_overflow')
    || lower.includes('context length')
    || lower.includes('context window')
    || lower.includes('maximum context')
    || lower.includes('too many tokens')
    || lower.includes('prompt is too long')
  ) {
    return 'context_overflow';
  }
  if (
    errorMessage === NO_MODEL_YET
    || saysNoKeyYet(errorMessage)
    || saysKeyNotGiven(errorMessage)
    || saysNoProvider(errorMessage)
    || saysNoAgent(errorMessage)
    || saysProviderSetting(errorMessage)
    || lower.includes(' refused the key')
    || lower.includes(' refused the sign-in')
    || lower.includes('preflight')
    || lower.includes('api key')
    || lower.includes('not authenticated')
    || lower.includes('no provider')
    || lower.includes('missing credentials')
    || lower.includes('unauthorized')
  ) {
    return 'preflight_failed';
  }
  return 'error';
}

export async function cancelWithGrace(client: GoodVibesClient, sessionId: string): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.call<{ ok?: boolean; cancelled?: boolean } | null>('turn.cancel', { sessionId }).then(
        (res) => res?.cancelled === true,
        () => false,
      ),
      new Promise<boolean>((r) => {
        t = setTimeout(() => r(false), 1_500);
        unrefTimer(t);
      }),
    ]);
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

type QueueDeleteOutcome = 'deleted' | 'not_found' | 'unknown';

async function queueDeleteWithGrace(client: GoodVibesClient, sessionId: string, itemId: string): Promise<QueueDeleteOutcome> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.call<{ ok?: boolean; deleted?: boolean } | null>('queue.delete', { sessionId, itemId }).then(
        (res): QueueDeleteOutcome => {
          if (res?.deleted === true) return 'deleted';
          if (res?.ok === true && res?.deleted === false) return 'not_found';
          return 'unknown';
        },
        (): QueueDeleteOutcome => 'unknown',
      ),
      new Promise<QueueDeleteOutcome>((r) => {
        t = setTimeout(() => r('unknown'), 1_500);
        unrefTimer(t);
      }),
    ]);
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

interface CancelDetailSnapshot {
  readonly session?: { readonly activeTurnId?: string | null | undefined } | null | undefined;
  readonly messages?: readonly {
    readonly id?: string | undefined; readonly role?: string | undefined; readonly turnId?: string | undefined; readonly deliveryState?: string | undefined;
  }[] | undefined;
  readonly queued?: readonly { readonly id?: string | undefined }[] | undefined;
}

/** Whether the reply is under way on another machine that the agent of the chat works on. The session here has no running turn then. */
const isWrittenElsewhere = ({ session, messages }: CancelDetailSnapshot, turnId: string): boolean =>
  !session?.activeTurnId && messages?.some((m) => m.turnId === turnId && m.role === 'assistant' && m.deliveryState === 'streaming') === true;

async function sessionDetailWithGrace(client: GoodVibesClient, sessionId: string): Promise<CancelDetailSnapshot | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.call<CancelDetailSnapshot | null>('session.detail', { sessionId }).then(
        (res) => (res && typeof res === 'object' ? res : null),
        () => null,
      ),
      new Promise<null>((r) => {
        t = setTimeout(() => r(null), 1_500);
        unrefTimer(t);
      }),
    ]);
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

const READONLY_FS_ERRNO_CODES: ReadonlySet<string> = new Set(['EROFS', 'EACCES', 'EPERM']);

function isReadOnlyFilesystemError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || err instanceof NativeIntakeJournalError) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && READONLY_FS_ERRNO_CODES.has(code);
}

function isConfirmedPreStartRpcRefusal(
  err: unknown,
  client: GoodVibesClient,
  bufferedEnvelopes: readonly EventEnvelope[],
  sessionId: string,
): boolean {
  if (client.getState().connection !== 'connected') {
    return false;
  }
  const sawTurnActivity = bufferedEnvelopes.some(
    (env) =>
      env.sessionId === sessionId
      && (env.event.type === 'turn.started'
        || env.event.type === 'turn.delta'
        || env.event.type === 'turn.tool_call'
        || env.event.type === 'turn.completed'
        || env.event.type === 'turn.failed'
        || env.event.type === 'turn.cancelled'
        || env.event.type === 'queue.enqueued'),
  );
  if (sawTurnActivity) {
    return false;
  }
  if (isNotReached(err)) return false;
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError' || name === 'TypeError') {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /^RPC\s+"[^"]+"\s+timed out\b/i.test(msg)
    || /\b(Client disconnected|Client logged out|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|socket hang up|network error|fetch failed)\b/i.test(msg)
    || saysNoAnswer(msg)
  ) {
    return false;
  }
  return true;
}

export async function executeHeadlessRun(
  client: GoodVibesClient,
  sessionId: string,
  parsed: ParsedCliArgs,
  out: (s: string) => void,
  errOut: (s: string) => void,
  stdinOverrideText?: string | undefined,
  parsedSchemaObj?: Record<string, unknown> | undefined,
  intakeMeta?: {
    readonly intakeJournal: NativeConversationIntakeJournal;
    readonly binding: IntakeBinding;
    readonly resumedRecord?: NativeIntakeJournalRecord | undefined;
  } | undefined,
  isTty?: boolean | undefined,
  isolatedDaemon?: boolean | undefined,
): Promise<number> {
  // Capture durable intake record BEFORE dispatching `turn.send` so crashes/disconnects are recoverable.
  // A run whose message can't be kept doesn't start, unless the folder can only be read.
  let intakeRecord: NativeIntakeJournalRecord | undefined;
  if (intakeMeta) {
    try {
      const now = Date.now();
      const requestId = intakeMeta.resumedRecord?.command.requestId ?? `req_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const inputId = intakeMeta.resumedRecord?.command.inputId ?? `inp_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const expectedRequestId = intakeMeta.resumedRecord ? intakeMeta.resumedRecord.command.requestId : null;
      intakeRecord = intakeMeta.intakeJournal.save(
        intakeMeta.binding,
        {
          command: {
            requestId,
            inputId,
            text: parsed.prompt ?? '',
          },
          sessionId,
          state: intakeMeta.resumedRecord?.state ?? 'captured',
          stage: 'routing',
          route: null,
          reason: null,
        },
        expectedRequestId,
      );
    } catch (err) {
      if (!isReadOnlyFilesystemError(err)) {
        const why = err instanceof Error ? err.message : String(err);
        const msg = err instanceof NativeIntakeJournalError && err.code === 'mismatch'
          ? `The run has not begun, since what was kept of the runs that were cut off can't be read: ${why}\nTo remove it: goodvibes run --intake-cancel`
          : why;
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'native-unknown', sessionId, error: msg })}\n`);
        } else {
          errOut(`Error: ${stripAllAnsi(msg)}\n`);
        }
        return exitCodeForStopReason('native-unknown');
      }
      // Read-only filesystem fallback: proceed best-effort strictly for EROFS / EACCES / EPERM
    }
  }

  return new Promise<number>((resolveRun) => {
    let settled = false;
    let cancelling = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sendResolved = false;
    let targetTurnId: string | undefined;
    let queuedMessageId: string | undefined;
    /** What the reply said each time before the user paused it elsewhere, or sent the agent an instruction. */
    const earlierParts: string[] = [];
    /** The turn that a pause cut off, until another one goes on with it. */
    let pausedTurnId: string | undefined;
    /** What has come of the turn that runs. */
    let written = '';
    /** The message of the reply that this is in. */
    let writtenIn: string | undefined;
    /** The next text goes on after one that was cut off, so it does not follow it on the same line. */
    let isAfterCut = false;
    /** Below what was written into the reply it goes on in another message of the same turn. */
    const goOnIn = (messageId: string): void => {
      if (writtenIn !== undefined && writtenIn !== messageId) {
        earlierParts.push(written);
        written = '';
        given = new GivenText();
        isAfterCut = true;
      }
      writtenIn = messageId;
    };
    /** The whole reply, with this as its last part. */
    const wholeReply = (last: string): string => answerOf([...earlierParts, last], undefined).content;
    let modelTurnsObserved = 0;
    const activeToolWave = new Set<string>();
    const settledToolCalls = new Set<string>();
    let sawResultSinceLastToolCall = false;
    const usageByTurnKey = new Map<string, TurnUsage>();
    const headlessDeltaDedup = new StreamingDeltaDeduplicator();
    let emittedTextDelta = false;
    /** What the terminal has of the message that is being written. */
    let given = new GivenText();
    const giveText = ({ text, isAnew }: GivenPiece): void => {
      if (isAnew) {
        errOut(stdoutIsTty ? `\n\n${ANSWER_BEGINS_ANEW}` : `${ANSWER_BEGINS_ANEW}\n`);
        isAfterCut = true;
      }
      if (!text) return;
      if (isAfterCut && emittedTextDelta) out('\n\n');
      isAfterCut = false;
      emittedTextDelta = true;
      out(ttyAnsiStripper ? ttyAnsiStripper.feed(text) : text);
    };
    const stdoutIsTty = isTty ?? Boolean(process.stdout.isTTY);
    const ttyAnsiStripper = stdoutIsTty ? new StreamingAnsiStripper() : null;

    const recordTurnUsage = (sid: string, turnId: string | undefined, u: TurnUsage): TurnUsage => {
      const key = `${sid}:${turnId ?? 'default'}`;
      const prev = usageByTurnKey.get(key);
      // Within a single `(sessionId, turnId)`, drivers may emit cumulative step updates (take max so
      // `--max-budget-usd` never double-counts); across distinct turns & child sessions, sum totals!
      const merged: TurnUsage = prev
        ? {
            inputTokens: Math.max(prev.inputTokens, u.inputTokens),
            outputTokens: Math.max(prev.outputTokens, u.outputTokens),
            ...(prev.cacheReadTokens !== undefined || u.cacheReadTokens !== undefined
              ? { cacheReadTokens: Math.max(prev.cacheReadTokens ?? 0, u.cacheReadTokens ?? 0) }
              : {}),
            ...(prev.cacheWriteTokens !== undefined || u.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: Math.max(prev.cacheWriteTokens ?? 0, u.cacheWriteTokens ?? 0) }
              : {}),
            // What the program says of the cost takes the place of what was worked out until then.
            ...addCosts(u.costUsd === undefined || (!prev.costIs && (prev.costUsd ?? 0) > u.costUsd) ? prev : u),
          }
        : u;
      usageByTurnKey.set(key, merged);
      return getAggregateUsage()!;
    };

    const getAggregateUsage = (): TurnUsage | undefined => {
      if (usageByTurnKey.size === 0) return undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      for (const u of usageByTurnKey.values()) {
        inputTokens += u.inputTokens;
        outputTokens += u.outputTokens;
        if (u.cacheReadTokens !== undefined) { cacheReadTokens += u.cacheReadTokens; hasCacheRead = true; }
        if (u.cacheWriteTokens !== undefined) { cacheWriteTokens += u.cacheWriteTokens; hasCacheWrite = true; }
      }
      return {
        inputTokens,
        outputTokens,
        ...(hasCacheRead ? { cacheReadTokens } : {}),
        ...(hasCacheWrite ? { cacheWriteTokens } : {}),
        ...addCosts(...usageByTurnKey.values()),
      };
    };
    const bufferedEnvelopes: EventEnvelope[] = [];
    let stdinPermRl: ReturnType<typeof createInterface> | null = null;
    let stdinClosed = false;
    const pendingApprovalIds = new Set<string>();
    /** The ones of them that ask whether to buy. */
    const purchaseApprovalIds = new Set<string>();
    interface StdinDecision {
      readonly approved: boolean;
      readonly scope: 'once' | 'session' | 'workspace';
      readonly reason?: string | undefined;
      readonly answers?: readonly ApprovalAnswer[] | undefined;
    }
    const preloadedDecisions = new Map<string, StdinDecision>();
    const wildcardDecisions: StdinDecision[] = [];
    /** The agents of the chat, with their names. */
    const trackedChildSessions = new Map<string, string>();
    const runningChildSessions = new Set<string>();
    /** The ones of them that are paused, or were stopped for an instruction: they go on in their next turn. */
    const interruptedChildren = new Set<string>();
    /** The ones that work on another computer. No turn is told of here: the chat says that it is at work, and its last message how that went. */
    const childrenElsewhere = new Set<string>();
    const lastRepliesElsewhere = new Map<string, Pick<MessageRecord, 'deliveryState' | 'error' | 'content'>>();
    const bufferedChildEnvelopes: EventEnvelope[] = [];
    /** The agents that did not finish, with what became of each. */
    const unfinishedChildren = new Map<string, { readonly what: string; readonly isFailed: boolean }>();
    let pendingParentCompletion: { readonly finalContent: string } | null = null;
    const replySoFar = (): string => pendingParentCompletion?.finalContent ?? wholeReply(written);
    const isTargetTurnActive = (): boolean =>
      sendResolved && (!queuedMessageId || targetTurnId !== undefined);

    const cancelRunningChildren = async (): Promise<void> => {
      if (runningChildSessions.size === 0) return;
      const targets = [...runningChildSessions];
      runningChildSessions.clear();
      await Promise.all(targets.map((cid) => cancelWithGrace(client, cid)));
    };

    const finish = (code: number, keepIntakeForRecovery = false): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (stdinPermRl) { try { stdinPermRl.close(); } catch { /* ignore */ } stdinPermRl = null; }
      for (const signal of endSignals()) process.off(signal, onSignal);
      unsub();
      unsubState();
      if (intakeMeta && !keepIntakeForRecovery && intakeRecord) {
        try {
          intakeMeta.intakeJournal.remove(
            intakeMeta.binding,
            intakeRecord.command.requestId,
            intakeRecord.command.inputId,
          );
        } catch { /* ignore */ }
      }
      resolveRun(code);
    };

    const resolveApprovalNow = (
      approvalId: string,
      approved: boolean,
      scope: 'once' | 'session' | 'workspace',
      reason?: string,
      answers?: readonly ApprovalAnswer[],
      inAdvance = false,
    ): void => {
      pendingApprovalIds.delete(approvalId);
      void client.call('approval.resolve', {
        approvalId,
        approved,
        scope,
        inAdvance,
        ...(reason ? { reason } : {}),
        ...(answers ? { answers } : {}),
      }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // The card stays open when an answer does not fit it: another line may answer it.
        const wanted = isRefused(err, 'ONLY_LASTING') ? '"scope": "session"' : isRefused(err, 'ANSWERS_WRONG') ? '"answers"' : undefined;
        if (!wanted) return;
        errOut(`Warning: ${sanitizeDisplayText(message)} Answer approval ${sanitizeDisplayText(approvalId)} with ${wanted} or "approved": false.\n`);
        if (stdinClosed) {
          refuseUnanswered(approvalId);
        } else {
          pendingApprovalIds.add(approvalId);
        }
      });
    };
    const refuseUnanswered = (approvalId: string): void =>
      resolveApprovalNow(approvalId, false, 'once', 'No answer came: the input of the run ended', undefined, true);

    const steps = new HeadlessSteps();
    /** What the run was not allowed to do, by the card that asked for it. A card that went away with its agent was not answered, so it has no scope. */
    const refused = new Map<string, { readonly tool: string; readonly summary: string; readonly reason?: string }>();
    const noteRefusal = ({ id, toolName, summary, status, scope, decisionReason }: ApprovalRecord): void => {
      if (status === 'denied' && scope !== undefined) refused.set(id, { tool: toolName, summary, ...(decisionReason ? { reason: decisionReason } : {}) });
    };

    /** Whether to buy is for the user alone to answer, wherever they see the card, and the run waits for it. */
    const isLeftToUser = (approval: ApprovalRecord): boolean => {
      if (approval.toolName !== PURCHASE_TOOL || parsed.answerPermissions === 'deny') return false;
      if (!purchaseApprovalIds.has(approval.id)) errOut(`Asked you in GoodVibes: ${sanitizeDisplayText(approval.summary)}\n`);
      purchaseApprovalIds.add(approval.id);
      return true;
    };

    /** The answer of `--answer-permissions=allow`, or the no of a run that was given none. */
    const answerByFlag = (approval: ApprovalRecord): void => {
      if (isLeftToUser(approval)) return;
      const unanswerable = parsed.answerPermissions === 'allow' && Boolean(approval.questions?.length);
      if (unanswerable) errOut(`A question needs an answer: declined ${sanitizeDisplayText(approval.id)}.\n`);
      const allow = parsed.answerPermissions === 'allow' && !unanswerable;
      void client.call('approval.resolve', {
        approvalId: approval.id,
        approved: allow,
        // The first choice is once wherever once works.
        scope: approvalChoices(approval)[0] ?? 'once',
        inAdvance: true,
        reason: unanswerable
          ? 'A question needs an answer'
          : allow
            ? 'Allowed via --answer-permissions=allow'
            : 'Nobody can be asked in this run. --autonomy or --answer-permissions=allow lets it do more',
      }).catch(() => {});
    };

    const MAX_PRELOADED_DECISIONS = 512;
    const handleInteractivePermissionLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsedLine: unknown;
      try {
        parsedLine = JSON.parse(trimmed);
      } catch (err) {
        errOut(`Warning: This line is no answer, it is no JSON: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        return;
      }
      if (!parsedLine || typeof parsedLine !== 'object' || Array.isArray(parsedLine)) {
        errOut('Warning: This line is no answer. An answer looks like this: {"approvalId":"…","approved":true}\n');
        return;
      }
      const msg = parsedLine as { approvalId?: unknown; approved?: unknown; scope?: unknown; reason?: unknown; sessionId?: unknown; answers?: unknown };
      if (typeof msg.approved !== 'boolean') {
        errOut('Warning: This answer has no "approved", which is true or false.\n');
        return;
      }
      if (msg.sessionId !== undefined) {
        if (typeof msg.sessionId !== 'string' || (msg.sessionId !== sessionId && !trackedChildSessions.has(msg.sessionId))) {
          errOut(`Warning: This answer is for another chat, ${sanitizeDisplayText(String(msg.sessionId))}.\n`);
          return;
        }
      }
      const scope = msg.scope === 'session' || msg.scope === 'workspace' ? msg.scope : 'once';
      const reason = typeof msg.reason === 'string' ? msg.reason : undefined;
      const parsedAnswers = msg.answers === undefined ? undefined : ApprovalAnswerSchema.array().safeParse(msg.answers);
      if (parsedAnswers && !parsedAnswers.success) {
        errOut('Warning: The "answers" of this answer can\'t be read.\n');
        return;
      }
      const answers = parsedAnswers?.data;
      if (msg.approvalId === '*' || msg.approvalId === undefined) {
        const nextPending = pendingApprovalIds.values().next().value as string | undefined;
        if (nextPending) {
          resolveApprovalNow(nextPending, msg.approved, scope, reason, answers);
        } else if (wildcardDecisions.length < MAX_PRELOADED_DECISIONS) {
          wildcardDecisions.push({ approved: msg.approved, scope, reason, answers });
        }
        return;
      }
      if (typeof msg.approvalId === 'string' && msg.approvalId.length > 0) {
        // Strict session ownership: ONLY resolve immediately if `approvalId` is pending on THIS session
        // (or a tracked child session). Otherwise queue in `preloadedDecisions` so pre-ack responses match
        // when `approval.requested` arrives for this session, without ever resolving another session's approval.
        if (pendingApprovalIds.has(msg.approvalId)) {
          resolveApprovalNow(msg.approvalId, msg.approved, scope, reason, answers);
        } else {
          if (preloadedDecisions.size >= MAX_PRELOADED_DECISIONS) {
            const oldestKey = preloadedDecisions.keys().next().value;
            if (oldestKey !== undefined) preloadedDecisions.delete(oldestKey);
          }
          preloadedDecisions.set(msg.approvalId, { approved: msg.approved, scope, reason, answers });
        }
        return;
      }
      errOut('Warning: The "approvalId" of this answer can\'t be read.\n');
    };

    // Interactive stdin NDJSON permission responses in stream-json when bare `--answer-permissions` is passed
    if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
      if (stdinOverrideText !== undefined) {
        for (const line of stdinOverrideText.split('\n')) {
          handleInteractivePermissionLine(line);
        }
        stdinClosed = true;
      } else {
        stdinPermRl = createInterface({ input: process.stdin });
        stdinPermRl.on('line', (line) => handleInteractivePermissionLine(line));
        stdinPermRl.on('close', () => {
          stdinClosed = true;
          for (const approvalId of [...pendingApprovalIds]) {
            if (purchaseApprovalIds.has(approvalId)) continue;
            refuseUnanswered(approvalId);
          }
        });
      }
    }

    const finishAfterCancellingChildren = (code: number, emit: () => void): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) { clearTimeout(timer); timer = null; }
      unsub();
      unsubState();
      void cancelRunningChildren().finally(() => {
        if (settled) return;
        emit();
        finish(code);
      });
    };

    const promoteIntakeRecord = (ack: { readonly queued: boolean; readonly messageId: string; readonly turnId?: string }): void => {
      if (!intakeMeta || !intakeRecord) return;
      try {
        intakeRecord = intakeMeta.intakeJournal.save(
          intakeMeta.binding,
          {
            command: intakeRecord.command,
            sessionId,
            messageId: ack.messageId,
            ...(ack.turnId ? { turnId: ack.turnId } : {}),
            state: ack.turnId ? 'turn' : 'processing',
            stage: 'deciding',
            route: 'converse',
            reason: null,
            ...(ack.turnId
              ? { execution: { sourceRevision: 1, target: ack.turnId } }
              : { dispatch: { sourceRevision: 1 } }),
          },
          intakeRecord.command.requestId,
        );
      } catch { /* ignore journal update errors */ }
    };

    const cancelAndFinish = (stopReason: HeadlessStopReason, emit: () => void, keepIfUnconfirmed = true): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) { clearTimeout(timer); timer = null; }
      unsubState();
      const cancelTurnIfStillActive = async (expectedTurnId: string): Promise<boolean> => {
        const hasBufferedTerminal = bufferedEnvelopes.some(
          (env) =>
            env.sessionId === sessionId
            && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled')
            && env.event.turnId === expectedTurnId,
        );
        if (hasBufferedTerminal) {
          return false;
        }
        const detail = await sessionDetailWithGrace(client, sessionId);
        const activeTurnId = detail?.session?.activeTurnId;
        if (typeof activeTurnId === 'string' && activeTurnId.length > 0 && activeTurnId !== expectedTurnId) {
          return false;
        }
        if (
          detail && activeTurnId === null
          && !isWrittenElsewhere(detail, expectedTurnId)
          && detail.messages?.some((m) => m.turnId === expectedTurnId && m.role === 'assistant')
        ) {
          return false;
        }
        return cancelWithGrace(client, sessionId);
      };
      const cancelQueuedItemSafely = async (itemId: string): Promise<boolean> => {
        const outcome = await queueDeleteWithGrace(client, sessionId, itemId);
        if (outcome === 'deleted') return true;
        if (outcome === 'unknown') return false;
        const detail = await sessionDetailWithGrace(client, sessionId);
        if (!detail || !Array.isArray(detail.messages) || !Array.isArray(detail.queued)) {
          return false;
        }
        const userMsg = detail.messages.find(
          (m) => m.role === 'user' && m.id === itemId && typeof m.turnId === 'string' && m.turnId.length > 0,
        );
        if (userMsg?.turnId) {
          if (detail.session?.activeTurnId === userMsg.turnId || isWrittenElsewhere(detail, userMsg.turnId)) {
            const cancelled = await cancelWithGrace(client, sessionId);
            if (!cancelled) {
              promoteIntakeRecord({ queued: false, messageId: itemId, turnId: userMsg.turnId });
              return false;
            }
            return true;
          }
          promoteIntakeRecord({ queued: false, messageId: itemId, turnId: userMsg.turnId });
          return false;
        }
        const inQueued = detail.queued.some((q) => q.id === itemId);
        const inMessages = detail.messages.some((m) => m.id === itemId);
        if (!inQueued && !inMessages) {
          return true;
        }
        return false;
      };
      const performCancel = async (): Promise<boolean> => {
        await cancelRunningChildren();
        if (!sendResolved) {
          let ackTimer: ReturnType<typeof setTimeout> | undefined;
          const ack = await Promise.race([
            sendPromise.catch(() => null),
            new Promise<null>((r) => {
              ackTimer = setTimeout(() => r(null), 500);
              unrefTimer(ackTimer);
            }),
          ]);
          if (ackTimer !== undefined) clearTimeout(ackTimer);
          unsub();
          if (ack?.queued && !ack.turnId) {
            const dequeuedEnv = bufferedEnvelopes.find(
              (env) =>
                env.sessionId === sessionId
                && env.event.type === 'queue.dequeued'
                && env.event.itemId === ack.messageId,
            );
            if (dequeuedEnv && dequeuedEnv.event.type === 'queue.dequeued') {
              promoteIntakeRecord({ queued: false, messageId: ack.messageId, turnId: dequeuedEnv.event.turnId });
              return cancelTurnIfStillActive(dequeuedEnv.event.turnId);
            }
            return cancelQueuedItemSafely(ack.messageId);
          }
          if (ack?.turnId) {
            const cancelled = await cancelTurnIfStillActive(ack.turnId);
            if (!cancelled) {
              promoteIntakeRecord(ack);
            }
            return cancelled;
          }
          // `turn.send` never acknowledged before cancellation timeout: server state is unknown!
          return false;
        }
        unsub();
        if (queuedMessageId && !targetTurnId) {
          return cancelQueuedItemSafely(queuedMessageId);
        }
        return targetTurnId ? cancelTurnIfStillActive(targetTurnId) : cancelWithGrace(client, sessionId);
      };
      void performCancel().then((confirmed) => {
        if (settled) return;
        emit();
        finish(exitCodeForStopReason(stopReason), keepIfUnconfirmed && !confirmed);
      });
    };

    const emitFinalFrame = (result: Record<string, unknown>): void => {
      const aggregateUsage = getAggregateUsage();
      let payload: Record<string, unknown> = { ...result, ...steps.result() };
      if (refused.size > 0) payload = { ...payload, refused: [...refused.values()] };
      if (parsed.output === 'json') {
        out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ...payload, ...(aggregateUsage ? { usage: aggregateUsage } : {}) })}\n`);
      } else if (parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, type: 'TURN_RESULT', ...payload, ...(aggregateUsage ? { usage: aggregateUsage } : {}) })}\n`);
      }
    };

    const emitCancelled = (content: string, why = 'Stopped before the end.'): void => {
      emitFinalFrame({ ok: false, stopReason: 'cancelled', cancelled: true, sessionId, content, error: why });
      if (parsed.output === 'text') errOut(`${emittedTextDelta ? '\n' : ''}${stripAllAnsi(why)}\n`);
    };
    const endCancelled = (content: string, why?: string): void =>
      finishAfterCancellingChildren(exitCodeForStopReason('cancelled'), () => emitCancelled(content, why));

    const onSignal = (signal: NodeJS.Signals): void => {
      endAsInterrupted(signal);
      cancelAndFinish('cancelled', () => emitCancelled(replySoFar()), true);
    };

    for (const signal of endSignals()) process.on(signal, onSignal);

    const unsubState = client.subscribeState((st) => {
      if (st.connection === 'disconnected' && !settled && !cancelling) {
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason: 'disconnected', sessionId, error: 'The connection to GoodVibes was lost' });
        } else {
          errOut('The connection to GoodVibes was lost. How far the run came: goodvibes run --intake-status\n');
        }
        finish(exitCodeForStopReason('disconnected'), true);
      }
    });

    if (parsed.timeoutMs && parsed.timeoutMs > 0) {
      timer = setTimeout(() => {
        cancelAndFinish('timeout', () => {
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: false, stopReason: 'timeout', sessionId, error: 'The time of --timeout was over before the answer was done' });
          } else {
            errOut('The time of --timeout was over before the answer was done.\n');
          }
        }, true);
      }, parsed.timeoutMs);
    }

    const extractEventTurnId = (ev: EventEnvelope['event']): string | undefined => {
      if (ev.type === 'approval.requested') return ev.approval.turnId;
      if ('turnId' in ev) return (ev as { turnId?: string }).turnId;
      return undefined;
    };

    const processEnvelope = (rawEnv: EventEnvelope): void => {
      if (settled || cancelling) return;
      if (rawEnv.sessionId !== sessionId) return;

      const env = headlessDeltaDedup.process(rawEnv);
      if (!env) return;

      if (queuedMessageId && !targetTurnId) {
        if (env.event.type === 'queue.dequeued' && env.event.itemId === queuedMessageId) {
          targetTurnId = env.event.turnId;
          promoteIntakeRecord({ queued: false, messageId: queuedMessageId, turnId: env.event.turnId });
        } else if (env.event.type === 'queue.deleted' && env.event.itemId === queuedMessageId) {
          endCancelled('', 'The message was deleted while it waited, so the agent never got it.');
        } else {
          const end = endOfChat(env.event);
          if (end) endCancelled('', `The chat ${end} before the message had its turn.`);
        }
        return;
      }

      // After a pause, or for a message sent from elsewhere, the reply goes on in another turn.
      if (env.event.type === 'turn.started' && !targetTurnId) {
        targetTurnId = env.event.turnId;
        pausedTurnId = undefined;
      }
      const evTurnId = extractEventTurnId(env.event);
      if (targetTurnId && evTurnId && evTurnId !== targetTurnId) return;
      steps.take(env);

      if (env.event.type === 'turn.started' && env.event.assistantMessageId === writtenIn) {
        written = '';
        given.beginsAnew();
      }
      if (env.event.type === 'turn.delta' || env.event.type === 'turn.completed' || env.event.type === 'turn.cancelled') goOnIn(env.event.assistantMessageId);
      if (env.event.type === 'turn.delta') written += env.event.delta;
      if (parsed.output === 'stream-json') {
        out(streamJsonLine(env, Boolean(parsed.omitAccumulated)));
      } else if (parsed.output === 'text') {
        if (env.event.type === 'turn.delta') giveText(given.next(env.event.delta));
        else if (env.event.type === 'turn.completed' && emittedTextDelta) giveText(given.rest(env.event.content));
      }

      const end = endOfChat(env.event);
      if (end) {
        endCancelled(replySoFar(), `The chat ${end} before the answer was done.`);
        return;
      }

      if (env.event.type === 'turn.usage') {
        const agg = recordTurnUsage(sessionId, evTurnId, env.event.usage);
        if (agg.costUsd !== undefined && parsed.maxBudgetUsd !== undefined && agg.costUsd > parsed.maxBudgetUsd) {
          cancelAndFinish('budget_exceeded', () => {
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason: 'budget_exceeded', sessionId, error: `Exceeded --max-budget-usd ($${parsed.maxBudgetUsd})` });
            } else {
              errOut(`Exceeded --max-budget-usd ($${parsed.maxBudgetUsd}).\n`);
            }
          }, true);
          return;
        }
      }

      if (env.event.type === 'turn.tool_call') {
        const callId = env.event.tool.callId;
        // What the chat says about the run itself, for example that a choice no longer counts. JSON has it among its steps.
        if (env.event.tool.toolName === 'sandbox_warning' && parsed.output === 'text') {
          errOut(`${emittedTextDelta ? '\n' : ''}${sanitizeDisplayText(env.event.tool.label)}\n`);
        }
        if (env.event.tool.status === 'running') {
          // If a prior wave already received at least one result and another call missed its `turn.tool_result`,
          // close out the stale wave so `--max-turns` can never be permanently disabled.
          if (sawResultSinceLastToolCall && activeToolWave.size > 0 && !activeToolWave.has(callId)) {
            activeToolWave.clear();
            modelTurnsObserved += 1;
            sawResultSinceLastToolCall = false;
          }
          // Only trip --max-turns when a NEW tool wave begins after maxTurns waves already completed,
          // so `--max-turns 1` allows 1 tool wave AND lets the model synthesize its final text answer!
          if (activeToolWave.size === 0 && parsed.maxTurns !== undefined && modelTurnsObserved >= parsed.maxTurns) {
            cancelAndFinish('max_turns', () => {
              if (parsed.output === 'json' || parsed.output === 'stream-json') {
                emitFinalFrame({ ok: false, stopReason: 'max_turns', sessionId, error: `Exceeded --max-turns (${parsed.maxTurns})` });
              } else {
                errOut(`Exceeded --max-turns (${parsed.maxTurns}).\n`);
              }
            }, true);
            return;
          }
          if (!settledToolCalls.has(callId)) {
            activeToolWave.add(callId);
          }
        } else {
          // Terminal tool_call status ('done' | 'error' | 'cancelled') without a separate `turn.tool_result`
          settledToolCalls.add(callId);
          if (activeToolWave.delete(callId)) {
            sawResultSinceLastToolCall = true;
            if (activeToolWave.size === 0) {
              modelTurnsObserved += 1;
              sawResultSinceLastToolCall = false;
            }
          }
        }
      }

      if (env.event.type === 'turn.tool_result') {
        const callId = env.event.callId;
        settledToolCalls.add(callId);
        // Only count a completed tool-call wave when this result actually closes an active wave call
        // (never double-count duplicate results or results for non-running calls).
        if (activeToolWave.delete(callId)) {
          sawResultSinceLastToolCall = true;
          if (activeToolWave.size === 0) {
            modelTurnsObserved += 1;
            sawResultSinceLastToolCall = false;
          }
        }
      }

      if (env.event.type === 'approval.resolved') {
        pendingApprovalIds.delete(env.event.approval.id);
        noteRefusal(env.event.approval);
      } else if (env.event.type === 'approval.requested') {
        // In interactive stdin mode under stream-json, use preloaded/live stdin NDJSON responses or fail-closed on EOF
        if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
          const approvalId = env.event.approval.id;
          const exact = preloadedDecisions.get(approvalId);
          if (exact) {
            preloadedDecisions.delete(approvalId);
            resolveApprovalNow(approvalId, exact.approved, exact.scope, exact.reason, exact.answers);
            return;
          }
          const wildcard = wildcardDecisions.shift();
          if (wildcard) {
            resolveApprovalNow(approvalId, wildcard.approved, wildcard.scope, wildcard.reason, wildcard.answers, true);
            return;
          }
          if (env.event.approval.toolName === PURCHASE_TOOL) purchaseApprovalIds.add(approvalId);
          else if (stdinClosed) {
            refuseUnanswered(approvalId);
            return;
          }
          pendingApprovalIds.add(approvalId);
          return;
        }
        answerByFlag(env.event.approval);
      } else if (env.event.type === 'turn.completed') {
        const { content: finalContent, schemaError } = answerOf([...earlierParts, env.event.content ?? ''], parsedSchemaObj);
        const failEarly = (stopReason: HeadlessStopReason, msg: string, content?: string): void => {
          finishAfterCancellingChildren(exitCodeForStopReason(stopReason), () => {
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason, sessionId, ...(content !== undefined ? { content } : {}), error: msg });
            } else {
              errOut(`Error: ${stripAllAnsi(msg)}.\n`);
            }
          });
        };
        if (!finalContent.trim()) {
          failEarly('empty_response', 'Model returned an empty response');
          return;
        }
        if (schemaError) {
          failEarly('schema_error', schemaError, finalContent);
          return;
        }
        if (runningChildSessions.size > 0) {
          // Reconcile running children against live state and handle any pending child approvals
          // so we never hang indefinitely on a child already in `waiting_approval` or already settled.
          const liveSessions = client.getState().sessions;
          const liveApprovals = client.getState().approvals;
          for (const cid of [...runningChildSessions]) {
            if (interruptedChildren.has(cid)) continue;
            const liveChild = liveSessions.find((s) => s.id === cid);
            if (!liveChild || (liveChild.status !== 'running' && liveChild.status !== 'waiting_approval' && !liveChild.activeTurnId)) {
              runningChildSessions.delete(cid);
              continue;
            }
            for (const appr of liveApprovals) {
              if (appr.sessionId === cid && !pendingApprovalIds.has(appr.id)) {
                handleChildApprovalEvent({
                  seq: 0,
                  eventId: `reconcile:${appr.id}`,
                  ts: appr.createdAt,
                  sessionId: cid,
                  event: { type: 'approval.requested', approval: appr },
                });
              }
            }
          }
          if (runningChildSessions.size > 0) {
            pendingParentCompletion = { finalContent };
            return;
          }
        }
        endWithReply(finalContent);
      } else if (env.event.type === 'turn.cancelled' && (env.event.isSteered || env.event.isPaused)) {
        // Stopped for an instruction sent from elsewhere, or paused there, it goes on in the next turn.
        earlierParts.push(env.event.partialContent);
        if (env.event.isPaused) pausedTurnId = env.event.turnId;
        written = '';
        writtenIn = undefined;
        given = new GivenText();
        isAfterCut = true;
        targetTurnId = queuedMessageId = undefined;
      } else if (env.event.type === 'turn.cancelled') {
        // One that is stopped while it is paused has been written down already.
        endCancelled(wholeReply(env.event.turnId === pausedTurnId ? '' : env.event.partialContent));
      } else if (env.event.type === 'turn.failed') {
        const turnError = env.event.error;
        const stopReason = classifyTurnFailureStopReason(turnError);
        finishAfterCancellingChildren(exitCodeForStopReason(stopReason), () => {
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: false, stopReason, sessionId, error: turnError });
          } else {
            errOut(`Error: ${stripAllAnsi(turnError)}\n`);
          }
        });
      }
    };

    const handleChildApprovalEvent = (env: EventEnvelope): void => {
      if (env.event.type === 'approval.resolved') {
        pendingApprovalIds.delete(env.event.approval.id);
        noteRefusal(env.event.approval);
        return;
      }
      if (env.event.type !== 'approval.requested') return;
      if (parsed.output === 'stream-json') {
        out(streamJsonLine(env, Boolean(parsed.omitAccumulated)));
      }
      if (parsed.answerPermissions === 'stdin' && parsed.output === 'stream-json') {
        const approvalId = env.event.approval.id;
        const exact = preloadedDecisions.get(approvalId);
        if (exact) {
          preloadedDecisions.delete(approvalId);
          resolveApprovalNow(approvalId, exact.approved, exact.scope, exact.reason, exact.answers);
          return;
        }
        const wildcard = wildcardDecisions.shift();
        if (wildcard) {
          resolveApprovalNow(approvalId, wildcard.approved, wildcard.scope, wildcard.reason, wildcard.answers, true);
          return;
        }
        if (env.event.approval.toolName === PURCHASE_TOOL) purchaseApprovalIds.add(approvalId);
        else if (stdinClosed) {
          refuseUnanswered(approvalId);
          return;
        }
        pendingApprovalIds.add(approvalId);
        return;
      }
      answerByFlag(env.event.approval);
    };

    /** The reply is written and no agent works any more. */
    const endWithReply = (content: string): void => {
      const unfinished = [...unfinishedChildren.values()];
      if (unfinished.length > 0) {
        const hasFailed = unfinished.some(({ isFailed }) => isFailed);
        const stopReason = hasFailed ? 'error' : 'cancelled';
        const why = `${unfinished.length === 1 ? 'An agent' : `${unfinished.length} agents`} of this chat did not finish: ${unfinished.map(({ what }) => what).join('; ')}`;
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason, ...(hasFailed ? {} : { cancelled: true }), sessionId, content, error: why });
        } else {
          if (!emittedTextDelta && content) out(`${stdoutIsTty ? stripAllAnsi(content) : content}\n`);
          errOut(`${emittedTextDelta ? '\n' : ''}${hasFailed ? 'Error: ' : ''}${stripAllAnsi(why)}\n`);
        }
        finish(exitCodeForStopReason(stopReason));
        return;
      }
      const stopReason = refused.size > 0 ? 'action_refused' : 'completed';
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        const error = refused.size === 1 ? 'The agent was not allowed to do one thing' : `The agent was not allowed to do ${refused.size} things`;
        emitFinalFrame({ ok: refused.size === 0, stopReason, sessionId, content, ...(refused.size > 0 ? { error } : {}) });
      } else if (parsed.output === 'text') {
        if (!emittedTextDelta && content) {
          out(stdoutIsTty ? stripAllAnsi(content) : content);
        }
        out('\n');
        for (const { summary, reason } of refused.values()) {
          errOut(`Not allowed: ${sanitizeDisplayText(summary)}${reason ? `. ${sanitizeDisplayText(reason)}` : ''}\n`);
        }
      }
      finish(exitCodeForStopReason(stopReason));
    };

    /** An agent has ended its reply. `what` says why it did not finish it. */
    const childEnded = (childId: string, what?: string, isFailed = false): void => {
      runningChildSessions.delete(childId);
      interruptedChildren.delete(childId);
      if (what) unfinishedChildren.set(childId, { what: `"${trackedChildSessions.get(childId) ?? childId}" ${what}`, isFailed });
      if (!pendingParentCompletion || runningChildSessions.size > 0 || settled || cancelling) return;
      const content = pendingParentCompletion.finalContent;
      pendingParentCompletion = null;
      endWithReply(content);
    };

    const processChildEnvelope = (env: EventEnvelope): void => {
      if (settled || cancelling || !isTargetTurnActive()) return;
      if (
        env.event.type === 'session.created'
        && env.event.session.parentSessionId
        && (env.event.session.parentSessionId === sessionId || trackedChildSessions.has(env.event.session.parentSessionId))
      ) {
        trackedChildSessions.set(env.event.session.id, env.event.session.title);
        return;
      }
      if (!env.sessionId || !trackedChildSessions.has(env.sessionId)) return;
      steps.take(env, trackedChildSessions.get(env.sessionId));
      const end = endOfChat(env.event);
      if (end) {
        if (runningChildSessions.has(env.sessionId)) childEnded(env.sessionId, end);
      } else if (env.event.type === 'approval.requested' || env.event.type === 'approval.resolved') {
        handleChildApprovalEvent(env);
      } else if (env.event.type === 'turn.usage') {
        const childTurnId = extractEventTurnId(env.event);
        const agg = recordTurnUsage(env.sessionId, childTurnId, env.event.usage);
        if (agg.costUsd !== undefined && parsed.maxBudgetUsd !== undefined && agg.costUsd > parsed.maxBudgetUsd) {
          cancelAndFinish('budget_exceeded', () => {
            if (parsed.output === 'json' || parsed.output === 'stream-json') {
              emitFinalFrame({ ok: false, stopReason: 'budget_exceeded', sessionId, error: `Exceeded --max-budget-usd ($${parsed.maxBudgetUsd})` });
            } else {
              errOut(`Exceeded --max-budget-usd ($${parsed.maxBudgetUsd}).\n`);
            }
          }, true);
        }
      } else if (env.event.type === 'turn.started') {
        runningChildSessions.add(env.sessionId);
        interruptedChildren.delete(env.sessionId);
        // Whatever became of it before, it works again.
        unfinishedChildren.delete(env.sessionId);
      } else if (env.event.type === 'turn.completed') {
        childEnded(env.sessionId);
      } else if (env.event.type === 'turn.cancelled') {
        if (env.event.isSteered || env.event.isPaused) interruptedChildren.add(env.sessionId);
        else childEnded(env.sessionId, 'was stopped');
      } else if (env.event.type === 'turn.failed') {
        childEnded(env.sessionId, `failed: ${env.event.error}`, true);
      } else if (env.event.type === 'message.upserted') {
        if (env.event.message.role === 'assistant') lastRepliesElsewhere.set(env.sessionId, env.event.message);
      } else if (env.event.type === 'session.updated') {
        const { title, status, activeTurnId } = env.event.session;
        trackedChildSessions.set(env.sessionId, title);
        const isAtWork = status === 'running' || status === 'waiting_approval';
        if (isAtWork && !activeTurnId) {
          childrenElsewhere.add(env.sessionId);
          runningChildSessions.add(env.sessionId);
          unfinishedChildren.delete(env.sessionId);
        } else if (!isAtWork && childrenElsewhere.delete(env.sessionId)) {
          const reply = lastRepliesElsewhere.get(env.sessionId);
          if (reply?.deliveryState === 'failed') childEnded(env.sessionId, `failed: ${reply.error || reply.content}`, true);
          else childEnded(env.sessionId, reply?.deliveryState === 'cancelled' ? 'was stopped' : undefined);
        }
      }
    };

    const isIsolated = Boolean(isolatedDaemon || parsed.standalone);
    /** Nobody is there to answer a plugin. On a service that others use too, only what this run made a plugin ask is ended. */
    const declineQuestions = (questions: readonly PluginQuestion[]): void => {
      for (const { promptId, sessionId: askedIn } of questions) {
        const isOwn = askedIn !== undefined && (askedIn === sessionId || trackedChildSessions.has(askedIn));
        if (isOwn || isIsolated) void client.call('plugins.respondPrompt', { promptId, cancelled: true }).catch(() => {});
      }
    };
    if (isIsolated) declineQuestions(client.getState().pluginScreen?.questions ?? []);

    const unsub = client.subscribeEvents((env: EventEnvelope) => {
      if (settled) return;
      const pluginLine = pluginLineIn(env.event);
      if (pluginLine) {
        if (parsed.output === 'text') errOut(`${pluginLine}\n`);
        return;
      }
      const { questions } = pluginScreenAfter(NOTHING_SHOWN, env.event);
      if (questions.length > 0) {
        declineQuestions(questions);
        return;
      }
      if (cancelling) {
        if (env.sessionId === sessionId) {
          bufferedEnvelopes.push(env);
        }
        return;
      }
      if (env.sessionId !== sessionId) {
        // Scope child session tracking strictly to turns owned by this run:
        // buffer while `turn.send` is in flight, and drop completely while our turn is queued.
        if (!sendResolved) {
          bufferedChildEnvelopes.push(env);
          return;
        }
        if (!isTargetTurnActive()) {
          return;
        }
        processChildEnvelope(env);
        return;
      }
      if (!sendResolved) {
        bufferedEnvelopes.push(env);
        return;
      }
      processEnvelope(env);
    });

    // Pre-dispatch claim: transition `captured` -> `processing` (with `dispatch` fence) on disk BEFORE
    // calling `turn.send` so timeouts, signals, or disconnects while `turn.send` is in flight never
    // leave the journal falsely claiming `state: 'captured'` (`notSent: true` / `nextStep: 'retry'`).
    if (intakeMeta && intakeRecord) {
      try {
        intakeRecord = intakeMeta.intakeJournal.save(
          intakeMeta.binding,
          {
            command: intakeRecord.command,
            sessionId,
            state: 'processing',
            stage: 'deciding',
            route: 'converse',
            reason: null,
            dispatch: { sourceRevision: 1 },
          },
          intakeRecord.command.requestId,
        );
      } catch (err) {
        if (!isReadOnlyFilesystemError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          if (parsed.output === 'json' || parsed.output === 'stream-json') {
            emitFinalFrame({ ok: false, stopReason: 'native-unknown', sessionId, error: msg });
          } else {
            errOut(`Error: ${stripAllAnsi(msg)}\n`);
          }
          finish(exitCodeForStopReason('native-unknown'), true);
          return;
        }
      }
    }

    const sendPromise = client.call<{
      queued: boolean;
      messageId: string;
      turnId?: string;
      /** Files the prompt names that went along in part or not at all. Missing from a service up to 4.4.0. */
      filesNotWhole?: readonly NamedInMessage[];
    }>('turn.send', {
      sessionId,
      content: parsed.prompt!,
    }, { idempotencyKey: newIdempotencyKey() });

    void sendPromise
      .then((res) => {
        if (settled || cancelling) return;
        if (res.turnId) targetTurnId = res.turnId;
        else if (res.queued) queuedMessageId = res.messageId;
        promoteIntakeRecord(res);
        if (res.filesNotWhole) errOut(`${filesNotice(res.filesNotWhole)}\n`);
        sendResolved = true;
        if (isTargetTurnActive()) {
          for (const childEnv of bufferedChildEnvelopes) {
            if (settled || cancelling) break;
            processChildEnvelope(childEnv);
          }
        }
        bufferedChildEnvelopes.length = 0;
        for (const env of bufferedEnvelopes) {
          if (settled || cancelling) break;
          processEnvelope(env);
        }
        bufferedEnvelopes.length = 0;
      })
      .catch((e: unknown) => {
        if (settled || cancelling) return;
        const msg = e instanceof Error ? e.message : String(e);
        // Only downgrade back to `captured` when the daemon explicitly refused `turn.send` via an RPC
        // error while connected and before any turn activity started; NEVER downgrade on disconnect,
        // timeout, signal, or transport error!
        if (
          intakeMeta
          && intakeRecord
          && isConfirmedPreStartRpcRefusal(e, client, bufferedEnvelopes, sessionId)
        ) {
          try {
            intakeRecord = intakeMeta.intakeJournal.save(
              intakeMeta.binding,
              {
                command: intakeRecord.command,
                sessionId,
                state: 'captured',
                stage: 'routing',
                route: null,
                reason: null,
              },
              intakeRecord.command.requestId,
            );
          } catch { /* keep safer `processing` state on downgrade write failure */ }
        }
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          emitFinalFrame({ ok: false, stopReason: 'error', sessionId, error: msg });
        } else {
          errOut(`${stripAllAnsi(msg)}\n`);
        }
        finish(1, true);
      });
  });
}
