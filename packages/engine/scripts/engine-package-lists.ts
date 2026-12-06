/**
 * Lists that two or more package scripts must agree on, kept in one place so a
 * one-sided edit cannot make a gate fail or a build delete a shipped file.
 */

/**
 * Platform modules with an `index.ts` that are deliberately NOT part of the
 * published surface, each with the reason it is unreachable by design.
 *
 * A module belongs here when consumers reach its behaviour through the control
 * plane rather than by importing it, the daemon owns the instance, and handing
 * out the class would invite a second one.
 */
export const INTENTIONALLY_INTERNAL: Readonly<Record<string, string>> = {
  'channel-profiles': 'daemon-owned registry; consumers reach it through the channel-profiles.* verbs',
  checkin: 'daemon-owned scheduler; consumers configure it through checkin.* config keys and verbs',
  principals: 'daemon-owned principal identity registry; consumers reach it through the principals.* verbs (client-facing types ship on ./platform/platform/principals/types)',
  push: 'daemon-owned subscription store; consumers reach it through the push.* verbs',
};

/**
 * Plain JavaScript assets, relative to `platform/src`, that `prepare:engine`
 * copies into `platform/dist`. They carry a tsc output suffix (`.mjs`) without
 * being tsc output, so the build's orphan sweep must leave them alone.
 *
 * `browser-host.mjs` is the Node process platform/browser spawns to attach to a
 * browser over CDP, Bun's node:http client never raises the upgrade event for
 * a 101 response, so the handshake has to happen in real Node. tsc only emits
 * what it compiles, so a hand-written .mjs asset would exist in src and be
 * absent from the published package, and every attach would fail with "the
 * browser host script is missing". Copying it after the build puts it exactly
 * where browserHostScriptPath looks first.
 */
export const RUNTIME_ASSETS: readonly string[] = ['platform/browser/browser-host.mjs'];

/**
 * Hand-written declarations, relative to `platform/src`, that `prepare:engine`
 * copies into `platform/dist`. They carry a tsc output suffix without being tsc
 * output, so the build's orphan sweep must leave them alone.
 */
export const AMBIENT_DECLARATIONS: readonly string[] = ['platform/types/sql-js.d.ts'];
