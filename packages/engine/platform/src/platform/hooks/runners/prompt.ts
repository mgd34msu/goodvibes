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
  const resolvedPrompt = promptTemplate.replaceAll('$ARGUMENTS', JSON.stringify(event));
  const timeoutSeconds = hookTimeoutSeconds(hook, 'prompt');
  const timeoutMs = timeoutSeconds * 1000;
  const modelOverride = typeof hook.model === 'string' && hook.model.trim().length > 0 ? hook.model.trim() : undefined;

  logger.debug('prompt hook: sending to LLM', {
    event: event.path,
    timeoutMs,
    ...(modelOverride !== undefined ? { model: modelOverride } : {}),
  });

  let timerId: ReturnType<typeof setTimeout> | undefined;
  const execution = options === undefined ? undefined : createHookExecution(options, timeoutSeconds, 'prompt');

  try {
    let response: string;
    if (execution) {
      execution.signal.throwIfAborted();
      // A provider may need time to unwind, or may ignore cancellation. The
      // owned invocation remains pending until that provider actually settles.
      response = await retainHookWork(toolLLM.chat(resolvedPrompt, {
        signal: execution.signal,
        ...(modelOverride !== undefined ? { model: modelOverride } : {}),
      }));
      execution.signal.throwIfAborted();
    } else {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        if (timeoutMs > 0) timerId = setTimeout(() => {
          reject(new Error(`prompt hook timed out after ${timeoutSeconds}s`));
        }, timeoutMs);
        timerId?.unref?.();
      });
      try {
        const chatPromise = modelOverride !== undefined
          ? toolLLM.chat(resolvedPrompt, { model: modelOverride })
          : toolLLM.chat(resolvedPrompt);
        response = await Promise.race([retainHookWork(chatPromise), timeoutPromise]);
      } finally {
        clearTimeout(timerId);
      }
    }

    return parseHookJsonResponse(response, strict);
  } catch (err) {
    const message = summarizeError(err);
    logger.error('prompt hook error', { event: event.path, error: message });
    return { ok: false, error: message };
  } finally {
    execution?.dispose();
  }
}
