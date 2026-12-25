import { movePartsForCleaning, type AgentRunRecord, type MessagePart, type MessageRecord } from '@goodvibes/contracts';
import { redactExportText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';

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

export function cleanMessage(message: MessageRecord, ctx: ExportRedactionContext): MessageRecord {
  const { tools, parts, ...rest } = message;
  const safe: MessageRecord = cleanValue(rest, ctx);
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
  return { ...cleanValue(rest, ctx), ...(message ? { message: cleanMessage(message, ctx) } : {}) };
}
