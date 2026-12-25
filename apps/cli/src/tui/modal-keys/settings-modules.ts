import {
  acpSelection,
  AUTONOMY_LEVELS,
  autonomyLevelToPermissionMode,
  DRIVER_IDS,
  HISTORY_AS_TEXT,
  parseAutonomyLevel,
  REASONING_EFFORTS,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import type { WorkspaceModalKind } from '../../commands.ts';
import { modelNames, setSessionModel } from '../../program-models.ts';
import {
  filterModuleModalEntries,
  filterSessionModalEntries,
  filterSettingsEntries,
  isSettingsSidebarVisible,
  ONBOARDING_TOPICS,
  type ModuleModalEntry,
  type SettingsModalEntry,
} from '../modals.ts';
import { chooseVersionEntry, isVersionEntry } from '../goodvibes-update.ts';
import { MODULE_SWITCH_OVER_SSH, moduleBehind, setModuleSwitch, SIGN_IN_PROVIDERS, SIGN_IN_SETTING } from '../setting-switches.ts';
import { getAllTuiThemes } from '../themes.ts';
import { deleteLastCodePoint } from '../width.ts';
import { getActiveSession, getCurrentAutonomyLevel, setReplyDetails, type ActiveWorkspaceModal, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  getSettingsTopics,
  isModalInFlight,
  setModalInFlight,
  nextModalEntrySeq,
  isLatestModalEntrySeq,
} from './loaders.ts';

export function activateSettingsEntry(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'settings' }>,
  entry: SettingsModalEntry,
  delta: -1 | 1 = 1,
): void {
  if (entry.id !== 'cycle:autonomy') {
    wm.pendingYoloConfirm = false;
  }
  if (isVersionEntry(entry)) {
    chooseVersionEntry(tui, actions, wm, entry.id);
    return;
  }
  if (entry.kind === 'action') {
    const target = entry.id.slice('open:'.length) as WorkspaceModalKind;
    void actions.openWorkspaceModal(target).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return;
  }
  if (entry.kind === 'info') {
    wm.statusNotice = 'Edit this setting inside the Onboarding & Setup Wizard (System → Onboarding & Setup Wizard)';
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const rawIdx = wm.entries.findIndex((e) => e.id === entry.id);
  if (entry.kind === 'toggle' && entry.settingKey) {
    if (moduleBehind(entry.settingKey) && tui.deps.sshActive) {
      wm.statusNotice = MODULE_SWITCH_OVER_SSH;
      actions.setTransientStatus(MODULE_SWITCH_OVER_SSH);
      actions.renderNow();
      return;
    }
    const seq = nextModalEntrySeq(wm, entry.id);
    const prevShowThinking = tui.showThinking;
    const prevShowUsage = tui.showUsage;
    const nextBool = entry.value !== 'on';
    const nextVal = nextBool ? 'on' : 'off';
    if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextVal };
    if (entry.id === 'toggle:showThinking') setReplyDetails(tui, nextBool, tui.showUsage);
    if (entry.id === 'toggle:showUsage') setReplyDetails(tui, tui.showThinking, nextBool);
    wm.statusNotice = `${entry.label}: ${nextVal}`;
    const applyToggle = moduleBehind(entry.settingKey)
      ? setModuleSwitch(tui.client, entry.settingKey, nextBool)
      : tui.client.call('settings.set', { key: entry.settingKey, value: nextBool });
    void applyToggle
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        actions.setTransientStatus(`${entry.label}: ${nextVal}`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        if (rawIdx >= 0) wm.entries[rawIdx] = entry;
        if (entry.id === 'toggle:showThinking') setReplyDetails(tui, prevShowThinking, tui.showUsage);
        if (entry.id === 'toggle:showUsage') setReplyDetails(tui, tui.showThinking, prevShowUsage);
        const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
        if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
      });
    actions.renderNow();
    return;
  }
  if (entry.kind === 'cycle' && entry.choices && entry.choices.length > 0) {
    const curIdx = Math.max(0, entry.choices.indexOf(entry.value));
    if (entry.id === 'cycle:autonomy') {
      // Never wrap `←` from `off` to `yolo`, and treat `←` during pending YOLO confirmation as cancel.
      if (delta < 0) {
        if (wm.pendingYoloConfirm) {
          wm.pendingYoloConfirm = false;
          wm.statusNotice = 'Cancelled YOLO! confirmation';
          actions.renderNow();
          return;
        }
        if (curIdx === 0) {
          wm.statusNotice = `${entry.label}: off (already at minimum)`;
          actions.renderNow();
          return;
        }
      }
      const nextIdx = delta < 0
        ? Math.max(0, curIdx - 1)
        : (curIdx + 1) % entry.choices.length;
      const nextLvl = entry.choices[nextIdx] as AutonomyLevel;
      if (nextLvl === 'yolo' && !wm.pendingYoloConfirm) {
        wm.pendingYoloConfirm = true;
        wm.statusNotice = 'Press Enter/→ again to confirm YOLO! (← to cancel; hard floor still enforced)';
        actions.renderNow();
        return;
      }
      const seq = nextModalEntrySeq(wm, entry.id);
      wm.pendingYoloConfirm = false;
      if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextLvl };
      wm.statusNotice = `${entry.label}: ${nextLvl === 'yolo' ? 'YOLO!' : nextLvl}`;
      actions.syncSpinner();
      void actions.applyAutonomyLevel(nextLvl)
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          const appliedLvl = getCurrentAutonomyLevel(tui);
          if (rawIdx >= 0 && wm.entries[rawIdx]?.id === entry.id) {
            wm.entries[rawIdx] = { ...entry, value: appliedLvl };
          }
          if (tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `${entry.label}: ${appliedLvl === 'yolo' ? 'YOLO!' : appliedLvl}`;
            actions.renderNow();
          }
          void tui.client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
            .then((res) => {
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && isLatestModalEntrySeq(wm, entry.id, seq) && res) {
                wm.decisionModelAvailable = res.decisionModelAvailable;
                tui.autonomyFallbackActive = Boolean(res.fallbackActive);
                actions.renderNow();
              }
            })
            .catch(() => {});
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Autonomy error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.syncSpinner();
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
      actions.renderNow();
      return;
    }
    const nextChoice = entry.choices[(curIdx + delta + entry.choices.length) % entry.choices.length]!;
    if (entry.id === 'cycle:driver' && tui.deps.sshActive && nextChoice !== 'native') {
      wm.statusNotice = 'Only the "native" driver is allowed while --ssh is active (external harnesses run locally).';
      actions.renderNow();
      return;
    }
    const seq = nextModalEntrySeq(wm, entry.id);
    wm.pendingYoloConfirm = false;
    if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextChoice };
    wm.statusNotice = `${entry.label}: ${nextChoice}`;
    if (entry.id === 'cycle:theme') {
      const prevThemeId = tui.themeId;
      actions.setThemeId(nextChoice);
      void tui.client.call('settings.set', { key: 'display.theme', value: nextChoice })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          actions.setTransientStatus(`Theme set to "${nextChoice}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          actions.setThemeId(prevThemeId);
          const msg = `Theme error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    } else if (entry.id === 'cycle:driver') {
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      void tui.client.call('session.update', { sessionId: targetSessionId, driverId: nextChoice as DriverId })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          void tui.client.call('settings.set', { key: 'drivers.default', value: nextChoice }).catch(() => {});
          actions.setTransientStatus(`Driver set to "${nextChoice}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Driver error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    } else if (entry.settingKey) {
      const parsedVal =
        entry.settingKey === 'context.autoCompactThreshold' || entry.settingKey === 'agent.maxToolRounds' || entry.settingKey === HISTORY_AS_TEXT.key
          ? Number(nextChoice)
          : nextChoice;
      void tui.client.call('settings.set', { key: entry.settingKey, value: parsedVal })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          actions.setTransientStatus(`${entry.label}: ${nextChoice}`);
          if (entry.settingKey === 'decision.policy') {
            void tui.client.call<{ fallbackActive?: boolean; decisionModelAvailable?: boolean }>('autonomy.get', {})
              .then((res) => {
                if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && isLatestModalEntrySeq(wm, entry.id, seq) && res) {
                  wm.decisionModelAvailable = res.decisionModelAvailable;
                  tui.autonomyFallbackActive = Boolean(res.fallbackActive);
                  actions.renderNow();
                }
              })
              .catch(() => {});
          }
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          const msg = `Setting error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
        });
    }
    actions.renderNow();
  }
}

export function toggleModuleEntry(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'modules' }>,
  picked: ModuleModalEntry,
): void {
  if (tui.deps.sshActive) {
    const msg = 'Opt-in modules cannot be enabled or disabled while --ssh remote-only isolation is active.';
    wm.statusNotice = msg;
    actions.setTransientStatus(msg);
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const seq = nextModalEntrySeq(wm, `module:${picked.id}`);
  const nextEnabled = !picked.enabled;
  const rawIdx = wm.modules.findIndex((m) => m.id === picked.id);
  if (rawIdx >= 0) wm.modules[rawIdx] = { ...picked, enabled: nextEnabled };
  wm.statusNotice = `${nextEnabled ? 'Enabled' : 'Disabled'} ${picked.id}`;
  actions.renderNow();
  void tui.client.call('modules.setEnabled', { moduleId: picked.id, enabled: nextEnabled })
    .then(() => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      actions.setTransientStatus(`${nextEnabled ? 'Enabled' : 'Disabled'} module "${picked.id}"`);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      if (rawIdx >= 0) wm.modules[rawIdx] = picked;
      const msg = `Module error: ${err instanceof Error ? err.message : String(err)}`;
      if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
    });
}

export function handleSettingsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'settings' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const searching = wm.query.trim().length > 0;
  const presentTopics = getSettingsTopics(wm.entries);
  const sidebarVisible = isSettingsSidebarVisible(tui.getSize().cols, presentTopics.length, searching);
  if (!sidebarVisible && wm.focusRegion === 'topics') {
    wm.focusRegion = 'rows';
  }
  const activeTopic = presentTopics[Math.max(0, Math.min(presentTopics.length - 1, wm.topicIndex))];
  const filtered = filterSettingsEntries(wm.entries, wm.query, searching ? undefined : activeTopic);

  if (ev.name === 'tab' && !searching) {
    if (sidebarVisible) {
      wm.focusRegion = wm.focusRegion === 'topics' ? 'rows' : 'topics';
    } else if (presentTopics.length > 1) {
      const delta = ev.shift ? presentTopics.length - 1 : 1;
      wm.topicIndex = (wm.topicIndex + delta) % presentTopics.length;
      wm.selectedIndex = 0;
      wm.focusRegion = 'rows';
    }
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }
  if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }

  // Strictly isolate left topic-rail navigation so Left/Space/etc. NEVER leak into right-pane settings!
  if (!searching && wm.focusRegion === 'topics') {
    if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
      const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
      wm.topicIndex = Math.max(0, wm.topicIndex - step);
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
      wm.topicIndex = Math.min(Math.max(0, presentTopics.length - 1), wm.topicIndex + step);
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    } else if (nav === 'move-right' || nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
      wm.focusRegion = 'rows';
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    } else if (nav === 'move-left') {
      // Already on left topic rail — do nothing!
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      wm.query += ev.char;
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    }
    return;
  }

  // Right pane (`rows`) or active search results
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }
  if (nav === 'move-left') {
    const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (entry?.kind === 'cycle') {
      activateSettingsEntry(tui, actions, wm, entry, -1);
    } else if (!searching && sidebarVisible) {
      wm.focusRegion = 'topics';
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    }
    return;
  }
  if (nav === 'move-right') {
    const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (entry?.kind === 'cycle') {
      activateSettingsEntry(tui, actions, wm, entry, 1);
    }
    return;
  }
  if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
    const entry = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!entry) return;
    activateSettingsEntry(tui, actions, wm, entry, 1);
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
  }
  return;
}

export function handleAutonomyModalKey(
  _tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'autonomy' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (nav === 'move-up' || nav === 'move-left' || ev.name === 'home') {
    wm.selectedIndex = ev.name === 'home' ? 0 : Math.max(0, wm.selectedIndex - 1);
    wm.confirmingYolo = false;
    actions.syncSpinner();
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || nav === 'move-right' || ev.name === 'end') {
    wm.selectedIndex = ev.name === 'end' ? AUTONOMY_LEVELS.length - 1 : Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex + 1);
    wm.confirmingYolo = false;
    actions.syncSpinner();
    actions.renderNow();
    return;
  }
  if (nav === 'choose' || ev.name === 'space' || ev.char === ' ') {
    const nextLvl = AUTONOMY_LEVELS[Math.max(0, Math.min(AUTONOMY_LEVELS.length - 1, wm.selectedIndex))]!;
    if (nextLvl === 'yolo' && !wm.confirmingYolo) {
      wm.confirmingYolo = true;
      actions.syncSpinner();
      actions.renderNow();
      return;
    }
    actions.closeModal(null);
    void actions.applyAutonomyLevel(nextLvl).catch((err) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
  }
  return;
}

export function handleThemeModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'theme' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    const previewTheme = wm.themes[wm.selectedIndex];
    if (previewTheme) actions.setThemeId(previewTheme.id);
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, wm.themes.length - 1), wm.selectedIndex + step);
    const previewTheme = wm.themes[wm.selectedIndex];
    if (previewTheme) actions.setThemeId(previewTheme.id);
    actions.renderNow();
    return;
  }
  if (nav === 'choose') {
    const chosen = wm.themes[wm.selectedIndex];
    actions.closeModal(null);
    if (chosen) {
      actions.setThemeId(chosen.id);
      void tui.client.call('settings.set', { key: 'display.theme', value: chosen.id }).catch(() => {});
      actions.setTransientStatus(`Theme set to "${chosen.name}"`);
    }
  }
  return;
}

export function handleSessionsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'sessions' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const filtered = filterSessionModalEntries(wm.sessions, wm.query);
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'o') {
    void actions.openWorkspaceModal('import');
    return;
  }
  if (ev.ctrl && ev.name === 'n') {
    actions.closeModal(null);
    tui.lineChain = tui.lineChain
      .then(() => actions.executeSlashLine('/new'))
      .catch((err) => {
        if (!tui.closed) actions.setTransientStatus(`New session error: ${err instanceof Error ? err.message : String(err)}`);
      });
    return;
  }
  if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'choose') {
    const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (picked && tui.deps.sshActive && picked.driverId !== 'native') {
      actions.setTransientStatus(`Refused switching to "${picked.title}" (driver "${picked.driverId}") while --ssh is active`);
      return;
    }
    actions.closeModal(null);
    if (picked) {
      const hostGen = tui.hostGen;
      const switchGen = ++tui.sessionSwitchGen;
      void tui.client.loadSessionDetail(picked.id).then((detail) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
        if (tui.deps.sshActive && (!detail?.session || detail.session.driverId !== 'native')) {
          actions.setTransientStatus(`Refused switching to "${picked.title}" while --ssh is active (non-native or unknown driver)`);
          return;
        }
        tui.activeModeOverride = undefined;
        actions.setSessionId(picked.id);
        actions.setTransientStatus(`Switched to "${picked.title}"`);
      }).catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
        actions.setTransientStatus(`Switch session error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

export function handleModulesModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'modules' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const filtered = filterModuleModalEntries(wm.modules, wm.query);
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'choose' || ((ev.name === 'space' || ev.char === ' ') && wm.query.length === 0)) {
    const picked = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!picked) return;
    toggleModuleEntry(tui, actions, wm, picked);
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

/** Reads the models a program can run, for the setup's Default Model field. */
export function loadSetupModels(
  tui: TuiSessionState,
  wm: Extract<ActiveWorkspaceModal, { kind: 'setup' }>,
  driverId: DriverId,
): void {
  const session = getActiveSession(tui);
  wm.modelNames = { driverId, names: [] };
  void modelNames(tui.client, { driverId, model: driverId === session.driverId ? session.model : undefined })
    .then((names) => {
      if (wm.modelNames?.driverId === driverId) wm.modelNames = { driverId, names };
    })
    .catch(() => {});
}

export function handleOnboardingModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'setup' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  // `setup` (Onboarding Wizard)
  const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
  const fields = wm.fieldsByTopic[topic] ?? [];
  if (nav === 'move-left' || ev.name === 'left') {
    wm.pendingYoloConfirm = false;
    wm.topicIndex = (wm.topicIndex - 1 + ONBOARDING_TOPICS.length) % ONBOARDING_TOPICS.length;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (nav === 'move-right' || ev.name === 'right') {
    wm.pendingYoloConfirm = false;
    wm.topicIndex = (wm.topicIndex + 1) % ONBOARDING_TOPICS.length;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (nav === 'move-up' || ev.name === 'up') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - 1);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.min(Math.max(0, fields.length - 1), wm.selectedIndex + 1);
    actions.renderNow();
  } else if (ev.char === ' ' || nav === 'choose' || ev.name === 'return') {
    const f = fields[wm.selectedIndex];
    if (f) {
      wm.pendingYoloConfirm = false;
      if (typeof f.value === 'boolean') {
        fields[wm.selectedIndex] = { ...f, value: !f.value, dirty: true, validationError: undefined };
      } else if (f.id === 'autonomy') {
        const curIdx = AUTONOMY_LEVELS.indexOf(f.value as AutonomyLevel);
        const next = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
        fields[wm.selectedIndex] = { ...f, value: next, dirty: true, validationError: undefined };
        if (next === 'yolo') {
          actions.setTransientStatus('YOLO! selected — saving will require pressing Ctrl+S twice to confirm.');
        }
      } else if (f.id === 'driver') {
        const allowed: readonly DriverId[] = tui.deps.sshActive
          ? ['native']
          : DRIVER_IDS;
        const curIdx = allowed.indexOf(f.value as DriverId);
        const driverId = allowed[(curIdx + 1) % allowed.length]!;
        fields[wm.selectedIndex] = { ...f, value: driverId, dirty: true, validationError: undefined };
        // Another program has models of its own, and GoodVibes keeps the one last picked for it.
        const modelIdx = fields.findIndex((field) => field.id === 'model');
        const modelField = fields[modelIdx];
        if (modelField) fields[modelIdx] = { ...modelField, value: 'auto', dirty: false, validationError: undefined };
        loadSetupModels(tui, wm, driverId);
      } else if (f.id === 'theme') {
        const themeChoices = ['auto', ...getAllTuiThemes(tui.dataDir).map((t) => t.id)];
        const curIdx = themeChoices.indexOf(String(f.value));
        fields[wm.selectedIndex] = { ...f, value: themeChoices[(curIdx + 1) % themeChoices.length]!, dirty: true, validationError: undefined };
      } else if (f.id === SIGN_IN_SETTING) {
        const curIdx = SIGN_IN_PROVIDERS.findIndex((name) => name === f.value);
        fields[wm.selectedIndex] = { ...f, value: SIGN_IN_PROVIDERS[(curIdx + 1) % SIGN_IN_PROVIDERS.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'model.reasoningEffort') {
        const curIdx = REASONING_EFFORTS.indexOf(String(f.value) as (typeof REASONING_EFFORTS)[number]);
        fields[wm.selectedIndex] = { ...f, value: REASONING_EFFORTS[(curIdx + 1) % REASONING_EFFORTS.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'model') {
        const names = ['auto', ...(wm.modelNames?.names ?? [])];
        const curIdx = names.indexOf(acpSelection(String(f.value)).model ?? 'auto');
        fields[wm.selectedIndex] = { ...f, value: names[(curIdx + 1) % names.length]!, dirty: true, validationError: undefined };
      } else if (ev.char === ' ' && typeof f.value === 'string' && f.kind === 'text') {
        fields[wm.selectedIndex] = { ...f, value: `${f.value} `, dirty: true, validationError: undefined };
      }
      actions.renderNow();
    }
  } else if (ev.name === 'backspace') {
    const f = fields[wm.selectedIndex];
    if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
      wm.pendingYoloConfirm = false;
      fields[wm.selectedIndex] = { ...f, value: deleteLastCodePoint(f.value), dirty: true, validationError: undefined };
      actions.renderNow();
    }
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    const f = fields[wm.selectedIndex];
    if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
      wm.pendingYoloConfirm = false;
      fields[wm.selectedIndex] = { ...f, value: f.value + ev.char, dirty: true, validationError: undefined };
      actions.renderNow();
    }
  } else if (ev.ctrl && ev.name === 's') {
    const allowedDrivers: readonly DriverId[] = tui.deps.sshActive
      ? ['native']
      : DRIVER_IDS;
    const allowedThemes = ['auto', 'system', ...getAllTuiThemes(tui.dataDir).map((t) => t.id)];
    let firstInvalid: { readonly topicIdx: number; readonly fieldIdx: number; readonly label: string; readonly error: string } | null = null;

    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (!f.dirty) {
          if (f.validationError) topicFields[fIdx] = { ...f, validationError: undefined };
          continue;
        }
        let validationError: string | undefined;
        if (f.id === 'driver') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!allowedDrivers.includes(val as DriverId)) {
            validationError = `Invalid driver "${val}". Allowed: ${allowedDrivers.join(', ')}`;
          }
        } else if (f.id === 'autonomy') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!parseAutonomyLevel(val)) {
            validationError = `Invalid autonomy "${val}". Allowed: ${AUTONOMY_LEVELS.join(', ')}`;
          }
        } else if (f.id === 'model.reasoningEffort') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!REASONING_EFFORTS.includes(val as (typeof REASONING_EFFORTS)[number])) {
            validationError = `Invalid reasoning effort "${val}". Allowed: ${REASONING_EFFORTS.join(', ')}`;
          }
        } else if (f.id === 'context.autoCompactThreshold') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          const num = Number(val);
          if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 100) {
            validationError = `Invalid auto-compact threshold "${val}". Enter an integer percentage from 1 to 100.`;
          }
        } else if (f.id === 'agent.maxToolRounds') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          const num = Number(val);
          if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 0 || num > 1000) {
            validationError = `Invalid max tool rounds "${val}". Enter 0 for unlimited or an integer from 1 to 1000.`;
          }
        } else if (f.id === 'theme') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!allowedThemes.includes(val)) {
            validationError = `Invalid theme "${val}". Allowed: ${allowedThemes.join(', ')}`;
          }
        } else if (f.id === SIGN_IN_SETTING) {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!SIGN_IN_PROVIDERS.some((name) => name === val)) {
            validationError = `Unknown provider "${val}". Allowed: ${SIGN_IN_PROVIDERS.join(', ')}`;
          }
        }
        topicFields[fIdx] = { ...f, validationError };
        if (validationError && !firstInvalid) {
          firstInvalid = { topicIdx: tIdx, fieldIdx: fIdx, label: f.label, error: validationError };
        }
      }
    }

    if (firstInvalid) {
      wm.pendingYoloConfirm = false;
      wm.topicIndex = firstInvalid.topicIdx;
      wm.selectedIndex = firstInvalid.fieldIdx;
      actions.setTransientStatus(`Validation error (${firstInvalid.label}): ${firstInvalid.error}`);
      actions.renderNow();
      return;
    }

    // Require explicit 2-step Ctrl+S confirmation before enabling YOLO! autonomy in /setup.
    let pendingYoloLocation: { readonly topicIdx: number; readonly fieldIdx: number } | null = null;
    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (f.dirty && f.id === 'autonomy' && typeof f.value === 'string' && parseAutonomyLevel(f.value.trim()) === 'yolo') {
          pendingYoloLocation = { topicIdx: tIdx, fieldIdx: fIdx };
          break;
        }
      }
      if (pendingYoloLocation) break;
    }
    if (pendingYoloLocation && !wm.pendingYoloConfirm) {
      wm.pendingYoloConfirm = true;
      wm.topicIndex = pendingYoloLocation.topicIdx;
      wm.selectedIndex = pendingYoloLocation.fieldIdx;
      actions.setTransientStatus('Confirm YOLO! autonomy (skips confirmations; hard floor enforced): press Ctrl+S again to apply, or edit Autonomy to cancel.');
      actions.renderNow();
      return;
    }
    if (isModalInFlight(wm, 'setup:save')) return;
    wm.pendingYoloConfirm = false;

    const hostGen = tui.hostGen;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    const saveTasks: Array<{
      readonly topicIdx: number;
      readonly fieldIdx: number;
      readonly label: string;
      readonly submittedValue: unknown;
      readonly run: () => Promise<unknown>;
      readonly onSuccess?: () => void;
    }> = [];
    let programSaved: Promise<unknown> = Promise.resolve();

    for (let tIdx = 0; tIdx < ONBOARDING_TOPICS.length; tIdx += 1) {
      const topicKey = ONBOARDING_TOPICS[tIdx]!;
      const topicFields = wm.fieldsByTopic[topicKey] ?? [];
      for (let fIdx = 0; fIdx < topicFields.length; fIdx += 1) {
        const f = topicFields[fIdx]!;
        if (!f.dirty) continue;
        if (f.id === 'driver' && typeof f.value === 'string') {
          const driverVal = f.value.trim() as DriverId;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => {
              programSaved = tui.client.call('session.update', { sessionId: targetSessionId, driverId: driverVal });
              return programSaved;
            },
            onSuccess: () => {
              if (!tui.closed && tui.hostGen === hostGen) {
                void tui.client.call('settings.set', { key: 'drivers.default', value: driverVal }).catch(() => {});
              }
            },
          });
        } else if (f.id === 'model' && typeof f.value === 'string') {
          const nextModel = f.value.trim();
          const session = getActiveSession(tui);
          const driverId = (topicFields.find((field) => field.id === 'driver')?.value ?? session.driverId) as DriverId;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            // The model belongs to the program, so that one is set first.
            run: () => programSaved.then(() => setSessionModel(
              tui.client,
              { id: targetSessionId, driverId, model: driverId === session.driverId ? session.model : undefined },
              !nextModel || nextModel === 'auto' ? undefined : nextModel,
            )),
          });
        } else if (f.id === 'theme' && typeof f.value === 'string') {
          const nextTheme = f.value.trim();
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('settings.set', { key: 'display.theme', value: nextTheme }),
            onSuccess: () => { actions.setThemeId(nextTheme); },
          });
        } else if (f.id === 'autonomy' && typeof f.value === 'string') {
          const parsedLvl = parseAutonomyLevel(f.value.trim());
          if (parsedLvl) {
            let appliedLvl: AutonomyLevel = parsedLvl;
            let appliedMode: PermissionMode = autonomyLevelToPermissionMode(parsedLvl);
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              submittedValue: f.value,
              run: async () => {
                const res = await tui.client.call<{ level?: string; permissionMode?: PermissionMode } | null>('autonomy.set', { level: parsedLvl });
                if (tui.closed || tui.hostGen !== hostGen) return;
                appliedLvl = (res?.level ? parseAutonomyLevel(res.level) : null) ?? parsedLvl;
                appliedMode = res?.permissionMode ?? autonomyLevelToPermissionMode(appliedLvl);
                if (tui.activeModeOverride !== undefined && tui.activeSessionId === targetSessionId) {
                  await tui.client.call('session.setOverrides', {
                    sessionId: targetSessionId,
                    permissionMode: appliedMode,
                    autonomyLevel: appliedLvl,
                  });
                }
              },
              onSuccess: () => {
                tui.explicitAutonomyOverride = appliedLvl;
                tui.deps.onAutonomyLevelChanged?.(appliedLvl);
                if (tui.activeModeOverride !== undefined && tui.activeSessionId === targetSessionId) {
                  tui.activeModeOverride = appliedMode;
                  tui.deps.onModeOverrideChanged?.(appliedMode);
                }
              },
            });
          }
        } else if (moduleBehind(f.id)) {
          const nextEnabled = Boolean(f.value);
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: async () => {
              if (tui.deps.sshActive) throw new Error(MODULE_SWITCH_OVER_SSH);
              await setModuleSwitch(tui.client, f.id, nextEnabled);
            },
          });
        } else {
          const rawVal = typeof f.value === 'string' ? f.value.trim() : f.value;
          const settingVal =
            f.id === 'context.autoCompactThreshold' || f.id === 'agent.maxToolRounds'
              ? Number(rawVal)
              : rawVal;
          saveTasks.push({
            topicIdx: tIdx,
            fieldIdx: fIdx,
            label: f.label,
            submittedValue: f.value,
            run: () => tui.client.call('settings.set', { key: f.id, value: settingVal }),
          });
        }
      }
    }

    if (saveTasks.length === 0) {
      actions.closeModal(null);
      actions.setTransientStatus('No onboarding changes to save');
      return;
    }

    setModalInFlight(wm, 'setup:save', true);
    void Promise.allSettled(saveTasks.map((t) => t.run())).then((results) => {
      setModalInFlight(wm, 'setup:save', false);
      if (tui.closed || tui.hostGen !== hostGen) return;
      const failures: Array<{ readonly task: (typeof saveTasks)[number]; readonly error: string }> = [];
      for (let i = 0; i < results.length; i += 1) {
        const res = results[i]!;
        const task = saveTasks[i]!;
        const topicKey = ONBOARDING_TOPICS[task.topicIdx]!;
        const targetFields = wm.fieldsByTopic[topicKey];
        const curField = targetFields?.[task.fieldIdx];
        if (res.status === 'fulfilled') {
          task.onSuccess?.();
          // Preserve `dirty: true` if the user edited this field while the save RPC was in flight.
          if (targetFields && curField && curField.value === task.submittedValue) {
            targetFields[task.fieldIdx] = { ...curField, dirty: false, validationError: undefined };
          }
        } else {
          const errMsg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          failures.push({ task, error: errMsg });
          if (targetFields && curField && curField.value === task.submittedValue) {
            targetFields[task.fieldIdx] = { ...curField, validationError: errMsg };
          }
        }
      }
      if (failures.length === 0) {
        const hasRemainingDirty = ONBOARDING_TOPICS.some((k) =>
          (wm.fieldsByTopic[k] ?? []).some((f) => f.dirty),
        );
        if (tui.activeWorkspaceModal === wm && !hasRemainingDirty) {
          actions.closeModal(null);
          actions.setTransientStatus('Saved Onboarding Wizard configuration');
        } else {
          actions.setTransientStatus('Saved earlier changes — unsaved edits remain (press Ctrl+S to save)');
          actions.renderNow();
        }
        return;
      }
      const firstFail = failures[0]!;
      if (tui.activeWorkspaceModal === wm) {
        wm.topicIndex = firstFail.task.topicIdx;
        wm.selectedIndex = firstFail.task.fieldIdx;
      }
      actions.setTransientStatus(`Onboarding save failed (${failures.length}): ${firstFail.error}`);
      actions.renderNow();
    }).finally(() => {
      setModalInFlight(wm, 'setup:save', false);
    });
  }
}
