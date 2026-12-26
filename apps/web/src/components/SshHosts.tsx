/** The SSH hosts: adding, changing and removing them, the keys by which they are known, and the commands on them. */
import { useEffect, useRef, useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { checkSshHost, followSshRuns, trustSshKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  EMPTY_SSH_HOST,
  SSH_HOST_FIELDS,
  sshHostDraftOf,
  sshHostOf,
  sshStillRunning,
  type SshHost,
  type SshHostKey,
  type SshRun,
} from '@goodvibes/contracts/ssh-runs';
import { usePlaceState } from '../lib/page-place.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field, WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { SshCommands } from './SshCommands.tsx';
import { SshHostKeyNote } from './SshHostKeyNote.tsx';

const addressOf = ({ username, host, port }: SshHost): string => `${username}@${host}:${port}`;

/** The same fields for a new host and for one that is changed. */
function HostForm({ host, onSave, onClose }: {
  readonly host: SshHost | undefined;
  /** False when the service did not take it, and what is filled in stays then. */
  readonly onSave: (input: Omit<SshHost, 'id'>) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState(host ? sshHostDraftOf(host) : EMPTY_SSH_HOST);
  const [isSaving, setIsSaving] = useState(false);
  const latest = useRef(draft);
  latest.current = draft;
  const { problem, input } = sshHostOf(draft);
  const save = async (): Promise<void> => {
    if (!input || isSaving) return;
    setIsSaving(true);
    const isSaved = await onSave(input);
    setIsSaving(false);
    // What was typed since stays
    if (!isSaved || latest.current !== draft) return;
    if (host) onClose();
    else setDraft(EMPTY_SSH_HOST);
  };
  return (
    <form className="gv-card" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <strong>{host ? `Change ${host.label}` : 'New SSH Host'}</strong>
      {SSH_HOST_FIELDS.map(({ id, label, help, whenEmpty }) => (
        <Field key={id} label={label} help={help}>
          <input
            {...AS_TYPED}
            className="gv-input"
            inputMode={id === 'port' ? 'numeric' : undefined}
            placeholder={whenEmpty}
            value={draft[id]}
            onChange={(event) => setDraft((before) => ({ ...before, [id]: event.target.value }))}
          />
        </Field>
      ))}
      {problem !== undefined && SSH_HOST_FIELDS.some(({ id }) => draft[id] !== '') && <div className="gv-muted" style={{ fontSize: 12 }}>{problem}</div>}
      <div className="gv-row">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={!input || isSaving}>{host ? 'Save' : 'Add Host'}</button>
        {host && <button type="button" className="gv-btn" onClick={onClose}>Cancel</button>}
      </div>
    </form>
  );
}

/** What came of connecting to a host to see its key. */
interface Look {
  readonly isLooking?: true;
  readonly hostKey?: SshHostKey | undefined;
  readonly problem?: string;
}

export function SshHosts({ client, isConnected, hosts, heading, onChanged, onNotify }: {
  readonly client: GoodVibesClient;
  readonly isConnected: boolean;
  readonly hosts: readonly SshHost[];
  readonly heading: string;
  readonly onChanged: () => Promise<void>;
  readonly onNotify: Notify;
}) {
  const [changing, setChanging] = usePlaceState<SshHost | undefined>('infra.ssh.changing', undefined);
  const [removing, setRemoving] = useState<SshHost>();
  const [looks, setLooks] = useState<Readonly<Record<string, Look | undefined>>>({});
  const [runs, setRuns] = useState<readonly SshRun[]>([]);
  const leave = useRef(new AbortController());
  const { run: ask, tellError } = useClientCalls(client, onNotify, () => {
    setChanging(undefined);
    setRemoving(undefined);
    setLooks({});
    setRuns([]);
  });
  useEffect(() => {
    const now = leave.current = new AbortController();
    return () => now.abort();
  }, [client]);
  useEffect(() => (isConnected ? followSshRuns(client, setRuns, tellError) : undefined), [client, isConnected]);

  const note = (id: string, look: Look | undefined): void => setLooks((before) => ({ ...before, [id]: look }));
  /** Connects to a host to see whether its key is known, so that the first command there works. */
  const look = async ({ id }: SshHost): Promise<void> => {
    note(id, { isLooking: true });
    await ask(async (c): Promise<Look> => {
      try {
        return { hostKey: await checkSshHost(c, id, leave.current.signal) };
      } catch (err) {
        return { problem: errMsg(err) };
      }
    }, (found) => note(id, found));
  };
  const save = (input: Omit<SshHost, 'id'>): Promise<boolean> => ask((c) => c.call<SshHost>('ssh.hosts.upsert', { ...input, id: changing?.id }), async (host) => {
    onNotify(`${changing ? 'Saved' : 'Added'} "${host.label}"`, 'success');
    void look(host);
    await onChanged();
  });

  return (
    <div className="gv-dest-grid">
      <HostForm key={changing?.id ?? ''} host={changing} onSave={save} onClose={() => setChanging((now) => (now === changing ? undefined : now))} />
      <div className="gv-card">
        <strong>{heading}</strong>
        {hosts.map((host) => {
          const { id, label } = host;
          const { isLooking, problem, hostKey } = looks[id] ?? {};
          return (
            <div key={id} style={{ fontSize: 12 }}>
              <div className="gv-row-between">
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{label}</strong> ({addressOf(host)})</span>
                <span className="gv-row">
                  <button type="button" className="gv-icon-btn" aria-label={`Change SSH host ${label}`} onClick={() => setChanging(host)}><Pencil size={12} /></button>
                  <button type="button" className="gv-icon-btn" aria-label={`Remove SSH host ${label}`} onClick={() => setRemoving(host)}><Trash2 size={12} /></button>
                </span>
              </div>
              {isLooking && <div className="gv-muted" role="status">Connecting to {label} to see its key…</div>}
              {problem !== undefined && <div role="alert" style={{ ...WARNING, overflowWrap: 'anywhere' }}>{problem}</div>}
              {hostKey && (
                <SshHostKeyNote
                  ask={ask}
                  hostId={id}
                  host={label}
                  hostKey={hostKey}
                  trustLabel="Trust this key"
                  onTrust={() => ask((c) => trustSshKey(c, id, hostKey), () => {
                    note(id, undefined);
                    onNotify(`${label} is known by this key now`, 'success');
                  })}
                  onForgotten={() => note(id, { hostKey: { ...hostKey, known: [] } })}
                />
              )}
            </div>
          );
        })}
        <SshCommands client={client} isConnected={isConnected} hosts={hosts} runs={runs} onKeyChange={(id) => note(id, undefined)} onNotify={onNotify} />
      </div>
      <ConfirmDialog
        open={removing !== undefined}
        title="Remove SSH Host?"
        message={!removing ? '' : [`Remove "${removing.label}" (${addressOf(removing)})?`, sshStillRunning(runs, removing.id)].filter(Boolean).join(' ')}
        confirmLabel="Remove Host"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (!removing) return;
          if (changing?.id === removing.id) setChanging(undefined);
          void ask((c) => c.call('ssh.hosts.delete', { id: removing.id }), () => onChanged());
        }}
      />
    </div>
  );
}
