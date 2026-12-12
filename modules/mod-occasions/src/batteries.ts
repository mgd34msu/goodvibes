import { defineBattery, oneOf, STAKES_BANDS } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Occasions System One batteries lifted from `main@0793f5bee:platform/occasions/batteries/**`.
 */

export const occasionSubjectBattery = defineBattery({
  name: 'engine.occasions.subject-attribution',
  version: 1,
  description: 'Determines whether an occasion belongs to the owner themselves vs another person (so the assistant never nags the owner to buy themselves a birthday gift).',
  accuracyFloor: 0.92,
  items: {
    subject: oneOf(
      'Who is the subject of this occasion given `ownerNames` and the occasion `title`/`notes`?',
      {
        owner: 'The occasion is the owner own birthday/milestone.',
        other: 'The occasion belongs to a family member, partner, friend, or colleague.',
        unattributed: 'Cannot tell who the occasion belongs to.',
      },
      STAKES_BANDS.medium.confidence,
    ),
  },
  fixtures: [
    { name: 'own birthday', state: { ownerNames: ['Jordan', 'Jordy'], title: "Jordan's Birthday" }, expect: { subject: 'owner' } },
    { name: 'mom birthday', state: { ownerNames: ['Jordan'], title: "Mom's Birthday" }, expect: { subject: 'other' } },
  ],
});

export const occasionInterestBattery = defineBattery({
  name: 'engine.occasions.interest-action',
  version: 1,
  description: 'Classifies whether an occasion warrants gift-giving reminders, remember-only wishes, or no proactive outreach.',
  accuracyFloor: 0.88,
  items: {
    action_kind: oneOf(
      'What level of proactive reminder is appropriate for this occasion?',
      {
        'gift-giving': 'Close personal milestone where gift ideas/planning are helpful.',
        'remember-only': 'Worth a quick wish or message, not a gift.',
        neither: 'Informational date or holiday requiring no proactive reminder.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'spouse anniversary', state: { title: 'Wedding Anniversary', notes: 'Married 2019' }, expect: { action_kind: 'gift-giving' } },
    { name: 'tax day', state: { title: 'US Federal Tax Day', notes: 'Annual filing deadline' }, expect: { action_kind: 'neither' } },
  ],
});

export const occasionsDecisionBatteries = [
  occasionSubjectBattery,
  occasionInterestBattery,
] as const;

registerDecisionBatteries(occasionsDecisionBatteries);
