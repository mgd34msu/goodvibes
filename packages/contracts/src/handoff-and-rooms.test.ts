import { describe, expect, test } from 'bun:test';
import {
  EventDomainSchema,
  FleetNodeRecordSchema,
  getEventDomain,
  GuestAccessRoleSchema,
  HANDOFF_MAX_TOTAL_UNTRACKED_BYTES,
  HANDOFF_MAX_UNTRACKED_FILE_BYTES,
  HANDOFF_MAX_UNTRACKED_FILES,
  HandoffGitStateSchema,
  HandoffUntrackedFileSchema,
  RoomParticipantSchema,
  RoomRecordSchema,
  SessionEventSchema,
  SessionRecordSchema,
  ThreadHandoffBundleV2Schema,
  UserWorkspaceRoleSchema,
} from './index.ts';

const NOW = 1_740_000_000_000;

function makeSession(id: string, parentSessionId?: string) {
  return {
    id,
    projectId: 'proj_1',
    ...(parentSessionId ? { parentSessionId } : {}),
    title: `Session ${id}`,
    driverId: 'native' as const,
    status: 'idle' as const,
    activeTurnId: null,
    originNodeId: 'node-alpha',
    leaseFencingToken: 7,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeSubagent(id: string, parentSessionId: string, subagents: unknown[] = []) {
  return {
    session: makeSession(id, parentSessionId),
    messages: [
      {
        id: `msg_${id}`,
        sessionId: id,
        role: 'assistant' as const,
        content: `Done in ${id}`,
        thinking: 'Checked invariants',
        deliveryState: 'sent' as const,
        tools: [
          {
            callId: `call_${id}`,
            toolName: 'read_file',
            status: 'done' as const,
            label: 'Read config',
            startedAt: NOW,
            finishedAt: NOW + 10,
          },
        ],
        createdAt: NOW,
        updatedAt: NOW + 10,
      },
    ],
    contextEdits: [],
    queued: [],
    security: {
      exposure: [],
      tainted: false,
      taintIncomplete: false,
      turnInputParty: { party: 'owner' as const },
    },
    subagents,
  };
}

describe('Cluster fleet/session fields, handoff v2, and collaborative rooms contracts', () => {
  test('FleetNodeRecordSchema and SessionRecordSchema accept optional cluster fields', () => {
    const fleet = FleetNodeRecordSchema.safeParse({
      id: 'fleet_remote_1',
      sessionId: 'sess_1',
      kind: 'session',
      driverId: 'native',
      label: 'Remote worker',
      status: 'running',
      isBackgroundService: false,
      hostNodeId: 'node-worker-2',
      remoteSessionId: 'sess_remote_1',
      fencingToken: 42,
      updatedAt: NOW,
    });
    expect(fleet.success).toBe(true);
    if (fleet.success) {
      expect(fleet.data.hostNodeId).toBe('node-worker-2');
      expect(fleet.data.remoteSessionId).toBe('sess_remote_1');
      expect(fleet.data.fencingToken).toBe(42);
    }

    const session = SessionRecordSchema.safeParse(makeSession('sess_1'));
    expect(session.success).toBe(true);
    if (session.success) {
      expect(session.data.originNodeId).toBe('node-alpha');
      expect(session.data.leaseFencingToken).toBe(7);
    }

    expect(
      FleetNodeRecordSchema.safeParse({
        id: 'fleet_bad_fence',
        kind: 'session',
        label: 'Bad fence',
        status: 'running',
        isBackgroundService: false,
        fencingToken: -1,
        updatedAt: NOW,
      }).success,
    ).toBe(false);
  });

  test('ThreadHandoffBundleV2Schema validates full payload and enforces subagent tree depth <= 3', () => {
    const depth3 = makeSubagent('sub_d3', 'sub_d2', []);
    const depth2 = makeSubagent('sub_d2', 'sub_d1', [depth3]);
    const depth1 = makeSubagent('sub_d1', 'sess_root', [depth2]);

    const validBundle = {
      version: 2 as const,
      handoffId: 'hoff_001',
      sourceNodeId: 'node-alpha',
      session: makeSession('sess_root'),
      messages: [
        {
          id: 'msg_1',
          sessionId: 'sess_root',
          role: 'assistant' as const,
          content: 'Summary',
          thinking: 'Step-by-step analysis',
          deliveryState: 'sent' as const,
          tools: [
            {
              callId: 'call_1',
              toolName: 'exec',
              status: 'done' as const,
              label: 'Run tests',
              startedAt: NOW,
              finishedAt: NOW + 100,
            },
          ],
          attachments: [
            {
              id: 'att_1',
              name: 'diagram.png',
              mimeType: 'image/png',
              sizeBytes: 128,
              dataBase64: 'AAAA',
            },
          ],
          createdAt: NOW,
          updatedAt: NOW + 100,
        },
      ],
      contextEdits: [
        {
          type: 'context_edit' as const,
          editId: 'ced_1',
          targetMessageId: 'msg_1',
          operation: 'rewrite' as const,
          replacementContent: 'Compact summary',
          reason: 'trim verbose output',
          createdAt: NOW + 50,
        },
      ],
      queued: [
        {
          id: 'q_1',
          sessionId: 'sess_root',
          content: 'Continue after handoff',
          position: 0,
          createdAt: NOW + 60,
        },
      ],
      subagents: [depth1],
      git: {
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        branchName: 'gv/handoff-test',
        bundleSha256: 'c'.repeat(64),
        bundleByteLength: 2048,
        checkpoints: [
          {
            id: 'cp_1',
            sessionId: 'sess_root',
            refName: 'refs/goodvibes/checkpoints/sess_root/1',
            commitSha: 'b'.repeat(40),
            label: 'Pre-handoff checkpoint',
            createdAt: NOW,
          },
        ],
        workingTreePatch: '--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n',
        untrackedFiles: [
          {
            path: 'notes.txt',
            sha256: 'd'.repeat(64),
            sizeBytes: 5,
            contentBase64: Buffer.from('hello').toString('base64'),
          },
        ],
      },
      security: {
        exposure: [{ surface: 'web', origin: 'https://example.test', at: NOW }],
        tainted: true,
        taintIncomplete: false,
        permissionCeiling: 'ask' as const,
        autonomyCeiling: 'low' as const,
        turnInputParty: { party: 'other' as const, who: 'guest:bob' },
      },
    };

    const parsed = ThreadHandoffBundleV2Schema.safeParse(validBundle);
    expect(parsed.success).toBe(true);

    // Depth 4 subagent MUST be rejected
    const depth4 = makeSubagent('sub_d4', 'sub_d3', []);
    const tooDeep = {
      ...validBundle,
      subagents: [
        makeSubagent('sub_d1', 'sess_root', [
          makeSubagent('sub_d2', 'sub_d1', [
            makeSubagent('sub_d3', 'sub_d2', [depth4]),
          ]),
        ]),
      ],
    };
    expect(ThreadHandoffBundleV2Schema.safeParse(tooDeep).success).toBe(false);
  });

  test('Room roles, records, events, and EventDomain="room" validate cleanly', () => {
    for (const r of ['view', 'comment', 'participate']) {
      expect(GuestAccessRoleSchema.safeParse(r).success).toBe(true);
    }
    expect(GuestAccessRoleSchema.safeParse('admin').success).toBe(false);

    for (const r of ['viewer', 'participant', 'editor', 'admin']) {
      expect(UserWorkspaceRoleSchema.safeParse(r).success).toBe(true);
    }
    expect(UserWorkspaceRoleSchema.safeParse('owner').success).toBe(false);

    expect(EventDomainSchema.safeParse('room').success).toBe(true);

    const participant = RoomParticipantSchema.parse({
      id: 'part_1',
      roomId: 'room_1',
      principalId: 'guest:alice',
      kind: 'guest',
      displayName: 'Alice',
      role: 'comment',
      joinedAt: NOW,
      updatedAt: NOW,
    });

    const room = RoomRecordSchema.parse({
      id: 'room_1',
      projectId: 'proj_1',
      sessionId: 'sess_1',
      title: 'Incident Triage',
      createdBy: 'owner',
      participants: [participant],
      guestAccessRole: 'comment',
      createdAt: NOW,
      updatedAt: NOW,
    });

    const events = [
      { type: 'room.created' as const, room },
      {
        type: 'room.message' as const,
        roomId: 'room_1',
        message: {
          id: 'rmsg_1',
          roomId: 'room_1',
          senderId: 'guest:alice',
          senderKind: 'guest' as const,
          senderDisplayName: 'Alice',
          content: '@native please check logs',
          mentions: ['native'],
          createdAt: NOW,
        },
      },
      {
        type: 'room.participant.updated' as const,
        roomId: 'room_1',
        participant,
        action: 'joined' as const,
      },
      {
        type: 'room.agent.mentioned' as const,
        roomId: 'room_1',
        messageId: 'rmsg_1',
        agentId: 'agent_native',
        mentionedBy: 'guest:alice',
        sessionId: 'sess_1',
        driverId: 'native' as const,
        prompt: 'please check logs',
        at: NOW,
      },
    ];

    for (const ev of events) {
      const parsed = SessionEventSchema.safeParse(ev);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(getEventDomain(parsed.data)).toBe('room');
      }
    }
  });

  test('HandoffUntrackedFileSchema and HandoffGitStateSchema enforce path safety and size/count bounds', () => {
    const validFile = {
      path: 'notes/todo.txt',
      sha256: 'd'.repeat(64),
      sizeBytes: 5,
      contentBase64: Buffer.from('hello').toString('base64'),
    };
    expect(HandoffUntrackedFileSchema.safeParse(validFile).success).toBe(true);

    for (const badPath of ['../escape.txt', '/abs/file.txt', '.git/config', 'sub/.git/hooks/pre-commit', 'a\\b.txt', 'bad\0name']) {
      expect(HandoffUntrackedFileSchema.safeParse({ ...validFile, path: badPath }).success).toBe(false);
    }

    expect(
      HandoffUntrackedFileSchema.safeParse({
        ...validFile,
        sizeBytes: HANDOFF_MAX_UNTRACKED_FILE_BYTES + 1,
      }).success,
    ).toBe(false);

    const baseGit = {
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      branchName: 'gv/handoff-test',
      bundleSha256: 'c'.repeat(64),
      bundleByteLength: 2048,
      checkpoints: [],
    };
    expect(
      HandoffGitStateSchema.safeParse({
        ...baseGit,
        untrackedFiles: Array.from({ length: HANDOFF_MAX_UNTRACKED_FILES + 1 }, (_, i) => ({
          ...validFile,
          path: `file_${i}.txt`,
        })),
      }).success,
    ).toBe(false);

    const perFileBytes = Math.min(HANDOFF_MAX_UNTRACKED_FILE_BYTES, Math.floor(HANDOFF_MAX_TOTAL_UNTRACKED_BYTES / 16));
    const countToExceedTotal = Math.floor(HANDOFF_MAX_TOTAL_UNTRACKED_BYTES / perFileBytes) + 1;
    expect(
      HandoffGitStateSchema.safeParse({
        ...baseGit,
        untrackedFiles: Array.from({ length: countToExceedTotal }, (_, i) => ({
          ...validFile,
          path: `big_${i}.bin`,
          sizeBytes: perFileBytes,
        })),
      }).success,
    ).toBe(false);
  });
});
