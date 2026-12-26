/** How well the decision model decides: how it was measured, what came of the last decisions, and how many there are. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { Field, WARNING } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { ReadingLine } from './ReadingLine.tsx';

interface Measured {
  readonly target: { readonly endpoint: string; readonly model: string } | null;
  readonly calibrationRecord: {
    readonly at: string;
    readonly passed: boolean;
    readonly decisions: ReadonlyArray<{ readonly name: string; readonly accuracy: number; readonly accuracyFloor: number; readonly passed: boolean }>;
  } | null;
}

interface LastDecisions {
  readonly total: number;
  readonly answered: number;
  readonly failed: number;
  readonly ownerApproved: number;
  readonly ownerDenied: number;
  readonly ownerOverrides: number;
}

interface Results {
  readonly batteries: ReadonlyArray<{
    readonly battery: string;
    readonly totalReadings: number;
    readonly truthChecks: number;
    readonly accuracy: number | null;
    readonly floor: number | null;
    readonly belowFloor: boolean;
  }>;
  readonly truncated?: boolean | undefined;
  readonly entryLimit?: number | undefined;
}

type Finding = 'ece-high' | 'brier-high' | 'accuracy-below-floor' | 'rolling-accuracy-drop' | 'model-alias-shift';

interface Changes {
  readonly batteries: ReadonlyArray<{ readonly battery: string; readonly changed: boolean }>;
  readonly statistical: { readonly findings: ReadonlyArray<{ readonly battery: string; readonly kind: Finding }> };
}

type Counted = 'decisions' | 'wireAttempts' | 'unknownDispatchAttempts';

interface Limit {
  readonly name: string;
  readonly scope: 'total' | 'battery' | 'site';
  readonly match?: string | undefined;
  readonly kind: Counted;
  readonly maximum: number;
}

interface Volume {
  readonly alert:
    | { readonly kind: 'budget-exceeded'; readonly breaches: ReadonlyArray<{ readonly budget: string; readonly actual: number; readonly maximum: number }> }
    | { readonly kind: 'incomplete-window'; readonly limit: number }
    | { readonly kind: 'unavailable' }
    | { readonly kind: 'recovered' };
  readonly settings: { readonly enabled: boolean; readonly budgets: readonly Limit[]; readonly windowMs: number; readonly limit: number };
}

const WEEK_HOURS = 168;
const LAST_DECISIONS = 100;
const HOUR_MS = 3_600_000;
/** The service counts no more than that. */
const MOST_COUNTED = 100_000;
const SMALL = { fontSize: 12 } as const;
const NUMBER = { textAlign: 'right', fontWeight: 400, whiteSpace: 'nowrap', paddingLeft: 10 } as const;

const FINDINGS: Readonly<Record<Finding, string>> = {
  'ece-high': 'how sure it is does not fit how often it is right',
  'brier-high': 'how sure it is does not fit how often it is right',
  'accuracy-below-floor': 'right less often than it has to be',
  'rolling-accuracy-drop': 'right less often than before',
  'model-alias-shift': 'another version of the model answers',
};

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** As it stands after "in the last". */
const hoursOf = (hours: number): string => (hours === 1 ? 'hour' : `${hours.toLocaleString()} hours`);

const isForAll = ({ scope, kind }: Limit): boolean => scope === 'total' && kind === 'decisions';

function volumeLine({ alert, settings: { enabled, budgets, windowMs } }: Volume): string | undefined {
  if (!enabled || budgets.length === 0) return undefined;
  switch (alert.kind) {
    case 'budget-exceeded': return `Too many: ${alert.breaches.map(({ budget, actual, maximum }) => `${budget} ${actual} of at most ${maximum}`).join(', ')}.`;
    case 'incomplete-window': return `More than ${alert.limit.toLocaleString()} decisions in this time, too many to count them all.`;
    case 'unavailable': return 'The decisions could not be counted.';
    case 'recovered': return `Within your limit in the last ${hoursOf(windowMs / HOUR_MS)}.`;
  }
}

export function DecisionChecks({ client, call, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [measured, setMeasured] = useState<Measured>();
  const [last, setLast] = useState<LastDecisions>();
  const [results, setResults] = useState<Results>();
  const [changes, setChanges] = useState<Changes>();
  const [volume, setVolume] = useState<Volume>();
  const { readings, read } = useReadings(client);

  const readMeasured = (why?: WhyRead): void => void read('measured', 'decision.calibration', {}, setMeasured, why);
  const readLast = (): void => void read('last', 'decision.drift', { limit: LAST_DECISIONS }, setLast);
  const readResults = (): void => {
    void read('results', 'observe.judgment.accuracy', { windowHours: WEEK_HOURS }, setResults);
    void read('changes', 'observe.judgment.drift', { windowHours: WEEK_HOURS }, setChanges);
  };
  const readVolume = (): void => void read('volume', 'observe.judgment.volume', {}, setVolume);
  useEffect(() => {
    if (isConnected) {
      readMeasured();
      readLast();
      readResults();
      readVolume();
    }
  }, [client, isConnected]);
  useOnChange([client], () => {
    setMeasured(undefined);
    setLast(undefined);
    setResults(undefined);
    setChanges(undefined);
    setVolume(undefined);
  });

  const failed = measured?.calibrationRecord?.decisions.filter(({ passed }) => !passed) ?? [];
  const isMeasuringOff = readings['results']?.isOff === true;
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }}>
      <strong>How well the decision model decides</strong>
      <ReadingLine reading={readings['measured']} what="The last measurements" onLoad={() => readMeasured({ isByPerson: true })} />
      {measured && (
        <div style={SMALL}>
          {measured.target === null
            ? 'No decision model is set.'
            : measured.calibrationRecord === null
              ? `${measured.target.model} at ${measured.target.endpoint} was not measured on this computer.`
              : `${measured.target.model} was measured on ${new Date(measured.calibrationRecord.at).toLocaleDateString([], { dateStyle: 'medium' })} with ${measured.calibrationRecord.decisions.length === 1 ? 'one kind' : `${measured.calibrationRecord.decisions.length} kinds`} of decisions${failed.length === 0 ? '. It was right often enough in all of them.' : '. It was not right often enough in:'}`}
          {failed.map(({ name, accuracy, accuracyFloor }) => (
            <div key={name}><code>{name}</code>: {percent(accuracy)}, {percent(accuracyFloor)} are needed</div>
          ))}
        </div>
      )}
      <ReadingLine reading={readings['last']} what="The last decisions" onLoad={readLast} />
      {last && (last.total > 0 || Boolean(measured?.target)) && (
        <div style={SMALL}>
          {last.total === 0
            ? 'It was not asked for a decision yet.'
            : `Of the last decisions, ${last.answered} were answered and ${last.failed} failed. You allowed ${last.ownerApproved} yourself, refused ${last.ownerDenied}, and decided ${last.ownerOverrides} differently than it did.`}
        </div>
      )}
      {!isMeasuringOff && (
        <>
          <ReadingLine reading={readings['results']} what="The results of the last 7 days" onLoad={readResults} />
          <ReadingLine reading={readings['changes']} what="The changes in the last 7 days" onLoad={readResults} />
          {results && changes && <ResultTable results={results} changes={changes} />}
          <ReadingLine reading={readings['volume']} what="The limits for the number of decisions" onLoad={readVolume} />
          {volume && <VolumeLimit client={client} call={call} isConnected={isConnected} volume={volume} onSaved={readVolume} onNotify={onNotify} />}
        </>
      )}
    </div>
  );
}

function ResultTable({ results, changes }: { readonly results: Results; readonly changes: Changes }) {
  const rows = [...results.batteries].sort((a, b) => b.totalReadings - a.totalReadings);
  if (rows.length === 0) return <div className="gv-muted" style={SMALL}>No decisions in the last 7 days.</div>;
  const remarks = (battery: string): string => [...new Set([
    ...changes.statistical.findings.filter((finding) => finding.battery === battery).map(({ kind }) => FINDINGS[kind]),
    ...(changes.batteries.some((one) => one.battery === battery && one.changed) ? ['decides differently than on the days before'] : []),
  ])].join(', ');
  return (
    <div className="gv-long-list" style={{ maxHeight: 320 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', ...SMALL }}>
        <caption className="gv-muted" style={{ textAlign: 'left' }}>
          The last 7 days{results.truncated ? `, of them only the last ${results.entryLimit?.toLocaleString() ?? ''} decisions` : ''}
        </caption>
        <thead>
          <tr className="gv-muted">
            <th scope="col" style={{ textAlign: 'left', fontWeight: 400 }}>Decision</th>
            <th scope="col" style={NUMBER}>Times</th>
            <th scope="col" style={NUMBER}>Checked</th>
            <th scope="col" style={NUMBER}>Right</th>
            <th scope="col" style={NUMBER}>Needed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ battery, totalReadings, truthChecks, accuracy, floor, belowFloor }) => {
            const remark = remarks(battery);
            return (
              <tr key={battery} style={{ verticalAlign: 'top' }}>
                <td style={{ overflowWrap: 'anywhere' }}>
                  <span className="gv-mono">{battery}</span>
                  {remark && <div style={WARNING}>{remark}</div>}
                </td>
                <td style={NUMBER}>{totalReadings}</td>
                <td style={NUMBER}>{truthChecks}</td>
                <td className={belowFloor ? 'gv-text-danger' : undefined} style={NUMBER}>{accuracy === null ? '' : percent(accuracy)}</td>
                <td style={NUMBER}>{floor === null ? '' : percent(floor)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function VolumeLimit({ client, call, isConnected, volume, onSaved, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly volume: Volume;
  readonly onSaved: () => void;
  readonly onNotify: Notify;
}) {
  const { enabled, budgets, windowMs, limit } = volume.settings;
  const forAll = budgets.find(isForAll);
  const others = budgets.filter((one) => one !== forAll);
  /** What is typed; as it is stored while that is missing. */
  const [most, setMost] = useState<string>();
  const [hours, setHours] = useState<string>();
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;
  const mostNow = (most ?? String(forAll?.maximum ?? '')).trim();
  const hoursNow = Number(hours ?? windowMs / HOUR_MS);
  const isRight = (mostNow === '' || /^\d+$/.test(mostNow)) && hoursNow > 0 && hoursNow <= 720;
  const line = volumeLine(volume);

  const save = (settings: Readonly<Record<string, unknown>>, said: string): void => {
    void act(async () => {
      await call('observe.judgment.volume.configure', settings);
      setMost((now) => (now === most ? undefined : now));
      setHours((now) => (now === hours ? undefined : now));
      onSaved();
      return said;
    });
  };

  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <span>Tell me when it is asked too often</span>
        <Switch
          label="Tell me when it is asked too often"
          isOn={enabled && budgets.length > 0}
          disabled={isOff || budgets.length === 0}
          onChange={(isOn) => save({ enabled: isOn }, isOn ? 'You are told from now on.' : 'You are not told any more.')}
        />
      </div>
      {line && <div role="status" className={volume.alert.kind === 'recovered' ? 'gv-muted' : 'gv-text-danger'} style={SMALL}>{line}</div>}
      {others.map(({ name, match, maximum }) => (
        <div key={name} className="gv-muted" style={SMALL}>{name}{match ? ` (${match})` : ''}: at most {maximum.toLocaleString()}</div>
      ))}
      <Field label="Most decisions allowed" help="Leave it empty for no limit.">
        <input className="gv-input" type="number" min={0} value={most ?? forAll?.maximum ?? ''} onChange={(event) => setMost(event.target.value)} />
      </Field>
      <Field label="Within how many hours">
        <input className="gv-input" type="number" min={1} max={720} value={hours ?? windowMs / HOUR_MS} onChange={(event) => setHours(event.target.value)} />
      </Field>
      <button
        type="button"
        className="gv-btn"
        style={{ alignSelf: 'flex-start' }}
        disabled={isOff || !isRight || (most === undefined && hours === undefined)}
        onClick={() => {
          const maximum = mostNow === '' ? undefined : Number(mostNow);
          save({
            enabled: (maximum !== undefined && maximum !== forAll?.maximum) || (enabled && (maximum !== undefined || others.length > 0)),
            budgets: [...others, ...(maximum === undefined ? [] : [{ name: forAll?.name ?? 'All decisions', scope: 'total', kind: 'decisions', maximum }])],
            windowMs: Math.round(hoursNow * HOUR_MS),
            limit: Math.min(MOST_COUNTED, Math.max(limit, (maximum ?? 0) + 1)),
          }, maximum === undefined ? 'Saved. There is no limit.' : `Saved. You are told when there are more than ${maximum.toLocaleString()} in ${hoursNow === 1 ? 'one hour' : hoursOf(hoursNow)}.`);
        }}
      >
        Save the limit
      </button>
    </div>
  );
}
