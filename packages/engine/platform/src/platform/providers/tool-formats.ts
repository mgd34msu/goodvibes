import type { ToolDefinition, ToolCall } from '../types/tools.js';
import type { ProviderMessage, ContentPart } from './interface.js';
import {
  anthropicReasoningBlocks,
  extractGeminiToolSignatures,
  geminiThoughtBlocks,
  type ReasoningBlock,
} from './reasoning-blocks.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

export interface ToolArgumentParseContext {
  readonly provider?: string | undefined;
  readonly toolName?: string | undefined;
  readonly callId?: string | undefined;
}

// ---------------------------------------------------------------------------
// OpenAI wire format
// ---------------------------------------------------------------------------

export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[] | undefined;
  tool_call_id?: string | undefined;
}

/** Convert internal ToolDefinitions to OpenAI tools array. */
export function toOpenAITools(tools: ToolDefinition[]): OpenAITool[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

/** Parse OpenAI tool_calls from a response into internal ToolCall[]. */
export function fromOpenAIToolCalls(calls: OpenAIToolCall[]): ToolCall[] {
  const toolCalls: ToolCall[] = [];
  for (const c of calls) {
    toolCalls.push({
      id: c.id,
      name: c.function.name,
      ...toolCallArgumentFields(c.function.arguments, { toolName: c.function.name, callId: c.id }),
    });
  }
  return toolCalls;
}

/** Convert internal ProviderMessages to OpenAI message array. */
export function toOpenAIMessages(
  messages: ProviderMessage[],
  systemPrompt?: string,
  dynamicSystemPrompt?: string,
  options?: { readonly trailingDynamicSystem?: boolean | undefined },
): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];
  const trimmedDynamic = dynamicSystemPrompt?.trim() || undefined;

  if (systemPrompt) {
    result.push({ role: 'system', content: systemPrompt });
  }
  if (trimmedDynamic && options?.trailingDynamicSystem !== true) {
    result.push({ role: 'system', content: trimmedDynamic });
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (Array.isArray(msg.content)) {
        // ContentPart[], convert to OpenAI multimodal parts
        const parts: OpenAIContentPart[] = msg.content.map((part: ContentPart) => {
          if (part.type === 'text') return { type: 'text', text: part.text };
          return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } };
        });
        result.push({ role: 'user', content: parts });
      } else {
        result.push({ role: 'user', content: msg.content });
      }
    } else if (msg.role === 'assistant') {
      const m: OpenAIMessage = { role: 'assistant', content: msg.content ?? '' };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        m.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }));
      }
      result.push(m);
    } else if (msg.role === 'tool') {
      result.push({
        role: 'tool',
        content: msg.content,
        tool_call_id: msg.callId,
      });
    }
  }

  if (trimmedDynamic && options?.trailingDynamicSystem === true) {
    // Insert right before the final user message when present so prior
    // conversation history stays in the cached prefix and the turn still ends
    // on the user message; otherwise append at the tail.
    const lastIdx = result.length - 1;
    if (lastIdx >= 0 && result[lastIdx]?.role === 'user') {
      result.splice(lastIdx, 0, { role: 'system', content: trimmedDynamic });
    } else {
      result.push({ role: 'system', content: trimmedDynamic });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Anthropic wire format
// ---------------------------------------------------------------------------

export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** A prompt-cache breakpoint on a content block: everything up to and including the block is cached. */
export interface AnthropicCacheControl {
  type: 'ephemeral';
  ttl?: string;
}

export type AnthropicContentBlock = (
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'image'; source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string }
) & { cache_control?: AnthropicCacheControl };

/**
 * One message on the Messages API wire. Content is always a block array (the
 * API accepts a bare string too), so cache breakpoints can be placed on any
 * message without a shape check.
 */
export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

/** Convert internal ToolDefinitions to Anthropic tools array. */
export function toAnthropicTools(tools: ToolDefinition[]): AnthropicTool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

/** Parse Anthropic response content blocks into text + ToolCall[] + preserved thinking blocks. */
export function fromAnthropicContent(content: AnthropicContentBlock[]): {
  text: string;
  toolCalls: ToolCall[];
  reasoningBlocks: ReasoningBlock[];
} {
  let text = '';
  const toolCalls: ToolCall[] = [];
  const reasoningBlocks: ReasoningBlock[] = [];

  for (const block of content) {
    if (block.type === 'text') {
      text += block.text;
    } else if (block.type === 'thinking') {
      if (block.signature) {
        reasoningBlocks.push({
          origin: 'anthropic',
          kind: 'thinking',
          thinking: block.thinking,
          signature: block.signature,
        });
      }
    } else if (block.type === 'redacted_thinking') {
      if (block.data) {
        reasoningBlocks.push({
          origin: 'anthropic',
          kind: 'redacted_thinking',
          data: block.data,
        });
      }
    } else if (block.type === 'tool_use') {
      toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
    }
  }

  return { text, toolCalls, reasoningBlocks };
}

/** Convert internal ProviderMessages to Anthropic message array. */
export function toAnthropicMessages(messages: ProviderMessage[]): AnthropicMessage[] {
  const result: AnthropicMessage[] = [];

  // Collect consecutive tool results to merge into one user message
  let pendingToolResults: AnthropicContentBlock[] = [];

  function flushToolResults(): void {
    if (pendingToolResults.length > 0) {
      result.push({ role: 'user', content: pendingToolResults });
      pendingToolResults = [];
    }
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      flushToolResults();
      if (Array.isArray(msg.content)) {
        // ContentPart[], convert to Anthropic content blocks
        const blocks: AnthropicContentBlock[] = msg.content.map((part: ContentPart) => {
          if (part.type === 'text') return { type: 'text' as const, text: part.text };
          return {
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: part.mediaType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: part.data },
          };
        });
        if (blocks.length > 0) result.push({ role: 'user', content: blocks });
      } else if (msg.content) {
        result.push({ role: 'user', content: [{ type: 'text', text: msg.content }] });
      }
    } else if (msg.role === 'assistant') {
      flushToolResults();
      const blocks: AnthropicContentBlock[] = [];
      for (const block of anthropicReasoningBlocks(msg.reasoningBlocks)) {
        if (block.kind === 'thinking') {
          blocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
        } else {
          blocks.push({ type: 'redacted_thinking', data: block.data });
        }
      }
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
        }
      }
      if (blocks.length > 0) {
        result.push({ role: 'assistant', content: blocks });
      }
    } else if (msg.role === 'tool') {
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: msg.callId,
        content: msg.content,
      });
    }
  }

  flushToolResults();
  return result;
}

// ---------------------------------------------------------------------------
// Gemini wire format
// ---------------------------------------------------------------------------

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  /** Absent for a tool with no declared properties (a one-line entry): Gemini refuses an empty object schema. */
  parameters?: Record<string, unknown>;
}

export interface GeminiPart {
  text?: string | undefined;
  thought?: boolean | undefined;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: { content: string } };
  /** A thinking model's signature on a function call, sent back with the call and its response on the next request. */
  thoughtSignature?: string | undefined;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

/** Strip properties that Gemini's API doesn't support (e.g. additionalProperties). */
function stripUnsupportedProperties(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(stripUnsupportedProperties);
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (key === 'additionalProperties') continue;
      result[key] = stripUnsupportedProperties(value);
    }
    return result;
  }
  return obj;
}

/** Convert internal ToolDefinitions to Gemini functionDeclarations. */
export function toGeminiFunctionDeclarations(
  tools: ToolDefinition[],
): GeminiFunctionDeclaration[] {
  return tools.map((t) => {
    const properties = (t.parameters as { properties?: unknown }).properties;
    const declared = properties !== null && typeof properties === 'object' && Object.keys(properties).length > 0;
    return {
      name: t.name,
      description: t.description,
      ...(declared ? { parameters: stripUnsupportedProperties(t.parameters) as Record<string, unknown> } : {}),
    };
  });
}

/** Parse Gemini response parts into text + ToolCall[] + persisted thought/signature blocks. */
export function fromGeminiParts(parts: GeminiPart[]): {
  text: string;
  toolCalls: ToolCall[];
  /** Each call's thought signature, by the id this function gave the call. */
  signatures: Map<string, string>;
  reasoningBlocks: ReasoningBlock[];
} {
  let text = '';
  const toolCalls: ToolCall[] = [];
  const signatures = new Map<string, string>();
  const reasoningBlocks: ReasoningBlock[] = [];

  for (const part of parts) {
    if (part.thought === true) {
      if (part.text || part.thoughtSignature) {
        reasoningBlocks.push({
          origin: 'gemini',
          kind: 'thought',
          ...(part.text !== undefined ? { text: part.text } : {}),
          ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
            ? { thoughtSignature: part.thoughtSignature }
            : {}),
        });
      }
    } else if (part.text) {
      text += part.text;
    } else if (part.functionCall) {
      const id = crypto.randomUUID();
      toolCalls.push({
        id,
        name: part.functionCall.name,
        arguments: part.functionCall.args,
      });
      if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
        signatures.set(id, part.thoughtSignature);
        reasoningBlocks.push({
          origin: 'gemini',
          kind: 'thought',
          toolCallId: id,
          thoughtSignature: part.thoughtSignature,
        });
      }
    }
  }

  return { text, toolCalls, signatures, reasoningBlocks };
}

/** Convert internal ProviderMessages to Gemini contents array. */
export function toGeminiContents(
  messages: ProviderMessage[],
  systemPrompt?: string,
  /** The thought signature a tool call came with, by call id; attached to the call and to its response. */
  signatureFor?: (callId: string) => string | undefined,
): { contents: GeminiContent[]; systemInstruction?: { parts: GeminiPart[] } | undefined } {
  const contents: GeminiContent[] = [];
  const systemInstruction = systemPrompt
    ? { parts: [{ text: systemPrompt }] }
    : undefined;

  // Collect persisted Gemini tool call thought signatures from assistant messages so
  // they survive process restarts, session resumes, and cross-provider round-trips.
  const persistedSignatures = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.reasoningBlocks?.length) {
      for (const [callId, sig] of extractGeminiToolSignatures(msg.reasoningBlocks)) {
        persistedSignatures.set(callId, sig);
      }
    }
  }
  const resolveSignature = (callId: string): string | undefined =>
    persistedSignatures.get(callId) ?? signatureFor?.(callId);

  let pendingFunctionResponses: GeminiPart[] = [];

  function flushFunctionResponses(): void {
    if (pendingFunctionResponses.length > 0) {
      contents.push({ role: 'user', parts: pendingFunctionResponses });
      pendingFunctionResponses = [];
    }
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      flushFunctionResponses();
      if (Array.isArray(msg.content)) {
        // ContentPart[], convert to Gemini parts
        const parts: GeminiPart[] = msg.content.map((part: ContentPart) => {
          if (part.type === 'text') return { text: part.text };
          return { inlineData: { mimeType: part.mediaType, data: part.data } };
        });
        if (parts.length > 0) contents.push({ role: 'user', parts });
      } else if (msg.content) {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      }
    } else if (msg.role === 'assistant') {
      flushFunctionResponses();
      const parts: GeminiPart[] = [];
      for (const block of geminiThoughtBlocks(msg.reasoningBlocks)) {
        if (block.toolCallId !== undefined) continue;
        if (block.text !== undefined || block.thoughtSignature !== undefined) {
          parts.push({
            thought: true,
            ...(block.text !== undefined ? { text: block.text } : {}),
            ...(block.thoughtSignature !== undefined ? { thoughtSignature: block.thoughtSignature } : {}),
          });
        }
      }
      if (msg.content) parts.push({ text: msg.content });
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          const signature = resolveSignature(tc.id);
          parts.push({ functionCall: { name: tc.name, args: tc.arguments }, ...(signature === undefined ? {} : { thoughtSignature: signature }) });
        }
      }
      // Gemini refuses a content with no parts, so an answer that came back empty is left out.
      if (parts.length > 0) contents.push({ role: 'model', parts });
    } else if (msg.role === 'tool') {
      const signature = resolveSignature(msg.callId);
      pendingFunctionResponses.push({
        functionResponse: {
          name: msg.name ?? msg.callId,
          response: { content: msg.content },
        },
        ...(signature === undefined ? {} : { thoughtSignature: signature }),
      });
    }
  }

  flushFunctionResponses();
  return { contents, systemInstruction };
}

// ---------------------------------------------------------------------------
// Text-based tool call extraction (for models that emit tool calls as tokens)
// ---------------------------------------------------------------------------

/**
 * Extracts tool calls from raw text content for models (e.g. kimi-k2-thinking
 * via ollama-cloud) that emit tool calls as text tokens instead of using the
 * OpenAI function-calling wire format.
 *
 * Supports two delimiter formats (both emitted by kimi variants):
 *   Without underscores: <|toolcallbegin|>functions.TOOLNAME:INDEX<|toolcallargumentbegin|>JSON_ARGS<|toolcallend|>
 *   With underscores:    <|tool_call_begin|>functions.TOOLNAME:INDEX<|tool_call_argument_begin|>JSON_ARGS<|tool_call_end|>
 *
 * A trailing <|tool_calls_section_end|> or <|toolcallssectionend|> is also
 * stripped from the cleaned content.
 *
 * @returns Extracted ToolCall array and the content with all tool-call tokens
 * removed (trimmed). Returns empty array when no text-based calls are found.
 */
export function extractTextToolCalls(content: string): {
  toolCalls: ToolCall[];
  cleanedContent: string;
} {
  // Fast path: skip regex work when neither sentinel variant is present
  if (!content.includes('<|toolcallbegin|>') && !content.includes('<|tool_call_begin|>')) {
    return { toolCalls: [], cleanedContent: content };
  }

  // Linear O(N) scan over both delimiter variants (with optional underscores).
  // kimi is the known model that emits these delimiter formats.
  const beginRe = /<\|tool_?call_?begin\|>/g;
  const argBeginRe = /<\|tool_?call_?argument_?begin\|>/g;
  const endRe = /<\|tool_?call_?end\|>/g;

  const nextMatch = (re: RegExp, from: number): { readonly index: number; readonly end: number } | null => {
    re.lastIndex = from;
    const m = re.exec(content);
    return m ? { index: m.index, end: m.index + m[0].length } : null;
  };

  const toolCalls: ToolCall[] = [];
  // Ids must be unique across responses: the ledger and the conversation
  // reducer key records on the call id, and a bare index restarts at 0 every turn.
  const responseTag = crypto.randomUUID().slice(0, 8);
  // Build cleaned content in a single pass by collecting match spans.
  const segments: string[] = [];
  let lastEnd = 0;
  let index = 0;
  let cursor = 0;
  let cachedArgBegin: { readonly index: number; readonly end: number } | null = null;
  let cachedEnd: { readonly index: number; readonly end: number } | null = null;

  while (cursor < content.length) {
    const begin = nextMatch(beginRe, cursor);
    if (!begin) break;
    const afterBegin = begin.end;
    if (!content.startsWith('functions.', afterBegin)) {
      cursor = afterBegin;
      continue;
    }
    const fnStart = afterBegin + 'functions.'.length;
    if (!cachedArgBegin || cachedArgBegin.index < fnStart) {
      cachedArgBegin = nextMatch(argBeginRe, fnStart);
      if (!cachedArgBegin) break;
    }
    const followingBegin = nextMatch(beginRe, afterBegin);
    if (followingBegin && followingBegin.index < cachedArgBegin.index) {
      cursor = followingBegin.index;
      continue;
    }
    const header = content.slice(fnStart, cachedArgBegin.index);
    const colonIdx = header.indexOf(':');
    if (colonIdx <= 0 || !/^\d+$/.test(header.slice(colonIdx + 1))) {
      cursor = afterBegin;
      continue;
    }
    if (!cachedEnd || cachedEnd.index < cachedArgBegin.end) {
      cachedEnd = nextMatch(endRe, cachedArgBegin.end);
      if (!cachedEnd) break;
    }

    const matchStart = begin.index;
    const matchEnd = cachedEnd.end;
    segments.push(content.slice(lastEnd, matchStart));
    lastEnd = matchEnd;

    const toolName = header.slice(0, colonIdx);
    const rawArgs = content.slice(cachedArgBegin.end, cachedEnd.index);
    const callId = `text-call-${responseTag}-${index}`;
    toolCalls.push({
      id: callId,
      name: toolName,
      ...toolCallArgumentFields(rawArgs, { toolName, callId }),
    });
    index++;
    cursor = matchEnd;
  }
  // Append any trailing text after the last match
  segments.push(content.slice(lastEnd));

  // Strip section-end sentinels (both variants) and trim
  const cleanedContent = segments
    .join('')
    .replace(/<\|tool_?calls_?section_?end\|>/g, '')
    .trim();

  return { toolCalls, cleanedContent };
}

// ---------------------------------------------------------------------------
// Anthropic model-id helpers
// ---------------------------------------------------------------------------

/**
 * Strip the `anthropic:` or `anthropic/` prefix from an Anthropic model identifier.
 * Single canonical location, imported by anthropic.ts and anthropic-messages-provider.ts.
 */
export function normalizeAnthropicModel(model: string): string {
  if (model.startsWith('anthropic:')) return model.slice('anthropic:'.length);
  if (model.startsWith('anthropic/')) return model.slice('anthropic/'.length);
  return model;
}

// ---------------------------------------------------------------------------
// Shared helper
// ---------------------------------------------------------------------------

type ReadArguments = { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly reason: string };

function readToolCallArguments(raw: string, context: ToolArgumentParseContext): ReadArguments {
  if (raw.trim().length === 0) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    // A model that writes `null` for a no-argument call means "no arguments".
    if (parsed === null) return { ok: true, value: {} };
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn('tool-formats: tool arguments are not a JSON object', {
        provider: context.provider,
        toolName: context.toolName,
        callId: context.callId,
      });
      return { ok: false, reason: 'the arguments are not a JSON object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    logger.warn('tool-formats: failed to parse JSON tool arguments', {
      error: summarizeError(err),
      provider: context.provider,
      toolName: context.toolName,
      callId: context.callId,
    });
    return { ok: false, reason: `the arguments are not valid JSON (${summarizeError(err)})` };
  }
}

/** The arguments of a call, or undefined when they cannot be read. */
export function parseToolCallArguments(
  raw: string,
  context: ToolArgumentParseContext = {},
): Record<string, unknown> | undefined {
  const read = readToolCallArguments(raw, context);
  return read.ok ? read.value : undefined;
}

/**
 * The fields of a call built from raw argument text. Arguments that cannot be read give empty
 * arguments and an `argumentError`, so the call is answered with that error and the model can
 * repair it, rather than vanishing and ending the turn as if nothing had been asked.
 */
export function toolCallArgumentFields(
  raw: string,
  context: ToolArgumentParseContext = {},
): Pick<ToolCall, 'arguments' | 'argumentError'> {
  const read = readToolCallArguments(raw, context);
  return read.ok ? { arguments: read.value } : { arguments: {}, argumentError: `Tool call '${context.toolName ?? 'unknown'}' was not run: ${read.reason}. Send the call again with a JSON object of arguments.` };
}
