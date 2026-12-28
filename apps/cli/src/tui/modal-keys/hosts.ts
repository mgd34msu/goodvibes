import { inferRouteKindFromUrl, type ClientRuntimeState } from '@goodvibes/client-runtime';
import {
  emptyHost,
  findHostByName,
  formatRouteTierBadge,
  HostNotPairedError,
  hostToPair,
  normalizeDaemonWsUrl,
  reachedOver,
  typedHostOf,
  wayByAddress,
  type TypedHost,
} from '@goodvibes/client-runtime/hosts';
import {
  loadSavedHostProfiles,
  savedHostsProblem,
  type CliHostSummary,
  type CliHostSwitchResult,
} from '../../cli-hosts.ts';
import type { WorkspaceModalOptions } from '../../commands.ts';
import { removeSavedHost, saveHostHere } from '../../saved-hosts.ts';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import {
  filterHostModalEntries,
  HOST_ROUTE_TIERS,
  type HostField,
  type HostModalEntry,
} from '../modals/hosts.ts';
import { doneNotice, failedNotice, failure, listNotLoaded } from '../modals/notice.ts';
import { HOST_OVER_SSH } from '../setting-switches.ts';
import { forgetDeletedSessions, goOnOnOtherService, type ActiveWorkspaceModal, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';
import { pressedInLine, typedInLine } from '../typed-line.ts';
import { deleteLastCodePoint } from '../width.ts';
import { listStep, type ModalKeyEvent, type ModalNav } from './loaders.ts';

type HostsScreen = Extract<ActiveWorkspaceModal, { kind: 'hosts' }>;

const TYPED_IN: readonly ('label' | 'url' | 'relayUrl' | 'pairingCode' | undefined)[] = ['label', 'url', 'relayUrl', undefined, undefined, 'pairingCode'];

/** The text of the row the cursor is on. */
export function typedHostText({ form, formField }: Pick<HostsScreen, 'form' | 'formField'>): string {
  const row = TYPED_IN[formField];
  return row === undefined ? '' : form[row];
}

/** Changes the text of the row the cursor is on, when there is one to type. */
function changeTyped(wm: HostsScreen, change: (typed: string) => string): void {
  const row = TYPED_IN[wm.formField];
  if (row !== undefined) wm.form = { ...wm.form, [row]: change(wm.form[row]) };
  wm.statusNotice = undefined;
}

function goToField(tui: TuiSessionState, wm: HostsScreen, field: number): void {
  const isNamed = wm.formField === 0 && wm.form.id === undefined && !wm.form.url && !wm.form.relayUrl;
  const known = isNamed ? findHostByName(loadSavedHostProfiles(tui.dataDir), wm.form.label) : undefined;
  if (known) wm.form = typedHostOf(known);
  wm.formField = ((field + TYPED_IN.length) % TYPED_IN.length) as HostField;
  wm.statusNotice = known ? `"${sanitizeDisplayText(known.label)}" is saved already. You are changing it.` : undefined;
}

export function leaveHostForm(wm: HostsScreen): void {
  wm.saving?.abort();
  wm.saving = undefined;
  wm.mode = 'browse';
  wm.formField = 0;
  // What was typed for a new one is there again when the form opens.
  wm.form = wm.form.id === undefined ? { ...wm.form, pairingCode: '' } : wm.newHost ?? emptyHost();
  wm.newHost = undefined;
  wm.isWanted = undefined;
  wm.statusNotice = undefined;
}

/** Opens the form for a saved host, on one of its rows. */
function openSavedHost(wm: HostsScreen, host: TypedHost, field: HostField): void {
  if (wm.form.id === undefined) wm.newHost = { ...wm.form, pairingCode: '' };
  wm.mode = 'form';
  wm.form = host;
  wm.formField = field;
  wm.statusNotice = undefined;
}

export function typeInHosts(actions: TuiSessionActions, wm: HostsScreen, text: string): void {
  if (wm.confirmRemoveId || wm.saving) return;
  if (wm.mode === 'form') {
    changeTyped(wm, typedInLine(wm, text));
  } else {
    wm.query += text;
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
  }
  actions.renderNow();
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

interface LoadedHosts {
  readonly hosts: HostModalEntry[];
  readonly powerSummary?: string | undefined;
}

/** What the service tells. Nothing when it can't. */
async function askForHosts(tui: TuiSessionState): Promise<LoadedHosts | undefined> {
  const res = await tui.deps.listHosts?.().catch(() => undefined);
  return res && {
    hosts: res.hosts.map(mapSummaryToModalEntry),
    ...(res.powerSummary ? { powerSummary: res.powerSummary } : {}),
  };
}

export async function loadHostsForModal(tui: TuiSessionState): Promise<LoadedHosts> {
  const loaded = await askForHosts(tui);
  if (loaded) return loaded;
  const activeRoute = tui.client.getActiveRoute?.();
  const activeWsUrl = activeRoute?.url ?? 'ws://127.0.0.1:4878/ws';
  const activeHttpUrl = activeRoute?.httpBaseUrl ?? activeWsUrl;
  const conn = tui.client.getState().connection;
  const localEntry: HostModalEntry = {
    id: activeRoute?.id ?? 'local',
    label: activeRoute?.label ?? 'This computer',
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
      powerState: 'unknown',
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
  const problem = savedHostsProblem(tui.dataDir);
  tui.activeWorkspaceModal = {
    kind: 'hosts',
    mode: 'browse',
    hosts: loaded.hosts,
    query: opts?.initialQuery ?? '',
    selectedIndex: activeIdx,
    ...(loaded.powerSummary ? { powerSummary: loaded.powerSummary } : {}),
    ...(problem === undefined ? {} : { statusNotice: failedNotice(problem) }),
    formField: 0,
    form: emptyHost(),
  };
  actions.renderNow();
}

/** Puts what was loaded into the open list. The host that is chosen stays chosen when it stands elsewhere now. */
function showHosts(wm: HostsScreen, { hosts, powerSummary }: LoadedHosts): void {
  const chosen = filterHostModalEntries(wm.hosts, wm.query)[wm.selectedIndex]?.id;
  wm.hosts = hosts;
  wm.powerSummary = powerSummary;
  const shown = filterHostModalEntries(hosts, wm.query);
  const now = shown.findIndex(({ id }) => id === chosen);
  wm.selectedIndex = now >= 0 ? now : Math.max(0, Math.min(shown.length - 1, wm.selectedIndex));
  if (!hosts.some(({ id }) => id === wm.confirmRemoveId)) wm.confirmRemoveId = undefined;
}

/** The lists that are being read, and whether something changed since that began. */
const underWay = new WeakMap<HostsScreen, { isDue: boolean }>();

/** The open list shows it when a computer is linked, or comes into the group or leaves it. */
export function followHosts(
  tui: TuiSessionState,
  { renderNow }: Pick<TuiSessionActions, 'renderNow'>,
  { listChanges: now }: ClientRuntimeState,
  { listChanges: before }: ClientRuntimeState,
): void {
  const wm = tui.activeWorkspaceModal;
  if (wm?.kind !== 'hosts' || (now?.machines === before?.machines && now?.linkedComputers === before?.linkedComputers)) return;
  const running = underWay.get(wm);
  if (running) running.isDue = true;
  else void readHostsAgain(tui, renderNow, wm);
}

async function readHostsAgain(tui: TuiSessionState, renderNow: () => void, wm: HostsScreen): Promise<void> {
  const reading = { isDue: true };
  underWay.set(wm, reading);
  const { hostGen } = tui;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
  while (reading.isDue && isShown()) {
    reading.isDue = false;
    const loaded = await askForHosts(tui);
    if (!loaded || !isShown()) continue;
    showHosts(wm, loaded);
    renderNow();
  }
  underWay.delete(wm);
}

function refreshHostsIntoModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
  notice?: string,
): Promise<void> {
  const hostGen = tui.hostGen;
  return loadHostsForModal(tui)
    .then((loaded) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      showHosts(wm, loaded);
      const problem = savedHostsProblem(tui.dataDir);
      wm.statusNotice = problem === undefined ? doneNotice(notice ?? 'Loaded the hosts again') : failedNotice(problem);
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
  if (wm.saving) return;
  const saving = new AbortController();
  wm.saving = saving;
  wm.statusNotice = wm.form.pairingCode.trim() ? 'Pairing with it… Esc stops that.' : undefined;
  actions.renderNow();
  void saveHostHere(tui.dataDir, wm.form, saving.signal)
    .then((host) => {
      if (tui.closed) return;
      const notice = `Saved the host "${sanitizeDisplayText(host.label)}"`;
      if (tui.activeWorkspaceModal !== wm) {
        actions.setTransientStatus(notice);
        return;
      }
      if (wm.saving !== saving) {
        void refreshHostsIntoModal(tui, actions, wm, notice);
        return;
      }
      const isWanted = wm.isWanted === true;
      if (wm.form.id === undefined) wm.form = emptyHost();
      leaveHostForm(wm);
      if (isWanted) triggerSwitchToHost(tui, actions, wm, { ...host, active: false });
      else void refreshHostsIntoModal(tui, actions, wm, notice);
    })
    .catch((err) => {
      if (tui.closed || tui.activeWorkspaceModal !== wm || wm.saving !== saving) return;
      wm.saving = undefined;
      wm.statusNotice = failure(err);
      actions.renderNow();
    });
}

/** Shows the machine the terminal works on now, with the session it was given there, and what was said about that. */
export function enterSwitchedHost(tui: TuiSessionState, actions: TuiSessionActions, res: CliHostSwitchResult, said?: string): void {
  tui.hostGen += 1;
  tui.modalGen += 1;
  tui.sessionSwitchGen += 1;
  tui.activeModeOverride = undefined;
  tui.explicitAutonomyOverride = undefined;
  tui.resolvingApprovalIds.clear();
  tui.shownApprovalId = undefined;
  if (res.switchedSessionId) {
    actions.setSessionId(res.switchedSessionId);
  } else {
    goOnOnOtherService(tui);
  }
  const label = sanitizeDisplayText(res.host.label);
  const tier = formatRouteTierBadge(res.host.routeTier);
  actions.resyncActiveSession(`Now on ${label} (${tier})`, said);
  actions.followCommits();
  actions.renderNow();
  void forgetDeletedSessions(tui);
}

function triggerSwitchToHost(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'hosts' }>,
  target: Pick<HostModalEntry, 'id' | 'label' | 'active'>,
): void {
  if (tui.deps.sshActive) {
    wm.statusNotice = failedNotice(HOST_OVER_SSH);
    actions.renderNow();
    return;
  }
  if (target.active) {
    wm.statusNotice = `You are on ${sanitizeDisplayText(target.label)} already.`;
    actions.renderNow();
    return;
  }
  if (!tui.deps.switchHost) {
    wm.statusNotice = failedNotice('Another host cannot be chosen here.');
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
        if (err instanceof HostNotPairedError && wm.mode === 'browse') {
          openSavedHost(wm, hostToPair(loadSavedHostProfiles(tui.dataDir), err), 5);
          wm.isWanted = true;
        }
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
    if (wm.saving) return;
    if (nav === 'move-up' || (ev.name === 'tab' && ev.shift)) {
      goToField(tui, wm, wm.formField - 1);
      actions.renderNow();
      return;
    }
    if (nav === 'move-down' || ev.name === 'tab') {
      goToField(tui, wm, wm.formField + 1);
      actions.renderNow();
      return;
    }
    if (wm.formField === 3 && (nav === 'move-left' || nav === 'move-right' || ev.name === 'space' || ev.char === ' ')) {
      const isBack = nav === 'move-left';
      const over = reachedOver(wm.form);
      const idx = over ? HOST_ROUTE_TIERS.indexOf(over) : isBack ? 0 : -1;
      const chosen = HOST_ROUTE_TIERS[(idx + (isBack ? HOST_ROUTE_TIERS.length - 1 : 1)) % HOST_ROUTE_TIERS.length]!;
      // With the one the address tells, it follows the address again.
      wm.form = { ...wm.form, routeTier: chosen === wayByAddress(wm.form) ? undefined : chosen };
      actions.renderNow();
      return;
    }
    if (wm.formField === 4 && (nav === 'move-left' || nav === 'move-right' || ev.name === 'space' || ev.char === ' ')) {
      wm.form = { ...wm.form, isDefault: !wm.form.isDefault };
      actions.renderNow();
      return;
    }
    if (nav === 'choose' || (ev.ctrl && ev.name === 's')) {
      submitHostForm(tui, actions, wm);
      return;
    }
    const press = pressedInLine(wm, ev);
    if (press) {
      changeTyped(wm, press);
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
      const label = sanitizeDisplayText(wm.hosts.find(({ id }) => id === removeId)?.label ?? removeId);
      const removed = `Removed the host "${label}"`;
      void removeSavedHost(tui.dataDir, removeId)
        .then(async ({ isForgotten }) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            spendAgain();
            await refreshHostsIntoModal(tui, actions, wm, removed);
          }
          if (!isForgotten) return;
          const told = await isForgotten
            ? doneNotice(`${removed}. It no longer lets this computer in.`)
            : `${removed}. It couldn't be reached, so this computer is still among its paired devices.`;
          if (tui.closed) return;
          if (tui.activeWorkspaceModal === wm && wm.mode === 'browse') wm.statusNotice = told;
          else actions.setTransientStatus(told);
          actions.renderNow();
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
      wm.statusNotice = undefined;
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
  if (ev.ctrl && ev.name === 'e') {
    const target = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!target) return;
    const saved = loadSavedHostProfiles(tui.dataDir).find(({ id }) => id === target.id);
    if (saved) openSavedHost(wm, typedHostOf(saved), 0);
    else wm.statusNotice = failedNotice(`Only a host you added yourself can be changed. GoodVibes found "${sanitizeDisplayText(target.label)}" by itself.`);
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    void refreshHostsIntoModal(tui, actions, wm);
    return;
  }
  if ((ev.ctrl && ev.name === 'd') || ev.name === 'delete') {
    const target = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!target) return;
    if (!target.saved) {
      wm.statusNotice = failedNotice(`Only a host you added yourself can be removed. GoodVibes found "${sanitizeDisplayText(target.label)}" by itself.`);
      actions.renderNow();
      return;
    }
    if (target.active) {
      wm.statusNotice = failedNotice(`"${sanitizeDisplayText(target.label)}" is in use here. Go on with another host before you remove it.`);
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
  if (ev.char && !ev.ctrl && !ev.alt) typeInHosts(actions, wm, ev.char);
}

export function handleHostsModalHit(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  hitId: string,
): boolean {
  const wm = tui.activeWorkspaceModal;
  if (!wm || wm.kind !== 'hosts') return false;
  if (hitId.startsWith('host:')) {
    if (wm.confirmRemoveId) return true;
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
    if (idx >= 0 && idx < TYPED_IN.length) {
      if (!wm.saving) goToField(tui, wm, idx);
      actions.renderNow();
      return true;
    }
  }
  return false;
}
