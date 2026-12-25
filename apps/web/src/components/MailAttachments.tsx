import { Paperclip } from 'lucide-react';
import { fileSizeText } from '@goodvibes/contracts';

export interface MailAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** What a mail has attached, with name and size. */
export function MailAttachments({ attachments }: { readonly attachments?: readonly MailAttachment[] | undefined }) {
  if (!attachments?.length) return null;
  return (
    <ul aria-label="Attachments" style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: 12 }}>
      {attachments.map((a) => (
        <li key={a.id} style={{ overflowWrap: 'anywhere' }}>
          <Paperclip size={12} aria-hidden /> {a.filename} <span className="gv-muted">({fileSizeText(a.sizeBytes)})</span>
        </li>
      ))}
    </ul>
  );
}
