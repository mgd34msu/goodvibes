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
import { systemActor } from '@goodvibes/engine/daemon-api/http-policy';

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
    expect(detected.mkcert.generateCommand).toContain('mkcert -cert-file /home/tester/.goodvibes/certs/lan-cert.pem');
    expect(detected.mkcert.generateCommand).toContain('192.168.1.42 localhost 127.0.0.1');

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
    expect(applied).toContain('/session compaction-restore cmp_abc123456_001abcd');
    expect(applied).toContain('/session compactions');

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
    expect(keptOriginal).not.toContain('/session compaction-restore');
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

    // Replace conversation with compacted handoff
    conv.replaceMessagesForLLM([{ role: 'user', content: 'IMPORTANT: This session is not new! Context was compacted' }]);
    expect(conv.getMessagesForLLM().length).toBe(1);

    const holder = new SessionLiveTurnControlsHolder();
    holder.bindSession('sess-web-restore-1', {
      cancelToolCall: () => false,
      listQueuedMessages: () => [],
      editQueuedMessage: () => false,
      deleteQueuedMessage: () => false,
      restoreCompactionSnapshot: (ref: string) => {
        if (ref !== snap.snapshotId && ref !== 'latest') {
          return { restored: false, reason: `No pre-compaction snapshot matched "${ref}".` };
        }
        conv.fromJSON(snap.before as Parameters<ConversationManager['fromJSON']>[0]);
        return {
          restored: true,
          snapshotId: snap.snapshotId,
          messagesBefore: snap.messagesBefore,
          tokensBeforeEstimate: snap.tokensBeforeEstimate,
        };
      },
    });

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
    });

    const response = await catalog.invoke('capabilities.run', {
      body: {
        id: 'session.compactions.restore',
        sessionId: 'sess-web-restore-1',
        inputs: { snapshot: snap.snapshotId },
      },
      context: {
        actor: systemActor('in-process'),
        credentialKind: 'local',
        principalKind: 'user',
        principalId: 'owner',
      },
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
        context: {
          actor: systemActor('in-process'),
          credentialKind: 'local',
          principalKind: 'user',
          principalId: 'owner',
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { readonly code?: string }).code).toBe('COMPACTION_RESTORE_FAILED');
  });
});
