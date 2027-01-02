/** Where the events of the calendar come from beside those written here: connected calendars, feeds, and calendar files. */
import { Fragment, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import {
  CALENDAR_PROVIDERS, calendarAccountAgain, calendarAccountProblem, calendarSyncText, connectCalendar, EMPTY_CALENDAR_ACCOUNT, importIcs,
  oneCalendarText, passwordHelp, REMOVING_CALENDAR, syncCalendar, syncedText, syncFeed, turnCalendar, type AccountCalendar, type CalendarAccount, type CalendarAccountDraft,
  type CalendarFeed, type Calendars, type CalendarSyncState, type CalendarWithoutAccount, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { Asker } from '../lib/sequential-passkey.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { countOf } from '../lib/use-readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ChangeButton, ConnectedAccountRow, toFormOf } from './ConnectedAccountRow.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { SecretInput } from './SecretInput.tsx';
import { TokenFields } from './TokenFields.tsx';

const PROVIDERS = Object.entries(CALENDAR_PROVIDERS) as ReadonlyArray<[CalendarAccount['provider'], string]>;

/** What is typed in here and not sent yet. */
export interface TypedCalendarSource {
  readonly account: CalendarAccountDraft;
  readonly feed: { readonly label: string; readonly url: string };
  /** The text of a calendar file, and the calendar its events go to. */
  readonly file: string;
  readonly calendarId: string;
}

const NOTHING_TYPED: TypedCalendarSource = { account: EMPTY_CALENDAR_ACCOUNT, feed: { label: '', url: '' }, file: '', calendarId: '' };

/** What of it is kept while another page is shown: no password, token, or address or text of a calendar. */
export const withoutSecrets = (typed: TypedCalendarSource | undefined): TypedCalendarSource | undefined => typed && {
  ...typed,
  account: { ...typed.account, password: '', tokens: { ...typed.account.tokens, refreshToken: '', clientSecret: '', accessToken: '' } },
  feed: { ...typed.feed, url: '' },
  file: '',
};

const standing = (calendar: CalendarSyncState): { readonly state: string; readonly isProblem: boolean } =>
  ({ state: calendarSyncText(calendar), isProblem: calendar.problem !== undefined });

/** The calendars of an account, each with a switch for its events. */
function AccountCalendars({ account, name, onTurn }: {
  readonly account: CalendarAccount | CalendarWithoutAccount;
  readonly name: string;
  readonly onTurn: (calendar: AccountCalendar, isOn: boolean) => void;
}) {
  return (
    <div role="group" aria-label={`Calendars of ${name}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12, fontSize: 12 }}>
      {account.calendars.map((calendar) => {
        const text = oneCalendarText(calendar, account);
        return (
          <div key={`${calendar.id}\0${calendar.address}`} className="gv-row-between">
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {calendar.name}
              {text && <div className={calendar.problem === undefined ? 'gv-muted' : 'gv-text-danger'} style={{ fontSize: 11 }}>{text}</div>}
            </div>
            <Switch label={`${calendar.name}, of ${name}`} isOn={calendar.isOn} onChange={(isOn) => onTurn(calendar, isOn)} />
          </div>
        );
      })}
    </div>
  );
}

export function CalendarSources({ client, changes, accounts, withoutAccount, feeds, unsaved, onNotify }: Calendars & {
  readonly client: GoodVibesClient | null;
  /** Gives the client for changes, whose answers bring what the page shows after them. */
  readonly changes: RefObject<(from: Asker) => Asker>;
  /** Keeps what is typed while this is not shown. */
  readonly unsaved: RefObject<TypedCalendarSource | undefined>;
  readonly onNotify: Notify;
}) {
  const [typed, setTypedState] = useState(unsaved.current ?? NOTHING_TYPED);
  const [toRemove, setToRemove] = useState<CalendarFeed>();
  const [toDisconnect, setToDisconnect] = useState<CalendarAccount>();
  const [isAddingFeed, setIsAddingFeed] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const typedRef = useRef(typed);
  const setTyped = (part: Partial<TypedCalendarSource>): void => {
    typedRef.current = { ...typedRef.current, ...part };
    unsaved.current = typedRef.current;
    setTypedState(typedRef.current);
  };
  const { run: runCall } = useClientCalls(client, onNotify, () => {
    setTyped(NOTHING_TYPED);
    setToRemove(undefined);
    setToDisconnect(undefined);
  });
  /** All that is asked for here changes the calendar. */
  const run = <T,>(ask: (from: Asker) => Promise<T>, use?: (answer: T) => void): Promise<boolean> => runCall((c) => ask(changes.current(c)), use);
  const { account, feed, file, calendarId } = typed;
  const setAccount = (next: CalendarAccountDraft): void => setTyped({ account: next });
  const setFeed = (next: TypedCalendarSource['feed']): void => setTyped({ feed: next });
  const isCalDav = account.provider === 'caldav';
  const accountProblem = calendarAccountProblem(account, accounts);
  /** It is one that is connected already. */
  const isChange = account.id !== undefined;

  const done = (text: string): void => onNotify(text, 'success');
  const nameOf = (account: CalendarAccount | CalendarWithoutAccount): string => ('label' in account ? account.label : CALENDAR_PROVIDERS[account.provider]);
  const sync = (calendar: CalendarAccount | CalendarWithoutAccount): void => {
    void run((c) => syncCalendar(c, calendar), (events) => done(syncedText(nameOf(calendar), events)));
  };
  const calendarsOf = (from: CalendarAccount | CalendarWithoutAccount): ReactNode => from.calendars.length > 0 && (
    <AccountCalendars account={from} name={nameOf(from)} onTurn={(calendar, isOn) => void run((c) => turnCalendar(c, from, calendar, isOn))} />
  );
  const importFile = (text: string): void => {
    const emptied = emptiedSince();
    void run((c) => importIcs(c, text.trim(), calendarId.trim() || undefined), ({ said, isPartly }) => {
      const now = typedRef.current;
      setTyped({ file: emptied(text)(now.file), calendarId: emptied(calendarId)(now.calendarId) });
      onNotify(said, isPartly ? 'info' : 'success');
    });
  };

  return (
    <>
      <div className="gv-section-label">Connected Calendars{countOf(accounts.length + withoutAccount.length)}</div>
      <div ref={formRef} style={{ display: 'contents' }}>
        {isChange ? <strong style={{ fontSize: 12 }}>{account.label}, {account.user}</strong> : (
          <>
            <Field label="Name of the calendar">
              <input
                className="gv-input"
                placeholder="Such as Work"
                value={account.label}
                onChange={(e) => setAccount({ ...account, label: e.target.value })}
              />
            </Field>
            <Field label="Kind of calendar">
              <select
                className="gv-input"
                value={account.provider}
                onChange={(e) => setAccount({ ...account, provider: PROVIDERS.find(([id]) => id === e.target.value)?.[0] ?? account.provider })}
              >
                {PROVIDERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </Field>
            <Field label="Email address or user name there">
              <input
                {...AS_TYPED}
                className="gv-input"
                placeholder="me@example.com"
                value={account.user}
                onChange={(e) => setAccount({ ...account, user: e.target.value })}
              />
            </Field>
          </>
        )}
        {isCalDav ? (
          <>
            <Field label="Address of the CalDAV server">
              <input
                {...AS_TYPED}
                className="gv-input"
                placeholder="https://dav.example.com"
                value={account.url}
                onChange={(e) => setAccount({ ...account, url: e.target.value })}
              />
            </Field>
            <Field label="Password" help={passwordHelp(isChange)}>
              <SecretInput
                className="gv-input"
                autoComplete="new-password"
                value={account.password}
                onText={(password) => setAccount({ ...account, password })}
              />
            </Field>
          </>
        ) : <TokenFields provider={account.provider} tokens={account.tokens} onChange={(tokens) => setAccount({ ...account, tokens })} />}
      </div>
      {accountProblem && account.label.trim() && <div className="gv-muted" style={{ fontSize: 12 }} role="status">{accountProblem}.</div>}
      <button
        type="button"
        className="gv-btn"
        disabled={accountProblem !== undefined}
        onClick={() => void run((c) => connectCalendar(c, account), () => {
          if (typedRef.current.account === account) setAccount(EMPTY_CALENDAR_ACCOUNT);
          done(`${isChange ? 'Saved' : 'Connected'} ${account.label.trim()}`);
        })}
      >
        {isChange ? 'Save' : 'Connect Calendar'}
      </button>
      {isChange && <button type="button" className="gv-btn" onClick={() => setAccount(EMPTY_CALENDAR_ACCOUNT)}>Cancel</button>}
      {accounts.map((acc) => (
        <Fragment key={acc.id}>
          <ConnectedAccountRow name={acc.label} detail={`${CALENDAR_PROVIDERS[acc.provider]} · ${acc.emailOrUser}`} {...standing(acc)}>
            <ChangeButton
              name={acc.label}
              hasServer={acc.provider === 'caldav'}
              onClick={() => {
                setAccount(calendarAccountAgain(acc));
                toFormOf(formRef.current, acc.provider !== 'caldav');
              }}
            />
            <button type="button" className="gv-btn" aria-label={`Sync ${acc.label}`} onClick={() => sync(acc)}>Sync</button>
            <button type="button" className="gv-icon-btn" title="Remove" aria-label={`Remove ${acc.label}`} onClick={() => setToDisconnect(acc)}>
              <Trash2 size={12} />
            </button>
          </ConnectedAccountRow>
          {calendarsOf(acc)}
        </Fragment>
      ))}
      {withoutAccount.map((from) => (
        <Fragment key={from.provider}>
          <ConnectedAccountRow name={nameOf(from)} detail="set up in the settings" {...standing(from)}>
            <button type="button" className="gv-btn" aria-label={`Sync ${nameOf(from)}`} onClick={() => sync(from)}>Sync</button>
          </ConnectedAccountRow>
          {calendarsOf(from)}
        </Fragment>
      ))}

      <div className="gv-section-label" data-testid="calendar-subscriptions-panel">Calendar Feeds{countOf(feeds.length)}</div>
      <Field label="Name of the feed">
        <input
          className="gv-input"
          placeholder="Such as Team Holidays"
          value={feed.label}
          onChange={(e) => setFeed({ ...feed, label: e.target.value })}
        />
      </Field>
      <Field label="Address of the feed" help="It begins with https:// or webcal://, in your own network also with http://, and is stored encrypted.">
        <input
          className="gv-input"
          type="url"
          placeholder="https://example.com/team.ics"
          value={feed.url}
          onChange={(e) => setFeed({ ...feed, url: e.target.value })}
        />
      </Field>
      <button
        type="button"
        className="gv-btn"
        disabled={isAddingFeed || !feed.label.trim() || !feed.url.trim()}
        onClick={() => {
          setIsAddingFeed(true);
          void run((c) => c.call('calendar.subscriptions.add', { label: feed.label.trim(), url: feed.url.trim() }), () => {
            if (typedRef.current.feed === feed) setFeed(NOTHING_TYPED.feed);
            done(`Following ${feed.label.trim()}`);
          }).finally(() => setIsAddingFeed(false));
        }}
      >
        Follow Feed
      </button>
      {feeds.map((followed) => (
        <ConnectedAccountRow key={followed.id} name={followed.label} detail={followed.maskedUrl} {...standing(followed)}>
          <button
            type="button"
            className="gv-btn"
            aria-label={`Sync ${followed.label}`}
            onClick={() => void run((c) => syncFeed(c, followed), (events) => done(syncedText(followed.label, events)))}
          >
            Sync
          </button>
          <button type="button" className="gv-icon-btn" title="Stop following" aria-label={`Stop following ${followed.label}`} onClick={() => setToRemove(followed)}>
            <Trash2 size={12} />
          </button>
        </ConnectedAccountRow>
      ))}

      <div className="gv-section-label" data-testid="calendar-import-ics-panel">Import a Calendar File</div>
      <input
        ref={fileRef}
        type="file"
        accept=".ics,text/calendar"
        hidden
        aria-label="Calendar file"
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          e.target.value = '';
          if (chosen) void chosen.text().then(importFile, (err: unknown) => onNotify(errMsg(err), 'error'));
        }}
      />
      <button type="button" className="gv-btn" onClick={() => fileRef.current?.click()}>Choose File</button>
      <Field label="Or paste the text of an .ics file">
        <textarea
          {...AS_TYPED}
          className="gv-input gv-mono"
          rows={3}
          placeholder="BEGIN:VCALENDAR…"
          value={file}
          onChange={(e) => setTyped({ file: e.target.value })}
        />
      </Field>
      <Field label="Calendar name (optional)" help="Shown at the events of this file, so that you can tell them from others.">
        <input
          className="gv-input"
          value={calendarId}
          onChange={(e) => setTyped({ calendarId: e.target.value })}
        />
      </Field>
      <button type="button" className="gv-btn" disabled={!file.trim()} onClick={() => importFile(file)}>Import Text</button>

      <ConfirmDialog
        open={toDisconnect !== undefined}
        title={`Remove "${toDisconnect?.label ?? ''}"?`}
        message={REMOVING_CALENDAR}
        confirmLabel="Remove"
        danger
        onCancel={() => setToDisconnect(undefined)}
        onConfirm={() => {
          if (!toDisconnect) return;
          setToDisconnect(undefined);
          void run((c) => c.call('calendar.accounts.remove', { id: toDisconnect.id }), () => {
            if (typedRef.current.account.id === toDisconnect.id) setAccount(EMPTY_CALENDAR_ACCOUNT);
            done(`Removed ${toDisconnect.label}`);
          });
        }}
      />
      <ConfirmDialog
        open={toRemove !== undefined}
        title="Stop Following?"
        message={`The events of "${toRemove?.label ?? ''}" go from your calendar here, and the address of the feed is deleted.`}
        confirmLabel="Stop Following"
        danger
        onCancel={() => setToRemove(undefined)}
        onConfirm={() => {
          if (!toRemove) return;
          setToRemove(undefined);
          void run((c) => c.call('calendar.subscriptions.remove', { id: toRemove.id }), () => done(`Stopped following ${toRemove.label}`));
        }}
      />
    </>
  );
}
