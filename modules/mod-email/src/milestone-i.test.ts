import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  EmailService,
  buildImapAppendHeader,
  composeRfc5322Message,
  decodeMimeBody,
  decodeRfc2047,
  listAttachments,
  parseBodyStructure,
  parseImapIdleNotice,
  parseImapSelectMetadata,
  parseImapUidFetchLine,
  parseSpecialUseMailboxes,
  resolveSafeTrashMailbox,
  selectBodyParts,
  stripHtmlToText,
  type EmailSecretStorePort,
  type InboundTriageNotice,
} from './index.ts';

function memorySecrets(): EmailSecretStorePort & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

describe('mod-email Milestone I parity', () => {
  test('MIME BODYSTRUCTURE parser, RFC 2047, transfer decoding, and RFC 5322 multipart composition work cleanly', () => {
    const bs =
      '((("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "QUOTED-PRINTABLE" 120 4)("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" 340 8) "ALTERNATIVE")("APPLICATION" "PDF" ("NAME" "=?UTF-8?B?aW52b2ljZS5wZGY=?=") NIL NIL "BASE64" 4096 NIL ("ATTACHMENT" ("FILENAME" "=?UTF-8?B?aW52b2ljZS5wZGY=?="))) "MIXED")';
    const parts = parseBodyStructure(bs);
    expect(parts.length).toBe(3);

    const body = selectBodyParts(parts);
    expect(body.plain?.section).toBe('1.1');
    expect(body.html?.section).toBe('1.2');

    const atts = listAttachments(parts);
    expect(atts.length).toBe(1);
    expect(atts[0]?.filename).toBe('invoice.pdf');
    expect(atts[0]?.section).toBe('2');

    // RFC 2047 decoding (?B? and ?Q?)
    expect(decodeRfc2047('=?UTF-8?B?SGVsbG8gV29ybGQ=?=')).toBe('Hello World');
    expect(decodeRfc2047('=?UTF-8?Q?Caf=C3=A9_Receipt?=')).toBe('Café Receipt');

    // Transfer encoding decoding
    expect(decodeMimeBody('SGVsbG8gR29vZFZpYmVz', 'base64', 'utf-8')).toBe('Hello GoodVibes');
    expect(decodeMimeBody('Price =3D $10=\r\n next line', 'quoted-printable', 'utf-8')).toBe('Price = $10 next line');
    expect(stripHtmlToText('<div><script>alert(1)</script><p>Hello &amp; <b>world</b></p></div>')).toBe('Hello & world');

    // RFC 5322 composer with threading + attachment
    const composed = composeRfc5322Message({
      from: 'alice@example.test',
      to: 'bob@example.test',
      subject: 'Re: Invoice',
      body: 'Here is the updated receipt with a very long line that will safely soft-wrap under seventy-six characters per RFC 2045.',
      inReplyTo: '<orig-1@example.test>',
      references: ['<root@example.test>', '<orig-1@example.test>'],
      attachments: [
        { filename: 'receipt.txt', contentType: 'text/plain', contentBase64: Buffer.from('Total $42.00').toString('base64') },
      ],
    });
    expect(composed.raw).toContain('In-Reply-To: <orig-1@example.test>');
    expect(composed.raw).toContain('References: <root@example.test> <orig-1@example.test>');
    expect(composed.raw).toContain('multipart/mixed');
    expect(composed.raw).toContain('filename="receipt.txt"');
  });

  test('IMAP special-use discovery, UID fetch metadata, APPEND framing, IDLE notices, and safe trash guard work', () => {
    const boxes = parseSpecialUseMailboxes([
      '* LIST (\\HasNoChildren \\Drafts) "/" "[Gmail]/Drafts"',
      '* LIST (\\HasNoChildren \\All \\Archive) "/" "[Gmail]/All Mail"',
      '* LIST (\\HasNoChildren \\Trash) "/" "[Gmail]/Trash"',
      '* LIST (\\HasNoChildren \\Sent) "/" "[Gmail]/Sent Mail"',
    ]);
    expect(boxes.drafts).toBe('[Gmail]/Drafts');
    expect(boxes.archive).toBe('[Gmail]/All Mail');
    expect(boxes.trash).toBe('[Gmail]/Trash');
    expect(resolveSafeTrashMailbox(boxes)).toBe('[Gmail]/Trash');
    expect(() => resolveSafeTrashMailbox({ drafts: 'Drafts' })).toThrow(/Refused permanent email deletion/);

    const sel = parseImapSelectMetadata([
      '* 42 EXISTS',
      '* OK [UIDVALIDITY 3857529045] UIDs valid',
      '* OK [UIDNEXT 4392] Predicted next UID',
    ]);
    expect(sel.exists).toBe(42);
    expect(sel.uidValidity).toBe(3857529045);
    expect(sel.uidNext).toBe(4392);

    const fetched = parseImapUidFetchLine('* 12 FETCH (UID 4390 FLAGS (\\Seen \\Flagged) BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 10 1))');
    expect(fetched?.uid).toBe(4390);
    expect(fetched?.flags).toEqual(['\\Seen', '\\Flagged']);
    expect(fetched?.bodyStructure).toContain('"TEXT" "PLAIN"');

    const append = buildImapAppendHeader('A5', '[Gmail]/Drafts', 'Subject: Hi\r\n\r\nBody');
    expect(append.commandLine).toContain('A5 APPEND "[Gmail]/Drafts" (\\Draft \\Seen) {');
    expect(parseImapIdleNotice('* 43 EXISTS')).toEqual({ kind: 'exists', count: 43 });
  });

  test('Multi-account OAuth token refresh + Gmail historyId delta sync + threading, drafts, attachments, and triage', async () => {
    const db = new Database(':memory:');
    const secrets = memorySecrets();
    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const notices: InboundTriageNotice[] = [];

    let refreshed = false;
    let sawHistoryCall = false;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        refreshed = true;
        return new Response(JSON.stringify({ access_token: 'fresh-tok', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/gmail/v1/users/me/history')) {
        sawHistoryCall = true;
        return new Response(JSON.stringify({
          historyId: '200',
          history: [{ messagesAdded: [{ message: { id: 'gm_2' } }] }],
        }), { status: 200 });
      }
      if (url.includes('/gmail/v1/users/me/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'gm_1' }] }), { status: 200 });
      }
      if (url.includes('/messages/gm_1')) {
        return new Response(JSON.stringify({
          id: 'gm_1',
          threadId: 'gthr_1',
          historyId: '100',
          snippet: 'Order #555 confirmed',
          payload: {
            headers: [
              { name: 'From', value: 'orders@acme.test' },
              { name: 'To', value: 'me@example.test' },
              { name: 'Subject', value: 'Order #555 Confirmation' },
              { name: 'Message-ID', value: '<m1@acme.test>' },
            ],
          },
        }), { status: 200 });
      }
      if (url.includes('/messages/gm_2')) {
        return new Response(JSON.stringify({
          id: 'gm_2',
          threadId: 'gthr_1',
          historyId: '200',
          snippet: 'Your package shipped!',
          payload: {
            headers: [
              { name: 'From', value: 'orders@acme.test' },
              { name: 'To', value: 'me@example.test' },
              { name: 'Subject', value: 'Re: Order #555 Confirmation' },
              { name: 'Message-ID', value: '<m2@acme.test>' },
              { name: 'In-Reply-To', value: '<m1@acme.test>' },
            ],
          },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const svc = new EmailService(db, exposure, undefined, {
      secretStore: secrets,
      fetchImpl: fakeFetch,
      taintLedger,
      onTriageNotice: (n) => notices.push(n),
    });

    // Register expectation BEFORE inbound sync (record-before-notice triage)
    const exp = svc.supervisor.addExpectation({
      label: 'Acme Order Receipt',
      fromPattern: 'acme.test',
      subjectPattern: 'confirmation',
    });

    const acc = svc.accounts.registerAccount({
      id: 'work-gmail',
      label: 'Work Gmail',
      provider: 'gmail-oauth',
      emailAddress: 'me@example.test',
      credentials: {
        accessToken: 'expired-tok',
        refreshToken: 'ref-tok',
        clientId: 'cid-1',
        expiresAt: Date.now() - 10_000,
      },
    });
    expect(acc.id).toBe('work-gmail');

    // Sync 1: refreshes OAuth token, pulls gm_1, saves historyId=100, matches expectation
    const s1 = await svc.syncAccount('work-gmail', 10);
    expect(refreshed).toBe(true);
    expect(s1.synced).toBe(1);
    expect(svc.supervisor.getCursor('work-gmail')?.historyId).toBe('100');
    expect(notices.length).toBe(1);
    expect(notices[0]?.matchedExpectationIds).toEqual([exp.id]);

    // Sync 2: uses incremental users.history.list with startHistoryId=100, pulls gm_2 into same thread
    const s2 = await svc.syncAccount('work-gmail', 10);
    expect(sawHistoryCall).toBe(true);
    expect(s2.synced).toBe(1);
    expect(svc.supervisor.getCursor('work-gmail')?.historyId).toBe('200');

    const thread = svc.getThread('gthr_1', 'sess-mail');
    expect(thread.length).toBe(2);
    expect(exposure.isExposed('sess-mail')).toBe(true);

    // Drafts CRUD
    const draft = svc.saveDraft({ toAddr: 'orders@acme.test', subject: 'Re: Order #555', body: 'Thanks!', inReplyTo: '<m2@acme.test>' });
    expect(draft.folder).toBe('drafts');
    expect(svc.deleteDraft(draft.id)).toBe(true);

    // Attachment storage + exposure tainting
    const att = svc.storeAttachment(thread[0]!.id, {
      filename: 'receipt.pdf',
      contentType: 'application/pdf',
      contentBase64: Buffer.from('%PDF-1.4').toString('base64'),
    });
    expect(svc.listEmailAttachments(thread[0]!.id).length).toBe(1);
    const downloaded = svc.getAttachment(att.id, 'sess-att');
    expect(downloaded.filename).toBe('receipt.pdf');
    expect(exposure.isExposed('sess-att')).toBe(true);

    // Refusal diagnostic
    const diag = await svc.diagnoseImapRefusal('A1 NO [ALERT] Application-specific password required');
    expect(diag.cause).toBe('app_password_required');

    svc.dispose();
    db.close();
  });
});
