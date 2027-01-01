/** What Claude Code asks while it works, brought to the user, and their answers brought back. */
import { stripVTControlCharacters } from 'node:util';
import type { CanUseTool, OnElicitation, OnUserDialog, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalQuestion } from '@goodvibes/contracts';
import {
  answerValues,
  askQuestions,
  canShowMcpPrompt,
  deniedByUser,
  doneOrAborted,
  mcpPromptAnswer,
  mcpPromptRequest,
  offersSessionAnswer,
  questionRequest,
  unshownPromptNote,
  type DriverApprovalOutcome,
  type DriverApprovalRequest,
  type DriverTurnCallbacks,
  type McpPrompt,
  type McpPromptReply,
} from '@goodvibes/driver-core';
import { asPlainRecord, evaluateClaudeCanUseToolRequest, plainRecords, validateClaudeUpdatedToolInput } from './approval-guard.ts';
import { claudePlannedChange } from './tool-display.ts';

/** Who is asked, and until when. Without callbacks nobody is there. */
export interface ClaudeAsker {
  readonly callbacks: DriverTurnCallbacks | null;
  readonly signal: AbortSignal;
}

export interface ClaudeRequestContext {
  /** The session answers a message from a channel, whose sender decides nothing here. */
  readonly isNonOwnerSession: boolean;
  readonly cwd: string;
  /** Claude Code runs without asking, so that what it still asks has a reason of its own. */
  readonly isFullAccess: () => boolean;
  /** The questions of MCP servers the user has approved for the whole conversation. */
  readonly sessionAnswers: Set<string>;
  /** Waits until everything Claude wrote before the request is shown. `isHelpers`: not Claude itself asks. */
  readonly open: (withdrawn: AbortSignal, isHelpers: boolean) => Promise<ClaudeAsker>;
  /** Puts a finished plan into the conversation; false when that is not possible. */
  readonly showPlan: (id: string, plan: string, asker: ClaudeAsker) => boolean;
}

export interface ClaudeRequestHandlers {
  readonly canUseTool: CanUseTool;
  readonly onElicitation: OnElicitation;
  readonly onUserDialog: OnUserDialog;
}

type PermissionOptions = Parameters<CanUseTool>[2];

/** What Claude reads when something is not allowed. */
const REFUSED = {
  byUser: 'The user did not allow this.',
  unasked: 'This needs the user\'s permission, and nobody could be asked for it.',
  stopped: 'The user has stopped this reply.',
  questions: 'The user did not answer these questions. Ask again only if you cannot go on without the answers.',
  planShown: 'The user has your plan now. End your reply here and wait for their message: they will tell you whether to begin.',
  planLost: 'The plan could not be shown to the user. Write it down as your reply instead, then stop and wait for their message.',
};

/** Shell commands whose check failed, in Claude Code's own words. */
const UNCHECKED_DELETES: readonly string[] = [
  'This shell -c script runs rm and could not be checked',
  'A permission rule denies a command in this shell -c script',
];

/**
 * Claude's warning, when it holds back a delete of its own accord. Only then does it ask in Full access,
 * unless a rule of the user says that it shall ask.
 */
function dangerousDelete(toolName: string, { matchedAskRule, decisionReason }: PermissionOptions): string | undefined {
  if (toolName !== 'Bash' || matchedAskRule || typeof decisionReason !== 'string') return undefined;
  const warning = stripVTControlCharacters(decisionReason).replace(/\p{Cc}+/gu, ' ').trim();
  const isDelete = /^dangerous rm(?:dir)?\b/iu.test(warning) || /dangerous removal/iu.test(warning) || UNCHECKED_DELETES.includes(warning);
  return isDelete ? warning : undefined;
}

function refusedDelete(warning: string): string {
  return [
    'Claude Code\'s own safety check stopped this delete. The user did not refuse it, and nothing was run.',
    'Do not try to get the same delete past the check in some other way. If the warning names a safe way to write the command, you may use that one.',
    'Otherwise go on with the rest of the task, and tell the user at the end what is still to be deleted and why you left it.',
    `The warning: ${warning}`,
  ].join('\n');
}

/** The user's answer; undefined when there is none, because nobody is there, asking failed or it came too late. */
async function ask({ callbacks, signal }: ClaudeAsker, request: DriverApprovalRequest): Promise<DriverApprovalOutcome | undefined> {
  if (!callbacks || signal.aborted) return undefined;
  const withSignal = { ...request, signal };
  let outcome: DriverApprovalOutcome | undefined;
  const asking = async (): Promise<void> => {
    outcome = callbacks.onApprovalDetailed
      ? await callbacks.onApprovalDetailed(withSignal, signal)
      : { approved: await callbacks.onApproval(withSignal, signal), scope: 'once' };
  };
  try {
    await doneOrAborted(asking(), signal);
  } catch {
    return undefined;
  }
  // Approving something that was stopped or withdrawn in the meantime allows nothing.
  return signal.aborted ? undefined : outcome;
}

/** What Claude Code no longer asks about in this conversation: what it proposed itself, or else the whole tool. */
function sessionRules(toolName: string, proposed: readonly PermissionUpdate[] = []): PermissionUpdate[] {
  const wholeTool: PermissionUpdate = { type: 'addRules', behavior: 'allow', rules: [{ toolName }], destination: 'session' };
  // Claude Code proposes some of its rules for the settings files, where they would outlast the conversation.
  return proposed.length === 0 ? [wholeTool] : proposed.map((rule) => ({ ...rule, destination: 'session' }));
}

const answerKey = (prompt: McpPrompt): string => JSON.stringify([prompt.serverName, prompt.message]);

/** What Claude Code takes as a server's answer: a form's values are texts, numbers, yes or no, and lists of texts. */
function elicitationResult({ action, content }: McpPromptReply): Awaited<ReturnType<OnElicitation>> {
  if (action !== 'accept' || !content) return { action };
  const values: Record<string, string | number | boolean | string[]> = {};
  for (const [name, value] of Object.entries(content)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') values[name] = value;
    else if (Array.isArray(value)) values[name] = value.filter((one) => typeof one === 'string');
  }
  return { action, content: values };
}

function claudeQuestions(input: unknown): readonly ApprovalQuestion[] {
  return plainRecords(asPlainRecord(input)?.['questions']).flatMap((entry): ApprovalQuestion[] => {
    const { question, header, options, multiSelect } = entry;
    if (typeof question !== 'string') return [];
    return [{
      question,
      ...(typeof header === 'string' && header ? { header } : {}),
      options: plainRecords(options).flatMap(({ label, description }) =>
        (typeof label === 'string' ? [{ label, ...(typeof description === 'string' && description ? { description } : {}) }] : [])),
      multiSelect: multiSelect === true,
      allowText: true,
    }];
  });
}

function idleTime(minutes: unknown): string {
  if (typeof minutes !== 'number' || !(minutes >= 1)) return 'a while';
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return [hours > 0 ? count(hours, 'hour') : '', rest > 0 ? count(rest, 'minute') : ''].filter(Boolean).join(' ');
}

const RESUME_CHOICES = [
  { result: 'compact', label: 'Shorten it and go on', description: 'Claude goes on from a summary, which uses less of your limits.' },
  { result: 'continue', label: 'Keep all of it', description: 'Claude reads the whole conversation again.' },
  { result: 'never', label: 'Keep all of it and do not ask again', description: undefined },
] as const;

function resumeQuestion(payload: unknown): ApprovalQuestion {
  const about = asPlainRecord(payload);
  const tokens = about?.['estimatedTokens'];
  const size = typeof tokens === 'number' && tokens > 0 ? ` It is about ${Math.round(tokens).toLocaleString('en-US')} tokens long.` : '';
  return {
    question: `This conversation has been idle for ${idleTime(about?.['sessionAgeMinutes'])}.${size} How shall Claude go on with it?`,
    options: RESUME_CHOICES.map(({ label, description }) => ({ label, description })),
    allowText: false,
  };
}

export function claudeRequestHandlers(context: ClaudeRequestContext): ClaudeRequestHandlers {
  const { isNonOwnerSession, sessionAnswers } = context;
  /** Work in the background can still ask after the reply. */
  const outlivesTurn = !isNonOwnerSession;

  const canUseTool: CanUseTool = async (toolName, input, options) => {
    const { requestId, toolUseID, signal: withdrawn } = options;
    const answered = toolUseID === undefined ? {} : { toolUseID };
    const refuse = (message: string, asker?: ClaudeAsker): PermissionResult => ({
      behavior: 'deny',
      message: asker?.signal.aborted ? REFUSED.stopped : message,
      ...(asker?.signal.aborted ? { interrupt: true } : {}),
      ...answered,
      decisionClassification: 'user_reject',
    });
    const allow = (updatedInput: Record<string, unknown>, isForSession: boolean): PermissionResult => ({
      behavior: 'allow',
      updatedInput,
      ...(isForSession ? { updatedPermissions: sessionRules(toolName, options.suggestions) } : {}),
      ...answered,
      decisionClassification: isForSession ? 'user_permanent' : 'user_temporary',
    });

    const { approvalReq, baseRiskClass, toolInput, driverHardDeny, hardDenyReason } = evaluateClaudeCanUseToolRequest({
      requestId,
      toolName,
      rawInputUnknown: input,
      isNonOwnerSession,
      title: options.title,
      description: options.description,
      decisionReason: options.decisionReason,
    });
    if (driverHardDeny) return refuse(hardDenyReason ?? REFUSED.unasked);
    const warning = context.isFullAccess() ? dangerousDelete(toolName, options) : undefined;
    if (warning !== undefined) return refuse(refusedDelete(warning));

    const isPlan = toolName === 'ExitPlanMode';
    const isQuestion = toolName === 'AskUserQuestion';
    if (isNonOwnerSession && (isPlan || isQuestion)) return refuse(REFUSED.unasked);
    const asker = await context.open(withdrawn, options.agentID !== undefined);

    if (isPlan) {
      const { plan } = toolInput;
      const isShown = !asker.signal.aborted && typeof plan === 'string' && plan.trim() !== ''
        && context.showPlan(toolUseID ?? requestId, plan, asker);
      return refuse(isShown ? REFUSED.planShown : REFUSED.planLost, asker);
    }
    if (isQuestion) {
      const questions = claudeQuestions(toolInput);
      const given = asker.callbacks
        ? await askQuestions(asker.callbacks, { ...questionRequest({ callId: requestId, toolName, questions }), outlivesTurn }, asker.signal)
        : undefined;
      if (!given) return refuse(asker.callbacks ? REFUSED.questions : REFUSED.unasked, asker);
      const answers = Object.fromEntries(questions.map((question, i) =>
        [question.question, answerValues(question.options.map(({ label }) => label), given[i]).join(', ')]));
      return allow({ ...toolInput, answers }, false);
    }

    const mayMakeRules = options.suppressAlwaysAllowRule !== true;
    const outcome = await ask(asker, {
      ...approvalReq,
      change: claudePlannedChange(toolName, toolInput, context.cwd),
      takesChange: true,
      describe: (changed) => {
        const { summary: label, command, targetPaths } = evaluateClaudeCanUseToolRequest({ requestId, toolName, rawInputUnknown: changed, isNonOwnerSession }).approvalReq;
        return { label, command, targetPaths };
      },
      scopes: mayMakeRules ? ['once', 'session'] : ['once'],
      outlivesTurn,
    });
    if (!outcome) return refuse(REFUSED.unasked, asker);
    if (!outcome.approved) {
      const words = [outcome.deniedWhy ? deniedByUser('this', outcome.deniedWhy) : outcome.reason, outcome.additionalContext].map((said) => said?.trim()).filter(Boolean).join(' — ');
      return refuse(words || REFUSED.byUser);
    }
    const isForSession = mayMakeRules && outcome.scope === 'session';
    if (outcome.updatedInput === undefined) return allow(toolInput, isForSession);
    const changed = validateClaudeUpdatedToolInput({
      toolName,
      baseRiskClass,
      initialRiskClass: approvalReq.riskClass,
      updatedInput: outcome.updatedInput,
      isNonOwnerSession,
    });
    return changed.ok ? allow(changed.effectiveToolInput, isForSession) : refuse(changed.denyReason);
  };

  /** A server may keep a refusal for good, so it only gets one the user has given; anything else is a cancel. */
  const onElicitation: OnElicitation = async (request, { signal: withdrawn, requestId }) => {
    const prompt: McpPrompt = {
      serverName: request.serverName,
      message: request.message,
      mode: request.mode,
      requestedSchema: request.requestedSchema,
      codex: false,
    };
    if (isNonOwnerSession) return { action: 'cancel' };
    if (!canShowMcpPrompt(prompt)) {
      (await context.open(withdrawn, false)).callbacks?.onNote?.(unshownPromptNote(prompt));
      return { action: 'cancel' };
    }
    const offersSession = offersSessionAnswer(prompt);
    if (offersSession && sessionAnswers.has(answerKey(prompt))) return elicitationResult(mcpPromptAnswer(prompt, 'session'));
    const asker = await context.open(withdrawn, false);
    const name = request.displayName?.trim() || request.serverName;
    const outcome = await ask(asker, { ...mcpPromptRequest(prompt, requestId, `Claude Code · ${name}`), outlivesTurn });
    if (!outcome) return { action: 'cancel' };
    if (!outcome.approved) return elicitationResult(mcpPromptAnswer(prompt, 'no'));
    const isForSession = offersSession && outcome.scope === 'session';
    if (isForSession) sessionAnswers.add(answerKey(prompt));
    return elicitationResult(mcpPromptAnswer(prompt, isForSession ? 'session' : 'once', outcome.answers));
  };

  const onUserDialog: OnUserDialog = async ({ dialogKind, payload }, { signal: withdrawn, requestId }) => {
    if (isNonOwnerSession || dialogKind !== 'resume_return') return { behavior: 'cancelled' };
    const asker = await context.open(withdrawn, false);
    if (!asker.callbacks) return { behavior: 'cancelled' };
    const request = questionRequest({ callId: requestId, toolName: dialogKind, questions: [resumeQuestion(payload)] });
    const given = await askQuestions(asker.callbacks, { ...request, outlivesTurn }, asker.signal);
    const choice = RESUME_CHOICES[given?.[0]?.options[0] ?? -1];
    return choice ? { behavior: 'completed', result: choice.result } : { behavior: 'cancelled' };
  };

  return { canUseTool, onElicitation, onUserDialog };
}
