import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState } from '@goodvibes/client-runtime';
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { highlightCodeLines, highlightCodeLinesAsync } from '../lib/highlight.ts';
import { ArtifactsPanel } from './ArtifactsPanel.tsx';
import {
  AttemptComparison,
  isAttemptFailed,
  isAttemptPassed,
  resolveInitialWinnerId,
  type ContractAttemptView,
} from './AttemptComparison.tsx';
import { AutonomySlider } from './AutonomySlider.tsx';
import { BranchCompareDrawer, DEFAULT_VISIBLE_DIFF_ROWS, collectBranchLineage } from './BranchCompareDrawer.tsx';
import { ChatView } from './ChatView.tsx';
import {
  CompactionRestoreCard,
  computeCompactionSavings,
  type CompactionSnapshotSummary,
} from './CompactionRestoreCard.tsx';
import { ConsolidationReceipts } from './ConsolidationReceipts.tsx';
import { KnowledgeMap, buildKnowledgeSvgDataUri } from './KnowledgeMap.tsx';
import { KnowledgePacketPanel, clampPacketBudgetTokens } from './KnowledgePacketPanel.tsx';
import {
  MarkdownMessage,
  classifyMarkdownImageSource,
  isMarkdownImageApproved,
  isSafeAttachmentImageMime,
  markdownUrlTransform,
} from './MarkdownMessage.tsx';
import { MemoryProvenanceChip, resolveProvenanceMemoryIds } from './MemoryProvenanceChip.tsx';
import { ConnectionGate } from './Overlays.tsx';
import { PairingQrScanner, startPairingQrSession } from './PairingQrScanner.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';
import { TurnFailureRow } from './TurnFailureRow.tsx';
import { WorkView, parseContractCriteria, parseWorkApprovalParams } from './WorkView.tsx';

const noop = (): void => {};

describe('MarkdownMessage security guards & highlight auto-detect', () => {
  test('classifyMarkdownImageSource blocks all same-origin paths and unsafe schemes', () => {
    const base = 'https://gv.example/chat';
    // All same-origin paths (including unserved /api/artifacts/ routes) MUST be blocked
    expect(classifyMarkdownImageSource('/api/events', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('/health', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('/api/artifacts/chart.png', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('/goodvibes/api/artifacts/chart.png', 'https://proxy.example/goodvibes/chat').kind).toBe('blocked');
    expect(classifyMarkdownImageSource('/api/artifacts/chart.png', 'https://proxy.example/goodvibes/').kind).toBe('blocked');
    // Safe raster data URI IS auto-inlined
    const pngData = 'data:image/png;base64,iVBORw0KGgo=';
    expect(classifyMarkdownImageSource(pngData, base)).toEqual({ kind: 'inline', url: pngData });
    // SVG / file / blob / javascript / credentials MUST be blocked (even for click-to-load)
    expect(classifyMarkdownImageSource('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('file:///etc/passwd', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('blob:https://gv.example/123', base).kind).toBe('blocked');
    expect(classifyMarkdownImageSource('javascript:alert(1)', base).kind).toBe('blocked');
    const credImg = ['https://', 'u', ':', 'p', '@cdn.example/x.png'].join('');
    expect(classifyMarkdownImageSource(credImg, base).kind).toBe('blocked');

    // Remote HTTPS requires explicit click-to-load privacy guard
    const remote = classifyMarkdownImageSource('https://cdn.example/photo.png', base);
    expect(remote).toEqual({
      kind: 'remote',
      url: 'https://cdn.example/photo.png',
      hostLabel: 'cdn.example',
    });
  });

  test('isSafeAttachmentImageMime and markdownUrlTransform reject SVG data URIs', () => {
    expect(isSafeAttachmentImageMime('image/png')).toBe(true);
    expect(isSafeAttachmentImageMime('image/webp')).toBe(true);
    expect(isSafeAttachmentImageMime('image/svg+xml')).toBe(false);
    expect(isSafeAttachmentImageMime('text/html')).toBe(false);

    const pngData = 'data:image/png;base64,AAAA';
    expect(markdownUrlTransform(pngData, 'src', { tagName: 'img', type: 'element', properties: {}, children: [] })).toBe(pngData);
    expect(
      markdownUrlTransform(
        'data:image/svg+xml;base64,AAAA',
        'src',
        { tagName: 'img', type: 'element', properties: {}, children: [] },
      ),
    ).toBe('');
  });

  test('MarkdownMessage renders privacy guard for remote images and blocks same-origin /api/events', () => {
    const html = renderToStaticMarkup(
      <MarkdownMessage
        content={[
          '![leak](/api/events)',
          '![remote](https://cdn.example/pic.png)',
          '![inline](data:image/png;base64,AAAA)',
        ].join('\n\n')}
      />,
    );
    expect(html).toContain('Blocked image');
    expect(html).toContain('Remote image blocked for privacy (cdn.example)');
    expect(html).toContain('Load image');
    expect(html).toContain('data:image/png;base64,AAAA');
    expect(html).not.toContain('src="https://cdn.example/pic.png"');
  });

  test('isMarkdownImageApproved keys remote image consent strictly to the approved URL', () => {
    const first = classifyMarkdownImageSource('https://cdn.example/a.png', 'https://gv.example/');
    const second = classifyMarkdownImageSource('https://tracker.evil/pixel.png', 'https://gv.example/');
    const inline = classifyMarkdownImageSource('data:image/png;base64,AAAA', 'https://gv.example/');
    const blocked = classifyMarkdownImageSource('/api/events', 'https://gv.example/');

    expect(isMarkdownImageApproved(first, null)).toBe(false);
    expect(isMarkdownImageApproved(first, 'https://cdn.example/a.png')).toBe(true);
    // Changing src to another remote URL MUST NOT inherit prior consent
    expect(isMarkdownImageApproved(second, 'https://cdn.example/a.png')).toBe(false);
    expect(isMarkdownImageApproved(inline, null)).toBe(true);
    expect(isMarkdownImageApproved(blocked, 'https://gv.example/api/events')).toBe(false);
  });

  test('ArtifactsPanel renders raster image attachments in <img> but blocks raw SVG data URI attachments', () => {
    const svgMsg: MessageRecord = {
      id: 'm_svg',
      sessionId: 's_1',
      role: 'user',
      content: 'uploaded svg',
      deliveryState: 'sent',
      createdAt: 1,
      updatedAt: 1,
      attachments: [
        {
          id: 'att_svg',
          name: 'payload.svg',
          mimeType: 'image/svg+xml',
          sizeBytes: 32,
          dataBase64: 'PHN2Zz48c2NyaXB0Lz48L3N2Zz4=',
        },
      ],
    };
    const svgHtml = renderToStaticMarkup(
      <ArtifactsPanel open={true} messages={[svgMsg]} onClose={noop} onNotify={noop} />,
    );
    expect(svgHtml).not.toContain('<img');

    const pngMsg: MessageRecord = {
      id: 'm_png',
      sessionId: 's_1',
      role: 'user',
      content: 'uploaded png',
      deliveryState: 'sent',
      createdAt: 2,
      updatedAt: 2,
      attachments: [
        {
          id: 'att_png',
          name: 'shot.png',
          mimeType: 'image/png',
          sizeBytes: 16,
          dataBase64: 'iVBORw0KGgo=',
        },
      ],
    };
    const pngHtml = renderToStaticMarkup(
      <ArtifactsPanel open={true} messages={[pngMsg]} onClose={noop} onNotify={noop} />,
    );
    expect(pngHtml).toContain('<img');
    expect(pngHtml).toContain('data:image/png;base64,iVBORw0KGgo=');
  });

  test('highlightCodeLinesAsync auto-detects untagged completed code blocks but skips auto-detect when disabled', async () => {
    const tsCode = 'export interface User { readonly id: string; }\nexport function greet(u: User): string { return u.id; }';
    const auto = await highlightCodeLinesAsync(tsCode, undefined, { autoDetect: true });
    expect(auto.language).not.toBe('plaintext');
    const streaming = highlightCodeLines(tsCode, undefined, { autoDetect: false });
    expect(streaming.language).toBe('plaintext');
  });
});

describe('component parity & defect regression proofs', () => {
  test('MemoryProvenanceChip honors honest-absence and prefers explicit daemon memoryIds', () => {
    // Honest-absence: even when enabled=true, empty memoryIds renders nothing
    const emptyHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        content="Normal response without any memories."
        onNotify={noop}
      />,
    );
    expect(emptyHtml).toBe('');

    // Explicit daemon IDs take precedence over prose regex
    expect(
      resolveProvenanceMemoryIds({
        explicitMemoryIds: ['mem_daemon_1'],
        content: 'Prose mentioning mem_prose_2',
      }),
    ).toEqual(['mem_daemon_1']);

    const populatedHtml = renderToStaticMarkup(
      <MemoryProvenanceChip
        client={null}
        enabled={true}
        explicitMemoryIds={['mem_alpha', 'mem_beta']}
        content="Response using injected context."
        onNotify={noop}
      />,
    );
    expect(populatedHtml).toContain('Memory provenance (2 records)');
  });

  test('AttemptComparison supports live mod-contracts ContractAttemptRecord fields (unifiedDiff, verificationStatus) and guards failed winners', () => {
    const attempts: ContractAttemptView[] = [
      {
        id: 'att_1',
        contractId: 'c_1',
        label: 'Attempt 1',
        driverId: 'native',
        model: 'gpt-5',
        summary: 'Failed build',
        winner: false,
        verificationStatus: 'failed',
        failureReason: 'TypeScript exit code 2',
        tokensUsed: 14200,
        costUsd: 0.0421,
        toolCalls: 6,
      },
      {
        id: 'att_2',
        contractId: 'c_1',
        label: 'Attempt 2',
        driverId: 'claude-code',
        summary: 'All tests green',
        winner: true,
        verificationStatus: 'passed',
        unifiedDiff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
    ];

    expect(isAttemptFailed(attempts[0]!)).toBe(true);
    expect(isAttemptPassed(attempts[0]!)).toBe(false);
    expect(isAttemptFailed(attempts[1]!)).toBe(false);
    expect(isAttemptPassed(attempts[1]!)).toBe(true);
    expect(resolveInitialWinnerId([], '')).toBe('');
    expect(resolveInitialWinnerId(attempts, '')).toBe('att_2');

    const html = renderToStaticMarkup(
      <AttemptComparison
        client={null}
        contractId="c_1"
        contractGoal="Ship fix"
        attempts={attempts}
        onWinnerPicked={async () => {}}
        onNotify={noop}
      />,
    );
    expect(html).toContain('TypeScript exit code 2');
    expect(html).toContain('14,200 tok');
    expect(html).toContain('$0.0421');
    expect(html).toContain('6 tool calls');
    expect(html).toContain('gv-pill-danger');
    expect(html).toContain('failed');
    expect(html).toContain('gv-pill-ok');
    expect(html).toContain('passed');
    expect(html).toContain('Show Worktree Diff (1 file)');
    expect(html).toContain('Current Winner');

    // When the only/selected candidate has verificationStatus === 'failed', Promote button must be disabled
    const failedOnlyHtml = renderToStaticMarkup(
      <AttemptComparison
        client={null}
        contractId="c_1"
        contractGoal="Ship fix"
        attempts={[attempts[0]!]}
        onWinnerPicked={async () => {}}
        onNotify={noop}
      />,
    );
    expect(failedOnlyHtml).toContain('Promote Attempt 1 as Winner');
    expect(failedOnlyHtml).toContain('disabled=""');
  });

  test('WorkView parses contract criteria and opens Approvals tab focused on deep-linked approvalId', () => {
    expect(parseContractCriteria('Ship auth refactor', '- Unit tests pass\n2. Zero type errors')).toEqual([
      'Unit tests pass',
      'Zero type errors',
    ]);
    expect(parseContractCriteria('Ship auth refactor', '')).toEqual(['Ship auth refactor']);

    expect(parseWorkApprovalParams(new URLSearchParams('approvalAction=deny&approvalId=apr_7'))).toEqual({
      initialTab: 'approvals',
      pendingApproval: { approvalId: 'apr_7', action: 'deny' },
    });
    expect(parseWorkApprovalParams(new URLSearchParams('approvalId=apr_8'))).toEqual({
      initialTab: 'approvals',
      pendingApproval: { approvalId: 'apr_8' },
    });

    const baseState = createInitialClientState();
    const stateWithApproval = {
      ...baseState,
      approvals: [
        {
          id: 'apr_7',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          callId: 'call_1',
          toolName: 'bash',
          riskClass: 'exec' as const,
          status: 'pending' as const,
          summary: 'Run git push origin main',
          createdAt: 1,
        },
      ],
    };
    const workHtml = renderToStaticMarkup(
      <WorkView
        client={null}
        state={stateWithApproval}
        initialTab="approvals"
        focusApprovalId="apr_7"
        onSelectSession={noop}
        usageMachines={[]}
        onOpenConversation={noop}
        onNotify={noop}
      />,
    );
    expect(workHtml).toContain('Run git push origin main');
    expect(workHtml).toContain('data-focused-approval="true"');
    expect(workHtml).toContain('From notification');
    expect(workHtml).toContain('Approve Once');
    expect(workHtml).not.toContain('Create Work Contract');
  });

  test('PairingQrScanner reports getUserMedia rejection when active and suppresses error after cleanup', async () => {
    const activeErrors: Array<string | null> = [];
    const activeSession = startPairingQrSession({
      isSecureContext: true,
      getUserMedia: async () => {
        throw new Error('NotAllowedError: Camera permission denied');
      },
      getVideo: () => null,
      getCanvas: () => null,
      onError: (msg) => activeErrors.push(msg),
      onStatus: noop,
      onDetected: noop,
    });
    await activeSession.done;
    expect(activeErrors).toEqual([null, 'NotAllowedError: Camera permission denied']);

    // If unmounted (cleanup called) before getUserMedia rejects, stale error must NOT be set
    let rejectMedia: ((err: Error) => void) | null = null;
    const unmountedErrors: Array<string | null> = [];
    const unmountedSession = startPairingQrSession({
      isSecureContext: true,
      getUserMedia: () =>
        new Promise<MediaStream>((_resolve, reject) => {
          rejectMedia = reject;
        }),
      getVideo: () => null,
      getCanvas: () => null,
      onError: (msg) => unmountedErrors.push(msg),
      onStatus: noop,
      onDetected: noop,
    });
    unmountedSession.cleanup();
    rejectMedia!(new Error('Camera aborted after unmount'));
    await unmountedSession.done;
    expect(unmountedErrors).toEqual([null]);
  });

  test('ConnectionGate renders Dismiss & Keep Current Daemon for blocked external ?ws= and closes when dismissed while connected', () => {
    const blockedHtml = renderToStaticMarkup(
      <ConnectionGate
        connection="connected"
        blockedExternalNotice={{
          wsUrl: 'wss://evil.example/ws',
          reason: 'Blocked unconfirmed external daemon URL from query parameter (wss://evil.example/ws).',
        }}
        onDismissBlockedExternal={noop}
        onReconnect={noop}
      />,
    );
    expect(blockedHtml).toContain('Blocked unconfirmed external daemon URL');
    expect(blockedHtml).toContain('Dismiss &amp; Keep Current Daemon');

    const dismissedHtml = renderToStaticMarkup(
      <ConnectionGate
        connection="connected"
        blockedExternalNotice={undefined}
        onDismissBlockedExternal={noop}
        onReconnect={noop}
      />,
    );
    expect(dismissedHtml).toBe('');
  });

  test('BranchCompareDrawer collects multi-hop lineage and avoids all-deleted diff with single branch', () => {
    const mkSession = (id: string, parentSessionId?: string): SessionRecord => ({
      id,
      projectId: 'p1',
      title: `Session ${id}`,
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
      ...(parentSessionId ? { parentSessionId } : {}),
    });

    const a = mkSession('A');
    const b = mkSession('B', 'A');
    const c = mkSession('C', 'B');
    const cousin = mkSession('D', 'A');
    const unrelated = mkSession('Z');

    const lineage = collectBranchLineage(c, [a, b, c, cousin, unrelated]);
    expect(lineage.map((s) => s.id).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(DEFAULT_VISIBLE_DIFF_ROWS).toBe(800);

    const msgs: MessageRecord[] = [
      { id: 'm1', sessionId: 'A', role: 'user', content: 'Hello', deliveryState: 'sent', createdAt: 1, updatedAt: 1 },
    ];
    const singleBranchHtml = renderToStaticMarkup(
      <BranchCompareDrawer
        open={true}
        initialMode="chat"
        onClose={noop}
        client={null}
        activeCwd="."
        activeSession={a}
        activeMessages={msgs}
        branchSiblings={[a]}
        onNotify={noop}
      />,
    );
    expect(singleBranchHtml).toContain('No sibling conversation branches found for this session');
    expect(singleBranchHtml).not.toContain('- [user] Hello');
  });

  test('CompactionRestoreCard computes percentage saved, renders handoff summary, and disables restore during active turn', () => {
    const snap: CompactionSnapshotSummary = {
      snapshotId: 'snap_1',
      sessionId: 'sess_1',
      timestamp: 1_700_000_000_000,
      trigger: 'manual',
      strategy: 'summary',
      messagesBefore: 24,
      messagesAfter: 4,
      tokensBeforeEstimate: 10_000,
      tokensAfterEstimate: 2_500,
      handoffText: 'Preserved architecture decisions and pending test tasks.',
    };
    expect(computeCompactionSavings(snap)).toEqual({
      compactedCount: 20,
      savedTokens: 7500,
      savedPercent: 75,
    });

    const html = renderToStaticMarkup(
      <CompactionRestoreCard
        client={null}
        sessionId="sess_1"
        messageCount={4}
        disabled={true}
        snapshotsOverride={[snap]}
        onRestored={noop}
        onNotify={noop}
      />,
    );
    expect(html).toContain('~7,500 tok saved (75%)');
    expect(html).toContain('Restore Pre-Compaction');
    expect(html).toContain('Wait for the active turn to finish before restoring context');
    expect(html).toContain('disabled=""');
  });

  test('KnowledgeMap uses theme palette, KnowledgePacketPanel clamps cleanly, and remaining components render cleanly', () => {
    const svgUri = buildKnowledgeSvgDataUri(
      [{ id: 'n1', title: 'Auth Flow', revision: 1, updatedAt: 1 }],
      [],
      'n1',
      {
        bg: '#ffffff',
        nodeFill: '#f4f6f9',
        nodeActiveFill: '#0f766e',
        nodeStroke: '#0f766e',
        nodeActiveStroke: '#111827',
        edgeStroke: '#d1d5db',
        text: '#111827',
        muted: '#4b5563',
      },
    );
    const decodedSvg = decodeURIComponent(svgUri.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''));
    expect(decodedSvg).toContain('fill="#ffffff"');
    expect(decodedSvg).not.toContain('#0b0e14');

    expect(clampPacketBudgetTokens('50')).toBe(128);
    expect(clampPacketBudgetTokens('500')).toBe(500);
    expect(clampPacketBudgetTokens('99999')).toBe(32000);
    expect(clampPacketBudgetTokens('')).toBe(2000);

    const mapHtml = renderToStaticMarkup(<KnowledgeMap client={null} refreshNonce={0} onNotify={noop} />);
    expect(mapHtml).toContain('Knowledge Map (0 nodes');
    expect(mapHtml).toContain('Raw JSON');

    const packetHtml = renderToStaticMarkup(
      <KnowledgePacketPanel client={null} onInsertPrompt={noop} onNotify={noop} />,
    );
    expect(packetHtml).toContain('Knowledge Packet Builder');

    const receiptsHtml = renderToStaticMarkup(
      <ConsolidationReceipts client={null} onChanged={noop} onNotify={noop} />,
    );
    expect(receiptsHtml).toContain('Memory Consolidation');

    const sliderHtml = renderToStaticMarkup(
      <AutonomySlider value="medium" variant="full" onChange={noop} />,
    );
    expect(sliderHtml).toContain('Autonomy level');

    const failureHtml = renderToStaticMarkup(
      <TurnFailureRow
        errorText="401 Unauthorized: invalid API key"
        onRetry={noop}
        onSwitchModel={noop}
        onSignIn={noop}
      />,
    );
    expect(failureHtml).toContain('Sign In / Credentials');

    expect(renderToStaticMarkup(<PairingQrScanner open={false} onDetected={noop} onClose={noop} />)).toBe('');
    expect(renderToStaticMarkup(<PairingQrScanner open={true} onDetected={noop} onClose={noop} />)).toContain('Scan Pairing QR Code');

    const phoneHtml = renderToStaticMarkup(<PhoneNodeView client={null} onNotify={noop} />);
    expect(phoneHtml).toContain('Local Phone-as-Node Runtime');
    expect(phoneHtml).toContain('loopback');
    expect(phoneHtml).toContain('Capability Activity Log');

    const authGateHtml = renderToStaticMarkup(
      <ConnectionGate
        connection="disconnected"
        lastError="SSE connection failed (401)"
        onReconnect={noop}
      />,
    );
    expect(authGateHtml).toContain('Disconnected from local daemon');
    expect(authGateHtml).not.toContain('SSE connection failed (401)');
  });

  test('ChatView and WorkView render honest network isolation warnings and never show Offline when networkIsolationUnavailable is true', () => {
    const activeSess: SessionRecord = {
      id: 'sess_ext',
      projectId: 'proj_1',
      title: 'Claude Session',
      driverId: 'claude-code',
      status: 'waiting_approval',
      activeTurnId: 'turn_1',
      createdAt: 1,
      updatedAt: 1,
    };
    const unavailableState = {
      ...createInitialClientState(),
      sessions: [activeSess],
      approvals: [
        {
          id: 'apr_unavail',
          sessionId: activeSess.id,
          turnId: 'turn_1',
          callId: 'call_1',
          toolName: 'Bash',
          riskClass: 'exec' as const,
          status: 'pending' as const,
          summary: 'Run curl https://api.github.com',
          detail: 'curl https://api.github.com',
          networkIsolationUnavailable: true,
          detectedDestinations: ['api.github.com'],
          createdAt: 1,
        },
      ],
    };

    const chatUnavailableHtml = renderToStaticMarkup(
      <ChatView
        client={null}
        state={unavailableState}
        activeSession={activeSess}
        activeCwd="."
        reasoningEffort="medium"
        onChangeReasoningEffort={noop}
        onSlashCommand={async () => false}
        onNotify={noop}
        onSelectSession={noop}
        onEnsureSession={async () => activeSess.id}
        onOpenSettings={noop}
        onOpenInspectorTab={noop}
      />,
    );
    expect(chatUnavailableHtml).toContain('External agent / unconfined host — GoodVibes cannot isolate network for this command');
    expect(chatUnavailableHtml).toContain('api.github.com');
    expect(chatUnavailableHtml).toContain('Approve Once');
    expect(chatUnavailableHtml).not.toContain('Approve Once (Offline)');
    expect(chatUnavailableHtml).not.toContain('Approve Once Offline');
    expect(chatUnavailableHtml).not.toContain('Approve Once (With Network)');
    expect(chatUnavailableHtml).not.toContain('Network isolated by default');

    const workUnavailableHtml = renderToStaticMarkup(
      <WorkView
        client={null}
        state={unavailableState}
        initialTab="approvals"
        onSelectSession={noop}
        usageMachines={[]}
        onOpenConversation={noop}
        onNotify={noop}
      />,
    );
    expect(workUnavailableHtml).toContain('External agent / unconfined host — GoodVibes cannot isolate network for this command');
    expect(workUnavailableHtml).toContain('api.github.com');
    expect(workUnavailableHtml).toContain('Approve Once');
    expect(workUnavailableHtml).not.toContain('Approve Once (Offline)');
    expect(workUnavailableHtml).not.toContain('Approve Once (With Network)');
    expect(workUnavailableHtml).not.toContain('Network isolated by default');

    const isolatedState = {
      ...createInitialClientState(),
      sessions: [{ ...activeSess, id: 'sess_native', driverId: 'native' as const }],
      approvals: [
        {
          id: 'apr_iso',
          sessionId: 'sess_native',
          turnId: 'turn_2',
          callId: 'call_2',
          toolName: 'exec',
          riskClass: 'exec' as const,
          status: 'pending' as const,
          summary: 'Run curl https://registry.npmjs.org',
          detail: 'curl https://registry.npmjs.org',
          networkIsolated: true,
          detectedDestinations: ['registry.npmjs.org'],
          createdAt: 2,
        },
      ],
    };

    const workIsolatedHtml = renderToStaticMarkup(
      <WorkView
        client={null}
        state={isolatedState}
        initialTab="approvals"
        onSelectSession={noop}
        usageMachines={[]}
        onOpenConversation={noop}
        onNotify={noop}
      />,
    );
    expect(workIsolatedHtml).toContain('Network isolated by default');
    expect(workIsolatedHtml).toContain('registry.npmjs.org');
    expect(workIsolatedHtml).toContain('Approve Once (With Network)');
    expect(workIsolatedHtml).toContain('Approve Once (Offline)');
  });
});
