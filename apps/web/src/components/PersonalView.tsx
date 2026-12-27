import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Calendar, CreditCard, Gift, Heart, Home, Mail, Trash2, User } from 'lucide-react';
import {
  loadCalendars,
  PurchaseList,
  purchaseActions,
  purchaseAmount,
  purchaseNote,
  purchaseStateText,
  waitsForUser,
  type Calendars,
  type ClientRuntimeState,
  type EventDraft,
  type GoodVibesClient,
  type PurchaseAnswer,
  type PurchasePage,
} from '@goodvibes/client-runtime';
import { isPurchaseWait, PURCHASE_WAIT } from '@goodvibes/contracts';
import { OwnChanges } from '../lib/own-changes.ts';
import { usePlaceState, useTypedRef } from '../lib/page-place.ts';
import { countOf, insteadOf, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, type Asker } from '../lib/step-up-rpc.ts';
import { emptiedSince, type Emptied } from '../lib/typed-text.ts';
import { CalendarEvents } from './CalendarEvents.tsx';
import { CalendarSources, withoutSecrets, type TypedCalendarSource } from './CalendarSources.tsx';
import { CardBudget } from './CardBudget.tsx';
import { CardCvvField } from './CardCvvField.tsx';
import { CardExpiryFields, formatExpiry, isCurrentExpiry, NO_EXPIRY } from './CardExpiryFields.tsx';
import { DatesPage, type TypedDates } from './DatesPage.tsx';
import { EventForm } from './EventForm.tsx';
import { Field } from './FormField.tsx';
import { HomePage } from './HomePage.tsx';
import { MailPage } from './MailPage.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SecretInput } from './SecretInput.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';
import { Tab } from './Tab.tsx';

type PersonalTab = 'mail' | 'calendar' | 'occasions' | 'checkins' | 'payments' | 'home' | 'profile';

/** What each part shows, as a sentence begins with it, and what it says when it is switched off. */
const PARTS: Readonly<Record<PersonalTab, { readonly moduleId: string; readonly what: string; readonly whenOff: string }>> = {
  mail: { moduleId: 'mod-email', what: 'The mails', whenOff: 'Mail is switched off.' },
  calendar: { moduleId: 'mod-calendar', what: 'The calendars', whenOff: 'The calendar is switched off.' },
  occasions: { moduleId: 'mod-occasions', what: 'The dates', whenOff: 'Dates, plans and gift ideas are switched off.' },
  checkins: { moduleId: 'mod-checkins', what: 'The check-ins', whenOff: 'Check-ins are switched off.' },
  payments: { moduleId: 'mod-payments', what: 'The cards and addresses', whenOff: 'Cards and purchases are switched off.' },
  home: { moduleId: 'mod-homeassistant', what: 'The devices', whenOff: 'Home Assistant is switched off.' },
  profile: { moduleId: 'mod-owner-profile', what: 'Your details', whenOff: 'Your profile is switched off.' },
};

const NOTE_ABOUT: Readonly<Record<string, string>> = {
  preferences: 'What you like',
  work: 'Work',
  routines: 'Habits',
  relationships: 'People',
  addresses: 'Addresses',
  general: 'Something else',
};

/** These read what they show themselves. */
const OWN_PAGES: ReadonlySet<PersonalTab> = new Set(['mail', 'occasions', 'home']);

const NO_CALENDARS: Calendars = { accounts: [], withoutAccount: [], feeds: [] };

interface Listed {
  readonly id: string;
}

/** A list with something new in it, which a reading in between may have brought already. */
const withFirst = <T extends Listed>(one: T) => (all: T[]): T[] => [one, ...all.filter(({ id }) => id !== one.id)];
const withLast = <T extends Listed>(one: T) => (all: T[]): T[] => [...all.filter(({ id }) => id !== one.id), one];
const without = (gone: string | null | undefined) => <T extends Listed>(all: T[]): T[] => all.filter(({ id }) => id !== gone);

/** For what is typed on a tab, which stays while another one is shown. */
const useTyped = (name: string, initial: string) => usePlaceState(`typed.personal.${name}`, initial);

export function PersonalView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  /** The machine this page belongs to, which what is typed into a mail is kept for. */
  readonly hostId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, hostId = 'default', onNotify } = props;
  const [tab, setTab] = usePlaceState<PersonalTab>('personal', 'calendar');
  const isOwnPage = OWN_PAGES.has(tab);
  /** The one of those pages that found its part of GoodVibes switched off. */
  const [pageOff, setPageOff] = useState<PersonalTab>();

  const own = useMemo(() => new OwnChanges(client), [client]);
  /** Gives the client for changes of the calendar. The calendar on this page sets it, for it knows which events it shows. */
  const calendarChangesRef = useRef((from: Asker): Asker => from);
  const [calendars, setCalendars] = useState(NO_CALENDARS);
  const unsavedSourceRef = useTypedRef<TypedCalendarSource>('calendar.source', withoutSecrets);
  const unsavedDatesRef = useTypedRef<TypedDates>('dates');
  const [checkins, setCheckins] = useState<Array<{ id: string; mood?: string; note: string; createdAt: number }>>([]);
  const [cards, setCards] = useState<Array<{ id: string; label: string; last4: string; expMonth: number; expYear: number; spendLimitUsd: number; hasStoredCard: boolean; hasSecurityCode: boolean }>>([]);
  // What stands on a card is never written down, also not while the page is loaded again
  const [payExpiry, setPayExpiry] = useState(NO_EXPIRY);
  const [cardVaultExpiry, setCardVaultExpiry] = useState(NO_EXPIRY);
  const [cardVaultProfileId, setCardVaultProfileId] = useState('');
  const [cardVaultNumber, setCardVaultNumber] = useState('');
  const [cardVaultHolder, setCardVaultHolder] = useState('');
  const [cardVaultCvv, setCardVaultCvv] = useState('');
  const [cardVaultPostal, setCardVaultPostal] = useState('');
  const [cardVaultStatus, setCardVaultStatus] = useState('');
  const [addresses, setAddresses] = useState<Array<{ id: string; label: string; recipient: string; street: string; city: string; region: string; postalCode: string; country: string }>>([]);
  const [standingRules, setStandingRules] = useState<Array<{ id: string; merchantPattern: string; maxAmountUsd: number; profileId: string }>>([]);
  const [, showPurchases] = useReducer((n: number) => n + 1, 0);
  /** What the purchases are read with, and why that did not go the last time. */
  const purchasesReadRef = useRef<{ readonly from?: Asker; failure?: unknown }>({});
  const purchaseList = useMemo(
    () => client && new PurchaseList((params) => {
      const now = purchasesReadRef.current;
      return (now.from ?? client).call<PurchasePage>('payments.windows.list', params).catch((err: unknown) => {
        now.failure = err;
        throw err;
      });
    }, showPurchases),
    [client],
  );
  const purchasesWaiting = purchaseList?.purchases?.filter(waitsForUser).length ?? 0;
  const [storedPurchaseWait, setStoredPurchaseWait] = useState('');
  /** What is typed over the stored one and not saved yet. */
  const [typedPurchaseWait, setTypedPurchaseWait] = usePlaceState<string | null>('typed.personal.purchaseWait', null);
  const purchaseWait = typedPurchaseWait ?? storedPurchaseWait;
  const [budgetView, setBudgetView] = usePlaceState<{ readonly profileId: string; readonly label: string } | null>('personal.budget', null);
  const [addrLabel, setAddrLabel] = useTyped('addrLabel', '');
  const [addrRecipient, setAddrRecipient] = useTyped('addrRecipient', '');
  const [addrStreet, setAddrStreet] = useTyped('addrStreet', '');
  const [addrCity, setAddrCity] = useTyped('addrCity', '');
  const [addrRegion, setAddrRegion] = useTyped('addrRegion', '');
  const [addrPostal, setAddrPostal] = useTyped('addrPostal', '');
  const [addrCountry, setAddrCountry] = useTyped('addrCountry', 'US');
  const [ruleMerchant, setRuleMerchant] = useTyped('ruleMerchant', '');
  const [ruleMaxAmt, setRuleMaxAmt] = useTyped('ruleMaxAmt', '50');
  const [ruleProfileId, setRuleProfileId] = useTyped('ruleProfileId', '');

  // Quick-add form states
  const unsavedEventRef = useTypedRef<EventDraft>('calendar.event');
  const [ciNote, setCiNote] = useTyped('ciNote', '');
  const [ciMood, setCiMood] = useTyped('ciMood', 'focused');
  const [ownerName, setOwnerName] = useTyped('ownerName', '');
  const [ownerEmail, setOwnerEmail] = useTyped('ownerEmail', '');
  const [ownerTz, setOwnerTz] = useTyped('ownerTz', '');
  /** The profile as stored, so that saving sends only what was changed in the fields. */
  const [storedOwner, setStoredOwner] = useState<{ displayName?: string; email?: string; timezone?: string }>({});
  const storedOwnerRef = useRef(storedOwner);
  storedOwnerRef.current = storedOwner;
  const [ownerNotes, setOwnerNotes] = useState<Array<{
    readonly id: string;
    readonly section: 'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general';
    readonly text: string;
    readonly disclosure: 'open' | 'closed';
    readonly provenance?: string | undefined;
    readonly createdAt: number;
  }>>([]);
  const [ownerNoteSection, setOwnerNoteSection] = usePlaceState<'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general'>('typed.personal.noteSection', 'preferences');
  const [ownerNoteText, setOwnerNoteText] = useTyped('noteText', '');
  const [ownerNoteDisclosure, setOwnerNoteDisclosure] = usePlaceState<'auto' | 'open' | 'closed'>('typed.personal.noteDisclosure', 'auto');
  const [payLabel, setPayLabel] = useTyped('payLabel', '');
  const [payBrand, setPayBrand] = useTyped('payBrand', 'Visa');
  const [payLast4, setPayLast4] = useState('');
  const [payLimit, setPayLimit] = useTyped('payLimit', '250');
  const [payCheckAmt, setPayCheckAmt] = useTyped('payCheckAmt', '25');
  const [payCheckResult, setPayCheckResult] = useState('');
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const payCheckGenRef = useRef(0);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<PersonalTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      payCheckGenRef.current += 1;
    };
  }, []);

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient) => Promise<T>,
    onSuccess?: (result: T, emptied: Emptied) => void | Promise<void>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    const emptied = emptiedSince();
    try {
      const res = await fn(reqClient);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res, emptied);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      const isFirst = !prevClientRef.current;
      prevClientRef.current = client;
      hostGenRef.current += 1;
      payCheckGenRef.current += 1;
      if (isFirst) return;
      setPageOff(undefined);
      setConfirmAction(null);
      setCalendars(NO_CALENDARS);
      unsavedSourceRef.current = undefined;
      unsavedDatesRef.current = undefined;
      setCheckins([]);
      setCards([]);
      setCardVaultProfileId('');
      setCardVaultExpiry(NO_EXPIRY);
      setCardVaultNumber('');
      setCardVaultHolder('');
      setCardVaultCvv('');
      setCardVaultPostal('');
      setCardVaultStatus('');
      setAddresses([]);
      setStandingRules([]);
      setStoredPurchaseWait('');
      setTypedPurchaseWait(null);
      setBudgetView(null);
      setRuleProfileId('');
      setOwnerName('');
      setOwnerEmail('');
      setOwnerTz('');
      setStoredOwner({});
      setOwnerNotes([]);
      setOwnerNoteText('');
      setPayCheckResult('');
    }
  }, [client]);

  /** Reads what a tab shows, and gives back what puts it there. */
  const readTab = async (from: Asker, targetTab: PersonalTab): Promise<() => void> => {
    if (targetTab === 'calendar') {
      // The events load beside this, a month at a time
      const loaded = await loadCalendars(from);
      return () => setCalendars(loaded);
    }
    if (targetTab === 'checkins') {
      const res = await from.call<{ checkins: typeof checkins }>('checkins.list', {});
      return () => setCheckins(res.checkins ?? []);
    }
    if (targetTab === 'payments') {
      const [profRes, addrRes, ruleRes, waitRes] = await Promise.all([
        from.call<{ profiles: typeof cards }>('payments.listProfiles', {}),
        from.call<{ addresses: typeof addresses }>('payments.addresses.list', {}).catch(insteadOf({ addresses: [] })),
        from.call<{ rules: typeof standingRules }>('payments.standing.list', {}).catch(insteadOf({ rules: [] })),
        from.call<{ value?: unknown }>('settings.get', { key: PURCHASE_WAIT.key }).catch(insteadOf(null)),
      ]);
      const profiles = profRes.profiles ?? [];
      return () => {
        setCards(profiles);
        setAddresses(addrRes.addresses ?? []);
        setStandingRules(ruleRes.rules ?? []);
        setStoredPurchaseWait(waitRes ? String(isPurchaseWait(waitRes.value) ? waitRes.value : PURCHASE_WAIT.default) : '');
        setRuleProfileId((prev) => (prev && profiles.some((p) => p.id === prev) ? prev : (profiles[0]?.id ?? '')));
      };
    }
    if (targetTab === 'profile') {
      const [res, notesRes] = await Promise.all([
        from.call<{ profile: { displayName?: string; email?: string; timezone?: string } | null }>('owner.get', {}),
        from.call<{ notes?: typeof ownerNotes }>('owner.notes.list', {}),
      ]);
      return () => {
        // A field with unsaved text in it keeps that text, for example when the connection comes back.
        const known = storedOwnerRef.current;
        const next = res.profile ?? {};
        setOwnerName((typed) => (typed.trim() === (known.displayName ?? '') ? (next.displayName ?? '') : typed));
        setOwnerEmail((typed) => (typed.trim() === (known.email ?? '') ? (next.email ?? '') : typed));
        setOwnerTz((typed) => (typed.trim() === (known.timezone ?? '') ? (next.timezone ?? '') : typed));
        setStoredOwner(next);
        setOwnerNotes(notesRes.notes ?? []);
      };
    }
    return () => {};
  };
  const { readings, load, note } = useReadings(client);
  const loadTab = async (expectedTab: PersonalTab = tab, why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => {
    if (activeClientRef.current !== client || activeTabRef.current !== expectedTab) return;
    await Promise.all([
      load(expectedTab, own.reading(expectedTab, why, async (from, isNewest) => {
        const show = await readTab(from, expectedTab);
        if (!isNewest()) return false;
        show();
        return true;
      }), why),
      // When another card or address is all there is, the purchases are the same
      expectedTab === 'payments' && (why.isByPerson || !why.isChanged) ? loadPurchases(why) : undefined,
    ]);
  };
  const loadPurchases = (why: WhyRead, read = () => purchaseList?.read()): Promise<void> => load('purchases', own.reading('purchases', why, async (from) => {
    const now: typeof purchasesReadRef.current = { from };
    purchasesReadRef.current = now;
    await read();
    if (now.failure !== undefined) throw now.failure;
  }), why);

  useEffect(() => {
    setConfirmAction(null);
    if (tab !== 'payments') {
      setCardVaultNumber('');
      setCardVaultCvv('');
    }
    payCheckGenRef.current += 1;
  }, [tab]);
  // It may have been switched on elsewhere, and the page finds out by itself.
  useEffect(() => {
    if (state.connection === 'connected') setPageOff(undefined);
  }, [tab, state.connection]);

  /** Another number whenever the agent, another app or a calendar that was read again changed what this tab shows. */
  const news = tab === 'calendar' ? state.calendarChanges
    : tab === 'checkins' || tab === 'payments' ? state.listChanges?.[tab]
      : tab === 'profile' ? state.listChanges?.owner : undefined;
  useReadingByItself(client, state.connection === 'connected', news, (why) => void loadTab(tab, why), tab);

  // The agent opened a purchase or went on with one, or it was decided somewhere else.
  useEffect(() => {
    if (tab === 'payments' && state.purchaseChanges !== undefined) void loadPurchases({ isChanged: true });
  }, [state.purchaseChanges]);

  const changeCard = (id: string, change: Partial<(typeof cards)[number]>): void => {
    setCards((all) => all.map((card) => (card.id === id ? { ...card, ...change } : card)));
  };

  /** Takes back one note about the person, or the last one. */
  const takeNoteBack = (which: { readonly noteId?: string }, said: (answer: { readonly undoneId?: string | null }) => string): void => {
    void runGuardedMutation(
      (c) => own.change(
        () => c.call<{ undoneId?: string | null }>('owner.undo', which),
        ({ undoneId }) => (undoneId ? { profile: 1 } : {}),
      ),
      (answer) => {
        setOwnerNotes(without(which.noteId ?? answer.undoneId));
        onNotify(said(answer), 'info');
      },
    );
  };

  const parsedPayLimit = payLimit.trim() ? Number(payLimit) : NaN;
  const payLimitValid = Number.isFinite(parsedPayLimit) && parsedPayLimit > 0;
  const parsedPayCheckAmt = payCheckAmt.trim() ? Number(payCheckAmt) : NaN;
  const payCheckAmtValid = Number.isFinite(parsedPayCheckAmt) && parsedPayCheckAmt > 0;
  const isTabOff = isOwnPage ? pageOff === tab : readings[tab]?.isOff === true;
  const shown = client && isTabOff ? undefined : tab;

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><User size={18} /> Personal</h2>
          <div className="gv-muted">Your calendar, mail, dates, check-ins, cards and purchases, the devices in your home, and what GoodVibes knows about you.</div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['calendar', 'Calendar', Calendar],
            ['mail', 'Mail', Mail],
            ['occasions', 'Dates', Gift],
            ['checkins', 'Check-ins', Heart],
            ['payments', 'Payments', CreditCard],
            ['home', 'Home Assistant', Home],
            ['profile', 'About You', User],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {client && isTabOff ? (
        <SwitchedOff
          key={tab}
          client={client}
          call={(method, params) => client.call(method, params)}
          moduleId={PARTS[tab].moduleId}
          onOn={() => (isOwnPage ? setPageOff(undefined) : void loadTab())}
          onError={notifyRpcErr}
        >
          {PARTS[tab].whenOff}
        </SwitchedOff>
      ) : (
        <>
          {!isOwnPage && <ReadingLine reading={readings[tab]} what={PARTS[tab].what} onLoad={() => void loadTab()} />}
          {tab === 'checkins' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>How Are You Today?</strong>
                <input className="gv-input" aria-label="Mood" placeholder="Mood, such as rested or tired" value={ciMood} onChange={(e) => setCiMood(e.target.value)} />
                <textarea className="gv-input" rows={3} aria-label="Note" placeholder="What today is about" value={ciNote} onChange={(e) => setCiNote(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ciNote.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => own.change(() => c.call<(typeof checkins)[number]>('checkins.record', {
                      ...(ciMood.trim() ? { mood: ciMood.trim() } : {}),
                      note: ciNote.trim(),
                    }), () => ({ checkins: 1 })),
                    (saved, emptied) => {
                      setCiNote(emptied(ciNote));
                      setCheckins(withFirst(saved));
                      onNotify('Saved the check-in', 'success');
                    },
                  )}
                >
                  Save Check-In
                </button>
              </div>
              <div className="gv-card">
                <strong>Recent Check-Ins{countOf(checkins.length)}</strong>
                {checkins.map((c) => (
                  <div key={c.id} className="gv-card">
                    <div className="gv-row-between">
                      <span className="gv-pill">{c.mood ?? 'note'}</span>
                      <div className="gv-row">
                        <span className="gv-muted" style={{ fontSize: 11 }}>{new Date(c.createdAt).toLocaleString()}</span>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label="Delete check-in"
                          onClick={() => setConfirmAction({
                            title: 'Delete Check-In?',
                            message: 'Permanently delete this check-in?',
                            confirmLabel: 'Delete',
                            danger: true,
                            run: () => runGuardedMutation(
                              (reqClient) => own.change(
                                () => reqClient.call<{ deleted?: boolean }>('checkins.delete', { id: c.id }),
                                ({ deleted }) => (deleted ? { checkins: 1 } : {}),
                              ),
                              () => setCheckins(without(c.id)),
                            ),
                          })}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                    <div>{c.note}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'payments' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Add a Card</strong>
                <p className="gv-muted" style={{ fontSize: 12 }}>First its name, last four digits, expiry date and spending limit. The full number and the CVV come after that.</p>
                <input className="gv-input" placeholder="Name, such as Household" value={payLabel} onChange={(e) => setPayLabel(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input" placeholder="Brand (Visa)" value={payBrand} onChange={(e) => setPayBrand(e.target.value)} />
                  <input className="gv-input" data-secret placeholder="Last 4 digits" maxLength={4} value={payLast4} onChange={(e) => setPayLast4(e.target.value.replace(/\D/g, '').slice(0, 4))} />
                </div>
                <CardExpiryFields cardName="the new card" value={payExpiry} onChange={setPayExpiry} />
                <Field label="Spending limit in dollars">
                  <input className="gv-input" type="number" min={1} value={payLimit} onChange={(e) => setPayLimit(e.target.value)} />
                </Field>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!payLabel.trim() || payLast4.length !== 4 || !isCurrentExpiry(payExpiry) || !payLimitValid}
                  onClick={() => {
                    if (!payLimitValid) {
                      onNotify('The spending limit has to be more than 0', 'error');
                      return;
                    }
                    void runGuardedMutation(
                      (c) => own.change(() => c.call<(typeof cards)[number]>('payments.registerProfile', {
                        label: payLabel.trim(),
                        brand: payBrand.trim() || 'Card',
                        last4: payLast4,
                        ...payExpiry,
                        spendLimitUsd: parsedPayLimit,
                      }), () => ({ payments: 1 })),
                      (added, emptied) => {
                        setPayLabel(emptied(payLabel));
                        setPayLast4(emptied(payLast4));
                        setPayExpiry((now) => (now === payExpiry ? NO_EXPIRY : now));
                        setCards(withFirst(added));
                        setRuleProfileId((prev) => prev || added.id);
                        onNotify('Added the card. Now store its number and CVV.', 'success');
                      },
                    );
                  }}
                >
                  Add Card
                </button>
                {cards.length > 0 && (
                  <>
                    <div className="gv-section-label">Card Number and CVV</div>
                    <p className="gv-muted" style={{ fontSize: 12 }}>Both are stored encrypted and go only into the payment page of a shop the agent buys from. The agent never sees them. Enter them on this machine: a paired phone or the relay isn't accepted.</p>
                    <select
                      className="gv-input"
                      aria-label="The card to store"
                      data-secret
                      value={cardVaultProfileId}
                      onChange={(e) => {
                        setCardVaultProfileId(e.target.value);
                        setCardVaultStatus('');
                        const card = cards.find((c) => c.id === e.target.value);
                        setCardVaultExpiry(card ? { expMonth: card.expMonth, expYear: card.expYear } : NO_EXPIRY);
                      }}
                    >
                      <option value="">Choose the card…</option>
                      {cards.map((c) => (
                        <option key={c.id} value={c.id}>{c.label} (•••• {c.last4})</option>
                      ))}
                    </select>
                    <input className="gv-input" data-secret placeholder="Name on the card" value={cardVaultHolder} onChange={(e) => setCardVaultHolder(e.target.value)} />
                    <SecretInput className="gv-input" autoComplete="off" placeholder="Card number" value={cardVaultNumber} onText={(text) => setCardVaultNumber(text.replace(/[^\d\s-]/g, ''))} />
                    <CardExpiryFields cardName="the card to store" value={cardVaultExpiry} onChange={setCardVaultExpiry} />
                    <div className="gv-row-wrap">
                      <SecretInput className="gv-input" style={{ flex: '1 1 80px', minWidth: 0 }} autoComplete="off" placeholder="CVV" maxLength={4} value={cardVaultCvv} onText={(text) => setCardVaultCvv(text.replace(/\D/g, '').slice(0, 4))} />
                      <input className="gv-input" style={{ flex: '1 1 190px', minWidth: 0 }} data-secret placeholder="Postal code (optional)" value={cardVaultPostal} onChange={(e) => setCardVaultPostal(e.target.value)} />
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>Most shops ask for the CVV. A card can be stored without it, and it can be added later.</div>
                    <div className="gv-row-wrap">
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!cardVaultProfileId || !cardVaultHolder.trim() || !isCurrentExpiry(cardVaultExpiry) || cardVaultNumber.replace(/\D/g, '').length < 12}
                        onClick={() => {
                          const targetCard = cards.find((c) => c.id === cardVaultProfileId);
                          if (!targetCard) return;
                          const num = cardVaultNumber;
                          const cvv = cardVaultCvv;
                          void runGuardedMutation(
                            (c) => own.change(() => c.call<{ hasStoredCard: boolean; hasSecurityCode: boolean }>('payments.card.set', {
                              profileId: targetCard.id,
                              number: num,
                              cardholderName: cardVaultHolder.trim(),
                              ...cardVaultExpiry,
                              ...(cardVaultPostal.trim() ? { postalCode: cardVaultPostal.trim() } : {}),
                              ...(cvv.trim() ? { securityCode: cvv.trim() } : {}),
                            }), () => ({ payments: 1 })),
                            ({ hasStoredCard, hasSecurityCode }, emptied) => {
                              setCardVaultNumber(emptied(num));
                              setCardVaultCvv(emptied(cvv));
                              setCardVaultHolder(emptied(cardVaultHolder));
                              setCardVaultPostal(emptied(cardVaultPostal));
                              setCardVaultStatus(`The number of ${targetCard.label} is stored`);
                              changeCard(targetCard.id, { ...cardVaultExpiry, hasStoredCard, hasSecurityCode });
                              onNotify(`Stored the number of ${targetCard.label}`, 'success');
                            },
                          );
                        }}
                      >
                        Store Number
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!cardVaultProfileId}
                        onClick={() => void runGuardedMutation(
                          (c) => c.call<{ hasStoredCard: boolean; hasSecurityCode: boolean; last4?: string }>('payments.card.status', { profileId: cardVaultProfileId }),
                          (res) => {
                            setCardVaultStatus(res.hasStoredCard
                              ? `The number is stored (•••• ${res.last4 ?? '****'}), ${res.hasSecurityCode ? 'with its CVV' : 'the CVV is missing'}`
                              : 'The number is not stored');
                          },
                        )}
                      >
                        Is It Stored?
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!cardVaultProfileId}
                        onClick={() => void runGuardedMutation(
                          (c) => own.change(
                            () => c.call<{ deleted?: boolean }>('payments.card.delete', { profileId: cardVaultProfileId }),
                            ({ deleted }) => (deleted ? { payments: 1 } : {}),
                          ),
                          () => {
                            setCardVaultStatus('The number and the CVV are deleted');
                            changeCard(cardVaultProfileId, { hasStoredCard: false, hasSecurityCode: false });
                            onNotify('Deleted the stored number and CVV', 'info');
                          },
                        )}
                      >
                        Delete Number and CVV
                      </button>
                    </div>
                    {cardVaultStatus && <div className="gv-muted" style={{ fontSize: 12 }}>{cardVaultStatus}</div>}
                  </>
                )}
              </div>
              <div className="gv-card gv-first-on-phone">
                <strong>Purchases{purchasesWaiting > 0 ? ` (${purchasesWaiting} waiting for you)` : ''}</strong>
                <ReadingLine reading={readings['purchases']} what="The purchases" onLoad={() => void loadPurchases({ isByPerson: true })} />
                {purchaseList?.purchases && (purchaseList.purchases.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>The agent has bought nothing yet.</div>
                ) : (
                  purchaseList.purchases.map((purchase) => {
                    const note = purchaseNote(purchase);
                    const actions = purchaseActions(purchase);
                    return (
                      <div key={purchase.id} className="gv-card" style={{ padding: 8, gap: 6, fontSize: 12 }}>
                        <div className="gv-row-between">
                          <span>
                            <strong>{purchase.merchantName}</strong> <span className="gv-muted">({purchase.merchantDomain})</span> · <strong>{purchaseAmount(purchase)}</strong>
                          </span>
                          <span className={`gv-pill ${waitsForUser(purchase) || purchase.unconfirmedPurchaseId ? 'gv-pill-warn' : ''}`}>{purchaseStateText(purchase)}</span>
                        </div>
                        <div className="gv-muted">{purchase.summary}</div>
                        {note && <div>{note}</div>}
                        {actions.length > 0 && (
                          <div className="gv-row-wrap" style={{ gap: 6 }}>
                            {actions.map(({ label, method, params, said, isMain, isDanger }) => (
                              <button
                                key={method}
                                type="button"
                                className={`gv-btn ${isMain ? 'gv-btn-accent' : isDanger ? 'gv-btn-danger' : ''}`}
                                aria-label={`${label}: the purchase at ${purchase.merchantName}`}
                                onClick={() => void runGuardedMutation(
                                  (c) => own.change(() => c.call<PurchaseAnswer>(method, params), () => ({ purchases: 1 })),
                                  (changed) => {
                                    setBudgetView(null);
                                    purchaseList.put(changed);
                                    onNotify(said, isMain ? 'success' : 'info');
                                  },
                                )}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })
                ))}
                {purchaseList?.hasOlder && (
                  <button type="button" className="gv-btn" onClick={() => void loadPurchases({ isByPerson: true }, () => purchaseList.readOlder())}>Show older</button>
                )}

                <div className="gv-section-label">Cards{countOf(cards.length)}</div>
                <div className="gv-row">
                  <input className="gv-input" type="number" min={1} style={{ width: 100 }} aria-label="Amount to check in dollars" value={payCheckAmt} onChange={(e) => setPayCheckAmt(e.target.value)} placeholder="USD" />
                  <span className="gv-muted" style={{ fontSize: 12 }}>dollars, to see whether a card's limit allows them</span>
                </div>
                {cards.some((c) => c.hasStoredCard && !c.hasSecurityCode) && (
                  <div className="gv-muted" style={{ fontSize: 12 }}>Most shops ask for the CVV. Enter it once; it is stored encrypted with the card.</div>
                )}
                {cards.map((c) => (
                  <div key={c.id} className="gv-row-between" style={{ flexWrap: 'wrap' }}>
                    <span>{c.label} · •••• {c.last4} · expires {formatExpiry(c)} <span className="gv-pill">limit ${c.spendLimitUsd}</span></span>
                    <div className="gv-row">
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!payCheckAmtValid}
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient || !payCheckAmtValid) return;
                          const reqHostGen = hostGenRef.current;
                          const reqGen = ++payCheckGenRef.current;
                          try {
                            const res = await reqClient.call<{ allowed: boolean; reason: string }>('payments.checkSpendCap', {
                              profileId: c.id,
                              amountUsd: parsedPayCheckAmt,
                            });
                            if (reqGen === payCheckGenRef.current && activeTabRef.current === 'payments' && isCurrentHost(reqClient, reqHostGen)) {
                              setPayCheckResult(`${c.label}: ${res.allowed ? 'allowed' : 'not allowed'}. ${res.reason}`);
                            }
                          } catch (err) {
                            if (reqGen === payCheckGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        }}
                      >
                        Check Limit
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => setBudgetView({ profileId: c.id, label: c.label })}
                      >
                        Budget
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Delete card ${c.label}`}
                        onClick={() => setConfirmAction({
                          title: 'Delete Card?',
                          message: `Permanently delete the card "${c.label}" (•••• ${c.last4})${c.hasStoredCard ? ', with its stored number and CVV' : ''}?`,
                          confirmLabel: 'Delete Card',
                          danger: true,
                          run: () => runGuardedMutation(
                            (reqClient) => own.change(
                              () => reqClient.call<PurchaseAnswer & { deleted?: boolean }>('payments.deleteProfile', { id: c.id }),
                              ({ deleted, purchases = [] }) => ({ ...(deleted ? { payments: 1 } : {}), ...(purchases.length > 0 ? { purchases: purchases.length } : {}) }),
                            ),
                            (changed) => {
                              payCheckGenRef.current += 1;
                              setBudgetView(null);
                              setPayCheckResult('');
                              setCards(without(c.id));
                              setStandingRules((all) => all.filter(({ profileId }) => profileId !== c.id));
                              setRuleProfileId((prev) => (prev === c.id ? cards.find(({ id }) => id !== c.id)?.id ?? '' : prev));
                              purchaseList?.put(changed);
                              onNotify(`Deleted the card ${c.label}`, 'info');
                            },
                          ),
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    {c.hasStoredCard && (
                      <CardCvvField
                        cardName={`${c.label} (•••• ${c.last4})`}
                        stored={c.hasSecurityCode}
                        onEnter={(securityCode, done) => void runGuardedMutation(
                          (reqClient) => own.change(
                            () => reqClient.call<{ hasSecurityCode: boolean }>('payments.card.setSecurityCode', { profileId: c.id, securityCode }),
                            () => ({ payments: 1 }),
                          ),
                          ({ hasSecurityCode }) => {
                            done();
                            setCardVaultStatus('');
                            changeCard(c.id, { hasSecurityCode });
                            onNotify(`Stored the CVV of ${c.label}`, 'success');
                          },
                        )}
                      />
                    )}
                  </div>
                ))}
                {payCheckResult &&<div className="gv-pill">{payCheckResult}</div>}
                {budgetView && (
                  <CardBudget
                    key={budgetView.profileId}
                    client={client}
                    changes={(state.purchaseChanges ?? 0) + (state.listChanges?.payments ?? 0)}
                    profileId={budgetView.profileId}
                    label={budgetView.label}
                    onClose={() => setBudgetView(null)}
                  />
                )}

                <form
                  className="gv-row-wrap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const minutes = Number(purchaseWait);
                    if (!isPurchaseWait(minutes)) return;
                    void runGuardedMutation(
                      (c) => c.call('settings.set', { key: PURCHASE_WAIT.key, value: minutes }),
                      async () => {
                        setStoredPurchaseWait(String(minutes));
                        setTypedPurchaseWait((now) => (now === typedPurchaseWait ? null : now));
                        onNotify(`At Max and YOLO the agent now waits ${minutes} min for your answer`, 'success');
                      },
                    );
                  }}
                >
                  <label htmlFor="purchase-wait" style={{ fontSize: 12 }}>Minutes Max and YOLO wait for your answer</label>
                  <input
                    id="purchase-wait"
                    className="gv-input"
                    type="number"
                    min={1}
                    max={PURCHASE_WAIT.max}
                    style={{ width: 80 }}
                    value={purchaseWait}
                    onChange={(e) => setTypedPurchaseWait(e.target.value)}
                  />
                  <button type="submit" className="gv-btn" disabled={!isPurchaseWait(Number(purchaseWait))}>Save</button>
                  <div className="gv-muted" style={{ fontSize: 12 }}>You're asked about every purchase. Without an answer, the agent buys by itself after this time at Max and YOLO, within the card's limit and your rule for the shop. At the other levels it buys only what you confirm.</div>
                </form>

                <div className="gv-section-label">Shipping Addresses{countOf(addresses.length)}</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                  <Field label="Name"><input className="gv-input" placeholder="Such as Home" value={addrLabel} onChange={(e) => setAddrLabel(e.target.value)} /></Field>
                  <Field label="Who receives it"><input className="gv-input" value={addrRecipient} onChange={(e) => setAddrRecipient(e.target.value)} /></Field>
                  <Field label="Street"><input className="gv-input" value={addrStreet} onChange={(e) => setAddrStreet(e.target.value)} /></Field>
                  <Field label="City"><input className="gv-input" value={addrCity} onChange={(e) => setAddrCity(e.target.value)} /></Field>
                  <Field label="State or region"><input className="gv-input" value={addrRegion} onChange={(e) => setAddrRegion(e.target.value)} /></Field>
                  <Field label="Postal code"><input className="gv-input" value={addrPostal} onChange={(e) => setAddrPostal(e.target.value)} /></Field>
                  <Field label="Country"><input className="gv-input" value={addrCountry} onChange={(e) => setAddrCountry(e.target.value)} /></Field>
                </div>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!addrLabel.trim() || !addrRecipient.trim() || !addrStreet.trim() || !addrCity.trim() || !addrRegion.trim() || !addrPostal.trim() || !addrCountry.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => own.change(() => c.call<(typeof addresses)[number]>('payments.addresses.add', {
                      label: addrLabel.trim(),
                      recipient: addrRecipient.trim(),
                      street: addrStreet.trim(),
                      city: addrCity.trim(),
                      region: addrRegion.trim(),
                      postalCode: addrPostal.trim(),
                      country: addrCountry.trim(),
                    }), () => ({ payments: 1 })),
                    (added, emptied) => {
                      setAddrLabel(emptied(addrLabel));
                      setAddrRecipient(emptied(addrRecipient));
                      setAddrStreet(emptied(addrStreet));
                      setAddrCity(emptied(addrCity));
                      setAddrRegion(emptied(addrRegion));
                      setAddrPostal(emptied(addrPostal));
                      setAddresses(withLast(added));
                      onNotify('Saved shipping address', 'success');
                    },
                  )}
                >
                  Add Shipping Address
                </button>
                {addresses.map((a) => (
                  <div key={a.id} className="gv-muted" style={{ fontSize: 12 }}>
                    <strong>{a.label}</strong>: {a.recipient}, {a.street}, {a.city} {a.region} {a.postalCode} {a.country}
                  </div>
                ))}

                <div className="gv-section-label">Limits for Shops{countOf(standingRules.length)}</div>
                <div className="gv-muted" style={{ fontSize: 12 }}>At Max and YOLO, a purchase above the amount at one of these shops is bought only if you confirm it. For other shops only the card's limit counts.</div>
                <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
                  <div style={{ flex: '1 1 250px', minWidth: 0 }}>
                    <Field label="Address of the shop"><input className="gv-input" placeholder="Such as shop.example.com" value={ruleMerchant} onChange={(e) => setRuleMerchant(e.target.value)} /></Field>
                  </div>
                  <Field label="Most in dollars"><input className="gv-input" type="number" min={1} style={{ width: 120 }} value={ruleMaxAmt} onChange={(e) => setRuleMaxAmt(e.target.value)} /></Field>
                  <select className="gv-select" aria-label="Card" value={ruleProfileId} onChange={(e) => setRuleProfileId(e.target.value)}>
                    <option value="">Choose the card…</option>
                    {cards.map((c) => <option key={c.id} value={c.id}>{c.label} (•••• {c.last4})</option>)}
                  </select>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!ruleMerchant.trim() || !ruleProfileId || !Number.isFinite(Number(ruleMaxAmt)) || Number(ruleMaxAmt) <= 0}
                    onClick={() => {
                      const maxAmountUsd = Number(ruleMaxAmt);
                      if (!Number.isFinite(maxAmountUsd) || maxAmountUsd <= 0) {
                        onNotify('The amount has to be more than 0', 'error');
                        return;
                      }
                      void runGuardedMutation(
                        (c) => own.change(() => c.call<(typeof standingRules)[number]>('payments.standing.add', {
                          merchantPattern: ruleMerchant.trim(),
                          maxAmountUsd,
                          profileId: ruleProfileId,
                        }), () => ({ payments: 1 })),
                        (added, emptied) => {
                          setRuleMerchant(emptied(ruleMerchant));
                          setStandingRules(withLast(added));
                          onNotify('Added the limit', 'success');
                        },
                      );
                    }}
                  >
                    Add Limit
                  </button>
                </div>
                {standingRules.map((r) => (
                  <div key={r.id} className="gv-muted" style={{ fontSize: 12 }}>
                    <code>{r.merchantPattern}</code>: up to ${r.maxAmountUsd.toFixed(2)}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'profile' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>You</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  The agent is told only your time zone. Your name and address are left out of chats you export and of the file you can save for support.
                </div>
                <input className="gv-input" placeholder="Name" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
                <input className="gv-input" placeholder="Email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} />
                <input className="gv-input" placeholder="Time zone, such as Europe/Berlin" value={ownerTz} onChange={(e) => setOwnerTz(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ownerName.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => own.change(() => c.call<typeof storedOwner>('owner.update', {
                      ...(ownerName.trim() !== (storedOwner.displayName ?? '') ? { displayName: ownerName.trim() } : {}),
                      ...(ownerEmail.trim() !== (storedOwner.email ?? '') ? { email: ownerEmail.trim() } : {}),
                      ...(ownerTz.trim() !== (storedOwner.timezone ?? '') ? { timezone: ownerTz.trim() } : {}),
                    }), () => ({ profile: 1 })),
                    (saved) => {
                      setStoredOwner(saved);
                      onNotify('Saved', 'success');
                    },
                  )}
                >
                  Save
                </button>
              </div>
              <div className="gv-card" data-testid="owner-notes-panel">
                <div className="gv-row-between">
                  <strong>Notes About You{countOf(ownerNotes.length)}</strong>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => takeNoteBack({}, ({ undoneId }) => (undoneId ? 'Took back the last change' : 'There is nothing to take back'))}
                  >
                    Undo Last Change
                  </button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8, fontSize: 12 }}>
                  <Field label="The note is about">
                    <select
                      className="gv-select"
                      aria-label="What the note is about"
                      value={ownerNoteSection}
                      onChange={(e) => setOwnerNoteSection(e.target.value as typeof ownerNoteSection)}
                    >
                      {Object.entries(NOTE_ABOUT).map(([id, about]) => <option key={id} value={id}>{about}</option>)}
                    </select>
                  </Field>
                  <Field label="Tell the agent">
                    <select
                      className="gv-select"
                      aria-label="Whether the agent is told"
                      disabled={ownerNoteSection === 'addresses'}
                      value={ownerNoteSection === 'addresses' ? 'closed' : ownerNoteDisclosure}
                      onChange={(e) => setOwnerNoteDisclosure(e.target.value as typeof ownerNoteDisclosure)}
                    >
                      <option value="auto">If it is about what you like</option>
                      <option value="open">Always</option>
                      <option value="closed">Never</option>
                    </select>
                  </Field>
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Note"
                    placeholder="Something about you"
                    value={ownerNoteText}
                    onChange={(e) => setOwnerNoteText(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!ownerNoteText.trim()}
                    onClick={() => void runGuardedMutation(
                      (c) => own.change(() => c.call<(typeof ownerNotes)[number]>('owner.notes.add', {
                        section: ownerNoteSection,
                        text: ownerNoteText.trim(),
                        ...(ownerNoteDisclosure !== 'auto' ? { disclosure: ownerNoteDisclosure } : {}),
                      }), () => ({ profile: 1 })),
                      (added, emptied) => {
                        setOwnerNoteText(emptied(ownerNoteText));
                        setOwnerNotes(withFirst(added));
                        onNotify('Added the note', 'success');
                      },
                    )}
                  >
                    Add Note
                  </button>
                </div>
                {ownerNotes.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>There are no notes yet.</div>
                ) : (
                  ownerNotes.map((n) => (
                    <div key={n.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                      <div style={{ minWidth: 0 }}>
                        <span className="gv-pill">{NOTE_ABOUT[n.section] ?? n.section}</span>{' '}
                        <span className="gv-pill">{n.disclosure === 'open' ? 'the agent is told' : 'the agent is not told'}</span>{' '}
                        <span>{n.text}</span>
                      </div>
                      <button
                        type="button"
                        className="gv-btn"
                        aria-label={`Delete note ${n.text}`}
                        onClick={() => takeNoteBack({ noteId: n.id }, () => 'Deleted the note')}
                      >
                        Delete
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </>
      )}
      <Tab id="calendar" shown={shown}>
        <div className="gv-dest-grid">
          <div className="gv-card">
            <strong>New Event</strong>
            <EventForm client={client} changes={calendarChangesRef} unsaved={unsavedEventRef} onNotify={onNotify} />
            <CalendarSources client={client} changes={calendarChangesRef} {...calendars} unsaved={unsavedSourceRef} onNotify={onNotify} />
          </div>
          <CalendarEvents
            client={client}
            isConnected={state.connection === 'connected'}
            own={own}
            changes={calendarChangesRef}
            news={state.calendarChanges}
            accounts={calendars.accounts}
            onCalendars={(now) => {
              setCalendars(now);
              note('calendar');
            }}
            ownerEmail={ownerEmail}
            onNotify={onNotify}
          />
        </div>
      </Tab>
      <Tab id="mail" shown={shown}>
        <MailPage
          client={client}
          hostId={hostId}
          isConnected={state.connection === 'connected'}
          changes={state.mailChanges}
          onNotify={onNotify}
          onModuleOff={() => setPageOff('mail')}
        />
      </Tab>
      <Tab id="occasions" shown={shown}>
        <DatesPage
          client={client}
          isConnected={state.connection === 'connected'}
          changes={state.occasionChanges}
          unsaved={unsavedDatesRef}
          onNotify={onNotify}
          onModuleOff={() => setPageOff('occasions')}
        />
      </Tab>
      <Tab id="home" shown={shown}>
        <HomePage
          client={client}
          isConnected={state.connection === 'connected'}
          onNotify={onNotify}
          onModuleOff={() => setPageOff('home')}
        />
      </Tab>

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger={confirmAction?.danger}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const pending = confirmAction;
          setConfirmAction(null);
          if (pending) void pending.run();
        }}
      />
    </div>
  );
}
