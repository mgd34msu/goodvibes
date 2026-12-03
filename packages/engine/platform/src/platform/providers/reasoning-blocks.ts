/**
 * Cross-provider structured reasoning blocks & opaque signature preservation.
 *
 * Each provider family has its own wire contract for replaying thinking/reasoning
 * across multi-step tool loops and resumed sessions:
 * - Anthropic: `{ type: 'thinking', thinking, signature }` and `{ type: 'redacted_thinking', data }`
 * - OpenAI Responses: `{ type: 'reasoning', id?, summary, encrypted_content? }`
 * - Gemini: `{ thought: true, text?, thoughtSignature? }` and per-tool-call `thoughtSignature`
 *
 * Storing the `origin` on every block lets providers replay native signed blocks
 * verbatim on same-provider continuations while safely omitting foreign opaque
 * signatures on cross-provider handoffs (preventing 400 signature errors).
 */

export type ReasoningBlockOrigin = 'anthropic' | 'openai-responses' | 'gemini' | 'generic';

export interface AnthropicThinkingBlock {
  readonly origin: 'anthropic';
  readonly kind: 'thinking';
  readonly thinking: string;
  readonly signature: string;
}

export interface AnthropicRedactedThinkingBlock {
  readonly origin: 'anthropic';
  readonly kind: 'redacted_thinking';
  readonly data: string;
}

export interface OpenAIResponsesReasoningBlock {
  readonly origin: 'openai-responses';
  readonly kind: 'reasoning';
  readonly id?: string | undefined;
  readonly summary: readonly { readonly type: 'summary_text'; readonly text: string }[];
  readonly encryptedContent?: string | undefined;
}

export interface GeminiThoughtBlock {
  readonly origin: 'gemini';
  readonly kind: 'thought';
  readonly text?: string | undefined;
  readonly thoughtSignature?: string | undefined;
  readonly toolCallId?: string | undefined;
}

export interface GenericReasoningBlock {
  readonly origin: 'generic';
  readonly kind: 'reasoning';
  readonly text: string;
}

export type ReasoningBlock =
  | AnthropicThinkingBlock
  | AnthropicRedactedThinkingBlock
  | OpenAIResponsesReasoningBlock
  | GeminiThoughtBlock
  | GenericReasoningBlock;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a single persisted ReasoningBlock. Returns null if malformed. */
export function readReasoningBlock(raw: unknown): ReasoningBlock | null {
  if (!isRecord(raw)) return null;
  if (raw.origin === 'anthropic') {
    if (raw.kind === 'thinking' && typeof raw.thinking === 'string' && typeof raw.signature === 'string') {
      return { origin: 'anthropic', kind: 'thinking', thinking: raw.thinking, signature: raw.signature };
    }
    if (raw.kind === 'redacted_thinking' && typeof raw.data === 'string') {
      return { origin: 'anthropic', kind: 'redacted_thinking', data: raw.data };
    }
    return null;
  }
  if (raw.origin === 'openai-responses' && raw.kind === 'reasoning') {
    const rawSummary = Array.isArray(raw.summary) ? raw.summary : [];
    const summary: { readonly type: 'summary_text'; readonly text: string }[] = [];
    for (const item of rawSummary) {
      if (isRecord(item) && item.type === 'summary_text' && typeof item.text === 'string') {
        summary.push({ type: 'summary_text', text: item.text });
      }
    }
    return {
      origin: 'openai-responses',
      kind: 'reasoning',
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      summary,
      ...(typeof raw.encryptedContent === 'string' ? { encryptedContent: raw.encryptedContent } : {}),
    };
  }
  if (raw.origin === 'gemini' && raw.kind === 'thought') {
    return {
      origin: 'gemini',
      kind: 'thought',
      ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
      ...(typeof raw.thoughtSignature === 'string' ? { thoughtSignature: raw.thoughtSignature } : {}),
      ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : {}),
    };
  }
  if (raw.origin === 'generic' && raw.kind === 'reasoning' && typeof raw.text === 'string') {
    return { origin: 'generic', kind: 'reasoning', text: raw.text };
  }
  return null;
}

/** Validate an array of persisted ReasoningBlocks. Returns undefined if empty/absent, null if malformed. */
export function readReasoningBlocks(raw: unknown): ReasoningBlock[] | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const blocks: ReasoningBlock[] = [];
  for (const item of raw) {
    const parsed = readReasoningBlock(item);
    if (!parsed) return null;
    blocks.push(parsed);
  }
  return blocks.length > 0 ? blocks : undefined;
}

export function cloneReasoningBlocks(blocks: readonly ReasoningBlock[] | undefined): ReasoningBlock[] | undefined {
  return blocks && blocks.length > 0 ? structuredClone([...blocks]) : undefined;
}

export function sameReasoningBlocks(
  a: readonly ReasoningBlock[] | undefined,
  b: readonly ReasoningBlock[] | undefined,
): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Return only blocks originating from the requested provider wire family (prevents cross-provider 400 signature errors). */
export function anthropicReasoningBlocks(
  blocks: readonly ReasoningBlock[] | undefined,
): Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock> {
  if (!blocks) return [];
  const out: Array<AnthropicThinkingBlock | AnthropicRedactedThinkingBlock> = [];
  for (const block of blocks) {
    if (block.origin === 'anthropic') {
      if (block.kind === 'thinking' && block.signature.length > 0) out.push(block);
      else if (block.kind === 'redacted_thinking' && block.data.length > 0) out.push(block);
    }
  }
  return out;
}

export function openAIResponsesReasoningBlocks(
  blocks: readonly ReasoningBlock[] | undefined,
): OpenAIResponsesReasoningBlock[] {
  if (!blocks) return [];
  return blocks.filter(
    (block): block is OpenAIResponsesReasoningBlock =>
      block.origin === 'openai-responses'
      && block.kind === 'reasoning'
      && (typeof block.encryptedContent === 'string' && block.encryptedContent.length > 0 || block.summary.length > 0),
  );
}

export function geminiThoughtBlocks(
  blocks: readonly ReasoningBlock[] | undefined,
): GeminiThoughtBlock[] {
  if (!blocks) return [];
  return blocks.filter(
    (block): block is GeminiThoughtBlock => block.origin === 'gemini' && block.kind === 'thought',
  );
}

/** Build a `toolCallId -> thoughtSignature` map from persisted Gemini thought blocks. */
export function extractGeminiToolSignatures(
  blocks: readonly ReasoningBlock[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of geminiThoughtBlocks(blocks)) {
    if (block.toolCallId && block.thoughtSignature) {
      map.set(block.toolCallId, block.thoughtSignature);
    }
  }
  return map;
}
