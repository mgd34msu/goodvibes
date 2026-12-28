/**
 * The version of a plugin or a pack that ran last. When a newer one is installed over it, its files stay in a folder beside
 * the new ones, and what it was trusted with in the trust store, until a newer version has started. So it runs again when the
 * newer one doesn't start, also after GoodVibes itself has started again.
 */
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { doInSteps, removeTree } from '@goodvibes/sandbox';
import { keptName, swapNames } from './bundle-swap.ts';
import type { BundleKind } from './bundles.ts';
import { resolveConfinedInstallDir } from './confinement.ts';
import {
  MAX_MANIFEST_BYTES,
  PluginTrustStore,
  snapshotInSteps,
  type CapturedPluginDirectorySnapshot,
  type PluginTrustTier,
  type RanLastTrust,
} from './trust.ts';

export interface PluginPlaces {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
}

export interface KeptVersion {
  readonly tier: RanLastTrust['tier'];
  /** Its folder is the one with the kept files. */
  readonly snapshot: CapturedPluginDirectorySnapshot;
}

function removeKept({ ecosystemDir }: PluginPlaces, kind: BundleKind, id: string): void {
  const bundles = join(ecosystemDir, 'bundles');
  const kept = join(bundles, keptName(`${kind}-${id}`));
  if (!existsSync(kept)) return;
  // `finishSwaps` deletes what has this name, so also what is left when this is cut off.
  const gone = join(bundles, swapNames(`${kind}-${id}`).before);
  renameSync(kept, gone);
  void removeTree(gone).catch(() => { /* See above. */ });
}

/** This version has started, so the one before it isn't needed any more. */
export function noteRuns(places: PluginPlaces, kind: BundleKind, id: string, tier: PluginTrustTier, contentDigest: string): void {
  if (tier === 'untrusted') return;
  try {
    new PluginTrustStore(places.trustStorePath).noteRan(id, kind, { tier, contentDigest });
    removeKept(places, kind, id);
  } catch {
    // It runs all the same. It only can't come back after a restart when a newer version doesn't start.
  }
}

/** The one that ran last isn't to run again: it was stopped, broke down by itself or lost its rights. */
export function forgetRan(places: PluginPlaces, kind: BundleKind, id: string): void {
  try {
    new PluginTrustStore(places.trustStorePath).noteRan(id, kind, undefined);
    removeKept(places, kind, id);
  } catch {
    // Without its note the files alone bring nothing back.
  }
}

/** The version whose files were kept, when they are still those that ran. */
export async function keptVersion(
  places: PluginPlaces,
  kind: BundleKind,
  id: string,
  mainFile: string,
  shouldCapture: (relPosix: string, size: number) => boolean,
): Promise<KeptVersion | undefined> {
  const folder = resolveConfinedInstallDir(places.ecosystemDir, join(places.ecosystemDir, 'bundles', keptName(`${kind}-${id}`)));
  if (!folder) return undefined;
  const ran = new PluginTrustStore(places.trustStorePath).getTrust(id, kind)?.ranLast;
  try {
    const snapshot = ran && await doInSteps(snapshotInSteps(folder, mainFile, { maxFileBytes: MAX_MANIFEST_BYTES, shouldCapture }));
    if (snapshot && snapshot.aggregateDigest === ran.contentDigest) return { tier: ran.tier, snapshot };
  } catch {
    // They can't be read.
  }
  forgetRan(places, kind, id);
  return undefined;
}
