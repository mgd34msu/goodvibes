import type { AgentRunRecord, AttachmentRecord, MessagePart, MessageRecord } from '@goodvibes/contracts';
import {
  redactExportInSteps,
  REDACTION_STEP_CHARS,
  redactValue,
  redactValueInSteps,
  TextCleaner,
  type CleanedPlace,
  type ExportRedactionContext,
} from '@goodvibes/redaction';
import { doAtOnce } from '@goodvibes/sandbox';

/**
 * Takes this machine's paths and the owner's details out of what a session holds, before it goes to somebody else. What may
 * be long is cleaned in steps.
 */
export const cleanValue = <T>(value: T, ctx: ExportRedactionContext): T => redactValue(value, 'export', ctx) as T;

export const cleanValueInSteps = <T>(value: T, ctx: ExportRedactionContext): Generator<void, T> => redactValueInSteps(value, ctx) as Generator<void, T>;

/** Texts of one message that were cleaned already. */
type Cleaned = Map<string, string>;

/** Cleans the very long ones among some texts in steps, so that they are there when they are asked for. */
function* cleanLong(texts: readonly string[], cleaned: Cleaned, ctx: ExportRedactionContext): Generator<void> {
  for (const text of texts) {
    if (text.length > REDACTION_STEP_CHARS && !cleaned.has(text)) cleaned.set(text, yield* redactExportInSteps(text, ctx));
  }
}

interface CleanedText {
  readonly text: string;
  /** Where its parts begin in that, by where they begin as it was written. Without it, nothing tells. */
  readonly begins?: ReadonlyMap<number, number>;
}

/** The text or the thinking of a finished message with parts; `after` is what it is cleaned as a whole. */
function* cleanFinished(before: string, after: string, partsAt: readonly number[], ctx: ExportRedactionContext): Generator<void, CleanedText> {
  if (!partsAt.some((at) => at > 0)) return { text: after, begins: new Map([[0, 0]]) };
  if (before !== after && /^\s*[[{]/.test(before) && (yield* cleanWritten(before, [], ctx, true)).text !== after) return { text: after };
  const { cleaner, text, begins } = yield* cleanWritten(before, partsAt, ctx, true);
  return cleaner.hasHidden ? { text, begins } : { text: after, begins: new Map(partsAt.map((at) => [at, at])) };
}

/** A finished message with its parts pointing to where they begin in its text and thinking, now that those are cleaned. */
function* withPartsInSteps(message: MessageRecord, cleaned: MessageRecord, parts: readonly MessagePart[], ctx: ExportRedactionContext): Generator<void, MessageRecord> {
  const cleanedText = function* (kind: WrittenKind, before = '', after = ''): Generator<void, CleanedText> {
    return yield* cleanFinished(before, after, beginsOf(parts, kind).filter((at) => at <= before.length), ctx);
  };
  const texts = { text: yield* cleanedText('text', message.content, cleaned.content), thinking: yield* cleanedText('thinking', message.thinking, cleaned.thinking) };
  const ownTexts = yield* cleanOwnTexts(parts, ctx);
  const seen = new Set<string>();
  return {
    ...cleaned,
    content: texts.text.text,
    ...(cleaned.thinking !== undefined ? { thinking: texts.thinking.text } : {}),
    parts: parts.flatMap((part): MessagePart[] => {
      if (part.kind !== 'text' && part.kind !== 'thinking') return [cleanValue(part, ctx)];
      const { begins } = texts[part.kind];
      const text = ownTexts.get(part);
      if (begins) return [{ ...part, at: begins.get(part.at) ?? part.at, ...(text !== undefined ? { text } : {}) }];
      // Structured text is cleaned as a whole, so nothing tells where in it a later part begins.
      if (seen.has(part.kind)) return [];
      seen.add(part.kind);
      return [part.kind === 'text' ? { kind: 'text', at: 0 } : { ...part, at: 0 }];
    }),
  };
}

/** The texts that parts keep themselves. Each goes on where the one before it ends, so what is hidden may go over both. */
function* cleanOwnTexts(parts: readonly MessagePart[], ctx: ExportRedactionContext): Generator<void, ReadonlyMap<MessagePart, string>> {
  const own = parts.flatMap((part) => (part.kind === 'text' && part.text !== undefined ? [{ part, text: part.text }] : []));
  const texts = new Map<MessagePart, string>();
  let chars = 0;
  const ends = own.map(({ text }) => (chars += text.length));
  const { cleaner, text: cleaned, begins } = yield* cleanWritten(own.map(({ text }) => text).join(''), ends, ctx, true);
  let from = 0;
  for (const [i, { part, text }] of own.entries()) {
    const to = begins.get(ends[i]!)!;
    texts.set(part, cleaner.hasHidden ? cleaned.slice(from, to) : yield* redactExportInSteps(text, ctx));
    from = to;
  }
  return texts;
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
  /** Where its parts begin in that, by where they begin as it was written. */
  readonly begins: ReadonlyMap<number, number>;
  /** Where it last went on with something else, if some of what stands in front of that is still held back. */
  readonly cut: CleanedPlace | undefined;
}

/**
 * What a reply that is still being written says or thinks up to `end`, as far as nothing that follows can change what is
 * hidden in it, as `CleanedReplies` sends it.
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
  const last = parts.at(-1);
  const hasGoneOn = last !== undefined && (last.kind !== kind || last.at > written.length);
  return yield* cleanWritten(written, [...beginsOf(parts, kind).filter((at) => at <= written.length), ...(hasGoneOn ? [written.length] : [])], ctx);
}

const beginsOf = (parts: readonly MessagePart[], kind: WrittenKind): number[] => parts.flatMap((part) => (part.kind === kind ? [part.at] : []));

/** Cleans a text in which parts begin at some places, given from the first to the last. When it is finished, nothing of it is held back. */
function* cleanWritten(written: string, partsAt: readonly number[], ctx: ExportRedactionContext, isFinished = false): Generator<void, CleanedSoFar> {
  const cleaner = new TextCleaner();
  const places = new Map<number, CleanedPlace>();
  let text = '';
  let from = 0;
  const goOnTo = function* (to: number): Generator<void> {
    for (; from < to; from = Math.min(to, from + REDACTION_STEP_CHARS)) {
      text += cleaner.next(written.slice(from, Math.min(to, from + REDACTION_STEP_CHARS)), ctx);
      yield;
    }
  };
  for (const at of partsAt) {
    yield* goOnTo(at);
    places.set(at, cleaner.placeHere());
  }
  yield* goOnTo(written.length);
  if (isFinished) text += cleaner.rest(ctx);
  return {
    cleaner,
    text,
    // Until what is held back in front of a part goes out, the part begins at the end.
    begins: new Map([...places].map(([before, { at }]) => [before, at ?? text.length])),
    cut: [...places.values()].findLast(({ at }) => at === undefined),
  };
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
    ...(safe.parts ? {
      parts: safe.parts.map((part) => (
        part.kind === 'text' || part.kind === 'thinking' ? { ...part, at: (part.kind === 'text' ? text : thinking).begins.get(part.at) ?? part.at } : part)),
    } : {}),
  };
}

export const cleanMessage = (message: MessageRecord, ctx: ExportRedactionContext): MessageRecord => doAtOnce(cleanMessageInSteps(message, ctx));

export function* cleanMessageInSteps(message: MessageRecord, ctx: ExportRedactionContext): Generator<void, MessageRecord> {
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
    safeTools.push(yield* cleanValueInSteps(call, ctx));
    yield;
  }
  const whole = { ...safe, ...(tools ? { tools: safeTools } : {}) };
  return parts ? yield* withPartsInSteps(message, whole, parts, ctx) : whole;
}

export function* cleanAgentRunInSteps(run: AgentRunRecord, ctx: ExportRedactionContext): Generator<void, AgentRunRecord> {
  const { messages, ...rest } = run;
  const cleaned: MessageRecord[] = [];
  for (const message of messages ?? []) cleaned.push(yield* cleanShownMessageInSteps(message, ctx));
  return { ...cleanValue(rest, ctx), ...(messages ? { messages: cleaned } : {}) };
}
