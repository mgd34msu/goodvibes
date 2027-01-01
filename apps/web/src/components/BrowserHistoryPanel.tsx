/** Makes entries of the knowledge from the history and the bookmarks of the browsers on the computer of the service. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface Profile { readonly id: string; readonly browser: string; readonly profile: string }
interface ReadIn {
  readonly ingestedDomains: number;
  readonly ingestedEntries: number;
  readonly notRead: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
}

export function BrowserHistoryPanel({ client, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [profiles, setProfiles] = useState<readonly Profile[]>([]);
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(new Set());
  const [isReading, setIsReading] = useState(false);
  const [notRead, setNotRead] = useState<ReadIn['notRead']>([]);
  const { run } = useClientCalls(client, onNotify, () => {
    setProfiles([]);
    setIsReading(false);
    setNotRead([]);
  });
  const { readings, read } = useReadings(client);
  const reading = readings['profiles'];
  const load = (why: WhyRead): Promise<void> => read<{ profiles: readonly Profile[] }>(
    'profiles', 'knowledge.browserHistory.discover', {}, (answer) => setProfiles(answer.profiles), why,
  );
  useReadingByItself(client, isConnected, undefined, (why) => void load(why));
  const wanted = profiles.filter(({ id }) => !leftOut.has(id)).map(({ id }) => id);

  const readIn = async (): Promise<void> => {
    setIsReading(true);
    setNotRead([]);
    await run((c) => c.call<ReadIn>('knowledge.browserHistory.ingest', { profileIds: wanted }), (answer) => {
      setNotRead(answer.notRead);
      onNotify(`Read ${answer.ingestedEntries} pages of ${answer.ingestedDomains} sites`, answer.notRead.length > 0 ? 'info' : 'success');
    });
    setIsReading(false);
  };

  return (
    <div className="gv-card">
      <strong>Browser History</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        Makes an entry for each site in the history and the bookmarks of the browsers on the computer GoodVibes runs on. The agent finds them when it needs them.
      </div>
      <LoadStatusLine reading={reading} what="The browsers" onLoad={() => void load({ isByPerson: true })} />
      {isUpToDate(reading) && profiles.length === 0 && <div className="gv-muted">There is no browser with a history on that computer.</div>}
      {profiles.map(({ id, browser, profile }) => (
        <label key={id} className="gv-row">
          <input
            type="checkbox"
            checked={!leftOut.has(id)}
            onChange={({ target }) => setLeftOut((before) => new Set(target.checked ? [...before].filter((one) => one !== id) : [...before, id]))}
          />
          {browser}, {profile}
        </label>
      ))}
      {profiles.length > 0 && (
        <button type="button" className="gv-btn gv-btn-accent" disabled={isReading || wanted.length === 0} onClick={() => void readIn()}>
          {isReading ? 'Reading…' : 'Read It In'}
        </button>
      )}
      {notRead.map(({ path, reason }) => <div key={path} style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{path} could not be read: {reason}</div>)}
    </div>
  );
}
