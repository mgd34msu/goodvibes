import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pencil, Plus, Server, Trash2, X } from 'lucide-react';
import type { ConnectionState, EnvironmentPoolRecord, MultiEnvironmentConnectionPool, NotConnectedError, RouteKind } from '@goodvibes/client-runtime';
import {
  emptyHost,
  formatRouteTierBadge,
  HostCall,
  HostNotPairedError,
  isOverRelayOnly,
  typedHostOf,
  wayByAddress,
  whyNoConnection,
  whyNotOpen,
  type SavedHost,
  type TypedHost,
} from '@goodvibes/client-runtime/hosts';
import { invokeTauri, isWindowUsed } from '../lib/desktop-bridge.ts';
import {
  accessOf,
  goToHost,
  hostOfEnvironment,
  hostOfLeftOut,
  hostOfNewWindow,
  hostsView,
  openHost,
  pairAgain,
  quotedHost,
  readHosts,
  rememberHost,
  removeHost,
  saveHost,
  showHosts,
  takeHosts,
  THIS_COMPUTER,
  useHostsView,
  whereWindowIs,
  type HostForm,
} from '../lib/desktop-hosts.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { rememberConnection } from '../lib/relay-pairings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeRemoveSessionStorage } from '../lib/safe-browser.ts';
import { ConfirmDialog } from './Overlays.tsx';

const WAYS: readonly RouteKind[] = ['loopback', 'lan', 'tailnet', 'public', 'ssh', 'relay'];
/** Most hosts have answered by then, and nothing needs to be said. */
const SAY_AFTER_MS = 1_000;
const ASK_AGAIN_MS = 5_000;

export interface DesktopHostsProps {
  readonly openPool: () => MultiEnvironmentConnectionPool;
  readonly environments: readonly EnvironmentPoolRecord[];
  readonly activeEnvId: string;
  readonly connection: ConnectionState;
  readonly lastError: NotConnectedError | undefined;
  /** What is open, as in the address of the page: `session/<id>`, `work`. */
  readonly shows: string;
  readonly onSwitchEnvironment: (envId: string) => void;
  readonly onSwitchHost: (hostId: string) => void;
}

/** Tells the desktop app where this window is, for its title, the dot in the menus and the same window after an update. */
const tellWhere = (host: {
  readonly hostId: string | null;
  readonly label: string;
  readonly routeTier: string;
  readonly isConnected: boolean;
  readonly shows?: string;
}): void => {
  void invokeTauri('show_desktop_host', { host }).catch(() => {});
};

/** Brings the window to its host, and says so when that can't be reached. */
export function DesktopHosts(props: DesktopHostsProps) {
  const { environments, activeEnvId, connection, shows, onSwitchHost } = props;
  const { hosts, note, form } = useHostsView();
  const latest = useRef(props);
  latest.current = props;
  const followed = useRef<HostCall<string> | undefined>(undefined);
  const [away, setAway] = useState<{ readonly text: string; readonly needsCode: boolean } | undefined>(undefined);

  const shownId = hostOfEnvironment(activeEnvId);
  const host = hosts.find(({ id }) => id === shownId);
  const environment = environments.find(({ environmentId }) => environmentId === activeEnvId);
  const label = host?.label ?? environment?.label ?? '';
  const kind = environment?.activeRoute?.kind ?? host?.routeTier ?? environment?.routes[0]?.kind;
  const isConnected = connection === 'connected';

  useEffect(() => {
    const take = (event: Event): void => { takeHosts((event as CustomEvent<unknown>).detail); };
    window.addEventListener('goodvibes:hosts-changed', take);
    return () => {
      window.removeEventListener('goodvibes:hosts-changed', take);
      // Signed out meanwhile, the window doesn't go to the host that is still being called
      showHosts({ callingId: undefined, note: undefined, form: undefined });
      tellWhere({ hostId: null, label: '', routeTier: '', isConnected: false });
    };
  }, []);

  useEffect(() => {
    if (label) tellWhere({ hostId: shownId ?? null, label, routeTier: kind ? formatRouteTierBadge(kind) : '', isConnected, shows });
  }, [shownId, label, kind, isConnected, shows]);

  // The window opens on this computer at once, and goes on to its host as soon as that answers
  useEffect(() => {
    let isOver = false;
    let sayWaiting: ReturnType<typeof setTimeout> | undefined;
    const follow = async (): Promise<void> => {
      const first = hostOfNewWindow(await readHosts());
      if (!first || isOver) return;
      const name = quotedHost(first);
      /** Another window may remove the host meanwhile, choose another default or change the address. */
      const wanted = (): SavedHost | undefined => {
        const now = hostOfNewWindow(hostsView().hosts);
        return now?.id === first.id ? now : undefined;
      };
      const call = new HostCall<string>(name, async () => {
        const host = wanted();
        const envId = host && await openHost(latest.current.openPool(), host);
        const now = wanted();
        if (now && (now.url !== host?.url || now.relayUrl !== host.relayUrl)) throw new Error('its address was changed just now');
        return now && envId;
      }, () => {});
      followed.current = call;
      const sayWhy = (): void => {
        const isRefused = call.problem instanceof HostNotPairedError;
        showHosts({ note: { text: `${call.whyNotThere()} ${whereWindowIs()}`, host: first, helps: isRefused ? 'pairing' : undefined } });
      };
      sayWaiting = setTimeout(sayWhy, SAY_AFTER_MS);
      await Promise.race([call.firstTry, call.stopped]);
      clearTimeout(sayWaiting);
      const { problem } = call;
      if (problem && !call.isStopped) sayWhy();
      const envId = await call.untilOpen();
      if (envId === undefined) {
        // It has answered by now, but needs a new pairing code
        if (!call.isStopped && call.problem !== problem) sayWhy();
        else if (!wanted() && hostsView().note?.host === first) showHosts({ note: undefined });
        return;
      }
      if (latest.current.activeEnvId === envId) return;
      if (isWindowUsed()) showHosts({ note: { text: `${name} can be reached now.`, host: first, helps: 'going' } });
      else latest.current.onSwitchEnvironment(envId);
    };
    void follow().catch(() => {});
    return () => {
      isOver = true;
      clearTimeout(sayWaiting);
      followed.current?.stop();
    };
  }, []);

  const shownBefore = useRef(activeEnvId);
  useEffect(() => {
    const hasMoved = shownBefore.current !== activeEnvId;
    shownBefore.current = activeEnvId;
    const said = hostsView().note;
    showHosts(hasMoved ? { shownId, note: said?.isOfMove && shownId === THIS_COMPUTER ? said : undefined, callingId: undefined } : { shownId });
    if (hasMoved && isWindowUsed()) followed.current?.stop();
    if (shownId !== undefined) {
      // The app finds this computer by itself, and the page comes back to the others by way of the list, where their keys are
      for (const key of ['gv_ws_url', 'gv_env_id', 'gv_env_label']) safeRemoveSessionStorage(key);
      rememberConnection(undefined);
    }
    if (hasMoved || (shownId !== undefined && shownId !== THIS_COMPUTER)) rememberHost(shownId);
  }, [activeEnvId, shownId, isConnected]);

  // A host was taken from the list, here or in another window
  useEffect(() => {
    if (hosts.length === 0) return;
    const said = hostsView().note?.host;
    if (said && !hosts.some(({ id }) => id === said.id)) showHosts({ note: undefined });
    for (const { environmentId } of environments) {
      const hostId = hostOfEnvironment(environmentId);
      if (hostId === undefined || hosts.some(({ id }) => id === hostId)) continue;
      if (environmentId === activeEnvId) onSwitchHost(THIS_COMPUTER);
      else latest.current.openPool().removeEnvironment(environmentId);
    }
  }, [activeEnvId, environments, hosts, onSwitchHost]);

  const hostAway = host !== undefined && host.id !== THIS_COMPUTER && !isConnected ? host : undefined;
  useEffect(() => {
    if (!hostAway) return undefined;
    let isAsking = false;
    let isOver = false;
    const ask = async (): Promise<void> => {
      if (isAsking) return;
      isAsking = true;
      const said = latest.current.lastError ?? new Error('the connection is gone');
      const why = await accessOf(hostAway).then((access) => whyNoConnection(said, hostAway, access)).catch((err: unknown) => err);
      isAsking = false;
      if (!isOver) setAway({ text: whyNotOpen(quotedHost(hostAway), why), needsCode: why instanceof HostNotPairedError });
    };
    let timer = setTimeout(function again(): void {
      void ask();
      timer = setTimeout(again, ASK_AGAIN_MS);
    }, SAY_AFTER_MS);
    return () => {
      isOver = true;
      clearTimeout(timer);
      setAway(undefined);
    };
  }, [hostAway]);

  const line: { readonly text: string; readonly buttons: ReactNode } | undefined = hostAway && away
    ? {
        text: away.text,
        buttons: (
          <>
            {away.needsCode && (
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => pairAgain(hostAway, away.text)}>Enter a Pairing Code</button>
            )}
            <button type="button" className="gv-btn" onClick={() => onSwitchHost(THIS_COMPUTER)}>Go to This Computer</button>
          </>
        ),
      }
    : note && {
        text: note.text,
        buttons: (
          <>
            {note.helps === 'pairing' && (
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => pairAgain(note.host, '')}>Enter a Pairing Code</button>
            )}
            {note.helps === 'going' && (
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => onSwitchHost(note.host.id)}>Go to {note.host.label}</button>
            )}
            <button type="button" className="gv-icon-btn" aria-label="Close" onClick={() => showHosts({ note: undefined })}><X size={14} /></button>
          </>
        ),
      };

  return (
    <>
      {line && (
        <div className="gv-banner-warn gv-row-between" role="status" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span style={{ overflowWrap: 'anywhere' }}>{line.text}</span>
          <span className="gv-row" style={{ gap: 6 }}>{line.buttons}</span>
        </div>
      )}
      {form && (
        <HostDialog
          form={form}
          onClose={() => showHosts({ form: undefined })}
          onSaved={(saved) => {
            showHosts({ form: undefined });
            if (form.goesThere) onSwitchHost(saved.id);
          }}
        />
      )}
    </>
  );
}

function Field({ name, hint, children }: { readonly name: string; readonly hint?: string; readonly children: ReactNode }) {
  return (
    <label className="gv-dest-stack" style={{ gap: 4 }}>
      <span style={{ fontSize: 12 }}>{name}</span>
      {children}
      {hint && <span className="gv-muted" style={{ fontSize: 12 }}>{hint}</span>}
    </label>
  );
}

function HostDialog({ form, onClose, onSaved }: {
  readonly form: HostForm;
  readonly onClose: () => void;
  readonly onSaved: (host: SavedHost) => void;
}) {
  const [typed, setTyped] = useState(form.typed);
  const [problem, setProblem] = useState(form.why);
  const [isSaving, setSaving] = useState(false);
  const saving = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => saving.current?.abort(), []);

  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLFormElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'confirm', onEscape: onClose });

  const change = (part: Partial<TypedHost>): void => setTyped((now) => ({ ...now, ...part }));
  const save = async (): Promise<void> => {
    if (isSaving) return;
    const stop = new AbortController();
    saving.current = stop;
    setSaving(true);
    setProblem(undefined);
    try {
      onSaved(await saveHost(typed, stop.signal));
    } catch (err) {
      if (stop.signal.aborted) return;
      setProblem(errMsg(err));
      setSaving(false);
    }
  };
  const told = wayByAddress(typed);
  const isKnown = typed.id !== undefined;
  const title = isKnown ? `Host ${quotedHost(typed)}` : 'New Host';

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop gv-modal-layer-confirm" onClick={onClose}>
      <form
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal gv-dest-stack"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ maxWidth: 480, padding: 18 }}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="gv-row-between">
          <strong>{title}</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onClose}><X size={15} /></button>
        </div>
        {problem && <div className="gv-banner-warn" role="alert" style={{ overflowWrap: 'anywhere' }}>{problem}</div>}
        <Field name="Name">
          <input
            className="gv-input"
            data-modal-initial-focus={isKnown ? undefined : 'true'}
            placeholder="My server"
            value={typed.label}
            onChange={({ target }) => change({ label: target.value })}
          />
        </Field>
        <Field name="Address">
          <input
            className="gv-input gv-mono"
            placeholder="https://my-server:4878"
            autoCapitalize="off"
            spellCheck={false}
            value={typed.url}
            onChange={({ target }) => change({ url: target.value })}
          />
        </Field>
        <Field name="Address of a Relay (Optional)" hint='The text from the other computer that begins with "gvrelay1.", for when it can only be reached over a relay.'>
          <input
            className="gv-input gv-mono"
            type={typed.relayUrl.trim().startsWith('gvrelay1.') ? 'password' : 'text'}
            autoComplete="off"
            value={typed.relayUrl}
            onChange={({ target }) => change({ relayUrl: target.value })}
          />
        </Field>
        <Field name="Reached Over">
          <select className="gv-select" value={typed.routeTier ?? ''} onChange={({ target }) => change({ routeTier: WAYS.find((way) => way === target.value) })}>
            <option value="">{told ? `By its address (${formatRouteTierBadge(told)})` : 'By its address'}</option>
            {WAYS.map((way) => <option key={way} value={way}>{formatRouteTierBadge(way)}</option>)}
          </select>
        </Field>
        <Field name="Pairing Code" hint='Run "goodvibes pair" on the other computer and enter the code here, or the link. A code works once and for 5 minutes.'>
          <input
            className="gv-input gv-mono"
            data-modal-initial-focus={isKnown ? 'true' : undefined}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={typed.pairingCode}
            onChange={({ target }) => change({ pairingCode: target.value })}
          />
        </Field>
        <label className="gv-check-label">
          <input type="checkbox" checked={typed.isDefault} onChange={({ target }) => change({ isDefault: target.checked })} />
          New windows open on this host as long as it can be reached
        </label>
        <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="gv-btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving}>{isSaving ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>,
    portalTarget,
  );
}

/** The list in the settings. */
export function DesktopHostsCard({ onNotify }: { readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void }) {
  const { hosts, leftOut, shownId, callingId } = useHostsView();
  const [removing, setRemoving] = useState<SavedHost | undefined>(undefined);
  const say = useRef(onNotify);
  say.current = onNotify;
  useEffect(() => { void readHosts().catch((err: unknown) => say.current(errMsg(err), 'error')); }, []);

  const remove = async (host: SavedHost): Promise<void> => {
    setRemoving(undefined);
    try {
      await removeHost(host);
      onNotify(`Removed ${quotedHost(host)}`, 'info');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-card" data-testid="desktop-hosts">
      <div className="gv-row-between">
        <strong><Server size={13} /> Hosts</strong>
        <button type="button" className="gv-btn" onClick={() => showHosts({ form: { typed: emptyHost(), goesThere: false } })}>
          <Plus size={12} /> New Host
        </button>
      </div>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        GoodVibes on your other computers. New windows open on the default one as long as it can be reached.
      </div>
      {hosts.map((host) => (
        <div key={host.id} className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <strong>{host.label}</strong>
            <span className="gv-pill">{formatRouteTierBadge(host.routeTier)}</span>
            {host.isDefault && <span className="gv-pill">default</span>}
            {host.id === shownId && <span className="gv-pill gv-pill-ok">this window</span>}
            {host.id !== THIS_COMPUTER && !isOverRelayOnly(host) && <code className="gv-muted" style={{ overflowWrap: 'anywhere' }}>{host.url}</code>}
          </div>
          <div className="gv-row" style={{ gap: 6 }}>
            {host.id !== shownId && (
              <button type="button" className="gv-btn gv-btn-accent" disabled={callingId === host.id} onClick={() => goToHost(host.id)}>
                {callingId === host.id ? 'Calling…' : 'Go There'}
              </button>
            )}
            {host.id !== THIS_COMPUTER && (
              <>
                <button type="button" className="gv-icon-btn" aria-label={`Change ${host.label}`} title="Change" onClick={() => showHosts({ form: { typed: typedHostOf(host), goesThere: false } })}>
                  <Pencil size={13} />
                </button>
                <button type="button" className="gv-icon-btn" aria-label={`Remove ${host.label}`} title="Remove" onClick={() => setRemoving(host)}>
                  <Trash2 size={13} />
                </button>
              </>
            )}
          </div>
        </div>
      ))}
      {leftOut?.map((entry) => {
        const host = hostOfLeftOut(entry);
        return (
          <div key={host.id} className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              <strong>{host.label}</strong>
              <span className="gv-pill gv-pill-warn">can’t be used</span>
              <span className="gv-muted" style={{ overflowWrap: 'anywhere' }}>{entry.why}</span>
            </div>
            <div className="gv-row" style={{ gap: 6 }}>
              {/^[\w.-]+$/.test(host.id) && (
                <button type="button" className="gv-icon-btn" aria-label={`Change ${host.label}`} title="Change" onClick={() => showHosts({ form: { typed: { ...typedHostOf(host), routeTier: undefined }, goesThere: false } })}>
                  <Pencil size={13} />
                </button>
              )}
              <button type="button" className="gv-icon-btn" aria-label={`Remove ${host.label}`} title="Remove" onClick={() => setRemoving(host)}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        );
      })}
      {removing && (
        <ConfirmDialog
          open
          title={`Remove ${quotedHost(removing)}?`}
          message="It goes from this list, and its pairing with this computer ends if it can be reached. Nothing is deleted on it."
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(undefined)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </div>
  );
}
