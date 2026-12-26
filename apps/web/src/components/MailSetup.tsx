import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { MailAccounts } from '@goodvibes/client-runtime';
import type { Notify, RunCall } from '../lib/use-client-calls.ts';

export type MailAccount = MailAccounts['accounts'][number];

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

type MailProvider = 'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth';

const PROVIDER_NAMES: Readonly<Record<MailProvider, string>> = {
  'imap-smtp': 'IMAP / SMTP',
  'gmail-oauth': 'Gmail (OAuth)',
  'msgraph-oauth': 'Microsoft Graph (OAuth)',
};

interface SetupProps {
  readonly run: RunCall;
  /** Reads again what these forms change. */
  readonly onChanged: () => Promise<void>;
  readonly onNotify: Notify;
}

function EmailAccounts({ accounts, run, onChanged, onNotify }: SetupProps & { readonly accounts: readonly MailAccount[] }) {
  const [label, setLabel] = useState('');
  const [provider, setProvider] = useState<MailProvider>('imap-smtp');
  const [address, setAddress] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [smtpHost, setSmtpHost] = useState('');
  const [secret, setSecret] = useState('');
  const isImap = provider === 'imap-smtp';
  const connect = (): Promise<boolean> => run(
    (c) => c.call('email.accounts.register', {
      label: label.trim(),
      provider,
      emailAddress: address.trim(),
      ...(imapHost.trim() ? { imapHost: imapHost.trim() } : {}),
      ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
      ...(secret.trim()
        ? { credentials: isImap ? { username: address.trim(), password: secret.trim() } : { accessToken: secret.trim() } }
        : {}),
    }),
    async () => {
      setLabel(''); setAddress(''); setImapHost(''); setSmtpHost(''); setSecret('');
      await onChanged();
      onNotify('Registered email account', 'success');
    },
  );
  return (
    <>
      <div className="gv-section-label">Connected Email Accounts ({accounts.length})</div>
      <input className="gv-input" placeholder="Account label (Personal Mail)" value={label} onChange={(e) => setLabel(e.target.value)} />
      <select className="gv-input" value={provider} onChange={(e) => setProvider(e.target.value as MailProvider)}>
        {Object.entries(PROVIDER_NAMES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <input className="gv-input" placeholder="Email address" value={address} onChange={(e) => setAddress(e.target.value)} />
      {isImap && (
        <div className="gv-row">
          <input className="gv-input" placeholder="IMAP host" value={imapHost} onChange={(e) => setImapHost(e.target.value)} />
          <input className="gv-input" placeholder="SMTP host" value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} />
        </div>
      )}
      <input
        className="gv-input"
        type="password"
        placeholder={isImap ? 'App password (optional)' : 'OAuth access token (optional)'}
        value={secret}
        onChange={(e) => setSecret(e.target.value)}
      />
      <button type="button" className="gv-btn" disabled={!label.trim() || !address.trim()} onClick={() => void connect()}>
        Connect Email Account
      </button>
      {accounts.map((acc) => (
        <div key={acc.id} className="gv-row-between" style={{ fontSize: 12 }}>
          <span>{acc.label} ({acc.provider}) · {acc.emailAddress}</span>
          <button
            type="button"
            className="gv-icon-btn"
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
        </div>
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
export function MailSetup({ accounts, expectations, ...setup }: SetupProps & {
  readonly accounts: readonly MailAccount[];
  readonly expectations: readonly MailExpectation[];
}) {
  return (
    <div className="gv-card">
      <EmailAccounts {...setup} accounts={accounts} />
      <ReplyExpectations {...setup} expectations={expectations} />
    </div>
  );
}
