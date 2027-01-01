import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  awaitedMailProblem, awaitedMailText, connectMailbox, EMPTY_MAIL_ACCOUNT, forgetAwaitedMail, howAwaitedMailStands, IMAP_SERVER_HELP, MAIL_PROVIDERS,
  mailAccountAgain, mailAccountProblem, mailUserHelp, NEW_AWAITED_MAIL, passwordHelp, REMOVING_MAILBOX, SMTP_SERVER_HELP, waitForMail,
  type AwaitedMail, type AwaitedMailDraft, type MailAccount, type MailAccountDraft, type MailAccounts,
} from '@goodvibes/client-runtime';
import { countOf, type Reading } from '../lib/use-readings.ts';
import { useTypedPlace } from '../lib/use-form-state.ts';
import type { Notify, RunCall } from '../lib/use-client-calls.ts';
import { ChangeButton, ConnectedAccountRow, toFormOf } from './ConnectedAccountRow.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { TokenFields } from './TokenFields.tsx';

const PROVIDERS = Object.entries(MAIL_PROVIDERS) as ReadonlyArray<[MailAccount['provider'], string]>;

interface SetupProps {
  readonly run: RunCall;
  /** Reads again what these forms change. */
  readonly onChanged: () => Promise<void>;
  readonly onNotify: Notify;
}

export function EmailAccounts({ accounts: { accounts, configuredSender }, run, onChanged, onNotify }: SetupProps & { readonly accounts: MailAccounts }) {
  const [draft, setDraft] = useTypedPlace('typed.mail.account', EMPTY_MAIL_ACCOUNT, ({ provider }) => ({ ...EMPTY_MAIL_ACCOUNT, provider }));
  const [toRemove, setToRemove] = useState<MailAccount>();
  const formRef = useRef<HTMLDivElement>(null);
  const problem = mailAccountProblem(draft, accounts);
  /** It is one that is connected already. */
  const isChange = draft.id !== undefined;
  const field = (part: Exclude<keyof MailAccountDraft, 'id' | 'provider' | 'tokens'>, name: string, example?: string, help?: string) => (
    <Field label={name} help={help}>
      <input
        {...(part === 'label' ? {} : AS_TYPED)}
        className="gv-input"
        {...(part === 'password' ? { type: 'password', autoComplete: 'new-password' } : {})}
        placeholder={example}
        value={draft[part]}
        onChange={(e) => setDraft({ ...draft, [part]: e.target.value })}
      />
    </Field>
  );
  const connect = (): Promise<boolean> => run((c) => connectMailbox(c, draft), async () => {
    setDraft((now) => (now === draft ? EMPTY_MAIL_ACCOUNT : now));
    await onChanged();
    onNotify(`${isChange ? 'Saved' : 'Connected'} ${draft.label.trim()}`, 'success');
  });
  return (
    <>
      <div className="gv-section-label">Connected Email Accounts{countOf(accounts.length + (configuredSender ? 1 : 0))}</div>
      <div ref={formRef} style={{ display: 'contents' }}>
        {isChange ? <strong style={{ fontSize: 12 }}>{draft.label}, {draft.address}</strong> : (
          <>
            {field('label', 'Name of the account', 'Such as Work')}
            <Field label="Kind of mailbox">
              <select
                className="gv-input"
                value={draft.provider}
                onChange={(e) => setDraft({ ...draft, provider: PROVIDERS.find(([id]) => id === e.target.value)?.[0] ?? draft.provider })}
              >
                {PROVIDERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </Field>
            {field('address', 'Email address', 'me@example.com')}
          </>
        )}
        {draft.provider === 'imap-smtp' ? (
          <>
            {field('imapHost', 'IMAP server', 'imap.example.com', IMAP_SERVER_HELP)}
            {field('smtpHost', 'SMTP server, to send mails', 'smtp.example.com', SMTP_SERVER_HELP)}
            {field('user', 'User name', undefined, mailUserHelp(isChange))}
            {field('password', 'Password or app password', undefined, passwordHelp(isChange))}
          </>
        ) : <TokenFields provider={draft.provider} tokens={draft.tokens} onChange={(tokens) => setDraft({ ...draft, tokens })} />}
      </div>
      {problem && draft.label.trim() && <div className="gv-muted" style={{ fontSize: 12 }} role="status">{problem}.</div>}
      <button type="button" className="gv-btn" disabled={problem !== undefined} onClick={() => void connect()}>{isChange ? 'Save' : 'Connect Email Account'}</button>
      {isChange && <button type="button" className="gv-btn" onClick={() => setDraft(EMPTY_MAIL_ACCOUNT)}>Cancel</button>}
      {configuredSender && (
        <ConnectedAccountRow
          name={configuredSender.address ?? 'Mailbox'}
          detail="set up in the settings"
          state={configuredSender.problem}
          isProblem
        />
      )}
      {accounts.map((acc) => (
        <ConnectedAccountRow key={acc.id} name={acc.label} detail={`${acc.provider === 'imap-smtp' ? 'IMAP' : MAIL_PROVIDERS[acc.provider]} · ${acc.emailAddress}`} state={acc.problem} isProblem>
          <ChangeButton
            name={acc.label}
            hasServer={acc.provider === 'imap-smtp'}
            onClick={() => {
              setDraft(mailAccountAgain(acc));
              toFormOf(formRef.current, acc.provider !== 'imap-smtp');
            }}
          />
          <button
            type="button"
            className="gv-icon-btn"
            title="Remove"
            aria-label={`Remove email account ${acc.label}`}
            onClick={() => setToRemove(acc)}
          >
            <Trash2 size={12} />
          </button>
        </ConnectedAccountRow>
      ))}
      <ConfirmDialog
        open={toRemove !== undefined}
        title={`Remove "${toRemove?.label ?? ''}"?`}
        message={REMOVING_MAILBOX}
        confirmLabel="Remove"
        danger
        onCancel={() => setToRemove(undefined)}
        onConfirm={() => {
          if (!toRemove) return;
          setToRemove(undefined);
          void run((c) => c.call('email.accounts.remove', { id: toRemove.id }), async () => {
            setDraft((now) => (now.id === toRemove.id ? EMPTY_MAIL_ACCOUNT : now));
            await onChanged();
            onNotify(`Removed email account ${toRemove.label}`, 'info');
          });
        }}
      />
    </>
  );
}

function MailsYouWaitFor({ awaited, run, onChanged, onNotify }: SetupProps & { readonly awaited: readonly AwaitedMail[] }) {
  const [draft, setDraft] = useState(NEW_AWAITED_MAIL);
  const fill = (part: Partial<AwaitedMailDraft>): void => setDraft((before) => ({ ...before, ...part }));
  const problem = awaitedMailProblem(draft);
  const add = (): Promise<boolean> => run((c) => waitForMail(c, draft), async () => {
    setDraft((now) => (now === draft ? { ...NEW_AWAITED_MAIL, hours: draft.hours } : now));
    await onChanged();
    onNotify('GoodVibes waits for this mail now', 'success');
  });
  return (
    <>
      <div className="gv-section-label" data-testid="email-expectations-panel">Mail You Wait For</div>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        When it arrives, it says so here, and your devices with notifications switched on are told.
      </div>
      <input
        className="gv-input"
        aria-label="Name of the mail you wait for"
        placeholder="Name, such as Lamp receipt"
        value={draft.label}
        onChange={(e) => fill({ label: e.target.value })}
      />
      <div className="gv-row-wrap">
        <input
          {...AS_TYPED}
          className="gv-input"
          style={{ flex: '1 1 250px', minWidth: 0 }}
          aria-label="Its sender"
          placeholder="Sender, such as example.com"
          value={draft.sender}
          onChange={(e) => fill({ sender: e.target.value })}
        />
        <input
          className="gv-input"
          style={{ flex: '1 1 160px', minWidth: 0 }}
          aria-label="Words in its subject"
          placeholder="Words in the subject"
          value={draft.subject}
          onChange={(e) => fill({ subject: e.target.value })}
        />
      </div>
      <div className="gv-row-wrap">
        <label className="gv-row" style={{ fontSize: 12 }}>
          Wait at most
          <input
            className="gv-input"
            type="number"
            min={1}
            style={{ width: 80 }}
            aria-label="Hours to wait for it"
            value={draft.hours}
            onChange={(e) => fill({ hours: e.target.value })}
          />
          hours
        </label>
        <button type="button" className="gv-btn" disabled={problem !== undefined} onClick={() => void add()}>
          Wait for It
        </button>
      </div>
      {problem && draft.label.trim() && <div className="gv-muted" style={{ fontSize: 12 }} role="status">{problem}.</div>}
      {awaited.map((mail) => {
        const { hasArrived, text } = howAwaitedMailStands(mail);
        return (
          <ConnectedAccountRow key={mail.id} name={mail.label} detail={awaitedMailText(mail)}>
            <span className={`gv-pill${hasArrived ? ' gv-pill-ok' : ''}`}>{text}</span>
            <button
              type="button"
              className="gv-icon-btn"
              title="Remove"
              aria-label={`Remove ${mail.label} from the mail you wait for`}
              onClick={() => void run((c) => forgetAwaitedMail(c, mail.id), onChanged)}
            >
              <Trash2 size={12} />
            </button>
          </ConnectedAccountRow>
        );
      })}
    </>
  );
}

/** The accounts mail comes from, and the replies the user waits for. */
export function MailSetup({ accounts, awaited, reading, ...setup }: SetupProps & {
  readonly accounts: MailAccounts;
  readonly awaited: readonly AwaitedMail[];
  readonly reading: Reading | undefined;
}) {
  return (
    <div className="gv-card">
      <LoadStatusLine reading={reading} what="The email accounts" onLoad={() => void setup.onChanged()} />
      <EmailAccounts {...setup} accounts={accounts} />
      <MailsYouWaitFor {...setup} awaited={awaited} />
    </div>
  );
}
