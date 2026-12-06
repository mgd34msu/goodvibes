// Proves: Guided HTTPS read-only capability detection (Tailscale Serve, local TLS cert+key files, mkcert on PATH) formats concrete upgrade commands + plain-HTTP fallback notes; inline Compaction Restore Card formats tokens freed, messages summarized, and restore command; and daemon `capabilities.run` for `session.compactions.restore` restores pre-compaction context on a live session.
// Red when: Guided HTTPS misses Tailscale/local cert/mkcert detection or plain-HTTP feature tradeoffs, the Compaction Restore Card loses its restore hint or leaks one onto rejected compactions, or `session.compactions.restore` fails to restore conversation messages through the daemon capability route.

import { afterEach, describe, expect, test } from 'bun:test';
import { delimiter, join } from 'node:path';
import {
  detectGuidedHttpsOptions,
  formatGuidedHttpsChecklist,
} from '../platform/src/platform/remote-access/guided-https.js';
import type { TailscaleCommandRunner } from '../platform/src/platform/remote-access/tailscale.js';
import { buildCompactionRestoreCard } from '../terminal-shell/src/compaction-restore-card.js';
import {
  ConversationManager,
  getCompactionSnapshot,
  recordCompactionSnapshot,
  resetCompactionSnapshotsForTests,
} from '@goodvibes/engine/platform/platform/core';
import {
  GatewayMethodCatalog,
  SessionLiveTurnControlsHolder,
} from '../platform/src/platform/control-plane/index.js';
import { registerCapabilityGatewayMethods } from '../platform/src/platform/control-plane/routes/capabilities.js';
import { CapabilityCatalog, entryOfDefinition } from '../platform/src/platform/capabilities/catalog.js';
import { SESSION_COMPACTION_RESTORE } from '../platform/src/platform/capabilities/builtin/conversation-controls.js';
import {
  NO_OWNER_USER,
  actorFromPrincipal,
  agentActor,
  localOwnerActor,
  systemActor,
} from '@goodvibes/engine/daemon-api/http-policy';

afterEach(() => {
  resetCompactionSnapshotsForTests();
});

describe('Guided HTTPS detection (WEB-W3) & Inline Compaction Restore Card', () => {
  test('detectGuidedHttpsOptions detects Tailscale Serve, existing local certs, and mkcert on PATH without spawning unreviewed binaries', () => {
    const fakeRunner: TailscaleCommandRunner = {
      run: (command, args) => {
        if (command === 'tailscale' && args[0] === 'status') {
          return {
            status: 0,
            stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'workstation.tail1234.ts.net.' } }),
            stderr: '',
          };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
      },
    };

    const existing = new Set<string>([
      '/etc/goodvibes/lan-cert.pem',
      '/etc/goodvibes/lan-key.pem',
      join('/opt/homebrew/bin', 'mkcert'),
    ]);

    const detected = detectGuidedHttpsOptions({
      port: 4421,
      host: 'http://192.168.1.42:4421',
      certDir: '/home/tester/.goodvibes/certs',
      configuredCertFile: '/etc/goodvibes/lan-cert.pem',
      configuredKeyFile: '/etc/goodvibes/lan-key.pem',
      tailscaleRunner: fakeRunner,
      envPath: ['/usr/bin', '/opt/homebrew/bin'].join(delimiter),
      fileExists: (p) => existing.has(p),
      platform: 'linux',
    });

    expect(detected.recommendedKind).toBe('tailscale');
    expect(detected.tailscale.available).toBe(true);
    expect(detected.tailscale.loggedIn).toBe(true);
    expect(detected.tailscale.magicDnsName).toBe('workstation.tail1234.ts.net');
    expect(detected.tailscale.httpsUrl).toBe('https://workstation.tail1234.ts.net');
    expect(detected.tailscale.serveCommand).toBe('tailscale serve --bg http://127.0.0.1:4421');

    expect(detected.localCert.configured).toBe(true);
    expect(detected.localCert.exists).toBe(true);
    expect(detected.localCert.source).toBe('secure-address');
    expect(detected.localCert.enableCommand).toContain('--cert-file /etc/goodvibes/lan-cert.pem');

    expect(detected.mkcert.available).toBe(true);
    expect(detected.mkcert.generateCommand).toContain('mkdir -p /home/tester/.goodvibes/certs && mkcert -cert-file /home/tester/.goodvibes/certs/lan-cert.pem');
    expect(detected.mkcert.generateCommand).toContain('192.168.1.42 localhost 127.0.0.1');

    // W2-10: fallback to existing control-plane-tls cert when secure-address cert is missing,
    // sanitize untrusted host characters, and shell-quote paths with spaces.
    const existingTlsFallback = new Set<string>([
      '/etc/goodvibes/cp cert.pem',
      '/etc/goodvibes/cp key.pem',
      join('/opt/homebrew/bin', 'mkcert'),
    ]);
    const sanitized = detectGuidedHttpsOptions({
      probeTailscale: false,
      host: 'evil.local; rm -rf /',
      certDir: '/home/alice smith/.goodvibes/certs',
      configuredCertFile: '/missing/cert.pem',
      configuredKeyFile: '/missing/key.pem',
      controlPlaneTlsCertFile: '/etc/goodvibes/cp cert.pem',
      controlPlaneTlsKeyFile: '/etc/goodvibes/cp key.pem',
      envPath: '/opt/homebrew/bin',
      fileExists: (p) => existingTlsFallback.has(p),
      platform: 'linux',
    });
    expect(sanitized.recommendedKind).toBe('local-cert');
    expect(sanitized.localCert.source).toBe('control-plane-tls');
    expect(sanitized.localCert.exists).toBe(true);
    expect(sanitized.localCert.enableCommand).toContain("--cert-file '/etc/goodvibes/cp cert.pem'");
    expect(sanitized.mkcert.host).toBe('goodvibes.local');
    expect(sanitized.mkcert.generateCommand).toContain("mkdir -p '/home/alice smith/.goodvibes/certs' && mkcert -cert-file '/home/alice smith/.goodvibes/certs/lan-cert.pem'");

    const checklist = formatGuidedHttpsChecklist(detected).join('\n');
    expect(checklist).toContain('PWA install');
    expect(checklist).toContain('Web Push');
    expect(checklist).toContain('WebAuthn passkeys');
    expect(checklist).toContain('camera');
    expect(checklist).toContain('microphone');
    expect(checklist).toContain('Plain HTTP fallback');
    expect(checklist).toContain('tailscale serve --bg http://127.0.0.1:4421');
    expect(checklist).toContain('--https-tailscale');
    expect(checklist).toContain('mkcert -cert-file');
    expect(checklist).toContain('goodvibes-daemon webui enable --lan --https');

    // Control: when Tailscale is absent and no local cert exists, mkcert is recommended; when none exist, built-in is recommended.
    const mkcertOnly = detectGuidedHttpsOptions({
      probeTailscale: false,
      envPath: '/opt/homebrew/bin',
      fileExists: (p) => p === join('/opt/homebrew/bin', 'mkcert'),
      platform: 'linux',
    });
    expect(mkcertOnly.recommendedKind).toBe('mkcert');

    const builtInOnly = detectGuidedHttpsOptions({
      probeTailscale: false,
      envPath: '/usr/bin',
      fileExists: () => false,
      platform: 'linux',
    });
    expect(builtInOnly.recommendedKind).toBe('built-in');
    expect(builtInOnly.mkcert.available).toBe(false);
    expect(builtInOnly.localCert.configured).toBe(false);
  });

  test('buildCompactionRestoreCard emits inline restore card for applied compactions and omits restore box on kept-original/failed', () => {
    const applied = buildCompactionRestoreCard({
      trigger: 'auto',
      strategy: 'structured',
      messagesBefore: 42,
      messagesAfter: 6,
      tokensBefore: 84_000,
      tokensAfter: 12_600,
      qualityScore: 91,
      qualityGrade: 'A',
      lowQuality: false,
      instructionsReinjected: true,
      validationPassed: true,
      sectionsIncluded: ['task', 'files'],
      outcome: 'applied',
      snapshotId: 'cmp_abc123456_001abcd',
    });
    expect(applied.startsWith('[Compaction] Receipt:')).toBe(true);
    expect(applied).toContain('42 → 6 messages (36 summarized)');
    expect(applied).toContain('saved ~71,400, 85%');
    expect(applied).toContain('Restore pre-compaction context');
    expect(applied).toContain('Snapshot: cmp_abc123456_001abcd');
    expect(applied).toContain('Ctrl+P → Restore conversation before a compaction');
    expect(applied).toContain('This conversation → Controls (Ctrl+P → See what compaction removed)');
    expect(applied).not.toContain('Sessions place → Compactions');
    expect(applied).not.toContain('/session compaction-restore');
    expect(applied).not.toContain('/session compactions');
    expect(applied).not.toContain('Ctrl+K');

    const keptOriginal = buildCompactionRestoreCard({
      trigger: 'auto',
      strategy: 'structured',
      messagesBefore: 42,
      messagesAfter: 42,
      tokensBefore: 84_000,
      tokensAfter: 84_000,
      qualityScore: 30,
      qualityGrade: 'F',
      lowQuality: true,
      instructionsReinjected: false,
      validationPassed: false,
      sectionsIncluded: [],
      outcome: 'kept-original',
    });
    expect(keptOriginal).toContain('kept original');
    expect(keptOriginal).not.toContain('Restore pre-compaction context');
    expect(keptOriginal).not.toContain('Restore conversation before a compaction');
  });

  test('daemon capabilities.run executes session.compactions.restore against a live session and refuses missing snapshots', async () => {
    const conv = new ConversationManager();
    conv.addUserMessage('Original user prompt before compaction');
    conv.addAssistantMessage('Detailed assistant analysis before compaction');
    const snap = recordCompactionSnapshot({
      sessionId: 'sess-web-restore-1',
      timestamp: Date.now(),
      trigger: 'auto',
      strategy: 'structured',
      messagesBefore: 2,
      messagesAfter: 1,
      tokensBeforeEstimate: 9_500,
      tokensAfterEstimate: 1_200,
      before: conv.toJSON() as Record<string, unknown>,
    });

    // Record a second snapshot owned by another session to prove strict session scoping (W2-01)
    const otherConv = new ConversationManager();
    otherConv.addUserMessage('Confidential prompt from another session');
    const otherSnap = recordCompactionSnapshot({
      sessionId: 'sess-other-secret',
      timestamp: Date.now() + 1,
      trigger: 'auto',
      strategy: 'structured',
      messagesBefore: 1,
      messagesAfter: 1,
      tokensBeforeEstimate: 500,
      tokensAfterEstimate: 100,
      before: otherConv.toJSON() as Record<string, unknown>,
    });

    // Replace conversation with compacted handoff
    conv.replaceMessagesForLLM([{ role: 'user', content: 'IMPORTANT: This session is not new! Context was compacted' }]);
    expect(conv.getMessagesForLLM().length).toBe(1);

    const holder = new SessionLiveTurnControlsHolder();
    holder.setSessionOwners((sid) => (sid === 'sess-web-restore-1' ? ['member-allowed'] : []));
    holder.bindSession('sess-web-restore-1', {
      cancelToolCall: () => false,
      listQueuedMessages: () => [],
      editQueuedMessage: () => false,
      deleteQueuedMessage: () => false,
      restoreCompactionSnapshot: (ref: string) => {
        const matched = getCompactionSnapshot(ref, 'sess-web-restore-1');
        if (!matched) {
          return { restored: false, reason: `No pre-compaction snapshot matched "${ref}".` };
        }
        conv.fromJSON(matched.before as Parameters<ConversationManager['fromJSON']>[0]);
        return {
          restored: true,
          snapshotId: matched.snapshotId,
          messagesBefore: matched.messagesBefore,
          tokensBeforeEstimate: matched.tokensBeforeEstimate,
        };
      },
    });

    let gateDecision: { readonly approved: boolean; readonly reason?: string } = { approved: false, reason: 'Owner denied restore.' };
    let gateCalls = 0;
    const catalog = new GatewayMethodCatalog();
    const restoreEntry = entryOfDefinition(SESSION_COMPACTION_RESTORE as never, {
      name: 'session',
      title: 'Session',
    });
    registerCapabilityGatewayMethods(catalog, {
      catalog: async () => new CapabilityCatalog([restoreEntry]),
      services: {} as never,
      invokeMethod: async () => ({}),
      sessionLiveTurnControls: holder,
      gate: async () => {
        gateCalls += 1;
        return gateDecision;
      },
    });

    const ownerContext = {
      actor: localOwnerActor(),
      credentialKind: 'local' as const,
      principalKind: 'user' as const,
      principalId: 'owner',
    };

    // W2-02: Missing sessionId is refused (no fallback to unbound default controls with empty owners)
    let missingSessionErr: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: { id: 'session.compactions.restore', inputs: { snapshot: snap.snapshotId } },
        context: ownerContext,
      });
    } catch (error) {
      missingSessionErr = error;
    }
    expect((missingSessionErr as { readonly code?: string }).code).toBe('CAPABILITY_INPUT_INVALID');

    // W2-02: Model actors are refused with MODEL_NEVER before reaching session controls
    let modelErr: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: { id: 'session.compactions.restore', sessionId: 'sess-web-restore-1', inputs: { snapshot: snap.snapshotId } },
        context: {
          actor: agentActor(localOwnerActor()),
          credentialKind: 'agent',
          principalKind: 'bot',
          principalId: 'agent-1',
        },
      });
    } catch (error) {
      modelErr = error;
    }
    expect((modelErr as { readonly code?: string }).code).toBe('MODEL_NEVER');

    // W2-02: Device without `write:sessions` scope is refused with MISSING_RIGHT before reaching the gate
    const readOnlyDeviceActor = actorFromPrincipal({
      principalId: 'device-readonly',
      principalKind: 'token',
      credentialKind: 'device-token',
      scopes: ['read:sessions'],
    }, NO_OWNER_USER, 'http');
    let scopeErr: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: { id: 'session.compactions.restore', sessionId: 'sess-web-restore-1', inputs: { snapshot: snap.snapshotId } },
        context: {
          actor: readOnlyDeviceActor,
          credentialKind: 'device-token',
          principalKind: 'token',
          principalId: 'device-readonly',
        },
      });
    } catch (error) {
      scopeErr = error;
    }
    expect((scopeErr as { readonly code?: string }).code).toBe('MISSING_RIGHT');
    expect(gateCalls).toBe(0);

    // W2-02: Non-owner-press caller goes through the capability gate (refused when gate denies)
    let gateDeniedErr: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: { id: 'session.compactions.restore', sessionId: 'sess-web-restore-1', inputs: { snapshot: snap.snapshotId } },
        context: {
          actor: systemActor('automation-caller'),
          principalKind: 'service',
          principalId: 'automation-caller',
        },
      });
    } catch (error) {
      gateDeniedErr = error;
    }
    expect(gateCalls).toBe(1);
    expect((gateDeniedErr as { readonly code?: string }).code).toBe('CAPABILITY_NOT_APPROVED');
    expect(conv.getMessagesForLLM().length).toBe(1);

    // W2-01: Cross-session snapshot ID from another session is strictly refused
    let crossSessionErr: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: {
          id: 'session.compactions.restore',
          sessionId: 'sess-web-restore-1',
          inputs: { snapshot: otherSnap.snapshotId },
        },
        context: ownerContext,
      });
    } catch (error) {
      crossSessionErr = error;
    }
    expect((crossSessionErr as { readonly code?: string }).code).toBe('COMPACTION_RESTORE_FAILED');
    expect(conv.getMessagesForLLM().length).toBe(1);

    // Owner restores its own session's snapshot cleanly
    gateDecision = { approved: true };
    const response = await catalog.invoke('capabilities.run', {
      body: {
        id: 'session.compactions.restore',
        sessionId: 'sess-web-restore-1',
        inputs: { snapshot: snap.snapshotId },
      },
      context: ownerContext,
    }) as { readonly ok: boolean; readonly text: string; readonly data: { readonly snapshotId: string; readonly messagesBefore: number } };

    expect(response.ok).toBe(true);
    expect(response.data.snapshotId).toBe(snap.snapshotId);
    expect(response.data.messagesBefore).toBe(2);
    expect(conv.getMessagesForLLM().length).toBe(2);
    expect(conv.getLastUserMessage()).toBe('Original user prompt before compaction');

    // Control: unknown snapshot id is refused honestly with 409 COMPACTION_RESTORE_FAILED
    let caught: unknown;
    try {
      await catalog.invoke('capabilities.run', {
        body: {
          id: 'session.compactions.restore',
          sessionId: 'sess-web-restore-1',
          inputs: { snapshot: 'cmp_missing_0000000' },
        },
        context: ownerContext,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { readonly code?: string }).code).toBe('COMPACTION_RESTORE_FAILED');
  });
});
