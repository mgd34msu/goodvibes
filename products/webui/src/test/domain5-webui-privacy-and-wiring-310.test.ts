// Proves: Relay identity keys use random UUIDv4 nonces with orphaned `@relay:*` storage swept on sign-out/boot, compaction receipts are account-scoped and deduplicate replayed snapshotIds, and MarkdownMessage urlTransform allows safe raster data:/blob: images while blocking SVG data URIs and unsafe hrefs.
// Red when: Relay identity keys collide deterministically, `@relay:*` keys survive sign-out, compaction receipts leak across accounts or duplicate SSE replays, or MarkdownMessage strips safe raster images / allows SVG data or javascript: links.

import { afterEach, describe, expect, test } from 'bun:test';
import { StrictMode, act, createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ACCOUNT_STORAGE_KEYS,
  accountKey,
  accountStorage,
  accountStorageOwner,
  accountStorageOwners,
  clearAccountStorage,
  sweepRelayAccountStorage,
} from '../lib/account-storage.ts';
import {
  IDENTITY_MARKER_COOKIE,
  currentIdentityKey,
  hasSignInSync,
  heldBearerSync,
  invalidateClientLifetime,
  noteRelayPairingChanged,
  subscribeClientLifetime,
  tokenStore,
} from '../lib/client-lifetime.ts';
import { currentCapabilities, loadCapabilities } from '../lib/place-capabilities.ts';
import {
  getActiveRoute,
  probeConnection,
  routedFetch,
  setActiveRoute,
  setRelayClientFactoryForTest,
  subscribeActiveRoute,
  unpairRelay,
} from '../lib/relay-connection.ts';
import { encodeRelayPairingString, getStoredRelayPairing, storeRelayPairing } from '../lib/relay-pairing.ts';
import { RELAY_PROTOCOL_VERSION } from '@goodvibes/engine/transport-core/relay';
import { queryKeys } from '../lib/queries.ts';
import {
  resetPairingCaptureForTest,
  usePairingHandoff,
  type PairingHandoff,
} from '../hooks/usePairingHandoff.ts';
import {
  resetRelayPairingCaptureForTest,
  useRelayPairingHandoff,
  type RelayPairingHandoff,
} from '../hooks/useRelayPairingHandoff.ts';
import { useDaemonHealth } from '../hooks/useDaemonHealth.ts';
import type { DaemonHealth } from '../lib/daemon-health.ts';
import type { CompactionReceipt } from '../lib/compaction.ts';
import {
  appendCompactionReceipt,
  loadPersistedReceipts,
  savePersistedReceipts,
  useCompactionReceipts,
  type CompactionReceiptsState,
} from '../hooks/useCompactionReceipts.ts';
import {
  THEME_PREFERENCES_EVENT,
  readThemePreferences,
  writeThemePreferences,
} from '../lib/theme.ts';
import {
  WEBUI_PREFERENCES_EVENT,
  readWebUiPreferences,
  writeWebUiPreference,
} from '../lib/ui-preferences.ts';
import {
  readStoredActiveCompanionSessionId,
  readStoredCompanionSessions,
  writeStoredActiveCompanionSessionId,
  writeStoredCompanionSessions,
} from '../lib/companion-chat.ts';
import { clearRegisteredCredential, getRegisteredCredential, setRegisteredCredential } from '../lib/stepup.ts';
import { chooseProject, lastChosenProject } from '../lib/place-project.ts';
import { readStoredSidebar, ShellProvider, SIDEBAR_STORAGE_KEY, useShell } from '../components/shell/ShellContext.tsx';
import { markdownUrlTransform } from '../components/MarkdownMessage.tsx';
import { safeHttpUrl } from '../lib/safe-url.ts';
import { isDifferentOrigin, parseScannedPairing } from '../lib/pairing-qr.ts';
import { openNativeIntake } from '../lib/native-intake.ts';
import { getClientLifetime } from '../lib/client-lifetime.ts';
import { mergeContractOrigin } from '../views/work/ContractDetail.tsx';
import { parseWorkListRuns } from '../views/work/WorkLiveActivity.tsx';
import { formatOrigin } from '../views/work/ProcessDetail.tsx';
import { scheduleTtsRequests } from '../lib/voice/request-policy.ts';
import { hostedToolCallFromFrame } from '../lib/hosted-session-stream.ts';
import { TelegramDelegatedIntake } from '../components/settings/TelegramDelegatedIntake.tsx';
import { SignedOutGate } from '../components/auth/SignedOutGate.tsx';
import { StepUpSettings } from '../components/settings/StepUpSettings.tsx';
import { NotificationSettings } from '../components/settings/NotificationSettings.tsx';
import { PairingHandoffOffers } from '../components/pairing/PairingHandoffOffers.tsx';
import { useDaemonReceipts, type DaemonReceiptsState } from '../hooks/useDaemonReceipts.ts';
import {
  reconcilePushSubscriptionOnOpen,
  releasePushAtSignOut,
  sendTestPush,
  subscribeToPush,
  unsubscribeFromPush,
} from '../lib/push/push-client.ts';
import { ToastProvider, useToast, useToastContext, useToastHistory } from '../lib/toast.ts';
import { PeekProvider, usePeek } from '../components/peek/PeekPanel.tsx';
import AppShell from '../components/shell/AppShell.tsx';
import { browserDecisionPolicy } from '../lib/decision-policy.ts';
import {
  clearHeldInputs,
  currentHeldInputScope,
  heldInputsForThisPage,
} from '../lib/held-input.ts';
import {
  clearChatDrafts,
  draftFilesInMemory,
  NEW_CHAT_DRAFT,
  readDraftText,
  writeDraftFiles,
  writeDraftText,
} from '../lib/chat-drafts.ts';
import {
  dismissOwnerApproval,
  ownerApprovalChanges,
  settleOwnerApproval,
  trackOwnerApproval,
} from '../lib/owner-approval.ts';
import { useSessionLifecycle } from '../hooks/useSessionLifecycle.ts';
import {
  getRelayOverflowSnapshot,
  noteRelayOverflow,
} from '../lib/relay-stream-overflow.ts';
import { login, retryDaemonSignOut, setExplicitAuthToken, signOut } from '../lib/goodvibes.ts';
import { hostedSessionDetachBeacon } from '../lib/goodvibes/sessions.ts';
import { requestJson, requestStream } from '../lib/goodvibes/transport.ts';
import { getObservedClientCompatibilityFloor } from '../lib/client-compatibility.ts';
import { StepUpHost } from '../components/auth/StepUpHost.tsx';
import { registerStepUpPrompter } from '../lib/stepup-prompter.ts';
import { useChatStream } from '../views/chat/useChatStream.ts';
import App from '../App.tsx';
import { PhoneNodeClient, type PhoneNodeIdentity, type PhoneNodeStorage } from '../lib/device-node/phone-node-client.ts';
import { usePushSubscriptionReconcile } from '../hooks/usePushSubscriptionReconcile.ts';
import { leaveSignOutUnended, retrySignOut, signOutEverywhere, useSignOut, type SignOutProblem } from '../hooks/useSignOut.ts';
import { dictateWithBrowser } from '../lib/voice/browser-speech.ts';
import { useVoiceInput, type UseVoiceInputResult } from '../lib/voice/useVoice.ts';
import { createWakeHost, wakeHost, type WakeModelSet } from '../lib/voice/wake-host.ts';
import { resolveWebuiWakeSettings } from '../lib/voice/wake-config.ts';
import { setWakeSttProviderId } from '../lib/voice/useWake.ts';
import { ttsEngine, type AudioSink } from '../lib/voice/tts-player.ts';
import { subscribeEvents, subscribeEventStreamState } from '../lib/event-stream.ts';
import { _announcerSnapshot, _resetAnnouncerStore, useAnnouncer } from '../hooks/useAnnouncer.ts';
import { StreamGapError } from '@goodvibes/engine/transport-core/errors';
import { micArbiter } from '../lib/voice/mic-arbiter.ts';
import { MicButton } from '../components/voice/MicButton.tsx';
import { Composer } from '../views/chat/Composer.tsx';
import type { AudioCaptureHandlers, AudioCaptureOpener } from '@goodvibes/engine/platform/platform/voice/capture';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function setIdentityCookie(principal: string | null, generation = 'gen1'): void {
  if (principal === null) {
    document.cookie = `${IDENTITY_MARKER_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    return;
  }
  const encoded = btoa(principal).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  document.cookie = `${IDENTITY_MARKER_COOKIE}=${generation}.${encoded}; path=/`;
}

function makeReceipt(overrides: Partial<CompactionReceipt> = {}): CompactionReceipt {
  return {
    sessionId: 'sess-alpha',
    trigger: 'auto',
    strategy: 'structured',
    tokensBefore: 100_000,
    tokensAfter: 12_000,
    messagesBefore: 40,
    messagesAfter: 6,
    qualityScore: 0.92,
    qualityGrade: 'A',
    lowQuality: false,
    instructionsReinjected: true,
    validationPassed: true,
    outcome: 'applied',
    receivedAt: 1_700_000_000_000,
    ...overrides,
  };
}

type MarkdownNode = Parameters<typeof markdownUrlTransform>[2];

function hastElement(tagName: string): MarkdownNode {
  return {
    type: 'element',
    tagName,
    properties: {},
    children: [],
  };
}

function makeTestRelayPairing(id = 'test-relay') {
  return {
    protocol: RELAY_PROTOCOL_VERSION,
    relayUrl: `wss://relay-${id}.example.test`,
    rid: `rid-${id}`,
    daemonPublicKey: `pk-${id}-${'0'.repeat(Math.max(1, 40 - id.length))}`,
    code: `relay-code-${id}`,
  } as const;
}

function installTestRelayFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
  setRelayClientFactoryForTest(() => ({
    ready: true,
    connect: async () => {},
    close: () => {},
    fetch: (input, init) => handler(input, init),
  }));
}

afterEach(async () => {
  setRelayClientFactoryForTest(null);
  unpairRelay();
  setActiveRoute('direct');
  await tokenStore.clearToken();
  setIdentityCookie(null);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('Domain 5 WebUI privacy, compaction isolation, and markdown URL policy', () => {
  test('ephemeral relay identity keys use random UUIDv4 nonces and clearAccountStorage sweeps @relay:* keys', async () => {
    setIdentityCookie(null);
    setActiveRoute('relay');

    await tokenStore.setToken('relay-session-one');
    const firstKey = currentIdentityKey();
    const [firstRoute, firstHoldId, firstRelayGen] = firstKey.split('|');
    expect(firstRoute).toBe('relay');
    expect(firstHoldId).toMatch(UUID_V4_RE);
    expect(firstRelayGen).toMatch(UUID_V4_RE);

    // Same token with an updated expiry keeps the same hold nonce.
    await tokenStore.setTokenEntry('relay-session-one', Date.now() + 60_000);
    expect(currentIdentityKey()).toBe(firstKey);

    // Replacing the held token mints a fresh random hold nonce (never deterministic 0 -> 1).
    await tokenStore.clearToken();
    await tokenStore.setToken('relay-session-two');
    const secondKey = currentIdentityKey();
    const [secondRoute, secondHoldId, secondRelayGen] = secondKey.split('|');
    expect(secondRoute).toBe('relay');
    expect(secondHoldId).toMatch(UUID_V4_RE);
    expect(secondHoldId).not.toBe(firstHoldId);
    expect(secondRelayGen).toBe(firstRelayGen);

    // Relay pairing rotation mints a fresh random relay generation nonce.
    noteRelayPairingChanged();
    const thirdKey = currentIdentityKey();
    const [thirdRoute, thirdHoldId, thirdRelayGen] = thirdKey.split('|');
    expect(thirdRoute).toBe('relay');
    expect(thirdHoldId).toBe(secondHoldId);
    expect(thirdRelayGen).toMatch(UUID_V4_RE);
    expect(thirdRelayGen).not.toBe(secondRelayGen);

    // Direct route identity key is isolated from relay credentials.
    setActiveRoute('direct');
    expect(currentIdentityKey()).toBe('direct|');
    expect(currentIdentityKey()).not.toBe(thirdKey);

    // Signed-out direct route stays @nobody even when an in-memory relay bearer is held.
    expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@nobody');
    expect(accountStorage()).toBe(window.localStorage);

    // Relay session storage is tab-scoped in sessionStorage (not localStorage), while direct-route uses localStorage.
    setActiveRoute('relay');
    expect(accountStorage()).toBe(window.sessionStorage);
    const relayKey = accountKey('goodvibes.webui.theme');
    window.sessionStorage.setItem(relayKey, 'dark');
    setActiveRoute('direct');
    setIdentityCookie('carol', 'gen-carol');
    expect(accountStorage()).toBe(window.localStorage);
    setIdentityCookie(null);

    // Seed orphaned relay keys, legacy compaction key, another user's key, and browser-owned key.
    window.localStorage.setItem('goodvibes.webui.theme@relay:orphaned-1', 'dark');
    window.localStorage.setItem('goodvibes.webui.compactionReceipts@relay:orphaned-2', '{}');
    window.localStorage.setItem('goodvibes:compaction-receipts:v1:legacy-sess', '[]');
    window.localStorage.setItem('goodvibes.webui.theme@alice', 'dark');
    window.localStorage.setItem('goodvibes.webui.theme@bob', 'light');
    window.localStorage.setItem('goodvibes.webui.phoneNode', '{"nodeId":"phone-1"}');

    clearAccountStorage('@alice');

    expect(window.sessionStorage.getItem(relayKey)).toBeNull();
    expect(window.localStorage.getItem('goodvibes.webui.theme@relay:orphaned-1')).toBeNull();
    expect(window.localStorage.getItem('goodvibes.webui.compactionReceipts@relay:orphaned-2')).toBeNull();
    expect(window.localStorage.getItem('goodvibes:compaction-receipts:v1:legacy-sess')).toBeNull();
    expect(window.localStorage.getItem('goodvibes.webui.theme@alice')).toBeNull();
    expect(window.localStorage.getItem('goodvibes.webui.theme@bob')).toBe('light');
    expect(window.localStorage.getItem('goodvibes.webui.phoneNode')).toBe('{"nodeId":"phone-1"}');

    // Signed-out boot sweep removes orphaned @relay:* entries without disturbing direct-route accounts.
    window.localStorage.setItem(`${ACCOUNT_STORAGE_KEYS[0]}@relay:boot-orphan`, '/repo');
    sweepRelayAccountStorage();
    expect(window.localStorage.getItem(`${ACCOUNT_STORAGE_KEYS[0]}@relay:boot-orphan`)).toBeNull();
    expect(window.localStorage.getItem('goodvibes.webui.theme@bob')).toBe('light');
  });

  test('compaction receipts are account-scoped, cleared on sign-out, and deduplicate repeated snapshotId replays', () => {
    const r1 = makeReceipt({ snapshotId: 'snap-1', receivedAt: 100 });
    const r1Replay = makeReceipt({ snapshotId: '  snap-1  ', receivedAt: 200 });
    const r2 = makeReceipt({ snapshotId: 'snap-2', receivedAt: 300 });
    const rNoSnapA = makeReceipt({ snapshotId: undefined, outcome: 'failed', receivedAt: 400 });
    const rNoSnapB = makeReceipt({ snapshotId: undefined, outcome: 'failed', receivedAt: 500 });

    // Account isolation: Alice's receipts never bleed into Bob's view or unscoped keys.
    setIdentityCookie('alice', 'gen-alice');
    savePersistedReceipts('sess-alpha', [r1]);
    expect(window.localStorage.getItem('goodvibes:compaction-receipts:v1:sess-alpha')).toBeNull();
    expect(window.localStorage.getItem(accountKey('goodvibes.webui.compactionReceipts'))).not.toBeNull();
    expect(loadPersistedReceipts('sess-alpha')).toEqual([r1]);

    setIdentityCookie('bob', 'gen-bob');
    expect(loadPersistedReceipts('sess-alpha')).toEqual([]);

    // Sign-out clears Alice's scoped compaction receipts.
    setIdentityCookie('alice', 'gen-alice');
    expect(loadPersistedReceipts('sess-alpha')).toEqual([r1]);
    clearAccountStorage();
    expect(loadPersistedReceipts('sess-alpha')).toEqual([]);

    // Deduplication by non-empty snapshotId prevents duplicate SSE replay cards.
    const afterFirst = appendCompactionReceipt([], r1);
    expect(afterFirst).toEqual([r1]);
    const afterReplay = appendCompactionReceipt(afterFirst, r1Replay);
    expect(afterReplay).toBe(afterFirst);
    const afterSecond = appendCompactionReceipt(afterReplay, r2);
    expect(afterSecond).toEqual([r1, r2]);

    // Receipts without a snapshotId are not falsely deduplicated.
    const afterNoSnapA = appendCompactionReceipt(afterSecond, rNoSnapA);
    const afterNoSnapB = appendCompactionReceipt(afterNoSnapA, rNoSnapB);
    expect(afterNoSnapB).toEqual([r1, r2, rNoSnapA, rNoSnapB]);
  });

  test('accountStorage() isolates relay sessions to sessionStorage across all accountKey consumers', async () => {
    setIdentityCookie(null);
    await tokenStore.setToken('relay-isolated-session');

    // Signed-out direct route never reads or writes relay @relay:* storage even while a relay bearer is held.
    setActiveRoute('direct');
    expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@nobody');
    expect(accountStorage()).toBe(window.localStorage);

    setActiveRoute('relay');
    const receipt = makeReceipt({ snapshotId: 'snap-relay-1', receivedAt: 777 });
    savePersistedReceipts('sess-relay', [receipt]);
    writeThemePreferences({ theme: 'light', density: 'compact' });
    writeWebUiPreference('codeBlockLineNumbers', true);
    writeStoredCompanionSessions([{ id: 'comp-1', title: 'Relay chat', updatedAt: 100 }]);
    writeStoredActiveCompanionSessionId('comp-1');
    setRegisteredCredential({ credentialId: 'cred-relay-1', registeredAt: 100 });
    chooseProject('/relay/project');
    window.sessionStorage.setItem(accountKey(SIDEBAR_STORAGE_KEY), JSON.stringify({ collapsed: true, pinned: true, width: 300 }));

    // Every write landed in tab-scoped sessionStorage and NEVER touched localStorage.
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.getItem(accountKey('goodvibes.webui.compactionReceipts'))).not.toBeNull();
    expect(loadPersistedReceipts('sess-relay')).toEqual([receipt]);
    expect(readThemePreferences()).toEqual({ theme: 'light', density: 'compact' });
    expect(readWebUiPreferences().codeBlockLineNumbers).toBe(true);
    expect(readStoredCompanionSessions()).toHaveLength(1);
    expect(readStoredActiveCompanionSessionId()).toBe('comp-1');
    expect(getRegisteredCredential()?.credentialId).toBe('cred-relay-1');
    expect(readStoredSidebar()).toEqual({ collapsed: true, pinned: true, width: 300 });

    // Clearing credential / empty receipts removes from sessionStorage cleanly.
    clearRegisteredCredential();
    expect(getRegisteredCredential()).toBeNull();
    savePersistedReceipts('sess-relay', []);
    expect(window.sessionStorage.getItem(accountKey('goodvibes.webui.compactionReceipts'))).toBeNull();

    // Control: direct-route signed-in account writes to localStorage and not sessionStorage.
    setActiveRoute('direct');
    await tokenStore.clearToken();
    window.sessionStorage.clear();
    setIdentityCookie('direct-user', 'gen-direct');
    savePersistedReceipts('sess-direct', [receipt]);
    expect(window.localStorage.getItem(accountKey('goodvibes.webui.compactionReceipts'))).not.toBeNull();
    expect(window.sessionStorage.length).toBe(0);
  });

  test('MarkdownMessage urlTransform preserves safe raster data: and blob: images while blocking SVG data and unsafe hrefs', () => {
    const imgNode = hastElement('img');
    const linkNode = hastElement('a');

    const pngData = 'data:image/png;base64,iVBORw0KGgo=';
    const jpegData = 'data:image/jpeg;base64,/9j/4AAQ=';
    const webpData = 'data:image/webp;base64,UklGRh4=';
    const blobUrl = 'blob:https://daemon.local/550e8400-e29b-41d4-a716-446655440000';
    const svgData = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=';
    const jsHref = 'javascript:alert(1)';

    // Allowed safe raster data: and blob: URLs on img[src]
    expect(markdownUrlTransform(pngData, 'src', imgNode)).toBe(pngData);
    expect(markdownUrlTransform(jpegData, 'src', imgNode)).toBe(jpegData);
    expect(markdownUrlTransform(webpData, 'src', imgNode)).toBe(webpData);
    expect(markdownUrlTransform(blobUrl, 'src', imgNode)).toBe(blobUrl);

    // Strictly blocked on img[src]
    expect(markdownUrlTransform(svgData, 'src', imgNode)).toBe('');
    expect(markdownUrlTransform(jsHref, 'src', imgNode)).toBe('');

    // Links always stay on defaultUrlTransform (data:, blob:, javascript: all blocked; https: allowed)
    expect(markdownUrlTransform(pngData, 'href', linkNode)).toBe('');
    expect(markdownUrlTransform(blobUrl, 'href', linkNode)).toBe('');
    expect(markdownUrlTransform(svgData, 'href', linkNode)).toBe('');
    expect(markdownUrlTransform(jsHref, 'href', linkNode)).toBe('');
    expect(markdownUrlTransform('https://example.com/docs', 'href', linkNode)).toBe('https://example.com/docs');
  });

  test('safeHttpUrl allows strictly http:/https: URLs and rejects javascript:, data:, file:, and invalid inputs', () => {
    expect(safeHttpUrl('https://tailnet.ts.net/app#pair=abc')).toBe('https://tailnet.ts.net/app#pair=abc');
    expect(safeHttpUrl('http://127.0.0.1:3421/login')).toBe('http://127.0.0.1:3421/login');
    expect(safeHttpUrl('  https://example.com/path?q=1  ')).toBe('https://example.com/path?q=1');

    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '',
      '   ',
      'not a url',
      undefined,
      null,
      42,
    ]) {
      expect(safeHttpUrl(bad)).toBeUndefined();
    }
  });

  test('mergeContractOrigin and parseWorkListRuns preserve live alive=false without stale contract.origin overwriting it', () => {
    const merged = mergeContractOrigin(
      { program: 'goodvibes', pid: 4444, host: 'workstation', alive: true },
      { program: 'goodvibes', pid: 4444, host: 'workstation', alive: false },
    );
    expect(merged?.alive).toBe(false);
    expect(formatOrigin(merged)).toBe('goodvibes:4444@workstation [dead]');

    // Re-merging when both clientOrigin and origin carry mergedOrigin never reverts alive=false.
    expect(mergeContractOrigin(merged, merged)?.alive).toBe(false);

    const fromFleetOnly = mergeContractOrigin(
      undefined,
      { program: 'goodvibes-agent', pid: 5555, host: 'box', alive: false },
    );
    expect(formatOrigin(fromFleetOnly)).toBe('goodvibes-agent:5555@box [dead]');

    // parseWorkListRuns surfaces run.origin so ContractDetail can fall back to workRun.origin.
    const runs = parseWorkListRuns({
      data: {
        works: [{
          id: 'work-1',
          run: {
            contractId: 'c-1',
            origin: { program: 'goodvibes', pid: 7777, host: 'devbox', alive: false },
            recentActivity: [],
            activeChildren: [],
          },
        }],
      },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.origin).toMatchObject({ program: 'goodvibes', pid: 7777, host: 'devbox', alive: false });
    expect(formatOrigin(mergeContractOrigin({ program: 'goodvibes', pid: 7777, host: 'devbox', alive: true }, runs[0]?.origin)))
      .toBe('goodvibes:7777@devbox [dead]');
  });

  test('scheduleTtsRequests aborts retry backoff immediately on cancel and detaches external abort listener', async () => {
    let added = 0;
    let removed = 0;
    const external = new AbortController();
    const origAdd = external.signal.addEventListener.bind(external.signal);
    const origRemove = external.signal.removeEventListener.bind(external.signal);
    external.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      added += 1;
      return origAdd(...args);
    }) as AbortSignal['addEventListener'];
    external.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
      removed += 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    let attempts = 0;
    const run = scheduleTtsRequests(
      ['hello world'],
      async () => {
        attempts += 1;
        // Return a transient 429 so the worker enters defaultSleep(60_000, controller.signal)
        const err = Object.assign(new Error('rate limited'), { status: 429 });
        queueMicrotask(() => run.cancel());
        throw err;
      },
      { maxRetries: 2, retryBaseMs: 60_000, signal: external.signal },
    );

    const results = await run.results();
    expect(attempts).toBe(1);
    expect(results[0]?.status).toBe('skipped');
    // Allow worker pool .finally() microtask to run
    await Promise.resolve();
    await Promise.resolve();
    expect(added).toBe(1);
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  test('place-capabilities resets cache on client lifetime and active route changes and discards stale in-flight loads', async () => {
    const origFetch = globalThis.fetch;
    let pendingResolve: ((response: Response) => void) | null = null;
    let notifyDeferredArrived: (() => void) | null = null;
    let mode: 'alpha' | 'deferred' | 'beta' = 'alpha';

    const makeCapsResponse = (id: string) => new Response(JSON.stringify({
      capabilities: [{ id, label: id, runsIn: 'daemon', group: 'system', command: 'system', actionId: id }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    globalThis.fetch = (async () => {
      if (mode === 'alpha') return makeCapsResponse('cap.alpha');
      if (mode === 'beta') return makeCapsResponse('cap.beta');
      return new Promise<Response>((resolve) => {
        pendingResolve = resolve;
        notifyDeferredArrived?.();
      });
    }) as unknown as typeof fetch;

    try {
      invalidateClientLifetime();
      expect(currentCapabilities()).toBeNull();

      // 1. Initial load caches Account A's capabilities.
      const alpha = await loadCapabilities();
      expect(alpha.has('cap.alpha')).toBe(true);
      expect(currentCapabilities()?.has('cap.alpha')).toBe(true);

      // 2. Account switch / sign-out invalidation clears cached capabilities immediately.
      invalidateClientLifetime();
      expect(currentCapabilities()).toBeNull();

      // 3. In-flight capabilities.list that settles AFTER lifetime invalidation must NOT populate cache.
      mode = 'deferred';
      const deferredArrived = new Promise<void>((resolve) => { notifyDeferredArrived = resolve; });
      const stalePromise = loadCapabilities();
      await deferredArrived;
      expect(pendingResolve).not.toBeNull();
      invalidateClientLifetime();
      pendingResolve!(makeCapsResponse('cap.stale'));
      await stalePromise;
      expect(currentCapabilities()).toBeNull();

      // 4. Fresh load under the new lifetime populates Account B's capabilities.
      mode = 'beta';
      const beta = await loadCapabilities();
      expect(beta.has('cap.beta')).toBe(true);
      expect(currentCapabilities()?.has('cap.beta')).toBe(true);
      expect(currentCapabilities()?.has('cap.alpha')).toBe(false);

      // 5. Switching active route (direct <-> relay) also clears cached capabilities.
      setActiveRoute('relay');
      expect(currentCapabilities()).toBeNull();
    } finally {
      setActiveRoute('direct');
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
    }
  });

  test('hostedToolCallFromFrame maps TOOL_CANCELLED to cancelled state with optional reason', () => {
    expect(hostedToolCallFromFrame({
      type: 'TOOL_CANCELLED',
      sessionId: 'sess-1',
      payload: { callId: 'call-1', turnId: 'turn-1', tool: 'exec', reason: 'owner stopped turn' },
    })).toEqual({
      callId: 'call-1',
      turnId: 'turn-1',
      tool: 'exec',
      state: 'cancelled',
      error: 'owner stopped turn',
    });

    expect(hostedToolCallFromFrame({
      type: 'TOOL_CANCELLED',
      sessionId: 'sess-1',
      payload: { callId: 'call-2', turnId: 'turn-1', tool: 'read' },
    })).toEqual({
      callId: 'call-2',
      turnId: 'turn-1',
      tool: 'read',
      state: 'cancelled',
      error: undefined,
    });

    // Control: executing/succeeded/failed continue mapping cleanly.
    expect(hostedToolCallFromFrame({
      type: 'TOOL_EXECUTING',
      sessionId: 'sess-1',
      payload: { callId: 'call-3', turnId: 'turn-1', tool: 'read' },
    })).toEqual({
      callId: 'call-3',
      turnId: 'turn-1',
      tool: 'read',
      state: 'executing',
    });
  });

  test('parseScannedPairing rejects unsafe/invalid daemon URLs and isDifferentOrigin fails safe', () => {
    const badUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'blob:https://daemon.local/550e8400-e29b-41d4-a716-446655440000',
      'not-a-url',
    ];

    for (const badUrl of badUrls) {
      expect(() => parseScannedPairing(JSON.stringify({ token: 'pair-tok-demo', url: badUrl })))
        .toThrow('That QR code carried an invalid daemon address');
      expect(() => parseScannedPairing(`goodvibes://connect?token=pair-tok-demo&baseUrl=${encodeURIComponent(badUrl)}`))
        .toThrow('That QR code carried an invalid daemon address');
      expect(() => parseScannedPairing(`token=pair-tok-demo&baseUrl=${encodeURIComponent(badUrl)}`))
        .toThrow('That QR code carried an invalid daemon address');
      expect(isDifferentOrigin(badUrl, 'https://daemon.local:3421')).toBe(true);
    }

    // Non-HTTP(S) link schemes carrying a fragment token OR an explicit query url are refused.
    expect(() => parseScannedPairing('javascript:alert(1)#pair=pair-tok-demo'))
      .toThrow('That QR code carried an invalid daemon address');
    expect(() => parseScannedPairing('javascript:alert(1)?token=gvp_abc&url=https://daemon.example'))
      .toThrow('That QR code carried an invalid daemon address');
    expect(() => parseScannedPairing('file:///tmp/index.html#pair=pair-tok-demo'))
      .toThrow('That QR code carried an invalid daemon address');
    expect(() => parseScannedPairing('file:///tmp/index.html?token=gvp_abc&baseUrl=https://daemon.example'))
      .toThrow('That QR code carried an invalid daemon address');

    // Invalid pageBaseUrl also fails safe instead of treating origins as equal.
    expect(isDifferentOrigin('https://daemon.local:3421', 'not-a-url')).toBe(true);

    // Control: valid http(s) URLs parse cleanly and compare origins accurately.
    const valid = parseScannedPairing(JSON.stringify({ token: 'pair-tok-demo', url: 'https://daemon.local:3421' }));
    expect(valid).toEqual({ kind: 'token', token: 'pair-tok-demo', url: 'https://daemon.local:3421/' });
    expect(isDifferentOrigin(undefined, 'https://daemon.local:3421')).toBe(false);
    expect(isDifferentOrigin(valid.url, 'https://daemon.local:3421')).toBe(false);
    expect(isDifferentOrigin(valid.url, 'https://other.local:3421')).toBe(true);
  });

  test('openNativeIntake honors prefix wildcard scopes (read:*, write:*) and rejects degenerate :* or missing write scope', async () => {
    const origFetch = globalThis.fetch;
    let currentScopes: unknown = ['read:*', 'write:*'];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/control-plane/auth')) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            admin: true,
            principalId: 'device-wildcard-1',
            scopes: currentScopes,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/work-ledger/project')) {
        return new Response(
          JSON.stringify({ projectId: 'proj-wildcard-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const stubJournal = {
      list: async () => [],
      countOthers: async () => 0,
      save: async () => {},
      confirm: async () => {},
      remove: async () => {},
      unreadable: () => 0,
      discardUnreadable: () => {},
    } as never;
    const stubExecJournal = {
      get: async () => null,
      save: async () => {},
      remove: async () => {},
    } as never;

    try {
      setActiveRoute('direct');
      invalidateClientLifetime();
      const controller = new AbortController();

      // 1. Principals holding ['read:*', 'write:*'] are accepted for intake, turn, and selectedDiff.
      currentScopes = ['read:*', 'write:*'];
      const intake = await openNativeIntake(
        getClientLifetime(),
        controller.signal,
        stubJournal,
        () => 'id-1',
        stubExecJournal,
        {
          continuationSessionId: 'sess-1',
          selectedDiff: { kind: 'session', revision: 'a'.repeat(64), fileIndex: 0, hunkIndex: 0 },
        },
      );
      expect(intake.binding.principalId).toBe('device-wildcard-1');
      expect(intake.binding.projectId).toBe('proj-wildcard-1');
      intake.dispose();

      // 2. Degenerate ':*' wildcard is rejected.
      currentScopes = [':*'];
      await expect(
        openNativeIntake(getClientLifetime(), controller.signal, stubJournal, () => 'id-2', stubExecJournal),
      ).rejects.toThrow('needs full access');

      // 3. Read-only wildcard 'read:*' is rejected when write scope is required.
      currentScopes = ['read:*'];
      await expect(
        openNativeIntake(getClientLifetime(), controller.signal, stubJournal, () => 'id-3', stubExecJournal),
      ).rejects.toThrow('needs full access');

      // 4. Write scopes without read:sessions are rejected when selectedDiff requires read:sessions.
      currentScopes = ['read:work-ledger', 'write:*'];
      await expect(
        openNativeIntake(getClientLifetime(), controller.signal, stubJournal, () => 'id-4', stubExecJournal, {
          continuationSessionId: 'sess-1',
          selectedDiff: { kind: 'session', revision: 'a'.repeat(64), fileIndex: 0, hunkIndex: 0 },
        }),
      ).rejects.toThrow('needs access to read conversations');
    } finally {
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
    }
  });

  test('pairing and relay handoff state retires on sign-out/unpair without re-running scrubbed fragments, and useDaemonHealth rejects degenerate :* scope', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/browser-session')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/control-plane/methods/pairing.posture.get')) {
        return new Response(
          JSON.stringify({ posture: { notice: 'Plain HTTP LAN notice' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // 1. usePairingHandoff: settles with offers + postureNotice, then lifetime transition retires them and keeps capture.done = true.
      resetPairingCaptureForTest();
      window.history.replaceState(null, '', '/#pair=handoff-secret-1&offers=notifications');
      let latestPairing: PairingHandoff | null = null;
      function PairingProbe() {
        latestPairing = usePairingHandoff();
        return null;
      }
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(PairingProbe)));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(window.location.hash).toBe('');
      expect(latestPairing!.offers).toEqual(['notifications']);
      expect(latestPairing!.postureNotice).toBe('Plain HTTP LAN notice');

      // Sign-out / account switch retires the settled handoff.
      await act(async () => {
        invalidateClientLifetime();
      });
      expect(latestPairing!.offers).toEqual([]);
      expect(latestPairing!.postureNotice).toBeNull();
      expect(latestPairing!.status).toBe('idle');

      // Remounting even if a hash were placed again does NOT re-run because capture.done stays true.
      window.history.replaceState(null, '', '/#pair=should-not-rerun&offers=relay');
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(PairingProbe, { key: 'remount' })));
      });
      expect(latestPairing!.status).toBe('idle');
      expect(latestPairing!.offers).toEqual([]);
      window.history.replaceState(null, '', '/');

      // 2. useRelayPairingHandoff: confirming stores pairing, unpairRelay clears outcome, remount starts idle.
      resetRelayPairingCaptureForTest();
      const relayCode = encodeRelayPairingString({
        protocol: RELAY_PROTOCOL_VERSION,
        relayUrl: 'wss://relay.example.test',
        rid: 'rid-test-1',
        daemonPublicKey: 'A'.repeat(43),
        code: 'relay-code-1',
      });
      window.history.replaceState(null, '', `/#relay=${encodeURIComponent(relayCode)}`);
      let latestRelay: RelayPairingHandoff | null = null;
      function RelayProbe() {
        latestRelay = useRelayPairingHandoff();
        return null;
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(RelayProbe)));
      });
      expect(latestRelay!.status).toBe('pending');
      await act(async () => {
        latestRelay!.confirm();
      });
      expect(latestRelay!.status).toBe('stored');

      await act(async () => {
        unpairRelay();
      });
      expect(latestRelay!.status).toBe('idle');
      expect(latestRelay!.pairing).toBeNull();

      // Remount stays idle instead of re-surfacing stale stored pairing.
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(RelayProbe, { key: 'relay-remount' })));
      });
      expect(latestRelay!.status).toBe('idle');
      expect(latestRelay!.pairing).toBeNull();

      // 3. useDaemonHealth: degenerate ':*' scope does NOT satisfy conversation read scopes; 'read:*' does.
      let latestHealth: DaemonHealth | null = null;
      function HealthProbe() {
        latestHealth = useDaemonHealth();
        return null;
      }
      const healthQc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
      healthQc.setQueryData(queryKeys.auth, { authenticated: true, scopes: [':*'] });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: healthQc }, createElement(HealthProbe)));
      });
      expect(latestHealth!.working).toBe('blocked');

      healthQc.setQueryData(queryKeys.auth, { authenticated: true, scopes: ['read:*'] });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: healthQc }, createElement(HealthProbe, { key: 'health-ok' })));
      });
      expect(latestHealth!.working).toBe('working');
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      unpairRelay();
      resetPairingCaptureForTest();
      resetRelayPairingCaptureForTest();
      window.history.replaceState(null, '', '/');
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('TelegramDelegatedIntake recovers mounted ref under React StrictMode and SignedOutGate clears transient state on lifetime transition and sign-in', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/inbound/telegram/list') || url.includes('inbound.telegram.list')) {
        return new Response(JSON.stringify({ pending: [], records: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/browser-session')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const setInputValue = (input: HTMLInputElement, value: string): void => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    try {
      // 1. StrictMode double-invokes mount -> cleanup -> mount; TelegramDelegatedIntake must still apply refresh() results.
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(TelegramDelegatedIntake)));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain('Nothing waits for you and the review queue is empty.');

      // 2. SignedOutGate clears typedToken, disclosure, and relay booleans on idle lifetime transition,
      //    while preserving relay confirmation state during confirmRelayOffer().
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-1' })));
      });

      const details1 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(details1).not.toBeNull();
      await act(async () => {
        details1.open = true;
        details1.dispatchEvent(new window.Event('toggle'));
      });
      const tokenInput1 = container.querySelector('input[type="password"]') as HTMLInputElement;
      expect(tokenInput1).not.toBeNull();
      await act(async () => {
        setInputValue(tokenInput1, 'secret-typed-token-123');
      });
      expect(tokenInput1.value).toBe('secret-typed-token-123');

      // Lifetime transition while idle (e.g. sign-in via #pair= or sign-out) wipes module-scoped secret & booleans.
      await act(async () => {
        invalidateClientLifetime();
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-2' })));
      });
      const details2 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      const tokenInput2 = container.querySelector('input[type="password"]') as HTMLInputElement;
      expect(details2.open).toBe(false);
      expect(tokenInput2.value).toBe('');

      // Relay confirmation: relayConfirming protects relay UI state across storeRelayPairing's lifetime event,
      // and unpairRelay() subsequently clears relayReadyNow so a remount starts clean.
      await act(async () => {
        details2.open = true;
        details2.dispatchEvent(new window.Event('toggle'));
      });
      const relayToggle = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Not on the same network'),
      );
      expect(relayToggle).toBeDefined();
      await act(async () => {
        relayToggle!.click();
      });
      const relayInput = container.querySelector('input[placeholder^="gvrelay1"]') as HTMLInputElement;
      expect(relayInput).not.toBeNull();
      const relayCode = encodeRelayPairingString({
        protocol: RELAY_PROTOCOL_VERSION,
        relayUrl: 'wss://relay.example.test',
        rid: 'rid-gate-1',
        daemonPublicKey: 'B'.repeat(43),
        code: 'relay-gate-code-1',
      });
      await act(async () => {
        setInputValue(relayInput, relayCode);
      });
      const checkBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Check relay code'),
      );
      await act(async () => {
        checkBtn!.click();
      });
      const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Use this relay') || b.textContent?.includes('Confirm'),
      );
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn!.click();
      });
      expect(container.textContent).toContain('Relay ready.');

      // Unpairing clears relayReadyNow and transient booleans so remounting starts clean.
      await act(async () => {
        unpairRelay();
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-3' })));
      });
      const details3 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(details3.open).toBe(false);
      expect(container.textContent).not.toContain('Relay ready.');

      // Sign-in success clears typedToken and disclosure state even before a later sign-out.
      await act(async () => {
        details3.open = true;
        details3.dispatchEvent(new window.Event('toggle'));
      });
      const tokenInput3 = container.querySelector('input[type="password"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(tokenInput3, 'secret-signin-token');
      });
      const form3 = tokenInput3.closest('form') as HTMLFormElement;
      await act(async () => {
        form3.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-4' })));
      });
      const details4 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      const tokenInput4 = container.querySelector('input[type="password"]') as HTMLInputElement;
      expect(details4.open).toBe(false);
      expect(tokenInput4.value).toBe('');
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      unpairRelay();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R11: SignedOutGate preserves signInError under StrictMode and fast relay failure, and useSignOut clears stale problem and unendedSignIns on new sign-out or sign-in', async () => {
    const origFetch = globalThis.fetch;
    let logoutCalls = 0;
    let logoutMode: 'fail' | 'deferred-fail' | 'ok' = 'fail';
    let releaseDeferredLogout: (() => void) | null = null;
    let deferredLogoutArrived: (() => void) | null = null;
    let authStatus: 'reject' | 'accept' = 'reject';

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/control-plane/auth')) {
        if (authStatus === 'reject') {
          return new Response(JSON.stringify({ authenticated: false, authMode: 'invalid' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ authenticated: true, principalId: 'relay-user' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/browser-session')) {
        return new Response(JSON.stringify({ principalId: 'direct-user', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/logout')) {
        logoutCalls += 1;
        if (logoutMode === 'deferred-fail') {
          await new Promise<void>((resolve) => {
            releaseDeferredLogout = resolve;
            deferredLogoutArrived?.();
          });
          return new Response(JSON.stringify({ error: 'daemon offline' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (logoutMode === 'fail') {
          return new Response(JSON.stringify({ error: 'daemon offline' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const setInputValue = (input: HTMLInputElement, value: string): void => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    try {
      // 1. Finding 1: SignedOutGate under <StrictMode> preserves signInError across fast relay failure + remount,
      //    and clears it on a subsequent idle lifetime transition (e.g. sign-out).
      installTestRelayFetch((input, init) => globalThis.fetch(input, init));
      storeRelayPairing(makeTestRelayPairing('r11'));
      setActiveRoute('relay');
      authStatus = 'reject';
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(StrictMode, null, createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'strict-1' }))),
        );
      });
      const details1 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      await act(async () => {
        details1.open = true;
        details1.dispatchEvent(new window.Event('toggle'));
      });
      const tokenInput1 = container.querySelector('input[type="password"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(tokenInput1, 'bad-relay-code');
      });
      const form1 = tokenInput1.closest('form') as HTMLFormElement;
      await act(async () => {
        form1.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Remount the gate under StrictMode (simulating IdentityBoundary key change after sign-in rejection).
      await act(async () => {
        root.render(
          createElement(StrictMode, null, createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'strict-2' }))),
        );
      });
      const alertAfterRemount = container.querySelector('[role="alert"]');
      expect(alertAfterRemount?.textContent).toContain('GoodVibes refused that code');

      // Control: an idle lifetime transition clears signInError cleanly.
      await act(async () => {
        invalidateClientLifetime();
      });
      await act(async () => {
        root.render(
          createElement(StrictMode, null, createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'strict-3' }))),
        );
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // 2. Finding 6: signOutEverywhere clears stale problem immediately at start, and successful sign-in
      //    clears both problem and unendedSignIns (so retryDaemonSignOut does not log out the new session).
      setActiveRoute('direct');
      let latestProblem: SignOutProblem | null = null;
      function SignOutProbe() {
        latestProblem = useSignOut().problem;
        return null;
      }
      await act(async () => {
        root.render(createElement(SignOutProbe));
      });

      logoutMode = 'fail';
      await act(async () => {
        await signOutEverywhere();
      });
      expect(latestProblem).not.toBeNull();
      expect(latestProblem!.error).toContain('500');

      // Starting a new sign-out clears the stale banner immediately before /logout settles.
      logoutMode = 'deferred-fail';
      const logoutArrived = new Promise<void>((resolve) => { deferredLogoutArrived = resolve; });
      let secondSignOut!: Promise<void>;
      await act(async () => {
        secondSignOut = signOutEverywhere();
        await logoutArrived;
      });
      expect(latestProblem).toBeNull();
      await act(async () => {
        releaseDeferredLogout!();
        await secondSignOut;
      });
      expect(latestProblem).not.toBeNull();

      // Successful direct login clears problem AND unendedSignIns.
      const callsBeforeLogin = logoutCalls;
      await act(async () => {
        await login('owner', 'password123');
      });
      expect(latestProblem).toBeNull();
      const retryAfterLogin = await retryDaemonSignOut();
      expect(retryAfterLogin).toEqual({ endedOnDaemon: true });
      expect(logoutCalls).toBe(callsBeforeLogin);

      // Successful relay setExplicitAuthToken also clears problem AND unendedSignIns; failed attempt does not.
      storeRelayPairing(makeTestRelayPairing('r11-b'));
      setActiveRoute('relay');
      logoutMode = 'fail';
      await act(async () => {
        await signOutEverywhere();
      });
      expect(latestProblem).not.toBeNull();
      authStatus = 'reject';
      await expect(setExplicitAuthToken('wrong-relay-token')).rejects.toThrow();
      expect(latestProblem).not.toBeNull();

      authStatus = 'accept';
      const callsBeforeRelaySignIn = logoutCalls;
      await act(async () => {
        await setExplicitAuthToken('good-relay-token');
      });
      expect(latestProblem).toBeNull();
      expect(await retryDaemonSignOut()).toEqual({ endedOnDaemon: true });
      expect(logoutCalls).toBe(callsBeforeRelaySignIn);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      setActiveRoute('direct');
      unpairRelay();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R12: useSignOut generation guard, SignedOutGate loginError isolation + relay confirm clear, and voice dictation epoch/abort/draftRef', async () => {
    const origFetch = globalThis.fetch;
    let logoutMode: 'ok' | 'fail' | 'deferred-fail' | 'deferred-ok' = 'ok';
    let loginMode: 'ok' | 'fail' = 'ok';
    let releaseDeferredLogout: (() => void) | null = null;
    let deferredLogoutArrived: (() => void) | null = null;
    let releaseDeferredStt: (() => void) | null = null;
    let deferredSttArrived: (() => void) | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/browser-session') || url.includes('/login')) {
        if (loginMode === 'fail') {
          return new Response(JSON.stringify({ error: 'Wrong password' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ authenticated: true, principalId: 'direct-user', username: 'owner', token: 'tok', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/logout')) {
        if (logoutMode === 'deferred-fail' || logoutMode === 'deferred-ok') {
          const mode = logoutMode;
          await new Promise<void>((resolve) => {
            releaseDeferredLogout = resolve;
            deferredLogoutArrived?.();
          });
          return mode === 'deferred-ok'
            ? new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
            : new Response(JSON.stringify({ error: 'daemon offline' }), { status: 500, headers: { 'content-type': 'application/json' } });
        }
        if (logoutMode === 'fail') {
          return new Response(JSON.stringify({ error: 'daemon offline' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/voice/stt') || url.includes('voice.stt')) {
        await new Promise<void>((resolve) => {
          releaseDeferredStt = resolve;
          deferredSttArrived?.();
        });
        return new Response(JSON.stringify({ text: 'late transcript' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/voice/status') || url.includes('voice.status')) {
        return new Response(JSON.stringify({ stt: { available: false }, tts: { available: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/config') || url.includes('config.get') || url.includes('/voice/wake/status') || url.includes('voice.wake.status') || url.includes('/pairing/posture') || url.includes('pairing.posture.get')) {
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const setInputValue = (input: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
      const proto = input instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origSpeech = (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const origAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const origOpenCaptureDesc = Object.getOwnPropertyDescriptor(micArbiter, 'openCapture');

    try {
      // 1. Finding 1: useSignOut generation guard prevents stale retry/signOut from resurrecting dismissed banner or unpairing a new relay.
      setActiveRoute('direct');
      let latestProblem: SignOutProblem | null = null;
      function SignOutProbe() {
        latestProblem = useSignOut().problem;
        return null;
      }
      await act(async () => { root.render(createElement(SignOutProbe)); });

      logoutMode = 'fail';
      await act(async () => { await signOutEverywhere(); });
      expect(latestProblem).not.toBeNull();

      logoutMode = 'deferred-fail';
      const retryArrived = new Promise<void>((resolve) => { deferredLogoutArrived = resolve; });
      let pendingRetry!: Promise<void>;
      await act(async () => {
        pendingRetry = retrySignOut();
        await retryArrived;
      });
      // User clicks "Leave it" while retry is in flight.
      await act(async () => { leaveSignOutUnended(); });
      expect(latestProblem).toBeNull();
      // Deferred retry now settles with failure -> must NOT resurrect the dismissed error banner.
      await act(async () => {
        releaseDeferredLogout!();
        await pendingRetry;
      });
      expect(latestProblem).toBeNull();

      // Stale signOut settling with endedOnDaemon:true after leaveSignOutUnended + new relay pairing must NOT unpair the new relay.
      const relayPayload = {
        protocol: RELAY_PROTOCOL_VERSION,
        relayUrl: 'wss://relay.example.test',
        rid: 'rid-r12-1',
        daemonPublicKey: 'C'.repeat(43),
        code: 'relay-r12-code-1',
      } as const;
      logoutMode = 'deferred-ok';
      const signOutArrived = new Promise<void>((resolve) => { deferredLogoutArrived = resolve; });
      let staleSignOut!: Promise<void>;
      await act(async () => {
        staleSignOut = signOutEverywhere();
        await signOutArrived;
      });
      await act(async () => { leaveSignOutUnended(); });
      storeRelayPairing(relayPayload);
      expect(getStoredRelayPairing()).not.toBeNull();
      await act(async () => {
        releaseDeferredLogout!();
        await staleSignOut;
      });
      expect(getStoredRelayPairing()).not.toBeNull();
      unpairRelay();

      // 2. Finding 2: SignedOutGate isolates loginMutation errors from tokenError and clears signInError on confirmRelayOffer.
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-1' })));
      });
      const details = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      await act(async () => {
        details.open = true;
        details.dispatchEvent(new window.Event('toggle'));
      });
      const pwdToggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Use a username and password')) as HTMLButtonElement;
      await act(async () => { pwdToggle.click(); });
      const userInput = container.querySelector('input[autocomplete="username"]') as HTMLInputElement;
      const passInput = container.querySelector('input[autocomplete="current-password"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(userInput, 'owner');
        setInputValue(passInput, 'wrong-password');
      });
      loginMode = 'fail';
      const pwdForm = passInput.closest('form') as HTMLFormElement;
      await act(async () => {
        pwdForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Remount the gate (as IdentityBoundary would): the password error must NEVER appear as tokenError under the paste-code input.
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-2' })));
      });
      const tokenFormAfterRemount = container.querySelector('form.signed-out-form') as HTMLFormElement;
      expect(tokenFormAfterRemount.querySelector('[role="alert"]')).toBeNull();

      // Confirming a relay offer clears any stored signInError before storeRelayPairing runs.
      const relayToggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Not on the same network')) as HTMLButtonElement;
      await act(async () => { relayToggle.click(); });
      const relayInput = container.querySelector('input[placeholder^="gvrelay1"]') as HTMLInputElement;
      const relayForm = relayInput.closest('form') as HTMLFormElement;
      await act(async () => {
        setInputValue(relayInput, encodeRelayPairingString(relayPayload));
      });
      await act(async () => {
        relayForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      const confirmBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Use this relay')) as HTMLButtonElement;
      expect(confirmBtn).toBeDefined();
      await act(async () => { confirmBtn.click(); });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'gate-3' })));
      });
      const pwdToggle3 = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Use a username and password')) as HTMLButtonElement;
      await act(async () => { pwdToggle3.click(); });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      unpairRelay();

      // 3. Finding 3: browser-speech start() try/catch + abort(), MicButton unmount abort, Composer draftRef, useVoiceInput epoch guard.
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({}) }, configurable: true });
      (window as unknown as { AudioContext?: unknown }).AudioContext = function FakeAudioContext() {};

      // 3a. browser-speech start() throwing reports via onEnd and returns undefined.
      (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = class ThrowingRecognition {
        lang = ''; interimResults = false; continuous = false;
        onresult: unknown = null; onerror: unknown = null; onend: unknown = null;
        start() { throw new Error('already started'); }
        stop() {}
      };
      const startFailures: Array<string | undefined> = [];
      expect(dictateWithBrowser(() => {}, (f) => startFailures.push(f))).toBeUndefined();
      expect(startFailures).toEqual(["The browser's speech recognition could not start (already started)."]);

      // 3b. browser-speech abort() nulls handlers, calls recognition.abort(), and suppresses late callbacks.
      type FakeRec = {
        lang: string; interimResults: boolean; continuous: boolean;
        onresult: ((e: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
        onerror: ((e: { error: string }) => void) | null;
        onend: (() => void) | null;
        abortedCount: number;
        start(): void; stop(): void; abort(): void;
      };
      const createdRecs: FakeRec[] = [];
      (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = class MockRecognition implements FakeRec {
        lang = ''; interimResults = false; continuous = false;
        onresult: FakeRec['onresult'] = null;
        onerror: FakeRec['onerror'] = null;
        onend: FakeRec['onend'] = null;
        abortedCount = 0;
        constructor() { createdRecs.push(this); }
        start() {}
        stop() { this.onend?.(); }
        abort() { this.abortedCount += 1; }
      };
      const abortedTexts: string[] = [];
      const abortedEnds: Array<string | undefined> = [];
      const activeDict = dictateWithBrowser((t) => abortedTexts.push(t), (f) => abortedEnds.push(f));
      expect(activeDict).toBeDefined();
      const rec0 = createdRecs.at(-1)!;
      rec0.onresult?.({ results: [{ isFinal: true, 0: { transcript: 'ignored' } }] });
      activeDict!.abort();
      expect(rec0.abortedCount).toBe(1);
      expect(rec0.onresult).toBeNull();
      expect(rec0.onend).toBeNull();
      expect(abortedTexts).toEqual([]);
      expect(abortedEnds).toEqual([]);

      // 3c. MicButton unmounting aborts active browser dictation.
      writeWebUiPreference('browserDictation', true);
      const micTexts: string[] = [];
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(MicButton, { onTranscript: (t) => micTexts.push(t) })));
      });
      const micBtn = container.querySelector('button.voice-mic-btn') as HTMLButtonElement;
      await act(async () => { micBtn.click(); });
      const micRec = createdRecs.at(-1)!;
      expect(micRec.abortedCount).toBe(0);
      await act(async () => { root.render(null); });
      expect(micRec.abortedCount).toBe(1);
      expect(micTexts).toEqual([]);

      // 3d. Composer uses draftRef so typing while dictating is not overwritten by a stale draft closure.
      let currentDraft = 'hello';
      function ComposerHarness() {
        const [draft, setDraft] = useState('hello');
        const composerRef = useRef<HTMLTextAreaElement | null>(null);
        const fileInputRef = useRef<HTMLInputElement | null>(null);
        currentDraft = draft;
        return createElement(Composer, {
          draft,
          attachedFiles: [],
          isSendPending: false,
          sendError: null,
          turnError: '',
          renameSessionError: null,
          selectModelError: null,
          composerRef,
          fileInputRef,
          onDraftChange: setDraft,
          onSubmit: (e) => e.preventDefault(),
          onComposerKeyDown: () => {},
          onFileSelection: () => {},
          onRemoveAttachedFile: () => {},
          modelPicker: {
            providers: [],
            pinned: [],
            recent: [],
            current: { registryKey: 'openai:gpt-5', effort: '', requestedEffort: '' },
            isDefault: true,
            pending: false,
            disabled: false,
            onPick: () => {},
            onMakeDefault: () => {},
            makeDefaultPending: false,
            onOpenSettings: () => {},
            onRefresh: async () => '',
          },
        });
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(ComposerHarness)));
      });
      const composerMicBtn = container.querySelector('button.voice-mic-btn') as HTMLButtonElement;
      await act(async () => { composerMicBtn.click(); });
      const composerRec = createdRecs.at(-1)!;
      const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
      await act(async () => { setInputValue(textarea, 'hello typed'); });
      expect(currentDraft).toBe('hello typed');
      await act(async () => {
        composerRec.onresult?.({ results: [{ isFinal: true, 0: { transcript: 'dictated' } }] });
        composerRec.onend?.();
      });
      expect(currentDraft).toBe('hello typed dictated');

      // 3e. useVoiceInput epoch guard drops in-flight transcription after cancel().
      let captureHandlers: AudioCaptureHandlers | null = null;
      const fakeOpenCapture: AudioCaptureOpener = async (_req, handlers) => {
        captureHandlers = handlers;
        return {
          label: 'fake-mic',
          deviceSelectable: false,
          stop: async () => {},
        };
      };
      Object.defineProperty(micArbiter, 'openCapture', { value: fakeOpenCapture, configurable: true, writable: true });
      const delivered: string[] = [];
      let voiceApi!: UseVoiceInputResult;
      function VoiceProbe() {
        voiceApi = useVoiceInput((text) => delivered.push(text));
        return null;
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(VoiceProbe)));
      });
      await act(async () => { await voiceApi.start(); });
      expect(voiceApi.phase).toBe('recording');
      captureHandlers!.onFrame(new Float32Array(1280).fill(500));
      const sttArrived = new Promise<void>((resolve) => { deferredSttArrived = resolve; });
      let stopPromise!: Promise<void>;
      await act(async () => {
        stopPromise = voiceApi.stopAndTranscribe();
        await sttArrived;
      });
      expect(voiceApi.phase).toBe('transcribing');
      // Cancel while STT is in flight -> epoch advances; late STT response must be dropped.
      await act(async () => { voiceApi.cancel(); });
      expect(voiceApi.phase).toBe('idle');
      await act(async () => {
        releaseDeferredStt!();
        await stopPromise;
      });
      expect(delivered).toEqual([]);
      expect(voiceApi.phase).toBe('idle');
    } finally {
      if (origOpenCaptureDesc) Object.defineProperty(micArbiter, 'openCapture', origOpenCaptureDesc);
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origMediaDevices) Object.defineProperty(navigator, 'mediaDevices', origMediaDevices);
      (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = origSpeech;
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioContext;
      await act(async () => { root.unmount(); });
      container.remove();
      setActiveRoute('direct');
      unpairRelay();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R13: SignedOutGate reveals scanned/pasted relay offers and failed/remounted password logins; StepUpSettings and PairingHandoffOffers guard async steps with ClientLifetime', async () => {
    const origFetch = globalThis.fetch;
    const calledRequests: Array<{ method: string; url: string }> = [];
    let releaseRemoveRpc: (() => void) | null = null;
    let removeRpcArrived: (() => void) | null = null;
    let releaseHandoffRpc: (() => void) | null = null;
    let handoffRpcArrived: (() => void) | null = null;
    let deferHandoff = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calledRequests.push({ method, url });
      if (url.includes('/api/browser-session') || url.includes('/login')) {
        return new Response(JSON.stringify({ error: 'Wrong password' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/stepup/credentials') && method === 'GET') {
        return new Response(JSON.stringify({
          credentials: [{ credentialId: 'cred-alice-1', label: 'Alice key', createdAt: 1, signCount: 0 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/stepup/credentials') && method === 'POST') {
        return new Response(JSON.stringify({
          credential: { credentialId: 'cred-new', label: 'New key', createdAt: 2, signCount: 0 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/stepup/credentials/') && method === 'DELETE') {
        await new Promise<void>((resolve) => {
          releaseRemoveRpc = resolve;
          removeRpcArrived?.();
        });
        return new Response(JSON.stringify({ credentialId: 'cred-alice-1', removed: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('pairing.handoff.complete')) {
        if (deferHandoff) {
          await new Promise<void>((resolve) => {
            releaseHandoffRpc = resolve;
            handoffRpcArrived?.();
          });
        }
        return new Response(JSON.stringify({
          results: [{ kind: 'passkey', status: 'completed' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const setInputValue = (input: HTMLInputElement, value: string): void => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    const makeFakeWebAuthnCredential = (rawIdBytes: number[]): PublicKeyCredential => {
      const authData = new ArrayBuffer(64);
      const bytes = new Uint8Array(authData);
      const view = new DataView(authData);
      bytes[32] = 0x41; // UP + AT flags
      view.setUint16(53, 4, false); // credIdLen = 4
      bytes.set([0xa5, 0x01, 0x02, 0x03, 0x04], 59); // COSE key bytes
      return {
        rawId: new Uint8Array(rawIdBytes).buffer,
        response: { getAuthenticatorData: () => authData },
      } as unknown as PublicKeyCredential;
    };

    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origCredentialsDesc = Object.getOwnPropertyDescriptor(navigator, 'credentials');
    const origPublicKeyCredential = (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential;

    try {
      // 1. Finding 1: SignedOutGate opens both disclosure and relay/password sections for scanned/pasted relay & failed/remounted password logins.
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      invalidateClientLifetime();
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'r13-gate-1' })));
      });
      const details1 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(details1.open).toBe(false);

      // 1a. Relay payload handled while disclosure is closed opens both `otherWaysOpen` and `showRelayPaste` so the offer is visible.
      const relayCode = encodeRelayPairingString({
        protocol: RELAY_PROTOCOL_VERSION,
        relayUrl: 'wss://relay.example.test',
        rid: 'rid-r13-1',
        daemonPublicKey: 'D'.repeat(43),
        code: 'relay-r13-code-1',
      });
      const tokenInput1 = container.querySelector('input[type="password"]') as HTMLInputElement;
      const tokenForm1 = tokenInput1.closest('form') as HTMLFormElement;
      await act(async () => {
        setInputValue(tokenInput1, relayCode);
      });
      await act(async () => {
        tokenForm1.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(details1.open).toBe(true);
      expect(container.textContent).toContain('Use this relay');

      // Reset cleanly, then test password QR payload failing while both disclosure and password form are closed.
      await act(async () => { invalidateClientLifetime(); });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'r13-gate-2' })));
      });
      const details2 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(details2.open).toBe(false);
      expect(container.querySelector('input[autocomplete="current-password"]')).toBeNull();
      const tokenInput2 = container.querySelector('input[type="password"]') as HTMLInputElement;
      const tokenForm2 = tokenInput2.closest('form') as HTMLFormElement;
      await act(async () => {
        setInputValue(tokenInput2, JSON.stringify({ username: 'owner', password: 'wrong-password' }));
      });
      await act(async () => {
        tokenForm2.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(details2.open).toBe(true);
      expect(container.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Wrong password');

      // 1b. Remounting after password failure keeps both disclosure and password form open with the error visible.
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'r13-gate-3' })));
      });
      const details3 = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(details3.open).toBe(true);
      expect(container.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Wrong password');

      // Idle lifetime invalidation resets showPasswordOpenNow as well as otherWaysOpenNow.
      await act(async () => { invalidateClientLifetime(); });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(SignedOutGate, { key: 'r13-gate-4' })));
      });
      expect((container.querySelector('details.signed-out-other') as HTMLDetailsElement).open).toBe(false);
      expect(container.querySelector('input[autocomplete="current-password"]')).toBeNull();

      // 2. Finding 4: StepUpSettings & PairingHandoffOffers drop stale async completions after ClientLifetime invalidation.
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = function FakePublicKeyCredential() {};
      let releaseCreate: ((cred: PublicKeyCredential) => void) | null = null;
      let createArrived: (() => void) | null = null;
      Object.defineProperty(navigator, 'credentials', {
        configurable: true,
        value: {
          create: () => new Promise<PublicKeyCredential>((resolve) => {
            releaseCreate = resolve;
            createArrived?.();
          }),
          get: async () => null,
        },
      });

      // 2a. StepUpSettings: lifetime change during registerPasskey prevents calling stepup.credentials.register or writing Bob's storage.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      await act(async () => {
        root.render(createElement(ToastProvider, null, createElement(StepUpSettings, { key: 'stepup-1' })));
        await Promise.resolve();
        await Promise.resolve();
      });
      calledRequests.length = 0;
      const createWait1 = new Promise<void>((resolve) => { createArrived = resolve; });
      const registerBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Register a passkey'),
      ) as HTMLButtonElement;
      expect(registerBtn).toBeDefined();
      await act(async () => {
        registerBtn.click();
        await createWait1;
      });
      // Switch to Bob while OS WebAuthn prompt is open.
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      await act(async () => {
        releaseCreate!(makeFakeWebAuthnCredential([10, 20, 30, 40]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calledRequests.some((r) => r.method === 'POST' && r.url.includes('/api/stepup/credentials'))).toBe(false);
      expect(getRegisteredCredential()).toBeNull();

      // 2b. StepUpSettings: lifetime change during removeCredential does not clear Bob's stored credential or trigger refresh.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      setRegisteredCredential({ credentialId: 'cred-alice-1', label: 'Alice key', registeredAt: 1 });
      await act(async () => {
        root.render(createElement(ToastProvider, null, createElement(StepUpSettings, { key: 'stepup-2' })));
        await Promise.resolve();
        await Promise.resolve();
      });
      const removeWait = new Promise<void>((resolve) => { removeRpcArrived = resolve; });
      const removeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Remove') as HTMLButtonElement;
      expect(removeBtn).toBeDefined();
      calledRequests.length = 0;
      await act(async () => {
        removeBtn.click();
        await removeWait;
      });
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      setRegisteredCredential({ credentialId: 'cred-bob-1', label: 'Bob key', registeredAt: 2 });
      const callsBeforeRemoveResolve = calledRequests.length;
      await act(async () => {
        releaseRemoveRpc!();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getRegisteredCredential()?.credentialId).toBe('cred-bob-1');
      expect(calledRequests.slice(callsBeforeRemoveResolve).some((r) => r.method === 'GET' && r.url.includes('/api/stepup/credentials'))).toBe(false);

      // 2c. PairingHandoffOffers: lifetime change during registerPasskey prevents calling pairing.handoff.complete.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      calledRequests.length = 0;
      await act(async () => {
        root.render(createElement(PairingHandoffOffers, { key: 'handoff-1', offers: ['passkey'], onDone: () => {} }));
      });
      const createWait2 = new Promise<void>((resolve) => { createArrived = resolve; });
      const continueBtn1 = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Continue') as HTMLButtonElement;
      await act(async () => {
        continueBtn1.click();
        await createWait2;
      });
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      clearRegisteredCredential();
      await act(async () => {
        releaseCreate!(makeFakeWebAuthnCredential([50, 60, 70, 80]));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calledRequests.some((r) => r.url.includes('pairing.handoff.complete'))).toBe(false);
      expect(getRegisteredCredential()).toBeNull();

      // 2d. PairingHandoffOffers: lifetime change while pairing.handoff.complete is in flight prevents writing Alice's passkey id into Bob's storage.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      deferHandoff = true;
      await act(async () => {
        root.render(createElement(PairingHandoffOffers, { key: 'handoff-2', offers: ['passkey'], onDone: () => {} }));
      });
      const createWait3 = new Promise<void>((resolve) => { createArrived = resolve; });
      const handoffWait = new Promise<void>((resolve) => { handoffRpcArrived = resolve; });
      const continueBtn2 = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Continue') as HTMLButtonElement;
      await act(async () => {
        continueBtn2.click();
        await createWait3;
      });
      await act(async () => {
        releaseCreate!(makeFakeWebAuthnCredential([90, 91, 92, 93]));
        await handoffWait;
      });
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      clearRegisteredCredential();
      await act(async () => {
        releaseHandoffRpc!();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getRegisteredCredential()).toBeNull();
    } finally {
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origCredentialsDesc) Object.defineProperty(navigator, 'credentials', origCredentialsDesc);
      (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = origPublicKeyCredential;
      await act(async () => { root.unmount(); });
      container.remove();
      setActiveRoute('direct');
      unpairRelay();
      setIdentityCookie(null);
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R14: SignedOutGate reveals refused relay errors on mounted gate without blocking manual collapse, push-client/NotificationSettings guard ClientLifetime, and useDaemonReceipts never acks after lifetime change', async () => {
    const origFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    let releaseAuth: (() => void) | null = null;
    let authArrived: (() => void) | null = null;
    let deferAuth = true;
    let releasePushList: (() => void) | null = null;
    let pushListArrived: (() => void) | null = null;
    let deferPushList = false;
    let releaseReconcile: (() => void) | null = null;
    let reconcileArrived: (() => void) | null = null;
    let releasePeek: (() => void) | null = null;
    let peekArrived: (() => void) | null = null;
    let deferPeek = false;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.includes('/api/control-plane/auth')) {
        if (deferAuth) {
          await new Promise<void>((resolve) => {
            releaseAuth = resolve;
            authArrived?.();
          });
        }
        return new Response(JSON.stringify({ authenticated: false, authMode: 'invalid' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('push.vapid.get') || url.includes('/push/vapid')) {
        return new Response(JSON.stringify({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('push.subscriptions.list') || url.includes('/api/push/subscriptions')) {
        if (deferPushList) {
          await new Promise<void>((resolve) => {
            releasePushList = resolve;
            pushListArrived?.();
          });
        }
        return new Response(JSON.stringify({ subscriptions: [{ id: 'sub-host-1', deviceId: 'dev-1', endpointOrigin: 'https://push.example', createdAt: 1 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('push.subscriptions.reconcile') || url.includes('/push/reconcile')) {
        await new Promise<void>((resolve) => {
          releaseReconcile = resolve;
          reconcileArrived?.();
        });
        return new Response(JSON.stringify({
          drift: 'unchanged',
          subscription: { id: 'sub-reconciled-alice', deviceId: 'dev-1', endpointOrigin: 'https://push.example', createdAt: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('control.status') || url.includes('/control/status') || url.includes('receipts=')) {
        if (url.includes('receipts=peek') || (!url.includes('ack') && deferPeek)) {
          if (deferPeek) {
            await new Promise<void>((resolve) => {
              releasePeek = resolve;
              peekArrived?.();
            });
          }
          return new Response(JSON.stringify({
            receipts: [{ id: 'rcpt-1', text: 'Daemon restarted', at: 1_700_000_000_000 }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const setInputValue = (input: HTMLInputElement, value: string): void => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };

    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origNotification = (window as unknown as { Notification?: unknown }).Notification;
    const origPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
    const origServiceWorkerDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

    try {
      // 1. Finding 1: SignedOutGate opens collapsed <details> when a refused relay sign-in arrives on an already-mounted gate,
      //    and still allows the operator to manually collapse <details> afterward.
      installTestRelayFetch((input, init) => globalThis.fetch(input, init));
      storeRelayPairing(makeTestRelayPairing('r14'));
      setActiveRoute('relay');
      invalidateClientLifetime();
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function IdentityKeyedGate() {
        const [gen, setGen] = useState(0);
        useEffect(() => subscribeClientLifetime(() => setGen((n) => n + 1)), []);
        return createElement(SignedOutGate, { key: `id-gate-${gen}` });
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(IdentityKeyedGate)));
      });
      const tokenInput = container.querySelector('input[type="password"]') as HTMLInputElement;
      const tokenForm = tokenInput.closest('form') as HTMLFormElement;
      await act(async () => {
        setInputValue(tokenInput, 'bad-relay-qr-token');
      });
      const authWait = new Promise<void>((resolve) => { authArrived = resolve; });
      await act(async () => {
        tokenForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await authWait;
      });
      // Simulate the QR scan state where the remounted gate has empty typedToken and collapsed <details> before auth rejects.
      const detailsMid = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      const inputMid = container.querySelector('input[type="password"]') as HTMLInputElement;
      await act(async () => {
        setInputValue(inputMid, '');
        detailsMid.open = false;
        detailsMid.dispatchEvent(new window.Event('toggle'));
      });
      expect(detailsMid.open).toBe(false);
      // Now relay auth rejects -> tokenStore rolls back (remounting gate with closed <details>) -> validateSignIn catch sets signInError.
      await act(async () => {
        releaseAuth!();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const detailsAfterError = container.querySelector('details.signed-out-other') as HTMLDetailsElement;
      expect(detailsAfterError.open).toBe(true);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('GoodVibes refused that code');

      // Manual collapse afterward stays collapsed instead of snapping back open.
      await act(async () => {
        detailsAfterError.open = false;
        detailsAfterError.dispatchEvent(new window.Event('toggle'));
      });
      expect(detailsAfterError.open).toBe(false);
      deferAuth = false;
      await act(async () => {
        root.render(null);
      });
      qc.clear();

      // 2. Finding 2: push-client.ts async ceremonies and NotificationSettings guard against ClientLifetime changes.
      setActiveRoute('direct');
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      (window as unknown as { PushManager?: unknown }).PushManager = function FakePushManager() {};
      let releasePermission: ((p: NotificationPermission) => void) | null = null;
      let permissionArrived: (() => void) | null = null;
      const FakeNotification = Object.assign(function FakeNotification() {}, {
        permission: 'default' as NotificationPermission,
        requestPermission: () => new Promise<NotificationPermission>((resolve) => {
          releasePermission = resolve;
          permissionArrived?.();
        }),
      });
      (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
      let activeBrowserSub: {
        toJSON: () => PushSubscriptionJSON;
        unsubscribe: () => Promise<boolean>;
      } | null = null;
      let browserUnsubCalls = 0;
      const fakeRegistration = {
        pushManager: {
          getSubscription: async () => activeBrowserSub,
          subscribe: async () => activeBrowserSub!,
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { ready: Promise.resolve(fakeRegistration) },
      });

      // 2a. subscribeToPush aborts cleanly when lifetime changes during Notification.requestPermission (no daemon RPC, no localStorage write).
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      window.localStorage.clear();
      calledUrls.length = 0;
      const permWait = new Promise<void>((resolve) => { permissionArrived = resolve; });
      const staleSubPromise = subscribeToPush();
      await permWait;
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      releasePermission!('granted');
      await expect(staleSubPromise).rejects.toThrow('Sign-in changed');
      expect(calledUrls.some((u) => u.includes('push'))).toBe(false);
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriptionId')).toBeNull();
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBeNull();

      // 2b. reconcilePushSubscriptionOnOpen drops stale push.reconcile result after lifetime change without overwriting Bob's localStorage.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      window.localStorage.setItem('goodvibes.webui.push.subscriber', 'alice');
      window.localStorage.setItem('goodvibes.webui.push.subscriptionId', 'sub-bob-keep');
      activeBrowserSub = {
        toJSON: () => ({ endpoint: 'https://push.example/ep-1', keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }),
        unsubscribe: async () => { browserUnsubCalls += 1; return true; },
      };
      const reconcileWait = new Promise<void>((resolve) => { reconcileArrived = resolve; });
      const reconcilePromise = reconcilePushSubscriptionOnOpen();
      await reconcileWait;
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      window.localStorage.setItem('goodvibes.webui.push.subscriber', 'bob');
      releaseReconcile!();
      expect(await reconcilePromise).toEqual({ drift: 'not-subscribed', subscription: null });
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriptionId')).toBe('sub-bob-keep');
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBe('bob');

      // 2c. unsubscribeFromPush stops after push.list when lifetime changes (no push.unsubscribe, no localStorage clobber).
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      activeBrowserSub = null;
      deferPushList = true;
      calledUrls.length = 0;
      const listWait = new Promise<void>((resolve) => { pushListArrived = resolve; });
      const unsubPromise = unsubscribeFromPush();
      await listWait;
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      window.localStorage.setItem('goodvibes.webui.push.subscriptionId', 'sub-bob-live');
      window.localStorage.setItem('goodvibes.webui.push.subscriber', 'bob');
      releasePushList!();
      await unsubPromise;
      expect(calledUrls.some((u) => u.includes('unsubscribe') || u.includes('sub-host-1'))).toBe(false);
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriptionId')).toBe('sub-bob-live');
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBe('bob');
      deferPushList = false;

      // 2d. sendTestPush rejects when lifetime changes during push.list before calling verify.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      window.localStorage.removeItem('goodvibes.webui.push.subscriptionId');
      deferPushList = true;
      calledUrls.length = 0;
      const testListWait = new Promise<void>((resolve) => { pushListArrived = resolve; });
      const testPushPromise = sendTestPush();
      await testListWait;
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      releasePushList!();
      await expect(testPushPromise).rejects.toThrow('Sign-in changed');
      expect(calledUrls.some((u) => u.includes('verify'))).toBe(false);
      deferPushList = false;

      // 2e. Control: releasePushAtSignOut remains unblocked at sign-out and drops the browser subscription.
      window.localStorage.clear();
      browserUnsubCalls = 0;
      activeBrowserSub = {
        toJSON: () => ({ endpoint: 'https://push.example/ep-2', keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }),
        unsubscribe: async () => { browserUnsubCalls += 1; return true; },
      };
      await releasePushAtSignOut();
      expect(browserUnsubCalls).toBe(1);
      activeBrowserSub = null;

      // 2f. NotificationSettings suppresses stale mutation toasts when ClientLifetime changes mid-mutation.
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      window.localStorage.clear();
      const notifQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      notifQc.setQueryData(['push', 'registration'], { browserSubscribed: false, registered: null, removalPending: false });
      notifQc.setQueryData(['push', 'subscriptions'], { subscriptions: [] });
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: notifQc },
            createElement(ToastProvider, null, createElement(NotificationSettings)),
          ),
        );
      });
      const enableBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Turn on notifications'),
      ) as HTMLButtonElement;
      expect(enableBtn).toBeDefined();
      const notifPermWait = new Promise<void>((resolve) => { permissionArrived = resolve; });
      await act(async () => {
        enableBtn.click();
        await notifPermWait;
      });
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      await act(async () => {
        releasePermission!('granted');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).not.toContain('Could not enable notifications');
      expect(document.body.textContent).not.toContain('Notifications on');
      notifQc.clear();

      // 3. Finding 3: useDaemonReceipts does NOT ack or surface receipts after ClientLifetime invalidation,
      //    while still surfacing and acking cleanly under React StrictMode within the same ClientLifetime.
      let latestReceipts: DaemonReceiptsState | null = null;
      function ReceiptsProbe() {
        latestReceipts = useDaemonReceipts(true, true);
        return null;
      }
      setIdentityCookie('alice', 'gen-alice');
      invalidateClientLifetime();
      calledUrls.length = 0;
      deferPeek = true;
      const peekWait = new Promise<void>((resolve) => { peekArrived = resolve; });
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(ReceiptsProbe, { key: 'rcpt-stale' })));
      });
      await peekWait;
      // Sign out / switch lifetime while peek is in flight.
      setIdentityCookie('bob', 'gen-bob');
      invalidateClientLifetime();
      await act(async () => {
        releasePeek!();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestReceipts!.receipts).toEqual([]);
      expect(calledUrls.some((u) => u.includes('ack') || u.includes('rcpt-1'))).toBe(false);

      // Control: StrictMode within the SAME lifetime surfaces receipts and sends ack.
      calledUrls.length = 0;
      deferPeek = false;
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(ReceiptsProbe, { key: 'rcpt-live' })));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestReceipts!.receipts).toHaveLength(1);
      expect(latestReceipts!.receipts[0]?.id).toBe('rcpt-1');
      expect(calledUrls.some((u) => u.includes('receipts=ack') || u.includes('rcpt-1'))).toBe(true);
    } finally {
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origServiceWorkerDesc) Object.defineProperty(navigator, 'serviceWorker', origServiceWorkerDesc);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
      (window as unknown as { Notification?: unknown }).Notification = origNotification;
      (window as unknown as { PushManager?: unknown }).PushManager = origPushManager;
      await act(async () => { root.unmount(); });
      container.remove();
      setActiveRoute('direct');
      unpairRelay();
      setIdentityCookie(null);
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('hostedSessionDetachBeacon suppresses direct fetch on relay route so live relay bearer token never leaks un-tunnelled', async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      await tokenStore.setToken('relay-detach-bearer-sample');
      setActiveRoute('relay');
      hostedSessionDetachBeacon('sess-relay-1', 'client-relay-1');
      expect(calls).toHaveLength(0);

      // Control: on direct route, keepalive detach fires with credentials:'include' and NO Authorization header even if a relay bearer is held.
      setActiveRoute('direct');
      hostedSessionDetachBeacon('sess-direct-1', 'client-direct-1');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toContain('/api/control-plane/methods/sessions.hosted.detach/invoke');
      expect(calls[0]?.init?.keepalive).toBe(true);
      expect(calls[0]?.init?.credentials).toBe('include');
      expect(new Headers(calls[0]?.init?.headers).get('Authorization')).toBeNull();
      expect(calls[0]?.init?.body).toBe(JSON.stringify({ body: { sessionId: 'sess-direct-1', clientId: 'client-direct-1' } }));
    } finally {
      setActiveRoute('direct');
      await tokenStore.clearToken();
      globalThis.fetch = origFetch;
    }
  });

  test('R16 C-1: unpairRelay and storeRelayPairing clear the in-memory relay bearer before lifetime or route listeners fire', async () => {
    const origFetch = globalThis.fetch;
    const directCalls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      directCalls.push({ url, auth: headers.get('Authorization') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const pairingA = {
      protocol: RELAY_PROTOCOL_VERSION,
      relayUrl: 'wss://relay-a.example.test',
      rid: 'rid-daemon-a',
      daemonPublicKey: 'pk-daemon-a-00000000000000000000000000000000',
      code: 'relay-code-daemon-a',
    } as const;
    const pairingB = {
      protocol: RELAY_PROTOCOL_VERSION,
      relayUrl: 'wss://relay-b.example.test',
      rid: 'rid-daemon-b',
      daemonPublicKey: 'pk-daemon-b-11111111111111111111111111111111',
      code: 'relay-code-daemon-b',
    } as const;

    const observations: Array<{ event: string; hasSignIn: boolean; bearer: string | null }> = [];
    const unsubLifetime = subscribeClientLifetime(() => {
      observations.push({ event: 'lifetime', hasSignIn: hasSignInSync(), bearer: heldBearerSync() });
    });
    const unsubRoute = subscribeActiveRoute(() => {
      observations.push({ event: 'route', hasSignIn: hasSignInSync(), bearer: heldBearerSync() });
    });

    try {
      setIdentityCookie(null);

      // Vector A: signed in over relay -> unpairRelay() clears bearer BEFORE lifetime & route listeners fire,
      // and subsequent direct-route detach beacon carries no Authorization header.
      storeRelayPairing(pairingA);
      await tokenStore.setToken('daemon-a-live-bearer');
      setActiveRoute('relay');
      observations.length = 0;

      unpairRelay();

      expect(getStoredRelayPairing()).toBeNull();
      expect(hasSignInSync()).toBe(false);
      expect(heldBearerSync()).toBeNull();
      expect(await tokenStore.getToken()).toBeNull();
      expect(observations).toEqual([
        { event: 'lifetime', hasSignIn: false, bearer: null },
        { event: 'route', hasSignIn: false, bearer: null },
      ]);
      hostedSessionDetachBeacon('sess-after-unpair', 'client-after-unpair');
      expect(directCalls).toHaveLength(1);
      expect(directCalls[0]?.auth).toBeNull();

      // Vector A2: unpairRelay() still clears a held bearer even if heldPairing was already null.
      await tokenStore.setToken('orphan-relay-bearer');
      setActiveRoute('relay');
      observations.length = 0;
      unpairRelay();
      expect(hasSignInSync()).toBe(false);
      expect(heldBearerSync()).toBeNull();
      expect(observations).toEqual([
        { event: 'lifetime', hasSignIn: false, bearer: null },
        { event: 'route', hasSignIn: false, bearer: null },
      ]);

      // Vector B: replacing Daemon A's pairing with Daemon B clears Daemon A's bearer BEFORE lifetime listeners fire.
      storeRelayPairing(pairingA);
      await tokenStore.setToken('daemon-a-bearer-for-replace');
      // Control: re-storing the exact same pairing is a no-op and preserves the bearer.
      storeRelayPairing({ ...pairingA });
      expect(heldBearerSync()).toBe('daemon-a-bearer-for-replace');

      observations.length = 0;
      storeRelayPairing(pairingB);
      expect(hasSignInSync()).toBe(false);
      expect(heldBearerSync()).toBeNull();
      expect(await tokenStore.getToken()).toBeNull();
      expect(observations).toEqual([
        { event: 'lifetime', hasSignIn: false, bearer: null },
      ]);
    } finally {
      unsubLifetime();
      unsubRoute();
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      globalThis.fetch = origFetch;
    }
  });

  test('R17 C-1/C-2/C-7: relay unendedSignIns isolation, pairing-change sign-in superseding, and probeConnection unpair guard', async () => {
    const origFetch = globalThis.fetch;
    const directCalls: Array<{ url: string; auth: string | null }> = [];
    let deferLogin = false;
    let releaseLogin: (() => void) | null = null;
    let loginArrived: (() => void) | null = null;
    let deferAuth = false;
    let releaseAuth: (() => void) | null = null;
    let authArrived: (() => void) | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      directCalls.push({ url, auth: headers.get('Authorization') });
      if (url.includes('/login')) {
        if (deferLogin) {
          await new Promise<void>((resolve) => {
            releaseLogin = resolve;
            loginArrived?.();
          });
        }
        return new Response(
          JSON.stringify({ authenticated: true, token: 'daemon-a-superseded-bearer', username: 'owner', expiresAt: Date.now() + 60_000 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/control-plane/auth')) {
        if (deferAuth) {
          await new Promise<void>((resolve) => {
            releaseAuth = resolve;
            authArrived?.();
          });
        }
        return new Response(
          JSON.stringify({ authenticated: true, principalId: 'owner' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const pairingA = {
      protocol: RELAY_PROTOCOL_VERSION,
      relayUrl: 'wss://127.0.0.1:1',
      rid: 'rid-r17-a',
      daemonPublicKey: 'pk-r17-a-00000000000000000000000000000000000',
      code: 'relay-code-r17-a',
    } as const;
    const pairingB = {
      protocol: RELAY_PROTOCOL_VERSION,
      relayUrl: 'wss://127.0.0.1:2',
      rid: 'rid-r17-b',
      daemonPublicKey: 'pk-r17-b-11111111111111111111111111111111111',
      code: 'relay-code-r17-b',
    } as const;

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      let latestProblem: SignOutProblem | null = null;
      function SignOutProbe() {
        latestProblem = useSignOut().problem;
        return null;
      }
      await act(async () => {
        root.render(createElement(SignOutProbe));
      });

      // 1. C-1: Failed relay sign-out on Daemon A must NEVER transmit Daemon A's bearer to direct origin
      //    when route switches to direct, and pairing Daemon B clears problem + unendedSignIns without wiping Daemon B.
      setIdentityCookie(null);
      storeRelayPairing(pairingA);
      await tokenStore.setToken('daemon-a-live-bearer-1');
      setActiveRoute('relay');
      directCalls.length = 0;

      await act(async () => {
        await signOutEverywhere();
      });
      expect(latestProblem).not.toBeNull();
      expect(directCalls.some((c) => c.auth === 'Bearer daemon-a-live-bearer-1')).toBe(false);

      // Route switches to direct while pairingA is still held -> retryDaemonSignOut retries via pairingA's relay client
      // (NEVER calling direct origin) and honestly reports failure while pairingA is unreachable.
      setActiveRoute('direct');
      directCalls.length = 0;
      const retryWhileUnreachable = await retryDaemonSignOut();
      expect(retryWhileUnreachable.endedOnDaemon).toBe(false);
      expect(directCalls).toEqual([]);

      // Re-create failed sign-out on Daemon A, then pair Daemon B -> problem clears and retrySignOut leaves Daemon B intact.
      storeRelayPairing(pairingA);
      await tokenStore.setToken('daemon-a-live-bearer-2');
      setActiveRoute('relay');
      await act(async () => {
        await signOutEverywhere();
      });
      expect(latestProblem).not.toBeNull();

      await act(async () => {
        storeRelayPairing(pairingB);
      });
      expect(latestProblem).toBeNull();
      expect(getStoredRelayPairing()?.rid).toBe('rid-r17-b');
      directCalls.length = 0;
      await act(async () => {
        await retrySignOut();
      });
      expect(getStoredRelayPairing()?.rid).toBe('rid-r17-b');
      expect(directCalls).toEqual([]);

      // 2. C-2: Relay pairing replacement / unpair supersedes in-flight login() and setExplicitAuthToken(),
      //    never committing Daemon A's bearer into tokenStore and never sending POST /logout to Daemon B/direct.
      const relayCalls: Array<{ url: string; auth: string | null }> = [];
      installTestRelayFetch(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        relayCalls.push({ url, auth: headers.get('Authorization') });
        if (url.includes('/login')) {
          if (deferLogin) {
            await new Promise<void>((resolve) => {
              releaseLogin = resolve;
              loginArrived?.();
            });
          }
          return new Response(
            JSON.stringify({ authenticated: true, token: 'daemon-a-superseded-bearer', username: 'owner', expiresAt: Date.now() + 60_000 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/control-plane/auth')) {
          if (deferAuth) {
            await new Promise<void>((resolve) => {
              releaseAuth = resolve;
              authArrived?.();
            });
          }
          return new Response(
            JSON.stringify({ authenticated: true, principalId: 'owner' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      });

      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      deferLogin = true;
      directCalls.length = 0;
      relayCalls.length = 0;
      const loginWait = new Promise<void>((resolve) => { loginArrived = resolve; });
      const inflightLogin = login('owner', 'password123');
      await loginWait;
      storeRelayPairing(pairingB);
      releaseLogin!();
      await expect(inflightLogin).rejects.toMatchObject({ category: 'superseded' });
      expect(await tokenStore.getToken()).toBeNull();
      expect(directCalls).toEqual([]);
      expect(relayCalls.some((c) => c.url.includes('/logout'))).toBe(false);
      deferLogin = false;

      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      deferAuth = true;
      const authWait = new Promise<void>((resolve) => { authArrived = resolve; });
      const inflightCode = setExplicitAuthToken('daemon-a-code-token');
      await authWait;
      storeRelayPairing(pairingB);
      releaseAuth!();
      await expect(inflightCode).rejects.toMatchObject({ category: 'superseded' });
      expect(await tokenStore.getToken()).toBeNull();
      expect(directCalls).toEqual([]);
      deferAuth = false;
      setRelayClientFactoryForTest(null);

      // 3. C-7: unpairRelay() mid-probeConnection prevents activeRoute/lastAnsweredRoute from becoming 'relay'.
      storeRelayPairing(pairingA);
      setActiveRoute('direct');
      let relayReadyCount = 0;
      const probeResult = await probeConnection(async () => {
        unpairRelay();
        return { ok: false, latencyMs: null };
      }, () => {
        relayReadyCount += 1;
      });
      expect(probeResult).toEqual({ route: null, latencyMs: null });
      expect(getActiveRoute()).toBe('direct');
      expect(relayReadyCount).toBe(0);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R18 C-1 & C-2: relay route isolates account storage & place-project from direct cookie and reconciles push across route/account transitions', async () => {
    const origFetch = globalThis.fetch;
    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origNotification = (window as unknown as { Notification?: unknown }).Notification;
    const origPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
    const origServiceWorkerDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

    let endpointSeq = 0;
    let browserUnsubCalls = 0;
    let browserSubCalls = 0;
    let activeBrowserSub: {
      readonly endpoint: string;
      toJSON: () => PushSubscriptionJSON;
      unsubscribe: () => Promise<boolean>;
    } | null = null;
    const currentEndpoint = (): string | undefined => activeBrowserSub?.endpoint;
    const makeBrowserSub = () => {
      endpointSeq += 1;
      const endpoint = `https://push.example/r18-ep-${endpointSeq}`;
      return {
        endpoint,
        toJSON: () => ({ endpoint, keys: { p256dh: `p256dh-${endpointSeq}`, auth: `auth-${endpointSeq}` } }),
        unsubscribe: async () => {
          browserUnsubCalls += 1;
          activeBrowserSub = null;
          return true;
        },
      };
    };

    const pushRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      let body: Record<string, unknown> = {};
      if (typeof init?.body === 'string') {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { /* ignore */ }
      }
      if (url.includes('push')) pushRequests.push({ url, body });
      if (url.includes('push.vapid.get') || url.includes('/push/vapid')) {
        return new Response(
          JSON.stringify({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('push.subscriptions.reconcile') || url.includes('/push/reconcile')) {
        return new Response(
          JSON.stringify({
            drift: 'unchanged',
            subscription: { id: `sub-reconcile-${endpointSeq}`, deviceId: 'dev-r18', endpointOrigin: 'https://push.example', createdAt: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('push.subscriptions.create') || url.includes('/api/push/subscriptions')) {
        return new Response(
          JSON.stringify({
            subscription: { id: `sub-create-${endpointSeq}`, deviceId: 'dev-r18', endpointOrigin: 'https://push.example', createdAt: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      // --- C-1: Direct-route cookie must NEVER override active relay route storage or leak into place-project ---
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-r18');
      invalidateClientLifetime();
      window.localStorage.clear();
      window.sessionStorage.clear();

      const aliceReceipt = makeReceipt({ snapshotId: 'snap-alice-r18', receivedAt: 1001 });
      savePersistedReceipts('sess-r18', [aliceReceipt]);
      writeThemePreferences({ theme: 'dark', density: 'compact' });
      chooseProject('/direct/alice');
      expect(accountStorage()).toBe(window.localStorage);
      expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@alice');
      expect(lastChosenProject()).toBe('/direct/alice');

      // Switching to relay while signed out on relay (with Alice's direct cookie STILL present) must isolate to @nobody.
      setActiveRoute('relay');
      expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@nobody');
      expect(loadPersistedReceipts('sess-r18')).toEqual([]);
      expect(lastChosenProject()).toBeUndefined();

      // Signing in on relay (with Alice's direct cookie STILL present) must use @relay:* in sessionStorage, never @alice.
      await tokenStore.setToken('relay-bob-bearer-r18');
      expect(accountStorage()).toBe(window.sessionStorage);
      expect(accountKey('goodvibes.webui.theme').startsWith('goodvibes.webui.theme@relay:')).toBe(true);
      const relayReceipt = makeReceipt({ snapshotId: 'snap-relay-r18', receivedAt: 2002 });
      savePersistedReceipts('sess-r18', [relayReceipt]);
      chooseProject('/relay/bob');
      expect(lastChosenProject()).toBe('/relay/bob');
      expect(loadPersistedReceipts('sess-r18')).toEqual([relayReceipt]);

      // Alice's direct-route localStorage stayed completely untouched and refreshes immediately on direct route switch.
      setActiveRoute('direct');
      expect(accountStorage()).toBe(window.localStorage);
      expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@alice');
      expect(lastChosenProject()).toBe('/direct/alice');
      expect(loadPersistedReceipts('sess-r18')).toEqual([aliceReceipt]);

      // Switching back to relay refreshes place-project to relay's stored choice without bumping ClientLifetime.
      setActiveRoute('relay');
      expect(lastChosenProject()).toBe('/relay/bob');

      // --- C-2: Push subscription reconciles & rotates browser endpoint across direct->relay, relay->relay, and relay->direct ---
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      (window as unknown as { PushManager?: unknown }).PushManager = function FakePushManager() {};
      const FakeNotification = Object.assign(function FakeNotification() {}, {
        permission: 'granted' as NotificationPermission,
        requestPermission: async () => 'granted' as NotificationPermission,
      });
      (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
      const fakeRegistration = {
        pushManager: {
          getSubscription: async () => activeBrowserSub,
          subscribe: async () => {
            browserSubCalls += 1;
            activeBrowserSub = makeBrowserSub();
            return activeBrowserSub;
          },
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { ready: Promise.resolve(fakeRegistration) },
      });

      // 1. Subscribe on direct route as Alice -> records subscriber 'alice' with ep-1.
      setActiveRoute('direct');
      await tokenStore.clearToken();
      setIdentityCookie('alice', 'gen-alice-push');
      invalidateClientLifetime();
      window.localStorage.clear();
      await subscribeToPush();
      expect(browserSubCalls).toBe(1);
      expect(currentEndpoint()).toBe('https://push.example/r18-ep-1');
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBe('alice');

      // 2. Direct -> Relay (even while Alice's cookie is still present): unsubscribes ep-1 and creates ep-2 for relay identity.
      installTestRelayFetch((input, init) => globalThis.fetch(input, init));
      storeRelayPairing(makeTestRelayPairing('r18-push'));
      await tokenStore.setToken('relay-push-user-1');
      setActiveRoute('relay');
      invalidateClientLifetime();
      const directToRelay = await reconcilePushSubscriptionOnOpen();
      expect(directToRelay.drift).toBe('created');
      expect(browserUnsubCalls).toBe(1);
      expect(browserSubCalls).toBe(2);
      expect(currentEndpoint()).toBe('https://push.example/r18-ep-2');
      const relaySubKey1 = window.localStorage.getItem('goodvibes.webui.push.subscriber');
      expect(relaySubKey1?.startsWith('relay:')).toBe(true);

      // 3. Control: same relay session reconciles in place without unsubscribing.
      const sameRelay = await reconcilePushSubscriptionOnOpen();
      expect(sameRelay.drift).toBe('unchanged');
      expect(browserUnsubCalls).toBe(1);
      expect(browserSubCalls).toBe(2);

      // 4. Relay -> Relay (new sign-in token / re-login): unsubscribes ep-2 and creates ep-3.
      await tokenStore.setToken('relay-push-user-2');
      const relayToRelay = await reconcilePushSubscriptionOnOpen();
      expect(relayToRelay.drift).toBe('created');
      expect(browserUnsubCalls).toBe(2);
      expect(browserSubCalls).toBe(3);
      expect(currentEndpoint()).toBe('https://push.example/r18-ep-3');
      const relaySubKey2 = window.localStorage.getItem('goodvibes.webui.push.subscriber');
      expect(relaySubKey2?.startsWith('relay:')).toBe(true);
      expect(relaySubKey2).not.toBe(relaySubKey1);

      // 5. Relay -> Direct: unsubscribes ep-3 and creates ep-4 for Alice.
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-push-2');
      invalidateClientLifetime();
      const relayToDirect = await reconcilePushSubscriptionOnOpen();
      expect(relayToDirect.drift).toBe('created');
      expect(browserUnsubCalls).toBe(3);
      expect(browserSubCalls).toBe(4);
      expect(currentEndpoint()).toBe('https://push.example/r18-ep-4');
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBe('alice');
    } finally {
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origServiceWorkerDesc) Object.defineProperty(navigator, 'serviceWorker', origServiceWorkerDesc);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
      (window as unknown as { Notification?: unknown }).Notification = origNotification;
      (window as unknown as { PushManager?: unknown }).PushManager = origPushManager;
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      window.localStorage.clear();
      window.sessionStorage.clear();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
    }
  });

  test('R19 C-1/C-2/C-3/C-4/C-6: route-scoped tokenStore & PhoneNodeClient isolation, relay signOut direct-key sweep, push reconcile on route switch, and theme/ui-preferences activeRoute sync', async () => {
    const origFetch = globalThis.fetch;
    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origNotification = (window as unknown as { Notification?: unknown }).Notification;
    const origPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
    const origServiceWorkerDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const directCalls: Array<{ url: string; auth: string | null }> = [];
    let endpointSeq = 0;
    let activeBrowserSub: {
      readonly endpoint: string;
      toJSON: () => PushSubscriptionJSON;
      unsubscribe: () => Promise<boolean>;
    } | null = null;
    const currentEndpoint = (): string | undefined => activeBrowserSub?.endpoint;
    const makeBrowserSub = () => {
      endpointSeq += 1;
      const endpoint = `https://push.example/r19-ep-${endpointSeq}`;
      return {
        endpoint,
        toJSON: () => ({ endpoint, keys: { p256dh: `p256dh-${endpointSeq}`, auth: `auth-${endpointSeq}` } }),
        unsubscribe: async () => {
          activeBrowserSub = null;
          return true;
        },
      };
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      directCalls.push({ url, auth: headers.get('Authorization') });
      if (url.includes('push.vapid.get') || url.includes('/push/vapid')) {
        return new Response(
          JSON.stringify({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('push.subscriptions.reconcile') || url.includes('/push/reconcile')) {
        return new Response(
          JSON.stringify({
            drift: 'unchanged',
            subscription: { id: `sub-reconcile-${endpointSeq}`, deviceId: 'dev-r19', endpointOrigin: 'https://push.example', createdAt: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('push.subscriptions.create') || url.includes('/api/push/subscriptions')) {
        return new Response(
          JSON.stringify({
            subscription: { id: `sub-create-${endpointSeq}`, deviceId: 'dev-r19', endpointOrigin: 'https://push.example', createdAt: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      // --- C-1: tokenStore, hasSignInSync, authHeaders (requestJson), and hostedSessionDetachBeacon isolate relay bearer from direct route ---
      unpairRelay();
      setIdentityCookie(null);
      setActiveRoute('relay');
      await tokenStore.setTokenEntry('relay-only-secret-bearer', Date.now() + 60_000);
      expect(await tokenStore.getToken()).toBe('relay-only-secret-bearer');
      expect((await tokenStore.getTokenEntry()).token).toBe('relay-only-secret-bearer');
      expect(hasSignInSync()).toBe(true);

      // Flip relay -> direct without unpairing or clearing held bearer: direct route sees NO bearer and NO direct sign-in.
      setActiveRoute('direct');
      expect(await tokenStore.getToken()).toBeNull();
      expect(await tokenStore.getTokenEntry()).toEqual({ token: null });
      expect(hasSignInSync()).toBe(false);

      directCalls.length = 0;
      await requestJson('/api/control-plane/status');
      hostedSessionDetachBeacon('sess-r19', 'client-r19');
      expect(directCalls).toHaveLength(2);
      expect(directCalls.every((c) => c.auth === null)).toBe(true);

      // Control: direct cookie signs in direct route without affecting relay sign-in check.
      setIdentityCookie('alice', 'gen-alice-r19');
      expect(hasSignInSync()).toBe(true);
      await tokenStore.clearToken();
      setActiveRoute('relay');
      expect(hasSignInSync()).toBe(false);
      expect(await tokenStore.getToken()).toBeNull();

      // --- C-2: PhoneNodeClient never sends relay peer bearer over direct route & aborts mid-verify route flips ---
      let nodeOnRelay = true;
      const nodeCalls: Array<{ url: string; auth: string | null; body: unknown }> = [];
      let deferVerify = false;
      let verifyArrived: (() => void) | null = null;
      let releaseVerify: (() => void) | null = null;
      let storedNodeIdentity: PhoneNodeIdentity | null = null;
      const memoryNodeStorage: PhoneNodeStorage = {
        read: () => storedNodeIdentity,
        write: (id) => { storedNodeIdentity = id; },
        clear: () => { storedNodeIdentity = null; },
      };

      const nodeClient = new PhoneNodeClient({
        baseUrl: 'http://127.0.0.1:3421',
        label: 'Test Phone',
        storage: memoryNodeStorage,
        holdTokenInMemory: () => nodeOnRelay,
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const auth = new Headers(init?.headers).get('authorization');
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
          nodeCalls.push({ url, auth, body });
          if (url.endsWith('/api/remote/pair/request')) {
            return new Response(JSON.stringify({ request: { id: 'req-r19' }, challenge: 'chal-r19' }), { status: 200 });
          }
          if (url.endsWith('/api/remote/pair/verify')) {
            if (deferVerify) {
              await new Promise<void>((resolve) => {
                releaseVerify = resolve;
                verifyArrived?.();
              });
            }
            return new Response(JSON.stringify({ peer: { id: 'node-r19' }, token: { value: 'relay-peer-token-r19' } }), { status: 200 });
          }
          if (url.endsWith('/api/remote/work/pull')) {
            return new Response(JSON.stringify({ work: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      // Pair on relay, verify pumpOnce sends bearer while on relay.
      await nodeClient.requestPairing();
      await nodeClient.verifyPairing();
      expect(nodeClient.getState().status).toBe('connected');
      nodeCalls.length = 0;
      await nodeClient.pumpOnce();
      expect(nodeCalls).toHaveLength(1);
      expect(nodeCalls[0]?.auth).toBe('Bearer relay-peer-token-r19');

      // Flip relay -> direct: pumpOnce MUST NOT call fetchImpl with the relay peer bearer!
      nodeOnRelay = false;
      nodeCalls.length = 0;
      await nodeClient.pumpOnce();
      expect(nodeCalls).toEqual([]);

      // Mid-verify route flip (relay -> direct): MUST NOT call /api/browser-session/node or keep token.
      nodeClient.unpair();
      nodeOnRelay = true;
      await nodeClient.requestPairing();
      deferVerify = true;
      nodeCalls.length = 0;
      const verifyWait = new Promise<void>((resolve) => { verifyArrived = resolve; });
      const verifyPromise = nodeClient.verifyPairing();
      await verifyWait;
      nodeOnRelay = false;
      releaseVerify!();
      await verifyPromise;
      expect(nodeCalls.some((c) => c.url.includes('/api/browser-session/node'))).toBe(false);
      expect(nodeClient.getState().status).toBe('error');
      expect(storedNodeIdentity).toBeNull();
      deferVerify = false;

      // Mid-verify reverse flip (direct -> relay): MUST NOT keep direct token in memory.
      nodeOnRelay = false;
      await nodeClient.requestPairing();
      deferVerify = true;
      nodeCalls.length = 0;
      const verifyWait2 = new Promise<void>((resolve) => { verifyArrived = resolve; });
      const verifyPromise2 = nodeClient.verifyPairing();
      await verifyWait2;
      nodeOnRelay = true;
      releaseVerify!();
      await verifyPromise2;
      expect(nodeClient.getState().status).toBe('error');
      nodeCalls.length = 0;
      await nodeClient.pumpOnce();
      expect(nodeCalls).toEqual([]);
      deferVerify = false;

      // --- C-3: signOut() while on relay route clears BOTH @relay:* AND all 8 direct-route @<principal> localStorage keys ---
      window.localStorage.clear();
      window.sessionStorage.clear();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-c3');
      invalidateClientLifetime();
      for (const base of ACCOUNT_STORAGE_KEYS) {
        window.localStorage.setItem(`${base}@alice`, `alice-${base}`);
        window.localStorage.setItem(`${base}@bob`, `bob-${base}`);
      }
      setActiveRoute('relay');
      await tokenStore.setToken('relay-signout-bearer-c3');
      const relayThemeKey = accountKey('goodvibes.webui.theme');
      window.sessionStorage.setItem(relayThemeKey, JSON.stringify({ theme: 'neon', density: 'default' }));
      expect(accountStorageOwners()).toContain('@alice');

      await signOut();

      for (const base of ACCOUNT_STORAGE_KEYS) {
        expect(window.localStorage.getItem(`${base}@alice`)).toBeNull();
        expect(window.localStorage.getItem(`${base}@bob`)).toBe(`bob-${base}`);
      }
      expect(window.sessionStorage.getItem(relayThemeKey)).toBeNull();

      // --- C-4: usePushSubscriptionReconcile re-runs on activeRoute switch while enabled stays true ---
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      (window as unknown as { PushManager?: unknown }).PushManager = function FakePushManager() {};
      const FakeNotification = Object.assign(function FakeNotification() {}, {
        permission: 'granted' as NotificationPermission,
        requestPermission: async () => 'granted' as NotificationPermission,
      });
      (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
      const fakeRegistration = {
        pushManager: {
          getSubscription: async () => activeBrowserSub,
          subscribe: async () => {
            activeBrowserSub = makeBrowserSub();
            return activeBrowserSub;
          },
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          ready: Promise.resolve(fakeRegistration),
          addEventListener: () => {},
          removeEventListener: () => {},
        },
      });

      window.localStorage.clear();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-c4');
      await tokenStore.clearToken();
      invalidateClientLifetime();
      await subscribeToPush();
      expect(currentEndpoint()).toBe('https://push.example/r19-ep-1');

      function PushReconcileProbe() {
        usePushSubscriptionReconcile(true);
        return null;
      }
      await act(async () => {
        root.render(createElement(PushReconcileProbe));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(currentEndpoint()).toBe('https://push.example/r19-ep-1');

      // Switch to relay with a relay bearer while enabled stays true -> hook re-runs and rotates push subscription.
      installTestRelayFetch((input, init) => globalThis.fetch(input, init));
      storeRelayPairing(makeTestRelayPairing('r19-push'));
      await tokenStore.setToken('relay-push-bearer-c4');
      await act(async () => {
        setActiveRoute('relay');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(currentEndpoint()).toBe('https://push.example/r19-ep-2');
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')?.startsWith('relay:')).toBe(true);

      // --- C-6: theme.ts and ui-preferences.ts refresh and emit events on activeRoute switch ---
      window.localStorage.clear();
      window.sessionStorage.clear();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-c6');
      invalidateClientLifetime();
      writeThemePreferences({ theme: 'light', density: 'compact' });
      writeWebUiPreference('codeBlockLineNumbers', true);

      setActiveRoute('relay');
      await tokenStore.setToken('relay-prefs-bearer-c6');
      writeThemePreferences({ theme: 'neon', density: 'default' });
      writeWebUiPreference('codeBlockLineNumbers', false);

      const themeEvents: Array<{ theme: string; density: string }> = [];
      const prefEvents: Array<{ codeBlockLineNumbers: boolean }> = [];
      const onTheme = (e: Event) => { themeEvents.push((e as CustomEvent<{ theme: string; density: string }>).detail); };
      const onPrefs = (e: Event) => { prefEvents.push((e as CustomEvent<{ codeBlockLineNumbers: boolean }>).detail); };
      window.addEventListener(THEME_PREFERENCES_EVENT, onTheme);
      window.addEventListener(WEBUI_PREFERENCES_EVENT, onPrefs);
      try {
        setActiveRoute('direct');
        expect(themeEvents.at(-1)).toEqual({ theme: 'light', density: 'compact' });
        expect(prefEvents.at(-1)?.codeBlockLineNumbers).toBe(true);
        expect(readThemePreferences()).toEqual({ theme: 'light', density: 'compact' });
        expect(readWebUiPreferences().codeBlockLineNumbers).toBe(true);

        setActiveRoute('relay');
        expect(themeEvents.at(-1)).toEqual({ theme: 'neon', density: 'default' });
        expect(prefEvents.at(-1)?.codeBlockLineNumbers).toBe(false);
        expect(readThemePreferences()).toEqual({ theme: 'neon', density: 'default' });
        expect(readWebUiPreferences().codeBlockLineNumbers).toBe(false);
      } finally {
        window.removeEventListener(THEME_PREFERENCES_EVENT, onTheme);
        window.removeEventListener(WEBUI_PREFERENCES_EVENT, onPrefs);
      }
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origServiceWorkerDesc) Object.defineProperty(navigator, 'serviceWorker', origServiceWorkerDesc);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
      (window as unknown as { Notification?: unknown }).Notification = origNotification;
      (window as unknown as { PushManager?: unknown }).PushManager = origPushManager;
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      window.localStorage.clear();
      window.sessionStorage.clear();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R20 C1-1/C1-4/C1-5/C1-6/C1-9: relay fail-closed & direct Authorization refusal, authHeaders route-flip TOCTOU, relay logout across direct route, signInWithCode route guard, direct @nobody storage, and compatibility floor lifetime guard', async () => {
    const origFetch = globalThis.fetch;
    const directCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    const relayCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    let relayLogoutStatus = 200;
    let relayLogoutThrow = false;
    let deferRelayAuth = false;
    let relayAuthArrived: (() => void) | null = null;
    let releaseRelayAuth: (() => void) | null = null;
    let deferFloorJson = false;
    let floorJsonArrived: (() => void) | null = null;
    let releaseFloorJson: (() => void) | null = null;
    let deferFloorStream = false;
    let floorStreamArrived: (() => void) | null = null;
    let releaseFloorStream: (() => void) | null = null;
    let responseFloorHeader: string | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization');
      directCalls.push({ url, method, auth });
      if (url.includes('/api/floor-json')) {
        if (deferFloorJson) {
          await new Promise<void>((resolve) => {
            releaseFloorJson = resolve;
            floorJsonArrived?.();
          });
        }
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (responseFloorHeader) headers['x-goodvibes-client-floor'] = responseFloorHeader;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }
      if (url.includes('/api/floor-stream')) {
        if (deferFloorStream) {
          await new Promise<void>((resolve) => {
            releaseFloorStream = resolve;
            floorStreamArrived?.();
          });
        }
        const headers: Record<string, string> = { 'content-type': 'audio/mpeg' };
        if (responseFloorHeader) headers['x-goodvibes-client-floor'] = responseFloorHeader;
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers });
      }
      if (url.includes('/api/control-plane/auth')) {
        return new Response(JSON.stringify({ authenticated: true, principalId: 'direct-alice' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const pairingA = makeTestRelayPairing('r20-a');

    try {
      // --- C1-1a: activeRoute === 'relay' with NO stored pairing MUST fail closed (never fall back to globalThis.fetch) ---
      unpairRelay();
      setActiveRoute('relay');
      directCalls.length = 0;
      await expect(
        routedFetch('http://127.0.0.1:3421/api/control-plane/status', {
          headers: { Authorization: 'Bearer secret-relay-token' },
        }),
      ).rejects.toMatchObject({ status: 0, category: 'network' });
      await expect(login('owner', 'secret-relay-password')).rejects.toMatchObject({ status: 0, category: 'network' });
      expect(directCalls).toEqual([]);

      // --- C1-1b: direct branch of routedFetch refuses any Authorization header (init.headers or Request.headers) ---
      setActiveRoute('direct');
      directCalls.length = 0;
      await expect(
        routedFetch('http://127.0.0.1:3421/api/control-plane/status', {
          headers: { Authorization: 'Bearer leaked-init-token' },
        }),
      ).rejects.toMatchObject({ status: 0, category: 'network' });
      await expect(
        routedFetch(new Request('http://127.0.0.1:3421/api/control-plane/status', {
          headers: { Authorization: 'Bearer leaked-request-token' },
        })),
      ).rejects.toMatchObject({ status: 0, category: 'network' });
      expect(directCalls).toEqual([]);

      // --- C1-1c: requestJson and requestStream abort if activeRoute flips across await authHeaders() ---
      installTestRelayFetch(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization');
        relayCalls.push({ url, method, auth });
        if (url.includes('/logout')) {
          if (relayLogoutThrow) throw new Error('relay socket down');
          return new Response(
            JSON.stringify(relayLogoutStatus === 200 ? { ok: true } : { error: 'relay offline' }),
            { status: relayLogoutStatus, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/control-plane/auth')) {
          if (deferRelayAuth) {
            await new Promise<void>((resolve) => {
              releaseRelayAuth = resolve;
              relayAuthArrived?.();
            });
          }
          return new Response(JSON.stringify({ authenticated: true, principalId: 'relay-bob' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      });

      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-toctou-bearer');
      directCalls.length = 0;
      relayCalls.length = 0;

      const jsonPromise = requestJson('/api/control-plane/status');
      // Flip route to direct before the microtask after await authHeaders() invokes routedFetch.
      setActiveRoute('direct');
      await expect(jsonPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(directCalls).toEqual([]);
      expect(relayCalls).toEqual([]);

      setActiveRoute('relay');
      const streamPromise = requestStream('/api/voice/tts/stream', { text: 'hello' });
      setActiveRoute('direct');
      await expect(streamPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(directCalls).toEqual([]);
      expect(relayCalls).toEqual([]);

      // --- C1-4: signOut() & retryDaemonSignOut() revoke relay session via pinned relayClient even on activeRoute === 'direct' ---
      setIdentityCookie(null);
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-logout-bearer-1');
      // Switch to direct before signing out: relay bearer MUST still be revoked via pairingA's relay client, NEVER globalThis.fetch.
      setActiveRoute('direct');
      directCalls.length = 0;
      relayCalls.length = 0;
      relayLogoutStatus = 200;
      relayLogoutThrow = false;
      expect(await signOut()).toEqual({ endedOnDaemon: true });
      expect(relayCalls.some((c) => c.url.includes('/logout') && c.auth === 'Bearer relay-logout-bearer-1')).toBe(true);
      expect(directCalls.some((c) => c.auth !== null)).toBe(false);

      // Failed relay sign-out followed by route flip to direct -> retryDaemonSignOut() retries over relayClient and reports honest outcome.
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-logout-bearer-2');
      relayLogoutStatus = 500;
      const firstSignOut = await signOut();
      expect(firstSignOut.endedOnDaemon).toBe(false);

      setActiveRoute('direct');
      directCalls.length = 0;
      relayCalls.length = 0;
      relayLogoutThrow = true;
      const failedRetry = await retryDaemonSignOut();
      expect(failedRetry.endedOnDaemon).toBe(false);
      expect(directCalls).toEqual([]);

      relayLogoutThrow = false;
      relayLogoutStatus = 200;
      const succeededRetry = await retryDaemonSignOut();
      expect(succeededRetry).toEqual({ endedOnDaemon: true });
      expect(relayCalls.some((c) => c.url.includes('/logout') && c.auth === 'Bearer relay-logout-bearer-2')).toBe(true);
      expect(directCalls).toEqual([]);

      // --- C1-5: signInWithCode() must reject and roll back if activeRoute flips 'relay' -> 'direct' before or during getCurrentAuth() ---
      storeRelayPairing(pairingA);
      setIdentityCookie('direct-alice', 'gen-alice-c1-5');
      setActiveRoute('relay');
      await tokenStore.setToken('previous-valid-relay-bearer');
      directCalls.length = 0;
      relayCalls.length = 0;

      // Flip route right after signInWithCode starts (before getCurrentAuth runs).
      const preAuthFlip = setExplicitAuthToken('unverified-relay-code-1');
      setActiveRoute('direct');
      await expect(preAuthFlip).rejects.toMatchObject({ category: 'superseded' });
      expect(heldBearerSync()).toBe('previous-valid-relay-bearer');
      expect(directCalls.some((c) => c.url.includes('/api/control-plane/auth'))).toBe(false);

      // Flip route while getCurrentAuth() is in flight over relay.
      setActiveRoute('relay');
      deferRelayAuth = true;
      const relayAuthWait = new Promise<void>((resolve) => { relayAuthArrived = resolve; });
      const midAuthFlip = setExplicitAuthToken('unverified-relay-code-2');
      await relayAuthWait;
      setActiveRoute('direct');
      releaseRelayAuth!();
      await expect(midAuthFlip).rejects.toMatchObject({ category: 'superseded' });
      expect(heldBearerSync()).toBe('previous-valid-relay-bearer');
      deferRelayAuth = false;

      // --- C1-6: signed-out direct route stays '@nobody' even while a relay bearer is held in memory ---
      setIdentityCookie(null);
      setActiveRoute('direct');
      expect(heldBearerSync()).toBe('previous-valid-relay-bearer');
      expect(accountStorageOwner()).toBe('@nobody');
      expect(accountKey('goodvibes.webui.theme')).toBe('goodvibes.webui.theme@nobody');
      expect(accountStorage()).toBe(window.localStorage);

      // --- C1-9: recordObservedClientCompatibilityFloor ignores late responses after ClientLifetime invalidation ---
      setActiveRoute('direct');
      await tokenStore.clearToken();
      invalidateClientLifetime();
      expect(getObservedClientCompatibilityFloor()).toBeUndefined();

      responseFloorHeader = '9.9.1';
      deferFloorJson = true;
      const jsonFloorWait = new Promise<void>((resolve) => { floorJsonArrived = resolve; });
      const staleJson = requestJson('/api/floor-json');
      await jsonFloorWait;
      invalidateClientLifetime();
      releaseFloorJson!();
      await staleJson;
      expect(getObservedClientCompatibilityFloor()).toBeUndefined();
      deferFloorJson = false;

      responseFloorHeader = '9.9.2';
      deferFloorStream = true;
      const streamFloorWait = new Promise<void>((resolve) => { floorStreamArrived = resolve; });
      const staleStream = requestStream('/api/floor-stream', { text: 'floor' });
      await streamFloorWait;
      invalidateClientLifetime();
      releaseFloorStream!();
      await staleStream;
      expect(getObservedClientCompatibilityFloor()).toBeUndefined();
      deferFloorStream = false;

      // Control: in-lifetime responses DO record the announced compatibility floor.
      responseFloorHeader = '9.9.3';
      await requestJson('/api/floor-json');
      expect(getObservedClientCompatibilityFloor()).toBe('9.9.3');
      responseFloorHeader = '9.9.4';
      await requestStream('/api/floor-stream', { text: 'floor' });
      expect(getObservedClientCompatibilityFloor()).toBe('9.9.4');
    } finally {
      setRelayClientFactoryForTest(null);
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
    }
  });

  test('R20 C1-2/C1-3/C1-7/C1-8: App route-switch auth revalidation & query gating, PhoneNodeClient direct-pairing preservation & direct releaseCredential, StepUpHost & relayFetchWithStepUp context abort, and ShellContext/useCompactionReceipts/useChatStream activeRoute sync', async () => {
    const origFetch = globalThis.fetch;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const directCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    const relayCalls: Array<{ url: string; method: string; auth: string | null; stepUp: string | null }> = [];
    const directStreamSignals: AbortSignal[] = [];
    const relayStreamSignals: AbortSignal[] = [];
    let directStreamOpened: (() => void) | null = null;
    let relayStreamOpened: (() => void) | null = null;
    let stepUpRelayAttempts = 0;

    const makeSseResponse = (signal: AbortSignal | null | undefined) => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': connected\n\n'));
          signal?.addEventListener('abort', () => {
            try { controller.close(); } catch { /* already closed */ }
          }, { once: true });
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      directCalls.push({ url, method, auth: headers.get('authorization') });
      if (headers.get('accept')?.includes('text/event-stream') || url.includes('/events')) {
        const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (sig) directStreamSignals.push(sig);
        directStreamOpened?.();
        return makeSseResponse(sig);
      }
      if (url.includes('/api/control-plane/auth')) {
        return new Response(
          JSON.stringify({ authenticated: true, principalId: 'alice-direct', username: 'alice-direct', scopes: ['read:*', 'write:*'] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('companion.chat.sessions.list') || url.includes('/companion/sessions')) {
        return new Response(
          JSON.stringify({ sessions: [{ id: 'direct-chat-1', title: 'Alice direct chat', updatedAt: 100 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/fleet') || url.includes('fleet.snapshot')) {
        return new Response(JSON.stringify({ nodes: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('fleet.attempts')) {
        return new Response(JSON.stringify({ groups: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/tasks') || url.includes('tasks.list')) {
        return new Response(JSON.stringify({ tasks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('sessions.hosted.list')) {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('approvals') || url.includes('inbox')) {
        return new Response(JSON.stringify({ approvals: [], items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const pairingA = makeTestRelayPairing('r20-ui-a');
    const pairingB = makeTestRelayPairing('r20-ui-b');
    installTestRelayFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      relayCalls.push({ url, method, auth: headers.get('authorization'), stepUp: headers.get('x-goodvibes-step-up') });
      if (url.includes('/api/remote/work/pull') || url.includes('/api/remote/heartbeat')) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/stepup-gated')) {
        stepUpRelayAttempts += 1;
        return new Response(
          JSON.stringify({ code: 'STEP_UP_REQUIRED', action: 'assert', error: 'Passkey needed' }),
          { status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'WebAuthn' } },
        );
      }
      if (headers.get('accept')?.includes('text/event-stream') || url.includes('/events')) {
        const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (sig) relayStreamSignals.push(sig);
        relayStreamOpened?.();
        return makeSseResponse(sig);
      }
      if (url.includes('/api/control-plane/auth')) {
        return new Response(
          JSON.stringify({ authenticated: true, principalId: 'bob-relay', username: 'bob-relay', scopes: ['read:*', 'write:*'] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('companion.chat.sessions.list') || url.includes('/companion/sessions')) {
        return new Response(
          JSON.stringify({ sessions: [{ id: 'relay-chat-1', title: 'Bob relay chat', updatedAt: 200 }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, nodes: [], groups: [], tasks: [], sessions: [], approvals: [], items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      // --- C1-3: PhoneNodeClient isolates relay route from direct-route localStorage, preserves direct pairing across route flips, and uses direct globalThis.fetch for direct releaseCredential() ---
      let storedNode: PhoneNodeIdentity | null = { nodeId: 'direct-node-1', label: 'Direct Phone' };
      const nodeStorage: PhoneNodeStorage = {
        read: () => storedNode,
        write: (id) => { storedNode = id; },
        clear: () => { storedNode = null; },
      };
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      directCalls.length = 0;
      relayCalls.length = 0;

      // Constructed on relay: MUST NOT adopt direct-route localStorage identity, MUST start unpaired,
      // and unpair() on relay MUST NOT wipe direct storage or call /api/browser-session/node/end.
      const relayNode = new PhoneNodeClient({
        baseUrl: 'http://127.0.0.1:3421',
        label: 'Direct Phone',
        storage: nodeStorage,
        fetchImpl: routedFetch,
        holdTokenInMemory: () => getActiveRoute() === 'relay',
      });
      expect(relayNode.getState().status).toBe('unpaired');
      await relayNode.pumpOnce();
      expect(relayCalls).toEqual([]);
      relayNode.unpair();
      await Promise.resolve();
      expect(storedNode).toEqual({ nodeId: 'direct-node-1', label: 'Direct Phone' });
      expect(relayCalls.some((c) => c.url.includes('/api/browser-session/node/end'))).toBe(false);
      expect(directCalls.some((c) => c.url.includes('/api/browser-session/node/end'))).toBe(false);

      // Constructed on direct: adopts direct pairing; flipping direct -> relay blocks relay calls and protects direct storage;
      // unpairing back on direct sends /api/browser-session/node/end over direct globalThis.fetch and clears direct storage.
      setActiveRoute('direct');
      const directNode = new PhoneNodeClient({
        baseUrl: 'http://127.0.0.1:3421',
        label: 'Direct Phone',
        storage: nodeStorage,
        fetchImpl: routedFetch,
        holdTokenInMemory: () => getActiveRoute() === 'relay',
      });
      expect(directNode.getState().status).toBe('connected');
      setActiveRoute('relay');
      await directNode.pumpOnce();
      expect(relayCalls).toEqual([]);
      expect(storedNode).toEqual({ nodeId: 'direct-node-1', label: 'Direct Phone' });
      setActiveRoute('direct');
      directNode.unpair();
      await Promise.resolve();
      expect(relayCalls.some((c) => c.url.includes('/api/browser-session/node/end'))).toBe(false);
      expect(directCalls.some((c) => c.url.includes('/api/browser-session/node/end'))).toBe(true);
      expect(storedNode).toBeNull();

      // --- C1-7: StepUpHost cancels open ceremony on route flip & relayFetchWithStepUp aborts retry on lifetime/pairing change ---
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      stepUpRelayAttempts = 0;

      await act(async () => {
        root.render(createElement(StepUpHost));
      });
      const gatedPromise = routedFetch('http://127.0.0.1:3421/api/stepup-gated', { method: 'POST' });
      // Allow the first 401 STEP_UP_REQUIRED response + resolveStepUp modal open to flush.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain('Verify to continue');

      // Flipping activeRoute away from 'relay' cancels StepUpHost and returns original 401 without retrying withAssertion.
      await act(async () => {
        setActiveRoute('direct');
      });
      const gatedResponse = await gatedPromise;
      expect(gatedResponse.status).toBe(401);
      expect(stepUpRelayAttempts).toBe(1);
      expect(document.body.textContent).not.toContain('Verify to continue');

      await act(async () => {
        root.render(null);
      });

      // Custom prompter returning a valid assertion AFTER pairing changes mid-ceremony MUST NOT retry withAssertion.
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      stepUpRelayAttempts = 0;
      let releasePrompter: ((val: string | null) => void) | null = null;
      let prompterEntered: (() => void) | null = null;
      const prompterWait = new Promise<void>((resolve) => { prompterEntered = resolve; });
      registerStepUpPrompter(() => new Promise<string | null>((resolve) => {
        releasePrompter = resolve;
        prompterEntered?.();
      }));
      try {
        const gatedPairingFlip = routedFetch('http://127.0.0.1:3421/api/stepup-gated', { method: 'POST' });
        await prompterWait;
        storeRelayPairing(pairingB);
        releasePrompter!('late-valid-assertion');
        const flipRes = await gatedPairingFlip;
        expect(flipRes.status).toBe(401);
        expect(stepUpRelayAttempts).toBe(1);
      } finally {
        registerStepUpPrompter(null);
      }

      // --- C1-8: ShellContext, useCompactionReceipts, and useChatStream synchronize on subscribeActiveRoute ---
      window.localStorage.clear();
      window.sessionStorage.clear();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-c1-8');
      invalidateClientLifetime();
      window.localStorage.setItem(accountKey(SIDEBAR_STORAGE_KEY), JSON.stringify({ collapsed: false, pinned: false, width: 240 }));
      const directReceipt = makeReceipt({ sessionId: 'sess-c1-8', snapshotId: 'snap-direct-c1-8', receivedAt: 10 });
      savePersistedReceipts('sess-c1-8', [directReceipt]);

      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-bob-c1-8');
      window.sessionStorage.setItem(accountKey(SIDEBAR_STORAGE_KEY), JSON.stringify({ collapsed: true, pinned: true, width: 340 }));
      const relayReceipt = makeReceipt({ sessionId: 'sess-c1-8', snapshotId: 'snap-relay-c1-8', receivedAt: 20 });
      savePersistedReceipts('sess-c1-8', [relayReceipt]);

      setActiveRoute('direct');
      let latestWidth = 0;
      let latestReceiptsState: CompactionReceiptsState | null = null;
      function C18Probe() {
        const shell = useShell();
        latestWidth = shell.width;
        latestReceiptsState = useCompactionReceipts('sess-c1-8', false);
        const liveTextRef = useRef('');
        const noop = useRef(() => {}).current;
        const noopAsync = useRef(async () => {}).current;
        useChatStream({
          activeSessionId: 'sess-stream-c1-8',
          liveTextRef,
          onSessionMissing: noop,
          setTurnState: noop as never,
          setTurnError: noop as never,
          setLiveText: noop as never,
          setLocalMessages: noop as never,
          setPendingUserMessageId: noop as never,
          invalidateChatState: noopAsync,
          onAuthExpired: noop,
        });
        return null;
      }

      directStreamSignals.length = 0;
      relayStreamSignals.length = 0;
      const directOpenWait = new Promise<void>((resolve) => { directStreamOpened = resolve; });
      await act(async () => {
        root.render(createElement(ShellProvider, null, createElement(C18Probe)));
      });
      await directOpenWait;
      directStreamOpened = null;
      expect(latestWidth).toBe(240);
      expect(latestReceiptsState!.receipts).toEqual([directReceipt]);
      expect(directStreamSignals.length).toBeGreaterThanOrEqual(1);
      expect(directStreamSignals.at(-1)?.aborted).toBe(false);

      // Flip direct -> relay: ShellContext reloads 340, useCompactionReceipts reloads relayReceipt, useChatStream reconnects over relay.
      const relayOpenWait = new Promise<void>((resolve) => { relayStreamOpened = resolve; });
      await act(async () => {
        setActiveRoute('relay');
      });
      await relayOpenWait;
      relayStreamOpened = null;
      expect(latestWidth).toBe(340);
      expect(latestReceiptsState!.receipts).toEqual([relayReceipt]);
      expect(directStreamSignals.at(-1)?.aborted).toBe(true);
      expect(relayStreamSignals.length).toBeGreaterThanOrEqual(1);
      // Direct storage stayed intact (not overwritten with relay values).
      expect(JSON.parse(window.localStorage.getItem('goodvibes.webui.sidebar@alice') ?? '{}').width).toBe(240);

      // Flip back relay -> direct: reloads 240 and directReceipt cleanly without overwriting relay storage.
      await act(async () => {
        setActiveRoute('direct');
      });
      expect(latestWidth).toBe(240);
      expect(latestReceiptsState!.receipts).toEqual([directReceipt]);
      expect(relayStreamSignals.at(-1)?.aborted).toBe(true);

      await act(async () => {
        root.render(null);
      });

      // --- C1-2: App.tsx revalidates auth, gates authenticated hooks/queries on activeRoute switches, and isolates companion-chat storage ---
      window.localStorage.clear();
      window.sessionStorage.clear();
      window.history.replaceState(null, '', '/');
      await tokenStore.clearToken();
      storeRelayPairing(pairingA);
      setActiveRoute('direct');
      setIdentityCookie('alice-direct', 'gen-alice-c1-2');
      invalidateClientLifetime();
      directCalls.length = 0;
      relayCalls.length = 0;

      const appQc = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 60_000, networkMode: 'always' } },
      });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: appQc }, createElement(App)));
      });
      // Let direct auth + authenticated queries resolve.
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(directCalls.some((c) => c.url.includes('/api/control-plane/auth'))).toBe(true);
      expect(appQc.getQueryData(queryKeys.auth)).toMatchObject({ principalId: 'alice-direct' });

      // Flip direct -> relay while signed out on relay (no relay bearer):
      // App MUST render SignedOutGate, NOT fire auth or authenticated queries over relay, and NOT write Alice's chats to @nobody.
      relayCalls.length = 0;
      await act(async () => {
        setActiveRoute('relay');
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(container.querySelector('.signed-out-gate, form')).not.toBeNull();
      expect(relayCalls.filter((c) => !c.url.includes('/health'))).toEqual([]);
      expect(window.localStorage.getItem('goodvibes.webui.companionSessions@nobody')).toBeNull();
      expect(window.sessionStorage.length).toBe(0);

      // Now sign in on relay (holding bob's relay bearer) -> App revalidates auth over relay (never reusing Alice's cached auth).
      relayCalls.length = 0;
      await act(async () => {
        await tokenStore.setToken('bob-relay-bearer-c1-2');
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(relayCalls.some((c) => c.url.includes('/api/control-plane/auth') && c.auth === 'Bearer bob-relay-bearer-c1-2')).toBe(true);
      expect(appQc.getQueryData(queryKeys.auth)).toMatchObject({ principalId: 'bob-relay' });

      // Flip relay -> direct (both signed in) -> App clears relay auth cache and revalidates direct auth cleanly.
      directCalls.length = 0;
      await act(async () => {
        setActiveRoute('direct');
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(directCalls.some((c) => c.url.includes('/api/control-plane/auth'))).toBe(true);
      expect(appQc.getQueryData(queryKeys.auth)).toMatchObject({ principalId: 'alice-direct' });

      appQc.clear();
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      registerStepUpPrompter(null);
      setRelayClientFactoryForTest(null);
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      window.localStorage.clear();
      window.sessionStorage.clear();
      window.history.replaceState(null, '', '/');
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R21 C1-1..C1-8: ClientLifetime route-bump, auth TOCTOU revocation, draft/held-input route isolation, model cache purge & routeReady, owner-approval/overlay sign-out & route reset, push route guards, compatibility/policy route reset, and session delete/receipts route guards', async () => {
    const origFetch = globalThis.fetch;
    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origNotification = (window as unknown as { Notification?: unknown }).Notification;
    const origPushManager = (window as unknown as { PushManager?: unknown }).PushManager;
    const origServiceWorkerDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const directCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    const relayCalls: Array<{ url: string; method: string; auth: string | null }> = [];

    let deferDirectBind = false;
    let directBindArrived: (() => void) | null = null;
    let releaseDirectBind: (() => void) | null = null;

    let deferRelayLogin = false;
    let relayLoginArrived: (() => void) | null = null;
    let releaseRelayLogin: (() => void) | null = null;

    let deferFloorJson = false;
    let floorJsonArrived: (() => void) | null = null;
    let releaseFloorJson: (() => void) | null = null;

    let deferPushReconcile = false;
    let pushReconcileArrived: (() => void) | null = null;
    let releasePushReconcile: (() => void) | null = null;

    let deferPushVapid = false;
    let pushVapidArrived: (() => void) | null = null;
    let releasePushVapid: (() => void) | null = null;

    let deferSessionClose = false;
    let sessionCloseArrived: (() => void) | null = null;
    let releaseSessionClose: (() => void) | null = null;

    let deferReceiptsPeek = false;
    let receiptsPeekArrived: (() => void) | null = null;
    let releaseReceiptsPeek: (() => void) | null = null;

    const pairingA = makeTestRelayPairing('r21-a');

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization');
      directCalls.push({ url, method, auth });

      if (url.endsWith('/api/browser-session') && method === 'POST') {
        if (deferDirectBind) {
          await new Promise<void>((resolve) => {
            releaseDirectBind = resolve;
            directBindArrived?.();
          });
        }
        setIdentityCookie('direct-bound', 'gen-direct-bound');
        return new Response(JSON.stringify({ authenticated: true, principalId: 'direct-bound', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/logout') && method === 'POST') {
        setIdentityCookie(null);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/r21-floor')) {
        if (deferFloorJson) {
          await new Promise<void>((resolve) => {
            releaseFloorJson = resolve;
            floorJsonArrived?.();
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-goodvibes-client-floor': '8.8.8',
            'x-goodvibes-decision-policy': JSON.stringify({
              policy: 'No Decision Model',
              operation: 'no-decision-model',
              reason: 'selected',
              revision: 1,
            }),
          },
        });
      }
      if (url.includes('/api/control-plane/methods/push.subscriptions.reconcile/invoke')) {
        if (deferPushReconcile) {
          await new Promise<void>((resolve) => {
            releasePushReconcile = resolve;
            pushReconcileArrived?.();
          });
        }
        return new Response(JSON.stringify({ subscription: { id: 'sub-direct-r21', deviceId: 'dev-r21' }, drift: 'unchanged' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/methods/push.vapid.get/invoke')) {
        if (deferPushVapid) {
          await new Promise<void>((resolve) => {
            releasePushVapid = resolve;
            pushVapidArrived?.();
          });
        }
        return new Response(JSON.stringify({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/methods/push.subscriptions.create/invoke')) {
        return new Response(JSON.stringify({ subscription: { id: 'sub-created-direct', deviceId: 'dev-r21' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/methods/push.subscriptions.list/invoke')) {
        return new Response(JSON.stringify({ subscriptions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('sess-del-r21') && url.includes('close')) {
        if (deferSessionClose) {
          await new Promise<void>((resolve) => {
            releaseSessionClose = resolve;
            sessionCloseArrived?.();
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/status') && (url.includes('receipts=peek') || (deferReceiptsPeek && !url.includes('ack')))) {
        if (deferReceiptsPeek) {
          await new Promise<void>((resolve) => {
            releaseReceiptsPeek = resolve;
            receiptsPeekArrived?.();
          });
        }
        return new Response(JSON.stringify({ receipts: [{ id: 'rcpt-direct-1', text: 'Direct restart', at: 100 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/auth')) {
        return new Response(JSON.stringify({ authenticated: true, principalId: 'alice-direct', scopes: ['*'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/models/current') || url.includes('/models/current')) {
        return new Response(JSON.stringify({ model: 'direct-model-v1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, tasks: [], sessions: [], nodes: [], groups: [], approvals: [], items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    installTestRelayFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization');
      relayCalls.push({ url, method, auth });

      if (url.endsWith('/login') && method === 'POST') {
        if (deferRelayLogin) {
          await new Promise<void>((resolve) => {
            releaseRelayLogin = resolve;
            relayLoginArrived?.();
          });
        }
        return new Response(JSON.stringify({ authenticated: true, token: 'orphan-relay-tok', username: 'bob', expiresAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/logout') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('sess-del-r21') && method === 'DELETE') {
        return new Response(JSON.stringify({ code: 'SESSION_NOT_FOUND', error: 'Not found on Daemon B' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/auth')) {
        return new Response(JSON.stringify({ authenticated: true, principalId: 'bob-relay', scopes: ['*'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/control-plane/models/current') || url.includes('/models/current')) {
        return new Response(JSON.stringify({ model: 'relay-model-v2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, tasks: [], sessions: [], nodes: [], groups: [], approvals: [], items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      // --- Structural invariant: setActiveRoute advances ClientLifetime ---
      setActiveRoute('direct');
      const revBeforeFlip = getClientLifetime().revision;
      setActiveRoute('relay');
      expect(getClientLifetime().revision).toBeGreaterThan(revBeforeFlip);
      const revAfterRelay = getClientLifetime().revision;
      setActiveRoute('direct');
      expect(getClientLifetime().revision).toBeGreaterThan(revAfterRelay);

      // --- C1-1: login() (relay) and bindBrowserSession() (direct) revoke & reject on mid-flight route flip ---
      storeRelayPairing(pairingA);
      await tokenStore.clearToken();
      setIdentityCookie(null);
      setActiveRoute('relay');
      relayCalls.length = 0;
      directCalls.length = 0;

      deferRelayLogin = true;
      const relayLoginWait = new Promise<void>((resolve) => { relayLoginArrived = resolve; });
      const relayLoginPromise = login('bob', 'secret-pw');
      await relayLoginWait;
      setActiveRoute('direct');
      releaseRelayLogin!();
      await expect(relayLoginPromise).rejects.toMatchObject({ category: 'superseded' });
      expect(heldBearerSync()).toBeNull();
      // Revocation MUST go over relayClient, never direct fetch.
      await Promise.resolve();
      expect(relayCalls.some((c) => c.url.endsWith('/logout') && c.auth === 'Bearer orphan-relay-tok')).toBe(true);
      expect(directCalls.some((c) => c.auth !== null)).toBe(false);
      deferRelayLogin = false;

      // Direct bindBrowserSession(): route flips direct -> relay mid-request -> revokes cookie via /logout & rejects.
      setActiveRoute('direct');
      setIdentityCookie(null);
      directCalls.length = 0;
      deferDirectBind = true;
      const directBindWait = new Promise<void>((resolve) => { directBindArrived = resolve; });
      const directLoginPromise = login('alice', 'secret-pw');
      await directBindWait;
      setActiveRoute('relay');
      releaseDirectBind!();
      await expect(directLoginPromise).rejects.toMatchObject({ category: 'superseded' });
      expect(directCalls.some((c) => c.url.endsWith('/logout') && c.method === 'POST')).toBe(true);
      deferDirectBind = false;

      // --- C1-2: currentIdentityKey / held-input / chat-drafts isolate drafts, files & held inputs across direct <-> relay ---
      clearHeldInputs();
      clearChatDrafts();
      setActiveRoute('direct');
      setIdentityCookie('alice', 'gen-alice-drafts');
      storeRelayPairing(pairingA);
      setActiveRoute('relay');
      await tokenStore.setToken('bob-relay-drafts-token');

      // Switch to direct (both direct cookie & relay bearer held simultaneously).
      setActiveRoute('direct');
      const directIdKey = currentIdentityKey();
      const directScope = currentHeldInputScope(directIdKey);
      const aliceFile = new File(['alice-secret'], 'alice.txt', { type: 'text/plain' });
      writeDraftText(NEW_CHAT_DRAFT, 'Alice private direct draft');
      writeDraftFiles(NEW_CHAT_DRAFT, [aliceFile]);
      heldInputsForThisPage().hold({ sessionId: NEW_CHAT_DRAFT, text: 'Alice held direct msg', attachments: [], flags: {} });

      // Switch to relay: MUST NOT see Alice's draft text, attached File, or held input.
      setActiveRoute('relay');
      const relayIdKey = currentIdentityKey();
      const relayScope = currentHeldInputScope(relayIdKey);
      expect(relayIdKey).not.toBe(directIdKey);
      expect(relayScope.daemon).not.toBe(directScope.daemon);
      expect(relayScope.account).not.toBe(directScope.account);
      expect(readDraftText(NEW_CHAT_DRAFT)).toBe('');
      expect(draftFilesInMemory(NEW_CHAT_DRAFT)).toEqual([]);
      expect(heldInputsForThisPage().list(NEW_CHAT_DRAFT)).toEqual([]);

      // Bob writes his own relay draft -> returning to direct preserves Alice's and never mixes Bob's.
      writeDraftText(NEW_CHAT_DRAFT, 'Bob relay draft');
      setActiveRoute('direct');
      expect(readDraftText(NEW_CHAT_DRAFT)).toBe('Alice private direct draft');
      expect(draftFilesInMemory(NEW_CHAT_DRAFT).map((f) => f.name)).toEqual(['alice.txt']);
      expect(heldInputsForThisPage().list(NEW_CHAT_DRAFT).map((e) => e.text)).toEqual(['Alice held direct msg']);
      clearHeldInputs();
      clearChatDrafts();

      // --- C1-3: App.tsx purges ['daemon-health', 'model'] on route switch & useDaemonHealth respects routeReady ---
      const modelQc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, networkMode: 'always' } } });
      modelQc.setQueryData(['daemon-health', 'model'], { model: 'direct-model-v1' });
      modelQc.setQueryData(queryKeys.auth, { authenticated: true, principalId: 'alice-direct', scopes: ['*'] });
      let healthUnready: DaemonHealth | null = null;
      let healthReadySignedOut: DaemonHealth | null = null;
      function RouteReadyHealthProbe({ ready, eligible }: { readonly ready: boolean; readonly eligible: boolean }) {
        const h = useDaemonHealth(ready, eligible);
        if (!ready) healthUnready = h;
        else healthReadySignedOut = h;
        return null;
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: modelQc }, createElement(RouteReadyHealthProbe, { ready: false, eligible: false })));
      });
      expect(healthUnready!.signedIn).toBe('unknown');
      expect(healthUnready!.modelName).toBeNull();
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: modelQc }, createElement(RouteReadyHealthProbe, { ready: true, eligible: false })));
      });
      expect(healthReadySignedOut!.signedIn).toBe('signed-out');
      expect(healthReadySignedOut!.modelName).toBeNull();
      await act(async () => { root.render(null); });

      // Full App mount: verify ['daemon-health', 'model'] is removed when activeRoute flips.
      setActiveRoute('direct');
      setIdentityCookie('alice-direct', 'gen-alice-model');
      await tokenStore.clearToken();
      const appModelQc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, networkMode: 'always' } } });
      appModelQc.setQueryData(['daemon-health', 'probe'], { route: 'direct', latencyMs: 1 });
      appModelQc.setQueryData(['daemon-health', 'model'], { model: 'direct-model-v1' });
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: appModelQc }, createElement(App)));
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(appModelQc.getQueryData(['daemon-health', 'model'])).toBeDefined();
      await act(async () => {
        setActiveRoute('relay');
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(getActiveRoute()).toBe('relay');
      expect(appModelQc.getQueryData(['daemon-health', 'probe'])).toBeDefined();
      expect(appModelQc.getQueryData(['daemon-health', 'model'])).toBeUndefined();
      await act(async () => { root.render(null); });
      appModelQc.clear();
      modelQc.clear();

      // --- C1-4: owner-approval settles pending approvals as 'left' on route flip (never 'cancelled') ---
      setActiveRoute('direct');
      setIdentityCookie('alice-direct', 'gen-alice-appr');
      const directApprovalLifetime = getClientLifetime();
      trackOwnerApproval({ code: 'OWNER_APPROVAL_PENDING', approvalId: 'appr-r21-1', keys: ['security.mode'] });
      expect(ownerApprovalChanges().find((c) => c.approvalId === 'appr-r21-1')?.outcome).toBe('pending');
      setActiveRoute('relay');
      expect(ownerApprovalChanges().find((c) => c.approvalId === 'appr-r21-1')?.outcome).toBe('left');
      // Attempting to settle under stale lifetime/route is ignored.
      settleOwnerApproval('appr-r21-1', 'cancelled', directApprovalLifetime, 'direct');
      expect(ownerApprovalChanges().find((c) => c.approvalId === 'appr-r21-1')?.outcome).toBe('left');
      dismissOwnerApproval('appr-r21-1');

      // --- C1-5: PeekProvider & ToastProvider clear overlays and history on signedIn=false and route flip ---
      setActiveRoute('direct');
      let latestPeekOpen = false;
      let latestToastsCount = 0;
      let latestHistoryCount = 0;
      let triggerOverlay: (() => void) | null = null;
      function OverlayProbe() {
        const peek = usePeek();
        const { toast } = useToast();
        const ctx = useToastContext();
        const history = useToastHistory();
        latestPeekOpen = peek.isOpen;
        latestToastsCount = ctx.toasts.length;
        latestHistoryCount = history.length;
        triggerOverlay = () => {
          peek.open({ title: 'Secret Artifact', content: createElement('div', null, 'Private file body') });
          toast({ title: 'Private danger alert', description: 'msg-id-42', tone: 'danger', durationMs: 0 });
        };
        return null;
      }
      const overlayQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const noopNav = () => {};
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: overlayQc },
            createElement(AppShell, { view: 'chat', onNavigate: noopNav, signedIn: true, children: createElement(OverlayProbe) })),
        );
      });
      await act(async () => { triggerOverlay!(); });
      expect(latestPeekOpen).toBe(true);
      expect(latestToastsCount).toBe(1);
      expect(latestHistoryCount).toBe(1);

      // 401 expiry (signedIn: true -> false without ClientLifetime bump): clears Peek, persistent toasts, and history immediately.
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: overlayQc },
            createElement(AppShell, { view: 'chat', onNavigate: noopNav, signedIn: false, children: createElement(OverlayProbe) })),
        );
      });
      expect(latestPeekOpen).toBe(false);
      expect(latestToastsCount).toBe(0);
      expect(latestHistoryCount).toBe(0);

      // Re-open while signed in, then flip route: clears Peek, toasts, and history across routes.
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: overlayQc },
            createElement(AppShell, { view: 'chat', onNavigate: noopNav, signedIn: true, children: createElement(OverlayProbe) })),
        );
      });
      await act(async () => { triggerOverlay!(); });
      expect(latestPeekOpen).toBe(true);
      expect(latestHistoryCount).toBe(1);
      await act(async () => { setActiveRoute('relay'); });
      expect(latestPeekOpen).toBe(false);
      expect(latestToastsCount).toBe(0);
      expect(latestHistoryCount).toBe(0);
      await act(async () => { root.render(null); });
      overlayQc.clear();

      // --- C1-6: push-client.ts guards reconcile, subscribeToPush, and unsubscribeFromPush against mid-flight route flips ---
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      (window as unknown as { PushManager?: unknown }).PushManager = function FakePushManager() {};
      const FakeNotification = Object.assign(function FakeNotification() {}, {
        permission: 'granted' as NotificationPermission,
        requestPermission: async () => 'granted' as NotificationPermission,
      });
      (window as unknown as { Notification?: unknown }).Notification = FakeNotification;
      let browserSub: {
        readonly endpoint: string;
        toJSON: () => PushSubscriptionJSON;
        unsubscribe: () => Promise<boolean>;
      } | null = {
        endpoint: 'https://push.example/r21-ep-1',
        toJSON: () => ({ endpoint: 'https://push.example/r21-ep-1', keys: { p256dh: 'k-p256', auth: 'k-auth' } }),
        unsubscribe: async () => { browserSub = null; return true; },
      };
      const fakeReg = {
        pushManager: {
          getSubscription: async () => browserSub,
          subscribe: async () => {
            browserSub = {
              endpoint: 'https://push.example/r21-ep-2',
              toJSON: () => ({ endpoint: 'https://push.example/r21-ep-2', keys: { p256dh: 'k-p256-2', auth: 'k-auth-2' } }),
              unsubscribe: async () => { browserSub = null; return true; },
            };
            return browserSub;
          },
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(fakeReg) } });

      // 6a. reconcilePushSubscriptionOnOpen: route flips direct -> relay mid-reconcile -> MUST NOT write relay subscriber key!
      window.localStorage.clear();
      setActiveRoute('direct');
      setIdentityCookie('alice-push', 'gen-alice-push-r21');
      storeRelayPairing(pairingA);
      window.localStorage.setItem('goodvibes.webui.push.subscriber', 'alice-push');
      deferPushReconcile = true;
      const reconcileWait = new Promise<void>((resolve) => { pushReconcileArrived = resolve; });
      const reconcilePromise = reconcilePushSubscriptionOnOpen();
      await reconcileWait;
      setActiveRoute('relay');
      await tokenStore.setToken('bob-relay-push-r21');
      releasePushReconcile!();
      const reconcileResult = await reconcilePromise;
      expect(reconcileResult).toEqual({ drift: 'not-subscribed', subscription: null });
      expect(window.localStorage.getItem('goodvibes.webui.push.subscriber')).toBe('alice-push');
      deferPushReconcile = false;

      // 6b. subscribeToPush: route flips direct -> relay during vapidKey() -> rejects superseded & does NOT call push.subscribe on relay.
      browserSub = null;
      setActiveRoute('direct');
      relayCalls.length = 0;
      deferPushVapid = true;
      const vapidWait = new Promise<void>((resolve) => { pushVapidArrived = resolve; });
      const subPromise = subscribeToPush();
      await vapidWait;
      setActiveRoute('relay');
      releasePushVapid!();
      await expect(subPromise).rejects.toMatchObject({ category: 'superseded' });
      expect(relayCalls.some((c) => c.url.includes('push.subscriptions.create'))).toBe(false);
      deferPushVapid = false;

      // 6c. unsubscribeFromPush: route flips during browser unsubscribe -> does NOT call push.list on relay or clear removalPending.
      let releaseUnsub: (() => void) | null = null;
      let unsubArrived: (() => void) | null = null;
      browserSub = {
        endpoint: 'https://push.example/r21-ep-unsub',
        toJSON: () => ({ endpoint: 'https://push.example/r21-ep-unsub', keys: { p256dh: 'k-p', auth: 'k-a' } }),
        unsubscribe: () => new Promise<boolean>((resolve) => {
          releaseUnsub = () => { browserSub = null; resolve(true); };
          unsubArrived?.();
        }),
      };
      setActiveRoute('direct');
      relayCalls.length = 0;
      const unsubWait = new Promise<void>((resolve) => { unsubArrived = resolve; });
      const unsubPromise = unsubscribeFromPush();
      await unsubWait;
      setActiveRoute('relay');
      releaseUnsub!();
      await unsubPromise;
      expect(relayCalls.some((c) => c.url.includes('push.subscriptions'))).toBe(false);
      expect(window.localStorage.getItem('goodvibes.webui.push.removalPending')).not.toBeNull();
      window.localStorage.removeItem('goodvibes.webui.push.removalPending');

      // --- C1-7: observedFloor and browserDecisionPolicy reset on route flip & ignore late cross-route responses ---
      setActiveRoute('direct');
      setIdentityCookie('alice-floor', 'gen-alice-floor');
      await requestJson('/api/r21-floor');
      expect(getObservedClientCompatibilityFloor()).toBe('8.8.8');
      expect(browserDecisionPolicy.snapshot()?.operation).toBe('no-decision-model');

      // Flipping direct -> relay immediately resets both daemon-scoped singletons.
      setActiveRoute('relay');
      expect(getObservedClientCompatibilityFloor()).toBeUndefined();
      expect(browserDecisionPolicy.snapshot()).toBeUndefined();

      // Late in-flight direct response arriving after direct -> relay flip MUST NOT populate relay's singletons.
      setActiveRoute('direct');
      deferFloorJson = true;
      const lateFloorWait = new Promise<void>((resolve) => { floorJsonArrived = resolve; });
      const lateFloorPromise = requestJson('/api/r21-floor');
      await lateFloorWait;
      setActiveRoute('relay');
      releaseFloorJson!();
      await lateFloorPromise;
      expect(getObservedClientCompatibilityFloor()).toBeUndefined();
      expect(browserDecisionPolicy.snapshot()).toBeUndefined();
      deferFloorJson = false;

      // --- C1-8: useSessionLifecycle does NOT treat Daemon B's 404 after route flip as DELETE success ---
      setActiveRoute('direct');
      setIdentityCookie('alice-del', 'gen-alice-del');
      const lifecycleQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      let closedCount = 0;
      let lifecycleHandle: ReturnType<typeof useSessionLifecycle> | null = null;
      function LifecycleProbe() {
        lifecycleHandle = useSessionLifecycle('sess-del-r21', () => { closedCount += 1; });
        return null;
      }
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: lifecycleQc }, createElement(LifecycleProbe)));
      });
      relayCalls.length = 0;
      deferSessionClose = true;
      const closeWait = new Promise<void>((resolve) => { sessionCloseArrived = resolve; });
      await act(async () => { lifecycleHandle!.ask('delete'); });
      await act(async () => { lifecycleHandle!.confirm(); });
      await closeWait;
      // Flip direct -> relay before delete(id) runs: must abort and NEVER call relay DELETE or onClose().
      await act(async () => {
        setActiveRoute('relay');
        releaseSessionClose!();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(closedCount).toBe(0);
      expect(relayCalls.some((c) => c.url.includes('sess-del-r21') && c.method === 'DELETE')).toBe(false);
      deferSessionClose = false;
      await act(async () => { root.render(null); });
      lifecycleQc.clear();

      // --- Blast-radius siblings: relay-stream-overflow & useDaemonReceipts reset / guard on route flip ---
      noteRelayOverflow(7);
      expect(getRelayOverflowSnapshot().totalDropped).toBe(7);
      setActiveRoute('direct');
      expect(getRelayOverflowSnapshot().totalDropped).toBe(0);

      setActiveRoute('direct');
      setIdentityCookie('alice-rcpt', 'gen-alice-rcpt');
      relayCalls.length = 0;
      deferReceiptsPeek = true;
      const rcptWait = new Promise<void>((resolve) => { receiptsPeekArrived = resolve; });
      let latestRcptState: DaemonReceiptsState | null = null;
      function R21ReceiptsProbe() {
        latestRcptState = useDaemonReceipts(true, true);
        return null;
      }
      await act(async () => {
        root.render(createElement(R21ReceiptsProbe));
      });
      await rcptWait;
      await act(async () => {
        setActiveRoute('relay');
        releaseReceiptsPeek!();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Must NOT display direct's receipt on relay and must NOT ack direct's receipt id on relay.
      expect(latestRcptState!.receipts).toEqual([]);
      expect(relayCalls.some((c) => c.url.includes('receipts=ack'))).toBe(false);
      deferReceiptsPeek = false;
      await act(async () => { root.render(null); });
    } finally {
      if (origSecureDesc) Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      if (origServiceWorkerDesc) Object.defineProperty(navigator, 'serviceWorker', origServiceWorkerDesc);
      else delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
      (window as unknown as { Notification?: unknown }).Notification = origNotification;
      (window as unknown as { PushManager?: unknown }).PushManager = origPushManager;
      await act(async () => { root.unmount(); });
      container.remove();
      setRelayClientFactoryForTest(null);
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      clearHeldInputs();
      clearChatDrafts();
      window.localStorage.clear();
      window.sessionStorage.clear();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R22 C1-1: WakeHost clears #undelivered on applySettings(null)/stop/resetForIdentityChange and ignores stale try/catch utterances after identity change', async () => {
    try {
      // =====================================================================
      // C1-R22-1: WakeHost #undelivered leak, stale try/catch error overwrite,
      // and useWake lifetime/route resetForIdentityChange() wiring.
      // =====================================================================
      let rev = 1;
      let fakeNow = 10_000;
      let captureHandlers: AudioCaptureHandlers | null = null;
      let transcribeImpl: () => Promise<string> = async () => 'account A secret transcript';

      const makeStubModelSet = (): WakeModelSet => ({
        embedding: {
          inputNames: ['in'],
          outputNames: ['out'],
          run: async () => ({ out: { data: new Float32Array(96), dims: [1, 1, 1, 96] } }),
        },
        models: [{
          id: 'hey_goodvibes',
          session: {
            inputNames: ['in'],
            outputNames: ['out'],
            run: async () => ({ out: { data: new Float32Array([0.99]), dims: [1, 1] } }),
          },
        }],
        backend: 'wasm',
        fallbackReason: null,
        limitations: [],
        release: async () => {},
      });

      const activeWakeSettings = resolveWebuiWakeSettings({
        voice: {
          wake: {
            enabled: true,
            surfaces: { webui: true },
            models: 'hey_goodvibes',
            threshold: 0.5,
            patienceFrames: 1,
            cooldownMs: 0,
            silenceStopMs: 160,
            silenceFloorRms: 0.05,
            speechRetriggerMs: 80,
            captureMaxSeconds: 5,
            vadThreshold: 0,
            noiseSuppression: 'none',
          },
        },
      }, false);

      const host = createWakeHost({
        openCapture: async (_req, handlers) => {
          captureHandlers = handlers;
          return {
            label: 'fake-mic',
            deviceSelectable: false,
            stop: async () => { captureHandlers = null; },
          };
        },
        loadModelSet: async () => makeStubModelSet(),
        transcribe: async () => await transcribeImpl(),
        identityRevision: () => rev,
        chime: () => true,
        arbiter: null,
        tabLock: null,
        warn: () => {},
        now: () => fakeNow,
      });

      const flushMicrotasks = async (turns = 12) => {
        for (let i = 0; i < turns; i += 1) await Promise.resolve();
      };

      const loudFrame = new Float32Array(1280).fill(0.5);
      const silentFrame = new Float32Array(1280).fill(0);

      // Drive the real WakeWordEngine + WakeListener through wake detection -> speech -> silence stop.
      const triggerWakeUtterance = async () => {
        expect(captureHandlers).not.toBeNull();
        // Feed enough 80ms frames to fill the embedding/classifier window and confirm wake.
        for (let i = 0; i < 40 && host.getState().phase === 'listening'; i += 1) {
          fakeNow += 80;
          captureHandlers!.onFrame(loudFrame);
          await flushMicrotasks(6);
        }
        expect(host.getState().phase).toBe('capturing');
        // Feed speech above silence floor, then silence past silenceStopMs (160ms).
        for (let i = 0; i < 4; i += 1) {
          fakeNow += 80;
          captureHandlers!.onFrame(loudFrame);
          await flushMicrotasks(4);
        }
        for (let i = 0; i < 10 && host.getState().phase === 'capturing'; i += 1) {
          fakeNow += 80;
          captureHandlers!.onFrame(silentFrame);
          await flushMicrotasks(6);
        }
      };

      // 1a. Populate #undelivered (no sink registered), then applySettings(null) MUST clear it.
      await host.applySettings(activeWakeSettings);
      expect(host.getState().phase).toBe('listening');
      await triggerWakeUtterance();
      await flushMicrotasks(10);
      expect(host.getState().undelivered).toBe('account A secret transcript');

      await host.applySettings(null);
      expect(host.getState().phase).toBe('off');
      expect(host.getState().undelivered).toBeNull();
      const receivedAfterNull: string[] = [];
      const unsinkNull = host.setTranscriptSink((text) => receivedAfterNull.push(text));
      unsinkNull();
      expect(receivedAfterNull).toEqual([]);

      // 1b. Populate #undelivered again, then stop() MUST clear it.
      await host.applySettings(activeWakeSettings);
      await triggerWakeUtterance();
      await flushMicrotasks(10);
      expect(host.getState().undelivered).toBe('account A secret transcript');
      await host.stop();
      expect(host.getState().undelivered).toBeNull();

      // 1c. Populate #undelivered under rev=1, then advance rev=2 and call resetForIdentityChange():
      // undelivered, lastTranscript, and phase reset to clean IDLE synchronously.
      await host.applySettings(activeWakeSettings);
      await triggerWakeUtterance();
      await flushMicrotasks(10);
      expect(host.getState().undelivered).toBe('account A secret transcript');
      rev = 2;
      const resetPromise = host.resetForIdentityChange();
      expect(host.getState().phase).toBe('off');
      expect(host.getState().undelivered).toBeNull();
      expect(host.getState().lastTranscript).toBeNull();
      expect(host.getState().error).toBeNull();
      await resetPromise;

      // 1d. Stale #onUtterance TRY resolution AND CATCH rejection after identityRevision changed
      // MUST NOT overwrite Account B's state with an error or transcript!
      let resolveTranscribe: ((value: string) => void) | null = null;
      let rejectTranscribe: ((error: Error) => void) | null = null;
      let transcribeEntered: (() => void) | null = null;

      await host.applySettings(activeWakeSettings);
      transcribeImpl = () => new Promise<string>((resolve) => {
        resolveTranscribe = resolve;
        transcribeEntered?.();
      });
      const enteredTry = new Promise<void>((resolve) => { transcribeEntered = resolve; });
      await triggerWakeUtterance();
      await enteredTry;
      expect(host.getState().phase).toBe('transcribing');
      // Switch to rev=3 and reset while Account A's transcription is in flight.
      rev = 3;
      await host.resetForIdentityChange();
      const sinkB: string[] = [];
      const unsinkB = host.setTranscriptSink((text) => sinkB.push(text));
      resolveTranscribe!('stale account A words');
      await flushMicrotasks(10);
      expect(host.getState().error).toBeNull();
      expect(host.getState().undelivered).toBeNull();
      expect(host.getState().lastTranscript).toBeNull();
      expect(sinkB).toEqual([]);
      unsinkB();

      // Now test CATCH path: stale transcription rejects after rev=3 -> rev=4.
      await host.applySettings(activeWakeSettings);
      transcribeImpl = () => new Promise<string>((_resolve, reject) => {
        rejectTranscribe = reject;
        transcribeEntered?.();
      });
      const enteredCatch = new Promise<void>((resolve) => { transcribeEntered = resolve; });
      await triggerWakeUtterance();
      await enteredCatch;
      rev = 4;
      await host.resetForIdentityChange();
      rejectTranscribe!(new Error('401 stale account token revoked'));
      await flushMicrotasks(10);
      expect(host.getState().phase).toBe('off');
      expect(host.getState().error).toBeNull();
      expect(host.getState().undelivered).toBeNull();

      // Verify useWake module-level subscriptions wire wakeHost.resetForIdentityChange() to lifetime & route changes.
      setWakeSttProviderId('whisper-account-a');
      invalidateClientLifetime();
      expect(wakeHost.getState().phase).toBe('off');
      expect(wakeHost.getState().undelivered).toBeNull();
      expect(wakeHost.getState().error).toBeNull();
    } finally {
      invalidateClientLifetime();
    }
  });

  test('R22 C1-2: event-stream and useChatStream synchronously tear down on unpairRelay/sign-out/route switch without stale overflow re-pollution or unsolicited direct SSE', async () => {
    const origFetch = globalThis.fetch;
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const flushMicrotasks = async (turns = 12) => {
      for (let i = 0; i < turns; i += 1) await Promise.resolve();
    };

    try {
      // =====================================================================
      // C1-R22-2: event-stream.ts & useChatStream.ts synchronous teardown on
      // unpairRelay / sign-out / route switch; zero stale overflow re-pollution
      // and zero unsolicited direct SSE opens when !hasSignInSync().
      // =====================================================================
      const directSseCalls: string[] = [];
      const relaySseSignals: AbortSignal[] = [];
      const relayStreamControllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
      const pairingR22 = makeTestRelayPairing('r22-stream');

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/events')) directSseCalls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;

      let relayOpenCount = 0;
      let notifyRelayOpen: (() => void) | null = null;
      setRelayClientFactoryForTest(() => ({
        ready: true,
        connect: async () => {},
        close: () => {
          // Simulate closeRelayClient() failing tunnelled streams with a StreamGapError on the next microtask!
          const controllers = relayStreamControllers.splice(0, relayStreamControllers.length);
          queueMicrotask(() => {
            for (const controller of controllers) {
              try {
                controller.error(new StreamGapError(9));
              } catch { /* already closed */ }
            }
          });
        },
        fetch: async (input, init) => {
          const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (sig) relaySseSignals.push(sig);
          relayOpenCount += 1;
          notifyRelayOpen?.();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                relayStreamControllers.push(controller);
                controller.enqueue(new TextEncoder().encode(': ready\n\n'));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        },
      }));

      // Sign out on direct, sign in on relay.
      setIdentityCookie(null);
      storeRelayPairing(pairingR22);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-tok-r22-stream');

      directSseCalls.length = 0;
      relaySseSignals.length = 0;
      relayOpenCount = 0;
      let bothLanesOpened: (() => void) | null = null;
      const lanesReady = new Promise<void>((resolve) => { bothLanesOpened = resolve; });
      notifyRelayOpen = () => { if (relayOpenCount >= 2) bothLanesOpened?.(); };

      const stateTransitions: string[] = [];
      const unsubStreamState = subscribeEventStreamState(() => { stateTransitions.push('changed'); });
      const unsubApp = subscribeEvents({ domains: ['session'], events: ['session'], onEvent: () => {} });
      const unsubDetail = subscribeEvents({ domains: ['turn'], events: ['turn'], onEvent: () => {} });
      await lanesReady;
      await flushMicrotasks(6);
      expect(relaySseSignals.length).toBeGreaterThanOrEqual(2);
      expect(relaySseSignals.every((s) => !s.aborted)).toBe(true);

      // Seed an overflow notice so unpairRelay()'s acknowledgeRelayOverflow() must clear it and KEEP it 0.
      noteRelayOverflow(3);
      expect(getRelayOverflowSnapshot().totalDropped).toBe(3);

      // unpairRelay() MUST synchronously abort BOTH lanes BEFORE microtasks run, keep overflow at 0,
      // and NOT open any unsolicited direct SSE stream while direct is signed out!
      unpairRelay();
      expect(relaySseSignals.every((s) => s.aborted)).toBe(true);
      expect(getRelayOverflowSnapshot().totalDropped).toBe(0);
      await flushMicrotasks(12);
      expect(getRelayOverflowSnapshot().totalDropped).toBe(0);
      expect(directSseCalls).toEqual([]);
      expect(stateTransitions.length).toBeGreaterThan(0);

      unsubApp();
      unsubDetail();
      unsubStreamState();

      // Now test useChatStream synchronous abort + overflow guard + no unsolicited direct reopen on unpairRelay().
      storeRelayPairing(pairingR22);
      setActiveRoute('relay');
      await tokenStore.setToken('relay-tok-r22-chat');
      directSseCalls.length = 0;
      relaySseSignals.length = 0;
      relayOpenCount = 0;
      const chatOpened = new Promise<void>((resolve) => { notifyRelayOpen = resolve; });
      const chatEventsSeen: string[] = [];

      function R22ChatStreamProbe() {
        const liveTextRef = useRef('');
        const noop = useRef(() => {}).current;
        const noopAsync = useRef(async () => {}).current;
        const recordTurnState = useRef((next: unknown) => { chatEventsSeen.push(`state:${String(next)}`); }).current;
        const recordTurnError = useRef((err: string) => { if (err) chatEventsSeen.push(`err:${err}`); }).current;
        const recordAuthExpired = useRef(() => { chatEventsSeen.push('auth-expired'); }).current;
        useChatStream({
          activeSessionId: 'sess-r22-chat',
          liveTextRef,
          onSessionMissing: noop,
          setTurnState: recordTurnState as never,
          setTurnError: recordTurnError as never,
          setLiveText: noop as never,
          setLocalMessages: noop as never,
          setPendingUserMessageId: noop as never,
          invalidateChatState: noopAsync,
          onAuthExpired: recordAuthExpired,
        });
        return null;
      }

      await act(async () => {
        root.render(createElement(R22ChatStreamProbe));
      });
      await chatOpened;
      await flushMicrotasks(6);
      expect(relaySseSignals.length).toBeGreaterThanOrEqual(1);
      expect(relaySseSignals.at(-1)?.aborted).toBe(false);

      noteRelayOverflow(4);
      expect(getRelayOverflowSnapshot().totalDropped).toBe(4);
      chatEventsSeen.length = 0;

      // Synchronously aborts chat SSE stream on unpairRelay(); stale StreamGapError microtask cannot re-pollute overflow.
      await act(async () => {
        unpairRelay();
        expect(relaySseSignals.at(-1)?.aborted).toBe(true);
        await flushMicrotasks(12);
      });
      expect(getRelayOverflowSnapshot().totalDropped).toBe(0);
      expect(directSseCalls).toEqual([]);
      expect(chatEventsSeen).toEqual([]);

      await act(async () => {
        root.render(null);
      });
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      setRelayClientFactoryForTest(null);
      unpairRelay();
      setActiveRoute('direct');
      setIdentityCookie(null);
      await tokenStore.clearToken();
      invalidateClientLifetime();
      globalThis.fetch = origFetch;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  test('R22 C1-3: PhoneNodeClient isolates relay route from direct localStorage and protects direct pairing during relay unpair and 401 auth failure', async () => {
    const origFetch = globalThis.fetch;
    const flushMicrotasks = async (turns = 4) => {
      for (let i = 0; i < turns; i += 1) await Promise.resolve();
    };

    try {
      // =====================================================================
      // C1-R22-3: PhoneNodeClient relay route never adopts direct localStorage,
      // and relay unpair() / handleAuthFailure() never wipe direct storage or cookie.
      // =====================================================================
      const directEndCalls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/browser-session/node/end')) directEndCalls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;

      let directStoredId: PhoneNodeIdentity | null = { nodeId: 'direct-node-r22', label: 'Direct Phone' };
      let directExecuted: readonly (readonly [string, 'completed' | 'failed'])[] = [['work-direct-1', 'completed']];
      let clearCalls = 0;
      const isolatedStorage: PhoneNodeStorage = {
        read: () => directStoredId,
        write: (id) => { directStoredId = id; },
        clear: () => { clearCalls += 1; directStoredId = null; directExecuted = []; },
        readExecuted: () => directExecuted,
        writeExecuted: (entries) => { directExecuted = entries; },
      };

      let relayPullStatus = 200;
      const relayNodeFetch = async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/api/remote/pair/request')) {
          return new Response(JSON.stringify({ request: { id: 'req-r22' }, challenge: 'chal-r22' }), { status: 200 });
        }
        if (url.endsWith('/api/remote/pair/verify')) {
          return new Response(JSON.stringify({ peer: { id: 'relay-node-r22' }, token: { value: 'relay-peer-tok-r22' } }), { status: 200 });
        }
        if (url.endsWith('/api/remote/work/pull')) {
          return new Response(JSON.stringify({ work: [] }), { status: relayPullStatus });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const relayPhone = new PhoneNodeClient({
        baseUrl: 'http://127.0.0.1:3421',
        label: 'Relay Phone',
        storage: isolatedStorage,
        fetchImpl: relayNodeFetch,
        holdTokenInMemory: () => true,
      });
      // Must start unpaired (NOT falsely connected using direct localStorage).
      expect(relayPhone.getState().status).toBe('unpaired');
      expect(relayPhone.getState().nodeId).toBe('');

      // Pair on relay -> unpair() MUST NOT touch direct localStorage or direct cookie endpoint.
      await relayPhone.requestPairing();
      await relayPhone.verifyPairing();
      expect(relayPhone.getState().status).toBe('connected');
      expect(relayPhone.getState().nodeId).toBe('relay-node-r22');
      relayPhone.unpair();
      await flushMicrotasks(4);
      expect(relayPhone.getState().status).toBe('unpaired');
      expect(clearCalls).toBe(0);
      expect(directStoredId).toEqual({ nodeId: 'direct-node-r22', label: 'Direct Phone' });
      expect(directExecuted).toEqual([['work-direct-1', 'completed']]);
      expect(directEndCalls).toEqual([]);

      // Pair on relay again -> 401 handleAuthFailure() MUST NOT touch direct localStorage or direct cookie endpoint.
      await relayPhone.requestPairing();
      await relayPhone.verifyPairing();
      relayPullStatus = 401;
      await relayPhone.pumpOnce();
      await flushMicrotasks(4);
      expect(relayPhone.getState().status).toBe('unpaired');
      expect(clearCalls).toBe(0);
      expect(directStoredId).toEqual({ nodeId: 'direct-node-r22', label: 'Direct Phone' });
      expect(directEndCalls).toEqual([]);

      // Control: direct-route PhoneNodeClient adopts direct storage and unpair() clears both storage & cookie.
      const directPhone = new PhoneNodeClient({
        baseUrl: 'http://127.0.0.1:3421',
        label: 'Direct Phone',
        storage: isolatedStorage,
        fetchImpl: relayNodeFetch,
        holdTokenInMemory: () => false,
      });
      expect(directPhone.getState().status).toBe('connected');
      expect(directPhone.getState().nodeId).toBe('direct-node-r22');
      directPhone.unpair();
      await flushMicrotasks(4);
      expect(clearCalls).toBe(1);
      expect(directStoredId).toBeNull();
      expect(directEndCalls).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('R22 C1-4 & sweep: ttsEngine and useAnnouncer reset terminal state on ClientLifetime invalidation and activeRoute switch', async () => {
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      // =====================================================================
      // C1-R22-4: ttsEngine singleton resets terminal error/skipped state on
      // BOTH ClientLifetime invalidation AND activeRoute switch (+ useAnnouncer).
      // =====================================================================
      const fakeSink = (): AudioSink => ({
        enqueue: async () => {},
        stop: () => {},
        close: async () => {},
      });

      // Terminal error state (empty segments).
      await ttsEngine.speak({
        id: 'msg-err',
        segments: [],
        synth: async () => new ArrayBuffer(4),
        createSink: fakeSink,
      });
      expect(ttsEngine.getState().error).toBe('There is nothing to read aloud.');
      invalidateClientLifetime();
      expect(ttsEngine.getState()).toEqual({ id: null, phase: null, skipped: 0, error: null });

      // Terminal skipped state (1 skipped + 1 played) cleared by activeRoute switch.
      let segIndex = 0;
      await ttsEngine.speak({
        id: 'msg-partial',
        segments: ['first', 'second'],
        synth: async () => {
          segIndex += 1;
          if (segIndex === 1) throw Object.assign(new Error('bad request'), { status: 400 });
          return new ArrayBuffer(8);
        },
        createSink: fakeSink,
        scheduleOptions: { maxRetries: 0 },
      });
      expect(ttsEngine.getState().skipped).toBe(1);
      expect(ttsEngine.getState().error).toContain('1 part of this reply could not be read aloud.');
      setActiveRoute('relay');
      expect(ttsEngine.getState()).toEqual({ id: null, phase: null, skipped: 0, error: null });
      setActiveRoute('direct');

      // Sweep verification: useAnnouncer clears screen-reader state & pending timers on lifetime/route change.
      let announceFn: ((msg: string, politeness?: 'polite' | 'assertive') => void) | null = null;
      function AnnouncerProbe() {
        const { announce } = useAnnouncer();
        announceFn = announce;
        return null;
      }
      await act(async () => {
        root.render(createElement(AnnouncerProbe));
      });
      _resetAnnouncerStore();
      announceFn!('Account A private notice', 'assertive');
      invalidateClientLifetime();
      expect(_announcerSnapshot()).toEqual({ polite: '', assertive: '' });
      await act(async () => {
        root.render(null);
      });
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      setActiveRoute('direct');
      invalidateClientLifetime();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});
