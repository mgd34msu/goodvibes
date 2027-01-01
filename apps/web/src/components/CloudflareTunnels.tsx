/** The tunnels of the account at Cloudflare and where the names of each lead. */
import { useState, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { tunnelState, type CloudflarePart } from '../lib/cloudflare.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { CloudflareList, useCloudflareRead } from './CloudflareList.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';

interface Tunnel {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

interface Rule {
  readonly hostname?: string | undefined;
  readonly path?: string | undefined;
  readonly service: string;
}

type InAccount = CloudflarePart & { readonly accountId: string };

export function CloudflareTunnels(part: InAccount) {
  const { call, act, isOff, accountId } = part;
  const list = useCloudflareRead<Tunnel>(part, 'cloudflare.tunnels.list', { accountId }, ({ tunnels }: { readonly tunnels: readonly Tunnel[] }) => tunnels);
  const [name, setName] = useState('');
  const [open, setOpen] = usePlaceState<string | undefined>('cloudflare.tunnel', undefined);
  const [leaving, setLeaving] = useState<Tunnel>();

  const create = (event: FormEvent): void => {
    event.preventDefault();
    const emptied = emptiedSince();
    void act(async () => {
      await call('cloudflare.tunnels.create', { accountId, name: name.trim() });
      return `Made the tunnel ${name.trim()}.`;
    }).then((isDone) => {
      if (!isDone) return;
      setName(emptied(name));
      list.load({ isChanged: true });
    });
  };
  const remove = ({ id: tunnelId, name: named }: Tunnel): void => {
    setLeaving(undefined);
    void act(async () => {
      await call('cloudflare.tunnels.delete', { accountId, tunnelId });
      return `Deleted the tunnel ${named}.`;
    }).then((isDone) => {
      if (isDone) list.load({ isChanged: true });
    });
  };

  return (
    <>
      <CloudflareList list={list} what="The tunnels" none="There is no tunnel." textOf={({ name: named }) => named}>
        {(tunnel) => (
          <div className="gv-dest-stack" style={{ gap: 6 }}>
            <div className="gv-row-between">
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{tunnel.name}</strong> <span className="gv-muted">{tunnelState(tunnel.status)}</span></span>
              <span className="gv-row">
                <button type="button" className="gv-btn" aria-expanded={open === tunnel.id} aria-label={`Names of ${tunnel.name}`} onClick={() => setOpen(open === tunnel.id ? undefined : tunnel.id)}>
                  Names
                </button>
                <button type="button" className="gv-icon-btn" aria-label={`Delete the tunnel ${tunnel.name}`} title="Delete" disabled={isOff} onClick={() => setLeaving(tunnel)}>
                  <Trash2 size={13} />
                </button>
              </span>
            </div>
            {open === tunnel.id && <TunnelNames {...part} tunnel={tunnel} />}
          </div>
        )}
      </CloudflareList>
      <form className="gv-dest-stack" style={{ gap: 6 }} onSubmit={create}>
        <Field label="Name of the new tunnel">
          <input {...AS_TYPED} className="gv-input" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <span><button type="submit" className="gv-btn" disabled={isOff || !name.trim()}>Add a tunnel</button></span>
      </form>
      <ConfirmDialog
        open={leaving !== undefined}
        title="Delete this tunnel?"
        message={`Nothing can be reached through ${leaving?.name ?? ''} any more.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => leaving && remove(leaving)}
        onCancel={() => setLeaving(undefined)}
      />
    </>
  );
}

interface NamedRule extends Rule {
  readonly hostname: string;
}

/** A name can lead to several addresses, each for the paths it is for. */
const shownName = ({ hostname, path }: NamedRule): string => (path ? `${hostname} ${path}` : hostname);

const NOTHING_TYPED: NamedRule = { hostname: '', service: '' };

function TunnelNames({ client, call, act, isOff, changes, accountId, tunnel }: InAccount & { readonly tunnel: Tunnel }) {
  const place = { accountId, tunnelId: tunnel.id };
  // The last rule has no name: it answers everything else.
  const list = useCloudflareRead({ client, changes }, 'cloudflare.tunnels.config.get', place, ({ ingress = [] }: { readonly ingress?: readonly Rule[] }) => (
    ingress.flatMap(({ hostname, path, service }) => (hostname ? [{ id: `${hostname}/${path ?? ''}`, hostname, path, service }] : []))
  ));
  const [typed, setTyped] = usePlaceState(`typed.cloudflare.names ${tunnel.id}`, NOTHING_TYPED);
  const [leaving, setLeaving] = useState<NamedRule>();
  const save = (event: FormEvent): void => {
    event.preventDefault();
    const rule = { hostname: typed.hostname.trim(), path: typed.path?.trim() || undefined, service: typed.service.trim() };
    void act(async () => {
      await call('cloudflare.tunnels.config.update', { ...place, rule });
      return `${shownName(rule)} leads to ${rule.service} now.`;
    }).then((isDone) => {
      if (!isDone) return;
      setTyped((now) => (now === typed ? NOTHING_TYPED : now));
      list.load({ isChanged: true });
    });
  };
  const remove = (rule: NamedRule): void => {
    setLeaving(undefined);
    void act(async () => {
      await call('cloudflare.tunnels.config.update', { ...place, remove: { hostname: rule.hostname, path: rule.path || undefined } });
      return `${shownName(rule)} no longer leads through ${tunnel.name}.`;
    }).then((isDone) => {
      if (isDone) list.load({ isChanged: true });
    });
  };
  return (
    <div className="gv-dest-stack" style={{ gap: 6, paddingLeft: 12 }}>
      <CloudflareList list={list} what="The names" none="No name leads through this tunnel." textOf={(rule) => `${shownName(rule)} ${rule.service}`}>
        {(rule) => (
          <div className="gv-row-between" style={{ fontSize: 12 }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{shownName(rule)}</strong> leads to {rule.service}</span>
            <span className="gv-row">
              <button type="button" className="gv-btn" aria-label={`Change where ${shownName(rule)} leads`} onClick={() => setTyped(rule)}>Change</button>
              <button type="button" className="gv-icon-btn" aria-label={`Take ${shownName(rule)} out of the tunnel`} title="Take it out" disabled={isOff} onClick={() => setLeaving(rule)}>
                <Trash2 size={13} />
              </button>
            </span>
          </div>
        )}
      </CloudflareList>
      <ConfirmDialog
        open={leaving !== undefined}
        title="Take this name out of the tunnel?"
        message={leaving ? `${shownName(leaving)} no longer leads to ${leaving.service}.` : ''}
        confirmLabel="Take it out"
        danger
        onConfirm={() => leaving && remove(leaving)}
        onCancel={() => setLeaving(undefined)}
      />
      <form className="gv-dest-stack" style={{ gap: 6 }} onSubmit={save}>
        <Field label="Name on the internet">
          <input {...AS_TYPED} className="gv-input" placeholder="app.example.com" value={typed.hostname} onChange={(event) => setTyped({ ...typed, hostname: event.target.value })} />
        </Field>
        <Field label="Only for this path (if you like)">
          <input {...AS_TYPED} className="gv-input" placeholder="^/docs" value={typed.path ?? ''} onChange={(event) => setTyped({ ...typed, path: event.target.value })} />
        </Field>
        <Field label="Address on this computer it leads to">
          <input {...AS_TYPED} className="gv-input" placeholder="http://127.0.0.1:3000" value={typed.service} onChange={(event) => setTyped({ ...typed, service: event.target.value })} />
        </Field>
        <span><button type="submit" className="gv-btn" disabled={isOff || !typed.hostname.trim() || !typed.service.trim()}>Save</button></span>
      </form>
    </div>
  );
}
