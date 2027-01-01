/** The SSH hosts: adding, changing and removing them, the keys by which they are known, and the commands on them. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { checkSshHost, followSshRuns, forgetSshKey, trustKeyAndRun, trustSshKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  EMPTY_SSH_HOST,
  SSH_HOST_FIELDS,
  sshHostDraftAfter,
  sshHostDraftOf,
  sshHostOf,
  sshHostRemovedText,
  sshSignInText,
  sshStillRunning,
  withShownSshKey,
  withSshHost,
  withSshKey,
  type SshHost,
  type SshHostInList,
  type SshHostKey,
  type SshRun,
} from '@goodvibes/contracts/ssh-runs';
import type { OwnChanges } from '../lib/optimistic-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field, WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { SshCommands } from './SshCommands.tsx';
import { SshHostKeyNote } from './SshHostKeyNote.tsx';

/** The same fields for a new host and for one that is changed. */
function HostForm({ host, isRemoved, onSave, onClose }: {
  /** As it is now, or was when it was removed. */
  readonly host: SshHost | undefined;
  readonly isRemoved: boolean;
  /** False when the service did not take it, and what is filled in stays then. */
  readonly onSave: (input: Omit<SshHost, 'id'>) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState(host ? sshHostDraftOf(host) : EMPTY_SSH_HOST);
  const [isSaving, setIsSaving] = useState(false);
  const latest = useRef(draft);
  latest.current = draft;
  const before = useRef(host);
  useOnChange([host], () => {
    const was = before.current;
    before.current = host;
    if (was && host) setDraft((typed) => sshHostDraftAfter(typed, sshHostDraftOf(was), sshHostDraftOf(host)));
  });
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
      {host && isRemoved && <div role="status" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{sshHostRemovedText(host.label)}</div>}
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

/** Connecting to a host to see its key, from this window. */
interface Look {
  /** Where that was. The host can have been changed in another window since. */
  readonly at: string;
  /** Missing while it goes on. */
  readonly problem?: string;
}

export function SshHosts({ client, isConnected, hosts, own, heading, onHosts, onNotify }: {
  readonly client: GoodVibesClient;
  readonly isConnected: boolean;
  readonly hosts: readonly SshHostInList[];
  readonly own: OwnChanges;
  readonly heading: string;
  /** Something was changed here, and that is what the list holds after it. */
  readonly onHosts: (change: (hosts: readonly SshHostInList[]) => readonly SshHostInList[]) => void;
  readonly onNotify: Notify;
}) {
  const [changing, setChanging] = usePlaceState<SshHost | undefined>('infra.ssh.changing', undefined);
  const [removingId, setRemoving] = useState<string>();
  const removing = hosts.find(({ id }) => id === removingId);
  const [looks, setLooks] = useState<Readonly<Record<string, Look | undefined>>>({});
  const [runs, setRuns] = useState<readonly SshRun[]>([]);
  const { run: ask, tellError } = useClientCalls(client, onNotify, () => {
    setChanging(undefined);
    setRemoving(undefined);
    setLooks({});
    setRuns([]);
  });
  useEffect(() => (isConnected ? followSshRuns(client, setRuns, tellError) : undefined), [client, isConnected]);
  // It can have been removed elsewhere while it is asked about here
  useOnChange([hosts], () => setRemoving((asked) => (hosts.some(({ id }) => id === asked) ? asked : undefined)));
  // It can have been changed in another window
  useLayoutEffect(() => setChanging((shown) => shown && (hosts.find(({ id }) => id === shown.id) ?? shown)), [hosts]);

  /** Changes something about the hosts, of which the service tells every window once. */
  const change = <T,>(work: (c: GoodVibesClient) => Promise<T>, use: (answer: T) => void): Promise<boolean> => (
    ask((c) => own.change(() => work(c), () => ({ sshHosts: 1 })), use)
  );
  const note = (id: string, look: Look | undefined): void => setLooks((before) => ({ ...before, [id]: look }));
  /** Connects to a host to see whether its key is known, so that the first command there works. */
  const look = (host: SshHost): void => {
    const { id } = host;
    const at = sshSignInText(host);
    note(id, { at });
    void ask(async (c): Promise<{ readonly hostKey?: SshHostKey | undefined; readonly problem?: string }> => {
      try {
        // It goes on when the person looks at another page meanwhile, and every window shows what comes of it
        return { hostKey: await own.change(() => checkSshHost(c, id), () => ({ sshHosts: 1 })) };
      } catch (err) {
        return { problem: errMsg(err) };
      }
    }, ({ hostKey, problem }) => {
      note(id, problem === undefined ? undefined : { at, problem });
      if (problem === undefined) onHosts((all) => withShownSshKey(all, host, hostKey));
    });
  };
  const save = (input: Omit<SshHost, 'id'>): Promise<boolean> => change((c) => c.call<SshHostInList>('ssh.hosts.upsert', { ...input, id: changing?.id }), (host) => {
    onNotify(`${changing ? 'Saved' : 'Added'} "${host.label}"`, 'success');
    onHosts((all) => withSshHost(all, host));
    look(host);
  });
  const forget = (hostId: string, hostKey: SshHostKey): Promise<boolean> => (
    change((c) => forgetSshKey(c, hostId), () => onHosts((all) => withSshKey(all, hostKey.name, { ...hostKey, known: [] })))
  );

  return (
    <div className="gv-dest-grid">
      <HostForm
        key={changing?.id ?? ''}
        host={changing}
        isRemoved={!hosts.some(({ id }) => id === changing?.id)}
        onSave={save}
        onClose={() => setChanging((now) => (now?.id === changing?.id ? undefined : now))}
      />
      <div className="gv-card">
        <strong>{heading}</strong>
        {hosts.map((host) => {
          const { id, label, hostKey } = host;
          const seen = looks[id]?.at === sshSignInText(host) ? looks[id] : undefined;
          return (
            <div key={id} data-row={id} style={{ fontSize: 12 }}>
              <div className="gv-row-between">
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{label}</strong> ({sshSignInText(host)})</span>
                <span className="gv-row">
                  <button type="button" className="gv-icon-btn" aria-label={`Change SSH host ${label}`} onClick={() => setChanging(host)}><Pencil size={12} /></button>
                  <button type="button" className="gv-icon-btn" aria-label={`Remove SSH host ${label}`} onClick={() => setRemoving(id)}><Trash2 size={12} /></button>
                </span>
              </div>
              {seen && seen.problem === undefined && <div className="gv-muted" role="status">Connecting to {label} to see its key…</div>}
              {seen?.problem !== undefined && <div role="alert" style={{ ...WARNING, overflowWrap: 'anywhere' }}>{seen.problem}</div>}
              {hostKey && (
                <SshHostKeyNote
                  host={label}
                  hostKey={hostKey}
                  trustLabel="Trust this key"
                  onTrust={() => change((c) => trustSshKey(c, id, hostKey), () => {
                    onHosts((all) => withSshKey(all, hostKey.name, undefined));
                    onNotify(`${label} is known by this key now`, 'success');
                  })}
                  onForget={() => forget(id, hostKey)}
                />
              )}
            </div>
          );
        })}
        <SshCommands
          client={client}
          isConnected={isConnected}
          hosts={hosts}
          runs={runs}
          onTrustAndRun={(run, { name }, use) => change((c) => trustKeyAndRun(c, run), (next) => {
            onHosts((all) => withSshKey(all, name, undefined));
            use(next);
          })}
          onForgetKey={forget}
          onNotify={onNotify}
        />
      </div>
      <ConfirmDialog
        open={removing !== undefined}
        title="Remove SSH Host?"
        message={!removing ? '' : [`Remove "${removing.label}" (${sshSignInText(removing)})?`, sshStillRunning(runs, removing.id)].filter(Boolean).join(' ')}
        confirmLabel="Remove Host"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (!removing) return;
          const { id } = removing;
          if (changing?.id === id) setChanging(undefined);
          void ask((c) => own.change(
            () => c.call<{ readonly deleted: boolean }>('ssh.hosts.delete', { id }),
            ({ deleted }): { sshHosts?: number } => (deleted ? { sshHosts: 1 } : {}),
          ), () => onHosts((all) => all.filter((host) => host.id !== id)));
        }}
      />
    </div>
  );
}
