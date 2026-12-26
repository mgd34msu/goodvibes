import { inferRouteKindFromUrl } from '@goodvibes/client-runtime';
import {
  formatRouteTierBadge,
  loadSavedHostProfiles,
  normalizeDaemonWsUrl,
  removeSavedHostProfile,
  upsertSavedHostProfile,
  type CliHostSummary,
  type CliHostSwitchResult,
  type SavedHostProfile,
} from '../../cli-hosts.ts';
import type { WorkspaceModalOptions } from '../../commands.ts';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import {
  filterHostModalEntries,
  HOST_ROUTE_TIERS,
  type HostModalEntry,
} from '../modals/hosts.ts';
import { doneNotice, failedNotice, failure, listNotLoaded } from '../modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from '../tui-state.ts';
import { deleteLastCodePoint } from '../width.ts';
import { listStep, type ModalKeyEvent, type ModalNav } from './loaders.ts';

function deriveHostProfileId(label: string, url: string): string {
  const fromLabel = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64);
  if (fromLabel.length > 0 && fromLabel !== '.' && fromLabel !== '..') {
    return fromLabel;
  }
  const norm = normalizeDaemonWsUrl(url);
  if (norm) {
    try {
      const host = new URL(norm.httpBaseUrl).hostname.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64);
      if (host && host !== '.' && host !== '..') return host;
    } catch {
      // fall through
    }
  }
  return `host-${Date.now().toString(36)}`;
}

function mapSummaryToModalEntry(h: CliHostSummary): HostModalEntry {
  return {
    id: h.id,
    label: h.label,
    url: h.url,
    wsUrl: h.wsUrl,
    ...(h.relayUrl ? { relayUrl: h.relayUrl } : {}),
    routeTier: h.routeTier,
    status: h.status,
    powerState: h.powerState,
    active: h.active,
    connection: h.connection,
    ...(h.isDefault ? { isDefault: true } : {}),
    ...(h.saved ? { saved: true } : {}),
    ...(h.tokenRef ? { tokenRef: h.tokenRef } : {}),
  };
}

export async function loadHostsForModal(tui: TuiSessionState): Promise<{
  readonly hosts: HostModalEntry[];
  readonly powerSummary?: string | undefined;
}> {
  if (tui.deps.listHosts) {
    const res = await tui.deps.listHosts().catch(() => null);
    if (res) {
      return {
        hosts: res.hosts.map(mapSummaryToModalEntry),
        ...(res.powerSummary ? { powerSummary: res.powerSummary } : {}),
      };
    }
  }
  const activeRoute = tui.client.getActiveRoute?.();
  const activeWsUrl = activeRoute?.url ?? 'ws://127.0.0.1:4878/ws';
  const activeHttpUrl = activeRoute?.httpBaseUrl ?? activeWsUrl;
  const conn = tui.client.getState().connection;
  const localEntry: HostModalEntry = {
    id: activeRoute?.id ?? 'local',
    label: activeRoute?.label ?? 'Local Daemon',
    url: activeHttpUrl,
    wsUrl: activeWsUrl,
    routeTier: activeRoute?.kind ?? inferRouteKindFromUrl(activeWsUrl),
    status: conn === 'connected' ? 'online' : 'offline',
    powerState: conn === 'connected' ? 'online' : 'offline',
    active: true,
    connection: conn,
  };
  const saved = loadSavedHostProfiles(tui.dataDir);
  const out: HostModalEntry[] = [localEntry];
  for (const p of saved) {
    if (p.id === localEntry.id) {
      out[0] = {
        ...localEntry,
        label: p.label,
        saved: true,
        ...(p.isDefault ? { isDefault: true } : {}),
        ...(p.relayUrl ? { relayUrl: p.relayUrl } : {}),
        ...(p.tokenRef ? { tokenRef: p.tokenRef } : {}),
      };
      continue;
    }
    const norm = normalizeDaemonWsUrl(p.url);
    out.push({
      id: p.id,
      label: p.label,
      url: p.url,
      wsUrl: norm?.wsUrl ?? p.url,
      ...(p.relayUrl ? { relayUrl: p.relayUrl } : {}),
      routeTier: p.routeTier,
      status: 'online',
      powerState: 'online',
      active: false,
      connection: 'disconnected',
      saved: true,
      ...(p.isDefault ? { isDefault: true } : {}),
      ...(p.tokenRef ? { tokenRef: p.tokenRef } : {}),
    });
  }
  return { hosts: out };
}

export async function openHostsWorkspaceModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  opts?: WorkspaceModalOptions,
  isStaleOpen?: () => boolean,
): Promise<void> {
  const loaded = await loadHostsForModal(tui);
  if (isStaleOpen?.() || tui.closed) return;
  const activeIdx = Math.max(0, loaded.hosts.findIndex((h) => h.active));
  tui.activeWorkspaceModal = {
    kind: 'hosts',
    mode: 'browse',
    hosts: loaded.hosts,
    query: opts?.initialQuery ?? '',
    selectedIndex: activeIdx,
    ...(loaded.powerSummary ? { powerSummary: loaded.powerSummary } : {}),
    formField: 0,
    form: {
      label: '',
      url: '',
      relayUrl: '',
      routeTier: 'tailnet',
      isDefault: false,
    },
  };
  actions.renderNow();
}

function refreshHostsIntoModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
  notice?: string,
): void {
  const hostGen = tui.hostGen;
  void loadHostsForModal(tui)
    .then((loaded) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.hosts = loaded.hosts;
      wm.powerSummary = loaded.powerSummary;
      const filtered = filterHostModalEntries(wm.hosts, wm.query);
      wm.selectedIndex = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex)) : 0;
      wm.statusNotice = doneNotice(notice ?? `Refreshed ${loaded.hosts.length} host${loaded.hosts.length === 1 ? '' : 's'}`);
      actions.renderNow();
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.statusNotice = listNotLoaded(err);
      actions.renderNow();
    });
}

function submitHostForm(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
): void {
  const url = wm.form.url.trim();
  const label = wm.form.label.trim();
  const relayUrl = wm.form.relayUrl.trim();
  if (!url) {
    wm.statusNotice = failedNotice('Daemon URL is required (wss://... or loopback ws:// / http://)');
    actions.renderNow();
    return;
  }
  const id = deriveHostProfileId(label, url);
  const profileInput: SavedHostProfile = {
    id,
    label: label || id,
    url,
    ...(relayUrl ? { relayUrl } : {}),
    routeTier: wm.form.routeTier,
    ...(wm.form.isDefault ? { isDefault: true } : {}),
  };

  const hostGen = tui.hostGen;
  const savePromise = tui.deps.saveHostProfile
    ? Promise.resolve(tui.deps.saveHostProfile(profileInput))
    : Promise.resolve().then(() => upsertSavedHostProfile(tui.dataDir, profileInput));

  void savePromise
    .then(() => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.mode = 'browse';
      wm.formField = 0;
      wm.form = { label: '', url: '', relayUrl: '', routeTier: 'tailnet', isDefault: false };
      refreshHostsIntoModal(tui, actions, wm, `Saved host "${sanitizeDisplayText(profileInput.label)}" to hosts.json (0600)`);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.statusNotice = failure(err);
      actions.renderNow();
    });
}

/** Shows the machine the terminal works on now, with the session it was given there. */
export function enterSwitchedHost(tui: TuiSessionState, actions: TuiSessionActions, res: CliHostSwitchResult): void {
  tui.hostGen += 1;
  tui.modalGen += 1;
  tui.sessionSwitchGen += 1;
  tui.activeModeOverride = undefined;
  tui.explicitAutonomyOverride = undefined;
  tui.resolvingApprovalIds.clear();
  tui.shownApprovalId = undefined;
  if (res.switchedSessionId) {
    actions.setSessionId(res.switchedSessionId);
  }
  const label = sanitizeDisplayText(res.host.label);
  const tier = formatRouteTierBadge(res.host.routeTier);
  actions.resyncActiveSession(`Switched host -> ${label} (${tier})`);
  actions.followCommits();
  actions.renderNow();
}

function triggerSwitchToHost(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
  target: HostModalEntry,
): void {
  if (tui.deps.sshActive) {
    wm.statusNotice = failedNotice('Refused switching hosts while --ssh remote-only isolation is active');
    actions.renderNow();
    return;
  }
  if (target.active) {
    wm.statusNotice = `Already connected to ${sanitizeDisplayText(target.label)}`;
    actions.renderNow();
    return;
  }
  if (!tui.deps.switchHost) {
    wm.statusNotice = failedNotice('Host switching requires an interactive multi-host controller');
    actions.renderNow();
    return;
  }
  wm.statusNotice = `Switching to ${sanitizeDisplayText(target.label)}…`;
  actions.renderNow();
  const hostGen = tui.hostGen;
  void tui.deps
    .switchHost(target.id)
    .then((res) => {
      if (tui.closed) return;
      if (tui.activeWorkspaceModal === wm) {
        actions.closeModal(null);
      }
      enterSwitchedHost(tui, actions, res);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (tui.activeWorkspaceModal === wm) {
        wm.statusNotice = failedNotice(msg);
      } else {
        actions.setTransientStatus(msg);
      }
      actions.renderNow();
    });
}

export function handleHostsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.mode === 'form') {
    if (nav === 'move-up' || (ev.name === 'tab' && ev.shift)) {
      wm.formField = ((wm.formField + 4) % 5) as 0 | 1 | 2 | 3 | 4;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'tab') {
      wm.formField = ((wm.formField + 1) % 5) as 0 | 1 | 2 | 3 | 4;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (wm.formField === 3 && (nav === 'move-left' || nav === 'move-right' || ev.name === 'space' || ev.char === ' ')) {
      const idx = HOST_ROUTE_TIERS.indexOf(wm.form.routeTier);
      const delta = nav === 'move-left' ? HOST_ROUTE_TIERS.length - 1 : 1;
      wm.form.routeTier = HOST_ROUTE_TIERS[(Math.max(0, idx) + delta) % HOST_ROUTE_TIERS.length]!;
      actions.renderNow();
      return;
    }
    if (wm.formField === 4 && (nav === 'move-left' || nav === 'move-right' || ev.name === 'space' || ev.char === ' ')) {
      wm.form.isDefault = !wm.form.isDefault;
      actions.renderNow();
      return;
    }
    if (nav === 'choose' || (ev.ctrl && ev.name === 's')) {
      submitHostForm(tui, actions, wm);
      return;
    }
    if (ev.name === 'backspace') {
      if (wm.formField === 0) wm.form.label = deleteLastCodePoint(wm.form.label);
      else if (wm.formField === 1) wm.form.url = deleteLastCodePoint(wm.form.url);
      else if (wm.formField === 2) wm.form.relayUrl = deleteLastCodePoint(wm.form.relayUrl);
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      if (wm.formField === 0) wm.form.label = '';
      else if (wm.formField === 1) wm.form.url = '';
      else if (wm.formField === 2) wm.form.relayUrl = '';
      actions.renderNow();
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      if (wm.formField === 0) wm.form.label += ev.char;
      else if (wm.formField === 1) wm.form.url += ev.char;
      else if (wm.formField === 2) wm.form.relayUrl += ev.char;
      wm.statusNotice = undefined;
      actions.renderNow();
    }
    return;
  }

  // Confirm delete submode
  if (wm.confirmRemoveId) {
    const removeId = wm.confirmRemoveId;
    if (nav === 'choose' || ev.name === 'y' || ev.char === 'y' || ev.char === 'Y') {
      wm.confirmRemoveId = undefined;
      // The next computer stands in its place then, and Enter would connect to it.
      const spendAgain = tui.onePress.spend();
      const hostGen = tui.hostGen;
      const removePromise = tui.deps.removeHostProfile
        ? Promise.resolve(tui.deps.removeHostProfile(removeId))
        : Promise.resolve().then(() => removeSavedHostProfile(tui.dataDir, removeId));
      void removePromise
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
          spendAgain();
          refreshHostsIntoModal(tui, actions, wm, `Removed saved profile "${sanitizeDisplayText(removeId)}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
          wm.statusNotice = failure(err);
          actions.renderNow();
        });
      return;
    }
    if (ev.name === 'n' || ev.char === 'n' || ev.char === 'N') {
      wm.confirmRemoveId = undefined;
      wm.statusNotice = 'Cancelled removal';
      actions.renderNow();
    }
    return;
  }

  const filtered = filterHostModalEntries(wm.hosts, wm.query);
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'n') {
    wm.mode = 'form';
    wm.formField = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    refreshHostsIntoModal(tui, actions, wm);
    return;
  }
  if ((ev.ctrl && ev.name === 'd') || ev.name === 'delete') {
    const target = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!target) return;
    if (!target.saved) {
      wm.statusNotice = failedNotice(`Host "${sanitizeDisplayText(target.id)}" is not a saved hosts.json profile`);
      actions.renderNow();
      return;
    }
    wm.confirmRemoveId = target.id;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (nav === 'choose') {
    const target = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!target) return;
    triggerSwitchToHost(tui, actions, wm, target);
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
  }
}

export function handleHostsModalHit(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  hitId: string,
): boolean {
  const wm = tui.activeWorkspaceModal;
  if (!wm || wm.kind !== 'hosts') return false;
  if (hitId.startsWith('host:')) {
    const idx = Number.parseInt(hitId.slice('host:'.length), 10);
    const filtered = filterHostModalEntries(wm.hosts, wm.query);
    if (Number.isInteger(idx) && idx >= 0 && idx < filtered.length) {
      const prev = wm.selectedIndex;
      wm.selectedIndex = idx;
      if (prev === idx) {
        triggerSwitchToHost(tui, actions, wm, filtered[idx]!);
      } else {
        actions.renderNow();
      }
      return true;
    }
  }
  if (hitId.startsWith('host-field:') && wm.mode === 'form') {
    const idx = Number.parseInt(hitId.slice('host-field:'.length), 10);
    if (idx >= 0 && idx <= 4) {
      wm.formField = idx as 0 | 1 | 2 | 3 | 4;
      actions.renderNow();
      return true;
    }
  }
  return false;
}
