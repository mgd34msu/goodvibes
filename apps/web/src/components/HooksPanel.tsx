/** The hooks the user has set up, with the time each may take, and those that run right now. */
import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { followRunningHooks, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  EMPTY_HOOK,
  HOOK_HELP,
  HOOK_NO_HELP,
  HOOK_RUNNERS,
  HOOK_STAGES,
  HOOK_TIMEOUT_HELP,
  hookActionOf,
  hookActionsFor,
  hookEndText,
  hookText,
  hookTimeoutOf,
  isAboutTools,
  isToldNo,
  newHookOf,
  pastHookRunText,
  refusesSomething,
  runningHookText,
  takesTime,
  type HookDraft,
  type HooksThatCannotRun,
  type ListedHook,
  type PastHookRun,
  type RunningHook,
  type RunningHooksAnswer,
} from '@goodvibes/contracts/hook-runs';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isUpToDate, useModuleOff, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useServiceNow } from '../lib/service-clock.ts';
import { quietly } from '../lib/step-up-rpc.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** The hooks that run right now, those of plugins too, each with a way to stop it, and those of plugins that can't run. Nothing while there is none. */
export function RunningHooks({ client, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [hooks, setHooks] = useState<readonly RunningHook[]>([]);
  const [cannotRun, setCannotRun] = useState<readonly HooksThatCannotRun[]>([]);
  const { run } = useClientCalls(client, onNotify, () => {
    setHooks([]);
    setCannotRun([]);
  });
  const { readings, read, note } = useReadings(client);

  useEffect(() => {
    if (!client || !isConnected) return;
    return followRunningHooks(client, quietly(client), {
      onHooks: (next) => {
        setHooks(next);
        note('running');
      },
      onCannotRun: setCannotRun,
      onProblem: (err) => note('running', err),
    });
  }, [client, isConnected]);
  const isAnyRunning = hooks.length > 0;
  const now = useServiceNow(client, isAnyRunning);

  const reading = readings['running'];
  const line = reading && (
    <LoadStatusLine
      reading={reading}
      what="The hooks that run now"
      onLoad={() => void read<RunningHooksAnswer>('running', 'hooks.running', {}, (answer) => {
        setHooks(answer.hooks);
        setCannotRun(answer.cannotRun ?? []);
      }, { isByPerson: true })}
    />
  );
  return (
    <>
      {!isAnyRunning ? line : (
        <div className="gv-card">
          <strong>Running now ({hooks.length})</strong>
          {line}
          {hooks.map((hook) => (
            <div key={hook.id} className="gv-row-between" data-row={hook.id}>
              <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong>{hook.name}</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>{runningHookText(hook, now)}</div>
              </div>
              <button type="button" className="gv-btn" aria-label={`Stop hook ${hook.name}`} onClick={() => void run((c) => c.call('hooks.stop', { id: hook.id }))}>
                Stop
              </button>
            </div>
          ))}
        </div>
      )}
      {cannotRun.length > 0 && (
        <div className="gv-card">
          <strong>Hooks of plugins that do not run</strong>
          {cannotRun.map(({ name, why }) => (
            <div key={name} style={{ overflowWrap: 'anywhere' }}>
              <strong>{name}</strong>
              <div className="gv-muted" style={{ fontSize: 12 }}>{why}</div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** The time a hook may take, and a field to change it. */
function HookEnd({ hook: { id, name, timeout: before }, onSet }: {
  readonly hook: ListedHook;
  /** False when the service did not take it. */
  readonly onSet: (timeout: number | null) => Promise<boolean>;
}) {
  const [typed, setTyped] = usePlaceState<string | undefined>(`typed.hooks.end ${id}`, undefined);
  if (typed === undefined) {
    return (
      <div className="gv-muted" style={{ fontSize: 12 }}>
        It {hookEndText(before)}.{' '}
        <button type="button" className="gv-btn" aria-label={`Change when ${name} is ended`} onClick={() => setTyped(String(before ?? ''))}>Change</button>
      </div>
    );
  }
  const timeout = hookTimeoutOf(typed);
  const save = async (): Promise<void> => {
    if (timeout !== undefined && await onSet(timeout)) setTyped((now) => (now === typed ? undefined : now));
  };
  return (
    <form className="gv-row-wrap" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <input className="gv-input" style={{ width: 90 }} inputMode="decimal" autoFocus aria-label={`Seconds after which ${name} is ended`} value={typed} onChange={(e) => setTyped(e.target.value)} />
      <button type="submit" className="gv-btn gv-btn-accent" disabled={timeout === undefined}>Save</button>
      <button type="button" className="gv-btn" onClick={() => setTyped(undefined)}>Cancel</button>
      <span className="gv-muted" style={{ fontSize: 12 }}>{HOOK_TIMEOUT_HELP}</span>
    </form>
  );
}

function NewHook({ onMake }: {
  /** False when the service did not take it, and what is filled in stays then. */
  readonly onMake: (input: Record<string, unknown>) => Promise<boolean>;
}) {
  const [draft, setDraft] = useTypedPlace('typed.hooks.new', EMPTY_HOOK, ({ stage, action, runner }) => ({ ...EMPTY_HOOK, stage, action, runner }));
  const change = (part: Partial<HookDraft>): void => setDraft((before) => ({ ...before, ...part }));
  const { input } = newHookOf(draft);
  const make = async (): Promise<void> => {
    if (!input || !await onMake(input)) return;
    setDraft((now) => (now === draft ? { ...now, name: '', message: '', command: '', url: '', timeout: '' } : now));
  };

  return (
    <div className="gv-card">
      <strong>New Hook</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>{HOOK_HELP}</div>
      <Field label="Name">
        <input className="gv-input" value={draft.name} onChange={(e) => change({ name: e.target.value })} />
      </Field>
      <div className="gv-row-wrap">
        <select aria-label="When it runs" className="gv-select" value={draft.stage} onChange={(e) => change({ stage: e.target.value as HookDraft['stage'] })}>
          {Object.entries(HOOK_STAGES).map(([stage, label]) => <option key={stage} value={stage}>{label}</option>)}
        </select>
        <select aria-label="How it decides" className="gv-select" value={draft.runner} onChange={(e) => change({ runner: e.target.value as HookDraft['runner'] })}>
          {Object.entries(HOOK_RUNNERS).map(([runner, label]) => <option key={runner} value={runner}>{label}</option>)}
        </select>
        {isToldNo(draft.runner) && <span className="gv-muted">When that says no:</span>}
        <select
          aria-label={isToldNo(draft.runner) ? 'What it does when that says no' : 'What it does'}
          className="gv-select"
          value={hookActionOf(draft)}
          onChange={(e) => change({ action: e.target.value as HookDraft['action'] })}
        >
          {Object.entries(hookActionsFor(draft)).map(([action, label]) => <option key={action} value={action}>{label}</option>)}
        </select>
      </div>
      {isAboutTools(draft.stage) && (
        <Field label="For which tools" help="* is every tool. A name, such as exec, is that one.">
          <input {...AS_TYPED} className="gv-input gv-mono" value={draft.toolPattern} onChange={(e) => change({ toolPattern: e.target.value })} />
        </Field>
      )}
      {draft.runner === 'command' && (
        <Field label="Command" help={HOOK_NO_HELP.command}>
          <input {...AS_TYPED} className="gv-input gv-mono" placeholder="./scripts/check.sh" value={draft.command} onChange={(e) => change({ command: e.target.value })} />
        </Field>
      )}
      {draft.runner === 'http' && (
        <Field label="Address" help={HOOK_NO_HELP.http}>
          <input {...AS_TYPED} className="gv-input gv-mono" placeholder="https://example.com" value={draft.url} onChange={(e) => change({ url: e.target.value })} />
        </Field>
      )}
      <Field label="What it says when it warns, refuses or asks">
        <input className="gv-input" value={draft.message} onChange={(e) => change({ message: e.target.value })} />
      </Field>
      {takesTime(draft) && (
        <>
          <Field label="Seconds">
            <input className="gv-input" inputMode="decimal" value={draft.timeout} onChange={(e) => change({ timeout: e.target.value })} />
          </Field>
          <div className={hookTimeoutOf(draft.timeout) === undefined ? 'gv-text-danger' : 'gv-muted'} style={{ fontSize: 12 }}>{HOOK_TIMEOUT_HELP}</div>
        </>
      )}
      <button type="button" className="gv-btn gv-btn-accent" disabled={!input} onClick={() => void make()}>
        Add Hook
      </button>
    </div>
  );
}

/** What the hooks did lately, the newest first. */
function PastRuns({ client, isConnected }: { readonly client: GoodVibesClient | null; readonly isConnected: boolean }) {
  const [runs, setRuns] = useState<readonly PastHookRun[]>([]);
  const { readings, read } = useReadings(client);
  const load = (why: WhyRead): Promise<void> => read<{ traces: readonly PastHookRun[] }>('runs', 'hooks.traces', { limit: 50 }, ({ traces }) => setRuns(traces), why);
  // Each time one begins or ends
  useEffect(() => {
    if (!client || !isConnected) return;
    return followRunningHooks(client, quietly(client), { onHooks: () => void load({ isChanged: true }), onProblem: () => void load({ isChanged: true }) });
  }, [client, isConnected]);
  return (
    <div className="gv-card">
      <strong>Last Runs{countOf(runs.length)}</strong>
      <LoadStatusLine reading={readings['runs']} what="The last runs" onLoad={() => void load({ isByPerson: true })} />
      {isUpToDate(readings['runs']) && runs.length === 0 && <div className="gv-muted">No hook has run yet.</div>}
      <div className="gv-long-list">
        {runs.map((run) => (
          <div key={run.id} style={{ overflowWrap: 'anywhere' }}>
            <strong>{run.ruleName}</strong> <span className="gv-muted" style={{ fontSize: 12 }}>{new Date(run.createdAt).toLocaleString()}</span>
            <div>{pastHookRunText(run)}</div>
            {run.detail && <div className="gv-muted" style={{ fontSize: 12 }}>{run.detail}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function HooksPanel({ client, isConnected, changes, onNotify, onModuleOff }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever a hook came, changed or went. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
  /** The part of the service that this page needs is turned off. */
  readonly onModuleOff: () => void;
}) {
  const [hooks, setHooks] = useState<readonly ListedHook[]>([]);
  const [removing, setRemoving] = useState<ListedHook>();
  const { run } = useClientCalls(client, onNotify, () => {
    setHooks([]);
    setRemoving(undefined);
  });
  const { readings, read } = useReadings(client);
  const reading = readings['hooks'];
  const load = (why: WhyRead = { isChanged: true }): Promise<void> => read<{ rules: readonly ListedHook[] }>(
    'hooks', 'hooks.list', {}, ({ rules }) => setHooks(rules), why,
  );
  useReadingByItself(client, isConnected, changes, (why) => void load(why));
  useModuleOff(reading, onModuleOff);

  return (
    <div className="gv-dest-grid">
      <NewHook
        onMake={(input) => run((c) => c.call('hooks.register', input), async () => {
          await load();
          onNotify('Added the hook', 'success');
        })}
      />
      <div className="gv-card">
        <strong>Hooks{countOf(hooks.length)}</strong>
        <LoadStatusLine reading={reading} what="Your hooks" onLoad={() => void load({ isByPerson: true })} />
        {isUpToDate(reading) && hooks.length === 0 && <div className="gv-muted">There are no hooks yet.</div>}
        {hooks.map((h) => (
          <div key={h.id} className="gv-row-between" data-row={h.id}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{h.name}</strong>
              <div>{hookText(h)}{(h.command ?? h.url) && <>: <code>{h.command ?? h.url}</code></>}</div>
              <div className="gv-muted" style={{ fontSize: 12 }}>{h.message}</div>
              {takesTime(h) && <HookEnd hook={h} onSet={(timeout) => run((c) => c.call('hooks.update', { id: h.id, timeout }), () => load())} />}
            </div>
            <button type="button" className="gv-icon-btn" aria-label={`Remove hook ${h.name}`} onClick={() => setRemoving(h)}>
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
      <PastRuns client={client} isConnected={isConnected} />
      <ConfirmDialog
        open={removing !== undefined}
        title="Remove Hook?"
        message={!removing ? '' : `Permanently remove the hook "${removing.name}"?${refusesSomething(removing) ? ' What it refuses is not refused any more then.' : ''}`}
        confirmLabel="Remove Hook"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (removing) void run((c) => c.call('hooks.remove', { id: removing.id }), () => load());
        }}
      />
    </div>
  );
}
