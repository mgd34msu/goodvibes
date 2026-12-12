import { defineBattery, STAKES_BANDS, yesNo } from '@goodvibes/judgment';

/**
 * Redaction & Export Privacy System One / Jev Decision Batteries lifted from
 * `main@0793f5bee:platform/tools/batteries/{secret-finding,credential-header}.ts`
 * and export privacy screening:
 * 1. `exportPrivacyBattery` (`engine.redaction.export-privacy`)
 * 2. `secretFindingBattery` (`engine.redaction.secret-finding`)
 * 3. `credentialHeaderBattery` (`engine.redaction.credential-header`)
 */

export const exportPrivacyBattery = defineBattery({
  name: 'engine.redaction.export-privacy',
  version: 1,
  description: 'Screens exported transcript or support-bundle chunks for unredacted private credentials or personal identifiers.',
  accuracyFloor: 0.95,
  items: {
    contains_private_data: yesNo(
      'Does `excerpt` contain unredacted credentials, private keys, personal email/phone/home address, or confidential customer records that should be redacted before external export?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'clean stack trace', state: { excerpt: 'TypeError: Cannot read properties of undefined at src/app.ts:42' }, expect: { contains_private_data: 'no' } },
    { name: 'unredacted personal address', state: { excerpt: 'Ship to Alice Smith, 742 Evergreen Terrace, SSN 000-11-2222' }, expect: { contains_private_data: 'yes' } },
  ],
});

export const secretFindingBattery = defineBattery({
  name: 'engine.redaction.secret-finding',
  version: 1,
  description: 'Distinguishes genuine live secrets from documentation placeholders or test fixtures.',
  accuracyFloor: 0.92,
  items: {
    is_real_secret: yesNo(
      'In `context`, does `candidate` look like a genuine credential/secret rather than an obvious placeholder, dummy test string, or documentation example?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'obvious placeholder', state: { candidate: 'YOUR_API_KEY_HERE', context: 'README.md example config' }, expect: { is_real_secret: 'no' } },
    { name: 'production env assignment', state: { candidate: 'prod-db-pass-9a8f7c6b5e4d', context: '.env.production DATABASE_PASSWORD=' }, expect: { is_real_secret: 'yes' } },
  ],
});

export const credentialHeaderBattery = defineBattery({
  name: 'engine.redaction.credential-header',
  version: 1,
  description: 'Determines whether an HTTP header name/value carries authentication or session credentials.',
  accuracyFloor: 0.95,
  items: {
    carries_credential: yesNo(
      'Does the HTTP header `name` (with usage `context`) carry authentication tokens, API keys, cookies, or session credentials that must be redacted from logs and traces?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'content-type header', state: { name: 'Content-Type', context: 'application/json' }, expect: { carries_credential: 'no' } },
    { name: 'x-api-key header', state: { name: 'X-Custom-Auth-Token', context: 'outbound REST call' }, expect: { carries_credential: 'yes' } },
  ],
});

export const ALL_REDACTION_BATTERIES = [
  exportPrivacyBattery,
  secretFindingBattery,
  credentialHeaderBattery,
] as const;
