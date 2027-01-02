/** The messaging channels: a new one, those there are, and the messages in them that wait for a decision. */
import { Suspense, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { ProjectRecord } from '@goodvibes/contracts';
import {
  CHANNEL_KINDS,
  changeChannel,
  channelAddress,
  channelKindName,
  channelListener,
  listeningText,
  missingAddress,
  missingSecretsText,
  projectsToChoose,
  sendToChannel,
  signInOfChannel,
  startListening,
  typedAccountIds,
  type ChannelListener,
  type ClientRuntimeState,
  type GoodVibesClient,
  type MessagingChannel,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { useAssistant } from '../lib/assistant-state.ts';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ChannelAccountSetup } from './ChannelAccountSetup.tsx';
import { MessagesOfBackup, UndeliveredMessages, UnknownSenderMessages } from './ChannelMessages.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const ChannelSignIns = lazy(() => import('./ChannelSignIns.tsx').then((m) => ({ default: m.ChannelSignIns })));

const SMALL = { fontSize: 12 } as const;
const listed = ({ allowedSenderIds = [] }: MessagingChannel): string => allowedSenderIds.join(', ');

interface Page {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}

/** Does it, says what was done, and reads the channels again. */
type Change = (work: () => Promise<string>) => Promise<boolean>;

/** Who answers what comes in there: the assistant once it is set up, or a project. */
function AnsweredBy({ name, projects, projectId, isOff, onChange }: {
  /** The name of the channel, for a list that stands beside others. */
  readonly name?: string | undefined;
  readonly projects: readonly ProjectRecord[];
  /** Nothing for the assistant, and for the project used last while there is none. */
  readonly projectId: string | undefined;
  readonly isOff?: boolean;
  readonly onChange: (projectId: string) => void;
}) {
  const assistant = useAssistant()?.state;
  const label = assistant?.chat ? 'Who answers there' : 'Project its messages are for';
  return (
    <Field label={label}>
      <select
        className="gv-select"
        aria-label={name && (assistant?.chat ? `Who answers in ${name}` : `Project the messages of ${name} are for`)}
        value={projectId ?? ''}
        disabled={isOff}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{assistant?.chat ? `${assistant.settings.name}, your assistant` : 'The one you used last'}</option>
        {projectId && !projects.some((project) => project.id === projectId) && <option value={projectId}>No longer in GoodVibes</option>}
        {projectsToChoose(projects, projectId).map((project) => <option key={project.id} value={project.id}>{assistant?.chat ? `The project ${project.name}` : project.name}</option>)}
      </select>
    </Field>
  );
}

function NewChannel({ call, isOff, projects, change }: {
  readonly call: ProgramRpcCall;
  readonly isOff: boolean;
  readonly projects: readonly ProjectRecord[];
  readonly change: Change;
}) {
  const [kind, setKind] = usePlaceState('typed.channels.kind', 'webhook');
  const [label, setLabel] = useState('');
  const [target, setTarget] = useState('');
  const [projectId, setProjectId] = usePlaceState('typed.channels.project', '');
  const about = CHANNEL_KINDS[kind];
  const isWhole = label.trim() !== '' && target.trim() !== '';
  const add = (): Promise<boolean> => change(async () => {
    const emptied = emptiedSince();
    await call('channels.upsertProfile', {
      kind,
      label: label.trim(),
      target: target.trim(),
      enabled: true,
      ...(projectId ? { projectId } : {}),
    });
    setLabel(emptied(label));
    setTarget(emptied(target));
    return `The channel ${label.trim()} is added.`;
  });
  return (
    <form
      className="gv-card"
      onSubmit={(event) => {
        event.preventDefault();
        if (isWhole && !isOff) void add();
      }}
    >
      <strong>Add a Channel</strong>
      <Field label="Service">
        <select className="gv-select" value={kind} onChange={(event) => setKind(event.target.value)}>
          {Object.entries(CHANNEL_KINDS).map(([id, { name }]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>
      <Field label="Name">
        <input className="gv-input" value={label} onChange={(event) => setLabel(event.target.value)} />
      </Field>
      <Field label={about?.target ?? 'Where it leads'} help={about?.help}>
        <input {...AS_TYPED} className="gv-input gv-mono" placeholder={about?.example} value={target} onChange={(event) => setTarget(event.target.value)} />
      </Field>
      {(kind === 'slack' || kind === 'discord') && (
        <div className="gv-muted" style={SMALL}>
          Only your own account can write to GoodVibes there. After saving you get a code to send once from that account.
        </div>
      )}
      <AnsweredBy projects={projects} projectId={projectId} onChange={setProjectId} />
      <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !isWhole}>Add It</button>
    </form>
  );
}

/** The secret address of a channel, when it is no longer saved. All the rest of the channel is as it was. */
function AddressAgain({ name, field, example, isOff, onEnter }: {
  readonly name: string;
  readonly field: string;
  readonly example: string | undefined;
  readonly isOff: boolean;
  readonly onEnter: (address: string) => void;
}) {
  const [address, setAddress] = useState('');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (address.trim() && !isOff) onEnter(address.trim());
      }}
    >
      <Field label={field}>
        <span className="gv-row">
          <input
            {...AS_TYPED}
            className="gv-input gv-mono"
            style={{ flex: 1, minWidth: 0 }}
            aria-label={`${field} for ${name}`}
            placeholder={example}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !address.trim()}>Save</button>
        </span>
      </Field>
    </form>
  );
}

function ChannelRow({ channel, call, isOff, projects, typedIds, onTypeIds, change, save, onSignIn, onRemove }: {
  readonly channel: MessagingChannel;
  readonly call: ProgramRpcCall;
  readonly isOff: boolean;
  readonly projects: readonly ProjectRecord[];
  /** What is being typed in the field of the accounts. */
  readonly typedIds: string | undefined;
  readonly onTypeIds: (next: (now: string | undefined) => string | undefined) => void;
  readonly change: Change;
  /** The same, while everything else can be pressed on. Nothing is said when there is nothing to say. */
  readonly save: (work: () => Promise<string | undefined>) => Promise<boolean>;
  /** Leads to the form for the sign-in of its service. */
  readonly onSignIn: (kind: string) => void;
  readonly onRemove: () => void;
}) {
  const { id, kind, label, target, enabled, projectId, accountRequired, quarantineNonOwner } = channel;
  const listener = channelListener(channel);
  /** It listens or tries to, which can be stopped. */
  const isBegun = channel.listenerBegun === true;
  /** Until the service has answered, which can take long. */
  const [isStarting, setStarting] = useState(false);
  const state = listeningText(channel);
  const missing = missingSecretsText(channel);
  const address = missingAddress(channel);
  const signIn = missing === undefined ? undefined : signInOfChannel(channel);
  const isTelegram = kind === 'telegram' && listener !== undefined;
  /** What is being written to it, while the field is open. */
  const [message, setMessage] = usePlaceState<string | undefined>(`typed.channels.message ${id}`, undefined);

  const saveIds = async (): Promise<void> => {
    if (typedIds === undefined) return;
    const ids = typedAccountIds(kind, typedIds);
    const isSaved = ids.join() === (channel.allowedSenderIds ?? []).join() || await save(async () => {
      await changeChannel(call, id, { allowedSenderIds: ids.length > 0 ? ids : null });
      return `Saved who can write in ${label}.`;
    });
    if (isSaved) onTypeIds((now) => (now === typedIds ? undefined : now));
  };
  const send = (text: string): Promise<boolean> => change(async () => {
    await sendToChannel(call, id, text.trim());
    setMessage((now) => (now === text ? undefined : now));
    return `Sent to ${label}.`;
  });
  const stop = ({ stop: method }: ChannelListener): Promise<boolean> => change(async () => {
    await call(method, { channelId: id });
    return `GoodVibes no longer listens to ${label}.`;
  });
  const start = async (by: ChannelListener): Promise<void> => {
    setStarting(true);
    await save(async () => (await startListening(call, by, id) ? `GoodVibes listens to ${label} now.` : undefined));
    setStarting(false);
  };

  return (
    <div className="gv-row-between" data-row={id} style={{ gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0, flex: '1 1 120px' }}>
        <strong>{label}</strong>{' '}
        {enabled && listener && !missing && (
          <span className={`gv-pill ${state === 'listening' ? 'gv-pill-ok' : ''}`}>{state}</span>
        )}
        <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{channelKindName(kind)}, {channelAddress(target)}</div>
      </div>
      <div className="gv-row-wrap">
        {listener && enabled && (
          <button
            type="button"
            className="gv-btn"
            disabled={isOff || (isStarting && !isBegun)}
            onClick={() => void (isBegun ? stop(listener) : start(listener))}
          >
            {isBegun ? 'Stop listening' : 'Start listening'}
          </button>
        )}
        {enabled && (
          <button type="button" className="gv-btn" aria-expanded={message !== undefined} onClick={() => setMessage((now) => (now === undefined ? '' : undefined))}>
            Send a message…
          </button>
        )}
        <div className="gv-row" style={{ gap: 6 }}>
          <label className="gv-check-label" style={{ fontSize: 11 }}>
            <input
              type="checkbox"
              aria-label={`${label} is on`}
              checked={enabled}
              disabled={isOff}
              onChange={(event) => {
                const isOn = event.target.checked;
                void change(async () => {
                  await changeChannel(call, id, { enabled: isOn });
                  return `${label} is ${isOn ? 'on' : 'off'} now.`;
                });
              }}
            />
            On
          </label>
          <button type="button" className="gv-icon-btn" aria-label={`Delete the channel ${label}`} disabled={isOff} onClick={onRemove}>
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      {[address?.problem, missing, channel.listenProblem, channel.missedProblem].map((problem) => problem && (
        <div key={problem} className="gv-row-wrap" style={{ flexBasis: '100%' }}>
          <span className="gv-pill gv-pill-warn" style={{ whiteSpace: 'normal' }}>{problem}</span>
          {signIn && problem === missing && (
            <button type="button" className="gv-btn" onClick={() => onSignIn(signIn.kind)}>Sign-in for {signIn.name}…</button>
          )}
        </div>
      ))}
      <div className="gv-dest-stack" style={{ flexBasis: '100%', gap: 4 }}>
        {address && (
          <AddressAgain
            name={label}
            field={address.field}
            example={address.example}
            isOff={isOff}
            onEnter={(entered) => void change(async () => {
              await changeChannel(call, id, { target: entered });
              return `The address of ${label} is saved.`;
            })}
          />
        )}
        {enabled && message !== undefined && (
          <form
            className="gv-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (message.trim() && !isOff) void send(message);
            }}
          >
            <input
              autoFocus
              className="gv-input"
              style={{ flex: 1, minWidth: 0 }}
              aria-label={`Message to ${label}`}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
            />
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !message.trim()}>Send</button>
          </form>
        )}
        <AnsweredBy
          name={label}
          projects={projects}
          projectId={projectId}
          isOff={isOff}
          onChange={(chosen) => void change(async () => {
            await changeChannel(call, id, { projectId: chosen || null });
            return `Saved who answers in ${label}.`;
          })}
        />
        {(isTelegram || accountRequired) && (
          <Field
            label={!accountRequired ? 'IDs of the accounts that may write' : kind === 'whatsapp' ? 'Your phone numbers' : 'Your account IDs'}
            help="With commas between them."
          >
            <input
              {...AS_TYPED}
              className="gv-input gv-mono"
              aria-label={`${!accountRequired ? 'IDs of the accounts that may write' : kind === 'whatsapp' ? 'Your phone numbers' : 'Your account IDs'} for ${label}`}
              data-testid={`channel-allowed-senders-${id}`}
              placeholder={kind === 'whatsapp' ? '15551234567' : '123456789'}
              value={typedIds ?? listed(channel)}
              onChange={(event) => {
                const typed = event.target.value;
                onTypeIds(() => typed);
              }}
              onBlur={() => void saveIds()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void saveIds();
              }}
            />
          </Field>
        )}
        {isTelegram && (
          <label className="gv-check-label" style={{ fontSize: 11 }}>
            <input
              type="checkbox"
              checked={quarantineNonOwner === true}
              disabled={isOff}
              onChange={(event) => {
                const isKept = event.target.checked;
                void change(async () => {
                  await changeChannel(call, id, { quarantineNonOwner: isKept });
                  return isKept ? `What other accounts write in ${label} waits for you below.` : `What other accounts write in ${label} is left out.`;
                });
              }}
            />
            Keep what other accounts write until you decide
          </label>
        )}
        {accountRequired && enabled && (
          <ChannelAccountSetup
            kind={kind}
            label={label}
            hasAccount={(channel.allowedSenderIds?.length ?? 0) > 0}
            code={channel.accountCode}
            startLabel={listener && !isBegun ? 'Start listening' : undefined}
            onCreateCode={() => void change(async () => {
              await call('channels.createAccountCode', { channelId: id });
              return `There is a new code for ${label}.`;
            })}
          />
        )}
      </div>
    </div>
  );
}

export function Channels({ client, call, isConnected, changes, projects, onNotify }: Page & {
  /** Another number whenever something about the channels changed. */
  readonly changes: ClientRuntimeState['channelChanges'];
  readonly projects: readonly ProjectRecord[];
}) {
  const [channels, setChannels] = useState<readonly MessagingChannel[]>([]);
  const shown = useRef(channels);
  /** The service whose sign-in is open below. */
  const [signInKind, setSignInKind] = usePlaceState('channels.signIn', 'slack');
  /** How often a channel has led to the form for its sign-in. */
  const [signInsAsked, setSignInsAsked] = useState(0);
  /** Only what is being typed; the field shows what is saved otherwise. */
  const [typedIds, setTypedIds] = usePlaceState<Readonly<Record<string, string | undefined>>>('typed.channels.senders', {});
  const typedNow = useRef(typedIds);
  typedNow.current = typedIds;
  const [removing, setRemoving] = useState<MessagingChannel>();
  const { readings, read } = useReadings(client);
  const reading = readings['channels'];
  const { act, isBusy } = useAct(client, onNotify);
  const { run, tellError } = useClientCalls(client, onNotify);
  const isOff = isBusy || !isConnected;

  const take = (now: readonly MessagingChannel[]): void => {
    const before = shown.current;
    shown.current = now;
    setChannels(now);
    for (const { id, kind, label, accountCode, allowedSenderIds: ids = [] } of now) {
      const { accountCode: waited, allowedSenderIds: had = [] } = before.find((channel) => channel.id === id) ?? {};
      if (!waited || accountCode || ids.length <= had.length) continue;
      const typed = typedNow.current[id];
      if (typed !== undefined && typedAccountIds(kind, typed).join() === ids.join()) continue;
      setTypedIds((all) => ({ ...all, [id]: undefined }));
      onNotify(`Your account was added to ${label}.`, 'success');
    }
  };
  const readChannels = (why: WhyRead): Promise<void> => (
    read<{ readonly profiles: readonly MessagingChannel[] }>('channels', 'channels.listProfiles', {}, ({ profiles }) => take(profiles), why)
  );
  // A channel begins to listen or stops, gets an account through its one-time code, or is changed elsewhere.
  useReadingByItself(client, isConnected, changes, (why) => void readChannels(why));

  const andRead = <Said extends string | undefined>(work: () => Promise<Said>) => async (): Promise<Said> => {
    try {
      return await work();
    } finally {
      await readChannels({ isChanged: true });
    }
  };
  const change: Change = (work) => act(andRead(work));
  // Leaving the field saves it, so the press that left it must still count.
  const save = (work: () => Promise<string | undefined>): Promise<boolean> => run(andRead(work), (said) => {
    if (said) onNotify(said, 'success');
  });
  const waiting = {
    client,
    isConnected,
    changes,
    channelName: (id: string): string => channels.find((channel) => channel.id === id)?.label ?? id,
    onNotify,
  };

  if (reading?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-channels" onOn={() => void readChannels({})} onError={tellError}>
        Channels are switched off.
      </ModuleOffNotice>
    );
  }
  return (
    <div className="gv-dest-stack">
      <div className="gv-dest-grid">
        <NewChannel call={call} isOff={isOff} projects={projects} change={change} />
        <div className="gv-card">
          <strong>Channels{reading?.isShown ? ` (${channels.length})` : ''}</strong>
          <LoadStatusLine reading={reading} what="Your channels" onLoad={() => void readChannels({ isByPerson: true })} />
          {isUpToDate(reading) && channels.length === 0 && <div className="gv-muted" style={SMALL}>There are none yet.</div>}
          {channels.map((channel) => (
            <ChannelRow
              key={channel.id}
              channel={channel}
              call={call}
              isOff={isOff}
              projects={projects}
              typedIds={typedIds[channel.id]}
              onTypeIds={(next) => setTypedIds((all) => ({ ...all, [channel.id]: next(all[channel.id]) }))}
              change={change}
              save={save}
              onSignIn={(kind) => {
                setSignInKind(kind);
                setSignInsAsked((times) => times + 1);
              }}
              onRemove={() => setRemoving(channel)}
            />
          ))}
        </div>
      </div>
      <MessagesOfBackup {...waiting} />
      <UnknownSenderMessages {...waiting} />
      <UndeliveredMessages {...waiting} />
      <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
        <ChannelSignIns client={client} call={call} kind={signInKind} onKind={setSignInKind} timesAsked={signInsAsked} onNotify={onNotify} />
      </Suspense>
      <ConfirmDialog
        open={removing !== undefined}
        title={`Delete the Channel ${removing?.label ?? ''}?`}
        message="GoodVibes no longer reads or sends anything there, and its waiting messages are deleted. The service itself keeps what was written."
        confirmLabel="Delete It"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (!removing) return;
          const { id, label } = removing;
          void change(async () => {
            await call('channels.removeProfile', { id });
            return `The channel ${label} is deleted.`;
          });
        }}
      />
    </div>
  );
}
