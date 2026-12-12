import { defineBattery, oneOf, STAKES_BANDS } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Email operational System One decision batteries lifted from `main@0793f5bee:platform/email/batteries/**`.
 */

export const imapRefusalReadingBattery = defineBattery({
  name: 'engine.email.imap-refusal',
  version: 1,
  description: 'Classifies an IMAP/SMTP server rejection (app-password needed, OAuth expired, locked account, transient throttle, or folder missing).',
  accuracyFloor: 0.9,
  items: {
    cause: oneOf(
      'Classify the root cause of this IMAP/SMTP server refusal so the operator gets actionable remediation.',
      {
        app_password_required: 'Provider requires an application-specific password or OAuth instead of account password.',
        oauth_expired: 'OAuth access/refresh token expired or was revoked and must be re-authorized.',
        account_locked: 'Account is temporarily locked, requires web challenge/2FA, or IMAP access is disabled in settings.',
        rate_limited: 'Transient server throttling, too many simultaneous connections, or temporary unavailable.',
        mailbox_missing: 'Target mailbox/folder does not exist or special-use folder is unavailable.',
        unknown: 'Insufficient diagnostic evidence.',
      },
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    {
      name: 'gmail app password',
      state: { response: 'A1 NO [ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833' },
      expect: { cause: 'app_password_required' },
    },
    {
      name: 'too many connections',
      state: { response: 'A1 NO [UNAVAILABLE] Maximum number of simultaneous connections exceeded. Try again later.' },
      expect: { cause: 'rate_limited' },
    },
  ],
});

export const emailStyleProfileBattery = defineBattery({
  name: 'engine.email.style-profile',
  version: 1,
  description: 'Classifies the owner preferred reply register from recent sent mail samples.',
  accuracyFloor: 0.85,
  items: {
    register: oneOf(
      'Classify the tone/register of these sent-email samples.',
      {
        concise_casual: 'Short, direct, informal sign-off or no sign-off.',
        warm_professional: 'Friendly, clear, balanced workplace style.',
        formal_executive: 'Structured, formal salutation and closing.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    {
      name: 'terse reply',
      state: { samples: 'Sounds good, ship it.\n—\nGot it, thanks!' },
      expect: { register: 'concise_casual' },
    },
    {
      name: 'formal note',
      state: { samples: 'Dear Dr. Patel,\n\nThank you for your correspondence regarding the Q3 audit.\n\nSincerely,\nJordan' },
      expect: { register: 'formal_executive' },
    },
  ],
});

export const emailDecisionBatteries = [
  imapRefusalReadingBattery,
  emailStyleProfileBattery,
] as const;

registerDecisionBatteries(emailDecisionBatteries);
