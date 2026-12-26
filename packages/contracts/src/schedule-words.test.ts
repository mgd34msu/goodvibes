import { expect, test } from 'bun:test';
import { EMPTY_SCHEDULE, newScheduleOf, scheduleTimeText } from './schedules.ts';

test('a cron line is told in words only when they say when it runs', () => {
  const nine = new Date(2000, 0, 1, 9, 0).toLocaleTimeString(undefined, { timeStyle: 'short' });
  const told: Readonly<Record<string, string>> = {
    '0 9 * * *': `every day at ${nine}`,
    '0 9 * * 1-5': `Monday to Friday at ${nine}`,
    '0 9 * * SAT,SUN': `Saturday and Sunday at ${nine}`,
    // Sunday is 0 and 7
    '0 9 * * 0': `every Sunday at ${nine}`,
    '0 9 * * 5-7': `Friday to Sunday at ${nine}`,
    '0 9 1,15 * *': `every month on day 1 and 15 at ${nine}`,
    '*/15 * * * *': 'every 15 minutes',
    '5 * * * *': 'every hour, at minute 5',
    // Begins anew with every hour or day, so the time between two runs isn't always the same
    '*/7 * * * *': '*/7 * * * *',
    '0 */5 * * *': '0 */5 * * *',
    // On day 1 and on every Monday
    '0 9 1 * 1': '0 9 1 * 1',
    '0 9 1 6 *': '0 9 1 6 *',
    '99 9 * * *': '99 9 * * *',
    '0 9 * * 5-1': '0 9 * * 5-1',
  };
  expect(Object.fromEntries(Object.keys(told).map((cron) => [cron, scheduleTimeText({ cron })]))).toEqual(told);
});

test('the days and the time of the form become the cron line for them', () => {
  const cronOf = (days: readonly number[], dayTime: string) =>
    newScheduleOf({ ...EMPTY_SCHEDULE, name: 'n', prompt: 'p', when: 'days', timeZone: 'Asia/Tokyo', days, dayTime }, 'America/New_York');
  expect(cronOf([0, 1, 2, 3, 4, 5, 6], '09:00').input).toMatchObject({ kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Tokyo' });
  expect(cronOf([5, 0, 1], '17:05').input).toMatchObject({ cron: '5 17 * * 0,1,5' });
  expect(cronOf([], '09:00').problem).toBe('Choose at least one day.');
  expect(cronOf([1], '24:00').problem).toBe('Write the time like 09:00.');
});
