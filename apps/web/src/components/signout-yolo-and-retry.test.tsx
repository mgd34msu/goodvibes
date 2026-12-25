import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { MessageRecord, PermissionMode, SessionRecord } from '@goodvibes/contracts';
import { SignedOutGate } from '../app/SignedOutGate.tsx';
import {
  buildAppPaletteActions,
  executeAppSlashCommand,
} from '../app/commands-and-palette.ts';
import { performSignOutReset } from '../App.tsx';
import {
  dispatchPermissionModeChange,
  evaluatePermissionModeChange,
} from '../lib/permission-mode-guard.ts';
import {
  FAILURES_STORAGE_KEY,
  clearPersistedTurnFailures,
  loadPersistedTurnFailures,
  prepareFailedAssistantDisplay,
  reconcileTurnFailures,
  savePersistedTurnFailures,
} from '../lib/turn-failure.ts';
import { resolveTabDeepLink, type TabDeepLinkRequest } from '../lib/work-deeplink.ts';
import { ChatView, retryFailedTurn } from './ChatView.tsx';
import { PlacesView, type PlacesTab } from './PlacesView.tsx';
import { SettingsModal } from './SettingsModal.tsx';
import { WorkView } from './WorkView.tsx';

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

const origWindow = (globalThis as { window?: unknown }).window;

function installMockWindow(sessionStorage = new MemoryStorage(), localStorage = new MemoryStorage()): {
  readonly sessionStorage: MemoryStorage;
  readonly localStorage: MemoryStorage;
} {
  (globalThis as { window?: unknown }).window = {
    sessionStorage,
    localStorage,
    location: {
      protocol: 'http:',
      host: '127.0.0.1:4878',
      origin: 'http://127.0.0.1:4878',
      hash: '#/chat',
      pathname: '/',
      search: '',
    },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { sessionStorage, localStorage };
}

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

const noop = (): void => {};

function mkSession(id: string, title = 'Private Chat'): SessionRecord {
  return {
    id,
    projectId: 'proj_1',
    title,
    driverId: 'native',
    status: 'idle',
    activeTurnId: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

function mkMsg(overrides: Partial<MessageRecord> & Pick<MessageRecord, 'id' | 'sessionId' | 'role' | 'content'>): MessageRecord {
  return {
    deliveryState: 'sent',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('#1: Full UI/state wipe on Sign Out & reconnect', () => {
  test('performSignOutReset detaches client before logout, wipes UI state & gv_last_failure_by_session, and prevents disconnect re-hydration', async () => {
    const { sessionStorage } = installMockWindow();
    sessionStorage.setItem('gv_ws_token', 'local-session-placeholder');
    sessionStorage.setItem(FAILURES_STORAGE_KEY, JSON.stringify({ sess_private: '503 Upstream failed' }));

    let uiState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      projects: [{ id: 'proj_1', name: 'SecretRepo', path: '/tmp/secret', createdAt: 1, updatedAt: 1 }],
      sessions: [mkSession('sess_private', 'Confidential Transcript')],
      messagesBySession: {
        sess_private: [mkMsg({ id: 'm1', sessionId: 'sess_private', role: 'user', content: 'Private prompt' })],
      },
    };
    let activeSessionId: string | undefined = 'sess_private';
    let selectedProjectId = 'proj_1';
    let inspectorOpen = true;
    let artifactsOpen = true;
    let signedOut = false;
    let logoutNotified = false;

    const listeners = new Set<(next: ClientRuntimeState) => void>();
    const unsub = (): void => {
      listeners.clear();
    };
    let activeClient: GoodVibesClient | null = {
      async logout(): Promise<void> {
        // Simulate GoodVibesClient.disconnect() emitting stale state with connection: 'disconnected'
        for (const fn of listeners) {
          fn({ ...uiState, sessions: [mkSession('sess_private', 'Leaked After Disconnect')], connection: 'disconnected' });
        }
      },
    } as unknown as GoodVibesClient;
    listeners.add((next) => {
      uiState = next;
    });

    performSignOutReset({
      detachClient: () => {
        unsub();
        const prev = activeClient;
        activeClient = null;
        return prev;
      },
      resetUiState: () => {
        signedOut = true;
        inspectorOpen = false;
        artifactsOpen = false;
        activeSessionId = undefined;
        selectedProjectId = 'all';
        uiState = createInitialClientState();
      },
      onLogoutDone: () => {
        logoutNotified = true;
      },
    });

    // Flush microtasks from prevClient.logout()
    await Promise.resolve();
    await Promise.resolve();

    expect(signedOut).toBe(true);
    expect(activeClient).toBeNull();
    expect(activeSessionId).toBeUndefined();
    expect(selectedProjectId).toBe('all');
    expect(inspectorOpen).toBe(false);
    expect(artifactsOpen).toBe(false);
    expect(uiState.sessions).toEqual([]);
    expect(uiState.projects).toEqual([]);
    expect(uiState.messagesBySession).toEqual({});
    expect(uiState.connection).toBe('disconnected');
    expect(sessionStorage.getItem('gv_ws_token')).toBeNull();
    expect(sessionStorage.getItem(FAILURES_STORAGE_KEY)).toBeNull();
    expect(loadPersistedTurnFailures()).toEqual({});
    expect(logoutNotified).toBe(true);
  });

  test('SignedOutGate renders ConnectionGate cleanly without any signed-in sidebar, chat, or inspector shell', () => {
    installMockWindow();
    const html = renderToStaticMarkup(
      <SignedOutGate
        connection="disconnected"
        onDismissBlockedExternal={noop}
        onReconnect={noop}
      />,
    );
    expect(html).toContain('data-signed-out="true"');
    expect(html).toContain('Signed out of GoodVibes');
    expect(html).toContain('gv-conn-banner');
    expect(html).not.toContain('gv-sidebar');
    expect(html).not.toContain('gv-chat-root');
    expect(html).not.toContain('gv-inspector');
    expect(html).not.toContain('Recent Chats');
  });
});

describe('#2: Gate ALL 3 unguarded yolo permission-mode entry points behind ConfirmDialog', () => {
  test('/mode yolo slash command and Command Palette Switch Permission Mode -> yolo require confirmation before calling permissions.setMode', async () => {
    const rpcCalls: Array<{ readonly method: string; readonly params: unknown }> = [];
    const fakeClient = {
      call: async <TResult = unknown>(method: string, params?: unknown): Promise<TResult> => {
        rpcCalls.push({ method, params });
        return {} as TResult;
      },
    };

    const modeBox: { value: PermissionMode } = { value: 'jev-decides' };
    let confirmDialogOpen = false;
    let confirmOpens = 0;

    const applyPermissionMode = async (mode: PermissionMode): Promise<void> => {
      await fakeClient.call('permissions.setMode', { mode });
      modeBox.value = mode;
    };

    const requestPermissionModeChange = (mode: PermissionMode): void => {
      dispatchPermissionModeChange(mode, {
        currentMode: modeBox.value,
        onConfirmYolo: () => {
          confirmDialogOpen = true;
          confirmOpens += 1;
        },
        onApply: applyPermissionMode,
      });
    };

    // 1. Slash command `/mode yolo` MUST open confirmation and MUST NOT call RPC yet
    const handled = await executeAppSlashCommand('/mode yolo', {
      client: fakeClient,
      ensureSession: async () => undefined,
      setActiveSessionId: noop,
      handleNewChat: async () => {},
      navigate: noop,
      openInspector: noop,
      openSettingsTab: noop,
      requestAutonomyChange: noop,
      requestPermissionModeChange,
      notify: noop,
    });
    expect(handled).toBe(true);
    expect(confirmDialogOpen).toBe(true);
    expect(confirmOpens).toBe(1);
    expect(rpcCalls).toEqual([]);

    // Cancel confirmation -> still zero RPC calls
    confirmDialogOpen = false;
    expect(rpcCalls).toEqual([]);

    // 2. Command Palette `Switch Permission Mode -> yolo` MUST open confirmation and MUST NOT call RPC yet
    const actions = buildAppPaletteActions({
      forkCurrentSession: noop,
      handleNewChat: noop,
      toggleInspector: noop,
      openArtifacts: noop,
      requestAutonomyChange: noop,
      requestPermissionModeChange,
      setTheme: noop,
      navigate: noop,
      openPhoneNode: noop,
      openInspector: noop,
      openSettingsTab: noop,
      openShortcuts: noop,
      notify: noop,
    });
    const yoloAction = actions.find((a) => a.id === 'mode-yolo');
    expect(yoloAction).toBeDefined();
    yoloAction!.run();
    expect(confirmDialogOpen).toBe(true);
    expect(confirmOpens).toBe(2);
    expect(rpcCalls).toEqual([]);

    // Non-yolo mode (`just-vibes`) applies immediately without opening confirmation
    const justVibesAction = actions.find((a) => a.id === 'mode-just-vibes');
    expect(justVibesAction).toBeDefined();
    justVibesAction!.run();
    await Promise.resolve();
    expect(rpcCalls).toEqual([{ method: 'permissions.setMode', params: { mode: 'just-vibes' } }]);
    expect(modeBox.value).toBe('just-vibes');

    // Confirming YOLO after prompt calls permissions.setMode({ mode: 'yolo' })
    await applyPermissionMode('yolo');
    expect(rpcCalls).toEqual([
      { method: 'permissions.setMode', params: { mode: 'just-vibes' } },
      { method: 'permissions.setMode', params: { mode: 'yolo' } },
    ]);
  });

  test('SettingsModal permissions <select> gates yolo behind ConfirmDialog and holds current permissionMode until confirmed', () => {
    installMockWindow();
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      permissionMode: 'jev-decides',
    };
    const html = renderToStaticMarkup(
      <SettingsModal
        open={true}
        initialSection="permissions"
        onClose={noop}
        client={null}
        state={state}
        activeCwd="."
        theme="dark"
        density="comfortable"
        reducedMotion={false}
        reasoningEffort="medium"
        onChangeTheme={noop}
        onChangeDensity={noop}
        onChangeReducedMotion={noop}
        onChangeReasoningEffort={noop}
        onNotify={noop}
      />,
    );
    expect(html).toContain('aria-label="Underlying Permission Mode"');
    expect(html).toContain('<option value="yolo">yolo</option>');

    // Verify shared SettingsModal guard rejects direct transition into yolo without confirmation
    expect(evaluatePermissionModeChange('yolo', 'jev-decides')).toBe('confirm-yolo');
    expect(evaluatePermissionModeChange('yolo', 'ask')).toBe('confirm-yolo');
    expect(evaluatePermissionModeChange('yolo', 'yolo')).toBe('apply');
    expect(evaluatePermissionModeChange('ask', 'jev-decides')).toBe('apply');

    let appliedModes: PermissionMode[] = [];
    let openedDialog = 0;
    dispatchPermissionModeChange('yolo', {
      currentMode: 'jev-decides',
      onConfirmYolo: () => {
        openedDialog += 1;
      },
      onApply: (mode) => {
        appliedModes.push(mode);
      },
    });
    expect(openedDialog).toBe(1);
    expect(appliedModes).toEqual([]);

    // Confirm SettingsModal.tsx wires the permission-mode <select> through dispatchPermissionModeChange & ConfirmDialog
    const settingsSrc = readFileSync(resolve(import.meta.dir, 'SettingsModal.tsx'), 'utf8');
    expect(settingsSrc).toContain('dispatchPermissionModeChange(nextMode');
    expect(settingsSrc).toContain('title="Enable YOLO! Permission Mode?"');
  });
});

describe('#3: Retain partial output/tools/thinking on mid-turn failure & reconcile stale TurnFailureRow', () => {
  test('ChatView suppresses pure error-only failed bubble, retains partial text/tools/thinking without duplicate error suffix', () => {
    installMockWindow();
    const session = mkSession('s_fail', 'Failure Cases');

    // Case A: Error-only failed trailing assistant bubble -> suppressed so TurnFailureRow is the single error card
    const errorOnlyState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
      messagesBySession: {
        s_fail: [
          mkMsg({ id: 'u1', sessionId: 's_fail', role: 'user', content: 'Run check' }),
          mkMsg({ id: 'a1', sessionId: 's_fail', role: 'assistant', content: 'Error: 401 Unauthorized', deliveryState: 'failed' }),
        ],
      },
    };
    const errorOnlyHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={errorOnlyState}
        activeSession={session}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 's_fail'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(errorOnlyHtml).not.toContain('gv-message assistant');
    expect(errorOnlyHtml).toContain('gv-turn-failure-row');
    expect(errorOnlyHtml).toContain('Authentication required');

    // Case B: Mid-turn failure with partial streamed text + duplicate `\n\n> **Error:** ...` suffix
    const partialTextState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
      messagesBySession: {
        s_fail: [
          mkMsg({ id: 'u1', sessionId: 's_fail', role: 'user', content: 'Analyze repo' }),
          mkMsg({
            id: 'a2',
            sessionId: 's_fail',
            role: 'assistant',
            content: 'I inspected src/index.ts and found two bugs.\n\n> **Error:** 429 rate limit exceeded',
            deliveryState: 'failed',
          }),
        ],
      },
    };
    const partialTextHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={partialTextState}
        activeSession={session}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 's_fail'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(partialTextHtml).toContain('gv-message assistant');
    expect(partialTextHtml).toContain('I inspected src/index.ts and found two bugs.');
    expect(partialTextHtml).not.toContain('<strong>Error:</strong> 429 rate limit exceeded');
    expect(partialTextHtml).toContain('gv-turn-failure-row');
    expect(partialTextHtml).toContain('Rate limit or quota reached');

    // Case C: Mid-turn failure with executed tool cards AND reasoning block (even when text is error-only)
    const toolsAndThinkingMsg = mkMsg({
      id: 'a3',
      sessionId: 's_fail',
      role: 'assistant',
      content: 'Error: ECONNREFUSED upstream',
      deliveryState: 'failed',
      tools: [
        {
          callId: 'tc_1',
          toolName: 'exec',
          label: 'Run bun test',
          status: 'done',
          startedAt: 1000,
          finishedAt: 1250,
        },
      ],
    });
    const toolsAndThinkingState: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [session],
      messagesBySession: {
        s_fail: [
          mkMsg({ id: 'u1', sessionId: 's_fail', role: 'user', content: 'Run tests' }),
          toolsAndThinkingMsg,
        ],
      },
      thinkingByMessage: {
        a3: 'Checking failing unit test output carefully.',
      },
    };
    const toolsHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={toolsAndThinkingState}
        activeSession={session}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 's_fail'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(toolsHtml).toContain('gv-message assistant');
    expect(toolsHtml).toContain('Run bun test');
    expect(toolsHtml).toContain('Reasoning (44 chars)');
    expect(toolsHtml).toContain('gv-turn-failure-row');
    expect(toolsHtml).toContain('Upstream connection failed');

    // Direct helper check for thinking-only message without tools
    const thinkingOnly = prepareFailedAssistantDisplay({
      message: mkMsg({ id: 'a4', sessionId: 's_fail', role: 'assistant', content: 'Error: timeout', deliveryState: 'failed' }),
      thinkingText: 'Step-by-step trace',
      liveFailure: 'timeout',
    });
    expect(thinkingOnly.suppressBubble).toBe(false);
    expect(thinkingOnly.displayContent).toBe('');
    expect(thinkingOnly.extractedError).toBe('timeout');
  });

  test('ignores and prunes stale sessionStorage gv_last_failure_by_session after turn completion or session deletion while unmounted', () => {
    const { sessionStorage } = installMockWindow();
    const sCompleted = mkSession('s_done', 'Completed Elsewhere');
    const sStillFailed = mkSession('s_still_bad', 'Still Failed');

    // Simulate failures persisted before ChatView unmounted
    savePersistedTurnFailures({
      s_done: '503 Service Unavailable',
      s_deleted: '500 Internal Error',
      s_still_bad: '429 Rate Limit',
    });

    const completedMsgs: readonly MessageRecord[] = [
      mkMsg({ id: 'u1', sessionId: 's_done', role: 'user', content: 'Hello' }),
      mkMsg({ id: 'a1', sessionId: 's_done', role: 'assistant', content: 'All fixed!', deliveryState: 'sent' }),
    ];
    const failedMsgs: readonly MessageRecord[] = [
      mkMsg({ id: 'u2', sessionId: 's_still_bad', role: 'user', content: 'Retry me' }),
      mkMsg({ id: 'a2', sessionId: 's_still_bad', role: 'assistant', content: 'Error: 429 Rate Limit', deliveryState: 'failed' }),
    ];

    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [sCompleted, sStillFailed],
      messagesBySession: {
        s_done: completedMsgs,
        s_still_bad: failedMsgs,
      },
    };

    // 1. Render-time guard immediately ignores stale failure on s_done (no banner flash!)
    const chatHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={state}
        activeSession={sCompleted}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 's_done'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(chatHtml).toContain('All fixed!');
    expect(chatHtml).not.toContain('gv-turn-failure-row');

    // 2. Reconciliation prunes completed s_done and deleted s_deleted while keeping s_still_bad
    const reconciled = reconcileTurnFailures({
      failures: loadPersistedTurnFailures(),
      sessions: state.sessions,
      messagesBySession: state.messagesBySession,
      sessionListAuthoritative: true,
    });
    expect(reconciled.changed).toBe(true);
    expect(reconciled.next).toEqual({ s_still_bad: '429 Rate Limit' });

    savePersistedTurnFailures(reconciled.next);
    expect(JSON.parse(sessionStorage.getItem(FAILURES_STORAGE_KEY) ?? '{}')).toEqual({
      s_still_bad: '429 Rate Limit',
    });

    clearPersistedTurnFailures();
    expect(sessionStorage.getItem(FAILURES_STORAGE_KEY)).toBeNull();
  });
});

describe('#4: First-turn retry invokes session.rewind({ sessionId, clearAll: true })', () => {
  test('first-turn retry (lastUserIdx === 0) rewinds with clearAll: true, reloads detail, and resends with attachments without duplicating u1', async () => {
    const calls: Array<{ readonly op: string; readonly payload: unknown }> = [];
    const client = {
      call: async <TResult = unknown>(method: string, params?: unknown): Promise<TResult> => {
        calls.push({ op: method, payload: params });
        return {} as TResult;
      },
      loadSessionDetail: async (sessionId: string) => {
        calls.push({ op: 'loadSessionDetail', payload: sessionId });
        return {} as never;
      },
    };

    const attachments = [
      {
        id: 'att_1',
        name: 'spec.png',
        mimeType: 'image/png',
        sizeBytes: 64,
        dataBase64: 'iVBORw0KGgo=',
      },
    ];
    const messages: readonly MessageRecord[] = [
      mkMsg({ id: 'u1', sessionId: 's_first', role: 'user', content: 'First prompt', attachments }),
      mkMsg({ id: 'a1', sessionId: 's_first', role: 'assistant', content: 'Error: 503', deliveryState: 'failed' }),
    ];

    const retried = await retryFailedTurn({ client, sessionId: 's_first', messages });
    expect(retried).toBe(true);
    expect(calls).toEqual([
      { op: 'session.rewind', payload: { sessionId: 's_first', clearAll: true } },
      { op: 'loadSessionDetail', payload: 's_first' },
      { op: 'turn.send', payload: { sessionId: 's_first', content: 'First prompt', attachments } },
    ]);
  });

  test('subsequent-turn retry (lastUserIdx > 0) rewinds upToMessageId of preceding message before resending', async () => {
    const calls: Array<{ readonly op: string; readonly payload: unknown }> = [];
    const client = {
      call: async <TResult = unknown>(method: string, params?: unknown): Promise<TResult> => {
        calls.push({ op: method, payload: params });
        return {} as TResult;
      },
      loadSessionDetail: async (sessionId: string) => {
        calls.push({ op: 'loadSessionDetail', payload: sessionId });
        return {} as never;
      },
    };

    const messages: readonly MessageRecord[] = [
      mkMsg({ id: 'u1', sessionId: 's_multi', role: 'user', content: 'First turn' }),
      mkMsg({ id: 'a1', sessionId: 's_multi', role: 'assistant', content: 'First answer', deliveryState: 'sent' }),
      mkMsg({ id: 'u2', sessionId: 's_multi', role: 'user', content: 'Second turn' }),
      mkMsg({ id: 'a2', sessionId: 's_multi', role: 'assistant', content: 'Error: timeout', deliveryState: 'failed' }),
    ];

    const retried = await retryFailedTurn({ client, sessionId: 's_multi', messages });
    expect(retried).toBe(true);
    expect(calls).toEqual([
      { op: 'session.rewind', payload: { sessionId: 's_multi', upToMessageId: 'a1' } },
      { op: 'loadSessionDetail', payload: 's_multi' },
      { op: 'turn.send', payload: { sessionId: 's_multi', content: 'Second turn' } },
    ]);
  });

  test('post-rewind retry completes turn.send on session switch (host unchanged) and never deletes user prompt', async () => {
    const calls: string[] = [];
    let sameSession = true;
    const sameHost = true;
    const client = {
      call: async <TResult = unknown>(method: string): Promise<TResult> => {
        calls.push(method);
        if (method === 'session.rewind') {
          // User switches to another session while session.rewind is in flight
          sameSession = false;
        }
        return {} as TResult;
      },
      loadSessionDetail: async () => {
        calls.push('loadSessionDetail');
        return {} as never;
      },
    };
    const messages: readonly MessageRecord[] = [
      mkMsg({ id: 'u1', sessionId: 's_a', role: 'user', content: 'Do not lose me' }),
      mkMsg({ id: 'a1', sessionId: 's_a', role: 'assistant', content: 'Error: 500', deliveryState: 'failed' }),
    ];

    const retried = await retryFailedTurn({
      client,
      sessionId: 's_a',
      messages,
      shouldContinue: () => sameSession,
      shouldContinueAfterRewind: () => sameHost,
    });
    expect(retried).toBe(true);
    expect(calls).toEqual(['session.rewind', 'loadSessionDetail', 'turn.send']);
  });
});

describe('#6 (Cycle 8): Approval card ordering and single hotkey target labeling', () => {
  test('ChatView renders active-session approval first and shows (y)/(a)/(w)/(n) hints ONLY on the single hotkey-bound card', () => {
    installMockWindow();
    const sA = mkSession('s_active', 'Active Session');
    const sB = mkSession('s_other', 'Background Session');
    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      connection: 'connected',
      sessions: [sA, sB],
      approvals: [
        {
          id: 'appr_bg',
          sessionId: 's_other',
          turnId: 't_1',
          callId: 'c_1',
          status: 'pending',
          toolName: 'read_file',
          riskClass: 'read',
          summary: 'Background benign read',
          createdAt: 100,
        },
        {
          id: 'appr_active_1',
          sessionId: 's_active',
          turnId: 't_2',
          callId: 'c_2',
          status: 'pending',
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Active high-risk shell command',
          scopes: ['once', 'session', 'workspace', 'always'],
          createdAt: 200,
        },
        {
          id: 'appr_active_2',
          sessionId: 's_active',
          turnId: 't_3',
          callId: 'c_3',
          status: 'pending',
          toolName: 'write_file',
          riskClass: 'write',
          summary: 'Second active approval',
          createdAt: 300,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <ChatView
        client={null}
        state={state}
        activeSession={sA}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => 's_active'}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );

    // Active-session approvals appear BEFORE background-session approvals
    expect(html.indexOf('Active high-risk shell command')).toBeLessThan(html.indexOf('Background benign read'));
    // Exactly ONE card carries the (y)/(a)/(w)/(n) hotkey hints
    expect(html.match(/Approve Once \(y\)/g)?.length).toBe(1);
    expect(html.match(/Approve Session \(a\)/g)?.length).toBe(1);
    expect(html.match(/Approve Workspace \(w\)/g)?.length).toBe(1);
    expect(html.match(/Deny \(n\)/g)?.length).toBe(1);
    // The other two cards render plain labels without misleading hotkey hints
    expect(html.match(/>Approve Once</g)?.length).toBe(2);
    expect(html.match(/>Deny</g)?.length).toBe(2);
  });
});

describe('#5: 44px mobile touch-target selectors & monotonic deep-link nonce for #/phone and #/work', () => {
  test('mobile.css covers Inspector, Chat, codeblock, thinking, and tool-card touch targets at 44px inside coarse/mobile media query', () => {
    const css = readFileSync(resolve(import.meta.dir, '../styles/mobile.css'), 'utf8');
    const mediaStart = css.indexOf('@media (pointer: coarse), (max-width: 720px)');
    expect(mediaStart).toBeGreaterThan(-1);
    const mediaBlock = css.slice(mediaStart);

    const requiredSelectors = [
      '.gv-inspector .gv-btn',
      '.gv-inspector .gv-icon-btn',
      '.gv-inspector .gv-pill',
      '.gv-chat-root .gv-btn',
      '.gv-chat-root .gv-icon-btn',
      '.gv-thinking-head',
      '.gv-tool-card-head',
      '.gv-modal .gv-nav-item',
      '.gv-dest-root .gv-nav-item',
      '.gv-dest-root button.gv-pill',
      '.gv-select',
    ];
    for (const sel of requiredSelectors) {
      expect(mediaBlock).toContain(sel);
    }
    expect(mediaBlock).toContain('min-width: 44px');
    expect(mediaBlock).toContain('min-height: 44px');
  });

  test('monotonic TabDeepLinkRequest re-triggers repeated #/phone and #/work selections and SettingsModal routes via onOpenPhoneNode', () => {
    installMockWindow();

    // Monotonic seq guarantees repeated triggers for the same tab are distinct effect dependencies
    const firstTrigger: TabDeepLinkRequest<PlacesTab> = { tab: 'phone', seq: 1 };
    const secondTrigger: TabDeepLinkRequest<PlacesTab> = { tab: 'phone', seq: 2 };
    expect(resolveTabDeepLink(firstTrigger)).toEqual({ tab: 'phone', seq: 1 });
    expect(resolveTabDeepLink(secondTrigger)).toEqual({ tab: 'phone', seq: 2 });
    expect(resolveTabDeepLink(secondTrigger).seq).not.toBe(resolveTabDeepLink(firstTrigger).seq);

    // PlacesView activates the Phone Node tab when passed a monotonic TabDeepLinkRequest
    const placesHtml = renderToStaticMarkup(
      <PlacesView
        client={null}
        state={createInitialClientState()}
        initialTab={secondTrigger}
        onNotify={noop}
      />,
    );
    expect(placesHtml).toContain('gv-btn gv-btn-accent');
    expect(placesHtml).toContain('Phone Node');

    // WorkView activates the Approvals tab when passed a monotonic TabDeepLinkRequest
    const workHtml = renderToStaticMarkup(
      <WorkView
        client={null}
        state={createInitialClientState()}
        initialTab={{ tab: 'approvals', seq: 4 }}
        onSelectSession={noop}
        usageMachines={[]}
        onOpenConversation={noop}
        onNotify={noop}
      />,
    );
    expect(workHtml).toContain('Approvals (0)');
    expect(workHtml).not.toContain('Create Work Contract');

    // Command Palette "Go to Mobile / Phone Node" routes through openPhoneNode (monotonic nonce)
    let phoneOpens = 0;
    const actions = buildAppPaletteActions({
      forkCurrentSession: noop,
      handleNewChat: noop,
      toggleInspector: noop,
      openArtifacts: noop,
      requestAutonomyChange: noop,
      requestPermissionModeChange: noop,
      setTheme: noop,
      navigate: noop,
      openPhoneNode: () => {
        phoneOpens += 1;
      },
      openInspector: noop,
      openSettingsTab: noop,
      openShortcuts: noop,
      notify: noop,
    });
    const goPhone = actions.find((a) => a.id === 'go-phone');
    expect(goPhone).toBeDefined();
    goPhone!.run();
    goPhone!.run();
    expect(phoneOpens).toBe(2);

    // Verify PlacesView, WorkView, App, and SettingsModal wire seq & onOpenPhoneNode
    const placesSrc = readFileSync(resolve(import.meta.dir, 'PlacesView.tsx'), 'utf8');
    const workSrc = readFileSync(resolve(import.meta.dir, 'WorkView.tsx'), 'utf8');
    const settingsSrc = readFileSync(resolve(import.meta.dir, 'SettingsModal.tsx'), 'utf8');
    expect(placesSrc).toContain('[requestedTab, requestedSeq]');
    expect(workSrc).toContain('[requestedTab, requestedSeq, focusApprovalId]');
    expect(settingsSrc).toContain('onOpenPhoneNode()');
  });
});
