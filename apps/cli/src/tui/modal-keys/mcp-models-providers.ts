import { listNotices, providersWithoutList, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  deletedKeyNote,
  hiddenPartLine,
  isMcpServerConnected,
  isMcpServerLeaving,
  mcpNotKeptLine,
  mcpServerSignInLine,
  offersSignIn,
  splitCommandLine,
  type DeletedKey,
  type DriverId,
  type McpNotKept,
  type McpServerSignIn,
} from '@goodvibes/contracts';
import { keepOrSay } from '../../limited-rights.ts';
import { setSessionModel } from '../../program-models.ts';
import {
  driverSetupKeys,
  filterMcpServers,
  mcpProjectText,
  filterProviderModalEntries,
  keepsConversations,
  resolveModelWorkspaceView,
  type McpWorkspaceServerEntry,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type NeverRunEntry,
  type PermissionsTab,
  type ProviderFilterTab,
} from '../modals.ts';
import { openConnection } from '../connections.ts';
import {
  canRemoveMcpField,
  changeMcpField,
  eraseInMcpField,
  mcpFormAccess,
  mcpFormFields,
  mcpFormOf,
  NEW_MCP_FORM,
  removeMcpField,
  switchMcpSecret,
} from '../mcp-form.ts';
import { copyNotice, doneNotice, failedNotice, failure } from '../modals/notice.ts';
import { changeProgram } from '../program-setups.ts';
import { handleSignInKey, signInToMcp, signInToProgram, signOutOfMcp, signOutOfProgramAccount, useProgramServersAgain } from '../program-sign-in.ts';
import { copyToClipboard } from '../selection-clipboard.ts';
import { MCP_OVER_SSH, PROGRAM_OVER_SSH } from '../setting-switches.ts';
import { deleteLastCodePoint } from '../width.ts';
import type { ActiveWorkspaceModal, RpcModelCatalogResponse, TuiSessionActions, TuiSessionState } from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  listStep,
  projectFolder,
  readMcpServers,
  showMcpServers,
  mcpFormGenMap,
  mcpConfirmRemoveExpiresMap,
  DESTRUCTIVE_CONFIRM_MS,
  redactMcpTargetForDisplay,
  isModalInFlight,
  setModalInFlight,
  checkOrArmModalConfirm,
  clearModalConfirm,
  bumpMcpFormGen,
  reconcileProviderSelection,
  tellFailure,
  tellOutcome,
} from './loaders.ts';

type McpScreen = Extract<ActiveWorkspaceModal, { kind: 'mcp' }>;

/** Opens the form of a server, at the key when it wants one. */
function editMcpServer(actions: TuiSessionActions, wm: McpScreen, server: McpWorkspaceServerEntry): void {
  bumpMcpFormGen(wm);
  wm.mode = 'form';
  wm.editingId = server.id;
  wm.form = mcpFormOf(server);
  wm.formField = server.needsKey ? mcpFormFields(wm.form).indexOf('key') : 0;
  wm.statusNotice = hiddenPartLine(server.target, server.transport === 'stdio');
  actions.renderNow();
}

function reconnectMcp(tui: TuiSessionState, actions: TuiSessionActions, wm: McpScreen, id: string): void {
  const opKey = `mcp:reconnect:${id}`;
  if (isModalInFlight(wm, opKey)) return;
  const hostGen = tui.hostGen;
  const ticket = ++tui.mcpLoadSeq;
  setModalInFlight(wm, opKey, true);
  wm.statusNotice = `Connecting to "${id}" again…`;
  actions.renderNow();
  void tui.client.call<{ id: string; toolNames?: readonly string[]; afterCalls?: boolean; isStarting?: boolean }>('mcp.servers.reconnect', { id, waitForStart: false })
    .then(async (res) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      const read = await readMcpServers(tui);
      if (tui.closed || tui.hostGen !== hostGen) return;
      const count = Array.isArray(res?.toolNames) ? res.toolNames.length : 0;
      // When it waits for running calls, or is being started, its row says so.
      const msg = res?.afterCalls || res?.isStarting ? undefined : `"${id}" is connected again, with ${count} tool${count === 1 ? '' : 's'}`;
      if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
        showMcpServers(wm, read);
        wm.statusNotice = msg && doneNotice(msg);
      }
      if (msg) actions.setTransientStatus(msg);
      actions.renderNow();
    })
    .catch(async (err) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      const read = await readMcpServers(tui);
      if (tui.closed || tui.hostGen !== hostGen) return;
      if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) showMcpServers(wm, read);
      tellFailure(tui, actions, wm, `"${id}" could not be connected again`, err);
    })
    .finally(() => {
      setModalInFlight(wm, opKey, false);
    });
}

export function handleMcpModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.mode === 'sign-in') {
    handleSignInKey(tui, actions, wm, ev);
    return;
  }
  if (wm.confirmRemoveId) {
    const expiresAt = mcpConfirmRemoveExpiresMap.get(wm) ?? 0;
    if (expiresAt > 0 && Date.now() > expiresAt) {
      wm.confirmRemoveId = undefined;
      mcpConfirmRemoveExpiresMap.delete(wm);
      wm.statusNotice = 'Nothing was removed. Press Ctrl+D to remove it';
      actions.renderNow();
      return;
    }
    if (ev.char === 'y' || ev.char === 'Y' || ev.name === 'return') {
      const hostGen = tui.hostGen;
      const id = wm.confirmRemoveId;
      const opKey = `mcp:remove:${id}`;
      if (isModalInFlight(wm, opKey)) return;
      wm.confirmRemoveId = undefined;
      mcpConfirmRemoveExpiresMap.delete(wm);
      tui.onePress.spend();
      setModalInFlight(wm, opKey, true);
      actions.renderNow();
      void tui.client.call<{ afterCalls?: boolean }>('mcp.servers.remove', { id })
        .then(async (res) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          if (res?.afterCalls) {
            // Its row says that it goes when its running calls have ended.
            const read = await readMcpServers(tui);
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
            showMcpServers(wm, read);
            wm.statusNotice = undefined;
            actions.renderNow();
            return;
          }
          if (tui.activeWorkspaceModal === wm) {
            wm.servers = wm.servers.filter((s) => s.id !== id);
            const nextFiltered = filterMcpServers(wm.servers, wm.query);
            wm.selectedIndex = Math.max(
              0,
              Math.min(wm.selectedIndex, nextFiltered.length - 1),
            );
          }
          tellOutcome(tui, actions, wm, doneNotice, `Removed the MCP server "${id}"`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          tellFailure(tui, actions, wm, `"${id}" could not be removed`, err);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    } else if (ev.char === 'n' || ev.char === 'N') {
      wm.confirmRemoveId = undefined;
      mcpConfirmRemoveExpiresMap.delete(wm);
      actions.renderNow();
    }
    return;
  }
  if (wm.mode === 'form') {
    const fields = mcpFormFields(wm.form);
    const field = fields[wm.formField];
    if (ev.name === 'tab' || ev.name === 'up' || ev.name === 'down') {
      const isBack = ev.name === 'up' || (ev.name === 'tab' && ev.shift);
      wm.formField = (wm.formField + (isBack ? fields.length - 1 : 1)) % fields.length;
      actions.renderNow();
    } else if (typeof field === 'number' && (ev.name === 'left' || ev.name === 'right')) {
      wm.form = switchMcpSecret(wm.form, field);
      actions.renderNow();
    } else if ((ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) && canRemoveMcpField(wm.form, field)) {
      wm.form = removeMcpField(wm.form, field);
      if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
      actions.renderNow();
    } else if ((ev.char === ' ' || ev.name === 'left' || ev.name === 'right') && (field === 'scope' || field === 'transport')) {
      if (field === 'scope') {
        const saved = wm.servers.find((srv) => srv.id === wm.editingId)?.otherProject;
        const choices = [
          ...(saved ? [{ scope: 'project' as const, otherProject: saved }] : []),
          { scope: 'project' as const, otherProject: undefined },
          { scope: 'global' as const, otherProject: undefined },
        ];
        const at = choices.findIndex((one) => one.scope === wm.form.scope && one.otherProject === wm.form.otherProject);
        const step = ev.name === 'left' ? choices.length - 1 : 1;
        wm.form = { ...wm.form, ...choices[(at + step) % choices.length]! };
      } else {
        const transports: ReadonlyArray<'stdio' | 'http' | 'sse'> = ['stdio', 'http', 'sse'];
        const idx = transports.indexOf(wm.form.transport);
        const delta = ev.name === 'left' ? transports.length - 1 : 1;
        wm.form = { ...wm.form, transport: transports[(idx + delta) % transports.length]! };
      }
      actions.renderNow();
    } else if (ev.name === 'return') {
      if (tui.deps.sshActive) {
        tellOutcome(tui, actions, wm, failedNotice, MCP_OVER_SSH);
        return;
      }
      if (isModalInFlight(wm, 'mcp:save')) return;
      const id = wm.form.name.trim();
      const target = wm.form.target.trim();
      const { scope, otherProject, transport } = wm.form;
      const editingId = wm.editingId;
      if (id && target) {
        const before = editingId ? wm.servers.find((srv) => srv.id === editingId) : undefined;
        const isProgram = transport === 'stdio';
        const targetChanged = !before || before.target !== target || (before.transport === 'stdio') !== isProgram;
        const projectChanged = scope !== before?.scope || otherProject !== before.otherProject;
        const wanted = mcpFormAccess(wm.form);
        if ('problem' in wanted) {
          tellOutcome(tui, actions, wm, failedNotice, wanted.problem);
          return;
        }
        const { access } = wanted;
        if (before && id === before.id && !projectChanged && transport === before.transport && !targetChanged && Object.keys(access).length === 0) {
          wm.mode = 'browse';
          wm.editingId = undefined;
          wm.statusNotice = `Nothing changed for "${id}"`;
          // It may take what it has by now.
          if (before.needsKey) reconnectMcp(tui, actions, wm, id);
          else actions.renderNow();
          return;
        }
        const hidden = targetChanged ? hiddenPartLine(target, isProgram) : undefined;
        if (hidden) {
          tellOutcome(tui, actions, wm, failedNotice, hidden);
          return;
        }
        const hostGen = tui.hostGen;
        const submitGen = mcpFormGenMap.get(wm) ?? 0;
        setModalInFlight(wm, 'mcp:save', true);
        wm.statusNotice = editingId ? `Saving "${id}"…` : `Connecting to "${id}"…`;
        // Only what is new or changed: the daemon leaves the rest of a saved server as it is.
        const rpcPayload = {
          id,
          ...(before?.transport === transport ? {} : { transport }),
          ...(!targetChanged ? {} : isProgram ? { command: splitCommandLine(target) } : { url: target }),
          ...(projectChanged ? { project: scope === 'global' ? '' : projectFolder(tui) } : {}),
          ...(!before && isProgram && scope === 'project' ? { cwd: projectFolder(tui) } : {}),
          ...access,
        };
        // The old connection is kept until the new one works; one that doesn't run is saved and started.
        void tui.client.call<{ notKept?: readonly McpNotKept[]; isStarting?: boolean } & McpServerSignIn>('mcp.servers.add', {
          ...rpcPayload,
          ...(!editingId ? {} : editingId === id ? { replace: true } : { renames: editingId }),
          waitForStart: false,
        })
          .then(async (saved) => {
            const notKept = mcpNotKeptLine(saved?.notKept);
            if (tui.closed || tui.hostGen !== hostGen) return;
            const read = await readMcpServers(tui);
            if (tui.closed || tui.hostGen !== hostGen) return;
            const need = saved && mcpServerSignInLine(saved);
            const isStarting = saved?.isStarting;
            const done = editingId || need || isStarting ? 'Saved' : 'Connected and saved';
            const msg = `${done} "${id}" for ${mcpProjectText({ scope, otherProject })}${
              notKept || need ? `. ${[notKept, need].filter(Boolean).join(' ')}` : ''
            }`;
            if (tui.activeWorkspaceModal === wm) {
              showMcpServers(wm, read);
              if (!read.servers) {
                wm.servers = [
                  ...wm.servers.filter((s) => s.id !== id && s.id !== editingId),
                  {
                    id,
                    scope,
                    otherProject,
                    transport,
                    status: need || isStarting ? 'reconnecting' : 'connected',
                    isStarting,
                    needsSignIn: saved?.needsSignIn,
                    needsKey: saved?.needsKey,
                    toolCount: 0,
                    target: redactMcpTargetForDisplay(transport, target),
                  },
                ];
              }
              const nextFiltered = filterMcpServers(wm.servers, wm.query);
              const at = nextFiltered.findIndex((s) => s.id === id);
              wm.selectedIndex = at === -1 ? Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1)) : at;
              if ((mcpFormGenMap.get(wm) ?? 0) === submitGen) {
                wm.mode = 'browse';
                wm.editingId = undefined;
              }
            }
            tellOutcome(tui, actions, wm, doneNotice, msg);
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            tellFailure(tui, actions, wm, `"${id}" could not be saved`, err);
          })
          .finally(() => {
            setModalInFlight(wm, 'mcp:save', false);
          });
      } else {
        tellOutcome(tui, actions, wm, failedNotice, 'It needs a name and a command or an address');
      }
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      wm.form = eraseInMcpField(wm.form, field);
      if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      const { char } = ev;
      wm.form = changeMcpField(wm.form, field, (typed) => typed + char);
      if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
      actions.renderNow();
    }
    return;
  }
  const filtered = filterMcpServers(wm.servers, wm.query);
  const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
  const isForServer = ev.name === 'return' || ev.name === 'delete' || (ev.ctrl && (ev.name === 'd' || ev.name === 'e'));
  if (focused && isMcpServerLeaving(focused) && isForServer) return;
  if (ev.ctrl && ev.name === 'u') {
    clearModalConfirm(wm);
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (ev.name === 'return') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      tellOutcome(tui, actions, wm, failedNotice, MCP_OVER_SSH);
      return;
    }
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!cur) return;
    if (offersSignIn(cur)) signInToMcp(tui, actions, wm, cur.id);
    else if (cur.needsKey) editMcpServer(actions, wm, cur);
    else if (isMcpServerConnected(cur) || !cur.isStarting) reconnectMcp(tui, actions, wm, cur.id);
  } else if (ev.ctrl && ev.name === 'x') {
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!cur?.signedIn || offersSignIn(cur)) return;
    clearModalConfirm(wm);
    signOutOfMcp(tui, actions, wm, cur.id);
  } else if (ev.ctrl && ev.name === 't') {
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!cur?.changedTools) return;
    clearModalConfirm(wm);
    const opKey = `mcp:repin:${cur.id}`;
    if (isModalInFlight(wm, opKey)) return;
    const hostGen = tui.hostGen;
    setModalInFlight(wm, opKey, true);
    wm.statusNotice = `Reading the tools of "${cur.id}"…`;
    actions.renderNow();
    void tui.client.call<{ afterCalls?: boolean }>('mcp.repin', { id: cur.id })
      .then(async (res) => {
        const read = await readMcpServers(tui);
        if (tui.closed || tui.hostGen !== hostGen) return;
        showMcpServers(wm, read);
        wm.statusNotice = res?.afterCalls ? undefined : doneNotice(`All tools of "${cur.id}" are used now`);
      })
      .catch((err: unknown) => {
        wm.statusNotice = failure(err, `The tools of "${cur.id}" could not be read`);
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
        if (tui.activeWorkspaceModal === wm) actions.renderNow();
      });
  } else if (ev.ctrl && ev.name === 'n') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      tellOutcome(tui, actions, wm, failedNotice, MCP_OVER_SSH);
      return;
    }
    bumpMcpFormGen(wm);
    wm.mode = 'form';
    wm.editingId = undefined;
    wm.form = NEW_MCP_FORM;
    wm.formField = 0;
    actions.renderNow();
  } else if (ev.ctrl && ev.name === 'e') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      tellOutcome(tui, actions, wm, failedNotice, MCP_OVER_SSH);
      return;
    }
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (cur) editMcpServer(actions, wm, cur);
  } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
    clearModalConfirm(wm);
    if (wm.query.length > 0 && ev.name === 'delete') {
      wm.statusNotice = 'Empty the search with Ctrl+U first, or press Ctrl+D to remove it';
      actions.renderNow();
      return;
    }
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (cur) {
      wm.confirmRemoveId = cur.id;
      mcpConfirmRemoveExpiresMap.set(wm, Date.now() + DESTRUCTIVE_CONFIRM_MS);
      actions.renderNow();
    }
  } else if (ev.ctrl && ev.name === 'o') {
    if (tui.deps.sshActive) {
      tellOutcome(tui, actions, wm, failedNotice, MCP_OVER_SSH);
      return;
    }
    if (isModalInFlight(wm, 'mcp:import')) return;
    if (!checkOrArmModalConfirm(tui, wm, 'mcp:import')) {
      wm.statusNotice = 'Press Ctrl+O again within 5s to take over the MCP servers of .mcp.json and start them';
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const ticket = ++tui.mcpLoadSeq;
    setModalInFlight(wm, 'mcp:import', true);
    wm.statusNotice = 'Taking over the MCP servers of .mcp.json…';
    actions.renderNow();
    void tui.client.call<{ imported?: string[]; warnings?: string[] }>('mcp.servers.importProjectConfig', { workspaceRoot: projectFolder(tui), waitForStart: false })
      .then(async (imp) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const read = await readMcpServers(tui);
        if (tui.closed || tui.hostGen !== hostGen) return;
        const count = imp?.imported?.length ?? 0;
        const warnings = imp?.warnings ?? [];
        const msg = [
          ...(count > 0 ? [`Took over ${count} MCP server${count === 1 ? '' : 's'} from .mcp.json`] : []),
          ...warnings,
        ].join('. ') || 'There was no new MCP server in .mcp.json';
        if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
          showMcpServers(wm, read);
          wm.statusNotice = count > 0 ? doneNotice(msg) : warnings.length > 0 ? failedNotice(msg) : msg;
        }
        actions.setTransientStatus(msg);
        actions.renderNow();
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        tellFailure(tui, actions, wm, 'The MCP servers of .mcp.json could not be taken over', err);
      })
      .finally(() => {
        setModalInFlight(wm, 'mcp:import', false);
      });
  } else if (ev.ctrl && ev.name === 'r') {
    clearModalConfirm(wm);
    const hostGen = tui.hostGen;
    const ticket = ++tui.mcpLoadSeq;
    void readMcpServers(tui)
      .then((read) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const count = read.servers?.length ?? 0;
        const msg = read.problem ?? `Read the MCP servers again: ${count} server${count === 1 ? '' : 's'}`;
        if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
          showMcpServers(wm, read);
          wm.statusNotice = read.servers && doneNotice(msg);
        }
        actions.setTransientStatus(msg);
        actions.renderNow();
      });
    actions.renderNow();
  } else if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

export function handleModelModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'model' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const view = resolveModelWorkspaceView(wm);
  const flat = view.flat;
  if (ev.ctrl && ev.name === 'r') {
    actions.triggerModelWorkspaceRefresh(wm, true);
    return;
  }
  if (ev.ctrl && ev.name === 'p') {
    const focused = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
    const targetProv = wm.selectedProvider
      ?? (focused?.kind === 'provider' ? focused.provider.id : focused?.model.provider);
    void actions.openWorkspaceModal(
      'providers',
      targetProv && targetProv !== 'multi' ? { initialQuery: targetProv } : undefined,
    ).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
    });
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if ((nav === 'move-left' || ev.name === 'left') && wm.selectedProvider && wm.query === '') {
    wm.selectedProvider = null;
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    if (flat.length === 0) {
      wm.selectedIndex = 0;
    } else {
      const cur = Math.max(0, Math.min(flat.length - 1, wm.selectedIndex));
      if (ev.name === 'home') {
        wm.selectedIndex = 0;
      } else if (ev.name === 'pageup') {
        wm.selectedIndex = Math.max(0, cur - 5);
      } else {
        wm.selectedIndex = (cur - 1 + flat.length) % flat.length;
      }
    }
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    if (flat.length === 0) {
      wm.selectedIndex = 0;
    } else {
      const cur = Math.max(0, Math.min(flat.length - 1, wm.selectedIndex));
      if (ev.name === 'end') {
        wm.selectedIndex = flat.length - 1;
      } else if (ev.name === 'pagedown') {
        wm.selectedIndex = Math.min(flat.length - 1, cur + 5);
      } else {
        wm.selectedIndex = (cur + 1) % flat.length;
      }
    }
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    const chosen = flat[Math.max(0, Math.min(flat.length - 1, wm.selectedIndex))];
    if (!chosen) return;
    if (chosen.kind === 'provider') {
      wm.selectedProvider = chosen.provider.id;
      wm.query = '';
      wm.selectedIndex = 0;
      wm.statusNotice = undefined;
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    actions.closeModal(null);
    void setSessionModel(tui.client, { id: targetSessionId, driverId: 'native' }, chosen.model.id)
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(`"${chosen.model.id}" answers from now on`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(whyNotDone('The model could not be chosen', err));
      });
  } else if (ev.ctrl && ev.name === 'g') {
    const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
    wm.groupBy = order[(order.indexOf(wm.groupBy) + 1) % order.length]!;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.name === 'tab') {
    const cats: readonly ModelCategoryFilter[] = ['all', 'free', 'paid', 'subscription'];
    const delta = ev.shift ? cats.length - 1 : 1;
    wm.categoryFilter = cats[(cats.indexOf(wm.categoryFilter) + delta) % cats.length]!;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.ctrl && ev.name === 'a') {
    wm.availableOnly = !wm.availableOnly;
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.name === 'backspace') {
    if (wm.query.length > 0) {
      wm.query = deleteLastCodePoint(wm.query);
      wm.selectedIndex = 0;
      actions.renderNow();
    } else if (wm.selectedProvider) {
      wm.selectedProvider = null;
      wm.selectedIndex = 0;
      actions.renderNow();
    }
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

export function handleProvidersModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'providers' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const filtered = filterProviderModalEntries(wm.providers, wm.query, wm.filter);
  const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
  /** What has models: not the row that adds a connection. */
  const provider = focused?.connection === 'new' ? undefined : focused;
  if (wm.mode === 'set-key') {
    if (ev.name === 'return') {
      const val = wm.keyDraft.trim();
      const targetProv = wm.setKeyTarget ?? focused;
      wm.mode = 'browse';
      wm.keyDraft = '';
      wm.setKeyTarget = undefined;
      if (targetProv && val) {
        const hostGen = tui.hostGen;
        const ticket = ++tui.modelCatalogLoadSeq;
        wm.loadTicket = ticket;
        const keyName = targetProv.apiKeyEnv ?? `${targetProv.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
        wm.statusNotice = 'Saving the key and loading the models…';
        wm.refreshing = true;
        actions.renderNow();
        void tui.client.call('secrets.set', { key: keyName, value: val })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const problem = await tui.client.call<RpcModelCatalogResponse>('models.refresh', { force: true, providerId: targetProv.id }).then(
              (answer) => {
                const notice = listNotices(answer)[targetProv.id.toLowerCase()];
                return notice && failedNotice(`Saved the key for ${targetProv.displayName}. ${notice}`);
              },
              (err: unknown) => failure(err, `Saved the key, but the models of ${targetProv.displayName} could not be read`),
            );
            if (tui.closed || tui.hostGen !== hostGen) return;
            const updated = await actions.loadProvidersForModal();
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
              wm.providers = updated;
              reconcileProviderSelection(wm, currentFocusedId ?? targetProv.id);
              wm.refreshing = false;
              wm.statusNotice = problem ?? doneNotice(`Saved the key for ${targetProv.displayName}`);
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              wm.refreshing = false;
              wm.statusNotice = failure(err, 'The key could not be saved');
              actions.renderNow();
            }
          });
      } else {
        actions.renderNow();
      }
      return;
    }
    if (ev.name === 'backspace') {
      wm.keyDraft = deleteLastCodePoint(wm.keyDraft);
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      wm.keyDraft = '';
      actions.renderNow();
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      wm.keyDraft += ev.char;
      actions.renderNow();
    }
    return;
  }
  if (wm.mode === 'sign-in') {
    handleSignInKey(tui, actions, wm, ev);
    return;
  }
  if (wm.mode === 'oauth-pending') {
    const oi = wm.oauthInfo;
    if (ev.ctrl && ev.name === 'y' && oi) {
      const toCopy = oi.kind === 'device-code' ? (oi.userCode ?? oi.verificationUri ?? '') : (oi.authorizationUrl ?? '');
      if (toCopy) {
        void copyToClipboard(toCopy, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
          .then((outcome) => {
            if (tui.activeWorkspaceModal === wm) {
              wm.statusNotice = copyNotice(outcome, oi.kind === 'device-code' && oi.userCode ? `the code ${toCopy}` : 'the link');
              actions.renderNow();
            }
          })
          .catch(() => {});
      }
      return;
    }
    if (oi?.kind === 'pkce') {
      if (ev.name === 'return') {
        const flowId = oi.flowId;
        const opKey = `oauth:${flowId}`;
        if (isModalInFlight(wm, opKey)) return;
        const rawCode = wm.codeDraft.trim();
        if (!rawCode) return;
        // Clear secret OAuth callback/code draft immediately so it never lingers on screen or after failure.
        wm.codeDraft = '';
        const hostGen = tui.hostGen;
        setModalInFlight(wm, opKey, true);
        wm.statusNotice = 'Signing in…';
        actions.renderNow();
        void tui.client.call<{ status: string; message?: string }>('auth.subscription.complete', {
          flowId,
          codeOrUrl: rawCode,
        })
          .then(async (res) => {
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
            // Guard against stale OAuth callbacks hijacking another active OAuth flow or switching
            // out of `set-key` mode (which would leak subsequent API key keystrokes into `wm.query`!).
            const stillSameOAuthFlow = wm.mode === 'oauth-pending' && wm.oauthInfo?.flowId === flowId;
            if (res.status === 'pending') {
              if (stillSameOAuthFlow) {
                wm.statusNotice = res.message ?? 'Signing in…';
                actions.renderNow();
              }
              return;
            }
            if (res.status !== 'authorized') {
              if (stillSameOAuthFlow) {
                actions.cancelSubscriptionAuth(false);
                wm.mode = 'browse';
                wm.oauthInfo = undefined;
                wm.codeDraft = '';
                wm.statusNotice = failedNotice(`You are not signed in: ${res.message ?? 'the provider did not say why'}`);
                actions.renderNow();
              }
              return;
            }
            if (stillSameOAuthFlow) {
              actions.cancelSubscriptionAuth(false);
              wm.mode = 'browse';
              wm.oauthInfo = undefined;
              wm.codeDraft = '';
            }
            const ticket = ++tui.modelCatalogLoadSeq;
            wm.loadTicket = ticket;
            const updated = await actions.loadProvidersForModal();
            if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
            const prevFocused = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
            wm.providers = updated;
            wm.refreshing = false;
            if (stillSameOAuthFlow || wm.mode === 'browse') {
              reconcileProviderSelection(wm, prevFocused);
              wm.statusNotice = doneNotice(res.message ?? `Signed in to ${oi.provider}`);
            }
            actions.renderNow();
          })
          .catch((err) => {
            if (
              !tui.closed
              && tui.hostGen === hostGen
              && tui.activeWorkspaceModal === wm
              && wm.mode === 'oauth-pending'
              && wm.oauthInfo?.flowId === flowId
            ) {
              wm.codeDraft = '';
              wm.statusNotice = failure(err, 'Sign-in failed');
              actions.renderNow();
            }
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
        return;
      }
      if (ev.name === 'backspace') {
        wm.codeDraft = deleteLastCodePoint(wm.codeDraft);
        actions.renderNow();
        return;
      }
      if (ev.ctrl && ev.name === 'u') {
        wm.codeDraft = '';
        actions.renderNow();
        return;
      }
      if (ev.char && !ev.ctrl && !ev.alt) {
        wm.codeDraft += ev.char;
        actions.renderNow();
      }
    }
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    clearModalConfirm(wm);
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'x' && focused) {
    if (focused.connection) return;
    const targetId = focused.id;
    const opKey = `prov:rm:${targetId}`;
    if (isModalInFlight(wm, opKey)) return;
    if (focused.program && !focused.program.status.canSignOut) {
      void signOutOfProgramAccount(tui, actions, wm, focused);
      return;
    }
    if (!focused.subscriptionProvider && focused.localOnly) {
      wm.statusNotice = `${focused.displayName} runs on this computer and has no key`;
      actions.renderNow();
      return;
    }
    if (!checkOrArmModalConfirm(tui, wm, opKey)) {
      wm.statusNotice = focused.program
        ? `Press Ctrl+X again within 5s to sign out of ${focused.program.status.name}. Running conversations of this account stop. Their history stays.`
        : focused.subscriptionProvider
          ? `Press Ctrl+X again within 5s to sign out of ${focused.displayName}`
          : `Press Ctrl+X again within 5s to remove the key for ${focused.displayName}`;
      actions.renderNow();
      return;
    }
    if (focused.program) {
      setModalInFlight(wm, opKey, true);
      void signOutOfProgramAccount(tui, actions, wm, focused).finally(() => setModalInFlight(wm, opKey, false));
      return;
    }
    const hostGen = tui.hostGen;
    const ticket = ++tui.modelCatalogLoadSeq;
    wm.loadTicket = ticket;
    setModalInFlight(wm, opKey, true);
    if (focused.subscriptionProvider) {
      void tui.client.call<{ inEnvironment?: string } | null>('auth.subscription.logout', { provider: focused.subscriptionProvider })
        .then(async (res) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const updated = await actions.loadProvidersForModal();
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
          wm.providers = updated;
          reconcileProviderSelection(wm, currentFocusedId ?? targetId);
          wm.refreshing = false;
          wm.statusNotice = res?.inEnvironment
            ? deletedKeyNote(res.inEnvironment, { deleted: false, inEnvironment: true })
            : doneNotice(`Signed out of ${focused.displayName}`);
          actions.renderNow();
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            wm.refreshing = false;
            wm.statusNotice = failure(err, 'You could not be signed out');
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    } else {
      const keyName = focused.apiKeyEnv ?? `${focused.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
      const keysToDelete = [
        keyName,
        ...(focused.altApiKeyEnv && focused.altApiKeyEnv !== keyName ? [focused.altApiKeyEnv] : []),
      ];
      void Promise.all(
        keysToDelete.map(async (k) => {
          const res = await tui.client.call<Partial<DeletedKey> | null>('secrets.delete', { key: k });
          return { key: k, deleted: Boolean(res?.deleted), inEnvironment: Boolean(res?.inEnvironment) };
        }),
      )
        .then(async (results) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const updated = await actions.loadProvidersForModal();
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
          wm.providers = updated;
          reconcileProviderSelection(wm, currentFocusedId ?? targetId);
          wm.refreshing = false;
          const removedKeys = results.filter((r) => r.deleted).map((r) => r.key);
          const inEnvironment = results.filter((r) => r.inEnvironment).map((r) => deletedKeyNote(r.key, r)).join(' ');
          wm.statusNotice = removedKeys.length > 0
            ? doneNotice([`Removed ${removedKeys.join(', ')}`, inEnvironment].filter(Boolean).join('. '))
            : inEnvironment || `No key is stored for ${focused.displayName}`;
          actions.renderNow();
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            wm.refreshing = false;
            wm.statusNotice = failure(err, 'The key could not be removed');
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
    return;
  }
  if (ev.ctrl && ev.name === 'e' && focused?.program?.status.email) {
    wm.showsEmail = !wm.showsEmail;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 's' && focused) {
    useProgramServersAgain(tui, actions, wm, focused);
    return;
  }
  if (ev.ctrl && ev.name === 'o') {
    clearModalConfirm(wm);
    void actions.openWorkspaceModal('model', provider ? { initialQuery: provider.id } : undefined).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
    });
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    clearModalConfirm(wm);
    const hostGen = tui.hostGen;
    const focusedId = provider?.id;
    const ticket = ++tui.modelCatalogLoadSeq;
    wm.loadTicket = ticket;
    wm.refreshing = true;
    wm.statusNotice = provider ? `⟳ Loading the models of ${provider.displayName}…` : '⟳ Loading the models…';
    actions.renderNow();
    void tui.client.call<RpcModelCatalogResponse>('models.refresh', {
      force: true,
      ...(provider ? { providerId: provider.id } : {}),
    })
      .then(async (answer) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const updated = await actions.loadProvidersForModal();
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
          const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
          wm.providers = updated;
          reconcileProviderSelection(wm, currentFocusedId ?? focusedId);
          wm.refreshing = false;
          const notice = provider && listNotices(answer)[provider.id.toLowerCase()];
          const without = provider ? [] : providersWithoutList(answer).map((id) => updated.find((p) => p.id === id)?.displayName ?? id);
          wm.statusNotice = notice
            ? failedNotice(notice)
            : doneNotice(provider
                ? `Loaded the models of ${provider.displayName}`
                : without.length > 0 ? `Loaded the models. No list came from ${without.join(', ')}` : 'Loaded the models of all providers');
          actions.renderNow();
        }
      })
      .catch((err: unknown) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
          wm.refreshing = false;
          wm.statusNotice = failure(whyNotLoaded(err), 'The models could not be loaded');
          actions.renderNow();
        }
      });
    return;
  }
  if (ev.name === 'tab') {
    clearModalConfirm(wm);
    const order: readonly ProviderFilterTab[] = ['all', 'subscriptions', 'configured', 'unconfigured'];
    const delta = ev.shift ? order.length - 1 : 1;
    wm.filter = order[(order.indexOf(wm.filter) + delta) % order.length]!;
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    clearModalConfirm(wm);
    if (!focused) return;
    if (focused.connection) {
      openConnection(tui, actions, wm, focused.connection);
    } else if (focused.program) {
      signInToProgram(tui, actions, wm, focused);
    } else if (focused.subscriptionProvider) {
      actions.startSubscriptionAuthFlow(wm, focused.subscriptionProvider);
    } else if (focused.localOnly) {
      void actions.openWorkspaceModal('model', { initialQuery: focused.id }).catch((err) => {
        if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
      });
    } else {
      // Invalidate any in-flight OAuth start/poll and any concurrent openWorkspaceModal RPC before
      // entering masked `set-key` mode so stale callbacks can never flip `wm.mode` or swap modals mid-keystroke.
      tui.modalGen += 1;
      actions.cancelSubscriptionAuth(true);
      wm.mode = 'set-key';
      wm.keyDraft = '';
      wm.setKeyTarget = {
        id: focused.id,
        displayName: focused.displayName,
        apiKeyEnv: focused.apiKeyEnv,
      };
      wm.statusNotice = undefined;
      actions.renderNow();
    }
  } else if (ev.name === 'backspace') {
    clearModalConfirm(wm);
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    clearModalConfirm(wm);
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

export function handleDriversModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'drivers' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, wm.drivers.length - 1), wm.selectedIndex + listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    const picked = wm.drivers[wm.selectedIndex];
    if (!picked) return;
    if (tui.deps.sshActive && picked.id !== 'native') {
      wm.statusNotice = failedNotice(PROGRAM_OVER_SSH);
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    actions.closeModal(null);
    void tui.client.call('session.update', { sessionId: targetSessionId, driverId: picked.id as DriverId })
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(`This chat now uses ${picked.displayName}`);
        void keepOrSay(tui.client, 'drivers.default', picked.id).then((notKept) => {
          if (notKept && !tui.closed) actions.setTransientStatus(notKept);
        });
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(whyNotDone(`This chat could not be switched to ${picked.displayName}`, err));
      });
  } else if (!ev.ctrl && !ev.alt) {
    const driver = wm.drivers[wm.selectedIndex];
    if (ev.char === 'a' && driver && driver.id !== 'native') {
      void actions.openWorkspaceModal('program-accounts', { initialQuery: driver.id });
      return;
    }
    if (ev.char === 'o' && driver && keepsConversations(driver)) {
      void actions.openWorkspaceModal('import', { initialTab: driver.id === 'acp' ? undefined : driver.id });
      return;
    }
    const setup = driver?.setup;
    const change = setup && driverSetupKeys(setup).find(({ key }) => key === ev.char);
    if (!change) return;
    wm.statusNotice = undefined;
    changeProgram(tui, actions, wm, change.action, setup.driverId);
  }
  return;
}

export function handlePermissionsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'permissions' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.addingNeverRun) {
    if (ev.name === 'return') {
      const pattern = wm.neverRunDraft.trim();
      wm.addingNeverRun = false;
      wm.neverRunDraft = '';
      if (pattern) {
        const hostGen = tui.hostGen;
        void tui.client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.add', { pattern })
          .then(({ patterns }) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.neverRun = patterns;
              wm.problems['never-run'] = undefined;
              wm.statusNotice = doneNotice(`"${pattern}" never runs from now on`);
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = failure(err, 'It could not be saved');
              actions.renderNow();
            }
          });
      } else {
        actions.renderNow();
      }
      return;
    }
    if (ev.name === 'backspace') {
      wm.neverRunDraft = deleteLastCodePoint(wm.neverRunDraft);
      actions.renderNow();
      return;
    }
    if (ev.ctrl && ev.name === 'u') {
      wm.neverRunDraft = '';
      actions.renderNow();
      return;
    }
    if (ev.char && !ev.ctrl && !ev.alt) {
      wm.neverRunDraft += ev.char;
      actions.renderNow();
    }
    return;
  }
  const tabsOrder: readonly PermissionsTab[] = ['rules', 'never-run', 'exposure'];
  const listLen = wm.tab === 'rules' ? wm.rules.length : wm.tab === 'never-run' ? wm.neverRun.length : wm.exposures.length;
  if (ev.name === 'tab' || ev.name === 'left' || ev.name === 'right') {
    clearModalConfirm(wm);
    const delta = ev.name === 'left' || (ev.name === 'tab' && ev.shift) ? tabsOrder.length - 1 : 1;
    wm.tab = tabsOrder[(tabsOrder.indexOf(wm.tab) + delta) % tabsOrder.length]!;
    wm.selectedIndex = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, listLen - 1), wm.selectedIndex + listStep(ev));
    actions.renderNow();
  } else if (wm.tab === 'never-run' && ev.char === 'a') {
    clearModalConfirm(wm);
    wm.addingNeverRun = true;
    wm.neverRunDraft = '';
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (wm.tab === 'exposure' && ev.char === 'c') {
    const reqTab: PermissionsTab = wm.tab;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    const opKey = `perm:exposure:${targetSessionId}`;
    if (isModalInFlight(wm, opKey)) return;
    if (!checkOrArmModalConfirm(tui, wm, opKey)) {
      wm.statusNotice = 'Press c again within 5s to empty this list';
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    setModalInFlight(wm, opKey, true);
    void tui.client.call<{ cleared: boolean }>('exposure.clear', { sessionId: targetSessionId })
      .then((res) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          if (tui.activeSessionId === targetSessionId) {
            wm.exposures = [];
            wm.problems.exposure = undefined;
            if (wm.tab === reqTab) wm.selectedIndex = 0;
          }
          wm.statusNotice = res.cleared ? doneNotice('Emptied the list') : 'The list was empty already';
          actions.renderNow();
        }
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = failure(err, 'The list could not be emptied');
          actions.renderNow();
        }
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
  } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'rules') {
    const reqTab: PermissionsTab = wm.tab;
    const target = wm.rules[wm.selectedIndex];
    if (target) {
      const opKey = `perm:rule:${target.id}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(tui, wm, opKey)) {
        wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to remove the rule for ${target.toolName}`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      setModalInFlight(wm, opKey, true);
      void tui.client.call('permissions.rules.revoke', { id: target.id })
        .then(() => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.rules = wm.rules.filter((r) => r.id !== target.id);
            if (wm.tab === reqTab) {
              wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.rules.length - 1));
            }
            wm.statusNotice = doneNotice(`Removed the rule for ${target.toolName}`);
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = failure(err, 'The rule could not be removed');
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  } else if ((ev.char === 'd' || ev.name === 'delete') && wm.tab === 'never-run') {
    const reqTab: PermissionsTab = wm.tab;
    const target = wm.neverRun[wm.selectedIndex];
    if (target) {
      const opKey = `perm:neverRun:${target.id}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(tui, wm, opKey)) {
        wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to remove "${target.pattern}" from the commands that never run`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      setModalInFlight(wm, opKey, true);
      void tui.client.call('permissions.neverRun.remove', { id: target.id })
        .then(() => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.neverRun = wm.neverRun.filter((n) => n.id !== target.id);
            if (wm.tab === reqTab) {
              wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, wm.neverRun.length - 1));
            }
            wm.statusNotice = doneNotice(`Removed "${target.pattern}"`);
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = failure(err, 'It could not be removed');
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  }
  return;
}
