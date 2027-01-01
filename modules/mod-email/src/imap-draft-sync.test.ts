import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import * as net from 'node:net';
import { EmailService } from './service.ts';

/** A folder for drafts on a mail server, by the numbers of its mails. */
function draftsServer(mails: Map<number, string>): { readonly server: net.Server; numbering: number } {
  const state = { numbering: 1, server: net.createServer() };
  state.server.on('connection', (sock) => {
    let buf = '';
    let append: { readonly tag: string; readonly size: number } | undefined;
    sock.write('* OK ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      for (;;) {
        if (append) {
          if (buf.length < append.size + 2) return;
          const uid = Math.max(0, ...mails.keys()) + 1;
          mails.set(uid, buf.slice(0, append.size));
          buf = buf.slice(append.size + 2);
          sock.write(`${append.tag} OK [APPENDUID ${state.numbering} ${uid}] done\r\n`);
          append = undefined;
          continue;
        }
        const end = buf.indexOf('\r\n');
        if (end === -1) return;
        const [tag = '', ...words] = buf.slice(0, end).split(' ');
        const command = words.join(' ');
        buf = buf.slice(end + 2);
        if (command.startsWith('APPEND')) {
          append = { tag, size: Number(/\{(\d+)\}$/.exec(command)![1]) };
          sock.write('+ go on\r\n');
          continue;
        }
        const uid = Number(/^UID \w+ (\d+)/.exec(command)?.[1]);
        const mail = mails.get(uid);
        if (command.startsWith('LIST')) sock.write('* LIST (\\Drafts) "/" "Drafts"\r\n');
        else if (command.startsWith('SELECT')) sock.write(`* OK [UIDVALIDITY ${state.numbering}] ok\r\n`);
        else if (command === 'CAPABILITY') sock.write('* CAPABILITY IMAP4rev1 UIDPLUS\r\n');
        else if (command.startsWith('UID SEARCH')) {
          const id = /"(<.*>)"/.exec(command)![1]!;
          sock.write(`* SEARCH ${[...mails].filter(([, text]) => text.includes(id)).map(([found]) => found).join(' ')}\r\n`);
        } else if (command.startsWith('UID FETCH') && mail !== undefined) {
          const headers = `${mail.split('\r\n').filter((line) => /^(?:Message-ID|Date):/.test(line)).join('\r\n')}\r\n\r\n`;
          sock.write(`* 1 FETCH (UID ${uid} BODY[HEADER.FIELDS (MESSAGE-ID DATE)] {${headers.length}}\r\n${headers})\r\n`);
        } else if (command.startsWith('UID EXPUNGE')) mails.delete(uid);
        sock.write(`${tag} OK\r\n`);
      }
    });
  });
  return state;
}

test('A draft that is saved again replaces its copy in the mailbox, and no other mail there', async () => {
  const mails = new Map<number, string>();
  const drafts = draftsServer(mails);
  await new Promise<void>((resolve) => drafts.server.listen(0, '127.0.0.1', resolve));
  const { port } = drafts.server.address() as net.AddressInfo;
  const db = new Database(':memory:');
  const secrets = new Map<string, string>();
  const service = new EmailService(db, undefined, undefined, {
    secretStore: { get: (key) => secrets.get(key), set: (key, value) => { secrets.set(key, value); }, delete: (key) => secrets.delete(key) },
    imapSocketFactory: () => new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => resolve(sock));
      sock.once('error', reject);
    }),
  });
  const texts = (): string[] => [...mails.values()].map((mail) => mail.split('\r\n\r\n')[1]!);
  try {
    const { id: accountId } = service.accounts.registerAccount({
      label: 'Work', provider: 'imap-smtp', emailAddress: 'me@example.test', imapHost: 'imap.example.test', credentials: { username: 'me', password: 'pw' },
    });
    const save = (body: string, id?: string) => service.saveDraftAndSync({ id, toAddr: 'bob@example.test', subject: 'Plan', body, accountId });
    const { id } = await save('one');
    await save('two', id);
    expect(texts()).toEqual(['two']);

    // Another mail program goes on with it, under the same Message-ID, and the folder numbers its mails anew
    const [copy] = mails.values();
    mails.clear();
    drafts.numbering = 2;
    mails.set(1, 'Message-ID: <own@example.test>\r\nDate: Sat, 02 Jan 2027 10:00:00 GMT\r\n\r\nwritten elsewhere');
    mails.set(2, copy!.replace(/^Date: .*$/m, 'Date: Sat, 02 Jan 2027 10:00:00 GMT').replace(/two$/, 'two and more'));
    await save('three', id);
    expect(texts()).toEqual(['written elsewhere', 'two and more', 'three']);
  } finally {
    service.dispose();
    drafts.server.close();
    db.close();
  }
});
