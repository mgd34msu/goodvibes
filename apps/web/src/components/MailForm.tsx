import { useEffect, useRef, useState } from 'react';
import { Paperclip, Send, Square, X } from 'lucide-react';
import type { MailFile, MailSender, UnsentMail } from '@goodvibes/client-runtime';
import type { MailFilesNow } from '@goodvibes/client-runtime/mail-files';
import { fileSizeText } from '@goodvibes/contracts';
import { droppedFiles, pastedFiles } from '../lib/dropped-files.ts';

export type MailBusy = 'send' | 'draft';

/** The files that go along, and those that are still on their way to the service. */
function FilesOfMail({ files, onTheWay, problems, isBusy, onRemove }: MailFilesNow & {
  readonly files: readonly MailFile[];
  readonly isBusy: boolean;
  readonly onRemove: (file: MailFile) => void;
}) {
  return (
    <>
      {files.length + onTheWay.length > 0 && (
        <div className="gv-row-wrap" role="group" aria-label="Files">
          {files.map((file) => (
            <span key={file.id} className="gv-pill gv-attach-chip">
              <Paperclip size={12} />
              {file.name} ({fileSizeText(file.sizeBytes)})
              <button type="button" className="gv-icon-btn" aria-label={`Remove ${file.name}`} disabled={isBusy} onClick={() => onRemove(file)}>
                <X size={11} />
              </button>
            </span>
          ))}
          {onTheWay.map(({ id, name, sizeBytes, sentBytes, stop }) => (
            <span key={id} className="gv-pill gv-attach-chip">
              Adding {name}: {Math.floor((sentBytes / Math.max(1, sizeBytes)) * 100)}% of {fileSizeText(sizeBytes)}
              <button type="button" className="gv-icon-btn" aria-label={`Stop adding ${name}`} title="Stop" onClick={stop}>
                <Square size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {problems.length > 0 && (
        <div role="alert" className="gv-text-danger" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
          {problems.map((problem, i) => <div key={i}>{problem}</div>)}
        </div>
      )}
    </>
  );
}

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
  /** The files that go along. */
  readonly files: readonly MailFile[];
  /** What is on its way, or went wrong with files. */
  readonly filesNow: MailFilesNow;
  /** What is just being done with it. */
  readonly busy: MailBusy | undefined;
  readonly canSend: boolean;
  readonly onChange: (mail: UnsentMail) => void;
  readonly onAddFiles: (files: readonly File[], problems?: readonly string[]) => void;
  readonly onRemoveFile: (file: MailFile) => void;
  readonly onSend: () => void;
  readonly onSaveDraft: () => void;
  readonly onDiscard: () => void;
}) {
  const { mail, asked, senders, usualSender, notice, files, filesNow, busy, onChange, onAddFiles } = props;
  const isBusy = busy !== undefined;
  const canHandIn = props.canSend && filesNow.onTheWay.length === 0;
  const [isDragging, setIsDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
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
    <section
      ref={formRef}
      data-kept
      className={`gv-card ${isDragging ? 'gv-takes-files' : ''}`}
      aria-label={mail.answers ? 'Reply' : mail.draftId ? 'Draft' : 'New mail'}
      onDragOver={(e) => {
        if (isBusy || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        setIsDragging(false);
        if (isBusy || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        const dropped = droppedFiles(e.dataTransfer);
        onAddFiles(dropped.files, dropped.problems);
      }}
      onPaste={(e) => {
        const pasted = isBusy ? [] : pastedFiles(e.clipboardData);
        if (pasted.length === 0) return;
        e.preventDefault();
        onAddFiles(pasted);
      }}
    >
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
        placeholder="To, such as ann@example.com"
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
      <FilesOfMail {...filesNow} files={files} isBusy={isBusy} onRemove={props.onRemoveFile} />
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={!canHandIn || !mail.to.trim() || !mail.subject.trim()} onClick={props.onSend}>
          <Send size={13} /> {busy === 'send' ? 'Sending…' : 'Send'}
        </button>
        <button
          type="button"
          className="gv-btn"
          disabled={!canHandIn || (files.length === 0 && !`${mail.to}${mail.subject}${mail.body}`.trim())}
          onClick={props.onSaveDraft}
        >
          {busy === 'draft' ? 'Saving…' : 'Save Draft'}
        </button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            onAddFiles([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
        <button type="button" className="gv-btn" disabled={isBusy} onClick={() => fileRef.current?.click()}><Paperclip size={13} /> Add Files</button>
        <button type="button" className="gv-btn" disabled={isBusy} onClick={props.onDiscard}>{mail.draftId ? 'Discard Changes' : 'Discard'}</button>
      </div>
    </section>
  );
}
