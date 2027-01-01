/** What every program used over time, on all machines this browser is connected to. */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CircleDollarSign, Eye, EyeOff, RefreshCw, SlidersHorizontal, TriangleAlert } from 'lucide-react';
import { deviceTimeZone } from '@goodvibes/client-runtime';
import {
  countUsageModel, isSameUsageRequest, joinUsage, UsageHistories, usageAmount, usageCostRemark, usageCount, usageGaps, usageKinds,
  usageMachineLine, usageMeasureName, usageModelName, usageProgramWords, usageShare, usageSlotName, usageSourceWords, usageSpeeds, usageText, usageTotals,
  usageUnpricedRemark, usageView,
  type JoinedUsage, type UsageMachine, type UsageMachineState, type UsageMeasure, type UsageView,
} from '@goodvibes/client-runtime/usage-history';
import { usagePeriod, USAGE_PERIODS, USAGE_PERIOD_NAMES, type UsageFigures, type UsagePeriod } from '@goodvibes/contracts/usage';
import { usePlaceState } from '../lib/page-state.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { Collapsible } from './Collapsible.tsx';
import { programColour, ProgramSwatch, UsageChart } from './UsageChart.tsx';
import { Breakdown, Facts, UsageModelDialog, UsagePriceDialog } from './UsageDialogs.tsx';
import '../styles/usage.css';

/** Outlives the page, so that it shows the last figures at once when it is opened again. */
const histories = new UsageHistories();

const TABLES = ['models', 'slots', 'projects', 'conversations'] as const;

type Table = (typeof TABLES)[number];

/** What the user looks at. The browser remembers it. */
interface Choice {
  readonly measure: UsageMeasure;
  readonly period: UsagePeriod;
  readonly table: Table;
  readonly hiddenPrograms: readonly string[];
  readonly hiddenMachines: readonly string[];
}

const CHOICE_KEY = 'gv_usage_view';

function storedChoice(): Choice {
  let stored: Partial<Record<keyof Choice, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(safeGetLocalStorage(CHOICE_KEY) ?? '{}');
    if (parsed && typeof parsed === 'object') stored = parsed;
  } catch {
    // Something else wrote there; the first choice holds again.
  }
  const names = (value: unknown): string[] => Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [];
  return {
    measure: stored.measure === 'tokens' ? 'tokens' : 'cost',
    period: USAGE_PERIODS.find((period) => period === stored.period) ?? '30d',
    table: TABLES.find((table) => table === stored.table) ?? 'models',
    hiddenPrograms: names(stored.hiddenPrograms),
    hiddenMachines: names(stored.hiddenMachines),
  };
}

const idsOf = ({ id, formerIds = [] }: UsageMachine): readonly string[] => [id, ...formerIds];
const without = (all: readonly string[], name: string): string[] => all.filter((other) => other !== name);

export default function UsagePage(props: {
  readonly machines: readonly UsageMachine[];
  readonly onOpenConversation: (sessionId: string, machineId: string) => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { onOpenConversation, onNotify } = props;
  const [choice, setChoice] = useState(storedChoice);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [areFiltersOpen, setAreFiltersOpen] = usePlaceState('usage.filters', false);
  const [emphasis, setEmphasis] = useState<string>();
  const [openModel, setOpenModel] = usePlaceState<string | undefined>('usage.model', undefined);
  /** The model whose price is being given; empty when it is still to be chosen. */
  const [pricedModel, setPricedModel] = useState<string>();

  const change = (changed: Partial<Choice>): void => {
    const next = { ...choice, ...changed };
    setChoice(next);
    safeSetLocalStorage(CHOICE_KEY, JSON.stringify(next));
  };

  const { measure, period, table } = choice;
  const isHidden = (machine: UsageMachine): boolean => idsOf(machine).some((id) => choice.hiddenMachines.includes(id));
  const machines = props.machines.filter((machine) => !isHidden(machine));
  const machineKey = machines.map(({ id, connection, isReachable }) => `${id} ${connection} ${isReachable}`).join('\n');
  const request = useMemo(() => usagePeriod(period, openedAt, deviceTimeZone()), [period, openedAt]);

  useEffect(() => {
    histories.show(machines, request);
    return () => histories.close();
  }, [machineKey, request]);

  useEffect(() => {
    const look = (): void => {
      if (document.visibilityState === 'visible') setOpenedAt(Date.now());
      else histories.close();
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  const states = useSyncExternalStore(histories.subscribe, histories.states);
  const usage = useMemo(() => joinUsage(states, request), [states, request]);
  const hidden = useMemo(() => new Set(choice.hiddenPrograms), [choice.hiddenPrograms]);
  const view = useMemo(() => usage && usageView(usage, measure, hidden), [usage, measure, hidden]);
  const isOld = usage !== undefined && !isSameUsageRequest(usage.request, request);

  const filters = (
    <>
      <Segments label="Cost or tokens" value={measure} options={[['cost', 'Cost'], ['tokens', 'Tokens']]} onChange={(next) => change({ measure: next })} />
      <Segments label="Period" value={period} options={USAGE_PERIODS.map((name) => [name, USAGE_PERIOD_NAMES[name]] as const)} onChange={(next) => change({ period: next })} />
      {props.machines.length > 1 && (
        <div className="gv-row-wrap" role="group" aria-label="Machines">
          {props.machines.map((machine) => (
            <label key={machine.id} className="gv-check-label">
              <input
                type="checkbox" checked={!isHidden(machine)}
                onChange={() => change({
                  hiddenMachines: isHidden(machine)
                    ? choice.hiddenMachines.filter((id) => !idsOf(machine).includes(id))
                    : [...choice.hiddenMachines, machine.id],
                })}
              />
              {machine.name}
            </label>
          ))}
        </div>
      )}
    </>
  );

  return (
    <div className="gv-usage gv-dest-stack">
      <div className="gv-usage-controls">
        <button type="button" className="gv-btn gv-usage-filter-button" aria-expanded={areFiltersOpen} onClick={() => setAreFiltersOpen(!areFiltersOpen)}>
          <SlidersHorizontal size={14} /> {measure === 'cost' ? 'Cost' : 'Tokens'}, {USAGE_PERIOD_NAMES[period]}
        </button>
        <div className={`gv-usage-filters ${areFiltersOpen ? 'open' : ''}`}>{filters}</div>
        <button type="button" className="gv-btn" onClick={() => setOpenedAt(Date.now())}><RefreshCw size={14} /> Read again</button>
      </div>
      <Machines states={states} />
      {machines.length === 0 && <div className="gv-card">No machine is chosen.</div>}
      {usage && view && (
        <div className={`gv-dest-stack gv-usage-parts ${isOld ? 'gv-usage-old' : ''}`} aria-busy={isOld}>
          <div className="gv-usage-top">
            <Headline measure={measure} period={period} view={view} onSetPrices={() => setPricedModel('')} />
            <Programs
              measure={measure} view={view} onEmphasis={setEmphasis}
              onToggle={(program) => change({
                hiddenPrograms: hidden.has(program) ? without(choice.hiddenPrograms, program) : [...choice.hiddenPrograms, program],
              })}
            />
          </div>
          <Gaps usage={usage} />
          {view.total.requests > 0 && (
            <>
              <section className="gv-card" aria-label="Over time">
                <strong>{measure === 'cost' ? 'Cost' : 'Tokens'} by {usage.request.by}</strong>
                <UsageChart measure={measure} request={usage.request} slots={view.slots} programs={view.programs} emphasis={emphasis} />
              </section>
              <Facts label="Totals" facts={usageTotals(view.total)} />
              <Breakdowns measure={measure} view={view} />
              <Tables
                measure={measure} table={table} usage={usage} view={view}
                onTable={(next) => change({ table: next })} onModel={setOpenModel} onSetPrice={setPricedModel} onOpenConversation={onOpenConversation}
              />
            </>
          )}
          <Sources
            usage={usage}
            onCount={(model) => void countUsageModel(machines, model, true).then((saving) => {
              const wrong = [...saving.values()].find((error) => error !== undefined);
              if (wrong) onNotify(`${model} is still left out on some machines: ${wrong}`, 'error');
              setOpenedAt(Date.now());
            })}
          />
        </div>
      )}
      {usage && view && openModel !== undefined && (
        <UsageModelDialog
          usage={usage} model={openModel} measure={measure} hidden={hidden} programs={view.programs} whole={view.total} machines={machines}
          onSetPrice={() => setPricedModel(openModel)}
          onLeftOut={() => { setOpenModel(undefined); setOpenedAt(Date.now()); }}
          onError={(message) => onNotify(message, 'error')}
          onClose={() => setOpenModel(undefined)}
        />
      )}
      {pricedModel !== undefined && (
        <UsagePriceDialog machines={props.machines} model={pricedModel} onSaved={() => setOpenedAt(Date.now())} onClose={() => setPricedModel(undefined)} />
      )}
    </div>
  );
}

function Segments<T extends string>({ label, value, options, onChange }: {
  readonly label: string;
  readonly value: T;
  readonly options: ReadonlyArray<readonly [T, string]>;
  readonly onChange: (value: T) => void;
}) {
  return (
    <div className="gv-segmented" role="group" aria-label={label}>
      {options.map(([option, name]) => (
        <button
          key={option} type="button" className={`gv-segmented-btn ${option === value ? 'active' : ''}`} aria-pressed={option === value}
          onClick={() => onChange(option)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

function Machines({ states }: { readonly states: readonly UsageMachineState[] }) {
  const [only] = states;
  return (
    <div className="gv-usage-small gv-muted" role="status">
      {states.length > 1
        ? states.map((state) => <div key={state.id}><strong>{state.name}</strong>: {usageMachineLine(state)}</div>)
        : only && <span className="gv-usage-sentence">{usageMachineLine(only)}</span>}
    </div>
  );
}

function Headline({ measure, period, view, onSetPrices }: {
  readonly measure: UsageMeasure;
  readonly period: UsagePeriod;
  readonly view: UsageView;
  readonly onSetPrices: () => void;
}) {
  const { total, conversationCount } = view;
  return (
    <section className="gv-card gv-usage-headline" aria-label="In the whole period">
      <span className="gv-muted">{usageMeasureName(measure, total)} in {USAGE_PERIOD_NAMES[period]}</span>
      <strong className="gv-usage-hero">{usageText(measure, total)}</strong>
      <span>{usageCount(conversationCount, 'conversation')}, {usageCount(total.requests, 'request')}</span>
      {total.requests === 0 && <span className="gv-muted">Nothing was used in this period.</span>}
      {measure === 'cost' && total.requests > 0 && <span className="gv-muted">{usageCostRemark(total)}</span>}
      {measure === 'cost' && total.unpriced > 0 && (
        <div className="gv-usage-unpriced">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>{usageUnpricedRemark(total)}</span>
          <button type="button" className="gv-btn" onClick={onSetPrices}>Set prices</button>
        </div>
      )}
    </section>
  );
}

function Programs({ measure, view, onToggle, onEmphasis }: {
  readonly measure: UsageMeasure;
  readonly view: UsageView;
  readonly onToggle: (program: string) => void;
  readonly onEmphasis: (program: string | undefined) => void;
}) {
  const { programs, total } = view;
  const whole = usageAmount(measure, total);
  return (
    <section className="gv-card" aria-label="Programs">
      <strong>Programs</strong>
      {programs.length === 0 && <span className="gv-muted">None has used anything.</span>}
      {programs.map((sum) => {
        const { program, name, figures, isHidden, isCounted } = sum;
        const { amount, beside } = usageProgramWords(measure, sum);
        const emphasised = isHidden || !isCounted ? undefined : program;
        return (
          <button
            key={program} type="button" className={`gv-usage-program ${isHidden ? 'hidden' : ''}`} aria-pressed={!isHidden}
            title={isHidden ? `Count ${name} again` : `Leave ${name} out of all figures here`}
            onClick={() => onToggle(program)}
            onPointerEnter={() => onEmphasis(emphasised)} onPointerLeave={() => onEmphasis(undefined)}
            onFocus={() => onEmphasis(emphasised)} onBlur={() => onEmphasis(undefined)}
          >
            <ProgramSwatch colour={programColour(program, programs)} />
            <span className="gv-usage-program-name">
              <span>{name}</span>
              <span className="gv-muted gv-usage-small">{beside}</span>
            </span>
            <span className="gv-usage-program-amount">
              <strong>{amount}</strong>
              <span className="gv-muted gv-usage-small">{isHidden || !isCounted ? '' : usageShare(usageAmount(measure, figures), whole)}</span>
            </span>
            {isHidden ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </button>
        );
      })}
    </section>
  );
}

function Gaps({ usage }: { readonly usage: JoinedUsage }) {
  const gaps = usageGaps(usage.sources, usage.request);
  return gaps.length > 0 && (
    <div className="gv-banner-warn">{gaps.map((gap) => <div key={gap}>{gap}</div>)}</div>
  );
}

function Breakdowns({ measure, view }: { readonly measure: UsageMeasure; readonly view: UsageView }) {
  const kinds = usageKinds(measure, view.total);
  const speeds = usageSpeeds(measure, view.speeds);
  return (
    <div className="gv-dest-grid">
      {kinds.length > 0 && <section className="gv-card" aria-label="By kind"><strong>By kind</strong><Breakdown parts={kinds} /></section>}
      {speeds.length > 0 && <section className="gv-card" aria-label="By speed"><strong>By speed</strong><Breakdown parts={speeds} /></section>}
    </div>
  );
}

function Tables({ measure, table, usage, view, onTable, onModel, onSetPrice, onOpenConversation }: {
  readonly measure: UsageMeasure;
  readonly table: Table;
  readonly usage: JoinedUsage;
  readonly view: UsageView;
  readonly onTable: (table: Table) => void;
  readonly onModel: (model: string) => void;
  readonly onSetPrice: (model: string) => void;
  readonly onOpenConversation: (sessionId: string, machineId: string) => void;
}) {
  const { request, names } = usage;
  const tableNames = { models: 'Models', slots: request.by === 'hour' ? 'Hours' : 'Days', projects: 'Projects', conversations: 'Conversations' };
  const whole = usageAmount(measure, view.total);
  const shown = view.programs.filter(({ isHidden, figures }) => !isHidden && figures.requests > 0);
  const shareOf = (figures: UsageFigures): string => usageShare(usageAmount(measure, figures), whole);
  const amounts = (figures: UsageFigures): ReactNode => (
    <>
      <td>{usageText('cost', figures)}</td>
      <td>{shareOf(figures)}</td>
      <td>{usageText('tokens', figures)}</td>
    </>
  );
  const amountHeads = <><th scope="col">Cost</th><th scope="col">Share</th><th scope="col">Tokens</th></>;
  return (
    <section className="gv-card gv-usage-figures" aria-label="Figures">
      <div className="gv-usage-controls">
        <Segments label="Table" value={table} options={TABLES.map((name) => [name, tableNames[name]] as const)} onChange={onTable} />
        <button type="button" className="gv-btn" onClick={() => onSetPrice('')}><CircleDollarSign size={14} /> Prices</button>
      </div>
      <div className="gv-usage-scroll">
        {table === 'models' && (
          <table>
            <thead><tr><th scope="col">Model</th>{amountHeads}</tr></thead>
            <tbody>
              {view.models.map(({ model, figures, programs }, index) => (
                <tr key={model}>
                  <th scope="row">
                    <span className="gv-muted gv-usage-rank">{index + 1}</span>
                    <button type="button" className="gv-usage-link" onClick={() => onModel(model)}>{usageModelName(model)}</button>
                    <span className="gv-muted gv-usage-small">{programs.map((program) => names.get(program) ?? program).join(', ')}</span>
                  </th>
                  {amounts(figures)}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {table === 'slots' && (
          <table>
            <thead><tr><th scope="col">{request.by === 'hour' ? 'Hour' : 'Day'}</th><th scope="col">Together</th>{shown.map(({ program, name }) => <th key={program} scope="col">{name}</th>)}</tr></thead>
            <tbody>
              {[...view.slots].reverse().filter(({ byProgram }) => byProgram.size > 0).map(({ at, byProgram, figures }) => (
                <tr key={at}>
                  <th scope="row" className="gv-usage-when">{usageSlotName(at, request, true)}</th>
                  <td><strong>{usageText(measure, figures)}</strong></td>
                  {shown.map(({ program }) => {
                    const ofProgram = byProgram.get(program);
                    return <td key={program}>{ofProgram ? usageText(measure, ofProgram) : <span className="gv-muted">-</span>}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {table === 'projects' && (
          <table>
            <thead><tr><th scope="col">Project</th><th scope="col" className="gv-usage-roomy">Conversations</th>{amountHeads}</tr></thead>
            <tbody>
              {view.projects.map(({ key, name, folders, conversations, figures }) => (
                <tr key={key}>
                  <th scope="row" title={folders.join('\n')}>
                    {name ?? 'No folder named'}
                    <span className="gv-muted gv-usage-small">{folders.length > 1 ? `${folders.length} folders` : folders[0]}</span>
                    <span className="gv-muted gv-usage-small gv-usage-tight">{conversations.toLocaleString()} {conversations === 1 ? 'conversation' : 'conversations'}</span>
                  </th>
                  <td className="gv-usage-roomy">{conversations.toLocaleString()}</td>
                  {amounts(figures)}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {table === 'conversations' && (
          <table>
            <caption>The ones that used most</caption>
            <thead><tr><th scope="col">Conversation</th>{amountHeads}</tr></thead>
            <tbody>
              {view.conversations.map(({ id, sessionId, name, program, lastAt, machineId, figures }) => (
                <tr key={`${machineId} ${program} ${id}`}>
                  <th scope="row">
                    {sessionId
                      ? <button type="button" className="gv-usage-link" onClick={() => onOpenConversation(sessionId, machineId)}>{name}</button>
                      : <span title={id}>{name}</span>}
                    <span className="gv-muted gv-usage-small">{names.get(program) ?? program}, {new Date(lastAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                  </th>
                  {amounts(figures)}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** Where the figures come from, and from which day on. */
function Sources({ usage, onCount }: { readonly usage: JoinedUsage; readonly onCount: (model: string) => void }) {
  const { sources, countedOnce, names, leftOutModels, request } = usage;
  const isOneMachine = new Set(sources.map(({ machineId }) => machineId)).size < 2;
  return (
    <Collapsible name="usage.sources" className="gv-card" title="Where the figures come from">
      <div className="gv-usage-scroll">
        <table>
          <thead><tr><th scope="col">Program</th><th scope="col">Records</th><th scope="col">Complete since</th></tr></thead>
          <tbody>
            {sources.map((source) => {
              const { records, state, since } = usageSourceWords(source, request.timeZone);
              return (
                <tr key={`${source.machineId} ${source.program}`}>
                  <th scope="row">{source.name}{!isOneMachine && <span className="gv-muted gv-usage-small">{source.machine}</span>}</th>
                  <td>{records.map((record) => <div key={record}>{record}</div>)}<span className="gv-muted gv-usage-small">{state}</span></td>
                  <td>{since}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {countedOnce.length > 0 && (
        <div className="gv-muted">Several machines read the same records of {countedOnce.map((program) => names.get(program) ?? program).join(', ')}. They are counted once.</div>
      )}
      {leftOutModels.map((model) => (
        <div key={model} className="gv-row-between">
          <span>{model} is left out of all figures.</span>
          <button type="button" className="gv-btn" onClick={() => onCount(model)}>Count it again</button>
        </div>
      ))}
    </Collapsible>
  );
}
