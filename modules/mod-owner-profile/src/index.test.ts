import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy';
import { OwnerProfileStore, sanitizeLegacyProfileMarkdown } from './index.ts';

describe('mod-owner-profile', () => {
  test('stores owner identity locally and anonymizes it in export-tier text', () => {
    const db = new Database(':memory:');
    try {
      const store = new OwnerProfileStore(db);
      store.update({ displayName: 'Alice Example', email: 'alice@example.com', aliases: ['alice-dev'] });
      const anonymized = store.anonymizeForExport('Contact Alice Example at alice@example.com or alice-dev');
      expect(anonymized).not.toContain('Alice Example');
      expect(anonymized).not.toContain('alice@example.com');
      expect(anonymized).not.toContain('alice-dev');
      expect(anonymized).toContain('[REDACTED_PROFILE]');
    } finally {
      db.close();
    }
  });

  test('disclosure: closed withholds timezone, identity, preference notes, and closed notes while disclosure: open retains clean-session output', () => {
    const db = new Database(':memory:');
    const exposure = new ExposureTracker();
    try {
      const store = new OwnerProfileStore(db, {
        exposure,
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-exposed',
      });
      store.update({
        displayName: 'Alice Example',
        email: 'alice@example.test',
        phone: '+1-555-0199',
        timezone: 'America/Chicago',
        aliases: ['alice-dev'],
      });
      store.addNote({ section: 'preferences', text: 'Prefers concise diffs and pour-over coffee' });
      store.addNote({ section: 'work', text: 'Leads security architecture' });
      store.addNote({ section: 'addresses', text: '742 Evergreen Terrace, Springfield' });

      // Direct disclosure: 'closed' must withhold EVERYTHING, even if includeIdentity/includeClosedNotes are requested
      const closedDirect = store.buildOwnerContextBlock({ disclosure: 'closed' });
      expect(closedDirect).toBe('');
      const closedWithFlags = store.buildOwnerContextBlock({
        disclosure: 'closed',
        includeIdentity: true,
        includeClosedNotes: true,
      });
      expect(closedWithFlags).toBe('');

      // Exposed session downgrades to closed and emits zero timezone/identity/preference/closed data
      exposure.record('sess-exposed', 'browser', 'https://untrusted.example');
      const exposedBlock = store.buildContextBlockForSession('sess-exposed', {
        disclosure: 'open',
        includeIdentity: true,
        includeClosedNotes: true,
      });
      expect(exposedBlock).toBe('');
      expect(exposedBlock).not.toContain('America/Chicago');
      expect(exposedBlock).not.toContain('Alice Example');
      expect(exposedBlock).not.toContain('Prefers concise diffs');
      expect(exposedBlock).not.toContain('Leads security architecture');
      expect(exposedBlock).not.toContain('742 Evergreen Terrace');

      // Clean session with disclosure: 'open' retains timezone + open preference notes (without bulk-injecting PII/closed notes)
      const openClean = store.buildContextBlockForSession('sess-clean', { disclosure: 'open' });
      expect(openClean).toContain('Timezone: America/Chicago');
      expect(openClean).toContain('[preferences] Prefers concise diffs and pour-over coffee');
      expect(openClean).not.toContain('Alice Example');
      expect(openClean).not.toContain('alice@example.test');
      expect(openClean).not.toContain('+1-555-0199');
      expect(openClean).not.toContain('Leads security architecture');
      expect(openClean).not.toContain('742 Evergreen Terrace');

      // Clean session with explicit includeIdentity + includeClosedNotes emits full owner profile
      const openFull = store.buildContextBlockForSession('sess-clean', {
        disclosure: 'open',
        includeIdentity: true,
        includeClosedNotes: true,
      });
      expect(openFull).toContain('Owner: Alice Example');
      expect(openFull).toContain('Timezone: America/Chicago');
      expect(openFull).toContain('Email: alice@example.test');
      expect(openFull).toContain('Phone: +1-555-0199');
      expect(openFull).toContain('Prefers concise diffs and pour-over coffee');
      expect(openFull).toContain('Leads security architecture');
      expect(openFull).toContain('742 Evergreen Terrace');
    } finally {
      db.close();
    }
  });

  test('sanitizeLegacyProfileMarkdown enforces closed disclosure and strips identifying lines/sections when includeIdentity is false', () => {
    const legacyMarkdown = [
      '# Owner Profile',
      'Name: Alice Example',
      '- **Email**: alice@example.test',
      '- Phone: +1-555-019-9999',
      '- Timezone: America/Chicago',
      '- Home Address: 742 Evergreen Terrace, Springfield',
      '',
      '## Contact',
      'Reach me at alice.alt@example.test or P.O. Box 42.',
      '',
      '## Preferences',
      '- Prefer concise diffs and strict TypeScript.',
      '- Call me Alice Example when signing commits.',
      '- Use Bun for tests.',
      '',
      '## Personal Details',
      'Birthday: 1990-01-02',
    ].join('\n');

    // 1. disclosure === 'closed' ALWAYS returns empty string (even with includeIdentity: true)
    expect(sanitizeLegacyProfileMarkdown(legacyMarkdown, 'closed')).toBe('');
    expect(sanitizeLegacyProfileMarkdown(legacyMarkdown, 'closed', { includeIdentity: true })).toBe('');

    // 2. disclosure === 'open' (default includeIdentity: false) strips PII/contact lines & sensitive sections, retains preferences & timezone
    const openSanitized = sanitizeLegacyProfileMarkdown(legacyMarkdown, 'open', {
      identityValues: ['Alice Example', 'alice-dev'],
    });
    expect(openSanitized).toContain('Timezone: America/Chicago');
    expect(openSanitized).toContain('## Preferences');
    expect(openSanitized).toContain('Prefer concise diffs and strict TypeScript.');
    expect(openSanitized).toContain('Use Bun for tests.');
    expect(openSanitized).not.toContain('Alice Example');
    expect(openSanitized).not.toContain('alice@example.test');
    expect(openSanitized).not.toContain('alice.alt@example.test');
    expect(openSanitized).not.toContain('555-019-9999');
    expect(openSanitized).not.toContain('742 Evergreen Terrace');
    expect(openSanitized).not.toContain('P.O. Box 42');
    expect(openSanitized).not.toContain('## Contact');
    expect(openSanitized).not.toContain('## Personal Details');
    expect(openSanitized).not.toContain('Birthday');

    // 3. disclosure === 'open' with includeIdentity: true preserves full markdown (still redacting secrets)
    const openWithIdentity = sanitizeLegacyProfileMarkdown(legacyMarkdown, 'open', {
      includeIdentity: true,
    });
    expect(openWithIdentity).toContain('Name: Alice Example');
    expect(openWithIdentity).toContain('alice@example.test');

    // 4. Session-aware store helper downgrades exposed sessions to closed and uses stored identity values on clean sessions
    const db = new Database(':memory:');
    const exposure = new ExposureTracker();
    try {
      const store = new OwnerProfileStore(db, {
        exposure,
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-exposed',
      });
      store.update({
        displayName: 'Alice Example',
        email: 'alice@example.test',
        aliases: ['alice-dev'],
      });
      exposure.record('sess-exposed', 'web', 'https://untrusted.example');
      expect(store.sanitizeLegacyProfileMarkdownForSession(legacyMarkdown, 'sess-exposed', { disclosure: 'open', includeIdentity: true })).toBe('');
      const cleanSessionMd = store.sanitizeLegacyProfileMarkdownForSession(legacyMarkdown, 'sess-clean');
      expect(cleanSessionMd).toContain('Prefer concise diffs and strict TypeScript.');
      expect(cleanSessionMd).not.toContain('Alice Example');
      expect(cleanSessionMd).not.toContain('alice@example.test');
    } finally {
      db.close();
    }
  });

  test('blocks false Setext heading resets inside sensitive sections and sensitive tables and resists IDENTIFYING_KEY_LINE_RE ReDoS', () => {
    // 1. List continuations, lazy continuations, loose list continuations, multi-line paragraphs,
    //    and tables followed by `---` or `===` must NEVER reset sensitive-section suppression.
    const setextBypassMd = [
      '## Private Notes',
      '- home security',
      '  alarm pin is 4829',
      '---',
      'still secret note 9102',
      '- lazy item',
      'lazy secret 3344',
      '---',
      '- loose item',
      '',
      '  loose secret 5566',
      '---',
      '',
      'first secret paragraph line',
      'second secret paragraph line 7788',
      '---',
      '',
      '## Preferences',
      '- Prefer Bun for fast unit tests.',
    ].join('\n');

    const sanitizedSection = sanitizeLegacyProfileMarkdown(setextBypassMd, 'open');
    expect(sanitizedSection).toContain('## Preferences');
    expect(sanitizedSection).toContain('Prefer Bun for fast unit tests.');
    for (const leaked of ['4829', '9102', '3344', '5566', '7788', 'alarm pin', 'lazy secret', 'loose secret']) {
      expect(sanitizedSection).not.toContain(leaked);
    }

    // 2. Sensitive Markdown tables (both piped and pipe-less) followed by `---` or `===` stay suppressed
    const sensitiveTablesMd = [
      '| Email | Secret Note |',
      '| --- | --- |',
      '| backup | Door code 4829 |',
      '---',
      '',
      'Email | Secret Note',
      '--- | ---',
      'backup2 | Gate code 6789',
      '===',
      '',
      '  Personal Details',
      '---',
      'Hidden indented setext secret 2468',
      '',
      '## Working Style',
      '- Keep commits minimal.',
    ].join('\n');

    const sanitizedTables = sanitizeLegacyProfileMarkdown(sensitiveTablesMd, 'open');
    expect(sanitizedTables).toContain('## Working Style');
    expect(sanitizedTables).toContain('Keep commits minimal.');
    for (const leaked of ['Door code 4829', 'Gate code 6789', 'Hidden indented setext secret 2468']) {
      expect(sanitizedTables).not.toContain(leaked);
    }

    // 3. Nested blockquote prefix in IDENTIFYING_KEY_LINE_RE must run in linear O(n) time (no O(2^n) ReDoS)
    const adversarialLine = `${'>'.repeat(400)}x`;
    const quotedPiiLine = '>>> > Name: Alice Example';
    const startMs = performance.now();
    const redosOut = sanitizeLegacyProfileMarkdown(`${adversarialLine}\n${quotedPiiLine}\nPrefer clean code.`, 'open');
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(250);
    expect(redosOut).not.toContain('Alice Example');
    expect(redosOut).toContain('Prefer clean code.');
  });
});
