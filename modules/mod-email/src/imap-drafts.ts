/** Drafts in a mailbox on an IMAP server: they are put there, looked for and deleted over one connection. */
import { parseHeaderBlock, refusedByServer, type ImapMailbox } from './imap.ts';
import { parseImapSelectMetadata, parseListedMailboxes, parseSearchedUids, parseSpecialUseMailboxes, quoteImapString } from './imap-protocol.ts';
import { createFolder, DRAFTS, findFolder, linesOf, signIn, type ImapAnswer, type ImapSession } from './imap-session.ts';
import type { ComposedMail } from './mime.ts';

/** What a server calls a mail in one of its folders. */
export interface MailNumber {
  readonly uid: number;
  /** The `UIDVALIDITY` of the folder: with another one, the number belongs to another mail. */
  readonly numbering: number;
}

/** A draft as it was put into a folder. */
export interface DraftThere {
  readonly mailbox: string;
  readonly messageId: string;
  /** The date it carries, in whole seconds. A mail program that changes a draft writes another one into it. */
  readonly writtenAt: number;
  /** Missing where the server doesn't say it. */
  readonly number?: MailNumber | undefined;
}

export class DraftsOnServer {
  private list: Promise<ImapAnswer> | undefined;
  private opened: { readonly mailbox: string; readonly numbering: number } | undefined;

  constructor(private readonly session: ImapSession) {}

  private tell(command: string): Promise<ImapAnswer> {
    return this.session.answerTo(this.session.send(command));
  }

  private async ask(command: string, refusal: string): Promise<ImapAnswer> {
    const answer = await this.tell(command);
    if (!answer.isOk) throw new Error(refusedByServer(refusal, answer.status));
    return answer;
  }

  private listed(): Promise<ImapAnswer> {
    return this.list ??= this.tell('LIST "" "*"');
  }

  /** The name of the folder for drafts, which is made when there is none yet. */
  async folder(): Promise<string> {
    const listed = await this.listed();
    // Without the list nothing says that it is missing.
    if (!listed.isOk) return DRAFTS.madeAs;
    const found = await findFolder(this.session, listed, DRAFTS);
    if (found !== undefined) return found;
    this.list = undefined;
    return createFolder(this.session, DRAFTS);
  }

  /** Puts a draft into a folder, and says its number there. */
  async put(mailbox: string, mail: ComposedMail): Promise<MailNumber | undefined> {
    const { isOk, status } = await this.session.append(mailbox, mail, ['\\Draft', '\\Seen']);
    if (!isOk) throw new Error(refusedByServer('did not take the draft', status));
    const [, numbering, uid] = /\[APPENDUID (\d+) (\d+)\]/i.exec(status) ?? [];
    return uid === undefined ? undefined : { uid: Number(uid), numbering: Number(numbering) };
  }

  /** Opens a folder and gives its numbering; undefined when there is no such folder any more. */
  private async open(mailbox: string): Promise<number | undefined> {
    if (this.opened?.mailbox === mailbox) return this.opened.numbering;
    this.opened = undefined;
    const answer = await this.tell(`SELECT ${quoteImapString(mailbox, 'mailbox')}`);
    if (!answer.isOk) {
      const list = await this.listed();
      if (list.isOk && !parseListedMailboxes(linesOf(list)).some((folder) => folder.mailbox === mailbox)) return undefined;
      throw new Error(refusedByServer(`did not open "${mailbox}"`, answer.status));
    }
    const { uidValidity: numbering = 0 } = parseImapSelectMetadata(linesOf(answer));
    this.opened = { mailbox, numbering };
    return numbering;
  }

  /**
   * The numbers under which a draft is still there just as it was put there. One that another mail program changed is
   * another mail, also when it kept the Message-ID.
   */
  async find({ mailbox, messageId, writtenAt, number }: DraftThere): Promise<readonly number[]> {
    const numbering = await this.open(mailbox);
    if (numbering === undefined) return [];
    const uids = number?.numbering === numbering
      ? [number.uid]
      : parseSearchedUids(linesOf(await this.ask(`UID SEARCH HEADER Message-ID ${quoteImapString(messageId, 'Message-ID')}`, `did not search "${mailbox}"`)));
    const found: number[] = [];
    for (const uid of uids) {
      const { chunks } = await this.ask(`UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (MESSAGE-ID DATE)])`, 'did not show the draft');
      const isIt = chunks.some(({ literalBytes }) => {
        const headers = literalBytes && parseHeaderBlock(literalBytes);
        return headers?.get('message-id') === messageId && Date.parse(headers.get('date') ?? '') === writtenAt;
      });
      if (isIt) found.push(uid);
    }
    return found;
  }

  /** Deletes a draft, unless it was changed or deleted there. */
  async remove(draft: DraftThere): Promise<void> {
    const refusal = 'did not delete the draft';
    for (const found of await this.find(draft)) {
      await this.open(draft.mailbox);
      let uid = found;
      const abilities = linesOf(await this.tell('CAPABILITY')).join(' ').toUpperCase().split(/\s+/);
      const trash = abilities.includes('X-GM-EXT-1') ? parseSpecialUseMailboxes(linesOf(await this.listed())).trash : undefined;
      if (trash !== undefined) {
        // Gmail keeps what is deleted in any other folder than its trash, as a mail under All Mail.
        const moved = await this.tell(`UID MOVE ${uid} ${quoteImapString(trash, 'mailbox')}`);
        const [, there] = /\[COPYUID \d+ \d+ (\d+)\]/i.exec(linesOf(moved).join('\n')) ?? [];
        if (moved.isOk && there === undefined) continue;
        if (there !== undefined) {
          await this.open(trash);
          uid = Number(there);
        }
      }
      await this.ask(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`, refusal);
      if (abilities.includes('UIDPLUS')) {
        await this.ask(`UID EXPUNGE ${uid}`, refusal);
        continue;
      }
      // Without a number, everything goes that is marked as deleted. What another mail program has marked stays, and so does this.
      const marked = parseSearchedUids(linesOf(await this.ask('UID SEARCH DELETED', refusal)));
      if (marked.length === 1 && marked[0] === uid) await this.ask('EXPUNGE', refusal);
    }
  }
}

export async function withDrafts<T>(mailbox: ImapMailbox, work: (drafts: DraftsOnServer) => Promise<T>): Promise<T> {
  const session = await signIn(mailbox);
  try {
    return await work(new DraftsOnServer(session));
  } finally {
    session.end();
  }
}
