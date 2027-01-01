/** The devices Home Assistant knows, by their rooms, with a switch at each that is only on or off. */
import { useEffect, useMemo, useState } from 'react';
import { foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import {
  connectHome, HOME_ACTION_HELP, HOME_DETAILS_HELP, HOME_STAYS_HELP, HOME_TOKEN_HELP, homeAccessProblem, homeActionProblem, homeDevices, homeHeading, loadHomeRooms, loadHomeStates,
  nextHomeReading, NO_HOME_ACCESS, NO_HOME_ACTION, runHomeAction, switchHomeDevice, whyNotDone, withNewStates,
  type GoodVibesClient, type HomeAccess, type HomeDevice, type HomeRooms, type HomeStates,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useModuleOff, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';

const UNREAD: HomeStates = { states: [], isConfigured: true };
const NO_ROOMS: HomeRooms = {};
const SMALL = { fontSize: 12 } as const;

const Problem = ({ text }: { readonly text: string | undefined }) => (text ? <div className="gv-muted" style={SMALL} role="status">{text}.</div> : null);

function DeviceRow({ device, isBusy, onSwitch }: {
  readonly device: HomeDevice;
  readonly isBusy: boolean;
  readonly onSwitch: (isOn: boolean) => void;
}) {
  return (
    <div className="gv-row-between" style={{ ...SMALL, gap: 8, padding: '4px 0' }}>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }} title={device.id}>{device.name}</span>
      {device.isOn === undefined ? (
        <span className="gv-pill gv-truncate" style={{ display: 'inline-block', maxWidth: '50%' }} title={device.standing}>{device.standing}</span>
      ) : (
        <button
          type="button"
          role="switch"
          aria-checked={device.isOn}
          aria-label={device.name}
          className="gv-switch"
          style={{ flexShrink: 0 }}
          disabled={isBusy}
          onClick={() => onSwitch(!device.isOn)}
        >
          <span className="gv-switch-thumb" />
        </button>
      )}
    </div>
  );
}

export function HomePage({ client, isConnected, onNotify, onModuleOff }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
  readonly onModuleOff: () => void;
}) {
  const [{ states, isConfigured }, setHome] = useState(UNREAD);
  const [rooms, setRooms] = useState(NO_ROOMS);
  const [query, setQuery] = useState('');
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const [switching, setSwitching] = useState<ReadonlySet<string>>(new Set());
  const [isChangingAccess, setChangingAccess] = useState(false);
  const [access, setAccess] = useState<HomeAccess>(NO_HOME_ACCESS);
  const [action, setAction] = usePlaceState('typed.home.action', NO_HOME_ACTION);
  const [isWorking, setWorking] = useState(false);
  const { readings, load } = useReadings(client);
  const { run } = useClientCalls(client, onNotify, () => {
    setHome(UNREAD);
    setRooms(NO_ROOMS);
    setSwitching(new Set());
    setChangingAccess(false);
    setAccess(NO_HOME_ACCESS);
    setWorking(false);
  });

  const readDevices = (why?: WhyRead): Promise<void> => load('devices', async (from, isNewest) => {
    const now = await loadHomeStates(from);
    if (!isNewest()) return false;
    setHome(now);
    return true;
  }, why);
  const readRooms = (why?: WhyRead): Promise<void> => load('rooms', async (from, isNewest) => {
    const now = await loadHomeRooms(from);
    if (!isNewest()) return false;
    setRooms(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, undefined, (why) => {
    void readDevices(why);
    void readRooms(why);
  });
  useModuleOff(readings['devices'], onModuleOff);

  // Home Assistant tells nobody when a device changes, so the devices are read again while they are looked at.
  useEffect(() => {
    if (!isConnected || !isConfigured) return;
    let isEnded = false;
    let timer: ReturnType<typeof setTimeout>;
    const readAfter = (ms: number): void => {
      timer = setTimeout(async () => {
        const begun = performance.now();
        if (document.visibilityState === 'visible') await readDevices();
        if (!isEnded) readAfter(nextHomeReading(performance.now() - begun));
      }, ms);
    };
    readAfter(nextHomeReading(0));
    return () => {
      isEnded = true;
      clearTimeout(timer);
    };
  }, [client, isConnected, isConfigured]);

  const devices = useMemo(() => homeDevices(states, rooms), [states, rooms]);
  const found = useMemo(() => {
    const terms = foldedSearchTerms(query);
    return terms.length > 0 ? devices.filter(({ searchText }) => holdsEveryTerm(searchText, terms)) : devices;
  }, [devices, query]);

  const switchTo = async (device: HomeDevice, isOn: boolean): Promise<void> => {
    setSwitching((all) => new Set(all).add(device.id));
    await run((c) => switchHomeDevice(c, device, isOn), async (newer) => {
      setHome((now) => ({ ...now, states: withNewStates(now.states, newer) }));
      await readDevices({ isByPerson: true, isChanged: true });
    });
    setSwitching((all) => new Set([...all].filter((id) => id !== device.id)));
  };

  const doOnce = async (work: () => Promise<unknown>): Promise<void> => {
    setWorking(true);
    await work();
    setWorking(false);
  };
  const connect = (): Promise<void> => doOnce(() => run((c) => connectHome(c, access), async () => {
    setAccess(NO_HOME_ACCESS);
    setChangingAccess(false);
    setHome(UNREAD);
    setRooms(NO_ROOMS);
    await Promise.all([readDevices({ isByPerson: true, isChanged: true }), readRooms({ isByPerson: true, isChanged: true })]);
    onNotify('Saved', 'success');
  }));
  const act = (): Promise<void> => doOnce(() => run((c) => runHomeAction(c, action), async () => {
    await readDevices({ isByPerson: true, isChanged: true });
    onNotify(`Done: ${action.action.trim()}`, 'success');
  }));

  const accessProblem = homeAccessProblem(access, isConfigured);
  const actionProblem = homeActionProblem(action);
  const isAccessShown = !isConfigured || isChangingAccess;
  const roomsProblem = readings['rooms']?.problem;
  return (
    <div className="gv-dest-grid">
      <div className="gv-card">
        <strong>Devices</strong>
        <LoadStatusLine reading={readings['devices']} what="The devices" onLoad={() => void readDevices({ isByPerson: true })} />
        {!isConfigured && <div className="gv-muted" style={SMALL}>GoodVibes doesn't know yet where Home Assistant is.</div>}
        {isConfigured && isUpToDate(readings['devices']) && states.length === 0 && <div className="gv-muted" style={SMALL}>Home Assistant knows no devices.</div>}
        {isConfigured && states.length > 0 && roomsProblem && <Problem text={whyNotDone('Shown without their rooms', roomsProblem).replace(/\.$/, '')} />}
        {states.length > 0 && (
          <input
            className="gv-input"
            type="search"
            placeholder="Search devices and rooms"
            aria-label="Search devices and rooms"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setDrawn(LIST_PAGE_ROWS);
            }}
          />
        )}
        {states.length > 0 && found.length === 0 && <div className="gv-muted" style={SMALL}>No device found.</div>}
        <div className="gv-long-list">
          {found.slice(0, drawn).map((device, i) => {
            const heading = homeHeading(device, found[i - 1], rooms);
            return (
              <div key={device.id} data-row={device.id}>
                {heading !== undefined && <div className="gv-section-label">{heading}</div>}
                <DeviceRow device={device} isBusy={switching.has(device.id)} onSwitch={(isOn) => void switchTo(device, isOn)} />
              </div>
            );
          })}
          <LoadMore shown={drawn} hasMore={drawn < found.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
        </div>
      </div>

      <div className="gv-card">
        <strong>{isConfigured ? 'Something Else' : 'Connect Home Assistant'}</strong>
        {isConfigured && (
          <>
            <div className="gv-muted" style={SMALL}>{HOME_ACTION_HELP}</div>
            <input
              className="gv-input" placeholder="Action, such as scene.turn_on" aria-label="Action" autoCapitalize="off" spellCheck={false}
              value={action.action} onChange={(e) => setAction({ ...action, action: e.target.value })}
            />
            <input
              className="gv-input" placeholder="Device, such as scene.evening" aria-label="Device of the action" autoCapitalize="off" spellCheck={false}
              value={action.device} onChange={(e) => setAction({ ...action, device: e.target.value })}
            />
            <textarea
              className="gv-input" rows={3} placeholder={`Details, if it needs any. ${HOME_DETAILS_HELP}`} aria-label="Details of the action" autoCapitalize="off" spellCheck={false}
              value={action.details ?? ''} onChange={(e) => setAction({ ...action, details: e.target.value })}
            />
            <Problem text={action.action.trim() ? actionProblem : undefined} />
            <button type="button" className="gv-btn gv-btn-accent" disabled={isWorking || actionProblem !== undefined} onClick={() => void act()}>Run Action</button>
            <button type="button" className="gv-btn" aria-expanded={isChangingAccess} onClick={() => setChangingAccess(!isChangingAccess)}>Change Address or Token</button>
          </>
        )}
        {isAccessShown && (
          <>
            <input
              className="gv-input" type="url" placeholder="http://homeassistant.local:8123" aria-label="Address of Home Assistant"
              value={access.address} onChange={(e) => setAccess({ ...access, address: e.target.value })}
            />
            <SecretInput
              className="gv-input" autoComplete="off" placeholder="Access token" aria-label="Access token of Home Assistant"
              value={access.token} onText={(token) => setAccess({ ...access, token })}
            />
            <div className="gv-muted" style={SMALL}>{isConfigured ? `${HOME_STAYS_HELP} ` : ''}{HOME_TOKEN_HELP}</div>
            <Problem text={access.address.trim() ? accessProblem : undefined} />
            <button type="button" className="gv-btn gv-btn-accent" disabled={isWorking || accessProblem !== undefined} onClick={() => void connect()}>Connect</button>
          </>
        )}
      </div>
    </div>
  );
}
