import { useEffect, useRef, useState } from 'react';
import { Calendar, CreditCard, Gift, Heart, Home, Mail, Send, Trash2, User, X } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { isPurchaseWait, PURCHASE_TOOL, PURCHASE_WAIT } from '@goodvibes/contracts';
import { eventDaysInMonth, eventWhen, localDateTimeInput } from '../lib/calendar-dates.ts';
import { CALENDAR_SYNC_TIMEOUT_MS, importIcs, loadCalendarEvents } from '../lib/calendar-load.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { CardCvvField } from './CardCvvField.tsx';
import { CardExpiryFields, formatExpiry, isCurrentExpiry, NO_EXPIRY } from './CardExpiryFields.tsx';
import { HaEntityList, type HaEntity } from './HaEntityList.tsx';
import { MailAttachments, MailContent, type MailAttachment } from './MailAttachments.tsx';
import { ConfirmDialog } from './Overlays.tsx';

type MailFolder = 'inbox' | 'sent' | 'drafts' | 'archive';

const MAIL_FOLDERS: ReadonlyArray<{ readonly id: MailFolder; readonly name: string; readonly whenEmpty: string }> = [
  { id: 'inbox', name: 'Inbox', whenEmpty: 'No received mail yet.' },
  { id: 'sent', name: 'Sent', whenEmpty: 'No sent mail yet.' },
  { id: 'drafts', name: 'Drafts', whenEmpty: 'No drafts.' },
  { id: 'archive', name: 'Archived', whenEmpty: 'No archived mail.' },
];

/** How much of each mail the list shows; the whole text comes with opening it. */
const MAIL_PREVIEW_CHARS = 180;

const clockTime = (at: number): string => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

type PersonalTab = 'mail' | 'calendar' | 'occasions' | 'checkins' | 'payments' | 'home' | 'profile';

const PERSONAL_MODS: Record<PersonalTab, string> = {
  mail: 'mod-email',
  calendar: 'mod-calendar',
  occasions: 'mod-occasions',
  checkins: 'mod-checkins',
  payments: 'mod-payments',
  home: 'mod-homeassistant',
  profile: 'mod-owner-profile',
};

export function PersonalView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, onNotify } = props;
  const [tab, setTab] = useState<PersonalTab>('calendar');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);

  const [emails, setEmails] = useState<Array<{ id: string; fromAddr: string; toAddr: string; subject: string; body: string; attachments?: readonly MailAttachment[] }>>([]);
  /** The folder the listed mail is from; the ref is the one asked for last, which may still be loading. */
  const [mailFolder, setMailFolder] = useState<MailFolder>('inbox');
  const mailFolderRef = useRef<MailFolder>('inbox');
  const [emailAccounts, setEmailAccounts] = useState<Array<{ id: string; label: string; provider: string; emailAddress: string; smtpHost?: string }>>([]);
  /** A mailbox set up in the settings of the service, next to the connected accounts. */
  const [configuredMailSender, setConfiguredMailSender] = useState<{ address?: string } | null>(null);
  const [emailExpectations, setEmailExpectations] = useState<Array<{
    readonly id: string;
    readonly label: string;
    readonly fromPattern?: string | undefined;
    readonly subjectPattern?: string | undefined;
    readonly expiresAt: number;
    readonly matchedEmailId?: string | undefined;
    readonly matchedAt?: number | undefined;
    readonly createdAt: number;
  }>>([]);
  const [expLabel, setExpLabel] = useState('');
  const [expFromPattern, setExpFromPattern] = useState('');
  const [expSubjectPattern, setExpSubjectPattern] = useState('');
  const [expTtlHours, setExpTtlHours] = useState('72');
  const [selectedEmail, setSelectedEmail] = useState<{ id: string; folder: MailFolder; fromAddr: string; toAddr?: string; replyTo?: string; subject: string; body: string; accountId?: string; createdAt?: number; attachments?: readonly MailAttachment[] } | null>(null);
  const [events, setEvents] = useState<Array<{
    readonly id: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly allDay?: boolean | undefined;
    readonly cancelled?: boolean | undefined;
    readonly rrule?: string | undefined;
    readonly rdates?: readonly string[] | undefined;
    readonly recurrenceId?: string | undefined;
    readonly seriesUid?: string | undefined;
    readonly location?: string | undefined;
    readonly accountId?: string | undefined;
    readonly organizer?: string | undefined;
    readonly attendees?: ReadonlyArray<{
      readonly email: string;
      readonly name?: string | undefined;
      readonly status: 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';
    }> | undefined;
  }>>([]);
  const [calendarAccounts, setCalendarAccounts] = useState<Array<{ id: string; label: string; provider: 'google-oauth' | 'msgraph-oauth' | 'caldav'; emailOrUser: string; caldavUrl?: string }>>([]);
  const [calendarSubs, setCalendarSubs] = useState<Array<{ id: string; label: string; maskedUrl: string; calendarId: string; lastSyncedAt?: number }>>([]);
  const [calSubLabel, setCalSubLabel] = useState('');
  const [calSubUrl, setCalSubUrl] = useState('');
  const [calImportIcs, setCalImportIcs] = useState('');
  const [calImportCalendarId, setCalImportCalendarId] = useState('');
  const [calRsvpEmail, setCalRsvpEmail] = useState('');
  const [occasions, setOccasions] = useState<Array<{
    readonly id: string;
    readonly title: string;
    readonly kind?: 'birthday' | 'anniversary' | 'holiday' | 'other' | undefined;
    readonly month: number;
    readonly day: number;
    readonly year?: number | undefined;
    readonly notes?: string | undefined;
    readonly actionKind?: 'gift-giving' | 'remember-only' | 'neither' | undefined;
    readonly recipientName?: string | undefined;
  }>>([]);
  const [editingOccId, setEditingOccId] = useState<string | null>(null);
  const [editOccTitle, setEditOccTitle] = useState('');
  const [editOccKind, setEditOccKind] = useState<'birthday' | 'anniversary' | 'holiday' | 'other'>('other');
  const [editOccMonth, setEditOccMonth] = useState('1');
  const [editOccDay, setEditOccDay] = useState('1');
  const [editOccActionKind, setEditOccActionKind] = useState<'gift-giving' | 'remember-only' | 'neither'>('remember-only');
  const [editOccNotes, setEditOccNotes] = useState('');
  const [giftsOccId, setGiftsOccId] = useState<string | null>(null);
  const [occasionGifts, setOccasionGifts] = useState<Array<{
    readonly id: string;
    readonly occasionId: string;
    readonly year: number;
    readonly item: string;
    readonly priceUsd?: number | undefined;
    readonly notes?: string | undefined;
    readonly createdAt: number;
  }>>([]);
  const [giftYear, setGiftYear] = useState(() => String(new Date().getFullYear()));
  const [giftItem, setGiftItem] = useState('');
  const [giftPrice, setGiftPrice] = useState('');
  const [giftNotes, setGiftNotes] = useState('');
  const [occasionPlans, setOccasionPlans] = useState<Array<{
    readonly id: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso?: string | undefined;
    readonly destination?: string | undefined;
    readonly notes?: string | undefined;
    readonly createdAt: number;
  }>>([]);
  const [planTitle, setPlanTitle] = useState('');
  const [planStartIso, setPlanStartIso] = useState('');
  const [planEndIso, setPlanEndIso] = useState('');
  const [planDestination, setPlanDestination] = useState('');
  const [planNotes, setPlanNotes] = useState('');
  const [checkins, setCheckins] = useState<Array<{ id: string; mood?: string; note: string; createdAt: number }>>([]);
  const [cards, setCards] = useState<Array<{ id: string; label: string; last4: string; expMonth: number; expYear: number; spendLimitUsd: number; hasStoredCard: boolean; hasSecurityCode: boolean }>>([]);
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
  const [purchaseWindows, setPurchaseWindows] = useState<Array<{
    readonly id: string;
    readonly sessionId: string;
    readonly profileId: string;
    readonly merchantName: string;
    readonly merchantDomain: string;
    readonly summary: string;
    readonly currency: string;
    readonly amountUsd: number;
    readonly state: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly buysAt?: number | undefined;
    readonly unconfirmedPurchaseId?: string | undefined;
  }>>([]);
  const [storedPurchaseWait, setStoredPurchaseWait] = useState('');
  /** What is typed over the stored one and not saved yet. */
  const [typedPurchaseWait, setTypedPurchaseWait] = useState<string | null>(null);
  const purchaseWait = typedPurchaseWait ?? storedPurchaseWait;
  const openPurchases = state.approvals.filter((a) => a.toolName === PURCHASE_TOOL).map((a) => a.id).join();
  const [budgetView, setBudgetView] = useState<{ profileLabel: string; dailySpentUsd: number; monthlySpentUsd: number; recent: Array<{ id: string; merchant: string; amountUsd: number; createdAt: number; unconfirmed?: boolean }> } | null>(null);
  const [addrLabel, setAddrLabel] = useState('');
  const [addrRecipient, setAddrRecipient] = useState('');
  const [addrStreet, setAddrStreet] = useState('');
  const [addrCity, setAddrCity] = useState('');
  const [addrRegion, setAddrRegion] = useState('');
  const [addrPostal, setAddrPostal] = useState('');
  const [addrCountry, setAddrCountry] = useState('US');
  const [ruleMerchant, setRuleMerchant] = useState('');
  const [ruleMaxAmt, setRuleMaxAmt] = useState('50');
  const [ruleProfileId, setRuleProfileId] = useState('');
  const [haStates, setHaStates] = useState<HaEntity[]>([]);

  // Quick-add form states
  const [evTitle, setEvTitle] = useState('');
  const [evStart, setEvStart] = useState(() => localDateTimeInput(Date.now() + 3_600_000));
  const [occTitle, setOccTitle] = useState('');
  const [occMonth, setOccMonth] = useState('1');
  const [occDay, setOccDay] = useState('1');
  const [ciNote, setCiNote] = useState('');
  const [ciMood, setCiMood] = useState('focused');
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerTz, setOwnerTz] = useState('');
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
  const [ownerNoteSection, setOwnerNoteSection] = useState<'preferences' | 'relationships' | 'routines' | 'work' | 'addresses' | 'general'>('preferences');
  const [ownerNoteText, setOwnerNoteText] = useState('');
  const [ownerNoteDisclosure, setOwnerNoteDisclosure] = useState<'auto' | 'open' | 'closed'>('auto');
  const [mailTo, setMailTo] = useState('');
  const [mailSubject, setMailSubject] = useState('');
  const [mailBody, setMailBody] = useState('');
  /** The account chosen to send from; '' is the mailbox from the settings, null the first in the list. */
  const [mailFrom, setMailFrom] = useState<string | null>(null);
  /** The mail that the one being written answers. */
  const [answeredMail, setAnsweredMail] = useState<{ readonly id: string; readonly subject: string } | null>(null);
  const [syncingMail, setSyncingMail] = useState(false);
  const mailSenders = [
    ...(configuredMailSender ? [{ id: '', name: configuredMailSender.address ?? 'The mailbox set up in the settings' }] : []),
    ...emailAccounts.filter((a) => a.provider !== 'imap-smtp' || a.smtpHost).map((a) => ({ id: a.id, name: `${a.label} (${a.emailAddress})` })),
  ];
  const mailSender = mailSenders.find((s) => s.id === mailFrom) ?? mailSenders[0];
  const shownMailFolder = MAIL_FOLDERS.find((f) => f.id === mailFolder)!;
  const listsOwnMail = mailFolder === 'sent' || mailFolder === 'drafts';
  const [mailAccLabel, setMailAccLabel] = useState('');
  const [mailAccProvider, setMailAccProvider] = useState<'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth'>('imap-smtp');
  const [mailAccAddr, setMailAccAddr] = useState('');
  const [mailAccImapHost, setMailAccImapHost] = useState('');
  const [mailAccSmtpHost, setMailAccSmtpHost] = useState('');
  const [mailAccSecret, setMailAccSecret] = useState('');
  const [calView, setCalView] = useState<'agenda' | 'month'>('month');
  const [calMonthOffset, setCalMonthOffset] = useState(0);
  const [eventsShown, setEventsShown] = useState(500);
  const [calAccLabel, setCalAccLabel] = useState('');
  const [calAccProvider, setCalAccProvider] = useState<'google-oauth' | 'msgraph-oauth' | 'caldav'>('google-oauth');
  const [calAccUser, setCalAccUser] = useState('');
  const [calAccUrl, setCalAccUrl] = useState('');
  const [calAccSecret, setCalAccSecret] = useState('');
  const [payLabel, setPayLabel] = useState('');
  const [payBrand, setPayBrand] = useState('Visa');
  const [payLast4, setPayLast4] = useState('');
  const [payLimit, setPayLimit] = useState('250');
  const [payCheckAmt, setPayCheckAmt] = useState('25');
  const [payCheckResult, setPayCheckResult] = useState('');
  const [haUrl, setHaUrl] = useState('');
  const [haToken, setHaToken] = useState('');
  const [haDomain, setHaDomain] = useState('light');
  const [haService, setHaService] = useState('toggle');
  const [haEntityId, setHaEntityId] = useState('');
  const [sendingEmail, setSendingEmail] = useState(false);
  const [callingHaService, setCallingHaService] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
    readonly alternative?: { readonly label: string; readonly run: () => Promise<void> } | undefined;
  } | null>(null);
  const loadGenRef = useRef(0);
  const emailReadGenRef = useRef(0);
  const payCheckGenRef = useRef(0);
  const budgetGenRef = useRef(0);
  const giftsGenRef = useRef(0);
  const notesGenRef = useRef(0);
  const sendingEmailRef = useRef(false);
  const callingHaServiceRef = useRef(false);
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
      loadGenRef.current += 1;
      emailReadGenRef.current += 1;
      payCheckGenRef.current += 1;
      budgetGenRef.current += 1;
      giftsGenRef.current += 1;
      sendingEmailRef.current = false;
      callingHaServiceRef.current = false;
    };
  }, []);

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient) => Promise<T>,
    onSuccess?: (result: T) => void | Promise<void>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      const res = await fn(reqClient);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      emailReadGenRef.current += 1;
      payCheckGenRef.current += 1;
      budgetGenRef.current += 1;
      giftsGenRef.current += 1;
      sendingEmailRef.current = false;
      callingHaServiceRef.current = false;
      setSendingEmail(false);
      setCallingHaService(false);
      setDisabledMod(null);
      setConfirmAction(null);
      setEmails([]);
      mailFolderRef.current = 'inbox';
      setMailFolder('inbox');
      setEmailAccounts([]);
      setConfiguredMailSender(null);
      setMailFrom(null);
      setAnsweredMail(null);
      setSyncingMail(false);
      setEmailExpectations([]);
      setExpLabel('');
      setExpFromPattern('');
      setExpSubjectPattern('');
      setSelectedEmail(null);
      setEvents([]);
      setCalendarAccounts([]);
      setCalendarSubs([]);
      setCalSubLabel('');
      setCalSubUrl('');
      setCalImportIcs('');
      setCalImportCalendarId('');
      setCalRsvpEmail('');
      setOccasions([]);
      setOccasionPlans([]);
      setPlanTitle('');
      setPlanStartIso('');
      setPlanEndIso('');
      setPlanDestination('');
      setPlanNotes('');
      setEditingOccId(null);
      setEditOccTitle('');
      setEditOccNotes('');
      setGiftsOccId(null);
      setOccasionGifts([]);
      setGiftItem('');
      setGiftPrice('');
      setGiftNotes('');
      setCheckins([]);
      setCards([]);
      setCardVaultProfileId('');
      setCardVaultExpiry(NO_EXPIRY);
      setCardVaultNumber('');
      setCardVaultHolder('');
      setCardVaultCvv('');
      setCardVaultPostal('');
      setCardVaultStatus('');
      setMailAccSecret('');
      setCalAccSecret('');
      setAddresses([]);
      setStandingRules([]);
      setPurchaseWindows([]);
      setStoredPurchaseWait('');
      setTypedPurchaseWait(null);
      setBudgetView(null);
      setRuleProfileId('');
      setHaStates([]);
      setHaUrl('');
      setHaToken('');
      setHaEntityId('');
      setOwnerName('');
      setOwnerEmail('');
      setOwnerTz('');
      setStoredOwner({});
      setOwnerNotes([]);
      setOwnerNoteText('');
      setPayCheckResult('');
    }
  }, [client]);

  const loadTab = async (expectedTab: PersonalTab = tab): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    if (activeTabRef.current !== expectedTab) return;
    const reqHostGen = hostGenRef.current;
    const targetTab = expectedTab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'mail') {
        const folder = mailFolderRef.current;
        const [res, accRes, expRes] = await Promise.all([
          reqClient.call<{ messages: typeof emails }>('email.list', { folder, previewChars: MAIL_PREVIEW_CHARS }),
          reqClient.call<{ accounts: typeof emailAccounts; configuredSender?: { address?: string } }>('email.accounts.list', {})
            .catch(() => ({ accounts: [], configuredSender: undefined })),
          reqClient.call<{ expectations?: typeof emailExpectations }>('email.expectations.list', {}).catch(() => ({ expectations: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setEmails(res.messages ?? []);
        setMailFolder(folder);
        setEmailAccounts(accRes.accounts ?? []);
        setConfiguredMailSender(accRes.configuredSender ?? null);
        setEmailExpectations(expRes.expectations ?? []);
      } else if (targetTab === 'calendar') {
        const fromIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
        const toIso = new Date(Date.now() + 365 * 86_400_000).toISOString();
        const [loaded, accRes, subsRes] = await Promise.all([
          loadCalendarEvents<(typeof events)[number]>(reqClient, fromIso, toIso),
          reqClient.call<{ accounts: typeof calendarAccounts }>('calendar.accounts.list', {}).catch(() => ({ accounts: [] })),
          reqClient.call<{ subscriptions?: typeof calendarSubs }>('calendar.subscriptions.list', {}).catch(() => ({ subscriptions: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setEvents(loaded);
        setCalendarAccounts(accRes.accounts ?? []);
        setCalendarSubs(subsRes.subscriptions ?? []);
      } else if (targetTab === 'occasions') {
        const [res, plansRes] = await Promise.all([
          reqClient.call<{ occasions: typeof occasions }>('occasions.list', {}),
          reqClient.call<{ plans?: typeof occasionPlans }>('occasions.plans.list', {}).catch(() => ({ plans: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setOccasions(res.occasions ?? []);
        setOccasionPlans(plansRes.plans ?? []);
      } else if (targetTab === 'checkins') {
        const res = await reqClient.call<{ checkins: typeof checkins }>('checkins.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setCheckins(res.checkins ?? []);
      } else if (targetTab === 'payments') {
        const [profRes, addrRes, ruleRes, winRes, waitRes] = await Promise.all([
          reqClient.call<{ profiles: typeof cards }>('payments.listProfiles', {}),
          reqClient.call<{ addresses: typeof addresses }>('payments.addresses.list', {}).catch(() => ({ addresses: [] })),
          reqClient.call<{ rules: typeof standingRules }>('payments.standing.list', {}).catch(() => ({ rules: [] })),
          reqClient.call<{ windows: typeof purchaseWindows }>('payments.windows.list', {}).catch(() => ({ windows: [] })),
          reqClient.call<{ value?: unknown }>('settings.get', { key: PURCHASE_WAIT.key }).catch(() => null),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        const profiles = profRes.profiles ?? [];
        setCards(profiles);
        setAddresses(addrRes.addresses ?? []);
        setStandingRules(ruleRes.rules ?? []);
        setPurchaseWindows(winRes.windows ?? []);
        setStoredPurchaseWait(waitRes ? String(isPurchaseWait(waitRes.value) ? waitRes.value : PURCHASE_WAIT.default) : '');
        setRuleProfileId((prev) => (prev && profiles.some((p) => p.id === prev) ? prev : (profiles[0]?.id ?? '')));
      } else if (targetTab === 'profile') {
        const notesGen = ++notesGenRef.current;
        const [res, notesRes] = await Promise.all([
          reqClient.call<{ profile: { displayName?: string; email?: string; timezone?: string } | null }>('owner.get', {}),
          reqClient.call<{ notes?: typeof ownerNotes }>('owner.notes.list', {}).catch(() => ({ notes: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        // A field with unsaved text in it keeps that text, for example when the connection comes back.
        const known = storedOwnerRef.current;
        const next = res.profile ?? {};
        setOwnerName((typed) => (typed.trim() === (known.displayName ?? '') ? (next.displayName ?? '') : typed));
        setOwnerEmail((typed) => (typed.trim() === (known.email ?? '') ? (next.email ?? '') : typed));
        setOwnerTz((typed) => (typed.trim() === (known.timezone ?? '') ? (next.timezone ?? '') : typed));
        setStoredOwner(next);
        if (notesGen === notesGenRef.current) setOwnerNotes(notesRes.notes ?? []);
      } else if (targetTab === 'home') {
        try {
          const res = await reqClient.call<{ states: typeof haStates }>('ha.states', {});
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setHaStates(res.states ?? []);
        } catch (err) {
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          if (isRpcNotFound(err)) throw err;
          // Home Assistant not configured yet (module IS enabled)
          setHaStates([]);
        }
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
      if (isRpcNotFound(err)) setDisabledMod(PERSONAL_MODS[targetTab]);
      else notifyRpcErr(err);
    }
  };

  useEffect(() => {
    setConfirmAction(null);
    if (tab !== 'home') {
      setHaToken('');
    }
    if (tab !== 'payments') {
      setCardVaultNumber('');
      setCardVaultCvv('');
    }
    if (tab !== 'mail') {
      setMailAccSecret('');
    }
    if (tab !== 'calendar') {
      setCalAccSecret('');
      setCalSubUrl('');
      setCalImportIcs('');
    }
    if (tab !== 'occasions') {
      setEditingOccId(null);
      setGiftsOccId(null);
      setOccasionGifts([]);
      giftsGenRef.current += 1;
    }
    emailReadGenRef.current += 1;
    payCheckGenRef.current += 1;
    budgetGenRef.current += 1;
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, client]);

  // A purchase was asked about, or decided somewhere else.
  const listedPurchasesRef = useRef(openPurchases);
  useEffect(() => {
    if (listedPurchasesRef.current === openPurchases) return;
    listedPurchasesRef.current = openPurchases;
    if (tab === 'payments' && state.connection === 'connected') void loadTab('payments');
  }, [openPurchases]);

  /** Only the notes, after one of them changed; the profile's fields may hold text that isn't saved yet. */
  const reloadOwnerNotes = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++notesGenRef.current;
    const res = await reqClient.call<{ notes?: typeof ownerNotes }>('owner.notes.list', {});
    if (reqGen === notesGenRef.current && isCurrentHost(reqClient, reqHostGen)) setOwnerNotes(res.notes ?? []);
  };

  const enableMod = async (modId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await reqClient.call('modules.setEnabled', { moduleId: modId, enabled: true });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Enabled ${modId}`, 'success');
      await loadTab();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const parsedEvStartMs = evStart.trim() ? Date.parse(evStart) : NaN;
  const evStartValid = Number.isFinite(parsedEvStartMs);
  const parsedOccMonth = occMonth.trim() ? Number(occMonth) : NaN;
  const parsedOccDay = occDay.trim() ? Number(occDay) : NaN;
  const occDateValid =
    Number.isInteger(parsedOccMonth) && parsedOccMonth >= 1 && parsedOccMonth <= 12
    && Number.isInteger(parsedOccDay) && parsedOccDay >= 1 && parsedOccDay <= 31;
  const parsedEditOccMonth = editOccMonth.trim() ? Number(editOccMonth) : NaN;
  const parsedEditOccDay = editOccDay.trim() ? Number(editOccDay) : NaN;
  const editOccDateValid =
    Number.isInteger(parsedEditOccMonth) && parsedEditOccMonth >= 1 && parsedEditOccMonth <= 12
    && Number.isInteger(parsedEditOccDay) && parsedEditOccDay >= 1 && parsedEditOccDay <= 31;
  const parsedGiftYear = giftYear.trim() ? Number(giftYear) : NaN;
  const giftYearValid = Number.isInteger(parsedGiftYear) && parsedGiftYear >= 2000 && parsedGiftYear <= 2200;
  const parsedGiftPrice = giftPrice.trim() ? Number(giftPrice) : undefined;
  const giftPriceValid = parsedGiftPrice === undefined || (Number.isFinite(parsedGiftPrice) && parsedGiftPrice >= 0);
  const parsedPayLimit = payLimit.trim() ? Number(payLimit) : NaN;
  const payLimitValid = Number.isFinite(parsedPayLimit) && parsedPayLimit > 0;
  const parsedPayCheckAmt = payCheckAmt.trim() ? Number(payCheckAmt) : NaN;
  const payCheckAmtValid = Number.isFinite(parsedPayCheckAmt) && parsedPayCheckAmt > 0;

  const loadOccasionGifts = async (occasionId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++giftsGenRef.current;
    try {
      const res = await reqClient.call<{ gifts?: typeof occasionGifts }>('occasions.gifts.list', { occasionId });
      if (reqGen !== giftsGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'occasions') return;
      setOccasionGifts(Array.isArray(res?.gifts) ? res.gifts : []);
    } catch (err) {
      if (reqGen === giftsGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const CANCELLABLE_PAYMENT_WINDOW_STATES: ReadonlySet<string> = new Set([
    'pending_approval',
    'awaiting_security_code',
    'approved',
    'filling',
    'filled',
  ]);

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><User size={18} /> Personal Operations</h2>
          <div className="gv-muted">Mail, calendar, occasions, check-ins, cards and purchases, smart home, and owner profile.</div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['calendar', 'Calendar', Calendar],
            ['mail', 'Mail', Mail],
            ['occasions', 'Occasions', Gift],
            ['checkins', 'Check-ins', Heart],
            ['payments', 'Payments', CreditCard],
            ['home', 'Home Assistant', Home],
            ['profile', 'Owner Profile', User],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is disabled.</strong>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : (
        <>
          {tab === 'calendar' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Schedule Event</strong>
                <input className="gv-input" placeholder="Event title" value={evTitle} onChange={(e) => setEvTitle(e.target.value)} />
                <input className="gv-input" type="datetime-local" value={evStart} onChange={(e) => setEvStart(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!evTitle.trim() || !evStartValid}
                  onClick={() => {
                    if (!evStartValid) {
                      onNotify('Enter a valid event date and time', 'error');
                      return;
                    }
                    const start = new Date(parsedEvStartMs);
                    const end = new Date(parsedEvStartMs + 3_600_000);
                    void runGuardedMutation(
                      (c) => c.call('calendar.upsert', {
                        title: evTitle.trim(),
                        startIso: start.toISOString(),
                        endIso: end.toISOString(),
                      }),
                      async () => {
                        setEvTitle('');
                        await loadTab();
                        onNotify('Created calendar event', 'success');
                      },
                    );
                  }}
                >
                  Add Event
                </button>
                <div className="gv-section-label">Connected Calendar Accounts ({calendarAccounts.length})</div>
                <input className="gv-input" placeholder="Account label (Work Calendar)" value={calAccLabel} onChange={(e) => setCalAccLabel(e.target.value)} />
                <select className="gv-input" value={calAccProvider} onChange={(e) => setCalAccProvider(e.target.value as 'google-oauth' | 'msgraph-oauth' | 'caldav')}>
                  <option value="google-oauth">Google Calendar (OAuth)</option>
                  <option value="msgraph-oauth">Microsoft Graph (OAuth)</option>
                  <option value="caldav">CalDAV</option>
                </select>
                <input className="gv-input" placeholder="Email or username" value={calAccUser} onChange={(e) => setCalAccUser(e.target.value)} />
                {calAccProvider === 'caldav' && (
                  <input className="gv-input" placeholder="CalDAV URL (https://...)" value={calAccUrl} onChange={(e) => setCalAccUrl(e.target.value)} />
                )}
                <input
                  className="gv-input"
                  type="password"
                  placeholder={calAccProvider === 'caldav' ? 'CalDAV password (optional)' : 'OAuth access token (optional)'}
                  value={calAccSecret}
                  onChange={(e) => setCalAccSecret(e.target.value)}
                />
                <div className="gv-row-wrap">
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!calAccLabel.trim() || !calAccUser.trim() || (calAccProvider === 'caldav' && !calAccUrl.trim())}
                    onClick={() => void runGuardedMutation(
                      (c) => c.call('calendar.accounts.register', {
                        label: calAccLabel.trim(),
                        provider: calAccProvider,
                        emailOrUser: calAccUser.trim(),
                        ...(calAccProvider === 'caldav' && calAccUrl.trim() ? { caldavUrl: calAccUrl.trim() } : {}),
                        ...(calAccSecret.trim()
                          ? {
                              credentials: calAccProvider === 'caldav'
                                ? { username: calAccUser.trim(), password: calAccSecret.trim() }
                                : { accessToken: calAccSecret.trim() },
                            }
                          : {}),
                      }),
                      async () => {
                        setCalAccLabel(''); setCalAccUser(''); setCalAccUrl(''); setCalAccSecret('');
                        await loadTab();
                        onNotify('Registered calendar account', 'success');
                      },
                    )}
                  >
                    Connect Calendar
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void runGuardedMutation(
                      (c) => c.call<{ synced?: number }>('calendar.syncGoogle', {}, { timeoutMs: CALENDAR_SYNC_TIMEOUT_MS }),
                      async (res) => {
                        await loadTab();
                        onNotify(`Synced Google Calendar (${res.synced ?? 0} events)`, 'success');
                      },
                    )}
                  >
                    Sync Google
                  </button>
                </div>
                {calendarAccounts.map((acc) => (
                  <div key={acc.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{acc.label} ({acc.provider}) · {acc.emailOrUser}</span>
                    <div className="gv-row">
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => void runGuardedMutation(
                          (c) => c.call<{ synced?: number }>(
                            acc.provider === 'google-oauth'
                              ? 'calendar.syncGoogle'
                              : acc.provider === 'msgraph-oauth' ? 'calendar.syncMicrosoftGraph' : 'calendar.syncCalDav',
                            { accountId: acc.id },
                            { timeoutMs: CALENDAR_SYNC_TIMEOUT_MS },
                          ),
                          async (res) => {
                            await loadTab();
                            onNotify(`Synced ${acc.label} (${res.synced ?? 0} events)`, 'success');
                          },
                        )}
                      >
                        Sync
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Remove calendar account ${acc.label}`}
                        onClick={() => void runGuardedMutation(
                          (c) => c.call('calendar.accounts.remove', { id: acc.id }),
                          async () => {
                            await loadTab();
                            onNotify(`Removed calendar account ${acc.label}`, 'info');
                          },
                        )}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}

                <div className="gv-section-label" data-testid="calendar-subscriptions-panel">ICS Calendar Subscriptions ({calendarSubs.length})</div>
                <input
                  className="gv-input"
                  aria-label="ICS subscription label"
                  placeholder="Subscription label (e.g. Team Holidays)"
                  value={calSubLabel}
                  onChange={(e) => setCalSubLabel(e.target.value)}
                />
                <input
                  className="gv-input"
                  type="url"
                  aria-label="ICS subscription URL"
                  placeholder="HTTPS ICS feed URL (stored encrypted)"
                  value={calSubUrl}
                  onChange={(e) => setCalSubUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!calSubLabel.trim() || !calSubUrl.trim()}
                  onClick={() => {
                    const urlToSubmit = calSubUrl.trim();
                    setCalSubUrl('');
                    void runGuardedMutation(
                      (c) => c.call('calendar.subscriptions.add', {
                        label: calSubLabel.trim(),
                        url: urlToSubmit,
                      }),
                      async () => {
                        setCalSubLabel('');
                        await loadTab('calendar');
                        onNotify('Subscribed to ICS calendar feed', 'success');
                      },
                    );
                  }}
                >
                  Subscribe ICS Feed
                </button>
                {calendarSubs.map((sub) => (
                  <div key={sub.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{sub.label}</strong>
                      <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>
                        {sub.maskedUrl}{sub.lastSyncedAt ? ` · synced ${new Date(sub.lastSyncedAt).toLocaleString()}` : ''}
                      </div>
                    </div>
                    <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => void runGuardedMutation(
                          (c) => c.call<{ imported?: number; skipped?: boolean }>('calendar.subscriptions.sync', { subscriptionId: sub.id }, { timeoutMs: CALENDAR_SYNC_TIMEOUT_MS }),
                          async (res) => {
                            await loadTab('calendar');
                            onNotify(
                              res.skipped
                                ? `${sub.label} unchanged (304 Not Modified)`
                                : `Synced ${sub.label} (${res.imported ?? 0} event(s))`,
                              'success',
                            );
                          },
                        )}
                      >
                        Sync
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Remove ICS subscription ${sub.label}`}
                        onClick={() => setConfirmAction({
                          title: 'Remove ICS Subscription?',
                          message: `Unsubscribe from "${sub.label}" (${sub.maskedUrl}) and delete its stored feed URL secret?`,
                          confirmLabel: 'Remove Subscription',
                          danger: true,
                          run: () => runGuardedMutation(
                            (c) => c.call('calendar.subscriptions.remove', { id: sub.id }),
                            async () => {
                              await loadTab('calendar');
                              onNotify(`Removed ICS subscription ${sub.label}`, 'info');
                            },
                          ),
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}

                <div className="gv-section-label" data-testid="calendar-import-ics-panel">Import ICS</div>
                <input
                  className="gv-input"
                  aria-label="Import ICS calendar ID"
                  placeholder="Calendar ID (optional, default: imported)"
                  value={calImportCalendarId}
                  onChange={(e) => setCalImportCalendarId(e.target.value)}
                />
                <textarea
                  className="gv-input gv-mono"
                  rows={3}
                  aria-label="ICS content to import"
                  placeholder="Paste RFC 5545 .ics content (BEGIN:VCALENDAR...)"
                  value={calImportIcs}
                  onChange={(e) => setCalImportIcs(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!calImportIcs.trim()}
                  onClick={() => {
                    const icsPayload = calImportIcs.trim();
                    const calendarId = calImportCalendarId.trim();
                    void runGuardedMutation(
                      (c) => importIcs(c, icsPayload, calendarId || undefined),
                      async (imported) => {
                        setCalImportIcs('');
                        setCalImportCalendarId('');
                        await loadTab('calendar');
                        onNotify(`Imported ${imported} calendar event(s)`, 'success');
                      },
                    );
                  }}
                >
                  Import ICS
                </button>
              </div>
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Calendar ({events.length} events)</strong>
                  <div className="gv-row">
                    <button type="button" className="gv-btn" onClick={() => setCalMonthOffset((o) => o - 1)}>←</button>
                    <button type="button" className="gv-btn" onClick={() => setCalMonthOffset(0)}>Today</button>
                    <button type="button" className="gv-btn" onClick={() => setCalMonthOffset((o) => o + 1)}>→</button>
                    <button type="button" className={`gv-btn ${calView === 'month' ? 'gv-btn-accent' : ''}`} onClick={() => setCalView('month')}>Month</button>
                    <button type="button" className={`gv-btn ${calView === 'agenda' ? 'gv-btn-accent' : ''}`} onClick={() => setCalView('agenda')}>Agenda</button>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        try {
                          const fromIso = new Date(Date.now() - 365 * 86_400_000).toISOString();
                          const toIso = new Date(Date.now() + 365 * 86_400_000).toISOString();
                          const res = await reqClient.call<{ ics: string }>('calendar.exportIcs', { fromIso, toIso });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          const blob = new Blob([res.ics], { type: 'text/calendar' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = 'goodvibes-calendar.ics';
                          a.click();
                          setTimeout(() => URL.revokeObjectURL(url), 1000);
                          onNotify('Exported calendar ICS', 'success');
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        }
                      }}
                    >
                      Export ICS
                    </button>
                  </div>
                </div>
                {calView === 'month' && (() => {
                  const now = new Date();
                  const viewDate = new Date(now.getFullYear(), now.getMonth() + calMonthOffset, 1);
                  const year = viewDate.getFullYear();
                  const month = viewDate.getMonth();
                  const firstDow = viewDate.getDay();
                  const daysInMonth = new Date(year, month + 1, 0).getDate();
                  const cells: Array<number | null> = [...Array<null>(firstDow).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)];
                  const eventDays = new Set(events.filter((ev) => !ev.cancelled).flatMap((ev) => eventDaysInMonth(ev, year, month)));
                  const monthLabel = viewDate.toLocaleString(undefined, { month: 'long', year: 'numeric' });
                  const isCurrentMonth = year === now.getFullYear() && month === now.getMonth();
                  return (
                    <>
                      <div className="gv-muted" style={{ fontSize: 12, fontWeight: 600 }}>{monthLabel}</div>
                      <div className="gv-cal-grid">
                        {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((dow) => (
                          <div key={dow} className="gv-cal-head">{dow}</div>
                        ))}
                        {cells.map((day, idx) => (
                          <div key={idx} className={`gv-cal-cell ${isCurrentMonth && day === now.getDate() ? 'today' : ''} ${day && eventDays.has(day) ? 'has-event' : ''}`}>
                            {day ?? ''}
                          </div>
                        ))}
                      </div>
                    </>
                  );
                })()}
                <input
                  className="gv-input"
                  aria-label="RSVP attendee email"
                  placeholder="RSVP attendee email (uses linked account or attendee email if blank)"
                  value={calRsvpEmail}
                  onChange={(e) => setCalRsvpEmail(e.target.value)}
                />
                {events.slice(0, eventsShown).map((e) => {
                  const linkedAccEmail = e.accountId
                    ? calendarAccounts.find((a) => a.id === e.accountId)?.emailOrUser
                    : undefined;
                  const resolvedRsvpEmail = (
                    calRsvpEmail.trim()
                    || linkedAccEmail?.trim()
                    || calendarAccounts[0]?.emailOrUser?.trim()
                    || ownerEmail.trim()
                    || e.attendees?.[0]?.email?.trim()
                    || ''
                  );
                  const currentAttendeeStatus = resolvedRsvpEmail
                    ? e.attendees?.find((a) => a.email.toLowerCase() === resolvedRsvpEmail.toLowerCase())?.status
                    : undefined;
                  return (
                    <div key={e.id} className="gv-card">
                      <div className="gv-row-between">
                        <div>
                          <strong style={e.cancelled ? { textDecoration: 'line-through' } : undefined}>{e.title}</strong>
                          {e.cancelled && <span className="gv-pill gv-pill-warn" style={{ marginLeft: 6 }}>Cancelled</span>}
                          <div className="gv-muted" style={{ fontSize: 12 }}>{eventWhen(e)}</div>
                          {e.attendees && e.attendees.length > 0 && (
                            <div className="gv-muted" style={{ fontSize: 11 }}>
                              Attendees: {e.attendees.map((a) => `${a.email} (${a.status})`).join(', ')}
                            </div>
                          )}
                        </div>
                        <div className="gv-row-wrap" style={{ gap: 4, alignItems: 'center' }}>
                          {([
                            ['ACCEPTED', 'Accept'],
                            ['TENTATIVE', 'Tentative'],
                            ['DECLINED', 'Decline'],
                          ] as const).map(([status, label]) => (
                            <button
                              key={status}
                              type="button"
                              className={`gv-btn ${currentAttendeeStatus === status ? 'gv-btn-accent' : ''}`}
                              aria-label={`RSVP ${label} for ${e.title}`}
                              disabled={!resolvedRsvpEmail}
                              onClick={() => {
                                if (!resolvedRsvpEmail) {
                                  onNotify('Enter an attendee email to RSVP', 'error');
                                  return;
                                }
                                void runGuardedMutation(
                                  (c) => c.call('calendar.rsvp', {
                                    eventId: e.id,
                                    attendeeEmail: resolvedRsvpEmail,
                                    status,
                                  }),
                                  async () => {
                                    await loadTab('calendar');
                                    onNotify(`RSVP ${label.toLowerCase()} for ${e.title}`, 'success');
                                  },
                                );
                              }}
                            >
                              {label}
                            </button>
                          ))}
                          <button
                            type="button"
                            className="gv-icon-btn"
                            title="Delete event"
                            onClick={() => {
                              const remove = (scope?: 'date' | 'series'): Promise<void> => runGuardedMutation(
                                (c) => c.call<{ deleted?: boolean }>('calendar.delete', { id: e.id, ...(scope ? { scope } : {}) }),
                                async (res) => {
                                  await loadTab('calendar');
                                  if (res.deleted === false) onNotify(`"${e.title}" was already gone`, 'info');
                                },
                              );
                              const repeats = Boolean(e.rrule || e.rdates?.length || e.recurrenceId || e.seriesUid);
                              setConfirmAction(repeats
                                ? {
                                    title: 'Delete Repeating Event?',
                                    message: `"${e.title}" repeats. Delete only ${eventWhen(e)}, or the whole series with all its dates?`,
                                    alternative: { label: 'Delete This Date', run: () => remove('date') },
                                    confirmLabel: 'Delete Whole Series',
                                    danger: true,
                                    run: () => remove('series'),
                                  }
                                : {
                                    title: 'Delete Calendar Event?',
                                    message: `Delete calendar event "${e.title}"?`,
                                    confirmLabel: 'Delete Event',
                                    danger: true,
                                    run: () => remove(),
                                  });
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {events.length > eventsShown && (
                  <button type="button" className="gv-btn" onClick={() => setEventsShown(eventsShown + 500)}>
                    Show Later Events ({events.length - eventsShown})
                  </button>
                )}
              </div>
            </div>
          )}

          {tab === 'mail' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Compose Email</strong>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={syncingMail}
                    onClick={async () => {
                      setSyncingMail(true);
                      await runGuardedMutation(
                        (c) => c.call<{ synced: number; mailboxes: number; failed: ReadonlyArray<{ mailbox: string; error: string }> }>(
                          'email.sync',
                          { limit: 15 },
                          { timeoutMs: 120_000 },
                        ),
                        async (res) => {
                          await loadTab();
                          if (res.mailboxes === 0) {
                            onNotify('No email account is connected. Connect one below.', 'info');
                            return;
                          }
                          const news = res.synced === 0 ? 'No new mail' : `Fetched ${res.synced} new mail${res.synced === 1 ? '' : 's'}`;
                          if (res.failed.length === 0) onNotify(news, 'success');
                          else onNotify(`${news}. ${res.failed.map((f) => `Could not fetch mail for ${f.mailbox}: ${f.error}`).join('; ')}`, 'error');
                        },
                      );
                      if (mountedRef.current) setSyncingMail(false);
                    }}
                  >
                    {syncingMail ? 'Syncing…' : 'Sync Inbox'}
                  </button>
                </div>
                {mailSender && (mailSenders.length > 1 ? (
                  <select className="gv-input" aria-label="Send from" value={mailSender.id} onChange={(e) => setMailFrom(e.target.value)}>
                    {mailSenders.map((s) => <option key={s.id} value={s.id}>From: {s.name}</option>)}
                  </select>
                ) : (
                  <div className="gv-muted" style={{ fontSize: 12 }}>From: {mailSender.name}</div>
                ))}
                {answeredMail && (
                  <div className="gv-row-between gv-muted" style={{ fontSize: 12 }}>
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>In reply to: {answeredMail.subject}</span>
                    <button type="button" className="gv-btn" aria-label="Not a reply" title="Not a reply" onClick={() => setAnsweredMail(null)}>
                      <X size={13} />
                    </button>
                  </div>
                )}
                <input className="gv-input" placeholder="To (recipient@example.com)" value={mailTo} onChange={(e) => setMailTo(e.target.value)} />
                <input className="gv-input" placeholder="Subject" value={mailSubject} onChange={(e) => setMailSubject(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="Message body..." value={mailBody} onChange={(e) => setMailBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={sendingEmail || !mailTo.trim() || !mailSubject.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || sendingEmailRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    sendingEmailRef.current = true;
                    setSendingEmail(true);
                    try {
                      await reqClient.call('email.send', {
                        to: mailTo.trim(),
                        subject: mailSubject.trim(),
                        body: mailBody,
                        ...(mailSender?.id ? { accountId: mailSender.id } : {}),
                        ...(answeredMail ? { repliesTo: answeredMail.id } : {}),
                      }, { timeoutMs: 0 });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setMailTo(''); setMailSubject(''); setMailBody(''); setMailFrom(null); setAnsweredMail(null);
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Sent email', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        sendingEmailRef.current = false;
                        setSendingEmail(false);
                      }
                    }
                  }}
                >
                  <Send size={13} /> {sendingEmail ? 'Sending…' : 'Send Email'}
                </button>
                <div className="gv-section-label">Connected Email Accounts ({emailAccounts.length})</div>
                <input className="gv-input" placeholder="Account label (Personal Mail)" value={mailAccLabel} onChange={(e) => setMailAccLabel(e.target.value)} />
                <select className="gv-input" value={mailAccProvider} onChange={(e) => setMailAccProvider(e.target.value as 'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth')}>
                  <option value="imap-smtp">IMAP / SMTP</option>
                  <option value="gmail-oauth">Gmail (OAuth)</option>
                  <option value="msgraph-oauth">Microsoft Graph (OAuth)</option>
                </select>
                <input className="gv-input" placeholder="Email address" value={mailAccAddr} onChange={(e) => setMailAccAddr(e.target.value)} />
                {mailAccProvider === 'imap-smtp' && (
                  <div className="gv-row">
                    <input className="gv-input" placeholder="IMAP host" value={mailAccImapHost} onChange={(e) => setMailAccImapHost(e.target.value)} />
                    <input className="gv-input" placeholder="SMTP host" value={mailAccSmtpHost} onChange={(e) => setMailAccSmtpHost(e.target.value)} />
                  </div>
                )}
                <input
                  className="gv-input"
                  type="password"
                  placeholder={mailAccProvider === 'imap-smtp' ? 'App password (optional)' : 'OAuth access token (optional)'}
                  value={mailAccSecret}
                  onChange={(e) => setMailAccSecret(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!mailAccLabel.trim() || !mailAccAddr.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('email.accounts.register', {
                      label: mailAccLabel.trim(),
                      provider: mailAccProvider,
                      emailAddress: mailAccAddr.trim(),
                      ...(mailAccImapHost.trim() ? { imapHost: mailAccImapHost.trim() } : {}),
                      ...(mailAccSmtpHost.trim() ? { smtpHost: mailAccSmtpHost.trim() } : {}),
                      ...(mailAccSecret.trim()
                        ? {
                            credentials: mailAccProvider === 'imap-smtp'
                              ? { username: mailAccAddr.trim(), password: mailAccSecret.trim() }
                              : { accessToken: mailAccSecret.trim() },
                          }
                        : {}),
                    }),
                    async () => {
                      setMailAccLabel(''); setMailAccAddr(''); setMailAccImapHost(''); setMailAccSmtpHost(''); setMailAccSecret('');
                      await loadTab();
                      onNotify('Registered email account', 'success');
                    },
                  )}
                >
                  Connect Email Account
                </button>
                {emailAccounts.map((acc) => (
                  <div key={acc.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{acc.label} ({acc.provider}) · {acc.emailAddress}</span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Remove email account ${acc.label}`}
                      onClick={() => void runGuardedMutation(
                        (c) => c.call('email.accounts.remove', { id: acc.id }),
                        async () => {
                          await loadTab();
                          onNotify(`Removed email account ${acc.label}`, 'info');
                        },
                      )}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
                <div className="gv-section-label" data-testid="email-expectations-panel">Reply Expectations ({emailExpectations.length})</div>
                <input
                  className="gv-input"
                  aria-label="Email expectation label"
                  placeholder="Expectation label (e.g. Acme Order Receipt)"
                  value={expLabel}
                  onChange={(e) => setExpLabel(e.target.value)}
                />
                <div className="gv-row">
                  <input
                    className="gv-input"
                    aria-label="Email expectation from pattern"
                    placeholder="From pattern (e.g. acme.com)"
                    value={expFromPattern}
                    onChange={(e) => setExpFromPattern(e.target.value)}
                  />
                  <input
                    className="gv-input"
                    aria-label="Email expectation subject pattern"
                    placeholder="Subject pattern (e.g. confirmation)"
                    value={expSubjectPattern}
                    onChange={(e) => setExpSubjectPattern(e.target.value)}
                  />
                </div>
                <div className="gv-row">
                  <input
                    className="gv-input"
                    type="number"
                    min={1}
                    style={{ width: 110 }}
                    aria-label="Email expectation TTL hours"
                    placeholder="TTL hours"
                    value={expTtlHours}
                    onChange={(e) => setExpTtlHours(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!expLabel.trim() || (!expFromPattern.trim() && !expSubjectPattern.trim())}
                    onClick={() => {
                      const ttlHoursNum = Number(expTtlHours);
                      const ttlMs = Number.isFinite(ttlHoursNum) && ttlHoursNum > 0
                        ? Math.round(ttlHoursNum * 3_600_000)
                        : undefined;
                      void runGuardedMutation(
                        (c) => c.call('email.expectations.add', {
                          label: expLabel.trim(),
                          ...(expFromPattern.trim() ? { fromPattern: expFromPattern.trim() } : {}),
                          ...(expSubjectPattern.trim() ? { subjectPattern: expSubjectPattern.trim() } : {}),
                          ...(ttlMs !== undefined ? { ttlMs } : {}),
                        }),
                        async () => {
                          setExpLabel('');
                          setExpFromPattern('');
                          setExpSubjectPattern('');
                          await loadTab('mail');
                          onNotify('Added email reply expectation', 'success');
                        },
                      );
                    }}
                  >
                    Add Expectation
                  </button>
                </div>
                {emailExpectations.map((exp) => (
                  <div key={exp.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>
                      <strong>{exp.label}</strong>
                      {exp.fromPattern ? <span className="gv-muted"> · from: {exp.fromPattern}</span> : null}
                      {exp.subjectPattern ? <span className="gv-muted"> · subject: {exp.subjectPattern}</span> : null}
                    </span>
                    <span className="gv-pill">{exp.matchedEmailId ? 'matched' : 'watching'}</span>
                  </div>
                ))}
              </div>
              <div className="gv-card">
                <div className="gv-row-wrap">
                  {MAIL_FOLDERS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className={`gv-btn ${mailFolder === f.id ? 'gv-btn-accent' : ''}`}
                      aria-pressed={mailFolder === f.id}
                      onClick={() => {
                        mailFolderRef.current = f.id;
                        emailReadGenRef.current += 1;
                        setSelectedEmail(null);
                        void loadTab('mail');
                      }}
                    >
                      {f.name}
                    </button>
                  ))}
                </div>
                <strong>{shownMailFolder.name} ({emails.length})</strong>
                {emails.length === 0 ? (
                  <div className="gv-muted">{shownMailFolder.whenEmpty}</div>
                ) : (
                  emails.map((em) => (
                    <div key={em.id} className="gv-card">
                      <div className="gv-row-between">
                        <strong>{em.subject}</strong>
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={async () => {
                            const reqClient = client;
                            if (!reqClient) return;
                            const reqHostGen = hostGenRef.current;
                            const reqGen = ++emailReadGenRef.current;
                            try {
                              const full = await reqClient.call<typeof selectedEmail>(
                                'email.read',
                                { id: em.id },
                              );
                              if (
                                reqGen === emailReadGenRef.current
                                && activeTabRef.current === 'mail'
                                && isCurrentHost(reqClient, reqHostGen)
                                && full
                              ) {
                                setSelectedEmail(full);
                              }
                            } catch (err) {
                              if (reqGen === emailReadGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                            }
                          }}
                        >
                          Read
                        </button>
                      </div>
                      <div className="gv-muted" style={{ fontSize: 12 }}>
                        {listsOwnMail ? `To: ${em.toAddr}` : `From: ${em.fromAddr}`}
                      </div>
                      <div>{em.body}</div>
                      <MailAttachments client={client} attachments={em.attachments} onNotify={onNotify} />
                    </div>
                  ))
                )}
                {selectedEmail && (
                  <div className="gv-card" style={{ borderColor: 'var(--accent)' }}>
                    <div className="gv-row-between">
                      <strong>{selectedEmail.subject}</strong>
                      <div className="gv-row">
                        {selectedEmail.folder !== 'drafts' && (
                          <button
                            type="button"
                            className="gv-btn"
                            onClick={() => {
                              setMailTo(selectedEmail.folder === 'sent' ? selectedEmail.toAddr ?? '' : selectedEmail.replyTo ?? selectedEmail.fromAddr);
                              setMailSubject(/^re:/i.test(selectedEmail.subject) ? selectedEmail.subject : `Re: ${selectedEmail.subject}`);
                              setAnsweredMail({ id: selectedEmail.id, subject: selectedEmail.subject });
                              const cameTo = mailSenders.find((s) => s.id === (selectedEmail.accountId === 'default' ? '' : selectedEmail.accountId ?? ''));
                              setMailFrom(cameTo?.id ?? null);
                              onNotify(
                                cameTo || !mailSenders[0]
                                  ? 'Prefilled reply composer'
                                  : `The account this mail is in cannot send. Your reply goes out from ${mailSenders[0].name}.`,
                                'info',
                              );
                            }}
                          >
                            Reply
                          </button>
                        )}
                        <button type="button" className="gv-btn" onClick={() => setSelectedEmail(null)}>Close</button>
                      </div>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
                      From: {selectedEmail.fromAddr}{selectedEmail.toAddr ? ` · To: ${selectedEmail.toAddr}` : ''}
                      {selectedEmail.replyTo ? ` · Reply to: ${selectedEmail.replyTo}` : ''}
                    </div>
                    <MailContent key={selectedEmail.id} client={client} body={selectedEmail.body} attachments={selectedEmail.attachments} onNotify={onNotify} />
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'occasions' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Add Date / Occasion</strong>
                <input className="gv-input" placeholder="Birthday / Anniversary..." value={occTitle} onChange={(e) => setOccTitle(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input" type="number" min={1} max={12} value={occMonth} onChange={(e) => setOccMonth(e.target.value)} placeholder="Month" />
                  <input className="gv-input" type="number" min={1} max={31} value={occDay} onChange={(e) => setOccDay(e.target.value)} placeholder="Day" />
                </div>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!occTitle.trim() || !occDateValid}
                  onClick={() => {
                    if (!occDateValid) {
                      onNotify('Enter a valid month (1-12) and day (1-31)', 'error');
                      return;
                    }
                    void runGuardedMutation(
                      (c) => c.call('occasions.save', { title: occTitle.trim(), month: parsedOccMonth, day: parsedOccDay }),
                      async () => {
                        setOccTitle('');
                        await loadTab();
                        onNotify('Saved occasion', 'success');
                      },
                    );
                  }}
                >
                  Save Occasion
                </button>

                <div className="gv-section-label" data-testid="occasion-plans-panel">Plans / Travel ({occasionPlans.length})</div>
                <input
                  className="gv-input"
                  aria-label="Plan title"
                  placeholder="Trip / plan title (e.g. Kyoto Autumn Trip)"
                  value={planTitle}
                  onChange={(e) => setPlanTitle(e.target.value)}
                />
                <div className="gv-row">
                  <input
                    className="gv-input"
                    type="date"
                    aria-label="Plan start date"
                    value={planStartIso}
                    onChange={(e) => setPlanStartIso(e.target.value)}
                  />
                  <input
                    className="gv-input"
                    type="date"
                    aria-label="Plan end date"
                    value={planEndIso}
                    onChange={(e) => setPlanEndIso(e.target.value)}
                  />
                </div>
                <input
                  className="gv-input"
                  aria-label="Plan destination"
                  placeholder="Destination (optional)"
                  value={planDestination}
                  onChange={(e) => setPlanDestination(e.target.value)}
                />
                <input
                  className="gv-input"
                  aria-label="Plan notes"
                  placeholder="Travel notes (optional)"
                  value={planNotes}
                  onChange={(e) => setPlanNotes(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!planTitle.trim() || !planStartIso.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('occasions.plans.save', {
                      title: planTitle.trim(),
                      startIso: planStartIso.trim(),
                      ...(planEndIso.trim() ? { endIso: planEndIso.trim() } : {}),
                      ...(planDestination.trim() ? { destination: planDestination.trim() } : {}),
                      ...(planNotes.trim() ? { notes: planNotes.trim() } : {}),
                    }),
                    async () => {
                      setPlanTitle('');
                      setPlanStartIso('');
                      setPlanEndIso('');
                      setPlanDestination('');
                      setPlanNotes('');
                      await loadTab('occasions');
                      onNotify('Saved travel plan', 'success');
                    },
                  )}
                >
                  Save Plan
                </button>
                {occasionPlans.map((pl) => (
                  <div key={pl.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{pl.title}</strong>
                      <div className="gv-muted" style={{ fontSize: 11 }}>
                        {pl.startIso.slice(0, 10)}{pl.endIso ? ` → ${pl.endIso.slice(0, 10)}` : ''}
                        {pl.destination ? ` · ${pl.destination}` : ''}
                        {pl.notes ? ` · ${pl.notes}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Delete plan ${pl.title}`}
                      onClick={() => setConfirmAction({
                        title: 'Delete Plan?',
                        message: `Delete saved travel/event plan "${pl.title}"?`,
                        confirmLabel: 'Delete Plan',
                        danger: true,
                        run: () => runGuardedMutation(
                          (c) => c.call('occasions.plans.delete', { id: pl.id }),
                          async () => {
                            await loadTab('occasions');
                            onNotify(`Deleted plan "${pl.title}"`, 'info');
                          },
                        ),
                      })}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="gv-card">
                <strong>Dates ({occasions.length})</strong>
                {occasions.map((o) => {
                  const isEditing = editingOccId === o.id;
                  const isGiftsOpen = giftsOccId === o.id;
                  return (
                    <div key={o.id} className="gv-card" style={{ padding: 8, gap: 6 }}>
                      <div className="gv-row-between">
                        <div>
                          <strong>{o.title}</strong>
                          <div className="gv-muted" style={{ fontSize: 11 }}>
                            {o.kind ?? 'other'}{o.actionKind ? ` · ${o.actionKind}` : ''}{o.notes ? ` · ${o.notes}` : ''}
                          </div>
                        </div>
                        <div className="gv-row" style={{ gap: 4 }}>
                          <span className="gv-pill">{o.month}/{o.day}</span>
                          <button
                            type="button"
                            className={`gv-btn ${isEditing ? 'gv-btn-accent' : ''}`}
                            aria-label={`Edit occasion ${o.title}`}
                            onClick={() => {
                              if (isEditing) {
                                setEditingOccId(null);
                              } else {
                                setEditingOccId(o.id);
                                setEditOccTitle(o.title);
                                setEditOccKind(o.kind ?? 'other');
                                setEditOccMonth(String(o.month));
                                setEditOccDay(String(o.day));
                                setEditOccActionKind(o.actionKind ?? 'remember-only');
                                setEditOccNotes(o.notes ?? '');
                              }
                            }}
                          >
                            {isEditing ? 'Cancel Edit' : 'Edit'}
                          </button>
                          <button
                            type="button"
                            className={`gv-btn ${isGiftsOpen ? 'gv-btn-accent' : ''}`}
                            aria-label={`Gifts for occasion ${o.title}`}
                            onClick={() => {
                              if (isGiftsOpen) {
                                giftsGenRef.current += 1;
                                setGiftsOccId(null);
                                setOccasionGifts([]);
                              } else {
                                setGiftsOccId(o.id);
                                setOccasionGifts([]);
                                void loadOccasionGifts(o.id);
                              }
                            }}
                          >
                            Gifts
                          </button>
                          <button
                            type="button"
                            className="gv-icon-btn"
                            aria-label={`Delete occasion ${o.title}`}
                            onClick={() => setConfirmAction({
                              title: 'Delete Occasion?',
                              message: `Delete saved occasion "${o.title}" (${o.month}/${o.day})?`,
                              confirmLabel: 'Delete',
                              danger: true,
                              run: () => runGuardedMutation(
                                (c) => c.call('occasions.delete', { id: o.id }),
                                async () => {
                                  if (editingOccId === o.id) setEditingOccId(null);
                                  if (giftsOccId === o.id) {
                                    giftsGenRef.current += 1;
                                    setGiftsOccId(null);
                                    setOccasionGifts([]);
                                  }
                                  await loadTab('occasions');
                                },
                              ),
                            })}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                      {isEditing && (
                        <div className="gv-dest-stack" style={{ gap: 6, marginTop: 4 }} data-testid={`occasion-edit-form-${o.id}`}>
                          <input
                            className="gv-input"
                            aria-label="Edit occasion title"
                            placeholder="Title"
                            value={editOccTitle}
                            onChange={(e) => setEditOccTitle(e.target.value)}
                          />
                          <div className="gv-row" style={{ gap: 6 }}>
                            <select
                              className="gv-select"
                              aria-label="Edit occasion kind"
                              value={editOccKind}
                              onChange={(e) => setEditOccKind(e.target.value as 'birthday' | 'anniversary' | 'holiday' | 'other')}
                            >
                              <option value="birthday">Birthday</option>
                              <option value="anniversary">Anniversary</option>
                              <option value="holiday">Holiday</option>
                              <option value="other">Other</option>
                            </select>
                            <select
                              className="gv-select"
                              aria-label="Edit occasion action kind"
                              value={editOccActionKind}
                              onChange={(e) => setEditOccActionKind(e.target.value as 'gift-giving' | 'remember-only' | 'neither')}
                            >
                              <option value="gift-giving">Gift-giving</option>
                              <option value="remember-only">Remember-only</option>
                              <option value="neither">Neither</option>
                            </select>
                          </div>
                          <div className="gv-row" style={{ gap: 6 }}>
                            <input
                              className="gv-input"
                              type="number"
                              min={1}
                              max={12}
                              aria-label="Edit occasion month"
                              value={editOccMonth}
                              onChange={(e) => setEditOccMonth(e.target.value)}
                            />
                            <input
                              className="gv-input"
                              type="number"
                              min={1}
                              max={31}
                              aria-label="Edit occasion day"
                              value={editOccDay}
                              onChange={(e) => setEditOccDay(e.target.value)}
                            />
                          </div>
                          <input
                            className="gv-input"
                            aria-label="Edit occasion notes"
                            placeholder="Notes (optional)"
                            value={editOccNotes}
                            onChange={(e) => setEditOccNotes(e.target.value)}
                          />
                          <div className="gv-row" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="gv-btn gv-btn-accent"
                              disabled={!editOccTitle.trim() || !editOccDateValid}
                              onClick={() => {
                                if (!editOccDateValid) {
                                  onNotify('Enter a valid month (1-12) and day (1-31)', 'error');
                                  return;
                                }
                                void runGuardedMutation(
                                  (c) => c.call('occasions.edit', {
                                    id: o.id,
                                    title: editOccTitle.trim(),
                                    kind: editOccKind,
                                    month: parsedEditOccMonth,
                                    day: parsedEditOccDay,
                                    actionKind: editOccActionKind,
                                    notes: editOccNotes.trim(),
                                  }),
                                  async () => {
                                    setEditingOccId(null);
                                    await loadTab('occasions');
                                    onNotify(`Updated occasion "${editOccTitle.trim()}"`, 'success');
                                  },
                                );
                              }}
                            >
                              Save Changes
                            </button>
                            <button type="button" className="gv-btn" onClick={() => setEditingOccId(null)}>Cancel</button>
                          </div>
                        </div>
                      )}
                      {isGiftsOpen && (
                        <div className="gv-dest-stack" style={{ gap: 6, marginTop: 4 }} data-testid={`occasion-gifts-panel-${o.id}`}>
                          <div className="gv-section-label">Gift History ({occasionGifts.length})</div>
                          {occasionGifts.length === 0 ? (
                            <div className="gv-muted" style={{ fontSize: 12 }}>No gifts recorded for this occasion yet.</div>
                          ) : (
                            occasionGifts.map((g) => (
                              <div key={g.id} className="gv-row-between" style={{ fontSize: 12 }}>
                                <span>
                                  <span className="gv-pill">{g.year}</span> <strong>{g.item}</strong>
                                  {g.notes ? <span className="gv-muted"> · {g.notes}</span> : null}
                                </span>
                                {g.priceUsd !== undefined && <span className="gv-muted">${g.priceUsd.toFixed(2)}</span>}
                              </div>
                            ))
                          )}
                          <div className="gv-row-wrap" style={{ gap: 6 }}>
                            <input
                              className="gv-input"
                              type="number"
                              min={2000}
                              max={2200}
                              style={{ width: 88 }}
                              aria-label="Gift year"
                              placeholder="Year"
                              value={giftYear}
                              onChange={(e) => setGiftYear(e.target.value)}
                            />
                            <input
                              className="gv-input"
                              style={{ flex: 1 }}
                              aria-label="Gift item"
                              placeholder="Gift item (e.g. Espresso grinder)"
                              value={giftItem}
                              onChange={(e) => setGiftItem(e.target.value)}
                            />
                            <input
                              className="gv-input"
                              type="number"
                              min={0}
                              step="0.01"
                              style={{ width: 96 }}
                              aria-label="Gift price USD"
                              placeholder="Price $"
                              value={giftPrice}
                              onChange={(e) => setGiftPrice(e.target.value)}
                            />
                          </div>
                          <div className="gv-row" style={{ gap: 6 }}>
                            <input
                              className="gv-input"
                              style={{ flex: 1 }}
                              aria-label="Gift notes"
                              placeholder="Gift notes (optional)"
                              value={giftNotes}
                              onChange={(e) => setGiftNotes(e.target.value)}
                            />
                            <button
                              type="button"
                              className="gv-btn gv-btn-accent"
                              disabled={!giftItem.trim() || !giftYearValid || !giftPriceValid}
                              onClick={() => {
                                if (!giftYearValid || !giftPriceValid) {
                                  onNotify('Enter a valid gift year (2000-2200) and non-negative price', 'error');
                                  return;
                                }
                                void runGuardedMutation(
                                  (c) => c.call('occasions.gifts.add', {
                                    occasionId: o.id,
                                    year: parsedGiftYear,
                                    item: giftItem.trim(),
                                    ...(parsedGiftPrice !== undefined ? { priceUsd: parsedGiftPrice } : {}),
                                    ...(giftNotes.trim() ? { notes: giftNotes.trim() } : {}),
                                  }),
                                  async () => {
                                    setGiftItem('');
                                    setGiftPrice('');
                                    setGiftNotes('');
                                    await loadOccasionGifts(o.id);
                                    onNotify('Recorded gift', 'success');
                                  },
                                );
                              }}
                            >
                              Add Gift
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'checkins' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Log Operator Check-In</strong>
                <input className="gv-input" placeholder="Mood (focused, energized, tired...)" value={ciMood} onChange={(e) => setCiMood(e.target.value)} />
                <textarea className="gv-input" rows={3} placeholder="Daily status or focus note..." value={ciNote} onChange={(e) => setCiNote(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ciNote.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('checkins.record', {
                      ...(ciMood.trim() ? { mood: ciMood.trim() } : {}),
                      note: ciNote.trim(),
                    }),
                    async () => {
                      setCiNote('');
                      await loadTab();
                      onNotify('Recorded check-in', 'success');
                    },
                  )}
                >
                  Save Check-In
                </button>
              </div>
              <div className="gv-card">
                <strong>Recent Check-Ins ({checkins.length})</strong>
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
                            message: 'Permanently delete this operator check-in entry?',
                            confirmLabel: 'Delete',
                            danger: true,
                            run: () => runGuardedMutation((reqClient) => reqClient.call('checkins.delete', { id: c.id }), () => loadTab()),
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
                <strong>Register a Card</strong>
                <p className="gv-muted" style={{ fontSize: 12 }}>First its name, last four digits, expiry date and spending limit. The full number and the CVV come after that.</p>
                <input className="gv-input" placeholder="Profile label (e.g. Ops Card)" value={payLabel} onChange={(e) => setPayLabel(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input" placeholder="Brand (Visa)" value={payBrand} onChange={(e) => setPayBrand(e.target.value)} />
                  <input className="gv-input" placeholder="Last 4 digits" maxLength={4} value={payLast4} onChange={(e) => setPayLast4(e.target.value.replace(/\D/g, '').slice(0, 4))} />
                </div>
                <CardExpiryFields cardName="the new card" value={payExpiry} onChange={setPayExpiry} />
                <input className="gv-input" type="number" min={1} placeholder="Spend limit USD" value={payLimit} onChange={(e) => setPayLimit(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!payLabel.trim() || payLast4.length !== 4 || !isCurrentExpiry(payExpiry) || !payLimitValid}
                  onClick={() => {
                    if (!payLimitValid) {
                      onNotify('Spend limit must be a positive USD amount', 'error');
                      return;
                    }
                    void runGuardedMutation(
                      (c) => c.call('payments.registerProfile', {
                        label: payLabel.trim(),
                        brand: payBrand.trim() || 'Card',
                        last4: payLast4,
                        ...payExpiry,
                        spendLimitUsd: parsedPayLimit,
                      }),
                      async () => {
                        setPayLabel(''); setPayLast4(''); setPayExpiry(NO_EXPIRY);
                        await loadTab();
                        onNotify('Registered the card. Now store its number and CVV.', 'success');
                      },
                    );
                  }}
                >
                  Register Profile
                </button>
                {cards.length > 0 && (
                  <>
                    <div className="gv-section-label">Card Number and CVV</div>
                    <p className="gv-muted" style={{ fontSize: 12 }}>Both are stored encrypted and go only into the payment page of a shop the agent buys from. The agent never sees them. Enter them on this machine: a paired phone or the relay isn't accepted.</p>
                    <select
                      className="gv-input"
                      value={cardVaultProfileId}
                      onChange={(e) => {
                        setCardVaultProfileId(e.target.value);
                        setCardVaultStatus('');
                        const card = cards.find((c) => c.id === e.target.value);
                        setCardVaultExpiry(card ? { expMonth: card.expMonth, expYear: card.expYear } : NO_EXPIRY);
                      }}
                    >
                      <option value="">Select profile…</option>
                      {cards.map((c) => (
                        <option key={c.id} value={c.id}>{c.label} (•••• {c.last4})</option>
                      ))}
                    </select>
                    <input className="gv-input" placeholder="Cardholder name" value={cardVaultHolder} onChange={(e) => setCardVaultHolder(e.target.value)} />
                    <input className="gv-input" type="password" autoComplete="off" placeholder="Card number (12–19 digits, matching last4)" value={cardVaultNumber} onChange={(e) => setCardVaultNumber(e.target.value.replace(/[^\d\s-]/g, ''))} />
                    <CardExpiryFields cardName="the card to store" value={cardVaultExpiry} onChange={setCardVaultExpiry} />
                    <div className="gv-row">
                      <input className="gv-input" type="password" autoComplete="off" placeholder="CVV" maxLength={4} value={cardVaultCvv} onChange={(e) => setCardVaultCvv(e.target.value.replace(/\D/g, '').slice(0, 4))} />
                      <input className="gv-input" placeholder="Postal code (optional)" value={cardVaultPostal} onChange={(e) => setCardVaultPostal(e.target.value)} />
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
                            (c) => c.call('payments.card.set', {
                              profileId: targetCard.id,
                              number: num,
                              cardholderName: cardVaultHolder.trim(),
                              ...cardVaultExpiry,
                              ...(cardVaultPostal.trim() ? { postalCode: cardVaultPostal.trim() } : {}),
                              ...(cvv.trim() ? { securityCode: cvv.trim() } : {}),
                            }),
                            async () => {
                              setCardVaultNumber(''); setCardVaultCvv('');
                              setCardVaultHolder(''); setCardVaultPostal('');
                              setCardVaultStatus(`Stored encrypted card material for ${targetCard.label}`);
                              await loadTab('payments');
                              onNotify(`Vaulted encrypted card for ${targetCard.label}`, 'success');
                            },
                          );
                        }}
                      >
                        Vault Card Material
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!cardVaultProfileId}
                        onClick={() => void runGuardedMutation(
                          (c) => c.call<{ hasStoredCard: boolean; hasSecurityCode: boolean; last4?: string }>('payments.card.status', { profileId: cardVaultProfileId }),
                          (res) => {
                            setCardVaultStatus(res.hasStoredCard
                              ? `Encrypted card stored (•••• ${res.last4 ?? '****'}), ${res.hasSecurityCode ? 'with its CVV' : 'the CVV is missing'}`
                              : 'No encrypted card material stored');
                          },
                        )}
                      >
                        Check Vault Status
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!cardVaultProfileId}
                        onClick={() => void runGuardedMutation(
                          (c) => c.call('payments.card.delete', { profileId: cardVaultProfileId }),
                          async () => {
                            setCardVaultStatus('Deleted vaulted card material');
                            await loadTab('payments');
                            onNotify('Deleted vaulted card material', 'info');
                          },
                        )}
                      >
                        Delete Vaulted Card
                      </button>
                    </div>
                    {cardVaultStatus && <div className="gv-muted" style={{ fontSize: 12 }}>{cardVaultStatus}</div>}
                  </>
                )}
              </div>
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Purchase Approval Windows ({purchaseWindows.filter((w) => w.state === 'pending_approval').length} pending)</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('payments')}>Refresh</button>
                </div>
                {purchaseWindows.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No active or recent purchase approval windows.</div>
                ) : (
                  purchaseWindows.filter((w, i) => i < 10 || w.state === 'pending_approval' || w.unconfirmedPurchaseId).map((w) => (
                    <div key={w.id} className="gv-card" style={{ padding: 8, gap: 6, fontSize: 12 }}>
                      <div className="gv-row-between">
                        <span>
                          <strong>{w.merchantName}</strong> <span className="gv-muted">({w.merchantDomain})</span> · <strong>${w.amountUsd.toFixed(2)} {w.currency}</strong>
                        </span>
                        <div className="gv-row" style={{ gap: 4 }}>
                          <span className={`gv-pill ${w.state === 'pending_approval' ? 'gv-pill-warn' : ''}`}>{w.state}</span>
                        </div>
                      </div>
                      <div className="gv-muted">{w.summary}</div>
                      {w.state === 'pending_approval' && (
                        <div>
                          {w.buysAt !== undefined
                            ? `Without an answer the agent buys it by itself at ${clockTime(w.buysAt)}.`
                            : `Bought only if you confirm it by ${clockTime(w.expiresAt)}.`}
                        </div>
                      )}
                      {w.unconfirmedPurchaseId && !CANCELLABLE_PAYMENT_WINDOW_STATES.has(w.state) && (
                        <div className="gv-row-between" style={{ gap: 6 }}>
                          <span>The order was sent, but the shop's answer didn't confirm it. It counts toward the limit.</span>
                          <button
                            type="button"
                            className="gv-btn"
                            aria-label={`Remove the purchase at ${w.merchantName}, it was not placed`}
                            onClick={() => void runGuardedMutation(
                              (c) => c.call('payments.removePurchase', { id: w.unconfirmedPurchaseId }),
                              async () => {
                                setBudgetView(null);
                                await loadTab('payments');
                                onNotify(`The purchase at ${w.merchantName} no longer counts`, 'info');
                              },
                            )}
                          >
                            It wasn't placed
                          </button>
                        </div>
                      )}
                      {(w.state === 'pending_approval' || CANCELLABLE_PAYMENT_WINDOW_STATES.has(w.state)) && (
                        <div className="gv-row-wrap" style={{ gap: 6 }}>
                          {w.state === 'pending_approval' && (
                            <>
                              <button
                                type="button"
                                className="gv-btn gv-btn-accent"
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('payments.windows.approve', { windowId: w.id }),
                                  async () => {
                                    await loadTab('payments');
                                    onNotify(`Approved purchase window for ${w.merchantName}`, 'success');
                                  },
                                )}
                              >
                                Approve Purchase
                              </button>
                              <button
                                type="button"
                                className="gv-btn gv-btn-danger"
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('payments.windows.deny', { windowId: w.id }),
                                  async () => {
                                    await loadTab('payments');
                                    onNotify(`Denied purchase window for ${w.merchantName}`, 'info');
                                  },
                                )}
                              >
                                Deny Purchase
                              </button>
                            </>
                          )}
                          {CANCELLABLE_PAYMENT_WINDOW_STATES.has(w.state) && (
                            <button
                              type="button"
                              className="gv-btn"
                              aria-label={`Cancel purchase window for ${w.merchantName}`}
                              onClick={() => void runGuardedMutation(
                                (c) => c.call('payments.windows.cancel', { windowId: w.id }),
                                async () => {
                                  await loadTab('payments');
                                  onNotify(`Cancelled purchase window for ${w.merchantName}`, 'info');
                                },
                              )}
                            >
                              Cancel Window
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}

                <div className="gv-section-label">Cards ({cards.length})</div>
                <div className="gv-row">
                  <input className="gv-input" type="number" min={1} style={{ width: 100 }} value={payCheckAmt} onChange={(e) => setPayCheckAmt(e.target.value)} placeholder="USD" />
                  <span className="gv-muted" style={{ fontSize: 12 }}>Test spend-cap amount</span>
                </div>
                {cards.some((c) => c.hasStoredCard && !c.hasSecurityCode) && (
                  <div className="gv-muted" style={{ fontSize: 12 }}>Most shops ask for the CVV. Enter it once; it is stored encrypted with the card.</div>
                )}
                {cards.map((c) => (
                  <div key={c.id} className="gv-row-between" style={{ flexWrap: 'wrap' }}>
                    <span>{c.label} · •••• {c.last4} · expires {formatExpiry(c)} <span className="gv-pill">Cap ${c.spendLimitUsd}</span></span>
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
                              setPayCheckResult(`${c.label}: ${res.allowed ? 'ALLOWED' : 'BLOCKED'} — ${res.reason}`);
                            }
                          } catch (err) {
                            if (reqGen === payCheckGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        }}
                      >
                        Check Cap
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          const reqGen = ++budgetGenRef.current;
                          try {
                            const status = await reqClient.call<{
                              dailySpentUsd: number;
                              monthlySpentUsd: number;
                              recent: Array<{ id: string; merchant: string; amountUsd: number; createdAt: number; unconfirmed?: boolean }>;
                            }>('payments.budgetStatus', { profileId: c.id });
                            if (reqGen === budgetGenRef.current && activeTabRef.current === 'payments' && isCurrentHost(reqClient, reqHostGen)) {
                              setBudgetView({ profileLabel: c.label, ...status });
                            }
                          } catch (err) {
                            if (reqGen === budgetGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        }}
                      >
                        Budget
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Delete payment profile ${c.label}`}
                        onClick={() => setConfirmAction({
                          title: 'Delete Payment Profile?',
                          message: `Permanently delete the card "${c.label}" (•••• ${c.last4})${c.hasStoredCard ? ', with its stored number and CVV' : ''}?`,
                          confirmLabel: 'Delete Profile',
                          danger: true,
                          run: () => runGuardedMutation(
                            (reqClient) => reqClient.call('payments.deleteProfile', { id: c.id }),
                            async () => {
                              budgetGenRef.current += 1;
                              payCheckGenRef.current += 1;
                              setBudgetView(null);
                              setPayCheckResult('');
                              setRuleProfileId((prev) => (prev === c.id ? '' : prev));
                              await loadTab();
                              onNotify(`Deleted payment profile ${c.label}`, 'info');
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
                          (reqClient) => reqClient.call('payments.card.setSecurityCode', { profileId: c.id, securityCode }),
                          async () => {
                            done();
                            setCardVaultStatus('');
                            await loadTab('payments');
                            onNotify(`Stored the CVV of ${c.label}`, 'success');
                          },
                        )}
                      />
                    )}
                  </div>
                ))}
                {payCheckResult &&<div className="gv-pill">{payCheckResult}</div>}
                {budgetView && (
                  <div className="gv-card">
                    <div className="gv-row-between">
                      <strong>Budget Status: {budgetView.profileLabel}</strong>
                      <button type="button" className="gv-btn" onClick={() => setBudgetView(null)}>Close</button>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Daily spent: ${budgetView.dailySpentUsd.toFixed(2)} · Monthly spent: ${budgetView.monthlySpentUsd.toFixed(2)}
                    </div>
                    {budgetView.recent.length === 0 ? (
                      <div className="gv-muted" style={{ fontSize: 12 }}>No recorded purchases yet.</div>
                    ) : (
                      budgetView.recent.slice(0, 5).map((r) => (
                        <div key={r.id} className="gv-row-between" style={{ fontSize: 12 }}>
                          <span>{r.merchant}{r.unconfirmed ? ' (not confirmed)' : ''}</span>
                          <span>${r.amountUsd.toFixed(2)}</span>
                        </div>
                      ))
                    )}
                  </div>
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
                        setTypedPurchaseWait(null);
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

                <div className="gv-section-label">Shipping Addresses ({addresses.length})</div>
                <div className="gv-row-wrap">
                  <input className="gv-input" placeholder="Label (Home)" value={addrLabel} onChange={(e) => setAddrLabel(e.target.value)} />
                  <input className="gv-input" placeholder="Recipient" value={addrRecipient} onChange={(e) => setAddrRecipient(e.target.value)} />
                  <input className="gv-input" placeholder="Street" value={addrStreet} onChange={(e) => setAddrStreet(e.target.value)} />
                  <input className="gv-input" placeholder="City" value={addrCity} onChange={(e) => setAddrCity(e.target.value)} />
                  <input className="gv-input" placeholder="State/Region" value={addrRegion} onChange={(e) => setAddrRegion(e.target.value)} />
                  <input className="gv-input" placeholder="Postal" value={addrPostal} onChange={(e) => setAddrPostal(e.target.value)} />
                  <input className="gv-input" placeholder="Country" value={addrCountry} onChange={(e) => setAddrCountry(e.target.value)} />
                </div>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!addrLabel.trim() || !addrRecipient.trim() || !addrStreet.trim() || !addrCity.trim() || !addrRegion.trim() || !addrPostal.trim() || !addrCountry.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('payments.addresses.add', {
                      label: addrLabel.trim(),
                      recipient: addrRecipient.trim(),
                      street: addrStreet.trim(),
                      city: addrCity.trim(),
                      region: addrRegion.trim(),
                      postalCode: addrPostal.trim(),
                      country: addrCountry.trim(),
                    }),
                    async () => {
                      setAddrLabel(''); setAddrRecipient(''); setAddrStreet(''); setAddrCity(''); setAddrRegion(''); setAddrPostal('');
                      await loadTab();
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

                <div className="gv-section-label">Standing Merchant Rules ({standingRules.length})</div>
                <div className="gv-muted" style={{ fontSize: 12 }}>At Max and YOLO, a purchase above the amount at one of these shops is bought only if you confirm it. For other shops only the card's limit counts.</div>
                <div className="gv-row-wrap">
                  <input className="gv-input" placeholder="Shop domain (e.g. shop.example.com)"value={ruleMerchant} onChange={(e) => setRuleMerchant(e.target.value)} />
                  <input className="gv-input" type="number" min={1} style={{ width: 90 }} placeholder="Max $" value={ruleMaxAmt} onChange={(e) => setRuleMaxAmt(e.target.value)} />
                  <select className="gv-select" value={ruleProfileId} onChange={(e) => setRuleProfileId(e.target.value)}>
                    <option value="">Select card...</option>
                    {cards.map((c) => <option key={c.id} value={c.id}>{c.label} (•••• {c.last4})</option>)}
                  </select>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!ruleMerchant.trim() || !ruleProfileId || !Number.isFinite(Number(ruleMaxAmt)) || Number(ruleMaxAmt) <= 0}
                    onClick={() => {
                      const maxAmountUsd = Number(ruleMaxAmt);
                      if (!Number.isFinite(maxAmountUsd) || maxAmountUsd <= 0) {
                        onNotify('Standing rule max amount must be a positive number', 'error');
                        return;
                      }
                      void runGuardedMutation(
                        (c) => c.call('payments.standing.add', {
                          merchantPattern: ruleMerchant.trim(),
                          maxAmountUsd,
                          profileId: ruleProfileId,
                        }),
                        async () => {
                          setRuleMerchant('');
                          await loadTab();
                          onNotify('Added standing merchant rule', 'success');
                        },
                      );
                    }}
                  >
                    Add Rule
                  </button>
                </div>
                {standingRules.map((r) => (
                  <div key={r.id} className="gv-muted" style={{ fontSize: 12 }}>
                    <code>{r.merchantPattern}</code> — max ${r.maxAmountUsd.toFixed(2)}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'home' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Configure Home Assistant</strong>
                <input className="gv-input" placeholder="http://homeassistant.local:8123" value={haUrl} onChange={(e) => setHaUrl(e.target.value)} />
                <input className="gv-input" type="password" placeholder="Long-lived access token" value={haToken} onChange={(e) => setHaToken(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!haUrl.trim() || !haToken.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('ha.configure', { baseUrl: haUrl.trim(), token: haToken.trim() }),
                    async () => {
                      setHaToken('');
                      await loadTab();
                      onNotify('Configured Home Assistant', 'success');
                    },
                  )}
                >
                  Save &amp; Connect
                </button>
                <div className="gv-section-label">Call Service</div>
                <div className="gv-row">
                  <input className="gv-input" placeholder="domain (light)" value={haDomain} onChange={(e) => setHaDomain(e.target.value)} />
                  <input className="gv-input" placeholder="service (toggle)" value={haService} onChange={(e) => setHaService(e.target.value)} />
                </div>
                <input className="gv-input" placeholder="entity_id (light.office)" value={haEntityId} onChange={(e) => setHaEntityId(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={callingHaService || !haDomain.trim() || !haService.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || callingHaServiceRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    callingHaServiceRef.current = true;
                    setCallingHaService(true);
                    try {
                      await reqClient.call('ha.callService', {
                        domain: haDomain.trim(),
                        service: haService.trim(),
                        data: haEntityId.trim() ? { entity_id: haEntityId.trim() } : {},
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Called ${haDomain}.${haService}`, 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        callingHaServiceRef.current = false;
                        setCallingHaService(false);
                      }
                    }
                  }}
                >
                  {callingHaService ? 'Calling…' : 'Call Service'}
                </button>
              </div>
              <HaEntityList entities={haStates} />
            </div>
          )}

          {tab === 'profile' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Owner Profile (Local Only — Anonymized on Export)</strong>
                <input className="gv-input" placeholder="Display Name (required)" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
                <input className="gv-input" placeholder="Email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} />
                <input className="gv-input" placeholder="Timezone (e.g. America/Chicago)" value={ownerTz} onChange={(e) => setOwnerTz(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ownerName.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call<typeof storedOwner>('owner.update', {
                      ...(ownerName.trim() !== (storedOwner.displayName ?? '') ? { displayName: ownerName.trim() } : {}),
                      ...(ownerEmail.trim() !== (storedOwner.email ?? '') ? { email: ownerEmail.trim() } : {}),
                      ...(ownerTz.trim() !== (storedOwner.timezone ?? '') ? { timezone: ownerTz.trim() } : {}),
                    }),
                    (saved) => {
                      setStoredOwner(saved);
                      onNotify('Saved owner profile', 'success');
                    },
                  )}
                >
                  Save Owner Profile
                </button>
              </div>
              <div className="gv-card" data-testid="owner-notes-panel">
                <div className="gv-row-between">
                  <strong>Owner Notes ({ownerNotes.length})</strong>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void runGuardedMutation(
                      (c) => c.call<{ undoneId?: string | null }>('owner.undo', {}),
                      async (res) => {
                        await reloadOwnerNotes();
                        onNotify(
                          res?.undoneId ? `Undid owner note ${res.undoneId}` : 'No owner notes to undo',
                          res?.undoneId ? 'info' : 'info',
                        );
                      },
                    )}
                  >
                    Undo Last Change
                  </button>
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  <select
                    className="gv-select"
                    aria-label="Owner note section"
                    value={ownerNoteSection}
                    onChange={(e) => setOwnerNoteSection(e.target.value as typeof ownerNoteSection)}
                  >
                    <option value="preferences">preferences</option>
                    <option value="work">work</option>
                    <option value="routines">routines</option>
                    <option value="relationships">relationships</option>
                    <option value="addresses">addresses</option>
                    <option value="general">general</option>
                  </select>
                  <select
                    className="gv-select"
                    aria-label="Owner note disclosure"
                    value={ownerNoteDisclosure}
                    onChange={(e) => setOwnerNoteDisclosure(e.target.value as typeof ownerNoteDisclosure)}
                  >
                    <option value="auto">disclosure: auto</option>
                    <option value="open">open</option>
                    <option value="closed">closed</option>
                  </select>
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Owner note text"
                    placeholder="Add preference, routine, or private note..."
                    value={ownerNoteText}
                    onChange={(e) => setOwnerNoteText(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!ownerNoteText.trim()}
                    onClick={() => void runGuardedMutation(
                      (c) => c.call('owner.notes.add', {
                        section: ownerNoteSection,
                        text: ownerNoteText.trim(),
                        ...(ownerNoteDisclosure !== 'auto' ? { disclosure: ownerNoteDisclosure } : {}),
                      }),
                      async () => {
                        setOwnerNoteText((typed) => (typed === ownerNoteText ? '' : typed));
                        await reloadOwnerNotes();
                        onNotify('Added owner note', 'success');
                      },
                    )}
                  >
                    Add Note
                  </button>
                </div>
                {ownerNotes.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No owner notes saved yet.</div>
                ) : (
                  ownerNotes.map((n) => (
                    <div key={n.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                      <div style={{ minWidth: 0 }}>
                        <span className="gv-pill">{n.section}</span>{' '}
                        <span className="gv-pill">{n.disclosure}</span>{' '}
                        <span>{n.text}</span>
                      </div>
                      <button
                        type="button"
                        className="gv-btn"
                        aria-label={`Undo owner note ${n.id}`}
                        onClick={() => void runGuardedMutation(
                          (c) => c.call('owner.undo', { noteId: n.id }),
                          async () => {
                            await reloadOwnerNotes();
                            onNotify('Removed owner note', 'info');
                          },
                        )}
                      >
                        Undo
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger={confirmAction?.danger}
        alternative={confirmAction?.alternative && {
          label: confirmAction.alternative.label,
          onChoose: () => {
            const pending = confirmAction.alternative;
            setConfirmAction(null);
            if (pending) void pending.run();
          },
        }}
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
