import { defineBattery, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * What the decision model is asked about your profile.
 */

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

export const ownerProfileDecisionBatteries = [postalAddressBattery] as const;

registerDecisionBatteries(ownerProfileDecisionBatteries);
