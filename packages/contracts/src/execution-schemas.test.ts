import { describe, expect, test } from 'bun:test';
import {
  AcpAgentRecordSchema,
  BranchSummaryRecordSchema,
  CheckpointRecordSchema,
  CodemodeJournalEntrySchema,
  CodemodeRunRecordSchema,
  EVENT_DOMAINS,
  getEventDomain,
  MessageRecordSchema,
  OneUseSecretPromptRecordSchema,
  SessionEventSchema,
  SessionRecordSchema,
  SessionWorkspaceRootSchema,
  TurnSignalRecordSchema,
  TurnSuspensionRecordSchema,
} from './index.ts';

describe('Execution schemas: multi-repo workspaces, session trees, durable execution & ACP registry', () => {
  test('SessionRecordSchema accepts suspended status, workspaceRoots, and activeLeafId', () => {
    const root = SessionWorkspaceRootSchema.parse({
      path: '/repos/api',
      projectId: 'proj_api',
      role: 'attached',
      readOnly: true,
      attachedAt: 1_700_000_000_000,
    });
    const session = SessionRecordSchema.parse({
      id: 'sess_1',
      projectId: 'proj_main',
      title: 'Multi-repo session',
      driverId: 'native',
      workspaceRoots: [
        { path: '/repos/main', projectId: 'proj_main', role: 'primary', attachedAt: 1_700_000_000_000 },
        root,
      ],
      activeLeafId: 'msg_leaf_2',
      status: 'suspended',
      activeTurnId: 'turn_1',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_100,
    });
    expect(session.status).toBe('suspended');
    expect(session.workspaceRoots).toHaveLength(2);
    expect(session.activeLeafId).toBe('msg_leaf_2');
  });

  test('CheckpointRecordSchema accepts optional multi-repo groupId, repoPath, projectId', () => {
    const cp = CheckpointRecordSchema.parse({
      id: 'cp_1',
      sessionId: 'sess_1',
      groupId: 'grp_1',
      repoPath: '/repos/api',
      projectId: 'proj_api',
      refName: 'refs/goodvibes/checkpoints/sess_1/cp_1',
      commitSha: 'a'.repeat(40),
      label: 'Turn 1',
      createdAt: 1_700_000_000_000,
    });
    expect(cp.groupId).toBe('grp_1');
    expect(cp.repoPath).toBe('/repos/api');
    expect(cp.projectId).toBe('proj_api');
  });

  test('MessageRecordSchema accepts parentId/branchId and BranchSummaryRecordSchema parses cleanly', () => {
    const msg = MessageRecordSchema.parse({
      id: 'msg_2',
      sessionId: 'sess_1',
      parentId: 'msg_1',
      branchId: 'branch_a',
      role: 'assistant',
      content: 'Branch answer',
      deliveryState: 'sent',
      createdAt: 100,
      updatedAt: 101,
    });
    expect(msg.parentId).toBe('msg_1');
    expect(msg.branchId).toBe('branch_a');

    const summary = BranchSummaryRecordSchema.parse({
      id: 'bs_1',
      sessionId: 'sess_1',
      branchId: 'branch_a',
      leafMessageId: 'msg_2',
      summary: 'Explored branch A',
      createdAt: 200,
    });
    expect(summary.branchId).toBe('branch_a');
  });

  test('Durable turn, codemode journal, ACP agent, and secret prompt schemas validate', () => {
    const susp = TurnSuspensionRecordSchema.parse({
      id: 'susp_1',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      reason: 'wait_for_approval_signal',
      wakeAt: 1_700_000_060_000,
      signalName: 'deploy_approved',
      payloadJson: '{"env":"prod"}',
      createdAt: 1_700_000_000_000,
    });
    expect(susp.status).toBe('suspended');

    const sig = TurnSignalRecordSchema.parse({
      id: 'sig_1',
      sessionId: 'sess_1',
      signalName: 'deploy_approved',
      idempotencyKey: 'idem_1',
      payloadJson: '{"ok":true}',
      createdAt: 1_700_000_010_000,
    });
    expect(sig.signalName).toBe('deploy_approved');

    const run = CodemodeRunRecordSchema.parse({
      id: 'cm_1',
      sessionId: 'sess_1',
      scriptHash: 'deadbeef',
      createdAt: 1_700_000_000_000,
    });
    expect(run.status).toBe('running');

    const entry = CodemodeJournalEntrySchema.parse({
      runId: 'cm_1',
      seq: 0,
      toolName: 'read_file',
      argsHash: 'abc123',
      resultJson: '{"output":"ok"}',
      createdAt: 1_700_000_000_500,
    });
    expect(entry.seq).toBe(0);

    const agent = AcpAgentRecordSchema.parse({
      id: 'acp_goose',
      name: 'Goose ACP',
      command: 'goose',
      args: ['acp'],
      sourceUrl: 'https://example.com/agents/goose.json',
      sha256: '0'.repeat(64),
      updatedAt: 1_700_000_000_000,
    });
    expect(agent.enabled).toBe(true);

    const prompt = OneUseSecretPromptRecordSchema.parse({
      id: 'sp_1',
      sessionId: 'sess_1',
      label: 'Enter deployment OTP',
      allowedToolName: 'browser.secretFill',
      allowedHost: 'deploy.example.com',
      expiresAt: 1_700_000_300_000,
      createdAt: 1_700_000_000_000,
    });
    expect(prompt.status).toBe('pending');
  });

  test('AcpAgentRecordSchema.sourceUrl rejects non-http(s) protocols and oversized URLs', () => {
    const base = {
      id: 'acp_bad',
      name: 'Bad ACP',
      command: 'goose',
      args: [],
      updatedAt: 1_700_000_000_000,
    };
    expect(AcpAgentRecordSchema.safeParse({ ...base, sourceUrl: 'file:///etc/passwd' }).success).toBe(false);
    expect(AcpAgentRecordSchema.safeParse({ ...base, sourceUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(AcpAgentRecordSchema.safeParse({ ...base, sourceUrl: 'data:text/plain;base64,QQ==' }).success).toBe(false);
    expect(
      AcpAgentRecordSchema.safeParse({ ...base, sourceUrl: `https://example.com/${'a'.repeat(2050)}` }).success,
    ).toBe(false);
    expect(AcpAgentRecordSchema.safeParse({ ...base, sourceUrl: 'http://localhost:8080/agent.json' }).success).toBe(true);
  });

  test('SessionEventSchema and getEventDomain cover durable execution events and every EVENT_DOMAINS entry is reachable', () => {
    const events = [
      {
        type: 'turn.suspended' as const,
        sessionId: 'sess_1',
        suspensionId: 'susp_1',
        reason: 'sleepUntil',
        wakeAt: 1_700_000_100_000,
      },
      {
        type: 'turn.resumed' as const,
        sessionId: 'sess_1',
        suspensionId: 'susp_1',
        resumedBy: 'timer' as const,
      },
      {
        type: 'signal.delivered' as const,
        sessionId: 'sess_1',
        signalId: 'sig_1',
        signalName: 'go',
      },
      {
        type: 'secret_prompt.requested' as const,
        prompt: {
          id: 'sp_1',
          sessionId: 'sess_1',
          label: 'MFA code',
          status: 'pending' as const,
          expiresAt: 1_700_000_300_000,
          createdAt: 1_700_000_000_000,
        },
      },
      {
        type: 'secret_prompt.resolved' as const,
        promptId: 'sp_1',
        sessionId: 'sess_1',
        status: 'submitted' as const,
        resolvedAt: 1_700_000_020_000,
      },
    ];

    const parsed = events.map((e) => SessionEventSchema.parse(e));
    expect(getEventDomain(parsed[0]!)).toBe('turn');
    expect(getEventDomain(parsed[1]!)).toBe('turn');
    expect(getEventDomain(parsed[2]!)).toBe('turn');
    expect(getEventDomain(parsed[3]!)).toBe('approval');
    expect(getEventDomain(parsed[4]!)).toBe('approval');

    // Every advertised domain in EVENT_DOMAINS must be produced by at least one SessionEvent variant.
    const sampleEvents = [
      { type: 'project.deleted' as const, projectId: 'p1' },
      { type: 'session.deleted' as const, sessionId: 's1' },
      { type: 'queue.deleted' as const, sessionId: 's1', itemId: 'q1' },
      {
        type: 'turn.tool_result' as const,
        sessionId: 's1',
        turnId: 't1',
        callId: 'c1',
        status: 'done' as const,
        finishedAt: 1,
      },
      {
        type: 'turn.completed' as const,
        sessionId: 's1',
        turnId: 't1',
        assistantMessageId: 'm1',
        content: 'ok',
      },
      {
        type: 'secret_prompt.resolved' as const,
        promptId: 'sp1',
        sessionId: 's1',
        status: 'cancelled' as const,
        resolvedAt: 1,
      },
      {
        type: 'checkpoint.created' as const,
        checkpoint: {
          id: 'cp1',
          sessionId: 's1',
          refName: 'refs/goodvibes/checkpoints/s1/cp1',
          commitSha: 'a'.repeat(40),
          label: 'cp',
          createdAt: 1,
        },
      },
      { type: 'fleet.removed' as const, nodeId: 'n1' },
      { type: 'preview.updated' as const, targets: [] },
      { type: 'pty.exited' as const, ptyId: 'pty1', exitCode: 0 },
      {
        type: 'settings.updated' as const,
        permissionMode: 'ask' as const,
        defaultDriver: 'native' as const,
        providerDrivers: {},
      },
      {
        type: 'room.agent.mentioned' as const,
        roomId: 'r1',
        messageId: 'rm1',
        agentId: 'a1',
        mentionedBy: 'u1',
        at: 1,
      },
    ];
    const mappedDomains = new Set(sampleEvents.map((e) => getEventDomain(SessionEventSchema.parse(e))));
    for (const domain of EVENT_DOMAINS) {
      expect(mappedDomains.has(domain)).toBe(true);
    }
  });

  test('isSafeHandoffRelativePath and HandoffUntrackedFileSchema enforce full VCS path parity', async () => {
    const { HandoffUntrackedFileSchema, isSafeHandoffRelativePath } = await import('./index.ts');
    const validPaths = ['README.md', 'src/app/index.ts', 'docs/v4.0/notes-1.txt'];
    for (const p of validPaths) {
      expect(isSafeHandoffRelativePath(p)).toBe(true);
      expect(
        HandoffUntrackedFileSchema.safeParse({
          path: p,
          sha256: 'a'.repeat(64),
          sizeBytes: 1,
          contentBase64: 'YQ==',
        }).success,
      ).toBe(true);
    }

    const unsafePaths = [
      '',
      ' leading.txt',
      'trailing.txt ',
      '/abs/path.txt',
      'C:drive/file.txt',
      'a\\b.txt',
      'a"b.txt',
      'a\nb.txt',
      'a\0b.txt',
      '../escape.txt',
      'sub/./file.txt',
      '.git/config',
      '.GIT/config',
      '.git./config',
      '.git::$DATA/config',
      'GIT~1/config',
      '\u200c.git/config',
      '.goodvibes/state.json',
      'GOODVI~1/state.json',
      '.gitmodules',
      'nested/.gitmodules',
    ];
    for (const p of unsafePaths) {
      expect(isSafeHandoffRelativePath(p)).toBe(false);
      expect(
        HandoffUntrackedFileSchema.safeParse({
          path: p,
          sha256: 'a'.repeat(64),
          sizeBytes: 1,
          contentBase64: 'YQ==',
        }).success,
      ).toBe(false);
    }
  });
});
