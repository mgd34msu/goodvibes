import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { FleetNodeRecord, ProjectRecord } from '@goodvibes/contracts';
import {
  CRON_HELP,
  EMPTY_SCHEDULE,
  EVERY_UNITS,
  isFailedScheduleRun,
  isScheduleOver,
  newScheduleOf,
  SCHEDULE_NODE_PREFIX,
  scheduleRunNote,
  scheduleRunText,
  SCHEDULES_AND_WATCHERS,
  scheduleTimeText,
  WEEKDAYS,
  type EveryUnit,
  type ListedScheduleRun,
  type ScheduleDraft,
  type ScheduleList,
} from '@goodvibes/contracts/schedules';
import { usePlaceState } from '../lib/page-state.ts';
import { projectPlaces, useProjectOfForm } from '../lib/form-project.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { countOf, isRead, isUpToDate, useListReading, useModuleOff, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ProgramSwitches } from './ProgramSwitches.tsx';
import { ProjectSelect } from './ProjectSelect.tsx';
import { ProjectTag } from './ProjectTag.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const SWITCHES = [SCHEDULES_AND_WATCHERS];
const PROMPT_CHARS = 300;

type Schedule = ScheduleList['schedules'][number];

/** What stays there for the next one doesn't begin it. */
const isBegun = ({ when: _when, everyUnit: _unit, ...typed }: Partial<ScheduleDraft>): boolean => Object.values(typed).some((value) => value !== '');

/** All runs of a schedule, the newest first. */
function ScheduleHistory({ client, isConnected, scheduleId, changes }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly scheduleId: string;
  /** Another text whenever a schedule ran. */
  readonly changes: string;
}) {
  const { list: runs, reading, load } = useListReading<ListedScheduleRun>(client, isConnected, changes, async (call, { limit, offset }) => {
    // A service up to 4.4.0 gives no total
    const { runs: items, total = items.length } = await call('schedules.runs', { scheduleId, limit, offset }) as { runs: ListedScheduleRun[]; total?: number };
    return { items, total };
  }, true);

  return (
    <>
      <LoadStatusLine reading={reading} what="Its runs" onLoad={() => void load()} />
      {(runs.total === 0 ? isUpToDate(reading) : isRead(reading)) && (
        <div className="gv-muted" style={{ fontSize: 12 }}>{runs.total === 0 ? 'It has not run yet.' : runs.total === 1 ? '1 run' : `${runs.total} runs`}</div>
      )}
      <div className="gv-long-list" style={{ maxHeight: 360 }}>
        {runs.items.map((run) => (
          <div key={run.id} data-row={run.id} style={{ fontSize: 12 }}>
            <div className="gv-row-between">
              <span>{new Date(run.ranAt).toLocaleString()}</span>
              <span className={`gv-pill ${isFailedScheduleRun(run) ? 'gv-pill-warn' : ''}`}>{scheduleRunText(run.status)}</span>
            </div>
            <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}>{scheduleRunNote(run, (at) => new Date(at).toLocaleString())}</div>
          </div>
        ))}
        <LoadMore shown={runs.items.length} hasMore={runs.hasMore} onMore={runs.loadMore} />
      </div>
    </>
  );
}

function NewSchedule({ where, projects, activeProjectId, defaultTimeZone, onMake }: {
  readonly where: string;
  readonly projects: readonly ProjectRecord[];
  readonly activeProjectId: string | undefined;
  readonly defaultTimeZone: string | undefined;
  /** False when the service did not take it, and what is filled in stays then. */
  readonly onMake: (input: Record<string, unknown>) => Promise<boolean>;
}) {
  const [typed, setTyped] = usePlaceState<Partial<ScheduleDraft>>(`typed.schedules.new ${where}`, {});
  const [isMaking, setIsMaking] = useState(false);
  const zonesId = useId();
  const [projectId, chooseProject, onSent] = useProjectOfForm(`typed.schedules.project ${where}`, activeProjectId, isBegun(typed));
  const draft: ScheduleDraft = { ...EMPTY_SCHEDULE, timeZone: defaultTimeZone ?? '', ...typed, projectId };
  const change = (part: Partial<ScheduleDraft>): void => setTyped((before) => ({ ...before, ...part }));
  const { problem, input } = newScheduleOf(draft, defaultTimeZone);
  const isFilledIn = draft.name.trim() !== '' && draft.prompt.trim() !== '' && (draft.when !== 'once' || draft.onceAt !== '');

  const make = async (): Promise<void> => {
    if (!input || isMaking) return;
    setIsMaking(true);
    const isMade = await onMake(input);
    setIsMaking(false);
    if (!isMade) return;
    onSent();
    const { when, everyUnit } = typed;
    setTyped((now) => (now === typed ? { ...(when ? { when } : {}), ...(everyUnit ? { everyUnit } : {}) } : now));
  };

  return (
    <div className="gv-card">
      <strong>New Schedule</strong>
      <input className="gv-input" aria-label="Schedule name" placeholder="Name" value={draft.name} onChange={(e) => change({ name: e.target.value })} />
      <textarea className="gv-input" rows={3} aria-label="What it does" placeholder="What it does, such as: Look through yesterday's changes and write a summary" value={draft.prompt} onChange={(e) => change({ prompt: e.target.value })} />
      <ProjectSelect label="Project it runs in" places={projectPlaces(projects, projectId)} value={projectId ?? ''} otherwise="In the project used last" onChange={chooseProject} />
      <div className="gv-row-wrap">
        <select aria-label="When it runs" className="gv-select" value={draft.when} onChange={(e) => change({ when: e.target.value as ScheduleDraft['when'] })}>
          <option value="once">Once</option>
          <option value="days">On days of the week</option>
          <option value="every">Every so often</option>
          <option value="cron">By a cron line</option>
        </select>
        {draft.when === 'days' && (
          <input className="gv-input" type="time" aria-label="Time on these days" value={draft.dayTime} onChange={(e) => change({ dayTime: e.target.value })} />
        )}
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
      {draft.when === 'days' && (
        <div className="gv-row-wrap" role="group" aria-label="Days it runs on" style={{ gap: '6px 14px' }}>
          {WEEKDAYS.map(({ day, name }) => (
            <label key={day} className="gv-check-label">
              <input
                type="checkbox"
                checked={draft.days.includes(day)}
                onChange={(e) => change({ days: e.target.checked ? [...draft.days, day] : draft.days.filter((other) => other !== day) })}
              />
              {name}
            </label>
          ))}
        </div>
      )}
      {draft.when !== 'every' && (
        <>
          <input className="gv-input" aria-label="Time zone" list={zonesId} value={draft.timeZone} onChange={(e) => change({ timeZone: e.target.value })} />
          <datalist id={zonesId}>{Intl.supportedValuesOf('timeZone').map((zone) => <option key={zone} value={zone} />)}</datalist>
        </>
      )}
      <div className="gv-muted" style={{ fontSize: 12 }}>
        {draft.when === 'once' && 'The date and time are those of this time zone.'}
        {draft.when === 'days' && 'The time is that of this time zone.'}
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

/** Schedules: a new one, and the list of them, each with its switch, its history and a way to delete it. A device without full rights has the list with the history. */
export function SchedulesPanel(props: {
  /** The page it stands on. Both can have something typed on them. */
  readonly where: 'work' | 'places';
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly projects: readonly ProjectRecord[];
  readonly activeProjectId?: string | undefined;
  /** The folder of the assistant, which does itself what it has planned. */
  readonly assistant: ProjectRecord | undefined;
  readonly fleet: readonly FleetNodeRecord[];
  /** Another number whenever one was made, changed or deleted. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
  /** The part of the service that this page needs is turned off. */
  readonly onModuleOff: () => void;
}) {
  const { where, client, isConnected, projects, activeProjectId, assistant, fleet, changes, onNotify, onModuleOff } = props;
  const [listed, setListed] = useState<ScheduleList>();
  const [openId, setOpenId] = usePlaceState<string | undefined>(`schedules.open ${where}`, undefined);
  const [deleting, setDeleting] = useState<Schedule>();
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setListed(undefined);
    setOpenId(undefined);
    setDeleting(undefined);
  });
  const runs = fleet.filter(({ id }) => id.startsWith(SCHEDULE_NODE_PREFIX)).map(({ id, updatedAt }) => `${id} ${updatedAt}`).join();

  const { readings: { schedules: reading }, read } = useReadings(client);
  const load = (why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => read<ScheduleList>('schedules', 'schedules.list', {}, setListed, why);
  useReadingByItself(client, isConnected, `${changes} ${runs}`, (why) => void load(why));
  useModuleOff(reading, onModuleOff);

  const schedules = listed?.schedules ?? [];
  const defaultTimeZone = listed?.defaultTimeZone;
  const isEverythingHere = mayDoEverything(useRights());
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
        {isEverythingHere && (
          <NewSchedule
            where={where}
            projects={projects}
            activeProjectId={activeProjectId}
            defaultTimeZone={defaultTimeZone}
            onMake={(input) => run((c) => c.call('schedules.create', input), async () => {
              await load();
              onNotify('Created the schedule', 'success');
            })}
          />
        )}
        <div className="gv-card">
          <strong>Schedules{countOf(schedules.length)}</strong>
          <LoadStatusLine reading={reading} what="The schedules" onLoad={() => void load()} />
          {isUpToDate(reading) && schedules.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>There are no schedules yet.</div>}
          {schedules.map((s) => {
            const isOpen = openId === s.id;
            return (
              <div key={s.id} className="gv-card" data-row={s.id}>
                <div className="gv-row-between">
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <strong>{s.name}</strong> · {scheduleTimeText(s, defaultTimeZone)}
                    <ProjectTag
                      projects={projects}
                      projectId={s.projectId}
                      otherwise={!s.projectId ? 'runs in the project used last' : assistant && s.projectId === assistant.id ? `${assistant.name} does it` : 'in another project'}
                    />
                  </div>
                  {!isScheduleOver(s) && !isEverythingHere && <span className="gv-pill">{s.enabled ? 'on' : 'off'}</span>}
                  {!isScheduleOver(s) && isEverythingHere && (
                    <label className="gv-check-label" style={{ flex: 'none' }}>
                      <input
                        type="checkbox"
                        aria-label={`${s.name} is on`}
                        checked={s.enabled}
                        onChange={(e) => void run((c) => c.call('schedules.toggle', { id: s.id, enabled: e.target.checked }), () => load())}
                      />
                      On
                    </label>
                  )}
                </div>
                <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}><ExpandableText id={`schedule ${s.id}`} text={s.prompt} chars={PROMPT_CHARS} /></div>
                <div className="gv-row-between">
                  <button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`History of ${s.name}`} onClick={() => setOpenId(isOpen ? undefined : s.id)}>
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />} History
                  </button>
                  {isEverythingHere && (
                    <button type="button" className="gv-icon-btn" aria-label={`Delete schedule ${s.name}`} title="Delete" onClick={() => setDeleting(s)}>
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
                {isOpen && <ScheduleHistory client={client} isConnected={isConnected} scheduleId={s.id} changes={runs} />}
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
