/** The proxies and model servers a person added: their list in the settings, and the form for one of them. */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Pencil, PlugZap, Plus, Trash2 } from 'lucide-react';
import {
  checkConnection,
  loadConnections,
  removeConnection,
  saveConnection,
  testConnection,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import {
  CONNECTION_FORMAT_NAMES,
  CONNECTION_FORMATS,
  connectionCheckLine,
  connectionKeyLine,
  connectionNameOf,
  hasKeyFor,
  MAX_CONNECTION_NAME_CHARS,
  typedModels,
  type Connection,
  type ConnectionCheck,
  type ConnectionFormat,
  type ConnectionList,
  type ConnectionTest,
} from '@goodvibes/contracts/connections';
import { isAtServerOf, keyIsForLine } from '@goodvibes/contracts/server-address';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { AS_TYPED, COLUMN, Field, KeyField, WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { programCallOf, SignInDialogFrame } from './ProgramSignIn.tsx';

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
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const { client, onNotify, onSaved, onClose } = props;
  const call = programCallOf(client);
  const [connection, setConnection] = useState(props.connection);
  const [draft, setDraft] = useState(() => draftOf(props.connection));
  const newest = useRef(draft);
  newest.current = draft;
  const [check, setCheck] = useState<ConnectionCheck>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState<'check' | 'save'>();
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

  /** Another one with every address, key or format: what comes of the one before is no longer of use. */
  const asked = useRef(0);
  const change = (next: Partial<Draft>): void => {
    setDraft((now) => ({ ...now, ...next }));
    setSaved(false);
    if (next.name !== undefined || next.models !== undefined) return;
    asked.current += 1;
    setCheck(undefined);
    setBusy((now) => (now === 'check' ? undefined : now));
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
    const turn = asked.current;
    setBusy('check');
    try {
      const found = await checkConnection(call, question);
      if (asked.current !== turn) return;
      setCheck(found);
      if (hasKey && !isAtServerOf(found.address, draft.address)) setMovedTo(found.address);
      setDraft((now) => ({ ...now, address: found.address, format: found.format }));
      setBusy(undefined);
    } catch (err) {
      if (asked.current !== turn) return;
      say(err);
      setBusy(undefined);
    }
  };
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const turn = asked.current;
    setBusy('save');
    try {
      const { connection: kept, check: found } = await saveConnection(call, {
        ...question,
        name: draft.name.trim() || connectionNameOf(draft.address),
        models,
      });
      onSaved();
      const isTypedOn = newest.current !== draft;
      if (found.problem === undefined || models.length > 0) {
        onNotify(`${kept.name} is saved. ${connectionCheckLine(found, models)}`, found.problem === undefined ? 'success' : 'info');
        if (!isTypedOn) {
          onClose();
          return;
        }
      }
      setConnection(kept);
      // What was typed while it was saved stays, to be saved as well.
      setDraft((now) => typedSince(now, draft, draftOf(kept)));
      if (asked.current === turn) setCheck(found);
      setSaved(!isTypedOn);
    } catch (err) {
      say(err);
    } finally {
      setBusy(undefined);
    }
  };
  const leave = (): void => { if (isTyped) setLeaving(true); else onClose(); };

  return (
    <SignInDialogFrame title={props.connection ? `Edit ${props.connection.name}` : 'Add a connection'} onClose={leave}>
      <form style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={(event) => void save(event)}>
        <Field label="Address" help="Where the proxy or model server is. On this computer, in your network or on the internet.">
          <span className="gv-row">
            <input
              {...AS_TYPED}
              className="gv-input gv-mono"
              style={{ flex: 1, minWidth: 0 }}
              autoComplete="off"
              inputMode="url"
              placeholder="http://localhost:4000"
              value={draft.address}
              onChange={(event) => change({ address: event.target.value, ...(draft.isFormatChosen ? {} : { format: '' }) })}
            />
            <button type="button" className="gv-btn" disabled={busy !== undefined || !draft.address.trim()} onClick={() => void read()}>
              {busy === 'check' ? 'Reading…' : 'Read models'}
            </button>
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
            <option value="">Recognise it</option>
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
        {check && (
          <span role="status" style={check.problem === undefined ? { fontSize: 12 } : WARNING}>
            {saved && 'Saved. '}{connectionCheckLine(check, models)}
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
          <button type="button" className="gv-btn" onClick={leave}>{saved ? 'Close' : 'Cancel'}</button>
          <button type="submit" className="gv-btn gv-btn-accent" disabled={busy !== undefined || !draft.address.trim() || (saved && !isTyped)}>
            {busy === 'save' ? 'Saving…' : 'Save'}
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

export function Connections(props: { readonly client: GoodVibesClient; readonly onNotify: Notify; readonly onChanged: () => void }) {
  const { client, onNotify, onChanged } = props;
  const [list, setList] = useState<ConnectionList>();
  const [problem, setProblem] = useState<string>();
  /** What the last test of a connection found out; nothing while it runs. */
  const [tests, setTests] = useState<ReadonlyMap<string, ConnectionTest | undefined>>(new Map());
  const [edited, setEdited] = useState<Connection | 'new'>();
  const [removing, setRemoving] = useState<Connection>();
  const shownClient = useRef<GoodVibesClient | undefined>(undefined);

  const read = useCallback(async (): Promise<void> => {
    try {
      const now = await loadConnections(programCallOf(client));
      if (shownClient.current !== client) return;
      setList(now);
      setProblem(undefined);
    } catch (err) {
      if (shownClient.current === client) setProblem(errMsg(err));
    }
  }, [client]);
  useEffect(() => {
    shownClient.current = client;
    setTests(new Map());
    void read();
    return () => { shownClient.current = undefined; };
  }, [client, read]);

  const changed = (): void => {
    setTests(new Map());
    onChanged();
    void read();
  };
  const test = async ({ id }: Connection): Promise<void> => {
    const show = (found: ConnectionTest | undefined): void => {
      if (shownClient.current === client) setTests((known) => new Map(known).set(id, found));
    };
    show(undefined);
    try {
      show(await testConnection(programCallOf(client), id));
    } catch (err) {
      show({ works: false, message: errMsg(err) });
    }
  };
  const remove = async ({ id, name }: Connection): Promise<void> => {
    try {
      await removeConnection(programCallOf(client), id);
      onNotify(`${name} is removed.`, 'info');
      changed();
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
      {(problem ?? list?.problem) && <span role="alert" style={WARNING}>{problem ?? list?.problem}</span>}
      {connections.map((connection) => {
        const { id, name, address, format } = connection;
        const found = tests.get(id);
        const isTesting = tests.has(id) && !found;
        return (
          <div key={id} style={COLUMN}>
            <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div style={{ minWidth: 0, fontSize: 12 }}>
                <strong>{name}</strong>
                <div className="gv-mono" style={{ overflowWrap: 'anywhere' }}>{address}</div>
                <div className="gv-muted">{CONNECTION_FORMAT_NAMES[format]} · {connectionKeyLine(connection)}</div>
              </div>
              <div className="gv-row-wrap">
                {connection.problem === undefined && (
                  <button type="button" className="gv-btn" aria-label={`Test ${name}`} disabled={isTesting} onClick={() => void test(connection)}>
                    <PlugZap size={12} /> {isTesting ? 'Testing…' : 'Test'}
                  </button>
                )}
                <button type="button" className="gv-btn" aria-label={`Edit ${name}`} onClick={() => setEdited(connection)}><Pencil size={12} /> Edit</button>
                <button type="button" className="gv-btn" aria-label={`Remove ${name}`} onClick={() => setRemoving(connection)}><Trash2 size={12} /> Remove</button>
              </div>
            </div>
            {connection.problem && <span role="alert" style={WARNING}>Not used: {connection.problem}</span>}
            {found && <span role="status" style={found.works ? { fontSize: 12 } : WARNING}>{found.message}</span>}
          </div>
        );
      })}
      {edited && (
        <ConnectionForm
          client={client}
          connection={edited === 'new' ? undefined : edited}
          onNotify={onNotify}
          onSaved={changed}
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
