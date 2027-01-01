/** The user's page: their name, picture and links, and what all programs on all their computers were used for so far. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ImagePlus, Link2, Pencil, Plus, X } from 'lucide-react';
import { deviceTimeZone, OWNER_MODULE, saveOwnerDetails, setOwnerPicture, type GoodVibesClient, type OwnerDetails } from '@goodvibes/client-runtime';
import {
  activityFacts, activityInsights, joinActivity, UsageActivities, usageMachineLine, type JoinedActivity, type UsageFact, type UsageMachine,
} from '@goodvibes/client-runtime/usage-activity';
import type { AssistantPicture } from '@goodvibes/contracts';
import { linkAddress, linkName } from '@goodvibes/contracts/owner-profile';
import { callOf } from '../lib/sequential-passkey.ts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { useOwner, type OwnerHere } from '../lib/owner-state.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { squarePicture } from '../lib/avatar-image.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ActivityCalendar } from './ActivityCalendar.tsx';
import { AS_TYPED, Field, Form, WARNING } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import '../styles/profile.css';

/** Outlives the page, so that it shows the last figures at once when it is opened again. */
const activities = new UsageActivities();
const TOP_PLUGINS = 5;

/** What is typed into the form, and the picture that was chosen in it: `null` for none any more. */
interface Draft {
  readonly name: string;
  readonly bio: string;
  readonly links: readonly string[];
  readonly picture?: AssistantPicture | null | undefined;
}

const draftOf = ({ displayName = '', bio = '', links = [] }: OwnerDetails): Draft => ({ name: displayName, bio, links });

function Face({ picture, name }: { readonly picture: string | undefined; readonly name: string }) {
  return (
    <span className="gv-profile-face" aria-hidden="true">
      {picture ? <img src={picture} alt="" /> : [...name.trim()][0]?.toUpperCase() ?? 'G'}
    </span>
  );
}

function Links({ links }: { readonly links: readonly string[] }) {
  const addresses = [...new Set(links.flatMap((link) => linkAddress(link) ?? []))];
  return addresses.length > 0 && (
    <div className="gv-profile-links">
      {addresses.map((address) => (
        <a
          key={address} href={address} title={address} target="_blank" rel="noreferrer"
          onClick={(event) => { event.preventDefault(); void openExternalUrl(address); }}
        >
          <Link2 size={13} aria-hidden="true" /> {linkName(address)}
        </a>
      ))}
    </div>
  );
}

function EditForm({ draft, wrongLink, hasPicture, isSaving, onChange, onPicture, onSave, onCancel }: {
  readonly draft: Draft;
  /** A link it couldn't be saved with. */
  readonly wrongLink: string | undefined;
  readonly hasPicture: boolean;
  readonly isSaving: boolean;
  readonly onChange: (change: Partial<Draft>) => void;
  readonly onPicture: (file: File) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const links = draft.links.length > 0 ? draft.links : [''];
  const setLink = (index: number, link: string): void => onChange({ links: links.map((other, at) => (at === index ? link : other)) });
  return (
    <div className="gv-card gv-profile-form">
      <Form onSubmit={onSave}>
        <div className="gv-row">
          <button type="button" className="gv-btn" onClick={() => fileRef.current?.click()}><ImagePlus size={13} /> {hasPicture ? 'Another Picture' : 'Choose a Picture'}</button>
          {hasPicture && <button type="button" className="gv-btn" onClick={() => onChange({ picture: null })}>Remove</button>}
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="Your picture"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) onPicture(file);
            }}
          />
        </div>
        <Field label="Name"><input className="gv-input" autoComplete="name" value={draft.name} onChange={(event) => onChange({ name: event.target.value })} /></Field>
        <Field label="About you"><textarea className="gv-input" rows={3} value={draft.bio} onChange={(event) => onChange({ bio: event.target.value })} /></Field>
        <div role="group" aria-label="Links" className="gv-dest-stack" style={{ gap: 6 }}>
          <span>Links</span>
          {links.map((link, index) => (
            <div key={index} className="gv-row">
              <input
                {...AS_TYPED} className="gv-input" type="text" inputMode="url" placeholder="github.com/name" aria-label={`Link ${index + 1}`}
                aria-invalid={link === wrongLink} value={link} onChange={(event) => setLink(index, event.target.value)}
              />
              {draft.links.length > 0 && (
                <button type="button" className="gv-icon-btn" title="Remove this link" aria-label={`Remove link ${index + 1}`} onClick={() => onChange({ links: links.filter((_, at) => at !== index) })}>
                  <X size={14} />
                </button>
              )}
            </div>
          ))}
          {wrongLink !== undefined && links.includes(wrongLink) && (
            <span role="alert" style={WARNING}>“{wrongLink.trim()}” is no web address. Write one like github.com/name.</span>
          )}
          <div className="gv-row"><button type="button" className="gv-btn" onClick={() => onChange({ links: [...links, ''] })}><Plus size={13} /> Add a Link</button></div>
        </div>
        <div className="gv-row">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving}>Save</button>
          <button type="button" className="gv-btn" onClick={onCancel}>Cancel</button>
        </div>
      </Form>
    </div>
  );
}

function Who({ here, client, onNotify }: { readonly here: OwnerHere; readonly client: GoodVibesClient | null; readonly onNotify: Notify }) {
  const { details, picture, reading, put, load } = here;
  const [draft, setDraft] = usePlaceState<Draft | undefined>('profile.draft', undefined);
  /** Edit was pressed, and what there is to edit is on its way. */
  const [isWanted, setWanted] = useState(false);
  const [isSaving, setSaving] = useState(false);
  const [wrongLink, setWrongLink] = useState<string>();
  const editRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const { run, tellError } = useClientCalls(client, onNotify);
  const isOff = reading?.isOff === true;
  const isEditing = draft !== undefined;
  // The form goes away with the button that was pressed in it
  useEffect(() => {
    if (wasEditing.current && !isEditing && document.activeElement === document.body) editRef.current?.focus();
    wasEditing.current = isEditing;
  }, [isEditing]);
  useEffect(() => {
    if (!isWanted || !details) return;
    setWanted(false);
    setDraft(draftOf(details));
  }, [isWanted, details]);

  const edit = async (): Promise<void> => {
    setWanted(true);
    if (!isOff) return;
    // The part of GoodVibes that keeps all this is off until it is used for the first time
    if (await run((c) => c.call('modules.setEnabled', { moduleId: OWNER_MODULE, enabled: true }))) load();
    else setWanted(false);
  };
  const change = (changed: Partial<Draft>): void => setDraft((now) => now && { ...now, ...changed });
  const choose = async (file: File): Promise<void> => {
    try {
      change({ picture: await squarePicture(file) });
    } catch (err) {
      tellError(err);
    }
  };
  const save = async (): Promise<void> => {
    if (!draft) return;
    const { name, bio, picture: chosen } = draft;
    const links = draft.links.filter((link) => link.trim() !== '');
    const wrong = links.find((link) => linkAddress(link) === undefined);
    setWrongLink(wrong);
    if (wrong !== undefined) return;
    setSaving(true);
    const isSaved = await run(async (c) => {
      const saved = await saveOwnerDetails(callOf(c), { displayName: name, bio, links });
      return chosen === undefined ? saved : setOwnerPicture(callOf(c), chosen);
    }, put);
    setSaving(false);
    if (isSaved) setDraft((now) => (now === draft ? undefined : now));
  };

  const shown = draft ?? draftOf(details ?? {});
  const face = !draft || draft.picture === undefined ? picture : draft.picture ? `data:${draft.picture.type};base64,${draft.picture.base64}` : undefined;
  const isEmpty = shown.name.trim() === '' && shown.bio.trim() === '' && shown.links.length === 0;
  return (
    <>
      <header className="gv-profile-head">
        <Face picture={face} name={shown.name} />
        <h2>{shown.name.trim() || 'Your profile'}</h2>
        {shown.bio.trim() !== '' && <p>{shown.bio.trim()}</p>}
        {isEmpty && !draft && (details || isOff) && <p>Add your name, a picture and where else you are found.</p>}
        <Links links={shown.links} />
        {!draft && (details || isOff) && (
          <button ref={editRef} type="button" className="gv-btn gv-profile-edit" disabled={isWanted} onClick={() => void edit()}><Pencil size={13} /> Edit</button>
        )}
      </header>
      {!isOff && !details && <LoadStatusLine reading={reading} what="Your name, picture and links" onLoad={load} />}
      {draft && (
        <EditForm
          draft={draft} wrongLink={wrongLink} hasPicture={face !== undefined} isSaving={isSaving}
          onChange={change} onPicture={(file) => void choose(file)} onSave={() => void save()} onCancel={() => setDraft(undefined)}
        />
      )}
    </>
  );
}

function Facts({ facts }: { readonly facts: readonly UsageFact[] }) {
  return (
    <dl className="gv-card gv-profile-figures" aria-label="Figures">
      {facts.map(({ name, value, remark }) => <div key={name} title={remark}><dt>{name}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

function List({ title, facts }: { readonly title: string; readonly facts: readonly UsageFact[] }) {
  return (
    <section className="gv-card" aria-label={title}>
      <strong>{title}</strong>
      <dl className="gv-profile-list">
        {facts.map(({ name, value }) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
      </dl>
    </section>
  );
}

function Activity({ activity, now }: { readonly activity: JoinedActivity; readonly now: number }) {
  const facts = useMemo(() => activityFacts(activity, now), [activity, now]);
  const plugins = activity.plugins.slice(0, TOP_PLUGINS).map(({ name, count }) => ({ name, value: `${count.toLocaleString()} ${count === 1 ? 'call' : 'calls'}` }));
  return (
    <>
      <Facts facts={facts} />
      <ActivityCalendar activity={activity} now={now} />
      <div className="gv-dest-grid">
        {plugins.length > 0 && <List title="Top plugins" facts={plugins} />}
        <List title="Insights" facts={activityInsights(activity)} />
      </div>
    </>
  );
}

export function ProfilePage({ client, machines, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly machines: readonly UsageMachine[];
  readonly onNotify: Notify;
}) {
  const here = useOwner();
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const timeZone = deviceTimeZone();
  const machineKey = machines.map(({ id, connection, isReachable }) => `${id} ${connection} ${isReachable}`).join('\n');
  useEffect(() => {
    activities.show(machines, { timeZone });
    return () => activities.close();
  }, [machineKey, timeZone, openedAt]);
  useEffect(() => {
    const look = (): void => {
      if (document.visibilityState === 'visible') setOpenedAt(Date.now());
      else activities.close();
    };
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);

  const states = useSyncExternalStore(activities.subscribe, activities.states);
  const activity = useMemo(() => joinActivity(states, timeZone), [states, timeZone]);
  const notDone = states.filter(({ status }) => status !== 'done');
  return (
    <div className="gv-dest-root gv-profile">
      {here && <Who here={here} client={client} onNotify={onNotify} />}
      {notDone.length > 0 && (
        <div className="gv-muted" role="status" style={{ fontSize: 12, textAlign: 'center' }}>
          {notDone.map((state) => <div key={state.id}>{states.length > 1 ? `${state.name}: ` : 'The figures: '}{usageMachineLine(state)}</div>)}
        </div>
      )}
      {activity && <Activity activity={activity} now={openedAt} />}
    </div>
  );
}
