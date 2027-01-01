/** Keys other programs reach this computer's GoodVibes with. Each is shown once. */
import { useMemo, useRef, useState } from 'react';
import { KeyRound } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  aboutEndingAccessKey, ACCESS_KEY_WORDS, endAccessKey, makeAccessKey, readAccessKeys, replaceAccessKey, sinceDay, withAccessKey, withoutAccessKey,
  type AccessKey, type MadeAccessKey,
} from '@goodvibes/client-runtime/passkeys-and-access-keys';
import { OwnChanges } from '../lib/optimistic-changes.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { OneTimeSecret } from './OneTimeSecret.tsx';

const SMALL = { fontSize: 12 } as const;

export function AccessKeys({ client, call, isConnected, changes, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever a key was made, replaced or ended. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
}) {
  const [keys, setKeys] = useState<readonly AccessKey[]>([]);
  const [name, setName] = useState('');
  /** The one that was made here last, until it is hidden. */
  const [made, setMade] = useState<MadeAccessKey>();
  const [asking, setAsking] = useState<{ readonly id: string; readonly isReplacing: boolean }>();
  const own = useMemo(() => new OwnChanges(client), [client]);
  const shownOwn = useRef(own);
  shownOwn.current = own;
  const { readings, load } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setKeys([]);
    setMade(undefined);
    setAsking(undefined);
  });
  const reading = readings['accessKeys'];
  const isOff = isBusy || !isConnected;
  const isThere = ({ id }: AccessKey): boolean => keys.some((key) => key.id === id);
  const asked = keys.find(({ id }) => id === asking?.id);

  const readKeys = (why: WhyRead): void => void load('accessKeys', own.reading('accessKeys', why, async (from, isNewest) => {
    const now = await readAccessKeys((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setKeys(now);
    return true;
  }), why);
  useReadingByItself(client, isConnected, changes, readKeys);

  const show = (now: MadeAccessKey, replaced?: AccessKey): void => {
    // The app can have gone to another computer meanwhile
    if (shownOwn.current !== own) return;
    setKeys((all) => withAccessKey(all, now.key, replaced));
    setMade(now);
  };
  const make = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const { made: now, said } = await own.change(() => makeAccessKey(call, name), () => ({ accessKeys: 1 }));
    show(now);
    setName(emptied(name));
    return said;
  });
  const replace = (key: AccessKey): Promise<boolean> => act(async () => {
    const { made: now, said } = await own.change(() => replaceAccessKey(call, key), () => ({ accessKeys: 1 }));
    show(now, key);
    return said;
  });
  const end = (key: AccessKey): Promise<boolean> => act(async () => {
    const { said } = await own.change(() => endAccessKey(call, key), ({ wasThere }): { accessKeys?: number } => (wasThere ? { accessKeys: 1 } : {}));
    setKeys((all) => withoutAccessKey(all, key));
    setMade((now) => (now?.key.id === key.id ? undefined : now));
    return said;
  });

  return (
    <div className="gv-card" data-testid="access-keys">
      <strong className="gv-row"><KeyRound size={13} /> Keys for other programs</strong>
      {reading?.isRefused ? (
        <div className="gv-muted" style={SMALL}>{ACCESS_KEY_WORDS.onlyThere}</div>
      ) : (
        <>
          <div className="gv-muted" style={SMALL}>{ACCESS_KEY_WORDS.about}</div>
          <form
            className="gv-row"
            style={{ alignItems: 'flex-end' }}
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim() && !isOff) void make();
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <Field label={ACCESS_KEY_WORDS.isFor}>
                <input className="gv-input" value={name} onChange={(event) => setName(event.target.value)} />
              </Field>
            </span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !name.trim()}>Make a key</button>
          </form>
          {made && isThere(made.key) && (
            <>
              <div style={SMALL}>{ACCESS_KEY_WORDS.shownOnce}</div>
              <OneTimeSecret text={made.text} onHide={() => setMade(undefined)} onNotify={onNotify} />
            </>
          )}
          {made && !isThere(made.key) && <div role="status" style={SMALL}>{ACCESS_KEY_WORDS.shownEnded}</div>}
          <LoadStatusLine reading={reading} what="The keys" onLoad={() => readKeys({ isByPerson: true })} />
          {isUpToDate(reading) && keys.length === 0 && <div className="gv-muted" style={SMALL}>There are none.</div>}
          {keys.map((key) => (
            <div key={key.id} className="gv-row-between" data-row={key.id} style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {key.surface} <span className="gv-muted">{sinceDay(key.createdAt)}</span>
              </span>
              <span className="gv-row" style={{ flexShrink: 0 }}>
                <button type="button" className="gv-btn" disabled={isOff} onClick={() => setAsking({ id: key.id, isReplacing: true })}>New key</button>
                <button type="button" className="gv-btn" disabled={isOff} onClick={() => setAsking({ id: key.id, isReplacing: false })}>End it</button>
              </span>
            </div>
          ))}
        </>
      )}
      <ConfirmDialog
        open={asked !== undefined}
        title={asking?.isReplacing ? 'Make a New Key?' : 'End This Key?'}
        message={asked && asking ? aboutEndingAccessKey(asked, asking.isReplacing) : ''}
        confirmLabel={asking?.isReplacing ? 'New Key' : 'End It'}
        danger
        onCancel={() => setAsking(undefined)}
        onConfirm={() => {
          setAsking(undefined);
          if (asked) void (asking?.isReplacing ? replace(asked) : end(asked));
        }}
      />
    </div>
  );
}
