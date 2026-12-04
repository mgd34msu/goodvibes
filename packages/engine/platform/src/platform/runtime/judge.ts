/**
 * The engine's door to the one judgment request. A decision site names its
 * battery, the state, how to settle the readings and its fallback; this
 * supplies the installed port and the operation's decision-model policy, so
 * No decision model set and a missing port take the fallback at
 * once without a request or a decision-log write.
 */
import {
  judge as judgeWithPort,
  judgeSome as judgeSomeWithPort,
  type BatteryItems,
  type DecisionTruth,
  type JudgeOptions,
  type JudgeSomeOptions,
  type JudgeOutcome,
  type JudgmentPort,
} from '@goodvibes/judgment';
import { DecisionModelsDisabledError, JudgmentPortMissingError, judgmentPort } from '@goodvibes/engine/errors';
import { isClassicOperation } from './decision-policy.js';

export {
  createJudgeCache,
  forgetProcessJudgments,
  type BandedReadings,
  type PartialBandedReadings,
  type JudgeCache,
  type JudgeCacheOption,
  type JudgeCacheScope,
  type JudgeFallbackReason,
  type JudgeOutcome,
} from '@goodvibes/judgment';

export interface EngineJudgeOptions<Items extends BatteryItems, R> extends Omit<JudgeOptions<Items, R>, 'port' | 'off'> {
  /** A port to ask instead of the installed one (a composition that owns its own). */
  readonly port?: JudgmentPort;
}

export interface EngineJudgeSomeOptions<Items extends BatteryItems, R> extends Omit<JudgeSomeOptions<Items, R>, 'port' | 'off'> {
  /** A port to ask instead of the installed one (a composition that owns its own). */
  readonly port?: JudgmentPort;
}

/** The installed port, or undefined with the reason the fallback applies. */
function installedPort(site: string): { readonly port: JudgmentPort } | { readonly off: boolean } {
  try { return { port: judgmentPort(site) }; }
  catch (error) {
    if (error instanceof DecisionModelsDisabledError) return { off: true };
    if (error instanceof JudgmentPortMissingError) return { off: false };
    throw error;
  }
}

/**
 * Asks one battery about one state, with a deadline only when the caller sets
 * one (the request otherwise ends when the decision server answers, errors or
 * the connection fails), an optional cache and a fallback. Resolves
 * with the value and where it came from; rejects only when the caller's
 * signal is aborted or `settle` throws.
 */
export function judge<const Items extends BatteryItems, R>(o: EngineJudgeOptions<Items, R>): Promise<JudgeOutcome<R>> {
  if (o.port === undefined && isClassicOperation()) return judgeWithPort({ ...o, port: undefined, off: true });
  const resolved = o.port === undefined ? installedPort(o.site) : { port: o.port };
  return 'port' in resolved
    ? judgeWithPort({ ...o, port: resolved.port })
    : judgeWithPort({ ...o, port: undefined, off: resolved.off });
}

/**
 * Passively attach post-hoc ground truth (`owner` feedback or deterministic
 * runtime `outcome`) to a previously logged Jev decision entry for online
 * calibration and drift monitoring. Strictly measurement-only: never blocks,
 * never throws, and never alters any runtime authority or control flow.
 */
export function recordDecisionTruth(
  decisionId: string | undefined,
  truth: DecisionTruth,
  options: { readonly port?: JudgmentPort | undefined; readonly site?: string | undefined } = {},
): boolean {
  if (!decisionId || truth.checks.length === 0) return false;
  try {
    let port = options.port;
    if (port === undefined) {
      if (isClassicOperation()) return false;
      const resolved = installedPort(options.site ?? 'engine.observe.truth');
      if (!('port' in resolved)) return false;
      port = resolved.port;
    }
    if (!port.recorder?.recordTruth) return false;
    port.recorder.recordTruth(decisionId, truth);
    return true;
  } catch {
    return false;
  }
}

/** `judge` asking only `only`; `settle` receives readings for those questions alone. */
export function judgeSome<const Items extends BatteryItems, R>(o: EngineJudgeSomeOptions<Items, R>): Promise<JudgeOutcome<R>> {
  if (o.port === undefined && isClassicOperation()) return judgeSomeWithPort({ ...o, port: undefined, off: true });
  const resolved = o.port === undefined ? installedPort(o.site) : { port: o.port };
  return 'port' in resolved
    ? judgeSomeWithPort({ ...o, port: resolved.port })
    : judgeSomeWithPort({ ...o, port: undefined, off: resolved.off });
}
