import { nameForModels, ownToolName, toolForModels, type CoreToolDefinition } from '@goodvibes/tools-core';
import type { ParsedLlmResponse, WireMessage } from './wire-shared.ts';

function inModelNames(message: WireMessage): WireMessage {
  if (message.toolCalls === undefined && message.toolName === undefined) return message;
  return {
    ...message,
    ...(message.toolName !== undefined ? { toolName: nameForModels(message.toolName) } : {}),
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call, name: nameForModels(call.name) })) } : {}),
  };
}

/** Sends a request in which tools go by names every provider takes. The answer has their own names again. */
export async function callWithModelNames(
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  call: (messages: readonly WireMessage[], tools: readonly CoreToolDefinition[]) => Promise<ParsedLlmResponse>,
): Promise<ParsedLlmResponse> {
  const answer = await call(messages.map(inModelNames), tools.map(toolForModels));
  if (answer.toolCalls.length === 0) return answer;
  // A tool that has gone can still be called from what the conversation holds.
  const known = new Set([
    ...tools.map((tool) => tool.name),
    ...messages.flatMap((message) => message.toolCalls?.map((made) => made.name) ?? []),
  ]);
  return { ...answer, toolCalls: answer.toolCalls.map((made) => ({ ...made, name: ownToolName(made.name, known) })) };
}
