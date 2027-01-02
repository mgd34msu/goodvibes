import { chatNowUses, chooseReasoningEffort, limitedLine, nameOfProgram, programCalled, whyNotDone } from '@goodvibes/client-runtime';
import {
  acpSelection,
  AUTONOMY_LEVELS,
  DRIVER_IDS,
  HISTORY_AS_TEXT,
  parseAutonomyLevel,
  REASONING_CHOICES,
  switchedTo,
  type AutonomyLevel,
  type DriverId,
} from '@goodvibes/contracts';
import type { WorkspaceModalKind } from '../../commands.ts';
import { keepChoice, keepOrSay } from '../../restricted-connection.ts';
import {
  AGENT_MODELS_ENTRY,
  AUTOMATIC_MODEL_ENTRY,
  BACKUP_MODELS_ENTRY,
  DIFFICULTY_MODELS_ENTRY,
  modelNames,
  NEW_MODEL_ENTRY,
  newChatsBeginWith,
  setModelOfNewChats,
  setSessionModel,
} from '../../program-models.ts';
import {
  filterModuleModalEntries,
  filterSettingsEntries,
  isSettingsSidebarVisible,
  isTypedField,
  ONBOARDING_TOPICS,
  type ModuleModalEntry,
  type SettingsModalEntry,
} from '../modals.ts';
import { openAgentModels } from '../agent-models-screen.ts';
import { openBackupModels } from '../backup-models-screen.ts';
import { openChatScreen } from '../chat-screen.ts';
import { DECISION_MODEL_ENTRY, openDecisionModel } from '../decision-model-screen.ts';
import { firstRow, isSearching, listRows, readMoreFound, searchMessages, showArchive, togglePlace, type ListRow } from '../session-list.ts';
import { chooseVersionEntry, isVersionEntry } from '../goodvibes-update.ts';
import { doneNotice, failedNotice } from '../modals/notice.ts';
import { PRESS_AGAIN_MS } from '../keypress-guard.ts';
import { openChat } from '../open-chat.ts';
import { MODULE_SWITCH_OVER_SSH, moduleBehind, PROGRAM_OVER_SSH, setModuleSwitch, SIGN_IN_PROVIDERS, SIGN_IN_SETTING, whyNoSuchName, whyNoTheme } from '../settings-toggles.ts';
import { getAllTuiThemes } from '../themes.ts';
import { keepContextSize } from '../context-size.ts';
import { LEVEL_SETTING, showThinkingLevel } from '../thinking-level.ts';
import { pressedInLine } from '../text-input-line.ts';
import { deleteLastCodePoint } from '../width.ts';
import { getActiveSession, getGeneralAutonomyLevel, hasOwnLevel, setReplyDetails, type ActiveWorkspaceModal, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  listStep,
  getSettingsTopics,
  isModalInFlight,
  setModalInFlight,
  nextModalEntrySeq,
  isLatestModalEntrySeq,
  tellFailure,
  tellOutcome,
} from './loaders.ts';

const keepSetting = ({ client }: Pick<TuiSessionState, 'client'>, key: string, value: unknown): Promise<unknown> =>
  key === LEVEL_SETTING
    ? chooseReasoningEffort((method, params) => client.call(method, params), String(value))
    : keepContextSize((method, params) => client.call(method, params), key, value) ?? client.call('settings.set', { key, value });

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
  const readAgain = async (selectedIndex: number): Promise<void> => {
    const { query, topicIndex, focusRegion } = wm;
    await actions.openWorkspaceModal('settings');
    const again = tui.activeWorkspaceModal;
    if (again?.kind !== 'settings') return;
    Object.assign(again, { query, selectedIndex, topicIndex, focusRegion });
    actions.renderNow();
  };
  if (entry.isNotRead) {
    void readAgain(wm.selectedIndex);
    return;
  }
  if (entry.id === AUTOMATIC_MODEL_ENTRY) {
    const { hostGen } = tui;
    setModelOfNewChats(tui.client, 'native', undefined).then(async () => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      actions.setTransientStatus(newChatsBeginWith('a model that GoodVibes chooses itself'));
      // Its row is gone then. The one above it shows what holds now.
      if (tui.activeWorkspaceModal === wm) await readAgain(Math.max(0, wm.selectedIndex - 1));
    }).catch((err: unknown) => tellFailure(tui, actions, wm, 'The model stays as it was', err));
    return;
  }
  if (entry.id === DECISION_MODEL_ENTRY) {
    openDecisionModel(tui, actions, wm);
    return;
  }
  if (entry.id === AGENT_MODELS_ENTRY) {
    openAgentModels(tui, actions, () => void readAgain(wm.selectedIndex));
    return;
  }
  if (entry.id === BACKUP_MODELS_ENTRY || entry.id === DIFFICULTY_MODELS_ENTRY) {
    openBackupModels(tui, actions, entry.id === BACKUP_MODELS_ENTRY ? 'backups' : 'difficulties', () => void readAgain(wm.selectedIndex));
    return;
  }
  if (entry.id === NEW_MODEL_ENTRY) {
    void actions.openWorkspaceModal('model', { isForNew: true }).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
    });
    return;
  }
  if (entry.kind === 'action') {
    const target = entry.id.slice('open:'.length) as WorkspaceModalKind;
    void actions.openWorkspaceModal(target).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
    });
    return;
  }
  if (entry.kind === 'info') {
    void actions.openWorkspaceModal('setup').then(() => {
      const setup = tui.activeWorkspaceModal;
      if (setup?.kind !== 'setup' || !entry.settingKey) return;
      const topic = ONBOARDING_TOPICS.findIndex((name) => setup.fieldsByTopic[name]?.some(({ id }) => id === entry.settingKey));
      if (topic < 0) return;
      setup.topicIndex = topic;
      setup.selectedIndex = Math.max(0, setup.fieldsByTopic[ONBOARDING_TOPICS[topic]!]?.findIndex(({ id }) => id === entry.settingKey) ?? 0);
      actions.renderNow();
    });
    return;
  }
  const hostGen = tui.hostGen;
  const rawIdx = wm.entries.findIndex((e) => e.id === entry.id);
  if (entry.kind === 'toggle' && entry.settingKey) {
    if (moduleBehind(entry.settingKey) && tui.deps.sshActive) {
      tellOutcome(tui, actions, wm, failedNotice, MODULE_SWITCH_OVER_SSH);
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
      : tui.client.call('settings.set', { key: entry.settingKey, value: switchedTo(entry, nextBool) });
    void applyToggle
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        tellOutcome(tui, actions, wm, doneNotice, `${entry.label}: ${nextVal}`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
        if (rawIdx >= 0) wm.entries[rawIdx] = entry;
        if (entry.id === 'toggle:showThinking') setReplyDetails(tui, prevShowThinking, tui.showUsage);
        if (entry.id === 'toggle:showUsage') setReplyDetails(tui, tui.showThinking, prevShowUsage);
        tellFailure(tui, actions, wm, `${entry.label} could not be changed`, err);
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
          wm.statusNotice = 'Nothing changed';
          actions.renderNow();
          return;
        }
        if (curIdx === 0) {
          wm.statusNotice = `${entry.label}: off, the lowest level`;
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
        tui.onePress.spend(PRESS_AGAIN_MS);
        wm.statusNotice = 'Press Enter or → again to confirm YOLO!, or ← to leave it. Commands that never run stay refused.';
        actions.renderNow();
        return;
      }
      const seq = nextModalEntrySeq(wm, entry.id);
      wm.pendingYoloConfirm = false;
      if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextLvl };
      wm.statusNotice = `${entry.label}: ${nextLvl === 'yolo' ? 'YOLO!' : nextLvl}`;
      actions.syncSpinner();
      void actions.applyAutonomyLevel(nextLvl, true)
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          const appliedLvl = getGeneralAutonomyLevel(tui);
          if (rawIdx >= 0 && wm.entries[rawIdx]?.id === entry.id) {
            wm.entries[rawIdx] = { ...entry, value: appliedLvl };
          }
          if (tui.activeWorkspaceModal === wm) {
            wm.statusNotice = doneNotice(`${entry.label}: ${appliedLvl === 'yolo' ? 'YOLO!' : appliedLvl}`);
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          actions.syncSpinner();
          tellFailure(tui, actions, wm, 'The autonomy level could not be changed', err);
        });
      actions.renderNow();
      return;
    }
    const nextChoice = entry.choices[(curIdx + delta + entry.choices.length) % entry.choices.length]!;
    if (entry.id === 'cycle:driver' && tui.deps.sshActive && nextChoice !== 'native') {
      wm.statusNotice = failedNotice(PROGRAM_OVER_SSH);
      actions.renderNow();
      return;
    }
    const seq = nextModalEntrySeq(wm, entry.id);
    wm.pendingYoloConfirm = false;
    if (rawIdx >= 0) wm.entries[rawIdx] = { ...entry, value: nextChoice };
    wm.statusNotice = `${entry.label}: ${entry.id === 'cycle:driver' ? nameOfProgram(nextChoice) : nextChoice}`;
    if (entry.id === 'cycle:theme') {
      const prevThemeId = tui.themeId;
      actions.setThemeId(nextChoice);
      void keepChoice(tui.client, 'display.theme', nextChoice)
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          tellOutcome(tui, actions, wm, doneNotice, `${entry.label}: ${nextChoice}`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          actions.setThemeId(prevThemeId);
          tellFailure(tui, actions, wm, 'The theme could not be changed', err);
        });
    } else if (entry.id === 'cycle:driver') {
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      void tui.client.call('session.update', { sessionId: targetSessionId, driverId: nextChoice as DriverId })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          tellOutcome(tui, actions, wm, doneNotice, chatNowUses(tui.client.getState().drivers, nextChoice));
          void keepOrSay(tui.client, 'drivers.default', nextChoice).then((notKept) => {
            if (notKept && !tui.closed) tellOutcome(tui, actions, wm, failedNotice, notKept);
          });
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          tellFailure(tui, actions, wm, `This chat could not be switched to ${nameOfProgram(nextChoice as DriverId)}`, err);
        });
    } else if (entry.settingKey) {
      const parsedVal =
        entry.settingKey === 'context.autoCompactThreshold' || entry.settingKey === 'agent.maxToolRounds' || entry.settingKey === HISTORY_AS_TEXT.key
          ? Number(nextChoice)
          : nextChoice;
      setModalInFlight(wm, entry.id, true);
      const settle = (): void => {
        setModalInFlight(wm, entry.id, false);
        showThinkingLevel(tui);
      };
      void keepSetting(tui, entry.settingKey, parsedVal)
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          settle();
          tellOutcome(tui, actions, wm, doneNotice, `${entry.label}: ${nextChoice}`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, entry.id, seq)) return;
          if (rawIdx >= 0) wm.entries[rawIdx] = entry;
          settle();
          tellFailure(tui, actions, wm, `${entry.label} could not be changed`, err);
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
    tellOutcome(tui, actions, wm, failedNotice, MODULE_SWITCH_OVER_SSH);
    return;
  }
  const { rights } = tui.client.getState();
  if (rights) {
    tellOutcome(tui, actions, wm, failedNotice, limitedLine(rights));
    return;
  }
  const hostGen = tui.hostGen;
  const seq = nextModalEntrySeq(wm, `module:${picked.id}`);
  const nextEnabled = !picked.enabled;
  const rawIdx = wm.modules.findIndex((m) => m.id === picked.id);
  if (rawIdx >= 0) wm.modules[rawIdx] = { ...picked, enabled: nextEnabled, bootError: undefined };
  wm.statusNotice = `Turning ${picked.name} ${nextEnabled ? 'on' : 'off'}…`;
  actions.renderNow();
  void tui.client.call('modules.setEnabled', { moduleId: picked.id, enabled: nextEnabled })
    .then(() => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      tellOutcome(tui, actions, wm, doneNotice, `${picked.name} is ${nextEnabled ? 'on' : 'off'}`);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || !isLatestModalEntrySeq(wm, `module:${picked.id}`, seq)) return;
      if (rawIdx >= 0) wm.modules[rawIdx] = picked;
      tellFailure(tui, actions, wm, `${picked.name} could not be turned ${nextEnabled ? 'on' : 'off'}`, err);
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
      wm.topicIndex = Math.max(0, wm.topicIndex - listStep(ev));
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
    } else if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
      wm.topicIndex = Math.min(Math.max(0, presentTopics.length - 1), wm.topicIndex + listStep(ev));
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
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    wm.pendingYoloConfirm = false;
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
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
  tui: TuiSessionState,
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
      tui.onePress.spend(PRESS_AGAIN_MS);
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
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    const previewTheme = wm.themes[wm.selectedIndex];
    if (previewTheme) actions.setThemeId(previewTheme.id);
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, wm.themes.length - 1), wm.selectedIndex + listStep(ev));
    const previewTheme = wm.themes[wm.selectedIndex];
    if (previewTheme) actions.setThemeId(previewTheme.id);
    actions.renderNow();
    return;
  }
  if (nav === 'choose') {
    const chosen = wm.themes[wm.selectedIndex];
    actions.closeModal(null);
    if (chosen) chooseTheme(tui, actions, chosen);
  }
  return;
}

export function chooseTheme(tui: TuiSessionState, actions: TuiSessionActions, { id, name }: { readonly id: string; readonly name: string }): void {
  actions.setThemeId(id);
  actions.setTransientStatus(`Theme: ${name}`);
  void keepOrSay(tui.client, 'display.theme', id).then((notKept) => {
    if (notKept && !tui.closed) actions.setTransientStatus(notKept);
  });
}

/** Opens a chat of the list. With `--ssh` only those GoodVibes answers itself can be opened. */
function goToListedChat(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  chat: { readonly id: string; readonly title: string; readonly driverId: string },
): void {
  if (tui.deps.sshActive && chat.driverId !== 'native') {
    actions.setTransientStatus(PROGRAM_OVER_SSH);
    return;
  }
  actions.closeModal(null);
  void openChat(tui, actions, chat);
}

/** Does what a row of the list of chats is for. */
export function chooseListRow(tui: TuiSessionState, actions: TuiSessionActions, row: ListRow): void {
  if (typeof row === 'string') void actions.openWorkspaceModal(row);
  else goToListedChat(tui, actions, row);
}

export function handleSessionsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'sessions' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const listed = listRows(wm);
  const search = (query: string): void => {
    wm.query = query;
    wm.selectedIndex = firstRow(wm, tui);
    searchMessages(tui, actions, wm);
    actions.renderNow();
  };
  if (ev.ctrl && ev.name === 'u') {
    search('');
    return;
  }
  if (nav === 'move-up' || ev.name === 'pageup' || ev.name === 'home') {
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, listed.length - 1), wm.selectedIndex + listStep(ev));
    readMoreFound(tui, actions, wm);
    actions.renderNow();
    return;
  }
  if (ev.name === 'tab') {
    showArchive(tui, actions, wm, !wm.isArchive);
    return;
  }
  if (nav === 'move-right') {
    const row = listed[wm.selectedIndex];
    if (row === 'assistant') void actions.openWorkspaceModal('assistant-list');
    else if (row && typeof row !== 'string') openChatScreen(tui, actions, wm, row, (chat) => goToListedChat(tui, actions, chat));
    return;
  }
  if (ev.ctrl && (ev.name === 'p' || ev.name === 'a')) {
    togglePlace(tui, actions, wm, ev.name === 'p' ? 'pinned' : 'archived');
    return;
  }
  if (ev.ctrl && ev.name === 'o') {
    void actions.openWorkspaceModal('import');
    return;
  }
  if (ev.ctrl && ev.name === 'n') {
    actions.closeModal(null);
    void actions.executeSlashLine('/new').catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('The new chat could not be opened', err));
    });
    return;
  }
  if (ev.name === 'backspace') {
    search(deleteLastCodePoint(wm.query));
    return;
  }
  if (nav === 'choose') {
    const picked = listed[Math.max(0, Math.min(listed.length - 1, wm.selectedIndex))];
    if (picked) chooseListRow(tui, actions, picked);
    else if (!isSearching(wm)) actions.closeModal(null);
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) search(wm.query + ev.char);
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

/** Changes the text of the selected field of the setup; `false` when it has none to type. */
export function typeInSetup(
  actions: Pick<TuiSessionActions, 'renderNow'>, wm: Extract<ActiveWorkspaceModal, { kind: 'setup' }>, change: (text: string) => string,
): boolean {
  const fields = wm.fieldsByTopic[ONBOARDING_TOPICS[wm.topicIndex] ?? 'model'] ?? [];
  const field = fields[wm.selectedIndex];
  if (!field || typeof field.value !== 'string' || !isTypedField(field)) return false;
  wm.pendingYoloConfirm = false;
  const value = change(field.value);
  if (value !== field.value) fields[wm.selectedIndex] = { ...field, value, dirty: true, validationError: undefined };
  actions.renderNow();
  return true;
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
  const press = pressedInLine(wm, ev);
  // The arrows alone go to another topic.
  if ((ev.name === 'left' || ev.name === 'right') && (ev.ctrl || ev.alt) && press && typeInSetup(actions, wm, press)) return;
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
  } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.pendingYoloConfirm = false;
    wm.selectedIndex = Math.min(Math.max(0, fields.length - 1), wm.selectedIndex + listStep(ev));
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
          actions.setTransientStatus('YOLO! has to be confirmed: press Ctrl+S twice to save it.');
        }
      } else if (f.id === 'driver') {
        const allowed: readonly DriverId[] = tui.deps.sshActive
          ? ['native']
          : DRIVER_IDS;
        const curIdx = allowed.findIndex((id) => id === programCalled(String(f.value)));
        const driverId = allowed[(curIdx + 1) % allowed.length]!;
        fields[wm.selectedIndex] = { ...f, value: nameOfProgram(driverId), dirty: true, validationError: undefined };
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
      } else if (f.id === LEVEL_SETTING) {
        const curIdx = REASONING_CHOICES.findIndex((level) => level === f.value);
        fields[wm.selectedIndex] = { ...f, value: REASONING_CHOICES[(curIdx + 1) % REASONING_CHOICES.length]!, dirty: true, validationError: undefined };
      } else if (f.id === 'model') {
        const names = ['auto', ...(wm.modelNames?.names ?? [])];
        const curIdx = names.indexOf(acpSelection(String(f.value)).model ?? 'auto');
        fields[wm.selectedIndex] = { ...f, value: names[(curIdx + 1) % names.length]!, dirty: true, validationError: undefined };
      } else if (ev.char === ' ' && f.kind === 'text' && press) {
        typeInSetup(actions, wm, press);
      }
      actions.renderNow();
    }
  } else if (press) {
    typeInSetup(actions, wm, press);
  } else if (ev.ctrl && ev.name === 's') {
    const allowedDrivers: readonly DriverId[] = tui.deps.sshActive
      ? ['native']
      : DRIVER_IDS;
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
          const driverId = programCalled(val);
          if (!driverId || !allowedDrivers.includes(driverId)) {
            validationError = tui.deps.sshActive ? PROGRAM_OVER_SSH : `There is no program "${val}". There are: ${allowedDrivers.map(nameOfProgram).join(', ')}`;
          }
        } else if (f.id === 'autonomy') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!parseAutonomyLevel(val)) {
            validationError = `There is no level "${val}". There are: ${AUTONOMY_LEVELS.join(', ')}`;
          }
        } else if (f.id === LEVEL_SETTING) {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          if (!REASONING_CHOICES.some((level) => level === val)) {
            validationError = `There is no reasoning effort "${val}". There are: ${REASONING_CHOICES.join(', ')}`;
          }
        } else if (f.id === 'context.autoCompactThreshold') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          const num = Number(val);
          if (!/^\d+$/.test(val) || !Number.isInteger(num) || num < 1 || num > 100) {
            validationError = 'It needs a whole number from 1 to 100.';
          }
        } else if (f.id === 'agent.maxToolRounds') {
          const val = typeof f.value === 'string' ? f.value.trim() : '';
          const num = Number(val);
          if (!/^\d+$/.test(val) || !Number.isSafeInteger(num)) {
            validationError = 'It needs a whole number, or 0 for as many as a reply needs.';
          }
        } else if (f.id === 'theme') {
          validationError = whyNoTheme(String(f.value).trim(), tui.dataDir);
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
      actions.setTransientStatus(`${firstInvalid.label}: ${firstInvalid.error}`);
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
      tui.onePress.spend(PRESS_AGAIN_MS);
      wm.topicIndex = pendingYoloLocation.topicIdx;
      wm.selectedIndex = pendingYoloLocation.fieldIdx;
      actions.setTransientStatus('Press Ctrl+S again to confirm YOLO!. Then you are only asked about purchases. Commands that never run stay refused.');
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
        const driverVal = f.id === 'driver' ? programCalled(String(f.value)) : undefined;
        if (driverVal) {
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
                void keepOrSay(tui.client, 'drivers.default', driverVal).then((notKept) => {
                  if (notKept && !tui.closed) actions.setTransientStatus(notKept);
                });
              }
            },
          });
        } else if (f.id === 'model' && typeof f.value === 'string') {
          const nextModel = f.value.trim();
          const session = getActiveSession(tui);
          const driverId = programCalled(String(topicFields.find((field) => field.id === 'driver')?.value ?? '')) ?? session.driverId;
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
            saveTasks.push({
              topicIdx: tIdx,
              fieldIdx: fIdx,
              label: f.label,
              submittedValue: f.value,
              run: async () => {
                const res = await tui.client.call<{ level?: string } | null>('autonomy.set', { level: parsedLvl });
                appliedLvl = (res?.level ? parseAutonomyLevel(res.level) : null) ?? parsedLvl;
              },
              onSuccess: () => {
                // A chat with a level of its own keeps it
                if (hasOwnLevel(tui)) return;
                tui.explicitAutonomyOverride = appliedLvl;
                tui.deps.onAutonomyLevelChanged?.(appliedLvl);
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
            run: async () => {
              const problem = await whyNoSuchName(tui.client, f.id, settingVal, tui.dataDir);
              if (problem) throw new Error(problem);
              await keepSetting(tui, f.id, settingVal);
            },
          });
        }
      }
    }

    if (saveTasks.length === 0) {
      actions.closeModal(null);
      actions.setTransientStatus('Nothing was changed');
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
          actions.setTransientStatus('Your setup is saved');
        } else {
          actions.setTransientStatus('What you had changed is saved. Press Ctrl+S to save the rest');
          actions.renderNow();
        }
        return;
      }
      const firstFail = failures[0]!;
      if (tui.activeWorkspaceModal === wm) {
        wm.topicIndex = firstFail.task.topicIdx;
        wm.selectedIndex = firstFail.task.fieldIdx;
      }
      actions.setTransientStatus(whyNotDone(`${failures.length === 1 ? 'One change was' : `${failures.length} changes were`} not saved`, firstFail.error));
      actions.renderNow();
    }).finally(() => {
      setModalInFlight(wm, 'setup:save', false);
    });
  }
}
