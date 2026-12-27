/** The proxies and model servers a person added: their list in the settings, and the form for one of them. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Pencil, PlugZap, Plus, Square, Trash2 } from 'lucide-react';
import {
  checkConnection,
  removeConnection,
  saveConnection,
  testConnection,
  type ClientRuntimeState,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  CONNECTION_FORMAT_NAMES,
  CONNECTION_FORMATS,
  connectionCheckLine,
  connectionKeyLine,
  connectionNameOf,
  connectionStateLine,
  hasKeyFor,
  MAX_CONNECTION_NAME_CHARS,
  modelFromNowhere,
  typedModels,
  type Connection,
  type ConnectionCheck,
  type ConnectionFormat,
  type ConnectionList,
  type ConnectionTest,
} from '@goodvibes/contracts/connections';
import { isAtServerOf, keyIsForLine } from '@goodvibes/contracts/server-address';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, COLUMN, Field, KeyField, WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';
import { ReadingLine } from './ReadingLine.tsx';

type Notify = (message: string, tone?: 'info' | 'success' | 'error') => void;

interface Draft {
  readonly name: string;
  readonly address: string;
  readonly key: string;
  readonly isKeyRemoved: boolean;
  /** Empty: whichever the address speaks. */
  readonly format: ConnectionFormat | '';
  /** The format was chosen, not recognised. */
  readonly isFormatChosen: boolean;
  readonly models: string;
}

function draftOf(connection: Connection | undefined): Draft {
  return {
    name: connection?.name ?? '',
    address: connection?.address ?? '',
    key: '',
    isKeyRemoved: false,
    format: connection?.format ?? '',
    isFormatChosen: false,
    models: connection?.models.join('\n') ?? '',
  };
}

/** What was stored, with the fields that no longer hold what was sent as they are now. */
function typedSince(now: Draft, sent: Draft, stored: Draft): Draft {
  const { address, key, isKeyRemoved, format, isFormatChosen } = now;
  return {
    ...stored,
    ...(now.name !== sent.name ? { name: now.name } : {}),
    // A key belongs to its address: with another one it is still to be saved.
    ...(address !== sent.address ? { address, key, isKeyRemoved } : {}),
    ...(key !== sent.key || isKeyRemoved !== sent.isKeyRemoved ? { key, isKeyRemoved } : {}),
    ...(format !== sent.format ? { format, isFormatChosen } : {}),
    ...(now.models !== sent.models ? { models: now.models } : {}),
  };
}

function ConnectionForm(props: {
  readonly client: GoodVibesClient;
  /** Missing for a new one. */
  readonly connection: Connection | undefined;
  readonly onNotify: Notify;
  readonly onClose: () => void;
}) {
  const { client, onNotify, onClose } = props;
  const call = programCallOf(client);
  const [connection, setConnection] = useState(props.connection);
  const [draft, setDraft] = useState(() => draftOf(props.connection));
  const newest = useRef(draft);
  newest.current = draft;
  /** What came of the last question to its server, here or after it was saved. */
  const [check, setCheck] = useState<Omit<ConnectionCheck, 'address' | 'format'> | undefined>(() => (
    typeof props.connection?.check === 'object' ? { ...props.connection.check, models: [] } : undefined
  ));
  const [isSaving, setSaving] = useState(false);
  /** Reads the models now; aborting it stops that. */
  const [reading, setReading] = useState<AbortController>();
  const [isLeaving, setLeaving] = useState(false);
  const isTyped = JSON.stringify(draft) !== JSON.stringify(draftOf(connection));
  const models = typedModels(draft.models);
  /** Where its server sent on to: the key goes there too. */
  const [movedTo, setMovedTo] = useState<string>();
  const hasKey = connection !== undefined && (hasKeyFor(connection, draft.address) || isAtServerOf(draft.address, movedTo));
  const keyHelp = connection && !hasKey && !draft.key.trim() && draft.address.trim() && hasKeyFor(connection, connection.address)
    ? keyIsForLine(connection.address)
    : hasKey ? connection.key === 'variable' ? `Now from ${connection.keyName}. A key you type is used instead.` : undefined
    : 'Leave it empty if none is needed.';

  const underWay = useRef(reading);
  underWay.current = reading;
  useEffect(() => () => underWay.current?.abort(), []);
  const change = (next: Partial<Draft>): void => {
    setDraft((now) => ({ ...now, ...next }));
    if (next.name !== undefined || next.models !== undefined) return;
    // With another address, key or format what comes of it is no longer of use.
    reading?.abort();
    setReading(undefined);
    setCheck(undefined);
  };
  const question = {
    ...(connection ? { id: connection.id } : {}),
    address: draft.address.trim(),
    ...(draft.format ? { format: draft.format } : {}),
    ...(draft.isKeyRemoved ? { key: null } : draft.key.trim() ? { key: draft.key.trim() } : {}),
  };
  const say = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const read = async (): Promise<void> => {
    const turn = new AbortController();
    setReading(turn);
    try {
      const found = await checkConnection(call, question, turn.signal);
      if (turn.signal.aborted) return;
      setCheck(found);
      if (hasKey && !isAtServerOf(found.address, draft.address)) setMovedTo(found.address);
      setDraft((now) => ({ ...now, address: found.address, format: found.format }));
    } catch (err) {
      if (!turn.signal.aborted) say(err);
    } finally {
      setReading((now) => (now === turn ? undefined : now));
    }
  };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    reading?.abort();
    setReading(undefined);
    setSaving(true);
    try {
      const kept = await saveConnection(call, {
        ...question,
        name: draft.name.trim() || connectionNameOf(draft.address),
        models,
      });
      onNotify(`${kept.name} is saved.`, 'success');
      if (newest.current === draft) {
        onClose();
        return;
      }
      setConnection(kept);
      // What was typed while it was saved stays, to be saved as well.
      setDraft((now) => typedSince(now, draft, draftOf(kept)));
    } catch (err) {
      say(err);
    } finally {
      setSaving(false);
    }
  };
  const leave = (): void => { if (isTyped) setLeaving(true); else onClose(); };

  return (
    <SignInDialogFrame title={props.connection ? `Edit ${props.connection.name}` : 'Add a connection'} onClose={leave}>
      <form style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={(event) => void save(event)}>
        <Field label="Address" help="Where the proxy or model server is. On this computer, in your network or on the internet.">
          <span className="gv-row-wrap">
            <input
              {...AS_TYPED}
              className="gv-input gv-mono"
              style={{ flex: '1 1 180px', minWidth: 0 }}
              autoComplete="off"
              inputMode="url"
              placeholder="http://localhost:4000"
              value={draft.address}
              onChange={(event) => change({ address: event.target.value, ...(draft.isFormatChosen ? {} : { format: '' }) })}
            />
            {reading ? (
              <button type="button" className="gv-btn" onClick={() => { reading.abort(); setReading(undefined); }}>Stop</button>
            ) : (
              <button type="button" className="gv-btn" disabled={isSaving || !draft.address.trim()} onClick={() => void read()}>Read models</button>
            )}
          </span>
        </Field>
        <KeyField
          typed={draft.key}
          isRemoved={draft.isKeyRemoved}
          hasKey={hasKey}
          isRemovable={hasKey}
          help={keyHelp}
          onChange={(key, isKeyRemoved) => change({ key, isKeyRemoved })}
        />
        <Field label="Format">
          <select
            className="gv-select"
            value={draft.format}
            onChange={(event) => {
              const format = CONNECTION_FORMATS.find((one) => one === event.target.value) ?? '';
              change({ format, isFormatChosen: format !== '' });
            }}
          >
            <option value="">Find it out</option>
            {CONNECTION_FORMATS.map((format) => <option key={format} value={format}>{CONNECTION_FORMAT_NAMES[format]}</option>)}
          </select>
        </Field>
        <Field label="Name">
          <input
            className="gv-input"
            autoComplete="off"
            maxLength={MAX_CONNECTION_NAME_CHARS}
            placeholder={connectionNameOf(draft.address)}
            value={draft.name}
            onChange={(event) => change({ name: event.target.value })}
          />
        </Field>
        {(reading || check) && (
          <span role="status" style={reading || check?.problem === undefined ? { fontSize: 12 } : WARNING}>
            {reading ? 'Reading its models…' : check && connectionCheckLine(check, models)}
          </span>
        )}
        {(check?.problem !== undefined || models.length > 0 || (connection?.models.length ?? 0) > 0) && (
          <Field label="Models" help="One name per line, for an address without a list or a model that is missing in it.">
            <textarea
              {...AS_TYPED}
              className="gv-input gv-mono"
              rows={3}
              value={draft.models}
              onChange={(event) => change({ models: event.target.value })}
            />
          </Field>
        )}
        <div className="gv-row-between">
          <button type="button" className="gv-btn" onClick={leave}>Cancel</button>
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || !draft.address.trim()}>
            {isSaving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
      <ConfirmDialog
        open={isLeaving}
        title="Leave without saving?"
        message="What you typed is not kept."
        confirmLabel="Leave"
        danger
        onCancel={() => setLeaving(false)}
        onConfirm={onClose}
      />
    </SignInDialogFrame>
  );
}

function ConnectionRow({ client, connection, onEdit, onRemove }: {
  readonly client: GoodVibesClient;
  readonly connection: Connection;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const { id, name, address, format, problem, check } = connection;
  /** A test that runs, or what the last one found out. */
  const [test, setTest] = useState<AbortController | ConnectionTest>();
  const underWay = useRef(test);
  underWay.current = test;
  const stop = (): void => {
    if (underWay.current instanceof AbortController) underWay.current.abort();
    setTest(undefined);
  };
  // It was changed, here or elsewhere: what a test says of it as it was no longer counts.
  useEffect(() => { if (check === 'running') stop(); }, [check]);
  useEffect(() => stop, []);
  const begin = async (): Promise<void> => {
    const turn = new AbortController();
    setTest(turn);
    let found: ConnectionTest | undefined;
    try {
      found = await testConnection(programCallOf(client), id, turn.signal);
    } catch (err) {
      if (!isStepUpCancelledError(err)) found = { works: false, message: errMsg(err) };
    }
    if (!turn.signal.aborted) setTest(found);
  };
  const isTesting = test instanceof AbortController;
  const state = isTesting ? { text: 'Testing…', isProblem: false }
    : test ? { text: test.message, isProblem: !test.works }
    : connectionStateLine(connection);

  return (
    <div style={COLUMN} data-row={id}>
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div style={{ minWidth: 0, fontSize: 12 }}>
          <strong>{name}</strong>
          <div className="gv-mono" style={{ overflowWrap: 'anywhere' }}>{address}</div>
          <div className="gv-muted">{CONNECTION_FORMAT_NAMES[format]} · {connectionKeyLine(connection)}</div>
        </div>
        <div className="gv-row-wrap">
          {problem === undefined && (isTesting ? (
            <button type="button" className="gv-btn" aria-label={`Stop the test of ${name}`} onClick={stop}><Square size={12} /> Stop</button>
          ) : (
            <button type="button" className="gv-btn" aria-label={`Test ${name}`} disabled={check === 'running'} onClick={() => void begin()}>
              <PlugZap size={12} /> Test
            </button>
          ))}
          <button type="button" className="gv-btn" aria-label={`Edit ${name}`} onClick={onEdit}><Pencil size={12} /> Edit</button>
          <button type="button" className="gv-btn" aria-label={`Remove ${name}`} onClick={onRemove}><Trash2 size={12} /> Remove</button>
        </div>
      </div>
      {problem && <span role="alert" style={WARNING}>Not used: {problem}</span>}
      {state && <span role="status" style={state.isProblem ? WARNING : { fontSize: 12 }}>{state.text}</span>}
    </div>
  );
}

export function Connections(props: {
  readonly client: GoodVibesClient;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'connectionChanges'>;
  /** The settings were opened for the provider of a chat's model, and it is none of those there are. */
  readonly gone: string | undefined;
  readonly onNotify: Notify;
  readonly onChanged: () => void;
}) {
  const { client, state, gone, onNotify, onChanged } = props;
  const [list, setList] = useState<ConnectionList>();
  const { readings, read } = useReadings(client);
  const [edited, setEdited] = useState<Connection | 'new'>();
  const [removing, setRemoving] = useState<Connection>();
  useOnChange([client], () => setList(undefined));

  const load = (why?: WhyRead): Promise<void> => read<ConnectionList>('connections', 'providers.connections.list', {}, setList, why);
  useReadingByItself(client, state.connection === 'connected', state.connectionChanges, (why) => {
    void load(why);
    if (why.isChanged) onChanged();
  });
  const remove = async ({ id, name }: Connection): Promise<void> => {
    try {
      await removeConnection(programCallOf(client), id);
      onNotify(`${name} is removed.`, 'info');
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  const connections = list?.connections ?? [];

  return (
    <div className="gv-card">
      <div className="gv-row-between">
        <strong>Connections</strong>
        <button type="button" className="gv-btn" disabled={!list || list.problem !== undefined} onClick={() => setEdited('new')}>
          <Plus size={12} /> Add a connection
        </button>
      </div>
      <span className="gv-muted" style={{ fontSize: 12 }}>Proxies and model servers of your own. Their models are in the model picker.</span>
      <ReadingLine reading={readings['connections']} what="Connections" onLoad={() => void load({ isByPerson: true })} />
      {list?.problem && <span role="alert" style={WARNING}>{list.problem}</span>}
      {connections.map((connection) => (
        <ConnectionRow
          key={connection.id}
          client={client}
          connection={connection}
          onEdit={() => setEdited(connection)}
          onRemove={() => setRemoving(connection)}
        />
      ))}
      {gone !== undefined && list && list.problem === undefined && !connections.some(({ id }) => id === gone) && (
        <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }} data-row={gone}>
          <span style={{ ...WARNING, flex: '1 1 200px' }}>{modelFromNowhere(gone)}</span>
          <button type="button" className="gv-btn" onClick={() => setEdited('new')}><Plus size={12} /> Add it as a connection</button>
        </div>
      )}
      {edited && (
        <ConnectionForm
          client={client}
          connection={edited === 'new' ? undefined : edited}
          onNotify={onNotify}
          onClose={() => setEdited(undefined)}
        />
      )}
      <ConfirmDialog
        open={removing !== undefined}
        title={`Remove ${removing?.name ?? ''}?`}
        message="Its key is deleted. Conversations with its models stay. To go on in one, choose another model there."
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          if (removing) void remove(removing);
          setRemoving(undefined);
        }}
      />
    </div>
  );
}
