/** Codex can write the summary of a long conversation while it goes on working. It does so only when it is told to. */
import { record, words, type Fields } from './fields.ts';

/** 0.163 was the first that can be told when to begin, but not all of its early builds can. */
const FIRST_MINOR_VERSION = 164;

/**
 * How full the model's memory is when the summary is begun. Codex goes over to it as soon as it is written, so
 * its own 65 would leave a third of the memory unused. At 90 it stops and waits for the summary.
 */
const BEGIN_AT_PERCENT = 85;

/** Whether this Codex can be told, by what it calls itself: `GoodVibes/0.180.0 (...)`. */
export function canShortenInBackground(userAgent: unknown): boolean {
  const [, major, minor] = /^[^/]*\/(\d+)\.(\d+)\./.exec(words(userAgent) ?? '') ?? [];
  return Number(major) > 0 || Number(minor) >= FIRST_MINOR_VERSION;
}

/** What the thread is told, beside the user's own settings of Codex; what these say about it stays. */
export function shorteningSettings(userConfig: Fields | undefined): Fields {
  if (!userConfig || record(userConfig['features'])?.['async_compaction'] !== undefined) return {};
  // With a limit of the user's own, 85 can come after it. The 65 of Codex is the better guess then.
  const hasOwnLimit = typeof userConfig['model_auto_compact_token_limit'] === 'number';
  return {
    'features.async_compaction': {
      enabled: true,
      ...(hasOwnLimit ? {} : { model_async_compact_threshold_percent: BEGIN_AT_PERCENT }),
    },
  };
}
