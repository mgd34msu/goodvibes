/**
 * How a task is written for a program that speaks A2A. The first draft (`tasks/send`), 0.2 to 0.3 (`message/send`) and 1.0
 * (`SendMessage`) say the same in different words. `tasks/get` and the names of the states are the same in the first two, so what
 * they get has the fields of both, and each reads its own.
 */
import type { ExternalProtocolRunStatus } from '@goodvibes/kernel';

export type A2aForm = 'draft' | '0.3' | '1.0';

export type A2aAction = 'send' | 'stream' | 'get' | 'cancel';

export interface A2aCall {
  readonly action: A2aAction;
  readonly form: A2aForm;
}

const CALLS: ReadonlyMap<string, A2aCall> = new Map<string, A2aCall>([
  ['tasks/send', { action: 'send', form: 'draft' }],
  ['tasks/sendSubscribe', { action: 'stream', form: 'draft' }],
  ['tasks/get', { action: 'get', form: 'draft' }],
  ['tasks/cancel', { action: 'cancel', form: 'draft' }],
]);

export const a2aCallOf = (method: string): A2aCall | undefined => CALLS.get(method);

/** A message of the chat a task is in. */
export interface TaskMessage {
  readonly id: string;
  readonly isByUser: boolean;
  readonly text: string;
}

interface TaskNames {
  readonly id: string;
  readonly sessionId: string;
}

/** What there is to say of a task. */
export interface TaskView extends TaskNames {
  readonly status: ExternalProtocolRunStatus;
  readonly changedAt: number;
  /** What the reply says. Missing as long as it works. */
  readonly text?: string | undefined;
  /** What kept it from its end. */
  readonly problem?: string | undefined;
  readonly history?: readonly TaskMessage[] | undefined;
}

type Written = Record<string, unknown>;

/** The reply is the only artifact of a task. */
const ARTIFACT_ID = 'reply';

const STATES: Readonly<Record<ExternalProtocolRunStatus, string>> = {
  queued: 'submitted',
  running: 'working',
  suspended: 'input-required',
  completed: 'completed',
  failed: 'failed',
  canceled: 'canceled',
};

const isOver = ({ text }: TaskView): boolean => text !== undefined;

const partOf = (form: A2aForm, text: string): Written => (form === '1.0' ? { text } : { type: 'text', kind: 'text', text });

/** What the draft takes for the result: the reply, and why it goes no further. */
const wholeOf = ({ text, problem }: TaskView): string => [text, problem].filter(Boolean).join('\n\n');

function writtenMessage(form: A2aForm, { id, isByUser, text }: TaskMessage, chatId: string, taskId?: string): Written {
  const role = isByUser ? 'user' : 'agent';
  return {
    ...(form === '1.0' ? {} : { kind: 'message' }),
    messageId: id,
    role: form === '1.0' ? `ROLE_${role.toUpperCase()}` : role,
    parts: [partOf(form, text)],
    contextId: chatId,
    ...(taskId === undefined ? {} : { taskId }),
  };
}

function writtenStatus(form: A2aForm, task: TaskView): Written {
  const { id, sessionId, status, changedAt, problem } = task;
  // The newer ones have the reply as an artifact only, and say here why there is no more of it.
  const said = form === 'draft' && isOver(task) ? wholeOf(task) : problem;
  const state = STATES[status];
  return {
    state: form === '1.0' ? `TASK_STATE_${state.toUpperCase().replace('-', '_')}` : state,
    timestamp: new Date(changedAt).toISOString(),
    ...(said === undefined ? {} : { message: writtenMessage(form, { id: `${id}-status`, isByUser: false, text: said }, sessionId, id) }),
  };
}

export function writtenTask(form: A2aForm, task: TaskView): Written {
  const { id, sessionId, text, history } = task;
  const result = form === 'draft' && isOver(task) ? wholeOf(task) : text;
  return {
    ...(form === '1.0' ? {} : { kind: 'task', sessionId }),
    id,
    contextId: sessionId,
    status: writtenStatus(form, task),
    ...(result ? { artifacts: [{ artifactId: ARTIFACT_ID, parts: [partOf(form, result)] }] } : {}),
    ...(history ? { history: history.map((message) => writtenMessage(form, message, sessionId)) } : {}),
  };
}

/** The answer to a message: the task it has become. */
export const answerToMessage = (form: A2aForm, task: TaskView): Written =>
  (form === '1.0' ? { task: writtenTask(form, task) } : writtenTask(form, task));

const namesOf = (form: A2aForm, { id, sessionId }: TaskNames): Written =>
  ({ ...(form === '1.0' ? {} : { id, sessionId }), taskId: id, contextId: sessionId });

/** The first event of a stream: the task as it is now. */
export const openingEvent = (form: A2aForm, task: TaskView): Written =>
  (form === '1.0' ? { task: writtenTask(form, task) } : { ...writtenTask(form, task), final: isOver(task) });

/** The task is in another state now. */
export function statusEvent(form: A2aForm, task: TaskView): Written {
  const event = { ...namesOf(form, task), status: writtenStatus(form, task) };
  return form === '1.0' ? { statusUpdate: event } : { kind: 'status-update', ...event, final: isOver(task) };
}

/** A piece of the reply. Without `append` it takes the place of all that came before. */
export function replyEvent(form: A2aForm, task: TaskNames, text: string, place: { readonly append: boolean; readonly lastChunk: boolean }): Written {
  const artifact = { artifactId: ARTIFACT_ID, parts: [partOf(form, text)] };
  const event = { ...namesOf(form, task), ...place };
  if (form === '1.0') return { artifactUpdate: { ...event, artifact } };
  // The draft has the place inside the artifact.
  return { kind: 'artifact-update', ...event, artifact: { ...artifact, ...place } };
}
