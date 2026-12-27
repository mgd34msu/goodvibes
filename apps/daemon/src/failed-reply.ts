import type { MessageRecord } from '@goodvibes/contracts';

/** A reply that failed, as the kernel stores one of this machine: the reason stands below what was written of it, and by itself. */
export function failedReply(written: string, error: string): Pick<MessageRecord, 'content' | 'error' | 'parts'> {
  const hasText = written.trim() !== '';
  return {
    content: hasText ? `${written}\n\n> **Error:** ${error}` : `Error: ${error}`,
    error,
    // The apps show this text, and the reason under it.
    parts: hasText ? [{ kind: 'text', at: 0, text: written }] : [],
  };
}

/** What was written of a reply, without the reason it failed for. */
export function writtenOf({ content, error, deliveryState }: MessageRecord): string {
  if (deliveryState !== 'failed' || !error) return content;
  if (content === `Error: ${error}`) return '';
  const reason = `\n\n> **Error:** ${error}`;
  return content.endsWith(reason) ? content.slice(0, -reason.length) : content;
}
