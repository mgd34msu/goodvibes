import { useEffect, useRef, useState } from 'react';
import { Calendar, CreditCard, Gift, Heart, Home, Mail, Send, Trash2, User } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';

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

  const [emails, setEmails] = useState<Array<{ id: string; fromAddr: string; subject: string; body: string }>>([]);
  const [selectedEmail, setSelectedEmail] = useState<{ id: string; fromAddr: string; toAddr?: string; subject: string; body: string; createdAt?: number } | null>(null);
  const [events, setEvents] = useState<Array<{ id: string; title: string; startIso: string; endIso: string; location?: string }>>([]);
  const [occasions, setOccasions] = useState<Array<{ id: string; title: string; month: number; day: number }>>([]);
  const [checkins, setCheckins] = useState<Array<{ id: string; mood?: string; note: string; createdAt: number }>>([]);
  const [cards, setCards] = useState<Array<{ id: string; label: string; last4: string; spendLimitUsd: number }>>([]);
  const [addresses, setAddresses] = useState<Array<{ id: string; label: string; recipient: string; street: string; city: string; region: string; postalCode: string; country: string }>>([]);
  const [standingRules, setStandingRules] = useState<Array<{ id: string; merchantPattern: string; maxAmountUsd: number; profileId: string }>>([]);
  const [budgetView, setBudgetView] = useState<{ profileLabel: string; dailySpentUsd: number; monthlySpentUsd: number; recent: Array<{ id: string; merchant: string; amountUsd: number; createdAt: number }> } | null>(null);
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
  const [haStates, setHaStates] = useState<Array<{ entity_id: string; state: string }>>([]);

  // Quick-add form states
  const [evTitle, setEvTitle] = useState('');
  const [evStart, setEvStart] = useState(() => new Date(Date.now() + 3_600_000).toISOString().slice(0, 16));
  const [occTitle, setOccTitle] = useState('');
  const [occMonth, setOccMonth] = useState('1');
  const [occDay, setOccDay] = useState('1');
  const [ciNote, setCiNote] = useState('');
  const [ciMood, setCiMood] = useState('focused');
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerTz, setOwnerTz] = useState('');
  const [mailTo, setMailTo] = useState('');
  const [mailSubject, setMailSubject] = useState('');
  const [mailBody, setMailBody] = useState('');
  const [calView, setCalView] = useState<'agenda' | 'month'>('month');
  const [calMonthOffset, setCalMonthOffset] = useState(0);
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
  const loadGenRef = useRef(0);

  const loadTab = async (): Promise<void> => {
    if (!client) return;
    const targetTab = tab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'mail') {
        const res = await client.call<{ messages: typeof emails }>('email.list', {});
        if (reqGen !== loadGenRef.current) return;
        setEmails(res.messages ?? []);
      } else if (targetTab === 'calendar') {
        const fromIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
        const toIso = new Date(Date.now() + 365 * 86_400_000).toISOString();
        const res = await client.call<{ events: typeof events }>('calendar.range', { fromIso, toIso });
        if (reqGen !== loadGenRef.current) return;
        setEvents(res.events ?? []);
      } else if (targetTab === 'occasions') {
        const res = await client.call<{ occasions: typeof occasions }>('occasions.list', {});
        if (reqGen !== loadGenRef.current) return;
        setOccasions(res.occasions ?? []);
      } else if (targetTab === 'checkins') {
        const res = await client.call<{ checkins: typeof checkins }>('checkins.list', {});
        if (reqGen !== loadGenRef.current) return;
        setCheckins(res.checkins ?? []);
      } else if (targetTab === 'payments') {
        const [profRes, addrRes, ruleRes] = await Promise.all([
          client.call<{ profiles: typeof cards }>('payments.listProfiles', {}),
          client.call<{ addresses: typeof addresses }>('payments.addresses.list', {}).catch(() => ({ addresses: [] })),
          client.call<{ rules: typeof standingRules }>('payments.standing.list', {}).catch(() => ({ rules: [] })),
        ]);
        if (reqGen !== loadGenRef.current) return;
        setCards(profRes.profiles ?? []);
        setAddresses(addrRes.addresses ?? []);
        setStandingRules(ruleRes.rules ?? []);
        if (!ruleProfileId && profRes.profiles?.[0]) setRuleProfileId(profRes.profiles[0].id);
      } else if (targetTab === 'profile') {
        const res = await client.call<{ profile: { displayName?: string; email?: string; timezone?: string } | null }>('owner.get', {});
        if (reqGen !== loadGenRef.current) return;
        setOwnerName(res.profile?.displayName ?? '');
        setOwnerEmail(res.profile?.email ?? '');
        setOwnerTz(res.profile?.timezone ?? '');
      } else if (targetTab === 'home') {
        try {
          const res = await client.call<{ states: typeof haStates }>('ha.states', {});
          if (reqGen !== loadGenRef.current) return;
          setHaStates(res.states ?? []);
        } catch (err) {
          if (reqGen !== loadGenRef.current) return;
          if (isRpcNotFound(err)) throw err;
          // Home Assistant not configured yet (module IS enabled)
          setHaStates([]);
        }
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current) return;
      if (isRpcNotFound(err)) setDisabledMod(PERSONAL_MODS[targetTab]);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, client]);

  const enableMod = async (modId: string): Promise<void> => {
    if (!client) return;
    try {
      await client.call('modules.setEnabled', { moduleId: modId, enabled: true });
      onNotify(`Enabled ${modId}`, 'success');
      await loadTab();
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><User size={18} /> Personal Operations</h2>
          <div className="gv-muted">Mail, calendar, occasions, check-ins, tokenized payment caps, smart home, and owner profile.</div>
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
                  disabled={!evTitle.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const start = new Date(evStart);
                      const end = new Date(start.getTime() + 3_600_000);
                      await client.call('calendar.upsert', {
                        title: evTitle.trim(),
                        startIso: start.toISOString(),
                        endIso: end.toISOString(),
                      });
                      setEvTitle('');
                      await loadTab();
                      onNotify('Created calendar event', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Add Event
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
                        if (!client) return;
                        try {
                          const res = await client.call<{ ics: string }>('calendar.exportIcs', {});
                          const blob = new Blob([res.ics], { type: 'text/calendar' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = 'goodvibes-calendar.ics';
                          a.click();
                          setTimeout(() => URL.revokeObjectURL(url), 1000);
                          onNotify('Exported calendar ICS', 'success');
                        } catch (err) { onNotify(errMsg(err), 'error'); }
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
                  const eventDays = new Set(
                    events
                      .map((ev) => new Date(ev.startIso))
                      .filter((d) => d.getFullYear() === year && d.getMonth() === month)
                      .map((d) => d.getDate()),
                  );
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
                {events.map((e) => (
                  <div key={e.id} className="gv-card">
                    <div className="gv-row-between">
                      <div>
                        <strong>{e.title}</strong>
                        <div className="gv-muted" style={{ fontSize: 12 }}>{new Date(e.startIso).toLocaleString()}</div>
                      </div>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Delete event"
                        onClick={() => void client?.call('calendar.delete', { id: e.id }).then(loadTab).catch((err) => onNotify(errMsg(err), 'error'))}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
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
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const res = await client.call<{ synced: number; provider: string }>('email.sync', { limit: 15 });
                        await loadTab();
                        onNotify(`Synced ${res.synced} message(s) (${res.provider})`, 'success');
                      } catch (err) { onNotify(errMsg(err), 'error'); }
                    }}
                  >
                    Sync Inbox
                  </button>
                </div>
                <input className="gv-input" placeholder="To (recipient@example.com)" value={mailTo} onChange={(e) => setMailTo(e.target.value)} />
                <input className="gv-input" placeholder="Subject" value={mailSubject} onChange={(e) => setMailSubject(e.target.value)} />
                <textarea className="gv-input" rows={4} placeholder="Message body..." value={mailBody} onChange={(e) => setMailBody(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!mailTo.trim() || !mailSubject.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('email.send', { to: mailTo.trim(), subject: mailSubject.trim(), body: mailBody });
                      setMailTo(''); setMailSubject(''); setMailBody('');
                      await loadTab();
                      onNotify('Sent email', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  <Send size={13} /> Send Email
                </button>
              </div>
              <div className="gv-card">
                <strong>Inbox ({emails.length})</strong>
                {emails.length === 0 ? (
                  <div className="gv-muted">No messages ingested yet. Inbound email automatically taints session exposure.</div>
                ) : (
                  emails.map((em) => (
                    <div key={em.id} className="gv-card">
                      <div className="gv-row-between">
                        <strong>{em.subject}</strong>
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              const full = await client.call<{ id: string; fromAddr: string; toAddr?: string; subject: string; body: string; createdAt?: number } | null>(
                                'email.read',
                                { id: em.id },
                              );
                              if (full) setSelectedEmail(full);
                            } catch (err) {
                              onNotify(errMsg(err), 'error');
                            }
                          }}
                        >
                          Read
                        </button>
                      </div>
                      <div className="gv-muted" style={{ fontSize: 12 }}>From: {em.fromAddr}</div>
                      <div>{em.body.slice(0, 180)}</div>
                    </div>
                  ))
                )}
                {selectedEmail && (
                  <div className="gv-card" style={{ borderColor: 'var(--accent)' }}>
                    <div className="gv-row-between">
                      <strong>{selectedEmail.subject}</strong>
                      <div className="gv-row">
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => {
                            setMailTo(selectedEmail.fromAddr);
                            setMailSubject(selectedEmail.subject.startsWith('Re:') ? selectedEmail.subject : `Re: ${selectedEmail.subject}`);
                            onNotify('Prefilled reply composer', 'info');
                          }}
                        >
                          Reply
                        </button>
                        <button type="button" className="gv-btn" onClick={() => setSelectedEmail(null)}>Close</button>
                      </div>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      From: {selectedEmail.fromAddr}{selectedEmail.toAddr ? ` · To: ${selectedEmail.toAddr}` : ''}
                    </div>
                    <pre className="gv-code" style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflowY: 'auto' }}>{selectedEmail.body}</pre>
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
                  disabled={!occTitle.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('occasions.save', { title: occTitle.trim(), month: Number(occMonth), day: Number(occDay) });
                      setOccTitle('');
                      await loadTab();
                      onNotify('Saved occasion', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Occasion
                </button>
              </div>
              <div className="gv-card">
                <strong>Dates ({occasions.length})</strong>
                {occasions.map((o) => (
                  <div key={o.id} className="gv-row-between">
                    <strong>{o.title}</strong>
                    <div className="gv-row">
                      <span className="gv-pill">{o.month}/{o.day}</span>
                      <button type="button" className="gv-icon-btn" onClick={() => void client?.call('occasions.delete', { id: o.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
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
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('checkins.record', {
                        ...(ciMood.trim() ? { mood: ciMood.trim() } : {}),
                        note: ciNote.trim(),
                      });
                      setCiNote('');
                      await loadTab();
                      onNotify('Recorded check-in', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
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
                        <button type="button" className="gv-icon-btn" onClick={() => void client?.call('checkins.delete', { id: c.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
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
                <strong>Register Tokenized Card Profile</strong>
                <p className="gv-muted" style={{ fontSize: 12 }}>Only last-4 digits and spend caps are stored — raw PANs and CVVs are blocked by schema &amp; policy.</p>
                <input className="gv-input" placeholder="Profile label (e.g. Ops Card)" value={payLabel} onChange={(e) => setPayLabel(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input" placeholder="Brand (Visa)" value={payBrand} onChange={(e) => setPayBrand(e.target.value)} />
                  <input className="gv-input" placeholder="Last 4 digits" maxLength={4} value={payLast4} onChange={(e) => setPayLast4(e.target.value.replace(/\D/g, '').slice(0, 4))} />
                </div>
                <input className="gv-input" type="number" min={1} placeholder="Spend limit USD" value={payLimit} onChange={(e) => setPayLimit(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!payLabel.trim() || payLast4.length !== 4}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('payments.registerProfile', {
                        label: payLabel.trim(),
                        brand: payBrand.trim() || 'Card',
                        last4: payLast4,
                        expMonth: 12,
                        expYear: new Date().getFullYear() + 3,
                        spendLimitUsd: Number(payLimit) || 100,
                      });
                      setPayLabel(''); setPayLast4('');
                      await loadTab();
                      onNotify('Registered tokenized payment profile', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Register Profile
                </button>
              </div>
              <div className="gv-card">
                <strong>Tokenized Payment Profiles ({cards.length})</strong>
                <div className="gv-row">
                  <input className="gv-input" type="number" min={1} style={{ width: 100 }} value={payCheckAmt} onChange={(e) => setPayCheckAmt(e.target.value)} placeholder="USD" />
                  <span className="gv-muted" style={{ fontSize: 12 }}>Test spend-cap amount</span>
                </div>
                {cards.map((c) => (
                  <div key={c.id} className="gv-row-between">
                    <span>{c.label} · •••• {c.last4} <span className="gv-pill">Cap ${c.spendLimitUsd}</span></span>
                    <div className="gv-row">
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={async () => {
                          if (!client) return;
                          try {
                            const res = await client.call<{ allowed: boolean; reason: string }>('payments.checkSpendCap', {
                              profileId: c.id,
                              amountUsd: Number(payCheckAmt) || 1,
                            });
                            setPayCheckResult(`${c.label}: ${res.allowed ? 'ALLOWED' : 'BLOCKED'} — ${res.reason}`);
                          } catch (err) { onNotify(errMsg(err), 'error'); }
                        }}
                      >
                        Check Cap
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={async () => {
                          if (!client) return;
                          try {
                            const status = await client.call<{
                              dailySpentUsd: number;
                              monthlySpentUsd: number;
                              recent: Array<{ id: string; merchant: string; amountUsd: number; createdAt: number }>;
                            }>('payments.budgetStatus', { profileId: c.id });
                            setBudgetView({ profileLabel: c.label, ...status });
                          } catch (err) { onNotify(errMsg(err), 'error'); }
                        }}
                      >
                        Budget
                      </button>
                      <button type="button" className="gv-icon-btn" onClick={() => void client?.call('payments.deleteProfile', { id: c.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
                {payCheckResult && <div className="gv-pill">{payCheckResult}</div>}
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
                          <span>{r.merchant}</span>
                          <span>${r.amountUsd.toFixed(2)}</span>
                        </div>
                      ))
                    )}
                  </div>
                )}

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
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('payments.addresses.add', {
                        label: addrLabel.trim(),
                        recipient: addrRecipient.trim(),
                        street: addrStreet.trim(),
                        city: addrCity.trim(),
                        region: addrRegion.trim(),
                        postalCode: addrPostal.trim(),
                        country: addrCountry.trim(),
                      });
                      setAddrLabel(''); setAddrRecipient(''); setAddrStreet(''); setAddrCity(''); setAddrRegion(''); setAddrPostal('');
                      await loadTab();
                      onNotify('Saved shipping address', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Add Shipping Address
                </button>
                {addresses.map((a) => (
                  <div key={a.id} className="gv-muted" style={{ fontSize: 12 }}>
                    <strong>{a.label}</strong>: {a.recipient}, {a.street}, {a.city} {a.region} {a.postalCode} {a.country}
                  </div>
                ))}

                <div className="gv-section-label">Standing Merchant Rules ({standingRules.length})</div>
                <div className="gv-row-wrap">
                  <input className="gv-input" placeholder="Merchant pattern (e.g. cloudflare)" value={ruleMerchant} onChange={(e) => setRuleMerchant(e.target.value)} />
                  <input className="gv-input" type="number" min={1} style={{ width: 90 }} placeholder="Max $" value={ruleMaxAmt} onChange={(e) => setRuleMaxAmt(e.target.value)} />
                  <select className="gv-select" value={ruleProfileId} onChange={(e) => setRuleProfileId(e.target.value)}>
                    <option value="">Select card...</option>
                    {cards.map((c) => <option key={c.id} value={c.id}>{c.label} (•••• {c.last4})</option>)}
                  </select>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!ruleMerchant.trim() || !ruleProfileId || !Number.isFinite(Number(ruleMaxAmt)) || Number(ruleMaxAmt) <= 0}
                    onClick={async () => {
                      if (!client) return;
                      const maxAmountUsd = Number(ruleMaxAmt);
                      if (!Number.isFinite(maxAmountUsd) || maxAmountUsd <= 0) {
                        onNotify('Standing rule max amount must be a positive number', 'error');
                        return;
                      }
                      try {
                        await client.call('payments.standing.add', {
                          merchantPattern: ruleMerchant.trim(),
                          maxAmountUsd,
                          profileId: ruleProfileId,
                        });
                        setRuleMerchant('');
                        await loadTab();
                        onNotify('Added standing merchant rule', 'success');
                      } catch (err) { onNotify(errMsg(err), 'error'); }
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
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('ha.configure', { baseUrl: haUrl.trim(), token: haToken.trim() });
                      setHaToken('');
                      await loadTab();
                      onNotify('Configured Home Assistant', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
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
                  disabled={!haDomain.trim() || !haService.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('ha.callService', {
                        domain: haDomain.trim(),
                        service: haService.trim(),
                        data: haEntityId.trim() ? { entity_id: haEntityId.trim() } : {},
                      });
                      await loadTab();
                      onNotify(`Called ${haDomain}.${haService}`, 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Call Service
                </button>
              </div>
              <div className="gv-card">
                <strong>Home Assistant Entities ({haStates.length})</strong>
                {haStates.slice(0, 40).map((s) => (
                  <div key={s.entity_id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <code>{s.entity_id}</code>
                    <span className="gv-pill">{s.state}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'profile' && (
            <div className="gv-card" style={{ maxWidth: 520 }}>
              <strong>Owner Profile (Local Only — Anonymized on Export)</strong>
              <input className="gv-input" placeholder="Display Name (required)" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
              <input className="gv-input" placeholder="Email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} />
              <input className="gv-input" placeholder="Timezone (e.g. America/Chicago)" value={ownerTz} onChange={(e) => setOwnerTz(e.target.value)} />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={!ownerName.trim()}
                onClick={async () => {
                  if (!client) return;
                  try {
                    await client.call('owner.update', {
                      displayName: ownerName.trim(),
                      ...(ownerEmail.trim() ? { email: ownerEmail.trim() } : {}),
                      ...(ownerTz.trim() ? { timezone: ownerTz.trim() } : {}),
                    });
                    onNotify('Saved owner profile', 'success');
                  } catch (err) {
                    onNotify(errMsg(err), 'error');
                  }
                }}
              >
                Save Owner Profile
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
