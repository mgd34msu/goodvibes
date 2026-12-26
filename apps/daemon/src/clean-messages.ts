import { movePartsForCleaning, type AgentRunRecord, type AttachmentRecord, type MessagePart, type MessageRecord } from '@goodvibes/contracts';
import { redactExportText, redactValue, TextCleaner, type ExportRedactionContext } from '@goodvibes/redaction';

/**
 * Takes this machine's paths and the owner's details out of what a session holds, before it goes to somebody
 * else. Message by message, call by call and part by part, because `redactValue` leaves out what is nested
 * too deep or goes beyond the size it reads at once.
 */
export const cleanValue = <T>(value: T, ctx: ExportRedactionContext): T => redactValue(value, 'export', ctx) as T;

/** The parts of a message whose text and thinking were cleaned, pointing to where theirs begin now. */
function moveParts(
  before: MessageRecord,
  after: Pick<MessageRecord, 'content' | 'thinking'>,
  cleaned: readonly MessagePart[],
  cleanText: (text: string) => string,
): MessagePart[] {
  const done = new Map<string, string>();
  const clean = (text: string): string => {
    const known = done.get(text) ?? cleanText(text);
    done.set(text, known);
    return known;
  };
  const parts = before.parts ?? [];
  const moved = movePartsForCleaning(parts, before.content, before.thinking ?? '', clean);
  const isMoved = clean(before.content) === after.content && clean(before.thinking ?? '') === (after.thinking ?? '');
  const seen = new Set<string>();
  return parts.flatMap((p, i): MessagePart[] => {
    if (p.kind !== 'text' && p.kind !== 'thinking') return cleaned[i] ? [cleaned[i]] : [];
    if (isMoved) return [moved[i]!];
    // Structured text is cleaned as a whole, so nothing tells where in it a later part begins.
    if (seen.has(p.kind)) return [];
    seen.add(p.kind);
    return [p.kind === 'text' ? { kind: 'text', at: 0 } : { ...p, at: 0 }];
  });
}

/** Something with files. Their contents stay as they are: cleaned as text, they would no longer be those files. */
export function cleanWithFiles<T extends { readonly attachments?: readonly AttachmentRecord[] | undefined }>(record: T, ctx: ExportRedactionContext): T {
  if (!record.attachments) return cleanValue(record, ctx);
  const attachments = record.attachments.map(({ dataBase64, ...file }) => ({ ...cleanValue(file, ctx), ...(dataBase64 !== undefined ? { dataBase64 } : {}) }));
  return { ...cleanValue({ ...record, attachments: undefined }, ctx), attachments };
}

export type WrittenKind = 'text' | 'thinking';

/**
 * What a reply that is still being written says or thinks up to `end`, as far as nothing that follows can change what is
 * hidden in it, as `CleanedReplies` sends it. `begins` tells where its parts begin then.
 */
export function cleanSoFar(
  { content, thinking = '', parts = [] }: MessageRecord,
  kind: WrittenKind,
  ctx: ExportRedactionContext,
  end?: number,
): { readonly cleaner: TextCleaner; readonly text: string; readonly begins: ReadonlyMap<number, number> } {
  const written = (kind === 'text' ? content : thinking).slice(0, end);
  const cleaner = new TextCleaner();
  const begins = new Map<number, number>();
  let text = '';
  let from = 0;
  for (const part of parts) {
    if (part.kind !== kind || part.at > written.length) continue;
    text += cleaner.next(written.slice(from, part.at), ctx);
    begins.set(part.at, text.length);
    from = part.at;
  }
  text += cleaner.next(written.slice(from), ctx);
  return { cleaner, text, begins };
}

/** A message for a device that sees it while it is written. */
export function cleanShownMessage(message: MessageRecord, ctx: ExportRedactionContext): MessageRecord {
  if (message.deliveryState !== 'streaming') return cleanMessage(message, ctx);
  const text = cleanSoFar(message, 'text', ctx);
  const thinking = cleanSoFar(message, 'thinking', ctx);
  const safe = cleanMessage({ ...message, content: '', ...(message.thinking !== undefined ? { thinking: '' } : {}) }, ctx);
  return {
    ...safe,
    content: text.text,
    ...(message.thinking !== undefined ? { thinking: thinking.text } : {}),
    ...(message.parts ? {
      parts: message.parts.map((part) => {
        if (part.kind !== 'text' && part.kind !== 'thinking') return cleanValue(part, ctx);
        return { ...part, at: (part.kind === 'text' ? text : thinking).begins.get(part.at) ?? part.at };
      }),
    } : {}),
  };
}

export function cleanMessage(message: MessageRecord, ctx: ExportRedactionContext): MessageRecord {
  const { tools, parts, ...rest } = message;
  const safe: MessageRecord = cleanWithFiles(rest, ctx);
  const safeParts = parts?.map((part) => cleanValue(part, ctx));
  const isSameText = safe.content === message.content && safe.thinking === message.thinking;
  return {
    ...safe,
    ...(tools ? { tools: tools.map((call) => cleanValue(call, ctx)) } : {}),
    ...(safeParts ? {
      parts: isSameText ? safeParts : moveParts(message, safe, safeParts, (text) => redactExportText(text, ctx)),
    } : {}),
  };
}

export function cleanAgentRun(run: AgentRunRecord, ctx: ExportRedactionContext): AgentRunRecord {
  const { message, ...rest } = run;
  return { ...cleanValue(rest, ctx), ...(message ? { message: cleanShownMessage(message, ctx) } : {}) };
}
