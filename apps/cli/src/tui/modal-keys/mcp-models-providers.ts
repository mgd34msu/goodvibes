import type { DriverId } from '@goodvibes/contracts';
import { mcpOAuthSecretKey } from '@goodvibes/tools-core';
import { setSessionModel } from '../../program-models.ts';
import { parseEditorCommand } from '../composer.ts';
import {
  driverSetupKeys,
  filterMcpServers,
  filterProviderModalEntries,
  keepsConversations,
  resolveModelWorkspaceView,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type NeverRunEntry,
  type PermissionsTab,
  type ProviderFilterTab,
} from '../modals.ts';
import { changeProgram } from '../program-setups.ts';
import { handleSignInKey, signInToProgram, signOutOfProgramAccount, useProgramServersAgain } from '../program-sign-in.ts';
import { copyToClipboard } from '../selection-clipboard.ts';
import { deleteLastCodePoint } from '../width.ts';
import { sessionFolder, type ActiveWorkspaceModal, type RpcModelCatalogResponse, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  mapRpcMcpServerEntry,
  mcpFormGenMap,
  mcpConfirmRemoveExpiresMap,
  DESTRUCTIVE_CONFIRM_MS,
  MCP_REDACTED_MARKER_RE,
  redactMcpTargetForDisplay,
  isModalInFlight,
  setModalInFlight,
  checkOrArmModalConfirm,
  clearModalConfirm,
  bumpMcpFormGen,
  reconcileProviderSelection,
} from './loaders.ts';

export function handleMcpModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'mcp' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const readSavedMcpScopes = async (): Promise<Record<string, 'project' | 'global'>> => {
    const res = await tui.client.call<{ value?: unknown }>('settings.get', { key: 'mcp.serverScopes' }).catch(() => null);
    const out: Record<string, 'project' | 'global'> = {};
    if (res?.value && typeof res.value === 'object' && !Array.isArray(res.value)) {
      for (const [k, v] of Object.entries(res.value as Record<string, unknown>)) {
        if (v === 'global' || v === 'project') out[k] = v;
      }
    }
    return out;
  };
  const persistMcpScope = async (
    serverId: string,
    scope: 'project' | 'global' | null,
    removedId?: string,
  ): Promise<void> => {
    const next = await readSavedMcpScopes();
    if (removedId && removedId !== serverId) delete next[removedId];
    if (scope === null) delete next[serverId];
    else next[serverId] = scope;
    await tui.client.call('settings.set', { key: 'mcp.serverScopes', value: next }).catch(() => {});
  };

  if (wm.confirmRemoveId) {
    const expiresAt = mcpConfirmRemoveExpiresMap.get(wm) ?? 0;
    if (expiresAt > 0 && Date.now() > expiresAt) {
      wm.confirmRemoveId = undefined;
      mcpConfirmRemoveExpiresMap.delete(wm);
      wm.statusNotice = 'MCP removal confirmation expired — press Ctrl+D to try again';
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
      setModalInFlight(wm, opKey, true);
      actions.renderNow();
      void tui.client.call('mcp.servers.remove', { id })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          await persistMcpScope(id, null);
          if (tui.closed || tui.hostGen !== hostGen) return;
          if (tui.activeWorkspaceModal === wm) {
            wm.servers = wm.servers.filter((s) => s.id !== id);
            const nextFiltered = filterMcpServers(wm.servers, wm.query);
            wm.selectedIndex = Math.max(
              0,
              Math.min(wm.selectedIndex, nextFiltered.length - 1),
            );
            wm.statusNotice = `Removed MCP server "${id}"`;
          }
          actions.setTransientStatus(`Removed MCP server "${id}"`);
          actions.renderNow();
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = `MCP remove failed: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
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
    if (ev.name === 'tab') {
      wm.formField = ((wm.formField + (ev.shift ? 3 : 1)) % 4) as 0 | 1 | 2 | 3;
      actions.renderNow();
    } else if (ev.name === 'up') {
      wm.formField = ((wm.formField + 3) % 4) as 0 | 1 | 2 | 3;
      actions.renderNow();
    } else if (ev.name === 'down') {
      wm.formField = ((wm.formField + 1) % 4) as 0 | 1 | 2 | 3;
      actions.renderNow();
    } else if ((ev.char === ' ' || ev.name === 'left' || ev.name === 'right') && (wm.formField === 1 || wm.formField === 2)) {
      if (wm.formField === 1) {
        wm.form.scope = wm.form.scope === 'project' ? 'global' : 'project';
      } else {
        const transports: ReadonlyArray<'stdio' | 'http' | 'sse'> = ['stdio', 'http', 'sse'];
        const idx = transports.indexOf(wm.form.transport);
        const delta = ev.name === 'left' ? transports.length - 1 : 1;
        wm.form.transport = transports[(idx + delta) % transports.length]!;
      }
      actions.renderNow();
    } else if (ev.name === 'return') {
      if (tui.deps.sshActive) {
        const msg = 'Local MCP servers cannot be added or modified while --ssh remote-only isolation is active.';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
        return;
      }
      if (isModalInFlight(wm, 'mcp:save')) return;
      const id = wm.form.name.trim();
      const target = wm.form.target.trim();
      const scope = wm.form.scope;
      const transport = wm.form.transport;
      const editingId = wm.editingId;
      if (id && target) {
        if (MCP_REDACTED_MARKER_RE.test(target)) {
          const msg = 'Target contains redacted display text — enter the full command/URL before saving';
          wm.statusNotice = msg;
          actions.setTransientStatus(msg);
          actions.renderNow();
          return;
        }
        const hostGen = tui.hostGen;
        const submitGen = mcpFormGenMap.get(wm) ?? 0;
        setModalInFlight(wm, 'mcp:save', true);
        wm.statusNotice = editingId ? `Saving MCP server "${id}"…` : `Connecting MCP server "${id}"…`;
        const rpcPayload = transport === 'stdio'
          ? {
              id,
              transport: 'stdio' as const,
              command: parseEditorCommand(target),
              ...(scope === 'project' ? { cwd: sessionFolder(tui) } : {}),
            }
          : { id, transport, url: target };
        const saveFlow = async (): Promise<void> => {
          if (editingId === id) {
            // Atomic in-place upsert: preserves existing secrets and never disconnects before replacement connects
            await tui.client.call('mcp.servers.add', { ...rpcPayload, replace: true });
          } else if (editingId && editingId !== id) {
            // Fail closed if vault secret inspection fails so we never orphan/delete stored credentials on rename.
            const secretsRes = await tui.client
              .call<{ secrets?: Array<{ key: string }> }>('secrets.list', {});
            if (!Array.isArray(secretsRes?.secrets)) {
              throw new Error(
                `Cannot verify vault credentials for "${editingId}" before renaming; refusing destructive rename`,
              );
            }
            const expectedOAuthKey = mcpOAuthSecretKey(editingId);
            const legacyOAuthKey = `GOODVIBES_MCP_OAUTH_${editingId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
            const hasOldSecrets = secretsRes.secrets.some(
              (s) =>
                s.key === `mcp.${editingId}.headers`
                || s.key === `mcp.${editingId}.env`
                || s.key === expectedOAuthKey
                || s.key === legacyOAuthKey,
            );
            if (hasOldSecrets) {
              throw new Error(
                `Cannot rename "${editingId}" in place while vault credentials are stored; add "${id}" separately and migrate credentials first`,
              );
            }
            // Rename: add new entry FIRST and only remove old entry after replacement succeeds
            await tui.client.call('mcp.servers.add', rpcPayload);
            await tui.client.call('mcp.servers.remove', { id: editingId }).catch(() => {});
          } else {
            await tui.client.call('mcp.servers.add', rpcPayload);
          }
          await persistMcpScope(id, scope, editingId);
        };
        void saveFlow()
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const [listedRes, savedScopes] = await Promise.all([
              tui.client.call<{
                servers?: Array<{
                  id: string;
                  scope?: string;
                  transport?: string;
                  toolCount?: number;
                  status?: string;
                  target?: string;
                  oauthConnected?: boolean;
                  lastError?: string;
                  lastAttemptAt?: number;
                  nextRetryAt?: number;
                  attemptCount?: number;
                }>;
              }>('mcp.servers.list', {}).catch(() => null),
              readSavedMcpScopes(),
            ]);
            if (tui.closed || tui.hostGen !== hostGen) return;
            const msg = `${editingId ? 'Updated' : 'Connected & saved'} MCP server "${id}" (${scope})`;
            if (tui.activeWorkspaceModal === wm) {
              if (Array.isArray(listedRes?.servers)) {
                wm.servers = listedRes.servers.map((srv) => mapRpcMcpServerEntry(srv, savedScopes));
              } else {
                wm.servers = [
                  ...wm.servers.filter((s) => s.id !== id && s.id !== editingId),
                  {
                    id,
                    scope,
                    transport,
                    status: 'connected',
                    toolCount: 0,
                    target: redactMcpTargetForDisplay(transport, target),
                  },
                ];
              }
              const nextFiltered = filterMcpServers(wm.servers, wm.query);
              wm.selectedIndex = Math.max(
                0,
                Math.min(wm.selectedIndex, nextFiltered.length - 1),
              );
              if ((mcpFormGenMap.get(wm) ?? 0) === submitGen) {
                wm.mode = 'browse';
                wm.editingId = undefined;
              }
              wm.statusNotice = msg;
            }
            actions.setTransientStatus(msg);
            actions.renderNow();
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const msg = `MCP save failed: ${err instanceof Error ? err.message : String(err)}`;
            if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
            actions.setTransientStatus(msg);
            actions.renderNow();
          })
          .finally(() => {
            setModalInFlight(wm, 'mcp:save', false);
          });
      } else {
        const msg = 'MCP server requires both Name and Command/URL';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
      }
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      if (wm.formField === 0) wm.form.name = deleteLastCodePoint(wm.form.name);
      else if (wm.formField === 3) wm.form.target = deleteLastCodePoint(wm.form.target);
      if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      if (wm.formField === 0) wm.form.name += ev.char;
      else if (wm.formField === 3) wm.form.target += ev.char;
      if (!isModalInFlight(wm, 'mcp:save')) wm.statusNotice = undefined;
      actions.renderNow();
    }
    return;
  }
  const filtered = filterMcpServers(wm.servers, wm.query);
  if (ev.ctrl && ev.name === 'u') {
    clearModalConfirm(wm);
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (ev.name === 'return') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const msg = 'Local MCP servers cannot be reconnected while --ssh remote-only isolation is active.';
      wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
      return;
    }
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (!cur) return;
    const opKey = `mcp:reconnect:${cur.id}`;
    if (isModalInFlight(wm, opKey)) return;
    const hostGen = tui.hostGen;
    const ticket = ++tui.mcpLoadSeq;
    setModalInFlight(wm, opKey, true);
    wm.statusNotice = `Reconnecting MCP server "${cur.id}"…`;
    actions.renderNow();
    void tui.client.call<{ id: string; toolNames?: readonly string[] }>('mcp.servers.reconnect', { id: cur.id })
      .then(async (res) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const [mcpRes, savedScopes] = await Promise.all([
          tui.client.call<{
            servers: Array<{
              id: string;
              scope?: string;
              transport?: string;
              toolCount?: number;
              status?: string;
              target?: string;
              oauthConnected?: boolean;
              lastError?: string;
              lastAttemptAt?: number;
              nextRetryAt?: number;
              attemptCount?: number;
            }>;
          }>('mcp.servers.list', {}).catch(() => ({ servers: [] })),
          readSavedMcpScopes(),
        ]);
        if (tui.closed || tui.hostGen !== hostGen) return;
        const count = Array.isArray(res?.toolNames) ? res.toolNames.length : 0;
        const msg = `Reconnected MCP server "${cur.id}" (${count} tool${count === 1 ? '' : 's'})`;
        if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
          wm.servers = (mcpRes.servers ?? []).map((s) => mapRpcMcpServerEntry(s, savedScopes));
          const nextFiltered = filterMcpServers(wm.servers, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = msg;
        }
        actions.setTransientStatus(msg);
        actions.renderNow();
      })
      .catch(async (err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const [mcpRes, savedScopes] = await Promise.all([
          tui.client.call<{
            servers: Array<{
              id: string;
              scope?: string;
              transport?: string;
              toolCount?: number;
              status?: string;
              target?: string;
              oauthConnected?: boolean;
              lastError?: string;
              lastAttemptAt?: number;
              nextRetryAt?: number;
              attemptCount?: number;
            }>;
          }>('mcp.servers.list', {}).catch(() => null),
          readSavedMcpScopes(),
        ]);
        if (tui.closed || tui.hostGen !== hostGen) return;
        const msg = `MCP reconnect failed: ${err instanceof Error ? err.message : String(err)}`;
        if (tui.activeWorkspaceModal === wm) {
          if (Array.isArray(mcpRes?.servers) && tui.mcpLoadSeq === ticket) {
            wm.servers = mcpRes.servers.map((s) => mapRpcMcpServerEntry(s, savedScopes));
          }
          wm.statusNotice = msg;
        }
        actions.setTransientStatus(msg);
        actions.renderNow();
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
  } else if (ev.ctrl && ev.name === 'n') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const msg = 'Local MCP servers cannot be added while --ssh remote-only isolation is active.';
      wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
      return;
    }
    bumpMcpFormGen(wm);
    wm.mode = 'form';
    wm.editingId = undefined;
    wm.form = { name: '', scope: 'project', transport: 'stdio', target: '' };
    wm.formField = 0;
    actions.renderNow();
  } else if (ev.ctrl && ev.name === 'e') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const msg = 'Local MCP servers cannot be edited while --ssh remote-only isolation is active.';
      wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
      return;
    }
    const cur = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (cur) {
      bumpMcpFormGen(wm);
      wm.mode = 'form';
      wm.editingId = cur.id;
      wm.form = { name: cur.id, scope: cur.scope, transport: cur.transport, target: cur.target };
      wm.formField = 0;
      if (MCP_REDACTED_MARKER_RE.test(cur.target)) {
        wm.statusNotice = 'Target is redacted for display — re-enter full command/URL before saving';
      }
      actions.renderNow();
    }
  } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
    clearModalConfirm(wm);
    if (wm.query.length > 0 && ev.name === 'delete') {
      wm.statusNotice = 'Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D to remove';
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
      const msg = 'Importing local .mcp.json servers is disabled while --ssh remote-only isolation is active.';
      wm.statusNotice = msg;
      actions.setTransientStatus(msg);
      actions.renderNow();
      return;
    }
    if (isModalInFlight(wm, 'mcp:import')) return;
    if (!checkOrArmModalConfirm(wm, 'mcp:import')) {
      wm.statusNotice = 'Press Ctrl+O again within 5s to confirm importing & spawning MCP servers from .mcp.json (Esc to cancel)';
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const ticket = ++tui.mcpLoadSeq;
    setModalInFlight(wm, 'mcp:import', true);
    wm.statusNotice = 'Importing MCP servers from .mcp.json…';
    actions.renderNow();
    void tui.client.call<{ imported?: string[]; warnings?: string[] }>('mcp.servers.importProjectConfig', { workspaceRoot: sessionFolder(tui) })
      .then(async (imp) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const [mcpRes, savedScopes] = await Promise.all([
          tui.client.call<{
            servers: Array<{
              id: string;
              scope?: string;
              transport?: string;
              toolCount?: number;
              status?: string;
              target?: string;
              oauthConnected?: boolean;
              lastError?: string;
              lastAttemptAt?: number;
              nextRetryAt?: number;
              attemptCount?: number;
            }>;
          }>('mcp.servers.list', {}).catch(() => ({ servers: [] })),
          readSavedMcpScopes(),
        ]);
        if (tui.closed || tui.hostGen !== hostGen) return;
        const count = imp?.imported?.length ?? 0;
        const warn = imp?.warnings?.[0];
        const msg = count > 0
          ? `Imported ${count} MCP server${count === 1 ? '' : 's'} from .mcp.json`
          : (warn ?? 'No servers imported from .mcp.json');
        if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
          wm.servers = (mcpRes.servers ?? []).map((s) => mapRpcMcpServerEntry(s, savedScopes));
          const nextFiltered = filterMcpServers(wm.servers, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = msg;
        }
        actions.setTransientStatus(msg);
        actions.renderNow();
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const msg = `MCP import failed: ${err instanceof Error ? err.message : String(err)}`;
        if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
      })
      .finally(() => {
        setModalInFlight(wm, 'mcp:import', false);
      });
  } else if (ev.ctrl && ev.name === 'r') {
    clearModalConfirm(wm);
    const hostGen = tui.hostGen;
    const ticket = ++tui.mcpLoadSeq;
    void Promise.all([
      tui.client.call<{
        servers: Array<{
          id: string;
          scope?: string;
          transport?: string;
          toolCount?: number;
          status?: string;
          target?: string;
          oauthConnected?: boolean;
          lastError?: string;
          lastAttemptAt?: number;
          nextRetryAt?: number;
          attemptCount?: number;
        }>;
      }>('mcp.servers.list', {}),
      readSavedMcpScopes(),
    ])
      .then(([mcpRes, savedScopes]) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const msg = `Reloaded MCP runtime (${(mcpRes.servers ?? []).length} servers)`;
        if (tui.activeWorkspaceModal === wm && tui.mcpLoadSeq === ticket) {
          wm.servers = (mcpRes.servers ?? []).map((s) => mapRpcMcpServerEntry(s, savedScopes));
          const nextFiltered = filterMcpServers(wm.servers, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = msg;
        }
        actions.setTransientStatus(msg);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const msg = `MCP reload failed: ${err instanceof Error ? err.message : String(err)}`;
        if (tui.activeWorkspaceModal === wm) wm.statusNotice = msg;
        actions.setTransientStatus(msg);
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
      if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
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
        actions.setTransientStatus(`Model set to "${chosen.model.id}"`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`);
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
        wm.statusNotice = `Saving ${keyName} & refreshing models…`;
        wm.refreshing = true;
        actions.renderNow();
        void tui.client.call('secrets.set', { key: keyName, value: val })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            await tui.client.call('models.refresh', { force: true, providerId: targetProv.id }).catch(() => {});
            if (tui.closed || tui.hostGen !== hostGen) return;
            const updated = await actions.loadProvidersForModal();
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
              wm.providers = updated;
              reconcileProviderSelection(wm, currentFocusedId ?? targetProv.id);
              wm.refreshing = false;
              wm.statusNotice = `✓ Saved ${keyName} and refreshed ${targetProv.displayName}`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
              wm.refreshing = false;
              wm.statusNotice = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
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
          .then(() => {
            if (tui.activeWorkspaceModal === wm) {
              wm.statusNotice = oi.kind === 'device-code' ? `✓ Copied code "${toCopy}"` : '✓ Copied sign-in URL to clipboard';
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
        wm.statusNotice = 'Completing OAuth sign-in…';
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
                wm.statusNotice = res.message ?? `Code submitted for ${oi.provider}; waiting for sign-in confirmation…`;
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
                wm.statusNotice = `Sign-in failed: ${res.message ?? `unexpected status "${res.status}"`}`;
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
              wm.statusNotice = res.message ?? `✓ Signed in to ${oi.provider}`;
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
              wm.statusNotice = `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`;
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
    const targetId = focused.id;
    const opKey = `prov:rm:${targetId}`;
    if (isModalInFlight(wm, opKey)) return;
    if (focused.program && !focused.program.status.canSignOut) {
      void signOutOfProgramAccount(tui, actions, wm, focused);
      return;
    }
    if (!focused.subscriptionProvider && focused.localOnly) {
      wm.statusNotice = `${focused.displayName} is a local provider (no stored API key to remove)`;
      actions.renderNow();
      return;
    }
    if (!checkOrArmModalConfirm(wm, opKey)) {
      wm.statusNotice = focused.program
        ? `Press Ctrl+X again within 5s to sign out of ${focused.program.status.name}. Running conversations of this account stop. Their history stays.`
        : `Press Ctrl+X again within 5s to confirm removing credentials for ${focused.displayName} (Esc to cancel)`;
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
      void tui.client.call('auth.subscription.logout', { provider: focused.subscriptionProvider })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const updated = await actions.loadProvidersForModal();
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
          const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
          wm.providers = updated;
          reconcileProviderSelection(wm, currentFocusedId ?? targetId);
          wm.refreshing = false;
          wm.statusNotice = `Signed out of ${focused.displayName}`;
          actions.renderNow();
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            wm.refreshing = false;
            wm.statusNotice = `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`;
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
          const res = await tui.client.call<{ deleted?: boolean } | null>('secrets.delete', { key: k });
          return { key: k, deleted: Boolean(res?.deleted) };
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
          wm.statusNotice = `Removed ${(removedKeys.length > 0 ? removedKeys : keysToDelete).join(', ')}`;
          actions.renderNow();
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
            wm.refreshing = false;
            wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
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
    void actions.openWorkspaceModal('model', focused ? { initialQuery: focused.id } : undefined).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    clearModalConfirm(wm);
    const hostGen = tui.hostGen;
    const focusedId = focused?.id;
    const ticket = ++tui.modelCatalogLoadSeq;
    wm.loadTicket = ticket;
    wm.refreshing = true;
    wm.statusNotice = focused ? `⟳ Refreshing live models for ${focused.displayName}…` : '⟳ Refreshing live models…';
    actions.renderNow();
    void tui.client.call<RpcModelCatalogResponse>('models.refresh', {
      force: true,
      ...(focused ? { providerId: focused.id } : {}),
    })
      .then(async () => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || wm.loadTicket !== ticket) return;
        const updated = await actions.loadProvidersForModal();
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
          const currentFocusedId = filterProviderModalEntries(wm.providers, wm.query, wm.filter)[wm.selectedIndex]?.id;
          wm.providers = updated;
          reconcileProviderSelection(wm, currentFocusedId ?? focusedId);
          wm.refreshing = false;
          wm.statusNotice = focused ? `✓ Refreshed ${focused.displayName}` : '✓ Refreshed all configured providers';
          actions.renderNow();
        }
      })
      .catch(() => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.loadTicket === ticket) {
          wm.refreshing = false;
          wm.statusNotice = 'Refresh unavailable — using cached catalog';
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
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    clearModalConfirm(wm);
    if (!focused) return;
    if (focused.program) {
      signInToProgram(tui, actions, wm, focused);
    } else if (focused.subscriptionProvider) {
      actions.startSubscriptionAuthFlow(wm, focused.subscriptionProvider);
    } else if (focused.localOnly) {
      void actions.openWorkspaceModal('model', { initialQuery: focused.id }).catch((err) => {
        if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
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
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, wm.drivers.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    const picked = wm.drivers[wm.selectedIndex];
    if (!picked) return;
    if (picked.e2eTestingPaused) {
      wm.statusNotice = `${picked.displayName} driver is currently paused.`;
      actions.renderNow();
      return;
    }
    if (tui.deps.sshActive && picked.id !== 'native') {
      wm.statusNotice = 'Only the "native" driver is allowed while --ssh is active (external harnesses run locally).';
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const targetSessionId = wm.sessionId ?? tui.activeSessionId;
    actions.closeModal(null);
    void tui.client.call('session.update', { sessionId: targetSessionId, driverId: picked.id as DriverId })
      .then(() => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        void tui.client.call('settings.set', { key: 'drivers.default', value: picked.id }).catch(() => {});
        actions.setTransientStatus(`Session harness switched to "${picked.displayName}"`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(`Driver switch error: ${err instanceof Error ? err.message : String(err)}`);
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
        void tui.client.call('permissions.neverRun.add', { pattern })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const nr = await tui.client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).catch(() => ({ patterns: wm.neverRun }));
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.neverRun = nr.patterns ?? [];
              wm.statusNotice = `Added hard-deny pattern "${pattern}"`;
              actions.renderNow();
            }
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
              wm.statusNotice = `Add failed: ${err instanceof Error ? err.message : String(err)}`;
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
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, listLen - 1), wm.selectedIndex + step);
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
    if (!checkOrArmModalConfirm(wm, opKey)) {
      wm.statusNotice = 'Press c again within 5s to confirm clearing session untrusted-content exposure (Esc to cancel)';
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
            if (wm.tab === reqTab) wm.selectedIndex = 0;
          }
          wm.statusNotice = res.cleared ? 'Cleared untrusted external-content exposure.' : 'No active exposure to clear.';
          actions.renderNow();
        }
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = `Clear failed: ${err instanceof Error ? err.message : String(err)}`;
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
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to confirm revoking rule for "${target.toolName}" (Esc to cancel)`;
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
            wm.statusNotice = `Revoked rule for "${target.toolName}"`;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Revoke failed: ${err instanceof Error ? err.message : String(err)}`;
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
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'd'} again within 5s to confirm removing hard-deny pattern "${target.pattern}" (Esc to cancel)`;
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
            wm.statusNotice = `Removed pattern "${target.pattern}"`;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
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
