/** A connection to an IMAP server on which somebody is signed in, and mails that are put into a mailbox there. */
import { redactKnownValues } from '@goodvibes/redaction';
import { assertSignInIsRead } from './headers-and-attachments.ts';
import {
  buildImapAppendHeader,
  inlineImapListChunks,
  parseListedMailboxes,
  parseSpecialUseMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import { NO_SIGN_IN, refusedByServer, type ImapMailbox } from './imap.ts';
import type { ComposedMail } from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
  type ImapResponseChunk,
} from './pinned-transport.ts';

export interface ImapAnswer {
  readonly isOk: boolean;
  /** `OK done`, `NO not now`. */
  readonly status: string;
  readonly chunks: readonly ImapResponseChunk[];
}

export interface ImapSession {
  /** Send a command and return the tag its answer ends with. */
  readonly send: (command: string) => string;
  readonly answerTo: (tag: string) => Promise<ImapAnswer>;
  /** Put a mail into a mailbox. After a refusal the server can still be waiting for the rest of the mail, so the session is over then. */
  readonly append: (name: string, mail: ComposedMail, flags: readonly string[], date?: Date) => Promise<ImapAnswer>;
  readonly end: () => void;
}

export async function signIn(mailbox: ImapMailbox): Promise<ImapSession> {
  const { user, pass, signal } = mailbox;
  const { host, addresses } = !mailbox.socketFactory || mailbox.dnsLookupFn
    ? await resolveSafeMailDestination(mailbox.host, 'IMAP', mailbox.dnsLookupFn, signal)
    : { host: mailbox.host.trim(), addresses: [] as readonly string[] };
  assertSignInIsRead(user, pass);
  const port = Math.max(1, Math.min(65535, Math.floor(mailbox.port || 993)));
  const sock = mailbox.socketFactory
    ? await mailbox.socketFactory(host, port)
    : await connectPinnedMailSocket({ host, port, addresses, implicitTls: true, label: 'IMAP', signal });
  const io = createLineSocketReader(sock, { signal });
  let sent = 0;
  const statusIn = (line = ''): string => redactKnownValues(line, [pass]).replace(/^\S+\s+/, '');
  const session: ImapSession = {
    send: (command) => {
      sent += 1;
      io.sendLine(`A${sent} ${command}`);
      return `A${sent}`;
    },
    answerTo: async (tag) => {
      const chunks = await io.readImapChunksUntilTag(tag);
      const status = statusIn(chunks.at(-1)?.line);
      return { isOk: /^OK\b/i.test(status), status, chunks };
    },
    append: async (name, mail, flags, date) => {
      sent += 1;
      const tag = `A${sent}`;
      io.sendLine(buildImapAppendHeader(tag, name, mail.sizeBytes, flags, date));
      const { ready, lines } = await io.readImapUntilContinuationOrTag(tag);
      if (!ready) return { isOk: false, status: statusIn(lines.at(-1)), chunks: [] };
      // A server that does not take it can say so before it has all of it.
      const answer = new RegExp(`^(?:${tag}|\\* BYE)\\b[^\\n]*\\n`, 'im');
      if (await io.sendAll(mail.pieces(), answer)) await io.sendAll(['\r\n'], answer);
      return session.answerTo(tag);
    },
    end: () => {
      if (!sock.destroyed && !io.isClosed()) {
        try { io.sendLine('A0 LOGOUT'); } catch { /* ignore */ }
      }
      io.detach();
      sock.destroy();
    },
  };
  try {
    const { isOk, status } = await session.answerTo(session.send(`LOGIN ${quoteImapString(user, 'user')} ${quoteImapString(pass, 'pass')}`));
    if (!isOk) throw new Error(refusedByServer(NO_SIGN_IN, status));
    return session;
  } catch (err) {
    session.end();
    throw err;
  }
}

const linesOf = ({ isOk, chunks }: ImapAnswer): readonly string[] => (isOk ? inlineImapListChunks(chunks) : []);

/** Puts a mail that is not finished yet into the folder for drafts, or the named one. */
export async function appendDraftViaImap(config: ImapMailbox & {
  readonly mail: ComposedMail;
  readonly mailbox?: string | undefined;
}): Promise<{ readonly mailbox: string; readonly appended: boolean }> {
  const session = await signIn(config);
  try {
    const mailbox = config.mailbox?.trim()
      || parseSpecialUseMailboxes(linesOf(await session.answerTo(session.send('LIST "" "*"')))).drafts
      || 'Drafts';
    const { isOk, status } = await session.append(mailbox, config.mail, ['\\Draft', '\\Seen']);
    if (!isOk) throw new Error(refusedByServer('did not take the draft', status));
    return { mailbox, appended: true };
  } finally {
    session.end();
  }
}

/**
 * What the folder for sent mails is called where the server does not say which one it is, as IMAP writes it but in small
 * letters, without what stands before the last `/` or `.`.
 */
const SENT_NAMES: ReadonlySet<string> = new Set([
  'sent', 'sent items', 'sent mail', 'sent-mail', 'sent messages', 'gesendet', 'gesendete elemente', 'gesendete objekte',
  'envoy&aok-s', 'messages envoy&aok-s', '&amk-l&aok-ments envoy&aok-s', 'enviados', 'elementos enviados', 'itens enviados', 'inviata',
  'posta inviata', 'verzonden', 'verzonden items', 'sendt', 'sendte elementer', 'skickat', 'wys&aui-ane', 'elementy wys&aui-ane',
]);

/** The folder for the mails that were sent from a mailbox. */
export interface SentFolder {
  /** Whether a mail that was sent with this Message-ID is in it. */
  readonly has: (messageId: string) => Promise<boolean>;
  /** Puts a mail there that was sent at `sentAt`. */
  readonly put: (mail: ComposedMail, sentAt: Date) => Promise<void>;
}

async function findSentFolder({ send, answerTo }: ImapSession): Promise<string | undefined> {
  const listed = linesOf(await answerTo(send('LIST "" "*"')));
  return parseSpecialUseMailboxes(listed).sent
    // Some servers say what their folders are for only when they are asked.
    ?? parseSpecialUseMailboxes(linesOf(await answerTo(send('LIST "" "*" RETURN (SPECIAL-USE)')))).sent
    ?? parseListedMailboxes(listed).find(({ mailbox }) => SENT_NAMES.has(mailbox.toLowerCase().replace(/^.*[/.]/, '')))?.mailbox;
}

/** For a new mailbox, which can have no folder for sent mails yet. */
async function createSentFolder({ send, answerTo }: ImapSession): Promise<string> {
  let refused = '';
  // Some servers have all folders within the inbox.
  for (const made of ['"Sent"', '"INBOX.Sent"']) {
    const { isOk, status } = await answerTo(send(`CREATE ${made}`));
    if (isOk) {
      await answerTo(send(`SUBSCRIBE ${made}`));
      return JSON.parse(made) as string;
    }
    refused ||= status;
  }
  throw new Error(refusedByServer('did not create a folder for sent mails', refused));
}

/** Works with the folder for sent mails, over one connection. */
export async function withSentFolder<T>(mailbox: ImapMailbox, work: (folder: SentFolder) => Promise<T>): Promise<T> {
  const session = await signIn(mailbox);
  const { send, answerTo } = session;
  try {
    const name = await findSentFolder(session);
    const isFound = ({ chunks }: ImapAnswer): boolean => chunks.some(({ line }) => /^\*\s+SEARCH\s+\d/i.test(line));
    return await work({
      has: async (messageId) => {
        if (name === undefined) return false;
        const opened = await answerTo(send(`EXAMINE ${quoteImapString(name, 'mailbox')}`));
        if (!opened.isOk) throw new Error(refusedByServer(`did not open "${name}"`, opened.status));
        const id = quoteImapString(messageId, 'Message-ID');
        const found = await answerTo(send(`UID SEARCH HEADER Message-ID ${id}`));
        if (!found.isOk) throw new Error(refusedByServer(`did not search "${name}"`, found.status));
        // Where Google or Microsoft give a mail another Message-ID, they keep the first one in a header of their own.
        return isFound(found)
          || isFound(await answerTo(send(`UID SEARCH OR HEADER X-Google-Original-Message-ID ${id} HEADER X-Microsoft-Original-Message-ID ${id}`)));
      },
      put: async (mail, sentAt) => {
        const folder = name ?? await createSentFolder(session);
        const { isOk, status } = await session.append(folder, mail, ['\\Seen'], sentAt);
        if (!isOk) throw new Error(refusedByServer(`did not take the mail into "${folder}"`, status));
      },
    });
  } finally {
    session.end();
  }
}
