/** How well the decision model decides: how it was measured, what came of the last decisions, and how many there are. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  DECISION_CHECK_WORDS as WORDS,
  DECISION_CHECKS,
  decisionKinds,
  lastDecisionsLine,
  limitAsTyped,
  measuredLine,
  missedKinds,
  otherLimits,
  VOLUME_SETTINGS,
  volumeNow,
  type DecisionCheck,
  type DecisionChecks as Checks,
  type DecisionKind,
  type DecisionVolume,
} from '@goodvibes/client-runtime/decision-checks';
import { useSwitchings } from '../lib/use-changes.ts';
import { useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { Field, WARNING } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const SMALL = { fontSize: 12 } as const;
const NUMBER = { textAlign: 'right', fontWeight: 400, whiteSpace: 'nowrap', paddingLeft: 10 } as const;

export function DecisionChecks({ client, call, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [checks, setChecks] = useState<Partial<Checks>>({});
  const { readings, read } = useReadings(client);

  const readPart = (part: DecisionCheck, why?: WhyRead): void => {
    const { method, params } = DECISION_CHECKS[part];
    void read(part, method, params, (answer) => setChecks((all) => ({ ...all, [part]: answer })), why);
  };
  const readResults = (): void => {
    readPart('results');
    readPart('changes');
  };
  const switchings = useSwitchings();
  useEffect(() => {
    if (isConnected) {
      readPart('measured');
      readPart('last');
      readResults();
      readPart('volume');
    }
  }, [client, isConnected, switchings]);
  useOnChange([client], () => setChecks({}));

  const line = (part: DecisionCheck, onLoad = (): void => readPart(part)) => (
    <LoadStatusLine reading={readings[part]} what={DECISION_CHECKS[part].what} onLoad={onLoad} />
  );
  const { measured, last, results, changes, volume } = checks;
  const lastLine = last && lastDecisionsLine(last, measured);
  const isMeasuringOff = readings['results']?.isOff === true;
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }}>
      <strong>{WORDS.title}</strong>
      {line('measured', () => readPart('measured', { isByPerson: true }))}
      {measured && (
        <div style={SMALL}>
          {measuredLine(measured)}
          {missedKinds(measured).map(({ name, line: missed }) => <div key={name}><code>{name}</code>: {missed}</div>)}
        </div>
      )}
      {line('last')}
      {lastLine && <div style={SMALL}>{lastLine}</div>}
      {!isMeasuringOff && (
        <>
          {line('results', readResults)}
          {line('changes', readResults)}
          {results && changes && <KindTable kinds={decisionKinds(results, changes)} />}
          {line('volume')}
          {volume && <VolumeLimit client={client} call={call} isConnected={isConnected} volume={volume} onSaved={() => readPart('volume')} onNotify={onNotify} />}
        </>
      )}
    </div>
  );
}

function KindTable({ kinds }: { readonly kinds: readonly DecisionKind[] }) {
  if (kinds.length === 0) return <div className="gv-muted" style={SMALL}>{WORDS.isQuietWeek}</div>;
  return (
    <div className="gv-long-list" style={{ maxHeight: 320 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', ...SMALL }}>
        <caption className="gv-muted" style={{ textAlign: 'left' }}>{WORDS.week}</caption>
        <thead>
          <tr className="gv-muted">
            <th scope="col" style={{ textAlign: 'left', fontWeight: 400 }}>Decision</th>
            {[WORDS.times, WORDS.checked, WORDS.right, WORDS.needed].map((word) => <th key={word} scope="col" style={NUMBER}>{word}</th>)}
          </tr>
        </thead>
        <tbody>
          {kinds.map(({ name, times, checked, right, needed, isTooLow, remark }) => (
            <tr key={name} data-row={name} style={{ verticalAlign: 'top' }}>
              <td style={{ overflowWrap: 'anywhere' }}>
                <span className="gv-mono">{name}</span>
                {remark && <div style={WARNING}>{remark}</div>}
              </td>
              <td style={NUMBER}>{times}</td>
              <td style={NUMBER}>{checked}</td>
              <td className={isTooLow ? 'gv-text-danger' : undefined} style={NUMBER}>{right}</td>
              <td style={NUMBER}>{needed}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function VolumeLimit({ client, call, isConnected, volume, onSaved, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly volume: DecisionVolume;
  readonly onSaved: () => void;
  readonly onNotify: Notify;
}) {
  const [typedMost, setMost] = useState<string>();
  const [typedHours, setHours] = useState<string>();
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;
  const { most, hours, problem, settings, said } = limitAsTyped(volume, { most: typedMost, hours: typedHours });
  const { isTold, isWithin, line } = volumeNow(volume);

  const save = (next: Readonly<Record<string, unknown>>, done: string): void => {
    void act(async () => {
      await call(VOLUME_SETTINGS, next);
      setMost((now) => (now === typedMost ? undefined : now));
      setHours((now) => (now === typedHours ? undefined : now));
      onSaved();
      return done;
    });
  };

  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <span>{WORDS.tell}</span>
        <Switch
          label={WORDS.tell}
          isOn={isTold}
          disabled={isOff || volume.settings.budgets.length === 0}
          onChange={(isOn) => save({ enabled: isOn }, isOn ? WORDS.isTold : WORDS.isNotTold)}
        />
      </div>
      {line && <div role="status" className={isWithin ? 'gv-muted' : 'gv-text-danger'} style={SMALL}>{line}</div>}
      {otherLimits(volume).map((limit) => <div key={limit.name} className="gv-muted" style={SMALL}>{limit.name}: {limit.most}</div>)}
      <Field label={WORDS.most} help={WORDS.mostHelp}>
        <input className="gv-input" type="number" min={0} value={most} onChange={(event) => setMost(event.target.value)} />
      </Field>
      <Field label={WORDS.hours}>
        <input className="gv-input" type="number" min={1} max={720} value={hours} onChange={(event) => setHours(event.target.value)} />
      </Field>
      <button
        type="button"
        className="gv-btn"
        style={{ alignSelf: 'flex-start' }}
        disabled={isOff || problem !== undefined || (typedMost === undefined && typedHours === undefined)}
        onClick={() => save(settings, said)}
      >
        Save the limit
      </button>
    </div>
  );
}
