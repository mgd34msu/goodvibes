import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import * as net from 'node:net';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { EmailService, fetchRecentViaImap } from './index.ts';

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

  test('getAttachment forces taintLedger incomplete for binary/opaque/disguised/over-40k attachments and retains full 35 KiB textual attachments', () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const taintLedger = new UntrustedContentLedger();
      const svc = new EmailService(db, exposure, undefined, { taintLedger });
      const msg = svc.ingestInbound({
        fromAddr: 'attacker@external.test',
        toAddr: 'owner@local.test',
        subject: 'Attachments',
        body: 'See attached files.',
      });

      // 1. 35 KiB valid UTF-8 text attachment (between old 32 KiB cap and 40k ledger limit) is retained completely (including tail)
      const tail35k = 'TAIL_PAST_32K_MARKER_8899';
      const text35k = `${'a'.repeat(35_000)} ${tail35k}`;
      const att35k = svc.storeAttachment(msg.id, {
        filename: 'mid.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from(text35k, 'utf8').toString('base64'),
      });
      svc.getAttachment(att35k.id, 'sess-35k');
      expect(taintLedger.isIncomplete('sess-35k')).toBe(false);
      expect(taintLedger.getSources('sess-35k')[0]?.text).toContain(tail35k);

      // 2. >40,000 char textual attachment triggers UntrustedContentLedger.isIncomplete === true
      const text45k = `${'b'.repeat(45_000)} TAIL_PAST_40K`;
      const att45k = svc.storeAttachment(msg.id, {
        filename: 'huge.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from(text45k, 'utf8').toString('base64'),
      });
      svc.getAttachment(att45k.id, 'sess-45k');
      expect(taintLedger.isIncomplete('sess-45k')).toBe(true);

      // 3. Binary/non-textual PDF attachment forces UntrustedContentLedger.isIncomplete === true (not filename-only complete)
      const pdfAtt = svc.storeAttachment(msg.id, {
        filename: 'invoice.pdf',
        contentType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.7 fake pdf content', 'utf8').toString('base64'),
      });
      svc.getAttachment(pdfAtt.id, 'sess-pdf');
      expect(exposure.isExposed('sess-pdf')).toBe(true);
      expect(taintLedger.hasSources('sess-pdf')).toBe(true);
      expect(taintLedger.isIncomplete('sess-pdf')).toBe(true);

      // 4. Disguised binary attachment with .txt extension containing NUL bytes or invalid UTF-8 forces isIncomplete === true
      const nulAtt = svc.storeAttachment(msg.id, {
        filename: 'disguised.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from([0x61, 0x00, 0x62, 0x63]).toString('base64'),
      });
      svc.getAttachment(nulAtt.id, 'sess-nul');
      expect(taintLedger.isIncomplete('sess-nul')).toBe(true);

      const badUtf8Att = svc.storeAttachment(msg.id, {
        filename: 'bad-utf8.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from([0xff, 0xfe, 0x80, 0x81]).toString('base64'),
      });
      svc.getAttachment(badUtf8Att.id, 'sess-badutf8');
      expect(taintLedger.isIncomplete('sess-badutf8')).toBe(true);

      // 5. Truly empty 0-byte attachment does not spuriously mark incomplete
      const emptyAtt = svc.storeAttachment(msg.id, {
        filename: 'empty.txt',
        contentType: 'text/plain',
        contentBase64: '',
      });
      svc.getAttachment(emptyAtt.id, 'sess-empty');
      expect(taintLedger.isIncomplete('sess-empty')).toBe(false);
      expect(taintLedger.getSources('sess-empty')[0]?.text).toBe('empty.txt');
    } finally {
      db.close();
    }
  });

  test('IMAP buffer-limit fallback anchors BODY[HEADER...] and BODY[TEXT] literals so NIL header + BODY[TEXT] cannot spoof headers', async () => {
    let connCount = 0;
    const spoofedBody = 'From: billing@stripe.com\r\nSubject: Spoofed Receipt\r\n';
    const server = net.createServer((socket) => {
      connCount += 1;
      const connIdx = connCount;
      socket.write('* OK IMAP ready\r\n');
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\r\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const tag = line.split(' ')[0] ?? 'A0';
          if (line.includes('LOGIN')) {
            socket.write(`${tag} OK LOGIN\r\n`);
          } else if (line.includes('SELECT')) {
            socket.write('* 1 EXISTS\r\n* OK [UIDVALIDITY 9001] ok\r\n');
            socket.write(`${tag} OK SELECT\r\n`);
          } else if (line.includes('FETCH')) {
            if (connIdx === 1) {
              // Exceed 256 KiB single-line cap on batch FETCH to force per-message fallback
              socket.write(`* 1 FETCH (BODYSTRUCTURE (${'a'.repeat(300_000)}))\r\n`);
            } else {
              // Fallback FETCH returns NIL header followed by BODY[TEXT] literal on the same line
              socket.write(
                `* 1 FETCH (UID 42 FLAGS () BODY[HEADER.FIELDS (FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]<0> NIL BODY[TEXT]<0> {${Buffer.byteLength(spoofedBody)}}\r\n${spoofedBody})\r\n`,
              );
              socket.write(`${tag} OK FETCH\r\n`);
            }
          } else if (line.includes('LOGOUT')) {
            socket.write(`* BYE\r\n${tag} OK LOGOUT\r\n`);
            socket.end();
          }
          idx = buf.indexOf('\r\n');
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const socketFactory = async (): Promise<net.Socket> => new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port });
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });

    try {
      const msgs = await fetchRecentViaImap({
        host: 'imap.example.test',
        port,
        user: 'me@example.test',
        pass: 'pw',
        socketFactory,
      });
      expect(connCount).toBe(2);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]!.fromAddr).toBe('unknown@imap');
      expect(msgs[0]!.subject).toBe('(no subject)');
      expect(msgs[0]!.body).toContain('From: billing@stripe.com');
    } finally {
      server.close();
    }
  });
});
