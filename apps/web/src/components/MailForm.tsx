import { useEffect, useRef } from 'react';
import { Send, X } from 'lucide-react';
import type { MailSender, UnsentMail } from '@goodvibes/client-runtime';

export type MailBusy = 'send' | 'draft';

/** Writing a mail: a new one, or an answer or a draft below the mail it belongs to. Enter in a field doesn't send it. */
export function MailForm(props: {
  readonly mail: UnsentMail;
  /** Goes up each time the user asks for the form, which then gets the cursor. */
  readonly asked: number;
  readonly senders: readonly MailSender[];
  /** Who it goes out from when nobody was chosen. */
  readonly usualSender: MailSender | undefined;
  /** What to know about the sender before sending. */
  readonly notice?: string | undefined;
  /** The names of the files that go along. */
  readonly files?: readonly string[] | undefined;
  /** What is just being done with it. */
  readonly busy: MailBusy | undefined;
  readonly canSend: boolean;
  readonly onChange: (mail: UnsentMail) => void;
  readonly onSend: () => void;
  readonly onSaveDraft: () => void;
  readonly onDiscard: () => void;
}) {
  const { mail, asked, senders, usualSender, notice, files = [], busy, onChange } = props;
  const isBusy = busy !== undefined;
  const sender = senders.find(({ id }) => id === mail.from) ?? usualSender;
  const formRef = useRef<HTMLElement | null>(null);
  const toRef = useRef<HTMLInputElement | null>(null);
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const lastAsked = useRef(0);

  // An answer has its address and subject already, so writing begins with the text
  useEffect(() => {
    if (asked === lastAsked.current) return;
    lastAsked.current = asked;
    formRef.current?.scrollIntoView({ block: 'nearest' });
    (mail.to ? textRef.current : toRef.current)?.focus({ preventScroll: true });
  }, [asked]);

  return (
    <section ref={formRef} className="gv-card" aria-label={mail.answers ? 'Reply' : mail.draftId ? 'Draft' : 'New mail'}>
      {mail.answers ? (
        <div className="gv-row-between gv-muted" style={{ fontSize: 12 }}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>In reply to: {mail.answers.subject}</span>
          <button
            type="button"
            className="gv-btn"
            aria-label="Not a reply"
            title="Not a reply"
            disabled={isBusy}
            onClick={() => onChange({ ...mail, answers: undefined })}
          >
            <X size={13} />
          </button>
        </div>
      ) : <strong>{mail.draftId ? 'Draft' : 'New Mail'}</strong>}
      {senders.length > 1 && sender ? (
        <select className="gv-input" aria-label="Send from" disabled={isBusy} value={sender.id} onChange={(e) => onChange({ ...mail, from: e.target.value })}>
          {senders.map((s) => <option key={s.id} value={s.id}>From: {s.name}</option>)}
        </select>
      ) : sender && <div className="gv-muted" style={{ fontSize: 12 }}>From: {sender.name}</div>}
      {notice && <div className="gv-banner-warn" role="note">{notice}</div>}
      <input
        ref={toRef}
        className="gv-input"
        aria-label="To"
        placeholder="To (recipient@example.com)"
        disabled={isBusy}
        value={mail.to}
        onChange={(e) => onChange({ ...mail, to: e.target.value })}
      />
      <input
        className="gv-input"
        aria-label="Subject"
        placeholder="Subject"
        disabled={isBusy}
        value={mail.subject}
        onChange={(e) => onChange({ ...mail, subject: e.target.value })}
      />
      <textarea
        ref={textRef}
        className="gv-input"
        aria-label="Message"
        rows={8}
        placeholder="Message"
        disabled={isBusy}
        value={mail.body}
        onChange={(e) => onChange({ ...mail, body: e.target.value })}
      />
      {files.length > 0 && <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>Goes along: {files.join(', ')}</div>}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={!props.canSend || !mail.to.trim() || !mail.subject.trim()} onClick={props.onSend}>
          <Send size={13} /> {busy === 'send' ? 'Sending…' : 'Send'}
        </button>
        <button type="button" className="gv-btn" disabled={!props.canSend || !`${mail.to}${mail.subject}${mail.body}`.trim()} onClick={props.onSaveDraft}>
          {busy === 'draft' ? 'Saving…' : 'Save Draft'}
        </button>
        <button type="button" className="gv-btn" disabled={isBusy} onClick={props.onDiscard}>{mail.draftId ? 'Discard Changes' : 'Discard'}</button>
      </div>
    </section>
  );
}
