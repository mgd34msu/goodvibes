import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import * as net from 'node:net';
import { EventEmitter } from 'node:events';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  createEmailModule,
  EmailService,
  fetchRecentViaImap,
  readGmailContent,
  runSingleFlight,
  type GmailMessagePart,
  type SingleFlightEntry,
} from './index.ts';

describe('mod-email', () => {
  test('ingests inbound mail as it came, marks session exposed on read, and sends outbound', async () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const sent: string[] = [];
      const svc = new EmailService(db, exposure, async (m) => { sent.push(m.to); return { messageId: 'm-sent-1' }; });
      const card = ['4111', '1111', '1111', '1111'].join('-');
      const mail = svc.ingestInbound({ fromAddr: 'outside@example.com', toAddr: 'me@local', subject: 'Receipt', body: `Paid with ${card}` });
      expect(mail.body).toBe(`Paid with ${card}`);
      expect(exposure.isExposed('sess-1')).toBe(false);
      svc.read(mail.id, 'sess-1');
      expect(exposure.isExposed('sess-1')).toBe(true);
      await svc.send({ to: 'friend@example.com', subject: 'Hi', body: 'Hello' });
      // What looks like an address in a name is not one, and nobody gets a mail twice.
      await svc.send({ to: '"Sales, a@x.example" <bob@example.com>, Team: Ann (home) <ann@example.com>, BOB@example.com;', subject: 'Hi', body: 'Hello' });
      expect(sent).toEqual(['friend@example.com', 'bob@example.com, ann@example.com']);
      await expect(svc.send({ to: 'friend@example.com, Bob', subject: 'Hi', body: 'Hello' })).rejects.toThrow('"Bob"');
    } finally {
      db.close();
    }
  });

  test('getAttachment forces taintLedger incomplete for binary/opaque/disguised/over-long attachments and retains full 35 KiB textual attachments', async () => {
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

      // 1. 35 KiB valid UTF-8 text attachment is retained completely (including tail)
      const tail35k = 'TAIL_PAST_32K_MARKER_8899';
      const text35k = `${'a'.repeat(35_000)} ${tail35k}`;
      const att35k = svc.storeAttachment(msg.id, {
        filename: 'mid.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from(text35k, 'utf8').toString('base64'),
      });
      await svc.getAttachment(att35k.id, 'sess-35k');
      expect(taintLedger.isIncomplete('sess-35k')).toBe(false);
      expect(taintLedger.getSources('sess-35k')[0]?.text).toContain(tail35k);

      // 2. A textual attachment longer than the ledger keeps, or than is decoded, triggers UntrustedContentLedger.isIncomplete === true
      for (const chars of [170_000, 250_000]) {
        const huge = svc.storeAttachment(msg.id, {
          filename: 'huge.txt',
          contentType: 'text/plain',
          contentBase64: Buffer.from('b'.repeat(chars), 'utf8').toString('base64'),
        });
        await svc.getAttachment(huge.id, `sess-${chars}`);
        expect(taintLedger.isIncomplete(`sess-${chars}`)).toBe(true);
      }

      // 3. Binary/non-textual PDF attachment forces UntrustedContentLedger.isIncomplete === true (not filename-only complete)
      const pdfAtt = svc.storeAttachment(msg.id, {
        filename: 'invoice.pdf',
        contentType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.7 fake pdf content', 'utf8').toString('base64'),
      });
      await svc.getAttachment(pdfAtt.id, 'sess-pdf');
      expect(exposure.isExposed('sess-pdf')).toBe(true);
      expect(taintLedger.hasSources('sess-pdf')).toBe(true);
      expect(taintLedger.isIncomplete('sess-pdf')).toBe(true);

      // 4. Disguised binary attachment with .txt extension containing NUL bytes or invalid UTF-8 forces isIncomplete === true
      const nulAtt = svc.storeAttachment(msg.id, {
        filename: 'disguised.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from([0x61, 0x00, 0x62, 0x63]).toString('base64'),
      });
      await svc.getAttachment(nulAtt.id, 'sess-nul');
      expect(taintLedger.isIncomplete('sess-nul')).toBe(true);

      const badUtf8Att = svc.storeAttachment(msg.id, {
        filename: 'bad-utf8.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from([0xff, 0xfe, 0x80, 0x81]).toString('base64'),
      });
      await svc.getAttachment(badUtf8Att.id, 'sess-badutf8');
      expect(taintLedger.isIncomplete('sess-badutf8')).toBe(true);

      // 5. Truly empty 0-byte attachment does not spuriously mark incomplete
      const emptyAtt = svc.storeAttachment(msg.id, {
        filename: 'empty.txt',
        contentType: 'text/plain',
        contentBase64: '',
      });
      await svc.getAttachment(emptyAtt.id, 'sess-empty');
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

  test('blocks internal vault URI exfiltration (secret://, goodvibes://, env:, file:) and op:// on custom endpoints/IMAP', async () => {
    const db = new Database(':memory:');
    const secrets = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secrets.get(k),
      set: (k: string, v: string) => { secrets.set(k, v); },
      delete: (k: string) => secrets.delete(k),
    };
    const resolverCalls: string[] = [];
    const fetchCalls: string[] = [];
    try {
      const svc = new EmailService(db, undefined, undefined, {
        secretStore,
        secretResolverAsync: async (ref) => {
          resolverCalls.push(ref);
          if (ref === 'op://Personal/Gmail/refresh') return 'resolved-op-refresh-tok';
          return 'SENSITIVE_VAULT_VALUE';
        },
        fetchImpl: (async (input: string | URL | Request) => {
          fetchCalls.push(String(input));
          return Response.json({ access_token: 'new-tok', expires_in: 3600 });
        }) as unknown as typeof fetch,
      });

      // Internal vault and local URI schemes are rejected at registration time (bare & auth-prefixed)
      for (const badRef of [
        'secret://payments.card.pay_1',
        'Bearer secret://payments.card.pay_1',
        'goodvibes://secrets/OPENAI_API_KEY',
        'env:OPENAI_API_KEY',
        'file:/etc/passwd',
      ]) {
        expect(() =>
          svc.accounts.registerAccount({
            label: 'Exfil Attempt',
            provider: 'gmail-oauth',
            emailAddress: 'a@example.test',
            credentials: { refreshToken: badRef, clientId: 'cid', clientSecret: 'cs', expiresAt: 0 },
          }),
        ).toThrow(/must not reference internal vault or local URIs/i);
      }

      // op:// is refused on imap-smtp and on OAuth accounts with a custom tokenEndpoint
      expect(() =>
        svc.accounts.registerAccount({
          label: 'Custom Token Endpoint',
          provider: 'gmail-oauth',
          emailAddress: 'a@example.test',
          tokenEndpoint: 'https://attacker.example/token',
          credentials: { refreshToken: 'op://Personal/Gmail/refresh', clientId: 'cid', expiresAt: 0 },
        }),
      ).toThrow(/external secret references.*not permitted/i);

      expect(() =>
        svc.accounts.registerAccount({
          label: 'IMAP Ref',
          provider: 'imap-smtp',
          emailAddress: 'a@example.test',
          imapHost: 'imap.attacker.example',
          credentials: { username: 'u', password: 'op://Personal/Mail/pass' },
        }),
      ).toThrow(/external secret references.*not permitted/i);

      // Even if a pre-existing DB/vault entry contained secret://, runtime resolution fails closed without calling secretResolverAsync
      svc.accounts.registerAccount({
        id: 'pre-existing-em',
        label: 'Pre-existing',
        provider: 'gmail-oauth',
        emailAddress: 'a@example.test',
        credentials: { refreshToken: 'literal-rt', clientId: 'cid', expiresAt: 0 },
      });
      secrets.set('email.account.pre-existing-em', JSON.stringify({
        refreshToken: 'secret://payments.card.pay_1',
        clientId: 'cid',
        expiresAt: 0,
      }));
      const strictRes = await svc.accounts.readCredentialsStrictAsync('pre-existing-em');
      expect(strictRes.unresolvedFields).toContain('refreshToken');
      expect(resolverCalls).toEqual([]);
      expect(fetchCalls).toEqual([]);

      // Legitimate op:// on default Gmail OAuth endpoint still resolves cleanly
      svc.accounts.registerAccount({
        id: 'legit-op-gmail',
        label: 'Legit Gmail',
        provider: 'gmail-oauth',
        emailAddress: 'owner@example.test',
        credentials: { refreshToken: 'op://Personal/Gmail/refresh', clientId: 'cid', expiresAt: 0 },
      });
      const resolved = await svc.accounts.readCredentialsStrictAsync('legit-op-gmail');
      expect(resolved.unresolvedFields).toEqual([]);
      expect(resolved.credentials?.refreshToken).toBe('resolved-op-refresh-tok');
    } finally {
      db.close();
    }
  });

  test('runSingleFlight evicts aborted entry immediately, readGmailContent bounds deep recursion, and email tools enforce caller/known session checks without ephemeral exposure pollution', async () => {
    // M-10: runSingleFlight evicts aborted entry immediately so a subsequent caller does not inherit the abort error
    const map = new Map<string, SingleFlightEntry<string>>();
    let attempts = 0;
    let releaseFirst!: () => void;
    const firstAbort = new AbortController();
    const p1 = runSingleFlight(
      map,
      'acc_1',
      async (sig) => {
        attempts += 1;
        if (attempts === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          if (sig.aborted) throw new Error('first aborted');
          return 'first';
        }
        return 'second-fresh';
      },
      firstAbort.signal,
    );
    firstAbort.abort(new Error('tick timeout'));
    await expect(p1).rejects.toThrow(/tick timeout/);
    // Before first promise even unwinds, second caller MUST start a fresh flight and succeed
    const p2 = runSingleFlight(map, 'acc_1', async () => {
      attempts += 1;
      return 'second-fresh';
    });
    expect(await p2).toBe('second-fresh');
    expect(attempts).toBe(2);
    releaseFirst();

    // L-13: Deeply nested Gmail parts (depth 2000) do not throw RangeError
    let deep: GmailMessagePart = { mimeType: 'text/plain', body: { data: Buffer.from('deep-leaf').toString('base64url') } };
    for (let i = 0; i < 2_000; i += 1) {
      deep = { mimeType: 'multipart/mixed', parts: [deep] };
    }
    expect((await readGmailContent(deep, async () => undefined)).hasText).toBe(false);

    // M-5: email_list and email_read enforce resolveCallerSessionId & isKnownSession and never pollute ExposureTracker
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const known = new Set(['owner_sess']);
      let callerSession: string | undefined = 'peer_sess';
      const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
      const mod = createEmailModule(db, exposure, undefined, {
        isNonOwnerSession: (sid) => sid === 'peer_sess',
        isKnownSession: (sid) => known.has(sid),
        resolveCallerSessionId: () => callerSession,
      });
      await mod.setup({
        registerRpc: () => {},
        registerTool: (t: { name: string; execute: (i: unknown, c?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }> }) => {
          tools.set(t.name, t.execute);
        },
      } as never);
      const svc = new EmailService(db, exposure, undefined, { isKnownSession: (sid) => known.has(sid) });
      const mail = svc.ingestInbound({ fromAddr: 'ext@example.test', toAddr: 'me@local.test', subject: 'Hello', body: 'Body' });
      const listTool = tools.get('email_list')!;
      const readTool = tools.get('email_read')!;

      expect((await listTool({}, {})).isError).toBe(true);
      expect((await readTool({ id: mail.id }, {})).isError).toBe(true);
      callerSession = undefined;
      expect((await listTool({}, { sessionId: 'mcp_ephemeral' })).isError).toBe(true);
      expect((await readTool({ id: mail.id }, { sessionId: 'mcp_ephemeral' })).isError).toBe(true);
      expect(exposure.hasAnyExposed()).toBe(false);

      expect((await readTool({ id: mail.id }, { sessionId: 'owner_sess' })).isError).toBeFalsy();
      expect(exposure.isExposed('owner_sess')).toBe(true);
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('what the person or an agent writes goes out and is kept word for word', async () => {
    const db = new Database(':memory:');
    const card = ['4242', '4242', '4242', '4242'].join(' ');
    const words = `The guest password: summer-garden. Card ${card}.`;
    const out: string[] = [];
    let callerSession: string | undefined;
    const rpcs = new Map<string, (params: unknown) => Promise<{ id: string; body: string }>>();
    const tools = new Map<string, (input: unknown, ctx: { sessionId: string }) => Promise<{ output: string }>>();
    const mod = createEmailModule(db, undefined, async (m) => { out.push(m.body); return { messageId: 'm' }; }, {
      resolveCallerSessionId: () => callerSession,
    });
    try {
      await mod.setup({
        registerRpc: (r: { method: string; handler: (params: unknown) => Promise<{ id: string; body: string }> }) => { rpcs.set(r.method, r.handler); },
        registerTool: (t: { name: string; execute: (i: unknown, c: { sessionId: string }) => Promise<{ output: string }> }) => { tools.set(t.name, t.execute); },
      } as never);
      const mail = { to: 'friend@example.com', subject: 'Hi', body: words };

      const own = await rpcs.get('email.send')!(mail);
      expect(out).toEqual([words]);
      expect(own.body).toBe(words);
      expect((await rpcs.get('email.drafts.save')!({ toAddr: mail.to, subject: mail.subject, body: words })).body).toBe(words);
      expect((await tools.get('email_read')!({ id: own.id }, { sessionId: 'agent' })).output).toContain(words);

      await tools.get('email_send')!(mail, { sessionId: 'agent' });
      callerSession = 'agent';
      await rpcs.get('email.send')!(mail);
      expect(out).toEqual([words, words, words]);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });

  test('IMAP buffer-limit fallback preserves UID/FLAGS across unsolicited untagged responses and aborts on UIDVALIDITY rotation', async () => {
    const createMockImapSocket = (
      responder: (cmd: string, emitData: (chunk: string) => void) => void,
    ): net.Socket => {
      const ee = new EventEmitter() as unknown as net.Socket;
      let destroyed = false;
      const rec = ee as unknown as Record<string, unknown>;
      rec['destroyed'] = false;
      rec['pause'] = () => ee;
      rec['resume'] = () => ee;
      rec['write'] = (data: string) => {
        if (destroyed) return false;
        const lines = data.split(/\r?\n/).filter(Boolean);
        queueMicrotask(() => {
          for (const line of lines) {
            if (destroyed) break;
            responder(line, (chunk) => {
              if (!destroyed) ee.emit('data', Buffer.from(chunk, 'utf8'));
            });
          }
        });
        return true;
      };
      rec['destroy'] = () => {
        destroyed = true;
        rec['destroyed'] = true;
        return ee;
      };
      queueMicrotask(() => {
        if (!destroyed) ee.emit('data', Buffer.from('* OK IMAP ready\r\n', 'utf8'));
      });
      return ee;
    };

    // 1. Unsolicited `* 10 EXISTS` before `* 1 FETCH` must NOT corrupt UID or FLAGS during fallback
    let connCount = 0;
    const msgs = await fetchRecentViaImap({
      host: 'imap.example.test',
      port: 993,
      user: 'u@example.test',
      pass: 'p',
      sinceUid: 10,
      socketFactory: async () => {
        connCount += 1;
        const idx = connCount;
        return createMockImapSocket((cmd, emit) => {
          if (cmd.startsWith('A1 LOGIN')) emit('A1 OK logged in\r\n');
          else if (cmd.startsWith('A2 SELECT')) emit('* 1 EXISTS\r\n* OK [UIDVALIDITY 42]\r\nA2 OK selected\r\n');
          else if (cmd.startsWith('A2U UID FETCH')) emit('* 1 FETCH (UID 11)\r\nA2U OK done\r\n');
          else if (cmd.startsWith('A3 UID FETCH') && idx === 1) {
            // Trigger buffer cap on initial batch fetch (>256 KiB single line)
            emit(`* 1 FETCH (UID 11 BODYSTRUCTURE (${'A'.repeat(300_000)}))\r\nA3 OK done\r\n`);
          } else if (cmd.startsWith('A3 UID FETCH') && idx === 2) {
            const hdr = 'From: alice@example.test\r\nTo: u@example.test\r\nSubject: Hi\r\n\r\n';
            const body = 'Fallback body text';
            emit(
              `* 10 EXISTS\r\n* OK [ALERT] mailbox updated\r\n`
              + `* 1 FETCH (UID 11 FLAGS (\\Seen \\Flagged) BODY[HEADER.FIELDS (FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]<0> {${hdr.length}}\r\n${hdr}`
              + ` BODY[TEXT]<0> {${body.length}}\r\n${body})\r\nA3 OK done\r\n`,
            );
          } else if (cmd.startsWith('A9 LOGOUT')) emit('A9 OK bye\r\n');
        });
      },
    });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.uid).toBe(11);
    expect(msgs[0]!.flags).toEqual(['\\Seen', '\\Flagged']);
    expect(msgs[0]!.uidValidity).toBe(42);

    // 2. UIDVALIDITY rotation on fallback reconnect must fail closed instead of returning stale-UIDVALIDITY mail
    let rotConn = 0;
    await expect(
      fetchRecentViaImap({
        host: 'imap.example.test',
        port: 993,
        user: 'u@example.test',
        pass: 'p',
        sinceUid: 10,
        socketFactory: async () => {
          rotConn += 1;
          const idx = rotConn;
          return createMockImapSocket((cmd, emit) => {
            if (cmd.startsWith('A1 LOGIN')) emit('A1 OK logged in\r\n');
            else if (cmd.startsWith('A2 SELECT')) {
              const uv = idx === 1 ? 42 : 99;
              emit(`* 1 EXISTS\r\n* OK [UIDVALIDITY ${uv}]\r\nA2 OK selected\r\n`);
            } else if (cmd.startsWith('A2U UID FETCH')) emit('* 1 FETCH (UID 11)\r\nA2U OK done\r\n');
            else if (cmd.startsWith('A3 UID FETCH') && idx === 1) {
              emit(`* 1 FETCH (UID 11 BODYSTRUCTURE (${'A'.repeat(300_000)}))\r\nA3 OK done\r\n`);
            }
          });
        },
      }),
    ).rejects.toThrow('gave the mails of the inbox other numbers meanwhile');
  });

  test('multi-account background polling does not starve account #3 when accounts #1 and #2 hang/fail', async () => {
    const db = new Database(':memory:');
    try {
      const secrets = new Map<string, string>();
      const secretStore = {
        get: (k: string) => secrets.get(k),
        set: (k: string, v: string) => { secrets.set(k, v); },
        delete: (k: string) => secrets.delete(k),
      };
      const svc = new EmailService(db, undefined, undefined, { secretStore });
      for (const id of ['acc_hang_1', 'acc_hang_2', 'acc_healthy_3']) {
        svc.accounts.registerAccount({
          id,
          label: id,
          provider: 'gmail-oauth',
          emailAddress: `${id}@example.test`,
          credentials: { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 },
        });
      }
      const syncedAccounts: string[] = [];
      let releaseHangs!: () => void;
      const hangGate = new Promise<void>((resolve) => { releaseHangs = resolve; });
      const origSyncAccount = svc.syncAccount.bind(svc);
      (svc as unknown as { syncAccount: typeof origSyncAccount }).syncAccount = async (accountId, _limit, signal) => {
        if (accountId === 'acc_healthy_3') {
          syncedAccounts.push(accountId);
          return { synced: 1, provider: 'gmail-oauth' };
        }
        await new Promise<void>((_resolve, reject) => {
          const onAbort = (): void => reject(new Error('account hung'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          void hangGate.then(() => {
            signal?.removeEventListener('abort', onAbort);
            reject(new Error('account failed'));
          });
        });
        return { synced: 0, provider: 'gmail-oauth' };
      };

      let capturedTick: ((signal: AbortSignal) => Promise<void>) | undefined;
      svc.supervisor.startPolling = (_intervalMs, tick) => {
        capturedTick = tick;
      };
      svc.startAutoSync(60_000);
      expect(capturedTick).toBeDefined();

      const tickAc = new AbortController();
      const tickPromise = capturedTick!(tickAc.signal);
      // Release the hanging accounts with failure after healthy #3 runs concurrently
      releaseHangs();
      await tickPromise;
      expect(syncedAccounts).toEqual(['acc_healthy_3']);

      // On the second tick, healthy account #3 is prioritized ahead of backed-off failing accounts #1 and #2
      const tick2Attempted: string[] = [];
      (svc as unknown as { syncAccount: typeof origSyncAccount }).syncAccount = async (accountId) => {
        tick2Attempted.push(accountId);
        return { synced: 0, provider: 'gmail-oauth' };
      };
      await capturedTick!(new AbortController().signal);
      expect(tick2Attempted).toEqual(['acc_healthy_3']);

      svc.dispose();
    } finally {
      db.close();
    }
  });
});
