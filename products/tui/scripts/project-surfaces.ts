import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPinnedWorkspaceVersion } from '@goodvibes/engine/toolchain';
import { getPeerContract } from '@goodvibes/engine/platform/contracts';
import { GatewayMethodCatalog, buildOperatorContract } from '@goodvibes/engine/platform/platform/control-plane';
import { getKnowledgeGraphqlSchemaText, renderKnowledgeSchemaSql } from '@goodvibes/engine/platform/platform/knowledge';
import { PLACES } from '@goodvibes/engine/terminal-shell/places';
import { collectCommandReferenceEntries, renderCommandReferenceMarkdown } from '../src/input/command-reference.ts';

const ROOT = join(import.meta.dir, '..');

function toSerializable(value: unknown, stack = new Map<object, string>(), path = '$'): unknown {
  if (!value || typeof value !== 'object') return value;
  const prior = stack.get(value as object);
  if (prior) {
    return { $ref: prior };
  }
  const next = new Map(stack);
  next.set(value as object, path);
  if (Array.isArray(value)) {
    return value.map((entry, index) => toSerializable(entry, next, `${path}[${index}]`));
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      toSerializable(entry, next, `${path}.${key}`),
    ]),
  );
}

function writeJsonArtifact(outputDir: string, name: string, value: unknown): void {
  const target = join(outputDir, name);
  const normalized = JSON.stringify(toSerializable(value), null, 2);
  writeFileSync(target, `${normalized}\n`, 'utf8');
}

function writeTextArtifact(outputDir: string, name: string, value: string): void {
  writeFileSync(join(outputDir, name), value.endsWith('\n') ? value : `${value}\n`, 'utf8');
}

function readRequiredExactSemver(value: unknown, label: string): string {
  if (!isPinnedWorkspaceVersion(value)) {
    throw new Error(`${label} must be a pinned semantic version, such as 3.0.0 or 3.0.0-dev.0.`);
  }
  return value;
}

export function syncVersionSurfaces(root = ROOT): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    readonly version?: unknown;
  };
  const version = readRequiredExactSemver(pkg.version, 'package.json version');

  // The product ships src/version.ts, so a missing one means the root is wrong.
  const versionTsPath = join(root, 'src', 'version.ts');
  if (!existsSync(versionTsPath)) {
    throw new Error(`${versionTsPath} does not exist; ${root} is not the TUI product directory.`);
  }
  let versionTs = readFileSync(versionTsPath, 'utf8');
  const versionFallbackPattern = /let _version = '[^']*'/;
  if (!versionFallbackPattern.test(versionTs)) {
    throw new Error('src/version.ts is missing the _version fallback literal.');
  }
  versionTs = versionTs.replace(versionFallbackPattern, `let _version = '${version}'`);
  writeFileSync(versionTsPath, versionTs);
  console.log(`prebuild: src/version.ts fallback -> ${version}`);

  return version;
}

export function syncFoundationArtifacts(root = ROOT): void {
  const outputDir = join(root, 'docs', 'foundation-artifacts');

  mkdirSync(outputDir, { recursive: true });

  const operatorContract = buildOperatorContract(new GatewayMethodCatalog());
  const peerContract = getPeerContract();

  writeJsonArtifact(outputDir, 'operator-contract.json', operatorContract);
  writeJsonArtifact(outputDir, 'peer-contract.json', peerContract);
  writeTextArtifact(outputDir, 'knowledge-graphql.graphql', getKnowledgeGraphqlSchemaText());
  writeTextArtifact(outputDir, 'knowledge-store.sql', renderKnowledgeSchemaSql());

  console.log(`foundation artifacts written to ${outputDir}`);
}

/**
 * Generate docs/commands-reference.md from the live slash-command and Places registries.
 * Rewritten by `scripts/prebuild.ts` (run it by hand) and by `bun run docs:commands`.
 * Nothing runs it on a plain build, so rerun it after changing a command or place.
 */
export function syncCommandReference(root = ROOT): void {
  const markdown = renderCommandReferenceMarkdown(collectCommandReferenceEntries(), PLACES);
  const target = join(root, 'docs', 'commands-reference.md');
  writeFileSync(target, markdown, 'utf8');
  console.log(`command reference written to ${target}`);
}

export function syncProjectSurfaces(root = ROOT): string {
  const version = syncVersionSurfaces(root);
  syncFoundationArtifacts(root);
  syncCommandReference(root);
  console.log(`prebuild: done (v${version})`);
  return version;
}
