import { useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { FleetNodeRecord, ProjectRecord } from '@goodvibes/contracts';
import {
  CRON_HELP,
  EMPTY_SCHEDULE,
  EVERY_UNITS,
  isFailedScheduleRun,
  newScheduleOf,
  SCHEDULE_NODE_PREFIX,
  scheduleRunText,
  SCHEDULES_AND_WATCHERS,
  scheduleTimeText,
  type EveryUnit,
  type ListedScheduleRun,
  type ScheduleDraft,
  type ScheduleList,
} from '@goodvibes/contracts/schedules';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { usePagedList } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ProgramSwitches } from './ProgramSwitches.tsx';
import { ProjectTag } from './ProjectTag.tsx';

const SWITCHES = [SCHEDULES_AND_WATCHERS];
const PROMPT_CHARS = 300;

type Schedule = ScheduleList['schedules'][number];

/** All runs of a schedule, the newest first. */
function ScheduleHistory({ client, scheduleId, changes, onError }: {
  readonly client: GoodVibesClient | null;
  readonly scheduleId: string;
  /** Another text whenever a schedule ran. */
  readonly changes: string;
  readonly onError: (err: unknown) => void;
}) {
  const [isRead, setIsRead] = useState(false);
  const runs = usePagedList<ListedScheduleRun>(client, async (c, { limit, offset }) => {
    // A service up to 4.4.0 gives no total
    const { runs: items, total = items.length } = await c.call<{ runs: ListedScheduleRun[]; total?: number }>('schedules.runs', { scheduleId, limit, offset });
    return { items, total };
  }, onError);

  useEffect(() => {
    runs.reload().then((isShown) => { if (isShown) setIsRead(true); }, onError);
  }, [client, scheduleId, changes]);

  if (!isRead) return <div className="gv-muted" style={{ fontSize: 12 }} role="status">Loading…</div>;
  if (runs.total === 0) return <div className="gv-muted" style={{ fontSize: 12 }}>It has not run yet.</div>;
  return (
    <>
      <div className="gv-muted" style={{ fontSize: 12 }}>{runs.total === 1 ? '1 run' : `${runs.total} runs`}</div>
      <div className="gv-long-list" style={{ maxHeight: 360 }}>
        {runs.items.map((run) => (
          <div key={run.id} style={{ fontSize: 12 }}>
            <div className="gv-row-between">
              <span>{new Date(run.ranAt).toLocaleString()}</span>
              <span className={`gv-pill ${isFailedScheduleRun(run) ? 'gv-pill-warn' : ''}`}>{scheduleRunText(run.status)}</span>
            </div>
            {run.note && <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}>{run.note}</div>}
          </div>
        ))}
        <ListEnd shown={runs.items.length} hasMore={runs.hasMore} onMore={runs.loadMore} />
      </div>
    </>
  );
}

function NewSchedule({ projects, activeProjectId, defaultTimeZone, onMake }: {
  readonly projects: readonly ProjectRecord[];
  readonly activeProjectId: string | undefined;
  readonly defaultTimeZone: string | undefined;
  /** False when the service did not take it, and what is filled in stays then. */
  readonly onMake: (input: Record<string, unknown>) => Promise<boolean>;
}) {
  const [typed, setTyped] = useState<Partial<ScheduleDraft>>({});
  const [isMaking, setIsMaking] = useState(false);
  const zonesId = useId();
  const draft: ScheduleDraft = { ...EMPTY_SCHEDULE, projectId: activeProjectId, timeZone: defaultTimeZone ?? '', ...typed };
  const change = (part: Partial<ScheduleDraft>): void => setTyped((before) => ({ ...before, ...part }));
  const { problem, input } = newScheduleOf(draft, defaultTimeZone);
  const isFilledIn = draft.name.trim() !== '' && draft.prompt.trim() !== '' && (draft.when !== 'once' || draft.onceAt !== '');

  const make = async (): Promise<void> => {
    if (!input || isMaking) return;
    setIsMaking(true);
    const isMade = await onMake(input);
    setIsMaking(false);
    if (isMade) setTyped(({ when, everyUnit }) => ({ ...(when ? { when } : {}), ...(everyUnit ? { everyUnit } : {}) }));
  };

  return (
    <div className="gv-card">
      <strong>New Schedule</strong>
      <input className="gv-input" aria-label="Schedule name" placeholder="Name" value={draft.name} onChange={(e) => change({ name: e.target.value })} />
      <textarea className="gv-input" rows={3} aria-label="What it does" placeholder="What it does, such as: Look through yesterday's changes and write a summary" value={draft.prompt} onChange={(e) => change({ prompt: e.target.value })} />
      <select aria-label="Project it runs in" className="gv-select" value={draft.projectId ?? ''} onChange={(e) => change({ projectId: e.target.value })}>
        <option value="">In the project used last</option>
        {projects.map((p) => <option key={p.id} value={p.id}>In {p.name}</option>)}
      </select>
      <div className="gv-row-wrap">
        <select aria-label="When it runs" className="gv-select" value={draft.when} onChange={(e) => change({ when: e.target.value as ScheduleDraft['when'] })}>
          <option value="once">Once</option>
          <option value="every">Every</option>
          <option value="cron">By a cron line</option>
        </select>
        {draft.when === 'once' && (
          <input className="gv-input" type="datetime-local" aria-label="Date and time" value={draft.onceAt} onChange={(e) => change({ onceAt: e.target.value })} />
        )}
        {draft.when === 'every' && (
          <>
            <input className="gv-input" type="number" min={1} step={1} style={{ width: 90 }} aria-label="How many" value={draft.everyCount} onChange={(e) => change({ everyCount: e.target.value })} />
            <select aria-label="Minutes, hours or days" className="gv-select" value={draft.everyUnit} onChange={(e) => change({ everyUnit: e.target.value as EveryUnit })}>
              {Object.keys(EVERY_UNITS).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </>
        )}
        {draft.when === 'cron' && (
          <input className="gv-input gv-mono" aria-label="Cron line" placeholder="0 9 * * *" value={draft.cron} onChange={(e) => change({ cron: e.target.value })} />
        )}
      </div>
      {draft.when !== 'every' && (
        <>
          <input className="gv-input" aria-label="Time zone" list={zonesId} value={draft.timeZone} onChange={(e) => change({ timeZone: e.target.value })} />
          <datalist id={zonesId}>{Intl.supportedValuesOf('timeZone').map((zone) => <option key={zone} value={zone} />)}</datalist>
        </>
      )}
      <div className="gv-muted" style={{ fontSize: 12 }}>
        {draft.when === 'once' && 'The date and time are those of this time zone.'}
        {draft.when === 'every' && 'It runs for the first time when this time has gone by.'}
        {draft.when === 'cron' && `${CRON_HELP} The times are those of this time zone.`}
      </div>
      {isFilledIn && problem && problem !== CRON_HELP && <div className="gv-text-danger" style={{ fontSize: 12 }} role="alert">{problem}</div>}
      <button type="button" className="gv-btn gv-btn-accent" disabled={!input || isMaking} onClick={() => void make()}>
        {isMaking ? 'Creating…' : 'Create Schedule'}
      </button>
    </div>
  );
}

/** Schedules: a new one, and the list of them, each with its switch, its history and a way to delete it. */
export function SchedulesPanel(props: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly projects: readonly ProjectRecord[];
  readonly activeProjectId?: string | undefined;
  readonly fleet: readonly FleetNodeRecord[];
  readonly onNotify: Notify;
  /** The part of the service that this page needs is turned off. */
  readonly onModuleOff: () => void;
}) {
  const { client, isConnected, projects, activeProjectId, fleet, onNotify, onModuleOff } = props;
  const [listed, setListed] = useState<ScheduleList>();
  const [openId, setOpenId] = useState<string>();
  const [deleting, setDeleting] = useState<Schedule>();
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setListed(undefined);
    setOpenId(undefined);
    setDeleting(undefined);
  });
  const changes = fleet.filter(({ id }) => id.startsWith(SCHEDULE_NODE_PREFIX)).map(({ id, updatedAt }) => `${id} ${updatedAt}`).join();

  const load = async (): Promise<void> => {
    await run(
      (c) => c.call<ScheduleList>('schedules.list', {}).catch((err: unknown) => {
        if (isRpcNotFound(err)) return undefined;
        throw err;
      }),
      (answer) => (answer ? setListed(answer) : onModuleOff()),
    );
  };
  useEffect(() => {
    if (isConnected) void load();
  }, [client, isConnected, changes]);

  const schedules = listed?.schedules ?? [];
  const defaultTimeZone = listed?.defaultTimeZone;
  return (
    <div className="gv-dest-stack">
      <ProgramSwitches
        title="Schedules and Watchers"
        switches={SWITCHES}
        client={client}
        isConnected={isConnected}
        onSet={async (key, value) => {
          await client?.call('settings.set', { key, value });
          await load();
        }}
        onError={tellError}
      />
      <div className="gv-dest-grid">
        <NewSchedule
          projects={projects}
          activeProjectId={activeProjectId}
          defaultTimeZone={defaultTimeZone}
          onMake={(input) => run((c) => c.call('schedules.create', input), async () => {
            await load();
            onNotify('Created the schedule', 'success');
          })}
        />
        <div className="gv-card">
          <strong>Schedules ({schedules.length})</strong>
          {listed && schedules.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>There are no schedules yet.</div>}
          {schedules.map((s) => {
            const isOpen = openId === s.id;
            return (
              <div key={s.id} className="gv-card" data-row={s.id}>
                <div className="gv-row-between">
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <strong>{s.name}</strong> · {scheduleTimeText(s, defaultTimeZone)}
                    <ProjectTag projects={projects} projectId={s.projectId} otherwise="runs in the project used last" />
                  </div>
                  <input
                    type="checkbox"
                    aria-label={`Toggle schedule ${s.name}`}
                    checked={s.enabled}
                    disabled={s.kind === 'at' && s.lastRunAt !== undefined && !s.enabled}
                    onChange={(e) => void run((c) => c.call('schedules.toggle', { id: s.id, enabled: e.target.checked }), load)}
                  />
                </div>
                <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}><LongText text={s.prompt} chars={PROMPT_CHARS} /></div>
                <div className="gv-row-between">
                  <button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`History of ${s.name}`} onClick={() => setOpenId(isOpen ? undefined : s.id)}>
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />} History
                  </button>
                  <button type="button" className="gv-icon-btn" aria-label={`Delete schedule ${s.name}`} title="Delete" onClick={() => setDeleting(s)}>
                    <Trash2 size={13} />
                  </button>
                </div>
                {isOpen && <ScheduleHistory client={client} scheduleId={s.id} changes={changes} onError={tellError} />}
              </div>
            );
          })}
        </div>
      </div>
      <ConfirmDialog
        open={deleting !== undefined}
        title="Delete Schedule"
        message={`Delete "${deleting?.name ?? ''}"? The history of its runs is deleted with it.`}
        confirmLabel="Delete"
        danger
        onCancel={() => setDeleting(undefined)}
        onConfirm={() => {
          const schedule = deleting;
          setDeleting(undefined);
          if (schedule) void run((c) => c.call('schedules.delete', { id: schedule.id }), async () => {
            await load();
            onNotify(`Deleted "${schedule.name}"`, 'success');
          });
        }}
      />
    </div>
  );
}
