import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, PenLine, Reply, Trash2 } from 'lucide-react';
import {
  deleteDraft,
  draftToWrite,
  filesOfMail,
  loadAwaitedMails,
  loadMailAccounts,
  MAIL_SEARCH_PAUSE_MS,
  mailSenders,
  olderMailLines,
  openMail,
  otherSenderNotice,
  replyStart,
  saveDraft,
  senderOfAccount,
  sendMail,
  type AwaitedMail,
  type GoodVibesClient,
  type MailAccounts,
  type MailOnServer,
  type MailSender,
  type UnsentMail,
} from '@goodvibes/client-runtime';
import { mailRemarks, sendingRemark, type MailState } from '@goodvibes/contracts';
import { clockFormat } from '@goodvibes/contracts/date-language';
import type { AskedFor } from '../lib/navigation-target.ts';
import { fileAtHand } from '../lib/picked-file.ts';
import { filesOfMails, mailInWork, useMailFiles } from '../lib/mail-files.ts';
import { placeBefore, useKeptPlace, usePlaceState } from '../lib/page-state.ts';
import { isRead as isKnown, useListReading, useModuleOff, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpRequiredError, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { unsentMail, unsentMailIds } from '../lib/mail-drafts.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { buttonOfRow, HIDDEN, useInPlaceOfList } from '../lib/use-list-overlay.ts';
import { useListPlace } from '../lib/use-list-place.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { LoadMore } from './LoadMore.tsx';
import { VirtualList } from './VirtualList.tsx';
import { MailAttachments, MailContent, type MailAttachment } from './MailAttachments.tsx';
import { MailForm, type MailBusy } from './MailForm.tsx';
import { MailSetup } from './MailSetup.tsx';
import { ServerMailLoader } from './ServerMailLoader.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

type MailFolder = 'inbox' | 'sent' | 'drafts' | 'archive';

const MAIL_FOLDERS: ReadonlyArray<{ readonly id: MailFolder; readonly name: string; readonly whenEmpty: string }> = [
  { id: 'inbox', name: 'Inbox', whenEmpty: 'No received mail yet.' },
  { id: 'sent', name: 'Sent', whenEmpty: 'No sent mail yet.' },
  { id: 'drafts', name: 'Drafts', whenEmpty: 'No drafts.' },
  { id: 'archive', name: 'Archived', whenEmpty: 'No archived mail.' },
];

/** How much of each mail the list shows; the whole text comes with opening it. */
const MAIL_PREVIEW_CHARS = 180;
interface Mail extends MailState {
  readonly id: string;
  readonly folder: MailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly accountId?: string | undefined;
  /** Of a draft that is an answer. */
  readonly inReplyTo?: string | undefined;
  readonly receivedAt: number;
  readonly attachments?: readonly MailAttachment[] | undefined;
}

const isOwn = ({ folder }: Mail): boolean => folder === 'sent' || folder === 'drafts';

const NO_MAILS: readonly Mail[] = [];

/** What stands in the place of the list. */
type Opened =
  | { readonly kind: 'mail'; readonly mail: Mail; readonly isLoading: boolean }
  | { readonly kind: 'new' };

/** What is typed into a new mail is kept under this name, and an answer under the id of its mail. */
const NEW_MAIL = 'new';

const keptAs = (opened: Opened): string => (opened.kind === 'mail' ? opened.mail.id : NEW_MAIL);

/** Made once, because that takes longer than drawing a row. */
const MAIL_TIME = clockFormat({ dateStyle: 'medium', timeStyle: 'short' });

/** So long that more than a few lines are needed for everyone a mail goes to. */
const isToMany = ({ toAddr }: Mail): boolean => toAddr.length > 400;

/** Who a mail is from and goes to, and when it came. Very many receivers scroll in a few lines, so that the mail stays in view. */
function MailHead({ mail, isInList }: { readonly mail: Mail; readonly isInList?: boolean }) {
  const isToShown = isInList ? isOwn(mail) : mail.toAddr !== '';
  const isScrolled = isToShown && isToMany(mail);
  return (
    <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
      {[
        ...(isInList && isOwn(mail) ? [] : [`From: ${mail.fromAddr}`]),
        ...(isToShown && !isScrolled ? [`To: ${mail.toAddr}`] : []),
        ...(mail.replyTo && !isInList ? [`Reply to: ${mail.replyTo}`] : []),
        MAIL_TIME.format(mail.receivedAt),
      ].join(' · ')}
      {isScrolled && <div className="gv-mail-receivers">To: {mail.toAddr}</div>}
    </div>
  );
}

interface MailRowActions {
  readonly client: GoodVibesClient | null;
  readonly onOpen: (mail: Mail) => void;
  readonly onNotify: Notify;
}

const MailRow = memo(function MailRow({ mail, client, onOpen, onNotify }: MailRowActions & { readonly mail: Mail }) {
  const remark = sendingRemark(mail);
  return (
    <div className="gv-card" data-row={mail.id}>
      <div className="gv-row-between">
        <strong style={{ minWidth: 0 }}>{mail.subject || '(no subject)'}</strong>
        <button type="button" className="gv-btn" aria-label={`Read ${mail.subject || 'mail without a subject'}`} onClick={() => onOpen(mail)}>Read</button>
      </div>
      <MailHead mail={mail} isInList />
      {remark && <div className="gv-muted">{remark}</div>}
      <div>{mail.body}</div>
      <MailAttachments client={client} attachments={mail.attachments} onNotify={onNotify} />
    </div>
  );
});

/** Gone through only when a mail changes, not at every key pressed in a field beside them, and then only that mail is drawn again. */
const MailRows = memo(function MailRows({ mails, ...actions }: MailRowActions & { readonly mails: readonly Mail[] }) {
  return <VirtualList rows={mails}>{(mail) => <MailRow mail={mail} {...actions} />}</VirtualList>;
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
      <MailHead mail={mail} />
      {mailRemarks(mail).map((remark) => <div key={remark} className="gv-muted">{remark}</div>)}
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
  /** The mail that another page leads to. It is opened. */
  readonly wanted?: AskedFor | undefined;
  readonly onNotify: Notify;
  /** The part of the service that this page needs is turned off. */
  readonly onModuleOff: () => void;
}) {
  const { client, hostId, isConnected, onNotify } = props;
  /** The folder that was chosen last. The one before it is shown until its mails are there. */
  const [chosen, setChosen] = usePlaceState<MailFolder>('mail.folder', 'inbox');
  const [setup, setSetup] = useState<{ readonly accounts: MailAccounts; readonly awaited: readonly AwaitedMail[] }>({
    accounts: { accounts: [] },
    awaited: [],
  });
  const [opened, setOpened] = useState<Opened>();
  const [written, setWritten] = useState<UnsentMail>();
  /** Counts the times the form of what is open was asked for, which each time puts the cursor into it. */
  const [asked, setAsked] = useState(0);
  /** The mail that is being sent or saved, by what it is kept as. */
  const [busy, setBusy] = useState<{ readonly id: string; readonly with: MailBusy }>();
  const [toDelete, setToDelete] = useState<Mail>();
  /** The drafts that are being deleted here, together with what was typed into them. */
  const beingDeleted = useRef(new Set<string>());
  /** What became of texts whose draft is gone. It stays until the person has read it. */
  const [saidOfTyped, setSaidOfTyped] = useState<readonly string[]>([]);
  const [isSyncing, setIsSyncing] = useState(false);
  /** The list for which older mails are on their way from the mail server, and the last one they were asked for. */
  const [askingFor, setAskingFor] = useState<string>();
  const askedFor = useRef<string>(undefined);
  const [askFailed, setAskFailed] = useState<{ readonly listed: string; readonly error: string }>();
  const chosenRef = useRef(chosen);
  /** Counts what was opened in the place of the list. */
  const visit = useRef(0);
  const { run } = useClientCalls(client, onNotify, () => {
    chosenRef.current = 'inbox';
    setChosen('inbox');
    setSetup({ accounts: { accounts: [] }, awaited: [] });
    back();
    setBusy(undefined);
    setToDelete(undefined);
    setSaidOfTyped([]);
    setIsSyncing(false);
    setAskingFor(undefined);
    setAskFailed(undefined);
  });
  const { list: mails, reading, load: loadMails } = useListReading<Mail, { readonly folder: MailFolder; readonly missing: readonly MailOnServer[] }>(
    client,
    isConnected,
    props.changes,
    async (call, page) => {
      const from = chosenRef.current;
      const { messages, total, missing } = await call('email.list', { folder: from, previewChars: MAIL_PREVIEW_CHARS, ...page }) as {
        messages: Mail[]; total: number; missing: readonly MailOnServer[];
      };
      if (page.offset === 0) setAskFailed(undefined);
      return { items: messages, total, about: { folder: from, missing } };
    },
  );
  useModuleOff(reading, props.onModuleOff);
  const folder = mails.about === undefined || reading?.problem !== undefined || reading?.waits ? chosen : mails.about.folder;
  const isRead = mails.about?.folder === folder;
  const missing = isRead ? mails.about?.missing : undefined;
  const rows = isRead ? mails.items : NO_MAILS;
  const listed = `${folder} ${mails.shownQuery}`;
  const listRef = useListPlace(listed, rows);
  /** The rows, and between them where mails are missing that are still on their mail server. */
  const failed = askFailed?.listed === listed ? askFailed.error : undefined;
  const parts = useMemo(() => {
    const lines = isRead ? olderMailLines({ mails: rows, total: mails.total, missing: missing ?? [], isSearch: mails.shownQuery !== '', failed }) : [];
    const places = [...new Set(lines.map(({ index }) => index))].sort((a, b) => a - b);
    return [...places, rows.length].map((end, i) => ({
      mails: rows.slice(places[i - 1] ?? 0, end),
      lines: i < places.length ? lines.filter(({ index }) => index === end) : [],
    }));
  }, [isRead, rows, mails.total, missing, mails.shownQuery, failed]);
  const newMailRef = useRef<HTMLButtonElement | null>(null);
  const { columnRef, backRef, comeFrom } = useInPlaceOfList(
    opened && keptAs(opened),
    (id) => (id === NEW_MAIL ? newMailRef.current : buttonOfRow(listRef.current, id)),
  );

  const open = (next: Opened): void => {
    visit.current += 1;
    comeFrom(keptAs(next));
    setOpened(next);
    setAsked(0);
  };
  function back(): void {
    visit.current += 1;
    setOpened(undefined);
    setWritten(undefined);
  }

  const { readings: { setup: setupReading }, load } = useReadings(client);
  const loadSetup = (why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => load('setup', async (from, isNewest) => {
    const [accounts, awaited] = await Promise.all([loadMailAccounts(from), loadAwaitedMails(from)]);
    if (!isNewest()) return false;
    setSetup({ accounts, awaited });
    return true;
  }, why);
  useReadingByItself(client, isConnected, props.changes, (why) => void loadSetup(why));

  const senders = mailSenders(setup.accounts);
  const answering = opened?.kind === 'mail' && opened.mail.folder !== 'drafts' ? opened.mail : undefined;
  const draft = opened?.kind === 'mail' && opened.mail.folder === 'drafts' && !opened.isLoading ? opened.mail : undefined;
  const usualSender = (answering && senderOfAccount(senders, answering.accountId)) ?? senders[0];
  const senderOf = (mail: UnsentMail): MailSender | undefined => senders.find(({ id }) => id === mail.from) ?? usualSender;
  const inWork = mailInWork(hostId, opened ? keptAs(opened) : '');
  const filesNow = useMailFiles(inWork);
  // A file that has arrived is in the mail as it is kept.
  useLayoutEffect(() => setWritten((now) => now && (inWork.read() ?? now)), [filesNow]);

  const write = (mail: UnsentMail): void => {
    setWritten(mail);
    setAsked((n) => n + 1);
  };
  const change = (mail: UnsentMail): void => {
    setWritten(mail);
    inWork.keep(mail);
  };
  const showMail = async (mail: Mail): Promise<void> => {
    open({ kind: 'mail', mail, isLoading: true });
    setWritten(unsentMail(hostId, mail.id));
    const gen = visit.current;
    let isHere = false;
    await run((c) => openMail<Mail>(c, mail.id, (whole) => {
      isHere = true;
      if (gen === visit.current) setOpened({ kind: 'mail', mail: whole, isLoading: false });
    }));
    if (!isHere && gen === visit.current) back();
  };
  const openListed = useStableCallback((mail: Mail) => void showMail(mail));
  const { wanted } = props;
  const taken = useRef<AskedFor>(undefined);
  useEffect(() => {
    if (!wanted?.id || !isConnected || taken.current === wanted) return;
    taken.current = wanted;
    const gen = visit.current;
    // Its list may not be here yet, or not have it on what is shown of it
    void run((c) => c.call<Mail>('email.read', { id: wanted.id }), async (mail) => {
      if (gen === visit.current) await showMail(mail);
    });
  }, [wanted, isConnected]);
  /** What became of an own mail shows by itself while it stands open. */
  const readOpenedAgain = async (): Promise<void> => {
    if (!client || opened?.kind !== 'mail' || opened.isLoading || !isOwn(opened.mail)) return;
    const gen = visit.current;
    // One that is not here any more stays open until it is left
    const mail = await unwrapStepUpRawClient(client).call<Mail>('email.read', { id: opened.mail.id }).catch(() => undefined);
    if (mail && gen === visit.current) setOpened({ kind: 'mail', mail, isLoading: false });
  };
  useReadingByItself(client, isConnected, props.changes, () => void readOpenedAgain());
  /** What was typed into a draft and left there isn't lost when that draft is sent or deleted elsewhere. */
  const keepTyped = async ({ isChanged }: WhyRead): Promise<void> => {
    if (!client) return;
    const openId = opened && keptAs(opened);
    // At a change only what this page has: another tab may just be typing the rest
    const ids = unsentMailIds(hostId, isChanged !== true).filter((id) => ![NEW_MAIL, openId, busy?.id].includes(id) && !beingDeleted.current.has(id));
    await filesOfMails.keepTyped(unwrapStepUpRawClient(client), ids.map((id) => mailInWork(hostId, id)), (text) => setSaidOfTyped((said) => [...said, text]));
  };
  useReadingByItself(client, isConnected, props.changes, (why) => void keepTyped(why), opened && keptAs(opened));
  const newMail = (): void => {
    open({ kind: 'new' });
    write(unsentMail(hostId, NEW_MAIL) ?? { to: '', subject: '', body: '' });
  };
  // Without the text, which is read again
  useKeptPlace('mail.opened', () => (opened?.kind === 'mail' ? { ...opened.mail, body: '' } : opened && NEW_MAIL));
  useEffect(() => {
    const before = placeBefore<Mail | typeof NEW_MAIL>('mail.opened');
    if (!isConnected || !before || opened) return;
    if (before === NEW_MAIL) newMail();
    else void showMail(before);
  }, [isConnected]);
  /**
   * Sent, kept as a draft or discarded: the text goes, and the form if it still shows it. A draft that is not among
   * the drafts any more, or has another text now, is closed with it.
   */
  const drop = useStableCallback((id: string, isDraftOver = false): void => {
    const over = mailInWork(hostId, id);
    filesOfMails.forget(over);
    over.forget();
    if (!opened || keptAs(opened) !== id) return;
    if (opened.kind === 'new' || (isDraftOver && opened.mail.folder === 'drafts')) back();
    else setWritten(undefined);
  });
  const hand = async (id: string, mail: UnsentMail, how: MailBusy): Promise<void> => {
    if (busy) return;
    const from = senderOf(mail);
    setBusy({ id, with: how });
    await run((c) => (how === 'send' ? sendMail(c, mail, from) : saveDraft(c, mail, from)), async ({ remark }) => {
      drop(id, true);
      onNotify(how === 'send' ? 'Sent email' : 'Saved in Drafts', 'success');
      void remark?.then((text) => {
        if (text) onNotify(text, 'info');
      });
      await loadMails();
    });
    setBusy(undefined);
  };
  const remove = async ({ id }: Mail): Promise<void> => {
    setToDelete(undefined);
    beingDeleted.current.add(id);
    await run(async (c) => {
      const remark = await deleteDraft(c, id);
      filesOfMails.discard(c, mailInWork(hostId, id));
      return remark;
    }, async (remark) => {
      drop(id, true);
      if (remark) onNotify(remark, 'info');
      await loadMails();
    });
    beingDeleted.current.delete(id);
  };
  const sync = async (): Promise<void> => {
    setIsSyncing(true);
    await run((c) => c.call<{ synced: number; mailboxes: number; failed: ReadonlyArray<{ mailbox: string; error: string }>; goesOn: boolean }>(
      'email.sync',
      { limit: 15 },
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
      // Nobody asked for the first try, so it does not ask for the passkey
      (c) => (retry ? c : unwrapStepUpRawClient(c)).call('email.older', { folder, query: mails.shownQuery, retry }, { isShown: true }).then(
        () => undefined,
        (err: unknown) => (isStepUpRequiredError(err) ? 'your passkey is needed for that' : errMsg(err)),
      ),
      async (error) => {
        setAskFailed(error === undefined ? undefined : { listed, error });
        if (error === undefined && chosenRef.current === folder) await mails.reloadFrom(firstMissing.current);
      },
    );
    setAskingFor((now) => (now === listed ? undefined : now));
  };

  const shownFolder = MAIL_FOLDERS.find((f) => f.id === folder)!;
  const isMissingSome = parts.some(({ lines }) => lines.length > 0);

  return (
    <div className="gv-dest-grid">
      <div ref={columnRef} className="gv-card">
        {saidOfTyped.length > 0 && (
          <div className="gv-banner-warn gv-row-between" role="status" style={{ gap: 8, marginBottom: 12 }}>
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{saidOfTyped.map((text, i) => <div key={i}>{text}</div>)}</div>
            <button type="button" className="gv-btn" onClick={() => setSaidOfTyped([])}>Done</button>
          </div>
        )}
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
              {draft && (
                <div className="gv-row-wrap">
                  <button type="button" className="gv-btn" onClick={() => write(written ?? draftToWrite(draft))}>
                    <PenLine size={13} /> Go On Writing
                  </button>
                  <button type="button" className="gv-btn" onClick={() => setToDelete(draft)}><Trash2 size={13} /> Delete Draft</button>
                </div>
              )}
            </div>
            {opened.kind === 'mail' && <OpenedMail {...opened} key={opened.mail.id} client={client} onNotify={onNotify} />}
            {/* What a draft has attached comes with the whole of it. */}
            {written && (draft || opened.kind === 'new' || answering) && (
              <MailForm
                key={keptAs(opened)}
                mail={written}
                asked={asked}
                senders={senders}
                usualSender={usualSender}
                notice={answering && written.from === undefined ? otherSenderNotice(senders, answering) : undefined}
                files={filesOfMail(written, draft)}
                filesNow={filesNow}
                busy={busy?.id === keptAs(opened) ? busy.with : undefined}
                canSend={busy === undefined}
                onChange={change}
                onAddFiles={(files, problems = []) => {
                  if (!client) return;
                  change(written);
                  void filesOfMails.add(client, inWork, senderOf(written)?.id || undefined, files.map(fileAtHand));
                  if (problems.length > 0) filesOfMails.tell(inWork, problems);
                }}
                onRemoveFile={(file) => {
                  if (!client) return;
                  change(written);
                  void filesOfMails.remove(client, inWork, file);
                }}
                onSend={() => void hand(keptAs(opened), written, 'send')}
                onSaveDraft={() => void hand(keptAs(opened), written, 'draft')}
                onDiscard={() => {
                  if (client) filesOfMails.discard(client, inWork);
                  drop(keptAs(opened));
                }}
              />
            )}
          </>
        )}
        <ConfirmDialog
          open={toDelete !== undefined}
          title="Delete Draft?"
          message={toDelete ? `Delete the draft "${toDelete.subject || '(no subject)'}"?` : ''}
          confirmLabel="Delete Draft"
          danger
          onCancel={() => setToDelete(undefined)}
          onConfirm={() => { if (toDelete) void remove(toDelete); }}
        />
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
                      chosenRef.current = f.id;
                      setChosen(f.id);
                      void loadMails(undefined, () => mails.search(mails.query));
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
            <strong>{shownFolder.name}{isRead && (mails.total > 0 || !missing?.length) && ` (${mails.total}${missing?.length ? '+' : ''}${mails.shownQuery && ' found'})`}</strong>
            <input
              className="gv-input"
              placeholder="Search these mails"
              aria-label="Search these mails"
              value={mails.query}
              onChange={(e) => mails.setQuery(e.target.value)}
            />
            <LoadStatusLine reading={reading} what="The mails" onLoad={() => void loadMails()} />
            {rows.length === 0 && isRead && isKnown(reading) && !isMissingSome && (
              <div className="gv-muted" role="status">
                {mails.shownQuery ? `No mail found for "${mails.shownQuery}".` : shownFolder.whenEmpty}
              </div>
            )}
            <div ref={listRef} className="gv-long-list">
              {parts.map((part, i) => (
                <Fragment key={i}>
                  <MailRows mails={part.mails} client={client} onOpen={openListed} onNotify={onNotify} />
                  {part.lines.map((line) => (
                    <ServerMailLoader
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
              <LoadMore shown={rows.length} hasMore={isRead && mails.hasMore} onMore={mails.loadMore} />
            </div>
          </div>
        </div>
      </div>
      <MailSetup key={hostId} {...setup} reading={setupReading} run={run} onChanged={() => loadSetup()} onNotify={onNotify} />
    </div>
  );
}
