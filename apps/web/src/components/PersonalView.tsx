import { useEffect, useState } from 'react';
import { Calendar, CreditCard, Gift, Heart, Home, Mail, User } from 'lucide-react';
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
  const [events, setEvents] = useState<Array<{ id: string; title: string; startIso: string; endIso: string; location?: string }>>([]);
  const [occasions, setOccasions] = useState<Array<{ id: string; title: string; month: number; day: number }>>([]);
  const [checkins, setCheckins] = useState<Array<{ id: string; mood?: string; note: string; createdAt: number }>>([]);
  const [cards, setCards] = useState<Array<{ id: string; label: string; last4: string; spendLimitUsd: number }>>([]);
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

  const loadTab = async (): Promise<void> => {
    if (!client) return;
    setDisabledMod(null);
    try {
      if (tab === 'mail') {
        const res = await client.call<{ messages: typeof emails }>('email.list', {});
        setEmails(res.messages ?? []);
      } else if (tab === 'calendar') {
        const fromIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
        const toIso = new Date(Date.now() + 365 * 86_400_000).toISOString();
        const res = await client.call<{ events: typeof events }>('calendar.range', { fromIso, toIso });
        setEvents(res.events ?? []);
      } else if (tab === 'occasions') {
        const res = await client.call<{ occasions: typeof occasions }>('occasions.list', {});
        setOccasions(res.occasions ?? []);
      } else if (tab === 'checkins') {
        const res = await client.call<{ checkins: typeof checkins }>('checkins.list', {});
        setCheckins(res.checkins ?? []);
      } else if (tab === 'payments') {
        const res = await client.call<{ profiles: typeof cards }>('payments.listProfiles', {});
        setCards(res.profiles ?? []);
      } else if (tab === 'profile') {
        const res = await client.call<{ profile: { displayName?: string; email?: string; timezone?: string } | null }>('owner.get', {});
        setOwnerName(res.profile?.displayName ?? '');
        setOwnerEmail(res.profile?.email ?? '');
        setOwnerTz(res.profile?.timezone ?? '');
      } else if (tab === 'home') {
        try {
          const res = await client.call<{ states: typeof haStates }>('ha.states', {});
          setHaStates(res.states ?? []);
        } catch (err) {
          if (isRpcNotFound(err)) throw err;
          // Home Assistant not configured yet (module IS enabled)
          setHaStates([]);
        }
      }
    } catch (err) {
      if (isRpcNotFound(err)) setDisabledMod(PERSONAL_MODS[tab]);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') void loadTab();
  }, [tab, state.connection]);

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
                <strong>Agenda ({events.length})</strong>
                {events.map((e) => (
                  <div key={e.id} className="gv-card">
                    <strong>{e.title}</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>{new Date(e.startIso).toLocaleString()}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'mail' && (
            <div className="gv-card">
              <strong>Inbox ({emails.length})</strong>
              {emails.length === 0 ? (
                <div className="gv-muted">No messages ingested yet. Inbound email automatically taints session exposure.</div>
              ) : (
                emails.map((em) => (
                  <div key={em.id} className="gv-card">
                    <strong>{em.subject}</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>From: {em.fromAddr}</div>
                    <div>{em.body.slice(0, 240)}</div>
                  </div>
                ))
              )}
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
                    <span className="gv-pill">{o.month}/{o.day}</span>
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
                      <span className="gv-muted" style={{ fontSize: 11 }}>{new Date(c.createdAt).toLocaleString()}</span>
                    </div>
                    <div>{c.note}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'payments' && (
            <div className="gv-card">
              <strong>Tokenized Payment Profiles ({cards.length})</strong>
              <p className="gv-muted">Raw PANs and CVVs are never persisted — only tokenized last-4 profiles with spend caps.</p>
              {cards.map((c) => (
                <div key={c.id} className="gv-row-between">
                  <span>{c.label} · •••• {c.last4}</span>
                  <span className="gv-pill">Cap ${c.spendLimitUsd}</span>
                </div>
              ))}
            </div>
          )}

          {tab === 'home' && (
            <div className="gv-card">
              <strong>Home Assistant Integration ({haStates.length} entities)</strong>
              <p className="gv-muted">Configure <code>HOME_ASSISTANT_URL</code> and <code>HOME_ASSISTANT_TOKEN</code> in your daemon environment to live-query and control entities.</p>
              {haStates.slice(0, 30).map((s) => (
                <div key={s.entity_id} className="gv-row-between" style={{ fontSize: 12 }}>
                  <code>{s.entity_id}</code>
                  <span className="gv-pill">{s.state}</span>
                </div>
              ))}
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
