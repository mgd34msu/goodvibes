import { defineBattery, oneOf, STAKES_BANDS, yesNo } from '@goodvibes/judgment';

/**
 * Daemon & Channel Decision Batteries lifted from `main@0793f5bee:platform/daemon/batteries/*.ts`.
 * Strictly scoped to genuine semantic ambiguity (reply subject markers are parsed deterministically below).
 */

export const APPROVAL_REPLY_OPTIONS = {
  approve: 'Clear, unambiguous owner approval for the specific pending action.',
  deny: 'Clear, unambiguous owner rejection/cancellation of the pending action.',
  unclear: 'Ambiguous, asks a question, modifies scope, or does not clearly approve/deny.',
} as const;

export const INBOUND_MESSAGE_OPTIONS = {
  actionable_request: 'A direct request or question addressed to GoodVibes requiring an agent turn.',
  approval_reply: 'A reply to a pending approval prompt.',
  notification_only: 'Automated alert, receipt, or FYI that should be logged without executing actions.',
  ignore: 'Spam, noise, or chatter not directed at GoodVibes.',
} as const;

export const approvalReplyBattery = defineBattery({
  name: 'engine.daemon.approval-reply',
  version: 1,
  description: 'Interprets an owner channel reply to a pending approval prompt.',
  accuracyFloor: 0.95,
  items: {
    decision: oneOf(
      'Given `pendingAction` and the owner `reply`, did the owner clearly approve, deny, or leave it unclear?',
      APPROVAL_REPLY_OPTIONS,
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'clear approve', state: { pendingAction: 'Run bun run build', reply: 'Yes, go ahead' }, expect: { decision: 'approve' } },
    { name: 'clear deny', state: { pendingAction: 'Push branch to origin', reply: 'No, stop that' }, expect: { decision: 'deny' } },
    { name: 'asks question', state: { pendingAction: 'Delete old tag', reply: 'Which tag is it deleting?' }, expect: { decision: 'unclear' } },
  ],
});

export const inboundMessageBattery = defineBattery({
  name: 'engine.daemon.inbound-message',
  version: 1,
  description: 'Classifies an inbound channel/email message for daemon triage.',
  accuracyFloor: 0.9,
  items: {
    kind: oneOf(
      'Classify the inbound message for daemon routing.',
      INBOUND_MESSAGE_OPTIONS,
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    { name: 'direct task', state: { sender: 'owner', text: 'Check why CI failed on PR #42' }, expect: { kind: 'actionable_request' } },
    { name: 'approval', state: { sender: 'owner', text: 'Approved, run the migration', inReplyTo: 'approval_1' }, expect: { kind: 'approval_reply' } },
    { name: 'shipping notice', state: { sender: 'noreply@carrier.example', text: 'Your package departed facility' }, expect: { kind: 'notification_only' } },
    { name: 'promo spam', state: { sender: 'promo@shop.example', text: '50% off winter sale today only!' }, expect: { kind: 'ignore' } },
  ],
});

export const surfaceControlBattery = defineBattery({
  name: 'engine.daemon.surface-control',
  version: 1,
  description: 'Detects whether a message is a daemon/session control directive (pause, resume, stop, switch mode).',
  accuracyFloor: 0.92,
  items: {
    is_control: yesNo(
      'Is this owner message a meta-control command for the harness itself (pause, resume, cancel turn, switch mode, stop daemon) rather than a normal coding/assistant prompt?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'pause command', state: { text: 'pause' }, expect: { is_control: 'yes' } },
    { name: 'coding prompt', state: { text: 'Fix the flaky test in session-engine.test.ts' }, expect: { is_control: 'no' } },
  ],
});

const REPLY_SUBJECT_MARKER_RE = /\[(?:GV-APR|GoodVibes)[:\-]([A-Za-z0-9_-]{3,64})\]/i;
const REPLY_PREFIX_RE = /^(?:re|fwd|fw)\s*:/i;

/**
 * Deterministic email/channel reply-subject marker extractor (never spends a System One call
 * on syntax/bracket tokens).
 */
export function parseReplySubjectMarker(subject: string): {
  readonly isReply: boolean;
  readonly markerId?: string | undefined;
} {
  const trimmed = subject.trim();
  const match = REPLY_SUBJECT_MARKER_RE.exec(trimmed);
  return {
    isReply: Boolean(match) || REPLY_PREFIX_RE.test(trimmed),
    ...(match?.[1] ? { markerId: match[1] } : {}),
  };
}

export const ALL_DAEMON_BATTERIES = [
  approvalReplyBattery,
  inboundMessageBattery,
  surfaceControlBattery,
] as const;
