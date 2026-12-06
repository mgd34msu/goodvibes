/**
 * daemon-work-delegation.ts, a terminal program's delegations run on the
 * daemon's one runner (tools/agent/work-delegation.ts). A model's `agent`
 * call that would have started a contract in this program (a decision model
 * set, not outside every contract), and a team's or a recipe's agents, are
 * handed to the daemon as a piece of work for this program's project and
 * conversation (`work.delegate`, the call naming both); the record that asked
 * follows that work and settles with its result.
 *
 * Following is reading: the work is read (`work.list`) when the daemon says a
 * run, a request or a plan changed and when its event stream is back, never
 * on a clock. The record's progress line is where the work stands in the Work
 * place's words. The work is the daemon's: closing this program stops only
 * the following (the work runs on, and its result waits in Work), and only
 * the conversation's own cancel of the record stops the work.
 */
import { programCallHeadersFor, subscribeDaemonEventFrames } from '@goodvibes/engine/platform/platform/runtime/client';
import type {
  AgentRecord,
  AgentWorkDelegation,
  DelegatedWork,
  DelegatedWorkActivityEntry,
  DelegatedWorkChildSummary,
  DelegatedWorkRunView,
  DelegatedWorkStep,
  DelegatedWorkUpdate,
} from '@goodvibes/engine/platform/platform/tools';
import type { ShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import type { ConnectedHostConfigReader } from './connected-host-client.js';
import { captureOperatorConnection } from './operator-connection-owner.js';

export interface DaemonWorkDelegationOptions {
  readonly shellPaths: ShellPathService;
  readonly configManager: ConnectedHostConfigReader;
  readonly program: 'tui' | 'agent';
}

export interface DaemonWorkDelegation extends AgentWorkDelegation {
  /** The program is closing: stop following every work (each runs on; its result waits in Work). Never stops a work. */
  close(): void;
}

/** The longest task text one piece of work takes (the ledger's limit on what was asked). */
const GOAL_LIMIT = 20_000;

type Answer = Readonly<Record<string, unknown>>;
const record = (value: unknown): Answer => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Answer : {};
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];

function normalizeActivityKind(value: string): DelegatedWorkActivityEntry['kind'] {
  if (value === 'phase' || value === 'tool' || value === 'message' || value === 'check')
    return value;
  return undefined;
}

function extractActivityEntries(raw: unknown): readonly DelegatedWorkActivityEntry[] {
  const entries: DelegatedWorkActivityEntry[] = [];
  for (const item of list(raw)) {
    const rec = record(item);
    const entryText = text(rec['text']);
    const at = num(rec['at']);
    if (!entryText || at === undefined) continue;
    const kind = normalizeActivityKind(text(rec['kind']));
    const state = text(rec['state']) || undefined;
    const agentId = text(rec['agentId']) || undefined;
    const agentLabel = text(rec['agentLabel']) || undefined;
    entries.push({
      at,
      text: entryText,
      ...(kind !== undefined ? { kind } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(agentLabel !== undefined ? { agentLabel } : {}),
    });
  }
  return entries;
}

/** Where a piece of work stands, as the Work place says it (work-place.ts STATE_WORDS). */
const STATE_WORDS: Readonly<Record<string, string>> = {
  'not-started': 'in Work, not started', 'plan-waiting': 'its plan waits for you in Work (Ctrl+G then m → Work and agents)', starting: 'starting on the daemon',
  interrupted: 'cut off when the daemon stopped; go on with it in Work (Ctrl+G then m → Work and agents)', running: 'running on the daemon',
  'needs-you': 'needs you in Work (Ctrl+G then m → Work and agents)', 'step-failed': 'a step failed: run it again, go on without it or stop it in Work (Ctrl+G then m → Work and agents)',
};

/** Short single-line title for progress displays (never dumps a multi-line delegated brief). */
function shortTitleOf(raw: string): string {
  const first = raw.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? raw.trim();
  return first.length > 72 ? `${first.slice(0, 69)}...` : first;
}

/** Summarize live step progress from `work.run.steps` so the terminal shows real progress instead of a static line. */
function stepProgressSummary(state: string, runView: Answer): string {
  const steps = list(runView['steps']).map(record);
  if (steps.length === 0) {
    const planningPhase = text(runView['planningPhase']);
    return state === 'running' || state === 'starting'
      ? (planningPhase || 'planning steps on the daemon')
      : (Object.hasOwn(STATE_WORDS, state) ? STATE_WORDS[state]! : state);
  }
  const done = steps.filter((step) => {
    const status = text(step['status']);
    return status === 'passed' || status === 'completed';
  }).length;
  const running = steps.filter((step) => text(step['status']) === 'running');
  const checking = steps.filter((step) => {
    const status = text(step['status']);
    return status === 'nudged' || status === 'checking';
  });
  const count = `${done}/${steps.length} steps done`;
  if (state !== 'running' && state !== 'starting') {
    return `${Object.hasOwn(STATE_WORDS, state) ? STATE_WORDS[state]! : state} (${count})`;
  }
  const namesOf = (entries: readonly Answer[]): string => entries
    .slice(0, 2)
    .map((step) => shortTitleOf(text(step['title']) || text(step['id'])))
    .filter(Boolean)
    .join(', ');
  if (running.length > 0) {
    const more = running.length > 2 ? ` (+${running.length - 2} more)` : '';
    return `${count} · running: ${namesOf(running)}${more}`;
  }
  if (checking.length > 0) {
    return `${count} · checking: ${namesOf(checking)}`;
  }
  return done >= steps.length ? `${count} · finalizing on the daemon` : `${count} · running on the daemon`;
}

/** Minimum interval between fleet-driven delegated-work refreshes so child tool chatter doesn't hammer `work.list`. */
const FLEET_REFRESH_DEBOUNCE_MS = 750;
/** Watchdog refresh cadence so long same-state daemon runs still pull real progress when no coarse SSE transition fires. */
const WATCHDOG_REFRESH_INTERVAL_MS = 45_000;
const WATCHDOG_REFRESH_QUIET_MS = 40_000;

/** Extract structured run info from a `work.list` entry's `run` payload for live agent tabs and work-tree rows. */
export function extractDelegatedWorkRunView(workId: string, state: string, runView: Answer): DelegatedWorkRunView {
  const contractId = text(runView['contractId']) || undefined;
  const status = text(runView['status']) || state || 'running';
  const statusLine = text(runView['statusLine']) || undefined;
  const held = text(runView['held']) || undefined;
  const planningPhase = text(runView['planningPhase']) || undefined;
  const lastActivityAt = num(runView['lastActivityAt']);
  const recentActivity = extractActivityEntries(runView['recentActivity']);
  const steps: DelegatedWorkStep[] = list(runView['steps']).map((entry) => {
    const step = record(entry);
    const id = text(step['id']);
    const stepTitle = text(step['title']) || id || 'step';
    const stepStatus = text(step['status']) || 'pending';
    const role = text(step['role']) || undefined;
    const agentId = text(step['agentId']) || undefined;
    const model = text(step['model']) || undefined;
    const activity = text(step['activity']) || undefined;
    const heardAt = num(step['heardAt']);
    return {
      id: id || stepTitle,
      title: stepTitle,
      status: stepStatus,
      ...(role !== undefined ? { role } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(activity !== undefined ? { activity } : {}),
      ...(heardAt !== undefined ? { heardAt } : {}),
    };
  });
  const rawChildren = list(runView['activeChildren']).map(record);
  const activeChildren: DelegatedWorkChildSummary[] = [];
  for (const child of rawChildren) {
    const id = text(child['id']);
    const label = text(child['label']) || text(child['name']) || id;
    if (!id && !label) continue;
    const role = text(child['role']) || undefined;
    const model = text(child['model']) || undefined;
    const childState = text(child['state']) || text(child['status']) || 'running';
    const activity = text(child['activity']) || undefined;
    const elapsedMs = num(child['elapsedMs']);
    const startedAt = num(child['startedAt']);
    const contractUnitId = text(child['contractUnitId']) || undefined;
    const childLastActivityAt = num(child['lastActivityAt']);
    const toolCalls = num(child['toolCalls']);
    const turnCount = num(child['turnCount']);
    const inputTokens = num(child['inputTokens']);
    const outputTokens = num(child['outputTokens']);
    const cacheReadTokens = num(child['cacheReadTokens']);
    const filesRead = num(child['filesRead']);
    const filesChanged = num(child['filesChanged']);
    const childRecentActivity = extractActivityEntries(child['recentActivity']);
    activeChildren.push({
      id: id || label,
      label,
      ...(role !== undefined ? { role } : {}),
      ...(model !== undefined ? { model } : {}),
      state: childState,
      ...(activity !== undefined ? { activity } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(contractUnitId !== undefined ? { contractUnitId } : {}),
      ...(childLastActivityAt !== undefined ? { lastActivityAt: childLastActivityAt } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(filesRead !== undefined ? { filesRead } : {}),
      ...(filesChanged !== undefined ? { filesChanged } : {}),
      ...(childRecentActivity.length > 0 ? { recentActivity: childRecentActivity } : {}),
    });
  }
  return {
    workId,
    ...(contractId !== undefined ? { contractId } : {}),
    ...(state ? { state } : {}),
    status,
    ...(statusLine !== undefined ? { statusLine } : {}),
    ...(held !== undefined ? { held } : {}),
    ...(planningPhase !== undefined ? { planningPhase } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(recentActivity.length > 0 ? { recentActivity } : {}),
    steps,
    ...(activeChildren.length > 0 ? { activeChildren } : {}),
  };
}

/** Stable comparison string so progress emits whenever either the text line or structured run details change. */
function delegatedRunFingerprint(run: DelegatedWorkRunView): string {
  const stepPart = run.steps.map((s) => `${s.id}:${s.status}:${s.title}:${s.role ?? ''}:${s.agentId ?? ''}:${s.model ?? ''}:${s.activity ?? ''}:${s.heardAt ?? ''}`).join('|');
  const childPart = (run.activeChildren ?? []).map((c) => `${c.id}:${c.state}:${c.activity ?? ''}:${c.toolCalls ?? ''}:${c.turnCount ?? ''}:${c.outputTokens ?? ''}:${c.lastActivityAt ?? ''}:${c.recentActivity?.length ?? 0}`).join('|');
  const lastActivity = run.recentActivity?.at(-1);
  const activityPart = `${run.recentActivity?.length ?? 0}:${lastActivity?.at ?? ''}:${lastActivity?.text ?? ''}`;
  return `${run.contractId ?? ''}|${run.state ?? ''}|${run.status}|${run.statusLine ?? ''}|${run.held ?? ''}|${run.planningPhase ?? ''}|${run.lastActivityAt ?? ''}|${activityPart}|${stepPart}|${childPart}`;
}

/** Format the live progress line reported to the terminal while a delegated work runs on the daemon. */
export function formatDelegatedWorkProgress(title: string, state: string, runView: Answer): string {
  const shortTitle = shortTitleOf(title);
  const held = text(runView['held']);
  const statusLine = text(runView['statusLine']);
  const summary = stepProgressSummary(state, runView);
  // Avoid duplicating live step progress when the daemon already populated `run.statusLine` with it.
  const isRunning = state === 'running' || state === 'starting';
  const headline = isRunning && statusLine ? statusLine : summary;
  const extraStatus = isRunning && statusLine ? '' : statusLine;
  return [`"${shortTitle}": ${headline}`, extraStatus, held ? `Held back: ${held}` : ''].filter(Boolean).join('. ');
}

/** Where a piece of work waits on the owner in Work: a headless run stops waiting there and says so. */
// Not "not started": a work handed over is started at once, and reads so only until its run is first seen.
const WAITS_ON_OWNER: ReadonlySet<string> = new Set(['plan-waiting', 'interrupted', 'needs-you', 'step-failed']);

/** What the task the record carries asks, as one piece of work: its words, and what done means when it said. */
function goalOf(owner: AgentRecord): string {
  const parts = [owner.task.trim(), owner.context?.trim() ? `What it was given to go on:\n${owner.context.trim()}` : ''].filter(Boolean);
  const goal = parts.join('\n\n');
  return goal.length > GOAL_LIMIT ? `${goal.slice(0, GOAL_LIMIT - 3)}...` : goal;
}

/** The result a finished piece of work gives the conversation: its answer, else its report and the results it met. */
function resultOf(work: Answer): string {
  const run = record(work['run']);
  const answer = text(run['answer']);
  if (answer) return answer;
  const report = text(record(work['attempt'])['report']);
  const results = list(run['results']).map(record).map((result) => `- ${text(result['text'])}: ${text(result['status']) || 'not shown'}`);
  return [report, results.length > 0 ? `Results:\n${results.join('\n')}` : ''].filter(Boolean).join('\n\n') || `"${text(work['title'])}" is done.`;
}

export function createDaemonWorkDelegation(options: DaemonWorkDelegationOptions): DaemonWorkDelegation {
  const following = new Set<() => void>();
  let closing = false;

  /**
   * One Work capability run through this program's own daemon credential, the one a person's press in the Work place
   * uses: the work it makes is the owner's, so they read, answer and stop it in Work as any of their work (a model's
   * delegated credential would make it that credential's, which the owner's Work then cannot read). No person's claim:
   * the daemon decides it under the owner's mode, as any caller's.
   */
  async function ask(id: string, inputs: Record<string, string>, extra: Record<string, string> = {}): Promise<{ readonly ok: true; readonly text: string; readonly data: Answer } | { readonly ok: false; readonly error: string }> {
    const connection = captureOperatorConnection(options.shellPaths, options.configManager, () => {});
    if (!connection.token) {
      if (connection.unavailable?.code === 'host_too_old') {
        const next = connection.unavailable.next[0];
        return { ok: false, error: next && !connection.unavailable.reason.includes(next) ? `${connection.unavailable.reason} ${next}` : connection.unavailable.reason };
      }
      return { ok: false, error: `auth_required: ${connection.unavailable?.reason ?? 'no daemon credential was found'}; nothing was sent.` };
    }
    let response: Response;
    try {
      connection.assertCurrent();
      // The program's call context (the registration that daemon issued it, and the conversation it holds): the daemon
      // believes a delegation from a conversation only from this program's own registration, for a session it registered.
      const callHeaders = await programCallHeadersFor(connection.baseUrl, connection.token, connection.fetch ?? fetch, options.program);
      response = await (connection.fetch ?? fetch)(`${connection.baseUrl}/api/control-plane/methods/${encodeURIComponent('capabilities.run')}/invoke`, {
        method: 'POST', redirect: 'error',
        headers: { ...callHeaders, authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: { id, inputs, workingDirectory: options.shellPaths.workingDirectory, program: options.program, ...extra } }),
      });
    } catch (error) {
      return { ok: false, error: `The daemon did not answer, so nothing was handed over (${summarizeError(error)}).` };
    }
    const body = record(await response.json().catch(() => null));
    if (!response.ok || body['ok'] === false) {
      const next = Array.isArray(body['next']) && typeof body['next'][0] === 'string' ? ` ${body['next'][0]}` : '';
      return { ok: false, error: `${text(body['error']) || text(body['text']) || `The daemon answered ${response.status}.`}${next}` };
    }
    return { ok: true, text: text(body['text']), data: record(body['data']) };
  }

  /** One read of this project's work (`work.list`): a read, so nobody is asked. */
  async function readWork(workId: string): Promise<Answer | undefined> {
    const read = await ask('work.list', {});
    if (!read.ok) throw new Error(read.error);
    return list(read.data['works']).map(record).find((work) => work['id'] === workId);
  }

  return {
    async delegate(owner, { signal, report, otherParty }): Promise<DelegatedWork> {
      signal.throwIfAborted();
      const criteria = (owner.successCriteria ?? []).map((line) => line.trim()).filter(Boolean).join('\n');
      // A model's delegation from this conversation: the daemon decides it under the owner's mode as an agent spawn, and
      // the work carries the conversation's party (someone else's when its turn acts on someone else's input).
      const ran = await ask('work.delegate', { goal: goalOf(owner), ...(criteria ? { criteria } : {}) },
        { delegatedFrom: 'conversation', ...(otherParty ? { otherParty } : {}) });
      if (!ran.ok) throw new Error(ran.error);
      const workId = text(ran.data['work']);
      if (!workId) throw new Error(ran.text || 'The daemon did not say which piece of work it made.');
      // The program closed while `work.delegate` was in flight: the work runs on on the daemon,
      // and we return an already-settled handle without opening subscriptions or timers.
      if (closing) {
        return {
          workId,
          settled: Promise.resolve(),
          cancel: () => false,
        };
      }

      let ended = false;
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      let stopFollowing: () => void = () => {};
      let fleetDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      let watchdogTimer: ReturnType<typeof setInterval> | null = null;
      const clearFleetDebounce = (): void => {
        if (fleetDebounceTimer !== null) {
          clearTimeout(fleetDebounceTimer);
          fleetDebounceTimer = null;
        }
      };
      const clearWatchdog = (): void => {
        if (watchdogTimer !== null) {
          clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      };
      const finish = (update?: DelegatedWorkUpdate): void => {
        if (ended) return;
        ended = true;
        clearFleetDebounce();
        clearWatchdog();
        if (update) report(update);
        stopFollowing();
        following.delete(end);
        signal.removeEventListener('abort', onAbort);
        settle();
      };
      // The program closing ends the following only: the work runs on and its result waits in Work.
      const end = (): void => finish();
      following.add(end);

      // The conversation's own cancel of the record stops the work; the program closing does not.
      const onAbort = (): void => {
        if (closing || ended) return;
        void stopWork('the conversation stopped it');
      };
      let stopping = false;
      const stopWork = async (reason: string): Promise<void> => {
        if (stopping || ended) return;
        stopping = true;
        try {
          const stopped = await ask('work.cancel', { work: workId });
          if (!stopped.ok) logger.warn('[work delegation] the work was not stopped', { workId, error: stopped.error });
        } catch (error) {
          logger.warn('[work delegation] the work was not stopped', { workId, error: summarizeError(error) });
        } finally {
          finish({ kind: 'stopped', reason });
        }
      };

      // The conversation aborted while `work.delegate` was in flight: cancel immediately without
      // opening SSE subscriptions or starting watchdog timers.
      if (signal.aborted) {
        void stopWork('the conversation stopped it');
        return {
          workId,
          settled,
          cancel: () => false,
        };
      }

      const title = shortTitleOf(text(ran.data['title']) || owner.task);
      const planWaiting = ran.data['planWaiting'] === true;
      const initialLine = planWaiting
        ? `"${title}": its plan waits for you in Work (Ctrl+G then m → Work and agents)`
        : `"${title}": handed to the daemon; planning steps`;
      const initialRun: DelegatedWorkRunView = {
        workId,
        state: planWaiting ? 'plan-waiting' : 'starting',
        status: planWaiting ? 'awaiting-owner' : 'queued',
        statusLine: initialLine,
        steps: [],
      };
      report({ kind: 'progress', line: initialLine, waiting: planWaiting, run: initialRun });

      let lastLine = initialLine;
      let lastRunFingerprint = delegatedRunFingerprint(initialRun);
      let lastReadAt = Date.now();
      let isActiveState = !planWaiting;
      let reading = false;
      let again = false;
      const read = async (): Promise<void> => {
        if (ended) return;
        if (reading) { again = true; return; }
        reading = true;
        try {
          do {
            again = false;
            lastReadAt = Date.now();
            const work = await readWork(workId).catch((error: unknown) => {
              logger.debug('[work delegation] the work could not be read; it is read again on the next change', { workId, error: summarizeError(error) });
              return null;
            });
            if (ended || work === null) continue;
            if (work === undefined) { finish({ kind: 'stopped', reason: `"${title}" is no longer in Work` }); return; }
            const state = text(work['state']);
            const runView = record(work['run']);
            const structuredRun = extractDelegatedWorkRunView(workId, state, runView);
            const contractId = structuredRun.contractId;
            if (state === 'done') {
              finish({ kind: 'done', output: resultOf(work), ...(contractId ? { contractId } : {}), run: structuredRun });
              return;
            }
            if (state === 'failed') {
              // The run's own line says "The work failed: <why>"; the why alone is said here.
              const why = (text(runView['statusLine']) || text(record(work['attempt'])['blocker']) || 'it failed')
                .replace(/^(?:The work failed:\s*)+/iu, '').replace(/[.\s]+$/u, '');
              const partialOutput = typeof runView['partialOutput'] === 'string' && runView['partialOutput'].trim().length > 0
                ? runView['partialOutput']
                : undefined;
              finish({
                kind: 'failed',
                error: `The work "${title}" failed: ${why}. It is in Work, where it can be asked for again.`,
                ...(partialOutput !== undefined ? { partialOutput } : {}),
                ...(contractId ? { contractId } : {}),
                run: structuredRun,
              });
              return;
            }
            if (state === 'stopped') {
              finish({ kind: 'stopped', reason: `the work "${title}" was stopped`, ...(contractId ? { contractId } : {}), run: structuredRun });
              return;
            }
            isActiveState = state === 'running' || state === 'starting';
            const line = formatDelegatedWorkProgress(title, state, runView);
            const runFp = delegatedRunFingerprint(structuredRun);
            if (line !== lastLine || runFp !== lastRunFingerprint) {
              lastLine = line;
              lastRunFingerprint = runFp;
              report({
                kind: 'progress',
                line,
                waiting: WAITS_ON_OWNER.has(state),
                ...(contractId ? { contractId } : {}),
                run: structuredRun,
              });
            }
          } while (again && !ended);
        } finally {
          reading = false;
        }
      };

      const scheduleFleetRead = (): void => {
        if (ended || fleetDebounceTimer !== null) return;
        fleetDebounceTimer = setTimeout(() => {
          fleetDebounceTimer = null;
          if (!ended) void read();
        }, FLEET_REFRESH_DEBOUNCE_MS);
        fleetDebounceTimer.unref?.();
      };

      signal.addEventListener('abort', onAbort, { once: true });

      const connection = captureOperatorConnection(options.shellPaths, options.configManager, () => {});
      stopFollowing = subscribeDaemonEventFrames(
        { baseUrl: connection.baseUrl, getAuthToken: () => connection.token, workingDirectory: options.shellPaths.workingDirectory, ...(connection.fetch ? { fetchImpl: connection.fetch } : {}) },
        { domains: ['workspace', 'contracts', 'fleet'], events: ['NATIVE_REQUEST_CHANGED', 'contracts', 'fleet'], lists: ['work'] },
        (change) => {
          if (change?.event === 'fleet') {
            scheduleFleetRead();
            return;
          }
          clearFleetDebounce();
          void read();
        },
        (state) => {
          if (state.kind === 'open') {
            clearFleetDebounce();
            void read();
          }
        },
      );
      watchdogTimer = setInterval(() => {
        if (ended || !isActiveState || reading) return;
        if (Date.now() - lastReadAt < WATCHDOG_REFRESH_QUIET_MS) return;
        void read();
      }, WATCHDOG_REFRESH_INTERVAL_MS);
      watchdogTimer.unref?.();
      void read();
      return {
        workId,
        settled,
        cancel(reason) {
          if (ended || stopping) return false;
          void stopWork(reason);
          return true;
        },
      };
    },
    close() {
      closing = true;
      for (const end of [...following]) end();
    },
  };
}
