import {
  movePartsForCleaning,
  piecesForCleaning,
  type AgentRunRecord,
  type AttachmentRecord,
  type MessagePart,
  type MessageRecord,
} from '@goodvibes/contracts';
import {
  redactExportInSteps,
  redactExportText,
  REDACTION_STEP_CHARS,
  redactValue,
  TextCleaner,
  type ExportRedactionContext,
} from '@goodvibes/redaction';
import { doAtOnce } from '@goodvibes/sandbox';

/**
 * Takes this machine's paths and the owner's details out of what a session holds, before it goes to somebody
 * else. Message by message, call by call and part by part, because `redactValue` leaves out what is nested
 * too deep or goes beyond the size it reads at once.
 */
export const cleanValue = <T>(value: T, ctx: ExportRedactionContext): T => redactValue(value, 'export', ctx) as T;

/** Texts of one message that were cleaned already. */
type Cleaned = Map<string, string>;

/** Cleans the very long ones among some texts in steps, so that they are there when they are asked for. */
function* cleanLong(texts: readonly string[], cleaned: Cleaned, ctx: ExportRedactionContext): Generator<void> {
  for (const text of texts) {
    if (text.length > REDACTION_STEP_CHARS && !cleaned.has(text)) cleaned.set(text, yield* redactExportInSteps(text, ctx));
  }
}

/** The parts of a message whose text and thinking were cleaned, pointing to where theirs begin now. */
function moveParts(
  before: MessageRecord,
  after: Pick<MessageRecord, 'content' | 'thinking'>,
  cleanedParts: readonly MessagePart[],
  cleaned: Cleaned,
  cleanText: (text: string) => string,
): MessagePart[] {
  const clean = (text: string): string => {
    const known = cleaned.get(text) ?? cleanText(text);
    cleaned.set(text, known);
    return known;
  };
  const parts = before.parts ?? [];
  const moved = movePartsForCleaning(parts, before.content, before.thinking ?? '', clean);
  const isMoved = clean(before.content) === after.content && clean(before.thinking ?? '') === (after.thinking ?? '');
  const seen = new Set<string>();
  return parts.flatMap((p, i): MessagePart[] => {
    if (p.kind !== 'text' && p.kind !== 'thinking') return cleanedParts[i] ? [cleanedParts[i]] : [];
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

interface CleanedSoFar {
  readonly cleaner: TextCleaner;
  readonly text: string;
  readonly begins: ReadonlyMap<number, number>;
}

/**
 * What a reply that is still being written says or thinks up to `end`, as far as nothing that follows can change what is
 * hidden in it, as `CleanedReplies` sends it. `begins` tells where its parts begin then.
 */
export const cleanSoFar = (message: MessageRecord, kind: WrittenKind, ctx: ExportRedactionContext, end?: number): CleanedSoFar =>
  doAtOnce(cleanSoFarInSteps(message, kind, ctx, end));

function* cleanSoFarInSteps(
  { content, thinking = '', parts = [] }: MessageRecord,
  kind: WrittenKind,
  ctx: ExportRedactionContext,
  end?: number,
): Generator<void, CleanedSoFar> {
  const written = (kind === 'text' ? content : thinking).slice(0, end);
  const cleaner = new TextCleaner();
  const begins = new Map<number, number>();
  let text = '';
  let from = 0;
  const goOnTo = function* (to: number): Generator<void> {
    for (; from < to; from = Math.min(to, from + REDACTION_STEP_CHARS)) {
      text += cleaner.next(written.slice(from, Math.min(to, from + REDACTION_STEP_CHARS)), ctx);
      yield;
    }
  };
  for (const part of parts) {
    if (part.kind !== kind || part.at > written.length) continue;
    yield* goOnTo(part.at);
    begins.set(part.at, text.length);
  }
  yield* goOnTo(written.length);
  return { cleaner, text, begins };
}

/** A message for a device that sees it while it is written. */
export const cleanShownMessage = (message: MessageRecord, ctx: ExportRedactionContext): MessageRecord =>
  doAtOnce(cleanShownMessageInSteps(message, ctx));

export function* cleanShownMessageInSteps(message: MessageRecord, ctx: ExportRedactionContext): Generator<void, MessageRecord> {
  if (message.deliveryState !== 'streaming') return yield* cleanMessageInSteps(message, ctx);
  const text = yield* cleanSoFarInSteps(message, 'text', ctx);
  const thinking = yield* cleanSoFarInSteps(message, 'thinking', ctx);
  const safe = yield* cleanMessageInSteps({ ...message, content: '', ...(message.thinking !== undefined ? { thinking: '' } : {}) }, ctx);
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

export const cleanMessage = (message: MessageRecord, ctx: ExportRedactionContext): MessageRecord => doAtOnce(cleanMessageInSteps(message, ctx));

function* cleanMessageInSteps(message: MessageRecord, ctx: ExportRedactionContext): Generator<void, MessageRecord> {
  const { tools, parts, ...rest } = message;
  const { content, thinking } = message;
  const cleaned: Cleaned = new Map();
  yield* cleanLong([content, thinking ?? ''], cleaned, ctx);
  const isLong = (text: string | undefined): text is string => text !== undefined && cleaned.has(text);
  const others = cleanWithFiles({ ...rest, ...(isLong(content) ? { content: '' } : {}), ...(isLong(thinking) ? { thinking: '' } : {}) }, ctx);
  const safe: MessageRecord = {
    ...others,
    ...(isLong(content) ? { content: cleaned.get(content)! } : {}),
    ...(isLong(thinking) ? { thinking: cleaned.get(thinking)! } : {}),
  };
  const safeTools: NonNullable<MessageRecord['tools']> = [];
  for (const call of tools ?? []) {
    safeTools.push(cleanValue(call, ctx));
    yield;
  }
  const safeParts = parts?.map((part) => cleanValue(part, ctx));
  const isSameText = safe.content === content && safe.thinking === thinking;
  if (safeParts && !isSameText) yield* cleanLong(piecesForCleaning(parts!, content, thinking ?? ''), cleaned, ctx);
  return {
    ...safe,
    ...(tools ? { tools: safeTools } : {}),
    ...(safeParts ? {
      parts: isSameText ? safeParts : moveParts(message, safe, safeParts, cleaned, (text) => redactExportText(text, ctx)),
    } : {}),
  };
}

export const cleanAgentRun = (run: AgentRunRecord, ctx: ExportRedactionContext): AgentRunRecord => doAtOnce(cleanAgentRunInSteps(run, ctx));

export function* cleanAgentRunInSteps(run: AgentRunRecord, ctx: ExportRedactionContext): Generator<void, AgentRunRecord> {
  const { message, ...rest } = run;
  return { ...cleanValue(rest, ctx), ...(message ? { message: yield* cleanShownMessageInSteps(message, ctx) } : {}) };
}
