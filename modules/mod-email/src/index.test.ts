import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy-jev';
import { EmailService } from './index.ts';

describe('mod-email', () => {
  test('ingests inbound mail with card redaction, marks session exposed on read, and sends outbound', async () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const sent: string[] = [];
      const svc = new EmailService(db, exposure, async (m) => { sent.push(m.to); return { messageId: 'm-sent-1' }; });
      const card = ['4111', '1111', '1111', '1111'].join('-');
      const mail = svc.ingestInbound({ fromAddr: 'outside@example.com', toAddr: 'me@local', subject: 'Receipt', body: `Paid with ${card}` });
      expect(mail.body).toContain('[REDACTED_CARD]');
      expect(exposure.isExposed('sess-1')).toBe(false);
      svc.read(mail.id, 'sess-1');
      expect(exposure.isExposed('sess-1')).toBe(true);
      await svc.send({ to: 'friend@example.com', subject: 'Hi', body: 'Hello' });
      expect(sent).toEqual(['friend@example.com']);
    } finally {
      db.close();
    }
  });
});
