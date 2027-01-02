import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { keepOneOfEachCopy } from './copies-from-files.ts';
import { CalendarStore, icsEventId } from './index.ts';

test('of the copies 4.7.1 made of an event in a file only those that say the same are joined, and no other event goes', () => {
  const db = new Database(':memory:');
  const store = new CalendarStore(db);
  const at = { startIso: '2041-01-07T10:00:00Z', endIso: '2041-01-07T11:00:00Z' };
  const fromFile = (calendarId: string, uid: string, more: object = {}): string => {
    const id = icsEventId(calendarId, uid);
    store.upsert({ id, calendarId, remoteUid: uid, title: uid, ...at, ...more });
    return id;
  };
  const changedDate = (calendarId: string, uid: string, title: string): void => {
    store.upsert({ id: `${icsEventId(calendarId, uid)}@2241165600000`, calendarId, remoteUid: uid, title, ...at, recurrenceId: '2041-01-07T10:00:00Z' });
  };

  const alike = [fromFile('imported', 'alike'), fromFile('Work', 'alike')];
  const edited = [fromFile('imported', 'edited'), fromFile('Work', 'edited', { title: 'With a new title' })];
  const weekly = { rrule: 'FREQ=WEEKLY;COUNT=3' };
  const moved = [fromFile('imported', 'moved', weekly), fromFile('Work', 'moved', weekly)];
  changedDate('imported', 'moved', 'Moved');
  const series = [fromFile('imported', 'series', weekly), fromFile('Work', 'series', weekly)];
  changedDate('imported', 'series', 'Moved');
  changedDate('Work', 'series', 'Moved');
  const mine = store.upsert({ title: 'Mine', ...at }).id;
  const mineBack = fromFile('imported', `${mine}@goodvibes.local`, { title: 'Mine' });
  const alone = fromFile('imported', 'gone@goodvibes.local');
  // One that an account has is no copy of the one from a file.
  const inAccount = store.upsert({ id: 'of-account', calendarId: 'caldav', accountId: 'a', remoteUid: 'alike', title: 'alike', ...at }).id;

  keepOneOfEachCopy(db);

  const isHere = (id: string): boolean => store.get(id) !== null;
  expect(alike.map(isHere)).toEqual([false, true]);
  expect(edited.map(isHere)).toEqual([true, true]);
  expect(moved.map(isHere)).toEqual([true, true]);
  expect(series.map(isHere)).toEqual([false, true]);
  expect(series.map((id) => isHere(`${id}@2241165600000`))).toEqual([false, true]);
  expect([mine, mineBack, alone, inAccount].map(isHere)).toEqual([true, false, true, true]);
  db.close();
});
