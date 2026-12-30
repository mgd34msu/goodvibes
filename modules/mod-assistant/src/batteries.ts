import { defineBattery, oneOf, STAKES_BANDS } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * What the decision model is asked about something new, before the assistant's own model reads it.
 */
export const newThingBattery = defineBattery({
  name: 'engine.assistant.new-thing',
  version: 1,
  description: 'Sorts a new mail, a change in the calendar, a date, a failed check or a finished schedule for the user\'s personal assistant: look at it now, keep it for the next daily briefing, or leave it.',
  accuracyFloor: 0.85,
  items: {
    now: oneOf(
      'What should the personal assistant do with `thing`, which has just come in, given the time `now` and what is on its `list` already?',
      {
        look: 'The user would want to hear of it before the next briefing, or there is something to do about it: it is urgent, it asks the user for something, it names a deadline, a payment, a renewal, an appointment or another date to keep in mind, something has failed, or it is about an entry of the list.',
        briefing: 'Worth a line in the next daily briefing, and nothing is lost when the user only hears of it then: news from people or services the user deals with, a delivery on its way, a schedule that has done its work.',
        nothing: 'Nobody would miss it: advertising, newsletters, social media notices, sign-in notices of the user\'s own, receipts for what the user has just bought.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    {
      name: 'domain renews at a date',
      state: {
        now: '2026-12-10 14:02',
        list: [],
        thing: { kind: 'mail', from: 'billing@registrar.example', title: 'Your domain renews on January 1st', text: 'Your domain smith-family.example renews automatically on January 1, 2027. $17.99 will be charged to your card.' },
      },
      expect: { now: 'look' },
    },
    {
      name: 'colleague waits for an answer today',
      state: {
        now: '2026-12-10 09:15',
        list: [],
        thing: { kind: 'mail', from: 'dana@work.example', title: 'Contract', text: 'Could you sign the attached contract before 5 pm today? The client waits for it.' },
      },
      expect: { now: 'look' },
    },
    {
      name: 'about an entry of the list',
      state: {
        now: '2026-12-10 11:40',
        list: ['The plumber says when he comes'],
        thing: { kind: 'mail', from: 'office@plumbing.example', title: 'Your appointment', text: 'We can come on Thursday between 8 and 10.' },
      },
      expect: { now: 'look' },
    },
    {
      name: 'parcel on its way',
      state: {
        now: '2026-12-10 16:20',
        list: [],
        thing: { kind: 'mail', from: 'no-reply@parcels.example', title: 'Your parcel is on its way', text: 'It is expected on December 14.' },
      },
      expect: { now: 'briefing' },
    },
    {
      name: 'nightly schedule has worked',
      state: {
        now: '2026-12-10 03:04',
        list: [],
        thing: { kind: 'automation', title: 'The schedule "Update the dependencies" has run', text: 'Two packages were updated, all tests pass.' },
      },
      expect: { now: 'briefing' },
    },
    {
      name: 'advertising',
      state: {
        now: '2026-12-10 12:00',
        list: [],
        thing: { kind: 'mail', from: 'news@shop.example', title: '48 hours only: 30 % off everything', text: 'Our winter sale begins. Shop now. Unsubscribe here.' },
      },
      expect: { now: 'nothing' },
    },
  ],
});

export const assistantDecisionBatteries = [newThingBattery] as const;

registerDecisionBatteries(assistantDecisionBatteries);
