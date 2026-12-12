import { defineBattery, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Owner Profile System One batteries lifted from `main@0793f5bee:platform/owner-profile/batteries/**`.
 */

export const profilePersonLineBattery = defineBattery({
  name: 'engine.owner-profile.person-line',
  version: 1,
  description: 'Identifies whether a note line describes a persistent personal fact/relationship worth keeping in the owner profile.',
  accuracyFloor: 0.88,
  items: {
    is_profile_fact: yesNo(
      'Does this line state a durable fact about the owner or their close relationships/preferences (not a transient one-off task)?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'durable preference', state: { line: 'Prefers aisle seats on flights and dark roast coffee.' }, expect: { is_profile_fact: 'yes' } },
    { name: 'transient task', state: { line: 'Restart the staging server after lunch today.' }, expect: { is_profile_fact: 'no' } },
  ],
});

export const postalAddressBattery = defineBattery({
  name: 'engine.owner-profile.postal-address',
  version: 1,
  description: 'Detects whether a profile note contains a physical postal/shipping address requiring closed-disclosure protection.',
  accuracyFloor: 0.92,
  items: {
    is_postal_address: yesNo(
      'Does this text contain a street/mailing/shipping postal address?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'home address', state: { text: '742 Evergreen Terrace, Springfield, IL 62704' }, expect: { is_postal_address: 'yes' } },
    { name: 'timezone note', state: { text: 'Located in Pacific Time (America/Los_Angeles).' }, expect: { is_postal_address: 'no' } },
  ],
});

export const ownerProfileDecisionBatteries = [
  profilePersonLineBattery,
  postalAddressBattery,
] as const;

registerDecisionBatteries(ownerProfileDecisionBatteries);
