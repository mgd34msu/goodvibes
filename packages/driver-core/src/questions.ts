/** Questions an external program puts to the user, and the way back for the answers. */
import type { ApprovalAnswer, ApprovalQuestion } from '@goodvibes/contracts';
import type { DriverApprovalRequest, DriverTurnCallbacks } from './index.ts';

export function questionRequest(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly questions: readonly ApprovalQuestion[];
  readonly askedBy?: string | undefined;
  readonly reason?: string | undefined;
}): DriverApprovalRequest {
  return {
    callId: input.callId,
    toolName: input.toolName,
    riskClass: 'read',
    summary: input.questions[0]?.question || input.toolName,
    scopes: ['once'],
    questions: input.questions,
    ...(input.askedBy ? { askedBy: input.askedBy } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  };
}

/** The user's answers, one per question; undefined when the user declined or nobody could be asked. */
export async function askQuestions(
  callbacks: DriverTurnCallbacks,
  request: DriverApprovalRequest,
  signal: AbortSignal,
): Promise<readonly ApprovalAnswer[] | undefined> {
  if (signal.aborted || !callbacks.onApprovalDetailed || !request.questions?.length) return undefined;
  try {
    const outcome = await callbacks.onApprovalDetailed({ ...request, signal }, signal);
    return outcome.approved && !signal.aborted ? outcome.answers : undefined;
  } catch {
    return undefined;
  }
}

/** The chosen options under the program's own names, and then what the user typed. */
export function answerValues(names: readonly string[], answer: ApprovalAnswer | undefined): string[] {
  const chosen = (answer?.options ?? []).flatMap((position) => {
    const name = names[position];
    return name === undefined ? [] : [name];
  });
  return answer?.text ? [...chosen, answer.text] : chosen;
}
