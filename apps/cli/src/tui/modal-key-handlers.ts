import type { TerminalEvent } from './compositor.ts';
import { handleChannelKey, leaveChannel } from './channel-screen.ts';
import { handleContractChangeKey, leaveContractChange } from './contract-change.ts';
import { backInImport, handleImportKey } from './import-screen.ts';
import type { KeybindingsManager } from './keybindings.ts';
import { handleMailKey, leaveMailPart } from './mail-screen.ts';
import {
  handleBookmarksModalKey,
  handleChangesModalKey,
  handleCompactionModalKey,
  handleContextModalKey,
  handleInspectorModalKey,
  openChangesModal,
  showSelectedChange,
  switchChangesScope,
} from './modal-keys/changes-inspectors.ts';
import {
  bumpMcpFormGen,
  callAutoEnableRpc,
  clearModalConfirm,
  getSettingsTopics,
  loadResourceInspector,
} from './modal-keys/loaders.ts';
import {
  handleDriversModalKey,
  handleMcpModalKey,
  handleModelModalKey,
  handlePermissionsModalKey,
  handleProvidersModalKey,
} from './modal-keys/mcp-models-providers.ts';
import {
  handlePanelsModalKey,
  handlePluginsModalKey,
} from './modal-keys/plugins-panels.ts';
import {
  handleHostsModalHit,
  handleHostsModalKey,
  leaveHostForm,
  openHostsWorkspaceModal,
  typeInHosts,
} from './modal-keys/hosts.ts';
import {
  activateSettingsEntry,
  goToListedChat,
  handleAutonomyModalKey,
  handleModulesModalKey,
  handleOnboardingModalKey,
  handleSessionsModalKey,
  handleSettingsModalKey,
  handleThemeModalKey,
  toggleModuleEntry,
} from './modal-keys/settings-modules.ts';
import { handleConnectionKey, leaveConnection } from './connections.ts';
import { closeLog, followSelectedLog } from './plugin-log.ts';
import { handleProgramAccountsKey, leaveProgramAccounts } from './program-accounts.ts';
import { cancelShownSignIn, handleProgramServerKey } from './program-sign-in.ts';
import { handlePurchaseKey, leavePurchases } from './purchase-screen.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { handleUsageKey, leaveUsagePart } from './usage-screen.ts';

export {
  activateSettingsEntry,
  callAutoEnableRpc,
  getSettingsTopics,
  goToListedChat,
  handleHostsModalHit,
  loadResourceInspector,
  openChangesModal,
  openHostsWorkspaceModal,
  showSelectedChange,
  switchChangesScope,
  toggleModuleEntry,
  typeInHosts,
};

export function handleWorkspaceModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  ev: Extract<TerminalEvent, { kind: 'key' }>,
  nav: ReturnType<KeybindingsManager['translateNavigation']>,
): void {
  const wm = tui.activeWorkspaceModal;
  if (!wm) return;

  if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
    if (wm.kind === 'settings' && wm.query.length > 0 && !(ev.ctrl && ev.name === 'c')) {
      wm.query = '';
      wm.selectedIndex = 0;
      wm.pendingYoloConfirm = false;
      actions.renderNow();
      return;
    }
    if (
      !(ev.ctrl && ev.name === 'c')
      && clearModalConfirm(wm)
    ) {
      if ('statusNotice' in wm) {
        wm.statusNotice = 'Nothing was done';
      } else {
        actions.setTransientStatus('Nothing was done');
      }
      actions.renderNow();
      return;
    }
    if (wm.kind === 'changes' && wm.commentMode) {
      wm.commentMode = false;
      wm.commentDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'changes' && wm.commitMode) {
      wm.commitMode = false;
      wm.commitDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'mcp' && wm.mode === 'form') {
      bumpMcpFormGen(wm);
      wm.mode = 'browse';
      wm.editingId = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'mcp' && wm.confirmRemoveId) {
      wm.confirmRemoveId = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'autonomy' && wm.confirmingYolo) {
      wm.confirmingYolo = false;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'model' && wm.selectedProvider && !(ev.ctrl && ev.name === 'c')) {
      wm.selectedProvider = null;
      wm.query = '';
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if ((wm.kind === 'providers' || wm.kind === 'program-server' || wm.kind === 'mcp') && wm.mode === 'sign-in' && !(ev.ctrl && ev.name === 'c')) {
      cancelShownSignIn(tui, actions, wm);
      return;
    }
    if (wm.kind === 'providers' && (wm.mode === 'set-key' || wm.mode === 'oauth-pending') && !(ev.ctrl && ev.name === 'c')) {
      actions.cancelSubscriptionAuth(wm.mode === 'oauth-pending');
      wm.mode = 'browse';
      wm.keyDraft = '';
      wm.codeDraft = '';
      wm.setKeyTarget = undefined;
      wm.oauthInfo = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'program-accounts' && !(ev.ctrl && ev.name === 'c')) {
      leaveProgramAccounts(tui, actions, wm);
      return;
    }
    if (wm.kind === 'connection' && !(ev.ctrl && ev.name === 'c')) {
      leaveConnection(tui, actions, wm);
      return;
    }
    if (wm.kind === 'channel' && !(ev.ctrl && ev.name === 'c')) {
      leaveChannel(tui, actions, wm);
      return;
    }
    if (wm.kind === 'purchases' && !(ev.ctrl && ev.name === 'c')) {
      leavePurchases(tui, actions, wm);
      return;
    }
    if (wm.kind === 'pages' && !(ev.ctrl && ev.name === 'c')) {
      wm.escape();
      return;
    }
    if (wm.kind === 'contract-change' && !(ev.ctrl && ev.name === 'c')) {
      leaveContractChange(tui, actions, wm);
      return;
    }
    if (wm.kind === 'permissions' && wm.addingNeverRun && !(ev.ctrl && ev.name === 'c')) {
      wm.addingNeverRun = false;
      wm.neverRunDraft = '';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'plugins' && wm.log?.isOpen && !(ev.ctrl && ev.name === 'c')) {
      closeLog(tui, actions, wm);
      return;
    }
    if (wm.kind === 'plugins' && wm.confirmAction && !(ev.ctrl && ev.name === 'c')) {
      wm.confirmAction = undefined;
      wm.statusNotice = 'Cancelled';
      actions.renderNow();
      return;
    }
    if (wm.kind === 'plugins' && wm.query.length > 0 && !(ev.ctrl && ev.name === 'c')) {
      wm.query = '';
      wm.selectedIndex = 0;
      followSelectedLog(tui, actions, wm);
      actions.renderNow();
      return;
    }
    if (wm.kind === 'panels' && wm.formEditing && !(ev.ctrl && ev.name === 'c')) {
      wm.formEditing = false;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'hosts' && wm.mode === 'form' && !(ev.ctrl && ev.name === 'c')) {
      leaveHostForm(wm);
      actions.renderNow();
      return;
    }
    if (wm.kind === 'hosts' && wm.confirmRemoveId && !(ev.ctrl && ev.name === 'c')) {
      wm.confirmRemoveId = undefined;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'hosts' && wm.query.length > 0 && !(ev.ctrl && ev.name === 'c')) {
      wm.query = '';
      wm.selectedIndex = 0;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'inspector' && wm.readFrom !== undefined && !(ev.ctrl && ev.name === 'c')) {
      wm.readFrom = undefined;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    if (wm.kind === 'import' && !(ev.ctrl && ev.name === 'c') && backInImport(actions, wm)) return;
    if (wm.kind === 'mail' && !(ev.ctrl && ev.name === 'c') && leaveMailPart(actions, wm)) return;
    if (wm.kind === 'usage' && !(ev.ctrl && ev.name === 'c') && leaveUsagePart(actions, wm)) return;
    if (wm.kind === 'theme') {
      actions.setThemeId(wm.originalThemeId);
    }
    actions.closeModal(null);
    return;
  }

  switch (wm.kind) {
    case 'settings':
      handleSettingsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'autonomy':
      handleAutonomyModalKey(tui, actions, wm, ev, nav);
      return;
    case 'theme':
      handleThemeModalKey(tui, actions, wm, ev, nav);
      return;
    case 'sessions':
      handleSessionsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'import':
      handleImportKey(tui, actions, wm, ev, nav);
      return;
    case 'modules':
      handleModulesModalKey(tui, actions, wm, ev, nav);
      return;
    case 'plugins':
      handlePluginsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'panels':
      handlePanelsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'hosts':
      handleHostsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'context':
      handleContextModalKey(tui, actions, wm, ev, nav);
      return;
    case 'compaction':
      handleCompactionModalKey(tui, actions, wm, ev, nav);
      return;
    case 'changes':
      handleChangesModalKey(tui, actions, wm, ev, nav);
      return;
    case 'bookmarks':
      handleBookmarksModalKey(tui, actions, wm, ev, nav);
      return;
    case 'mcp':
      handleMcpModalKey(tui, actions, wm, ev, nav);
      return;
    case 'model':
      handleModelModalKey(tui, actions, wm, ev, nav);
      return;
    case 'providers':
      handleProvidersModalKey(tui, actions, wm, ev, nav);
      return;
    case 'drivers':
      handleDriversModalKey(tui, actions, wm, ev, nav);
      return;
    case 'program-accounts':
      handleProgramAccountsKey(tui, actions, wm, ev, nav);
      return;
    case 'connection':
      handleConnectionKey(tui, actions, wm, ev, nav);
      return;
    case 'program-server':
      handleProgramServerKey(tui, actions, wm, ev, nav);
      return;
    case 'channel':
      handleChannelKey(tui, actions, wm, ev, nav);
      return;
    case 'purchases':
      handlePurchaseKey(tui, actions, wm, ev, nav);
      return;
    case 'pages':
      wm.press(ev, nav);
      return;
    case 'contract-change':
      handleContractChangeKey(tui, actions, wm, ev, nav);
      return;
    case 'permissions':
      handlePermissionsModalKey(tui, actions, wm, ev, nav);
      return;
    case 'inspector':
      handleInspectorModalKey(tui, actions, wm, ev, nav);
      return;
    case 'setup':
      handleOnboardingModalKey(tui, actions, wm, ev, nav);
      return;
    case 'mail':
      handleMailKey(tui, actions, wm, ev, nav);
      return;
    case 'usage':
      handleUsageKey(tui, actions, wm, ev, nav);
      return;
  }
}
