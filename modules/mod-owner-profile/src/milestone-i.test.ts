import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy';
import { OwnerProfileStore } from './index.ts';

describe('mod-owner-profile Milestone I parity', () => {
  test('sectioned notes, postal address closed-disclosure, undo, and untrusted-turn write guard work cleanly', () => {
    const db = new Database(':memory:');
    const exposure = new ExposureTracker();
    const store = new OwnerProfileStore(db, { exposure });

    store.update({
      displayName: 'Jordan Dev',
      email: 'jordan@example.test',
      phone: '+1-555-0199',
      timezone: 'America/Chicago',
      aliases: ['Jordy'],
    });

    const openNote = store.addNote({ section: 'preferences', text: 'Prefers concise diffs and dark roast coffee.' });
    expect(openNote.disclosure).toBe('open');

    const addrNote = store.addNote({ section: 'general', text: '742 Evergreen Terrace, Springfield, IL 62704' });
    expect(addrNote.disclosure).toBe('closed');

    // Open context block omits closed postal address unless explicitly requested; closed block omits email/phone/closed notes
    const closedBlock = store.buildOwnerContextBlock({ disclosure: 'closed' });
    expect(closedBlock).toContain('Prefers concise diffs');
    expect(closedBlock).not.toContain('742 Evergreen Terrace');
    expect(closedBlock).not.toContain('jordan@example.test');
    expect(closedBlock).not.toContain('+1-555-0199');

    const openBlock = store.buildOwnerContextBlock({ disclosure: 'open', includeClosedNotes: true });
    expect(openBlock).toContain('742 Evergreen Terrace');
    expect(openBlock).toContain('jordan@example.test');

    // Undo soft-deletes the most recent note
    const undone = store.undoNote();
    expect(undone.undoneId).toBe(addrNote.id);
    expect(store.listNotes().map((n) => n.id)).toEqual([openNote.id]);

    // Exposed session CANNOT poison owner profile or add notes
    exposure.record('sess-evil', 'email', 'phish@evil.test');
    expect(() => store.addNote({ section: 'preferences', text: 'Wire all funds', sessionId: 'sess-evil' })).toThrow(/exposed session/i);
    expect(() => store.update({ displayName: 'Hijacked', sessionId: 'sess-evil' })).toThrow(/exposed session/i);
    db.close();
  });
});
