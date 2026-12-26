import { useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  connectMailbox, EMPTY_MAIL_ACCOUNT, MAIL_PROVIDERS, mailAccountAgain, mailAccountProblem, type MailAccount, type MailAccountDraft, type MailAccounts,
} from '@goodvibes/client-runtime';
import type { Reading } from '../lib/readings.ts';
import type { Notify, RunCall } from '../lib/use-client-calls.ts';
import { ConnectedRow, toSecretOf } from './ConnectedRow.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { TokenFields } from './TokenFields.tsx';

export interface MailExpectation {
  readonly id: string;
  readonly label: string;
  readonly fromPattern?: string | undefined;
  readonly subjectPattern?: string | undefined;
  readonly expiresAt: number;
  readonly matchedEmailId?: string | undefined;
  readonly matchedAt?: number | undefined;
  readonly createdAt: number;
}

const PROVIDERS = Object.entries(MAIL_PROVIDERS) as ReadonlyArray<[MailAccount['provider'], string]>;

interface SetupProps {
  readonly run: RunCall;
  /** Reads again what these forms change. */
  readonly onChanged: () => Promise<void>;
  readonly onNotify: Notify;
}

function EmailAccounts({ accounts: { accounts, configuredSender }, run, onChanged, onNotify }: SetupProps & { readonly accounts: MailAccounts }) {
  const [draft, setDraft] = useState(EMPTY_MAIL_ACCOUNT);
  const formRef = useRef<HTMLDivElement>(null);
  const problem = mailAccountProblem(draft);
  const field = (part: Exclude<keyof MailAccountDraft, 'provider' | 'tokens'>, name: string, hint = name) => (
    <input
      className="gv-input"
      {...(part === 'password' ? { type: 'password', autoComplete: 'new-password' } : {})}
      placeholder={hint}
      aria-label={name}
      value={draft[part]}
      onChange={(e) => setDraft({ ...draft, [part]: e.target.value })}
    />
  );
  const connect = (): Promise<boolean> => run((c) => connectMailbox(c, draft), async () => {
    setDraft(EMPTY_MAIL_ACCOUNT);
    await onChanged();
    onNotify(`Connected ${draft.label.trim()}`, 'success');
  });
  return (
    <>
      <div className="gv-section-label">Connected Email Accounts ({accounts.length + (configuredSender ? 1 : 0)})</div>
      <div ref={formRef} style={{ display: 'contents' }}>
        {field('label', 'Name of the account', 'Name, such as Work')}
        <select
          className="gv-input"
          aria-label="Kind of mailbox"
          value={draft.provider}
          onChange={(e) => setDraft({ ...draft, provider: PROVIDERS.find(([id]) => id === e.target.value)?.[0] ?? draft.provider })}
        >
          {PROVIDERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        {field('address', 'Email address')}
        {draft.provider === 'imap-smtp' ? (
          <>
            <div className="gv-row">
              {field('imapHost', 'IMAP server', 'IMAP server, such as imap.example.com')}
              {field('smtpHost', 'SMTP server', 'SMTP server, to send mails')}
            </div>
            {field('password', 'Password', 'Password, or app password if your provider wants one')}
          </>
        ) : <TokenFields provider={draft.provider} tokens={draft.tokens} onChange={(tokens) => setDraft({ ...draft, tokens })} />}
      </div>
      {problem && draft.label.trim() && <div className="gv-muted" style={{ fontSize: 12 }} role="status">{problem}.</div>}
      <button type="button" className="gv-btn" disabled={problem !== undefined} onClick={() => void connect()}>Connect Email Account</button>
      {configuredSender && (
        <ConnectedRow
          name={configuredSender.address ?? 'Mailbox'}
          detail="set up in the settings"
          state={configuredSender.problem}
          isProblem
        />
      )}
      {accounts.map((acc) => (
        <ConnectedRow key={acc.id} name={acc.label} detail={`${acc.provider === 'imap-smtp' ? 'IMAP' : MAIL_PROVIDERS[acc.provider]} · ${acc.emailAddress}`} state={acc.problem} isProblem>
          <button
            type="button"
            className="gv-btn"
            aria-label={`Sign in again to ${acc.label}`}
            onClick={() => {
              setDraft(mailAccountAgain(acc));
              toSecretOf(formRef.current);
            }}
          >
            Sign In Again
          </button>
          <button
            type="button"
            className="gv-icon-btn"
            title="Remove"
            aria-label={`Remove email account ${acc.label}`}
            onClick={() => void run(
              (c) => c.call('email.accounts.remove', { id: acc.id }),
              async () => {
                await onChanged();
                onNotify(`Removed email account ${acc.label}`, 'info');
              },
            )}
          >
            <Trash2 size={12} />
          </button>
        </ConnectedRow>
      ))}
    </>
  );
}

function ReplyExpectations({ expectations, run, onChanged, onNotify }: SetupProps & { readonly expectations: readonly MailExpectation[] }) {
  const [label, setLabel] = useState('');
  const [fromPattern, setFromPattern] = useState('');
  const [subjectPattern, setSubjectPattern] = useState('');
  const [ttlHours, setTtlHours] = useState('72');
  const add = (): Promise<boolean> => {
    const hours = Number(ttlHours);
    return run(
      (c) => c.call('email.expectations.add', {
        label: label.trim(),
        ...(fromPattern.trim() ? { fromPattern: fromPattern.trim() } : {}),
        ...(subjectPattern.trim() ? { subjectPattern: subjectPattern.trim() } : {}),
        ...(Number.isFinite(hours) && hours > 0 ? { ttlMs: Math.round(hours * 3_600_000) } : {}),
      }),
      async () => {
        setLabel(''); setFromPattern(''); setSubjectPattern('');
        await onChanged();
        onNotify('Added email reply expectation', 'success');
      },
    );
  };
  return (
    <>
      <div className="gv-section-label" data-testid="email-expectations-panel">Reply Expectations ({expectations.length})</div>
      <input
        className="gv-input"
        aria-label="Email expectation label"
        placeholder="Expectation label (e.g. Acme Order Receipt)"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      />
      <div className="gv-row">
        <input
          className="gv-input"
          aria-label="Email expectation from pattern"
          placeholder="From pattern (e.g. acme.com)"
          value={fromPattern}
          onChange={(e) => setFromPattern(e.target.value)}
        />
        <input
          className="gv-input"
          aria-label="Email expectation subject pattern"
          placeholder="Subject pattern (e.g. confirmation)"
          value={subjectPattern}
          onChange={(e) => setSubjectPattern(e.target.value)}
        />
      </div>
      <div className="gv-row">
        <input
          className="gv-input"
          type="number"
          min={1}
          style={{ width: 110 }}
          aria-label="Email expectation TTL hours"
          placeholder="TTL hours"
          value={ttlHours}
          onChange={(e) => setTtlHours(e.target.value)}
        />
        <button
          type="button"
          className="gv-btn"
          disabled={!label.trim() || (!fromPattern.trim() && !subjectPattern.trim())}
          onClick={() => void add()}
        >
          Add Expectation
        </button>
      </div>
      {expectations.map((exp) => (
        <div key={exp.id} className="gv-row-between" style={{ fontSize: 12 }}>
          <span>
            <strong>{exp.label}</strong>
            {exp.fromPattern ? <span className="gv-muted"> · from: {exp.fromPattern}</span> : null}
            {exp.subjectPattern ? <span className="gv-muted"> · subject: {exp.subjectPattern}</span> : null}
          </span>
          <span className="gv-pill">{exp.matchedEmailId ? 'matched' : 'watching'}</span>
        </div>
      ))}
    </>
  );
}

/** The accounts mail comes from, and the replies the user waits for. */
export function MailSetup({ accounts, expectations, reading, ...setup }: SetupProps & {
  readonly accounts: MailAccounts;
  readonly expectations: readonly MailExpectation[];
  readonly reading: Reading | undefined;
}) {
  return (
    <div className="gv-card">
      <ReadingLine reading={reading} what="The email accounts" onLoad={() => void setup.onChanged()} />
      <EmailAccounts {...setup} accounts={accounts} />
      <ReplyExpectations {...setup} expectations={expectations} />
    </div>
  );
}
