import { movePartsForCleaning, type AgentRunRecord, type MessagePart, type MessageRecord } from '@goodvibes/contracts';
import { redactExportText, redactLocalText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';

/**
 * Cleans what a session holds before it leaves the daemon: of secrets (`local`), or of this machine's
 * paths and the owner's details as well (`export`). Message by message, call by call and part by part,
 * because `redactValue` leaves out what is nested too deep or goes beyond the size it reads at once.
 */
export interface Cleaning {
  readonly tier: 'local' | 'export';
  readonly ctx: ExportRedactionContext;
}

export const cleanValue = <T>(value: T, { tier, ctx }: Cleaning): T => redactValue(value, tier, ctx) as T;

/** The parts of a message whose text and thinking were cleaned, pointing to where theirs begin now. */
export function moveParts(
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

export function cleanMessage(message: MessageRecord, cleaning: Cleaning): MessageRecord {
  const { tier, ctx } = cleaning;
  const { tools, parts, ...rest } = message;
  const safe: MessageRecord = cleanValue(rest, cleaning);
  const safeParts = parts?.map((part) => cleanValue(part, cleaning));
  const isSameText = safe.content === message.content && safe.thinking === message.thinking;
  return {
    ...safe,
    ...(tools ? { tools: tools.map((call) => cleanValue(call, cleaning)) } : {}),
    ...(safeParts ? {
      parts: isSameText ? safeParts : moveParts(message, safe, safeParts, (text) => (
        tier === 'export' ? redactExportText(text, ctx) : redactLocalText(text, ctx.secretValues)
      )),
    } : {}),
  };
}

export function cleanAgentRun(run: AgentRunRecord, cleaning: Cleaning): AgentRunRecord {
  const { message, ...rest } = run;
  return { ...cleanValue(rest, cleaning), ...(message ? { message: cleanMessage(message, cleaning) } : {}) };
}
