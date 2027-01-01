/** What Codex asks its client while it works, and the answers in the form it reads. */
import { randomUUID } from 'node:crypto';
import type { ApprovalQuestion, AutonomyLevel } from '@goodvibes/contracts';
import {
  answerValues,
  askQuestions,
  canShowMcpPrompt,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  isFullAccessLevel,
  mcpPromptAnswer,
  mcpPromptAppName,
  mcpPromptRequest,
  questionRequest,
  resolveEffectiveHarnessRiskClass,
  unshownPromptNote,
  type DriverApprovalOutcome,
  type DriverApprovalRequest,
  type DriverTurnCallbacks,
  type McpPrompt,
} from '@goodvibes/driver-core';
import { codexCommandCard, codexFileChangeCard, codexPermissionsCard, type CodexCard, type CodexFileChange } from './approval-card.ts';
import { list, record, words, type Fields } from './fields.ts';

/** The turn in which Codex asks, and who is there to answer. */
export interface CodexAskingTurn {
  readonly callbacks: DriverTurnCallbacks;
  /** Aborted when the turn ends or is being stopped. From then on everything is declined. */
  readonly over: AbortSignal;
  readonly level: AutonomyLevel;
  /** The helper that asks; its requests come over the same connection. */
  readonly helperName?: string | undefined;
  /** The files of each change by its item: a request to change files does not name them. */
  readonly changedFiles: ReadonlyMap<string, CodexFileChange>;
  /** The user has approved something for the whole session, which only Codex remembers. */
  readonly onSessionApproval?: (() => void) | undefined;
}

/**
 * The answer to a request of Codex. Without a turn nobody is asked and the request is declined. Undefined
 * for one that GoodVibes does not know.
 */
export async function answerCodexRequest(
  method: string,
  params: Fields,
  turn: CodexAskingTurn | undefined,
): Promise<Fields | undefined> {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return { decision: await answerAction('command', params, turn) };
    case 'item/fileChange/requestApproval':
      return { decision: await answerAction('files', params, turn) };
    case 'item/permissions/requestApproval':
      return answerPermissions(params, turn);
    case 'mcpServer/elicitation/request':
      return answerServerPrompt(params, turn);
    case 'item/tool/requestUserInput':
      return { answers: await answerQuestions(params, turn) };
    default:
      return undefined;
  }
}

type Scope = NonNullable<DriverApprovalOutcome['scope']>;

/** For how long the user approves, and their answers to questions; undefined when they decline, and when the turn is over by the time they answer. */
async function askUser(
  request: DriverApprovalRequest,
  { callbacks, over, onSessionApproval }: CodexAskingTurn,
): Promise<{ readonly scope: Scope; readonly answers: DriverApprovalOutcome['answers'] } | undefined> {
  if (over.aborted) return undefined;
  const card = { ...request, signal: over };
  try {
    const { approved, scope = 'once', answers }: DriverApprovalOutcome = callbacks.onApprovalDetailed
      ? await callbacks.onApprovalDetailed(card, over)
      : { approved: await callbacks.onApproval(card, over) };
    if (!approved || over.aborted) return undefined;
    if (scope === 'session') onSessionApproval?.();
    return { scope, answers };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Commands, changes to files, and more permissions
// ---------------------------------------------------------------------------

type Subject = 'command' | 'files' | 'permissions';

/** The tool and the risk that GoodVibes' own rules judge each of them by. */
const JUDGED_AS = {
  command: { toolName: 'exec', riskClass: 'exec' },
  files: { toolName: 'write', riskClass: 'write' },
  permissions: { toolName: 'permissions', riskClass: 'admin' },
} as const;

async function answerAction(
  subject: 'command' | 'files',
  params: Fields,
  turn: CodexAskingTurn | undefined,
): Promise<'accept' | 'acceptForSession' | 'decline'> {
  if (!turn) return 'decline';
  // Codex asks at Full access as well, about commands it takes for dangerous. The level allows those. A
  // request about the network comes from the list the user made for it, so the user decides.
  if (isFullAccessLevel(turn.level) && !(subject === 'command' && isAboutNetwork(params))) return 'accept';
  const given = await askUser(approvalRequest(subject, params, turn), turn);
  return !given ? 'decline' : given.scope === 'session' ? 'acceptForSession' : 'accept';
}

function isAboutNetwork({ networkApprovalContext, proposedNetworkPolicyAmendments: proposed }: Fields): boolean {
  return Boolean(networkApprovalContext) || (Array.isArray(proposed) && proposed.length > 0);
}

/** This request is answered with what is granted: nothing, or all that was asked for. */
async function answerPermissions(params: Fields, turn: CodexAskingTurn | undefined): Promise<Fields> {
  const given = turn && await askUser(approvalRequest('permissions', params, turn), turn);
  return {
    permissions: given ? record(params['permissions']) ?? {} : {},
    scope: given?.scope === 'session' ? 'session' : 'turn',
  };
}

function approvalRequest(subject: Subject, params: Fields, turn: CodexAskingTurn): DriverApprovalRequest {
  const { toolName, riskClass: usualRisk } = JUDGED_AS[subject];
  // A command that carries text to write counts as a change to files; a risk is never lowered.
  const riskClass = resolveEffectiveHarnessRiskClass(usualRisk, subject === 'command', hasHarnessWritePayload(params));
  const kind = subject === 'permissions' ? 'permissions' : riskClass === 'write' ? 'file-change' : 'command';
  const { primaryCommand: command, targetPaths, unverifiableReason, normalizedRawInput } =
    extractHarnessApprovalTargets({ toolName, riskClass, kind, rawInput: params });
  return {
    callId: String(params['itemId'] ?? params['approvalId'] ?? randomUUID()),
    toolName,
    riskClass,
    kind,
    ...cardOf(subject, params, command, turn.changedFiles),
    command,
    ...(targetPaths.length > 0 ? { targetPaths: [...targetPaths] } : {}),
    rawInput: normalizedRawInput ?? params,
    ...(unverifiableReason ? { unverifiableReason } : {}),
    ...askedBy(turn),
    scopes: ['once', 'session'],
  };
}

function cardOf(subject: Subject, params: Fields, command: string | undefined, changedFiles: CodexAskingTurn['changedFiles']): CodexCard {
  switch (subject) {
    case 'command':
      return codexCommandCard(params, command);
    case 'files':
      return codexFileChangeCard(params, changedFiles.get(String(params['itemId'])));
    case 'permissions':
      return codexPermissionsCard(params);
  }
}

const askedBy = ({ helperName }: CodexAskingTurn): { readonly askedBy?: string } =>
  helperName ? { askedBy: `Codex · ${helperName}` } : {};

// ---------------------------------------------------------------------------
// What an MCP server asks through Codex
// ---------------------------------------------------------------------------

async function answerServerPrompt(params: Fields, turn: CodexAskingTurn | undefined): Promise<Fields> {
  const prompt: McpPrompt = {
    serverName: words(params['serverName']) ?? 'MCP server',
    message: words(params['message']) ?? '',
    mode: words(params['mode']),
    requestedSchema: params['requestedSchema'],
    meta: params['_meta'],
    codex: true,
  };
  // A server can take a refusal for the user's lasting answer, so a prompt nobody saw is called off instead.
  const calledOff = { action: 'cancel' };
  if (!turn) return calledOff;
  if (!canShowMcpPrompt(prompt)) {
    turn.callbacks.onNote?.(unshownPromptNote(prompt));
    return calledOff;
  }
  const request = mcpPromptRequest(prompt, randomUUID(), `Codex · ${mcpPromptAppName(prompt)}`);
  // No level knows the answer to a question.
  if (isFullAccessLevel(turn.level) && !request.questions) return { ...mcpPromptAnswer(prompt, 'once') };
  const given = await askUser(request, turn);
  if (turn.over.aborted) return calledOff;
  if (!given) return { ...mcpPromptAnswer(prompt, 'no') };
  return { ...mcpPromptAnswer(prompt, given.scope === 'workspace' ? 'once' : given.scope, given.answers) };
}

// ---------------------------------------------------------------------------
// Questions to the user
// ---------------------------------------------------------------------------

interface AskedQuestion {
  /** Codex finds the answer under it. */
  readonly id: string;
  readonly shown: ApprovalQuestion;
}

/** The user's answers by question. Codex has no way to say that they declined: then there are none. */
async function answerQuestions(params: Fields, turn: CodexAskingTurn | undefined): Promise<Fields> {
  if (!turn) return {};
  const questions = list(params['questions']).map(askedQuestion);
  const answers = await askQuestions(
    turn.callbacks,
    questionRequest({
      callId: String(params['itemId'] ?? randomUUID()),
      toolName: words(params['toolName']) ?? 'codex_user_input',
      questions: questions.map(({ shown }) => shown),
      ...askedBy(turn),
    }),
    turn.over,
  );
  if (!answers) return {};
  return Object.fromEntries(questions.map(({ id, shown }, position) =>
    [id, { answers: answerValues(shown.options.map(({ label }) => label), answers[position]) }]));
}

function askedQuestion(value: unknown, position: number): AskedQuestion {
  const { id: givenId, header: givenHeader, question, options: listed, isOther, isSecret } = record(value) ?? {};
  const id = words(givenId) ?? `q_${position}`;
  const header = words(givenHeader);
  const options = list(listed).flatMap((entry) => {
    const { label, description } = record(entry) ?? {};
    if (typeof label !== 'string' || !label) return [];
    const about = words(description);
    return [{ label, ...(about ? { description: about } : {}) }];
  });
  return {
    id,
    shown: {
      ...(header ? { header } : {}),
      question: words(question) ?? header ?? id,
      options,
      allowText: isOther === true || options.length === 0,
      ...(isSecret === true ? { secret: true } : {}),
    },
  };
}
