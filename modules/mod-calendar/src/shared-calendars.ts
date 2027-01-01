/**
 * The connected calendars as the other machines of the group have them too: the accounts, which of their calendars are
 * wanted, and the feeds. The sign-ins and the addresses of the feeds go there with the other keys.
 */
import { entryOfKey, isThisComputer, type SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { CalendarAccountRecord } from './accounts.ts';
import type { CalendarStore } from './index.ts';
import type { SyncedCalendar } from './sync-tokens.ts';

const SharedAccountSchema = z.object({
  label: z.string(),
  provider: z.enum(['google-oauth', 'msgraph-oauth', 'caldav']),
  emailOrUser: z.string(),
  caldavUrl: z.string().optional(),
  tokenEndpoint: z.string().optional(),
  tenantId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  hasKey: z.boolean(),
});
const SharedFeedSchema = z.object({ label: z.string(), maskedUrl: z.string(), calendarId: z.string() });
const WantedSchema = z.object({ isOn: z.boolean() });
const CalendarIdSchema = z.tuple([z.string(), z.string(), z.string()]);

const isOnThisComputer = (address: string | undefined): boolean => {
  const url = address === undefined ? null : URL.parse(address);
  return url !== null && isThisComputer(url.hostname);
};

const idOf = ({ source, calendarId, address }: SyncedCalendar): string => JSON.stringify([source, calendarId, address]);

export function sharedCalendars(store: () => CalendarStore): readonly SharedList[] {
  const accountShared = ({ id, ...account }: CalendarAccountRecord): z.infer<typeof SharedAccountSchema> =>
    ({ ...account, hasKey: store().accounts.hasSignIn(id) });
  /** A calendar server that runs on this computer is not on the others. */
  const accounts = (): CalendarAccountRecord[] => store().accounts.listAccounts().filter(({ caldavUrl }) => !isOnThisComputer(caldavUrl));
  const isAccountOnlyHere = (id: string): boolean => isOnThisComputer(store().accounts.getAccount(id)?.caldavUrl);
  const isFeed = (id: string): boolean => store().accounts.listSubscriptions().some((feed) => feed.id === id);
  const feeds = (): Map<string, z.infer<typeof SharedFeedSchema>> => new Map(store().accounts.listSubscriptions()
    .filter(({ id }) => !isOnThisComputer(store().accounts.feedAddressOf(id)))
    .map(({ id, label, maskedUrl, calendarId }) => [id, { label, maskedUrl, calendarId }]));
  const wanted = (): Map<string, z.infer<typeof WantedSchema>> => new Map(accounts()
    .flatMap(({ id }) => store().calendars.of(id)).map((calendar) => [idOf(calendar), { isOn: calendar.isOn }]));
  return [
    {
      name: 'calendar-accounts',
      all: () => new Map(accounts().map((account) => [account.id, accountShared(account)])),
      get: (id) => {
        const account = store().accounts.getAccount(id);
        return account && !isOnThisComputer(account.caldavUrl) ? accountShared(account) : undefined;
      },
      put: (id, value) => {
        const { hasKey, createdAt, updatedAt, ...account } = SharedAccountSchema.parse(value);
        const { accounts: registry } = store();
        const connected = registry.sameAccount(account);
        if (connected && connected.id !== id) return 'declined';
        if (hasKey &&!registry.hasSignIn(id)) return 'later';
        registry.registerAccount({ ...account, id, times: { createdAt, updatedAt } });
        return 'put';
      },
      remove: async (id) => { await store().removeAccount(id); },
      isOnlyHere: isAccountOnlyHere,
      ofKey: entryOfKey('calendar.account.', (id) => store().accounts.getAccount(id) !== null),
    },
    {
      name: 'calendar-feeds',
      all: feeds,
      get: (id) => feeds().get(id),
      put: (id, value) => {
        const { accounts: registry } = store();
        const address = registry.feedAddressOf(id);
        if (address === undefined) return 'later';
        if (registry.listSubscriptions().some((feed) => feed.id !== id && registry.feedAddressOf(feed.id) === address)) return 'declined';
        registry.followToo({ id, ...SharedFeedSchema.parse(value) });
        return 'put';
      },
      remove: async (id) => { await store().removeSubscription(id); },
      isOnlyHere: (id) => isFeed(id) && isOnThisComputer(store().accounts.feedAddressOf(id)),
      ofKey: entryOfKey('calendar.subscription.', isFeed),
    },
    {
      name: 'wanted-calendars',
      all: wanted,
      get: (id) => wanted().get(id),
      put: async (id, value) => {
        const [source, calendarId, address] = CalendarIdSchema.parse(JSON.parse(id));
        const calendar = { source, calendarId, address };
        // Its account is not connected here yet, or the list of its calendars was not read.
        if (!store().calendars.get(calendar)) return 'later';
        await store().turnCalendar(calendar, WantedSchema.parse(value).isOn);
        return 'put';
      },
      // It went with its account, or the account doesn't have it any more.
      remove: () => {},
      isOnlyHere: (id) => isAccountOnlyHere(CalendarIdSchema.parse(JSON.parse(id))[0]),
    },
  ];
}
