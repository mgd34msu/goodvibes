import { splitCommandOption } from './cli-arguments.js';
import { commandJsonOrText as formatJsonOrText } from './cli-output.js';
import type { CliCommandOutput } from './cli-types.js';
import { stripAllAnsi } from './ansi-sanitize.js';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parseMarketplaceIndex,
  fetchAndVerifyBundle,
  fetchPinnedPublicText,
  readBundleArchive,
  validateCapabilityBundleManifest,
  planBundleActivation,
  installVerifiedBundle,
  listInstalledEcosystemEntries,
  uninstallEcosystemCatalogEntry,
  BundlePinRefusal,
  type PinnedBundleSource,
  type PinnedMarketplaceIndexEntry,
  type BundleActivationPlan,
  type EcosystemInstallReceipt,
} from '@goodvibes/engine/platform/platform/runtime/ecosystem';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';

// ---------------------------------------------------------------------------
// `<binary> plugin bundles browse|install|uninstall|list`, the capability-bundle
// marketplace surface of both terminal apps, over the platform's SHA-256-pinned
// bundle distribution (platform/runtime/ecosystem): parseMarketplaceIndex,
// fetchAndVerifyBundle, planBundleActivation. There is deliberately NO flag
// that bypasses a pin mismatch, `install` either verifies or refuses; `--yes`
// only confirms an ALREADY-verified activation plan, it never substitutes for
// the pin. A confirmed install unpacks the verified archive into the same
// install directories, receipts, backups and rollback the catalog uses; the
// receipt carries the pin and the grant the plugin loader enforces.
// ---------------------------------------------------------------------------

/** What the command reads from the process it runs in. */
export interface PluginBundlesRuntime {
  readonly cli: { readonly flags: { readonly outputFormat?: string | undefined } };
  readonly workingDirectory: string;
  readonly homeDirectory: string;
}

export interface PluginBundlesOptions {
  /** The program name usage lines and undo hints print (`goodvibes`, `goodvibes-agent`). */
  readonly binary: string;
  /** The owner confirmed the activation plan (`--yes`). */
  readonly confirmed: boolean;
  /** A product's own way back to the previous install, printed beside uninstall. */
  readonly rollbackHint?: ((receipt: EcosystemInstallReceipt) => string) | undefined;
  /** Custom hint describing how to raise a bundle's trust tier. */
  readonly trustHint?: ((id: string) => string) | undefined;
}

function fail(runtime: PluginBundlesRuntime, code: string, error: string, exitCode: number): CliCommandOutput {
  return {
    output: formatJsonOrText(runtime, { ok: false, code, error }, error),
    exitCode,
  };
}

const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const INDEX_FETCH_TIMEOUT_MS = 30_000;
const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/** Strip ANSI/VT500 escape sequences, C0/C1 controls, and Unicode bidi overrides from untrusted CLI fields. */
function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** A source is a git remote when a ref is given, an http(s) URL, or a file path. */
function inferSourceKind(ref: string, gitRef: string | undefined): PinnedBundleSource['kind'] {
  if (gitRef !== undefined) return 'git';
  return /^https?:\/\//i.test(ref) ? 'url' : 'file';
}

function ecosystemPaths(runtime: PluginBundlesRuntime): { cwd: string; homeDir: string } {
  return { cwd: runtime.workingDirectory, homeDir: runtime.homeDirectory };
}

async function readIndexBytes(ref: string, workingDirectory: string): Promise<string> {
  if (inferSourceKind(ref, undefined) === 'url') {
    return fetchPinnedPublicText(ref, { maxBytes: MAX_INDEX_BYTES, timeoutMs: INDEX_FETCH_TIMEOUT_MS });
  }
  const filePath = resolve(workingDirectory, ref);
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`marketplace index '${sanitizeCliText(ref)}' is not a regular file`);
    if (stat.size > MAX_INDEX_BYTES) throw new Error(`marketplace index '${sanitizeCliText(ref)}' exceeds the ${MAX_INDEX_BYTES}-byte limit`);
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

function summarizeCapabilities(summary: PinnedMarketplaceIndexEntry['capabilities']): string {
  const parts = [
    `tools:${summary.toolCount}`,
    `hooks:${summary.hookCount}`,
    `configDomains:${summary.configDomainCount}`,
    `channels:${summary.channelCount}`,
  ];
  if (summary.runtime.length > 0) parts.push(`runtime:${summary.runtime.map(sanitizeCliText).join('+')}`);
  if (summary.highRisk) parts.push('HIGH-RISK');
  return parts.join(' ');
}

async function handleBrowse(runtime: PluginBundlesRuntime, options: PluginBundlesOptions, ref: string | undefined): Promise<CliCommandOutput> {
  if (!ref) return fail(runtime, 'usage', `Usage: ${options.binary} plugin bundles browse <index-url-or-file>`, 2);
  const safeRef = sanitizeCliText(ref);
  let raw: string;
  try {
    raw = await readIndexBytes(ref, runtime.workingDirectory);
  } catch (error) {
    return fail(runtime, 'index_read_failed', `Could not read marketplace index '${safeRef}': ${sanitizeCliText(summarizeError(error))}`, 1);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return fail(runtime, 'index_invalid_json', `Marketplace index at '${safeRef}' is not valid JSON: ${sanitizeCliText(summarizeError(error))}`, 1);
  }
  const result = parseMarketplaceIndex(value);
  if (!result.ok) {
    return {
      output: formatJsonOrText(
        runtime,
        result,
        [
          `Marketplace index at '${safeRef}' was refused (a governed index requires a SHA-256 pin + capability summary on every entry):`,
          ...result.errors.map((e) => `  - ${sanitizeCliText(e)}`),
        ].join('\n'),
      ),
      exitCode: 1,
    };
  }
  const { bundles } = result.index;
  if (bundles.length === 0) {
    return { output: formatJsonOrText(runtime, result.index, `Marketplace index at '${safeRef}': no bundles listed.`), exitCode: 0 };
  }
  const lines = [`Marketplace index at '${safeRef}' (${bundles.length} bundle${bundles.length === 1 ? '' : 's'}):`];
  for (const entry of bundles) {
    lines.push(
      `  ${sanitizeCliText(entry.id)}: ${sanitizeCliText(entry.name)} v${sanitizeCliText(entry.version)} (${sanitizeCliText(entry.kind)})`,
      `    ${sanitizeCliText(entry.summary)}`,
      `    capabilities: ${summarizeCapabilities(entry.capabilities)}`,
      `    pin: sha256:${sanitizeCliText(entry.source.sha256)} (${sanitizeCliText(entry.source.kind)}: ${sanitizeCliText(entry.source.location)})`,
    );
  }
  return { output: formatJsonOrText(runtime, result.index, lines.join('\n')), exitCode: 0 };
}

/** Render an activation plan (granted capabilities, withheld/quarantined ones) for confirmation. */
function renderPlan(plan: BundleActivationPlan, committed: boolean, options: PluginBundlesOptions): string {
  const safeId = sanitizeCliText(plan.manifest.id);
  const safeVersion = sanitizeCliText(plan.manifest.version);
  const safeKind = sanitizeCliText(plan.manifest.kind);
  const lines = [
    `${committed ? 'Installed' : 'Activation plan (preview; re-run with --yes to install it)'}: ${safeId} v${safeVersion} (${safeKind})`,
    `  trust tier: ${sanitizeCliText(plan.trustTier)}`,
    `  declared runtime capabilities: ${plan.manifest.capabilities.runtime.map(sanitizeCliText).join(', ') || 'none'}`,
    `  declared tools: ${plan.manifest.capabilities.tools.map(sanitizeCliText).join(', ') || 'none'}`,
    `  declared hooks: ${plan.manifest.capabilities.hooks.map(sanitizeCliText).join(', ') || 'none'}`,
    `  declared configDomains: ${plan.manifest.capabilities.configDomains.map(sanitizeCliText).join(', ') || 'none'}`,
    `  declared channels: ${plan.manifest.capabilities.channels.map(sanitizeCliText).join(', ') || 'none'}`,
    `  granted capabilities: ${plan.capabilityManifest.granted.map(sanitizeCliText).join(', ') || 'none'}`,
  ];
  if (plan.quarantine.required) {
    lines.push(
      `  QUARANTINED: yes; ${plan.quarantine.reason ? sanitizeCliText(plan.quarantine.reason) : 'over-reached its trust tier'}`,
      `  withheld capabilities: ${plan.quarantine.revokedCapabilities.map(sanitizeCliText).join(', ')}`,
    );
  } else if (plan.capabilityManifest.denied.length > 0) {
    const trustHint = options.trustHint
      ? sanitizeCliText(options.trustHint(safeId))
      : `${options.binary} plugin trust ${safeId} limited`;
    lines.push(`  quarantined: no; withheld until its trust tier is limited: ${plan.capabilityManifest.denied.map(sanitizeCliText).join(', ')} (${trustHint})`);
  } else {
    lines.push('  quarantined: no; every declared capability fit the trust tier');
  }
  return lines.join('\n');
}

async function handleInstall(
  runtime: PluginBundlesRuntime,
  options: PluginBundlesOptions,
  ref: string | undefined,
  sha256: string | undefined,
  gitRef: string | undefined,
): Promise<CliCommandOutput> {
  if (!ref || !sha256) {
    return fail(
      runtime,
      'usage',
      `Usage: ${options.binary} plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]  (the pin is required; there is no unpinned install path)`,
      2,
    );
  }
  const safeRef = sanitizeCliText(ref);
  const kind = inferSourceKind(ref, gitRef);
  const location = kind === 'file' ? resolve(runtime.workingDirectory, ref) : ref;
  const source: PinnedBundleSource = { kind, location, sha256, ...(gitRef === undefined ? {} : { ref: gitRef }) };
  let bytes: Uint8Array;
  try {
    const fetched = await fetchAndVerifyBundle(source);
    bytes = fetched.bytes;
  } catch (error) {
    if (error instanceof BundlePinRefusal) {
      return {
        output: formatJsonOrText(runtime, { ok: false, source, verification: error.verification }, `Refused: ${sanitizeCliText(error.message)}`),
        exitCode: 1,
      };
    }
    return fail(runtime, 'fetch_failed', `Could not fetch bundle from '${safeRef}': ${sanitizeCliText(summarizeError(error))}`, 1);
  }
  let archive: ReturnType<typeof readBundleArchive>;
  try {
    archive = readBundleArchive(bytes);
  } catch (error) {
    return fail(runtime, 'archive_invalid', `Bundle at '${safeRef}' was refused: ${sanitizeCliText(summarizeError(error))}`, 1);
  }
  const validation = validateCapabilityBundleManifest(archive.manifest);
  if (!validation.ok) {
    return {
      output: formatJsonOrText(
        runtime,
        validation,
        [`Bundle manifest at '${safeRef}' was refused:`, ...validation.errors.map((e) => `  - ${sanitizeCliText(e)}`)].join('\n'),
      ),
      exitCode: 1,
    };
  }
  const plan = planBundleActivation(validation.manifest);
  // --yes installs the plan as shown, quarantine included: the withheld
  // capabilities stay withheld in the receipt, so a script or agent that
  // passed --yes gets the same install a person at a terminal would.
  const committed = options.confirmed;
  if (!committed) return { output: formatJsonOrText(runtime, { ok: true, committed, plan }, renderPlan(plan, false, options)), exitCode: 0 };
  const { manifest } = plan;
  const installed = installVerifiedBundle({
    id: manifest.id, kind: manifest.kind, name: manifest.name, version: manifest.version, description: manifest.description,
    ...(manifest.author ? { author: manifest.author } : {}),
    files: archive.files,
    grant: {
      source,
      trustTier: plan.trustTier,
      granted: [...plan.capabilityManifest.granted],
      withheld: [...plan.capabilityManifest.denied],
      quarantined: plan.quarantine.required,
      tools: [...manifest.capabilities.tools],
      hooks: [...manifest.capabilities.hooks],
      configDomains: [...manifest.capabilities.configDomains],
      channels: [...manifest.capabilities.channels],
    },
  }, ecosystemPaths(runtime));
  if (!installed.ok) return { output: formatJsonOrText(runtime, { ok: false, error: installed.error }, sanitizeCliText(installed.error)), exitCode: 1 };
  const safeId = sanitizeCliText(manifest.id);
  const uninstall = `${options.binary} plugin bundles uninstall ${safeId}`;
  const undo = options.rollbackHint ? `${uninstall} (or ${sanitizeCliText(options.rollbackHint(installed.receipt))})` : uninstall;
  const text = `${renderPlan(plan, true, options)}\n  installed at: ${sanitizeCliText(installed.receipt.targetPath)}\n  undo: ${undo}`;
  return { output: formatJsonOrText(runtime, { ok: true, committed, plan, receipt: installed.receipt }, text), exitCode: 0 };
}

function installedBundles(runtime: PluginBundlesRuntime): EcosystemInstallReceipt[] {
  const paths = ecosystemPaths(runtime);
  return (['plugin', 'skill', 'hook-pack', 'policy-pack'] as const)
    .flatMap((kind) => listInstalledEcosystemEntries(kind, paths))
    .filter((receipt) => receipt.bundle !== undefined);
}

function handleList(runtime: PluginBundlesRuntime): CliCommandOutput {
  const receipts = installedBundles(runtime);
  if (receipts.length === 0) {
    return { output: formatJsonOrText(runtime, receipts, 'No capability bundles installed.'), exitCode: 0 };
  }
  const lines = [`Installed capability bundles (${receipts.length}):`];
  for (const receipt of receipts) {
    const grant = receipt.bundle!;
    lines.push(
      `  ${sanitizeCliText(receipt.entry.id)}: ${sanitizeCliText(receipt.entry.name)} v${sanitizeCliText(receipt.entry.version ?? '?')} (${sanitizeCliText(receipt.kind)}, ${sanitizeCliText(receipt.scope)})`,
      `    installedAt: ${new Date(receipt.installedAt).toISOString()} at ${sanitizeCliText(receipt.targetPath)}`,
      `    source: ${sanitizeCliText(grant.source.kind)}:${sanitizeCliText(grant.source.location)}${grant.source.ref ? `@${sanitizeCliText(grant.source.ref)}` : ''} (sha256:${sanitizeCliText(grant.source.sha256)})`,
      `    granted: ${grant.granted.map(sanitizeCliText).join(', ') || 'none'}; quarantined: ${grant.quarantined ? `yes (withheld: ${grant.withheld.map(sanitizeCliText).join(', ')})` : 'no'}`,
    );
  }
  return { output: formatJsonOrText(runtime, receipts, lines.join('\n')), exitCode: 0 };
}

/** Removes an installed bundle, found by its id among the bundle receipts (kind and scope come from the receipt). */
function handleUninstall(runtime: PluginBundlesRuntime, options: PluginBundlesOptions, id: string | undefined): CliCommandOutput {
  if (!id) return fail(runtime, 'usage', `Usage: ${options.binary} plugin bundles uninstall <id>`, 2);
  const safeId = sanitizeCliText(id);
  const matches = installedBundles(runtime).filter((receipt) => receipt.entry.id === id);
  if (matches.length === 0) {
    return { output: formatJsonOrText(runtime, { ok: false, error: 'not_installed', id }, `No capability bundle '${safeId}' is installed. ${options.binary} plugin bundles list shows the installed ones.`), exitCode: 1 };
  }
  if (matches.length > 1) {
    const found = matches.map((receipt) => `${sanitizeCliText(receipt.kind)} (${sanitizeCliText(receipt.scope)})`).join(', ');
    return { output: formatJsonOrText(runtime, { ok: false, error: 'ambiguous', id, matches: matches.map((receipt) => ({ kind: receipt.kind, scope: receipt.scope })) }, `More than one bundle is installed as '${safeId}': ${found}. Remove the one you mean from its install directory.`), exitCode: 1 };
  }
  const receipt = matches[0]!;
  const removed = uninstallEcosystemCatalogEntry(receipt.kind, receipt.entry.id, { ...ecosystemPaths(runtime), scope: receipt.scope });
  if (!removed.ok) return { output: formatJsonOrText(runtime, { ok: false, error: removed.error }, sanitizeCliText(removed.error)), exitCode: 1 };
  return { output: formatJsonOrText(runtime, { ok: true, id, kind: receipt.kind, scope: receipt.scope, removedPath: removed.removedPath }, `Uninstalled capability bundle ${safeId} (${sanitizeCliText(receipt.kind)}, ${sanitizeCliText(receipt.scope)}) from ${sanitizeCliText(removed.removedPath)}.`), exitCode: 0 };
}

/** `<binary> plugin bundles ...`: `args` are the words after `bundles`. */
export async function handlePluginBundlesCommand(runtime: PluginBundlesRuntime, args: readonly string[], options: PluginBundlesOptions): Promise<CliCommandOutput> {
  const ddIndex = args.indexOf('--');
  const optionTokens = ddIndex >= 0 ? args.slice(0, ddIndex) : args;
  const literalTokens = ddIndex >= 0 ? args.slice(ddIndex + 1) : [];
  const preLiteralPositionals: string[] = [];
  let sha256: string | undefined;
  let gitRef: string | undefined;
  let yesFlag = false;
  for (let i = 0; i < optionTokens.length; i++) {
    const token = optionTokens[i]!;
    if (token === '--yes' || token === '-y') {
      yesFlag = true;
      continue;
    }
    const { name, value } = splitCommandOption(token);
    if (name === '--sha256' || name === '--ref') {
      if (name === '--sha256' && sha256 !== undefined) {
        return fail(runtime, 'usage', '--sha256 may only be given once.', 2);
      }
      if (name === '--ref' && gitRef !== undefined) {
        return fail(runtime, 'usage', '--ref may only be given once.', 2);
      }
      let resolved: string;
      if (value !== undefined) {
        if (value.length === 0) return fail(runtime, 'usage', `${name} requires a value.`, 2);
        resolved = value;
      } else {
        const next = optionTokens[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          return fail(runtime, 'usage', `${name} requires a value.`, 2);
        }
        resolved = next;
        i += 1;
      }
      if (name === '--sha256') sha256 = resolved;
      else gitRef = resolved;
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      return fail(runtime, 'usage', `Unknown option: ${sanitizeCliText(token)}`, 2);
    }
    preLiteralPositionals.push(token);
  }
  const [sub, ...restPositionals] = preLiteralPositionals;
  const positionals = [...restPositionals, ...literalTokens];
  const effectiveOptions: PluginBundlesOptions = yesFlag && !options.confirmed ? { ...options, confirmed: true } : options;
  if (sub === 'browse') {
    if (sha256 !== undefined || gitRef !== undefined || yesFlag || positionals.length !== 1) {
      return fail(runtime, 'usage', `Usage: ${options.binary} plugin bundles browse <index-url-or-file>`, 2);
    }
    return handleBrowse(runtime, effectiveOptions, positionals[0]);
  }
  if (sub === 'install') {
    if (positionals.length !== 1) {
      return fail(
        runtime,
        'usage',
        `Usage: ${options.binary} plugin bundles install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]  (the pin is required; there is no unpinned install path)`,
        2,
      );
    }
    return handleInstall(runtime, effectiveOptions, positionals[0], sha256, gitRef);
  }
  if (sub === 'uninstall' || sub === 'remove') {
    if (sha256 !== undefined || gitRef !== undefined || yesFlag || positionals.length !== 1) {
      return fail(runtime, 'usage', `Usage: ${options.binary} plugin bundles uninstall <id>`, 2);
    }
    return handleUninstall(runtime, effectiveOptions, positionals[0]);
  }
  if (sub === 'list') {
    if (sha256 !== undefined || gitRef !== undefined || yesFlag || positionals.length !== 0) {
      return fail(runtime, 'usage', `Usage: ${options.binary} plugin bundles list`, 2);
    }
    return handleList(runtime);
  }
  return fail(
    runtime,
    'usage',
    `Usage: ${options.binary} plugin bundles browse <index-url-or-file>|install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]|uninstall <id>|list`,
    2,
  );
}
