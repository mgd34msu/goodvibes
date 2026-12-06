import { BrowserDecisionPolicy } from '@goodvibes/engine/platform/browser/decision-policy';
import { subscribeActiveRoute } from './active-route';
import { subscribeClientLifetime } from './client-lifetime';

/** Observation only; the daemon independently owns execution policy. */
export const browserDecisionPolicy = new BrowserDecisionPolicy();
subscribeClientLifetime(() => browserDecisionPolicy.reset());
subscribeActiveRoute(() => browserDecisionPolicy.reset());
