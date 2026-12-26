import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, PenLine, Reply } from 'lucide-react';
import {
  MAIL_SEARCH_PAUSE_MS,
  mailSenders,
  olderMailLines,
  openMail,
  otherSenderNotice,
  replyStart,
  senderOfAccount,
  type GoodVibesClient,
  type MailAccounts,
  type MailOnServer,
} from '@goodvibes/client-runtime';
import { MAIL_IS_INCOMPLETE } from '@goodvibes/contracts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { forgetUnsentMail, keepUnsentMail, unsentMail, type UnsentMail } from '../lib/unsent-mail.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { buttonOfRow, HIDDEN, useInPlaceOfList } from '../lib/use-in-place-of-list.ts';
import { useListPlace } from '../lib/use-list-place.ts';
import { usePagedList, useStableCallback } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { MailAttachments, MailContent, type MailAttachment } from './MailAttachments.tsx';
import { MailForm } from './MailForm.tsx';
import { MailSetup, type MailExpectation } from './MailSetup.tsx';
import { OlderMail } from './OlderMail.tsx';

type MailFolder = 'inbox' | 'sent' | 'drafts' | 'archive';

const MAIL_FOLDERS: ReadonlyArray<{ readonly id: MailFolder; readonly name: string; readonly whenEmpty: string }> = [
  { id: 'inbox', name: 'Inbox', whenEmpty: 'No received mail yet.' },
  { id: 'sent', name: 'Sent', whenEmpty: 'No sent mail yet.' },
  { id: 'drafts', name: 'Drafts', whenEmpty: 'No drafts.' },
  { id: 'archive', name: 'Archived', whenEmpty: 'No archived mail.' },
];

/** How much of each mail the list shows; the whole text comes with opening it. */
const MAIL_PREVIEW_CHARS = 180;
interface Mail {
  readonly id: string;
  readonly folder: MailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly accountId?: string | undefined;
  readonly receivedAt: number;
  readonly attachments?: readonly MailAttachment[] | undefined;
  readonly isIncomplete?: boolean | undefined;
}

const NO_MAILS: readonly Mail[] = [];

/** What stands in the place of the list. */
type Opened =
  | { readonly kind: 'mail'; readonly mail: Mail; readonly isLoading: boolean }
  | { readonly kind: 'new' };

/** What is typed into a new mail is kept under this name, and an answer under the id of its mail. */
const NEW_MAIL = 'new';

const keptAs = (opened: Opened): string => (opened.kind === 'mail' ? opened.mail.id : NEW_MAIL);

const mailTime = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** Drawn again only when the mails change, not at every key pressed in a field beside them. */
const MailRows = memo(function MailRows({ mails, client, onOpen, onNotify }: {
  readonly mails: readonly Mail[];
  readonly client: GoodVibesClient | null;
  readonly onOpen: (mail: Mail) => void;
  readonly onNotify: Notify;
}) {
  return mails.map((mail) => {
    const isOwn = mail.folder === 'sent' || mail.folder === 'drafts';
    return (
      <div key={mail.id} className="gv-card" data-row={mail.id}>
        <div className="gv-row-between">
          <strong style={{ minWidth: 0 }}>{mail.subject || '(no subject)'}</strong>
          <button type="button" className="gv-btn" aria-label={`Read ${mail.subject || 'mail without a subject'}`} onClick={() => onOpen(mail)}>Read</button>
        </div>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          {isOwn ? `To: ${mail.toAddr}` : `From: ${mail.fromAddr}`} · {mailTime(mail.receivedAt)}
        </div>
        <div>{mail.body}</div>
        <MailAttachments client={client} attachments={mail.attachments} onNotify={onNotify} />
      </div>
    );
  });
});

function OpenedMail({ mail, isLoading, client, onNotify }: {
  readonly mail: Mail;
  readonly isLoading: boolean;
  readonly client: GoodVibesClient | null;
  readonly onNotify: Notify;
}) {
  return (
    <article className="gv-dest-stack" aria-label={mail.subject || 'Mail without a subject'}>
      <strong style={{ overflowWrap: 'anywhere' }}>{mail.subject || '(no subject)'}</strong>
      <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
        From: {mail.fromAddr}{mail.toAddr ? ` · To: ${mail.toAddr}` : ''}
        {mail.replyTo ? ` · Reply to: ${mail.replyTo}` : ''} · {mailTime(mail.receivedAt)}
      </div>
      {mail.isIncomplete && <div className="gv-muted">{MAIL_IS_INCOMPLETE}</div>}
      {isLoading
        ? <div className="gv-muted">Loading…</div>
        : <MailContent client={client} body={mail.body} attachments={mail.attachments} onNotify={onNotify} />}
    </article>
  );
}

/** Mail: the list of a folder, and in its place an opened mail with the answer to it, or a new mail. */
export function MailPage(props: {
  readonly client: GoodVibesClient | null;
  readonly hostId: string;
  readonly isConnected: boolean;
  /** Counts up whenever mails came in, were changed or went. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
  /** The part of the service that this page needs is turned off. */
  readonly onModuleOff: () => void;
}) {
  const { client, hostId, isConnected, onNotify } = props;
  const [folder, setFolder] = useState<MailFolder>('inbox');
  /** The folder that `mails` are from; missing until the first is read. */
  const [readFolder, setReadFolder] = useState<MailFolder>();
  const [listError, setListError] = useState<string>();
  const [setup, setSetup] = useState<{ readonly accounts: MailAccounts; readonly expectations: readonly MailExpectation[] }>({
    accounts: { accounts: [] },
    expectations: [],
  });
  const [opened, setOpened] = useState<Opened>();
  const [written, setWritten] = useState<UnsentMail>();
  /** Counts the times the form of what is open was asked for, which each time puts the cursor into it. */
  const [asked, setAsked] = useState(0);
  const [sending, setSending] = useState<string>();
  const [isSyncing, setIsSyncing] = useState(false);
  /** The list for which older mails are on their way from the mail server, and the last one they were asked for. */
  const [askingFor, setAskingFor] = useState<string>();
  const askedFor = useRef<string>(undefined);
  const [askFailed, setAskFailed] = useState<{ readonly listed: string; readonly error: string }>();
  const folderRef = useRef(folder);
  const reading = useRef(0);
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    folderRef.current = 'inbox';
    setFolder('inbox');
    setReadFolder(undefined);
    setListError(undefined);
    setSetup({ accounts: { accounts: [] }, expectations: [] });
    back();
    setSending(undefined);
    setIsSyncing(false);
    setAskingFor(undefined);
    setAskFailed(undefined);
  });
  const listFailed = (err: unknown): void => {
    if (isRpcNotFound(err)) {
      props.onModuleOff();
      return;
    }
    setListError(errMsg(err));
    tellError(err);
  };
  const mails = usePagedList<Mail, readonly MailOnServer[]>(client, async (c, page) => {
    const { messages, total, missing } = await c.call<{ messages: Mail[]; total: number; missing: readonly MailOnServer[] }>(
      'email.list',
      { folder: folderRef.current, previewChars: MAIL_PREVIEW_CHARS, ...page },
    );
    return { items: messages, total, about: missing };
  }, listFailed);
  const isRead = readFolder === folder;
  const rows = isRead ? mails.items : NO_MAILS;
  const listed = `${folder} ${mails.shownQuery}`;
  const listRef = useListPlace(listed, rows);
  /** The rows, and between them where mails are missing that are still on their mail server. */
  const failed = askFailed?.listed === listed ? askFailed.error : undefined;
  const parts = useMemo(() => {
    const lines = isRead ? olderMailLines({ mails: rows, total: mails.total, missing: mails.about ?? [], isSearch: mails.shownQuery !== '', failed }) : [];
    const places = [...new Set(lines.map(({ index }) => index))].sort((a, b) => a - b);
    return [...places, rows.length].map((end, i) => ({
      mails: rows.slice(places[i - 1] ?? 0, end),
      lines: i < places.length ? lines.filter(({ index }) => index === end) : [],
    }));
  }, [isRead, rows, mails.total, mails.about, mails.shownQuery, failed]);
  const newMailRef = useRef<HTMLButtonElement | null>(null);
  const { columnRef, backRef, comeFrom } = useInPlaceOfList(
    opened && keptAs(opened),
    (id) => (id === NEW_MAIL ? newMailRef.current : buttonOfRow(listRef.current, id)),
  );

  const open = (next: Opened): void => {
    reading.current += 1;
    comeFrom(keptAs(next));
    setOpened(next);
    setAsked(0);
  };
  function back(): void {
    reading.current += 1;
    setOpened(undefined);
    setWritten(undefined);
  }

  const loadMails = async (read = mails.reload): Promise<void> => {
    const wanted = folderRef.current;
    await run(
      () => read().then((isShown) => ({ isShown }), (error: unknown) => ({ error })),
      (answer) => {
        if (folderRef.current !== wanted) return;
        if ('error' in answer) {
          setFolder(wanted);
          listFailed(answer.error);
        } else if (answer.isShown) {
          setFolder(wanted);
          setReadFolder(wanted);
          setListError(undefined);
          setAskFailed(undefined);
        }
      },
    );
  };
  const loadSetup = async (): Promise<void> => {
    await run((c) => Promise.all([
      c.call<MailAccounts>('email.accounts.list', {}).catch(() => ({ accounts: [] })),
      c.call<{ expectations: MailExpectation[] }>('email.expectations.list', {}).catch(() => ({ expectations: [] })),
    ]), ([accounts, { expectations }]) => setSetup({ accounts, expectations }));
  };

  useEffect(() => {
    if (isConnected) void loadMails();
  }, [client, isConnected, props.changes]);
  useEffect(() => {
    if (isConnected) void loadSetup();
  }, [client, isConnected]);

  const senders = mailSenders(setup.accounts);
  const answering = opened?.kind === 'mail' && opened.mail.folder !== 'drafts' ? opened.mail : undefined;
  const usualSender = (answering && senderOfAccount(senders, answering.accountId)) ?? senders[0];

  const write = (mail: UnsentMail): void => {
    setWritten(mail);
    setAsked((n) => n + 1);
  };
  const showMail = async (mail: Mail): Promise<void> => {
    open({ kind: 'mail', mail, isLoading: true });
    setWritten(unsentMail(hostId, mail.id));
    const gen = reading.current;
    let isHere = false;
    await run((c) => openMail<Mail>(c, mail.id, (whole) => {
      isHere = true;
      if (gen === reading.current) setOpened({ kind: 'mail', mail: whole, isLoading: false });
    }));
    if (!isHere && gen === reading.current) back();
  };
  const openListed = useStableCallback((mail: Mail) => void showMail(mail));
  const newMail = (): void => {
    open({ kind: 'new' });
    write(unsentMail(hostId, NEW_MAIL) ?? { to: '', subject: '', body: '' });
  };
  /** Sent or discarded: the text goes, and the form if it still shows it. */
  const drop = (id: string): void => {
    forgetUnsentMail(hostId, id);
    if (!opened || keptAs(opened) !== id) return;
    setWritten(undefined);
    if (opened.kind === 'new') setOpened(undefined);
  };
  const dropLatest = useRef(drop);
  dropLatest.current = drop;
  const send = async (id: string, mail: UnsentMail): Promise<void> => {
    if (sending !== undefined) return;
    const from = senders.find((one) => one.id === mail.from) ?? usualSender;
    setSending(id);
    await run((c) => c.call('email.send', {
      to: mail.to.trim(),
      subject: mail.subject.trim(),
      body: mail.body,
      ...(from?.id ? { accountId: from.id } : {}),
      ...(mail.answers ? { repliesTo: mail.answers.id } : {}),
    }, { timeoutMs: 0 }), async () => {
      dropLatest.current(id);
      onNotify('Sent email', 'success');
      await loadMails();
    });
    setSending(undefined);
  };
  const sync = async (): Promise<void> => {
    setIsSyncing(true);
    await run((c) => c.call<{ synced: number; mailboxes: number; failed: ReadonlyArray<{ mailbox: string; error: string }>; goesOn: boolean }>(
      'email.sync',
      { limit: 15 },
      { timeoutMs: 0 },
    ), async ({ synced, mailboxes, failed, goesOn }) => {
      await loadMails();
      if (mailboxes === 0) {
        onNotify('No email account is connected. Connect one on this page.', 'info');
        return;
      }
      const news = goesOn ? `Fetched ${synced} new mail${synced === 1 ? '' : 's'}, and more are on their way`
        : synced === 0 ? 'No new mail' : `Fetched ${synced} new mail${synced === 1 ? '' : 's'}`;
      if (failed.length === 0) onNotify(news, 'success');
      else onNotify(`${news}. ${failed.map((f) => `Could not fetch mail for ${f.mailbox}: ${f.error}`).join('; ')}`, 'error');
    });
    setIsSyncing(false);
  };

  const firstMissing = useRef(0);
  firstMissing.current = parts[0]!.mails.length;
  const askForOlder = async (retry: boolean): Promise<void> => {
    if (askingFor === listed) return;
    setAskingFor(listed);
    askedFor.current = listed;
    await run(
      (c) => c.call('email.older', { folder, query: mails.shownQuery, retry }, { timeoutMs: 0 }).then(() => undefined, errMsg),
      async (error) => {
        setAskFailed(error === undefined ? undefined : { listed, error });
        if (error === undefined && folderRef.current === folder) await mails.reloadFrom(firstMissing.current);
      },
    );
    setAskingFor((now) => (now === listed ? undefined : now));
  };

  const shownFolder = MAIL_FOLDERS.find((f) => f.id === folder)!;
  const isMissingSome = parts.some(({ lines }) => lines.length > 0);

  return (
    <div className="gv-dest-grid">
      <div ref={columnRef} className="gv-card">
        {opened && (
          <>
            <div className="gv-row-between">
              <button ref={backRef} type="button" className="gv-btn" onClick={back}><ArrowLeft size={13} /> Back</button>
              {answering && (
                <button
                  type="button"
                  className="gv-btn"
                  onClick={() => write(written ?? { ...replyStart(answering), body: '', answers: { id: answering.id, subject: answering.subject } })}
                >
                  <Reply size={13} /> Reply
                </button>
              )}
            </div>
            {opened.kind === 'mail' && <OpenedMail {...opened} key={opened.mail.id} client={client} onNotify={onNotify} />}
            {written && (
              <MailForm
                key={keptAs(opened)}
                mail={written}
                asked={asked}
                senders={senders}
                usualSender={usualSender}
                notice={answering && written.from === undefined ? otherSenderNotice(senders, answering) : undefined}
                isSending={sending === keptAs(opened)}
                canSend={sending === undefined}
                onChange={(mail) => {
                  setWritten(mail);
                  keepUnsentMail(hostId, keptAs(opened), mail);
                }}
                onSend={() => void send(keptAs(opened), written)}
                onDiscard={() => drop(keptAs(opened))}
              />
            )}
          </>
        )}
        <div style={opened && HIDDEN}>
          <div className="gv-dest-stack">
            <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
              <div className="gv-row-wrap">
                {MAIL_FOLDERS.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`gv-btn ${folder === f.id ? 'gv-btn-accent' : ''}`}
                    aria-pressed={folder === f.id}
                    onClick={() => {
                      folderRef.current = f.id;
                      void loadMails(() => mails.search(mails.query));
                    }}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
              <div className="gv-row-wrap">
                <button type="button" className="gv-btn" disabled={isSyncing} onClick={() => void sync()}>
                  {isSyncing ? 'Syncing…' : 'Sync Inbox'}
                </button>
                <button ref={newMailRef} type="button" className="gv-btn" onClick={newMail}><PenLine size={13} /> New Mail</button>
              </div>
            </div>
            <strong>{shownFolder.name}{isRead && ` (${mails.total}${mails.about?.length ? '+' : ''}${mails.shownQuery && ' found'})`}</strong>
            <input
              className="gv-input"
              placeholder="Search these mails"
              aria-label="Search these mails"
              value={mails.query}
              onChange={(e) => {
                setListError(undefined);
                mails.setQuery(e.target.value);
              }}
            />
            {rows.length === 0 && (listError !== undefined || !isMissingSome) && (
              <div className="gv-muted" role="status">
                {listError ?? (!isRead ? 'Loading…' : mails.shownQuery ? `No mail found for "${mails.shownQuery}".` : shownFolder.whenEmpty)}
              </div>
            )}
            <div ref={listRef} className="gv-long-list">
              {parts.map((part, i) => (
                <Fragment key={i}>
                  <MailRows mails={part.mails} client={client} onOpen={openListed} onNotify={onNotify} />
                  {part.lines.map((line) => (
                    <OlderMail
                      key={line.text}
                      line={line}
                      pauseMs={mails.shownQuery && askedFor.current !== listed ? MAIL_SEARCH_PAUSE_MS : 0}
                      isAsking={askingFor === listed}
                      shown={parts}
                      onAsk={() => void askForOlder(line.isProblem)}
                    />
                  ))}
                </Fragment>
              ))}
              <ListEnd shown={rows.length} hasMore={isRead && mails.hasMore} onMore={mails.loadMore} />
            </div>
          </div>
        </div>
      </div>
      <MailSetup accounts={setup.accounts.accounts} expectations={setup.expectations} run={run} onChanged={loadSetup} onNotify={onNotify} />
    </div>
  );
}
