/** What is new around the user, as the assistant gets it. A key is the same on all of the user's machines, so that they look at it once. */
import { createHash } from 'node:crypto';
import { reminderText } from '@goodvibes/client-runtime';
import type { NewThing, OutsideSource } from '@goodvibes/mod-assistant';
import type { CalendarNews } from '@goodvibes/mod-calendar';
import type { CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { MailThatCameIn } from '@goodvibes/mod-email';
import type { DueOccasion } from '@goodvibes/mod-occasions';
import type { WorkflowDefinition, WorkflowRunRecord } from '@goodvibes/mod-workflows';
import type { DaemonContext } from './daemon-context.ts';
import { workflowSources } from './workflow-sources.ts';

const ON_THEIR_DEVICES = 'The devices of the user show a notice about this already.';

const hash = (...parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const lines = (...all: readonly (string | false | undefined)[]): string => all.filter(Boolean).join('\n');

/** What a chat has read from outside, without the times. */
export const readFromIn = (exposure: Pick<DaemonContext['exposure'], 'get'>, sessionId: string): OutsideSource[] =>
  exposure.get(sessionId).map(({ surface, origin }) => ({ surface, origin }));

/** Hands it to the assistant, also what comes in while GoodVibes still starts. */
export const assistantTeller = ({ live, sink, whenToolsReady }: Pick<DaemonContext, 'live' | 'sink' | 'whenToolsReady'>) => (things: readonly NewThing[]): void => {
  const tell = (): void => { if (!live.daemonStopped && !sink.isClosed()) live.assistant?.arrived(things); };
  if (live.assistant) tell();
  else void whenToolsReady([]).then(tell);
};

export const mailThing = ({ id, messageId, fromAddr, subject, text, receivedAt, arrivedAt }: MailThatCameIn): NewThing => ({
  source: 'mail',
  key: messageId === undefined ? hash(receivedAt, fromAddr, subject) : hash(messageId),
  id,
  title: subject.trim() || '(no subject)',
  text,
  at: arrivedAt ?? receivedAt,
  from: { surface: 'email', origin: fromAddr },
});

export const calendarThing = ({ what, event, text }: CalendarNews): NewThing => {
  const { id, title, startIso, endIso, location, cancelled, etag, organizer, calendarId } = event;
  return {
    source: 'calendar',
    key: `${id}:${hash(what, title, startIso, endIso, location, cancelled, etag)}`,
    id,
    title: title.trim() || '(no title)',
    text,
    at: Date.now(),
    from: { surface: 'calendar', origin: organizer ?? calendarId },
  };
};

export const dateThing = (due: DueOccasion, isShown: boolean): NewThing => ({
  source: 'date',
  key: `${due.id}/${due.targetYear}/${due.cadenceStage}`,
  id: due.id,
  title: due.title,
  text: lines(reminderText(due), isShown && ON_THEIR_DEVICES),
  at: Date.now(),
});

/** `runs` are the runs that failed, as the forge names them. */
export const checkThing = ({ id, owner, repo, ref, updatedAt }: CiWatchTarget, { runs, summary, isShown }: {
  readonly runs: readonly string[];
  readonly summary: string;
  readonly isShown: boolean;
}): NewThing => ({
  source: 'check',
  key: `${owner}/${repo}@${ref}:${hash(runs.length > 0 ? [...runs].sort() : updatedAt)}`,
  id,
  title: `Failed: ${owner}/${repo}@${ref}`,
  text: lines(summary, isShown && ON_THEIR_DEVICES),
  at: Date.now(),
  from: { surface: 'ci', origin: `${owner}/${repo}` },
});

/** Something that runs by itself and did not get as far as a chat, or whose chat hung. */
export const notRunThing = (key: string, title: string, why: string, sessionId?: string): NewThing => ({
  source: 'automation', key, ...(sessionId === undefined ? {} : { id: sessionId }), title, text: `This did not work: ${why.trim() || 'no reason was given.'}`, at: Date.now(),
});

export function workflowThing(
  { sink, exposure }: Pick<DaemonContext, 'sink' | 'exposure'>,
  { runId, status, results }: WorkflowRunRecord,
  { name, steps }: Pick<WorkflowDefinition, 'name' | 'steps'>,
): NewThing {
  const last = results.findLast(({ output }) => output?.trim());
  const { stepSessionIds, hasReadOutside } = workflowSources(sink, runId, undefined);
  const readFrom = stepSessionIds.flatMap((id) => readFromIn(exposure, id));
  // The chat of a step can be gone, or was on another machine.
  if (hasReadOutside && readFrom.length === 0) readFrom.push({ surface: 'mcp', origin: `workflow:${runId}:steps` });
  return {
    source: 'automation',
    key: runId,
    title: `Workflow: ${name}`,
    text: lines(
      status === 'failed' ? 'It has failed.' : 'It is done.',
      ...steps.map((step) => {
        const result = results.find(({ stepId }) => stepId === step.id);
        return `- ${step.name}: ${result?.status ?? 'not begun'}${result?.error ? `, ${result.error}` : ''}`;
      }),
      last && `What came last:\n${last.output}`,
    ),
    at: Date.now(),
    readFrom,
  };
}
