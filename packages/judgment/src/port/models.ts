import { unrefTimer } from '@goodvibes/sandbox';
import { APIError, type ModelCard } from './wire-types.ts';
import { requestWithoutDeadline, toJudgmentError } from './client.ts';
import { judgmentAdapter } from './backends.ts';
import { DEFAULT_ATTEMPT_TIMEOUT_MS, validateJudgmentConfig, type JudgmentConfig } from './config.ts';
import { JudgmentError } from './errors.ts';

/** The model names an endpoint accepts (GET /v1/models). */
export interface ModelCatalog {
  list(): Promise<readonly ModelCard[]>;
}

function isTimeoutReason(reason: unknown): boolean {
  return (reason instanceof DOMException && reason.name === 'TimeoutError')
    || (reason instanceof JudgmentError && reason.kind === 'unavailable' && reason.reason === 'deadline-missed');
}

function projectModelCard(entry: unknown, nameField: 'id' | 'name', errorMessage: string): ModelCard {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new JudgmentError('invalid-response', errorMessage, { reason: 'malformed-response' });
  }
  const rec = entry as Record<string, unknown>;
  const rawName = Object.hasOwn(rec, nameField) ? rec[nameField] : undefined;
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    throw new JudgmentError('invalid-response', errorMessage, { reason: 'malformed-response' });
  }
  const rawDescription = Object.hasOwn(rec, 'description') ? rec['description'] : undefined;
  if (rawDescription !== undefined && typeof rawDescription !== 'string') {
    throw new JudgmentError('invalid-response', errorMessage, { reason: 'malformed-response' });
  }
  const rawReleaseDate = Object.hasOwn(rec, 'release_date') ? rec['release_date'] : undefined;
  if (rawReleaseDate !== undefined && typeof rawReleaseDate !== 'string') {
    throw new JudgmentError('invalid-response', errorMessage, { reason: 'malformed-response' });
  }
  return {
    name: rawName,
    description: rawDescription ?? '',
    release_date: rawReleaseDate ?? '',
  };
}

/** A catalog of the models the configured endpoint accepts, with descriptions and release dates. */
export function createModelCatalog(input: JudgmentConfig): ModelCatalog {
  const config = { ...input, endpoint: { ...input.endpoint } };
  validateJudgmentConfig(config);
  return {
    async list() {
      const timeoutMs = config.timeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;
      const timeoutController = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const adapter = judgmentAdapter(config.endpoint);
        // These run endpoints have no System One catalog route. Report the
        // explicitly configured model; an empty date means the server did not
        // report a release date, rather than inventing one for a moving alias.
        if (adapter === 'cloudflare-workers-ai' || adapter === 'laya') {
          return [{ name: config.model, description: `Configured ${adapter} decision model`, release_date: '' }];
        }
        timer = setTimeout(
          () => timeoutController.abort(new DOMException('The model catalog request timed out.', 'TimeoutError')),
          timeoutMs,
        );
        unrefTimer(timer);
        const signal = config.signal ? AbortSignal.any([timeoutController.signal, config.signal]) : timeoutController.signal;
        const parsedBase = new URL(config.endpoint.baseURL);
        const cleanPath = parsedBase.pathname.replace(/\/+$/, '');
        const strippedPath = cleanPath.endsWith('/chat/completions')
          ? cleanPath.slice(0, -'/chat/completions'.length).replace(/\/+$/, '')
          : cleanPath;
        const modelsPath = strippedPath.endsWith('/v1') ? '/models' : '/v1/models';
        const cleanBase = `${parsedBase.origin}${strippedPath}`;
        const catalogConfig = strippedPath === cleanPath
          ? config
          : { ...config, endpoint: { ...config.endpoint, baseURL: cleanBase } };
        const result = await requestWithoutDeadline(catalogConfig, 'GET', modelsPath, signal);
        if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
          const rec = result as Record<string, unknown>;
          if (Object.hasOwn(rec, 'data') && Array.isArray(rec['data'])) {
            return rec['data'].map((entry: unknown) =>
              projectModelCard(entry, 'id', 'the decision endpoint returned an invalid model catalog'));
          }
          if (Object.hasOwn(rec, 'models') && Array.isArray(rec['models'])) {
            return rec['models'].map((entry: unknown) =>
              projectModelCard(entry, 'name', 'the decision endpoint returned an invalid model catalog'));
          }
        }
        throw new JudgmentError('invalid-response', 'the decision endpoint returned an invalid model catalog', {
          reason: 'malformed-response',
        });
      } catch (error) {
        if (config.signal?.aborted) {
          if (isTimeoutReason(config.signal.reason)) {
            throw new JudgmentError('unavailable', 'the model catalog request did not finish within the caller deadline', {
              reason: 'deadline-missed',
            });
          }
          throw new JudgmentError('aborted', 'the judgment call was cancelled');
        }
        if (timeoutController.signal.aborted && !(error instanceof APIError) && !(error instanceof JudgmentError)) {
          throw new JudgmentError('unavailable', `the decision endpoint did not answer within ${timeoutMs} ms`, {
            reason: 'endpoint-timeout',
          });
        }
        throw toJudgmentError(error);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

