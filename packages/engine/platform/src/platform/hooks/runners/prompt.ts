import { retainHookWork } from '../live-work.js';
import type { HookDefinition, HookResult, HookEvent } from '../types.js';
import { logger } from '../../utils/logger.js';
import type { ToolLLM } from '../../config/tool-llm.js';
import { summarizeError } from '../../utils/error-display.js';
import { createHookExecution, hookTimeoutSeconds, type HookExecutionOptions } from '../execution.js';
import { parseHookJsonResponse } from './command.js';

/**
 * Prompt hook runner, sends event data to an LLM via ToolLLM.
 *
 * The hook definition's `prompt` field is a template string.
 * `$ARGUMENTS` is replaced with the JSON-serialised event before
 * the prompt is sent.  The LLM response is parsed as a HookResult
 * JSON object.  When `strictJson` is false and the response is not
 * valid JSON (or is empty), the hook returns `{ ok: true }`.
 * When `strictJson` is true, non-empty invalid JSON or unrecognized
 * decisions fail closed.
 */
export async function run(
  hook: HookDefinition,
  event: HookEvent,
  toolLLM: Pick<ToolLLM, 'chat'> | null,
  options?: HookExecutionOptions & { readonly strictJson?: boolean | undefined },
  strictJson?: boolean,
): Promise<HookResult> {
  if (!toolLLM) {
    return { ok: false, error: 'prompt hook runner is not configured in this runtime' };
  }
  const promptTemplate = hook.prompt;
  if (!promptTemplate) {
    return { ok: false, error: 'prompt hook missing "prompt" field' };
  }

  const strict = strictJson ?? options?.strictJson ?? false;
  const serializedEvent = JSON.stringify(event);
  const resolvedPrompt = promptTemplate.replaceAll('$ARGUMENTS', () => serializedEvent);
  const timeoutSeconds = hookTimeoutSeconds(hook, 'prompt');
  const timeoutMs = timeoutSeconds * 1000;
  const modelOverride = typeof hook.model === 'string' && hook.model.trim().length > 0 ? hook.model.trim() : undefined;

  logger.debug('prompt hook: sending to LLM', {
    event: event.path,
    timeoutMs,
    ...(modelOverride !== undefined ? { model: modelOverride } : {}),
  });

  const execution = createHookExecution(options ?? {}, timeoutSeconds, 'prompt');

  try {
    execution.signal.throwIfAborted();
    // A provider may need time to unwind, or may ignore cancellation. The
    // owned invocation remains pending until that provider actually settles.
    const response = await retainHookWork(toolLLM.chat(resolvedPrompt, {
      signal: execution.signal,
      ...(modelOverride !== undefined ? { model: modelOverride } : {}),
    }));
    execution.signal.throwIfAborted();

    return parseHookJsonResponse(response, strict);
  } catch (err) {
    const message = summarizeError(err);
    logger.error('prompt hook error', { event: event.path, error: message });
    return { ok: false, error: message };
  } finally {
    execution.dispose();
  }
}
