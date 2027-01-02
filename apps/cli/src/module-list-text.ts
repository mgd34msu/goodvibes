/** What a person reads of the lists of the modules: on the command line, and in a chat that runs line by line. */
import { clockOffText, stateWords, tokenLine, type WorkingMachine } from '@goodvibes/client-runtime';
import { WATCHED_BRANCH_WORDS, watchedCheckWords, watchEndText, type WatchedCheck, type WatchEnd } from '@goodvibes/client-runtime/ci-check-text';
import { watchedForgeName, type WatchedForgeId } from '@goodvibes/client-runtime/watched-branch-form';
import { tailscaleText, type TailscaleState } from '@goodvibes/client-runtime/tailscale';
import { compareNames, firstChars, hookText, SCHEDULES_AND_WATCHERS, scheduleTimeText, type ListedHook, type ScheduleList } from '@goodvibes/contracts';
import { sshSignInText } from '@goodvibes/contracts/ssh-runs';
import { discoverAcpPresets, type DiscoveredAcpPreset } from '@goodvibes/driver-core';
import { sanitizeDisplayText as clean, stripAllAnsi } from './tui/ansi-sanitize.ts';

const SHOWN_OF_A_MEMORY = 100;

interface InProject {
  /** The name of its project. */
  readonly project?: string | undefined;
}

/** One line for each, or what is said when there is none. */
const linesOf = <T>(rows: readonly T[], whenNone: string, partsOf: (row: T) => readonly string[]): string =>
  rows.length === 0
    ? `${whenNone}\n`
    : rows.map((row) => `  ${partsOf(row).map(clean).filter((part) => part !== '').join('  ')}\n`).join('');

const inProject = (project: string | undefined): string => (project ? `in ${project}` : '');
const onOrOff = (isOn: boolean): string => (isOn ? '[on ]' : '[off]');

/** What became of one of them. `isDone` false: the service did not know the ID. */
export const changedLine = (what: string, id: string, isDone: boolean | undefined, did: string): string =>
  (isDone === false ? `There is no ${what} "${clean(id)}".\n` : `The ${what} ${clean(id)} is ${did}.\n`);

/** The rows with the names of their projects. */
export const withProject = <T extends { readonly projectId?: string | undefined }>(
  rows: readonly T[], projects: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): Array<T & InProject> => rows.map((row) => ({ ...row, project: projects.find(({ id }) => id === row.projectId)?.name }));

/** How it is started is left out on a connection that may not set it up. */
type ListedAcpAgent = Pick<DiscoveredAcpPreset, 'id' | 'displayName' | 'installed'> & Partial<Pick<DiscoveredAcpPreset, 'binary' | 'args'>>;

/** What `acp.agents.list` gives. */
export interface AcpAgentsAnswer {
  /** Those a chat can have. */
  readonly agents?: readonly ListedAcpAgent[] | undefined;
  /** Known ones, which can be added. Missing on a connection that may not set them up. */
  readonly presets?: readonly ListedAcpAgent[] | undefined;
}

/** Those that are set up, then the others. Null: a service that doesn't know the call. It has the agents this version knows, on this computer. */
export function shownAcpAgents(answer: AcpAgentsAnswer | null): readonly ListedAcpAgent[] {
  const { agents = [], presets = [] } = answer ?? { presets: discoverAcpPresets() };
  return [...agents, ...presets.filter(({ id }) => !agents.some((agent) => agent.id === id))];
}

export const acpAgentLines = (answer: AcpAgentsAnswer | null): string[] =>
  shownAcpAgents(answer).map(({ id, displayName, installed, binary, args = [] }) => {
    const command = binary ? ` (${clean([binary, ...args].join(' '))})` : '';
    return `${installed ? '✓' : '·'} ${clean(id).padEnd(16)} ${clean(displayName)}${command} [${installed ? 'installed' : 'not installed'}]`;
  });

export interface ListedMemory { readonly id: string; readonly title: string; readonly content: string }

export const memoryLines = (memories: readonly ListedMemory[], isSearch: boolean): string =>
  linesOf(memories, isSearch ? 'No memory has these words.' : 'There are no memories yet.', ({ id, title, content }) => {
    const whole = clean(content);
    const shown = firstChars(whole, SHOWN_OF_A_MEMORY);
    return [id, `${title}: ${shown}${shown === whole ? '' : '…'}`];
  });

export const knowledgeLines = (entries: ReadonlyArray<{ readonly id: string; readonly title: string }>, isSearch: boolean): string =>
  linesOf(entries, isSearch ? 'No entry has these words.' : 'There are no entries yet.', ({ id, title }) => [id, title]);

export interface ListedSkill extends InProject {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly reviewState?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly problem?: string | undefined;
}

export interface SkillList {
  readonly skills: readonly ListedSkill[];
  /** What lies in the folders for skills and is not used. Missing from a service up to 4.4.0. */
  readonly leftOut?: ReadonlyArray<{ readonly path: string; readonly why: string }> | undefined;
}

export const skillLines = ({ skills, leftOut = [] }: SkillList): string =>
  linesOf(skills, 'There are no skills yet. A skill is a folder with a file named SKILL.md.', (skill) => [
    `${skill.id} [${skill.reviewState ?? 'approved'}, ${skill.enabled === false ? 'off' : 'on'}]`,
    `${skill.name}: ${skill.description} (${skill.project ? 'this project' : 'all projects'})`,
    skill.problem ?? '',
  ]) + (leftOut.length === 0 ? '' : `Not used:\n${linesOf(leftOut, '', ({ path, why }) => [path, why])}`);

export const foundSkillsLine = (skills: readonly unknown[]): string => `Found ${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}.\n`;

export interface ChangedSkill { readonly id: string; readonly reviewState?: string | undefined; readonly enabled?: boolean | undefined }

export const changedSkillLine = ({ id, reviewState = 'approved', enabled }: ChangedSkill): string =>
  `${clean(id)}: ${clean(reviewState)}, switched ${enabled === false ? 'off' : 'on'}.\n`;

export const hookLines = (hooks: readonly ListedHook[]): string =>
  linesOf(hooks, 'There are no hooks yet.', (hook) => [hook.id, `${hook.name}: ${hookText(hook)}`]);

export function scheduleLines({ schedules, defaultTimeZone, areOn }: Omit<ScheduleList, 'schedules'> & {
  readonly schedules: ReadonlyArray<ScheduleList['schedules'][number] & InProject>;
}): string {
  const lines = linesOf(schedules, 'There are no schedules yet.', (schedule) => [
    onOrOff(schedule.enabled), schedule.id, scheduleTimeText(schedule, defaultTimeZone), schedule.name, inProject(schedule.project),
  ]);
  return schedules.length > 0 && areOn === false ? `  ${SCHEDULES_AND_WATCHERS.whenOff}\n${lines}` : lines;
}

export interface ListedWorkflow extends InProject { readonly id: string; readonly name: string }

export const workflowLines = (workflows: readonly ListedWorkflow[]): string =>
  linesOf(workflows, 'There are no workflows yet.', ({ id, name, project }) => [id, name, inProject(project)]);

/** A step that waits for the person. */
export interface AskedStep { readonly stepId: string; readonly prompt: string; readonly choices?: readonly string[] | undefined }

const askedLine = ({ stepId, prompt, choices = [] }: AskedStep): string =>
  `${clean(stepId)}: ${clean(prompt)}${choices.length > 0 ? ` (${choices.map(clean).join(' / ')})` : ''}`;

export interface ListedRun {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: string;
  readonly waitsOn?: string | undefined;
  readonly pendingApprovals?: readonly AskedStep[] | undefined;
}

/** With what the steps ask that wait for the person. */
export const workflowRunLines = (runs: readonly ListedRun[]): string => (runs.length === 0
  ? linesOf(runs, 'No workflow has run yet.', () => [])
  : runs.map((run) => {
    const { runId, workflowId, status, waitsOn, pendingApprovals = [] } = run;
    const state = status === 'running' && pendingApprovals.length > 0 ? stateWords('waiting_approval') : waitsOn ?? stateWords(status);
    return `${linesOf([run], '', () => [runId, workflowId, `[${state}]`])}${pendingApprovals.map((step) => `    ${askedLine(step)}\n`).join('')}`;
  }).join(''));

/** Someone who waits for a run is told that it waits for them, and how to answer. */
export const askedRunLines = (runId: string, step: AskedStep): string =>
  `Waits for you: ${askedLine(step)}\nAnswer in an app or with \`goodvibes workflows approve ${clean(runId)} ${clean(step.stepId)}${step.choices?.length ? ' <choice>' : ''}\`.\n`;

export const answeredStepLine = (stepId: string, isApproved: boolean): string => `${isApproved ? 'Approved' : 'Rejected'} the step ${clean(stepId)}.\n`;

export const cancelledRunLine = (runId: string, isCancelled: boolean): string =>
  (isCancelled ? `The run ${clean(runId)} is cancelled.\n` : `No run "${clean(runId)}" is going.\n`);

/** `runs`: the command that shows how it goes. */
export const startedRunLine = (runId: string, runs: string): string => `The workflow has started (${clean(runId)}). \`${runs}\` shows how it goes.\n`;

export interface EndedStep {
  readonly stepId: string;
  readonly status: string;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
}

const indented = (text: string | undefined): string =>
  (text?.trim() ? `${stripAllAnsi(text).trimEnd().replace(/^/gm, '    ')}\n` : '');

/** How a run has ended, and what each step gave. */
export const endedRunLines = ({ runId, status, results = [] }: {
  readonly runId: string; readonly status: string; readonly results?: readonly EndedStep[] | undefined;
}): string => `The workflow's run ${clean(runId)}: ${clean(stateWords(status))}.\n${results
  .map((step) => `  ${clean(step.stepId)}  [${clean(stateWords(step.status))}]\n${indented(step.error)}${indented(step.output)}`)
  .join('')}`;

export interface ListedChannel { readonly id: string; readonly kind: string; readonly label: string; readonly enabled: boolean }

export const channelLines = (channels: readonly ListedChannel[]): string =>
  linesOf(channels, 'There are no channels yet.', ({ id, kind, label, enabled }) => [onOrOff(enabled), id, `(${kind})`, label]);

export const sentLine = (channelId: string): string => `Sent to ${clean(channelId)}.\n`;

export const tailscaleLine = (state: TailscaleState): string => `${clean(tailscaleText(state))}\n`;

export interface TailscaleDevice { readonly hostName?: string | undefined; readonly dnsName?: string | undefined; readonly online?: boolean | undefined }

export const tailscaleDeviceLines = (devices: readonly TailscaleDevice[]): string =>
  linesOf(devices, 'No other device is in your Tailscale network.', ({ hostName, dnsName, online }) => [
    hostName || dnsName || 'a device without a name', hostName && dnsName ? dnsName : '', online ? 'online' : 'offline',
  ]);

export interface ListedSshHost { readonly id: string; readonly label: string; readonly username: string; readonly host: string; readonly port: number }

export const sshHostLines = (hosts: readonly ListedSshHost[]): string =>
  linesOf(hosts, 'There are none yet. Add one in the web app under Places, Machines, SSH Hosts.', (host) => [
    host.id, `${host.label} (${sshSignInText(host)})`,
  ]);

export interface ListedMachine extends Pick<WorkingMachine, 'id' | 'label' | 'draining' | 'hasToken' | 'clockOff'> { readonly online: boolean }

/** Of a computer that was entered by hand nobody knows whether it is on until a workflow step goes there. */
const whatItTakes = (machine: ListedMachine): readonly (string | undefined)[] => {
  const takesNone = machine.draining ? 'takes no work from the others' : undefined;
  return machine.hasToken === undefined ? [machine.online ? 'can be reached' : "can't be reached", clockOffText(machine), takesNone] : [takesNone ?? tokenLine(machine)];
};

export const machineLines = (machines: readonly ListedMachine[]): string =>
  linesOf([...machines].sort((one, other) => compareNames(one.label, other.label)), 'No machine shares the work yet.', (machine) => [
    machine.id, `${machine.label}: ${whatItTakes(machine).filter(Boolean).join(', ')}`,
  ]);

/** A computer that was entered by hand gets nothing but workflow steps. */
export const machineForTaskLine = (machine: Pick<ListedMachine, 'label' | 'hasToken'> | null): string => {
  if (!machine) return 'No machine can take such a task now.\n';
  return `${machine.hasToken === undefined ? 'The task' : 'A workflow step'} would go to ${clean(machine.label)}.\n`;
};

export interface OpenPage { readonly pageId: string; readonly title: string; readonly url: string }

export const pageLines = (pages: readonly OpenPage[]): string =>
  linesOf(pages, 'No page is open.', ({ pageId, title, url }) => [pageId, title ? `${title} (${url})` : url]);

export interface WatchedChecks extends InProject {
  readonly id: string;
  readonly forge: WatchedForgeId;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus: keyof typeof WATCHED_BRANCH_WORDS;
  readonly endedBy?: WatchEnd;
  readonly failingChecks?: readonly string[] | undefined;
  /** Why they could not be read the last time. */
  readonly lastError?: string | undefined;
}

export const watchedChecksLines = (watched: readonly WatchedChecks[]): string =>
  linesOf(watched, 'Nothing is watched yet.', ({ id, forge, owner, repo, ref, lastStatus, endedBy, failingChecks = [], lastError, project }) => [
    id,
    `${owner}/${repo} ${ref} at ${watchedForgeName(forge)}: ${endedBy
      ? `${watchEndText(endedBy)}, so the watch has ended`
      : `${WATCHED_BRANCH_WORDS[lastStatus]}${lastStatus === 'failing' && failingChecks.length > 0 ? ` (${failingChecks.join(', ')})` : ''}`}`,
    inProject(project),
    lastError ? `The last look failed: ${lastError}` : '',
  ]);

/** The checks of one branch, below how they stand together. */
export const checkLines = ({ target, checks }: { readonly target: WatchedChecks; readonly checks: readonly WatchedCheck[] }): string =>
  watchedChecksLines([{ ...target, failingChecks: [] }])
  + (target.endedBy && checks.length === 0 ? '' : linesOf(checks, 'There are no checks yet.', (check) => [`${check.name}: ${watchedCheckWords(check)}`]));
