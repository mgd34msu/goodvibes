/**
 * Shared container subcommand resolution, compose option parsing, read-only help verification,
 * and BuildKit build output/cache/metadata host-path extraction for `docker`, `podman`,
 * `nerdctl`, `finch`, `docker-compose`, and `podman-compose`.
 */

import { basename, join } from 'node:path';
import type { FetchArgWordLike } from './fetch-write-flags.ts';
import {
  canDynamicWordBeFlag,
  skipContainerGlobalFlags,
  type GlobHint,
} from './option-flag-specs.ts';

export const CONTAINER_BUILD_RUNTIMES: ReadonlySet<string> = new Set([
  'docker', 'podman', 'nerdctl', 'finch',
]);

export const COMPOSE_READONLY_SUBS: ReadonlySet<string> = new Set([
  'version', 'ps', 'ls', 'images', 'logs', 'top', 'port', 'help',
]);

const COMPOSE_DANGEROUS_FLAGS: ReadonlySet<string> = new Set([
  '--podman-path',
  '--podman-args',
  '--podman-build-args',
  '--podman-pull-args',
  '--podman-push-args',
  '--podman-run-args',
  '--podman-inspect-args',
  '--pod-args',
]);

const COMPOSE_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--file', '-p', '--project-name', '--project-directory',
  '--env-file', '--profile', '--ansi', '--progress', '--parallel',
  '-H', '--host', '-c', '--context', '--log-level',
  '--tlscacert', '--tlscert', '--tlskey',
]);

const COMPOSE_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--version', '-v', '-V', '--help', '-h',
  '--verbose', '--no-ansi', '--compatibility',
  '--tls', '--tlsverify', '--skip-hostname-check',
  '--dry-run', '--all-resources',
]);

const COMPOSE_GLOBAL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'f', 'p', 'H', 'c',
]);

const COMPOSE_GLOBAL_SHORT_HELP_VERSION_CHARS: ReadonlySet<string> = new Set([
  'v', 'V', 'h',
]);

export const BAKE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--file', '--builder', '--set', '--var', '--allow', '--call',
  '--list', '--metadata-file', '--policy', '--progress', '--provenance', '--sbom',
]);

export const BAKE_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--load', '--no-cache', '--print', '--pull', '--push',
  '-D', '--debug', '-h', '--help', '--version',
]);

export const STACK_DEPLOY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--compose-file', '--resolve-image', '--orchestrator', '--kubeconfig', '--namespace',
]);

export const STACK_DEPLOY_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--prune', '--with-registry-auth', '-d', '--detach', '-q', '--quiet', '-h', '--help',
]);

export const KUBE_PLAY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--annotation', '--authfile', '--cert-dir', '--configmap', '--context-dir',
  '--ip', '--log-driver', '--log-opt', '--mac-address', '--network',
  '--seccomp-profile-root', '--userns',
]);

export const KUBE_PLAY_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--build', '--down', '--no-hosts', '-q', '--quiet', '--replace',
  '--start', '--tls-verify', '-w', '--wait', '-h', '--help',
]);

const CONTAINER_PARENT_SUBS: ReadonlySet<string> = new Set([
  'buildx', 'builder', 'image', 'container', 'volume', 'stack', 'play', 'kube',
]);

const CONTAINER_PARENT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--builder', '-f', '--file', '--orchestrator', '--kubeconfig', '-n', '--namespace',
]);

const CONTAINER_PARENT_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-D', '--debug', '-h', '--help',
]);

export const CONTAINER_BUILD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-t', '--tag', '-f', '--file', '--target', '--platform', '--build-arg', '--label', '--network',
  '--output', '-o', '--cache-from', '--cache-to', '--secret', '--ssh', '--add-host', '--ulimit',
  '--cgroup-parent', '--iidfile', '--metadata-file', '--progress', '--provenance', '--sbom',
  '--build-context', '--shm-size', '--memory', '-m', '--cpu-shares', '--cpuset-cpus', '--authfile',
  '--builder', '--allow', '--attest', '--call', '--no-cache-filter', '--ulimit',
]);

export const CONTAINER_BUILD_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--no-cache', '--pull', '--quiet', '-q', '--rm', '--force-rm', '--compress', '--squash',
  '--load', '--push', '--check', '--help', '-h',
]);

const CONTAINER_BUILD_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['t', 'f', 'o', 'm']);
const CONTAINER_BUILD_SHORT_BOOL_CHARS: ReadonlySet<string> = new Set(['q', 'h']);

export interface ComposeSubcommandResult {
  readonly sub: string;
  readonly sawHelpOrVersion: boolean;
  readonly dynamicToken?: string;
}

export function findComposeSubcommand(
  tokens: readonly string[],
  builtFlags?: readonly boolean[],
  globFlags?: readonly GlobHint[],
  normalizeToken?: (raw: string) => string,
): ComposeSubcommandResult {
  const norm = normalizeToken ?? ((s: string) => s);
  let sawHelpOrVersion = false;
  for (let ci = 0; ci < tokens.length; ci += 1) {
    const rawTok = tokens[ci]!;
    const tok = norm(rawTok);
    if (tok === '--') {
      return { sub: norm(tokens[ci + 1] ?? '').toLowerCase(), sawHelpOrVersion };
    }
    if (builtFlags?.[ci] || canDynamicWordBeFlag(tok, false, globFlags?.[ci])) {
      return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
    }
    if (!tok.startsWith('-') || tok === '-') {
      return { sub: tok.toLowerCase(), sawHelpOrVersion };
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const flagName = eq > 0 ? tok.slice(0, eq) : tok;
      if (
        COMPOSE_DANGEROUS_FLAGS.has(flagName)
        || (flagName.startsWith('--podman-') && (flagName.endsWith('-path') || flagName.endsWith('-args')))
      ) {
        return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
      }
      if (flagName === '--version' || flagName === '--help') {
        if (eq > 0) return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
        sawHelpOrVersion = true;
        continue;
      }
      if (COMPOSE_GLOBAL_VALUE_FLAGS.has(flagName)) {
        if (eq < 0) {
          if (ci + 1 < tokens.length) ci += 1;
          else return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
        }
        continue;
      }
      if (eq < 0 && COMPOSE_GLOBAL_BOOL_FLAGS.has(flagName)) {
        continue;
      }
      // Fail closed on any unrecognized flag before the compose subcommand.
      return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
    }
    for (let j = 1; j < tok.length; j += 1) {
      const ch = tok[j]!;
      if (COMPOSE_GLOBAL_SHORT_VALUE_CHARS.has(ch)) {
        if (j === tok.length - 1) {
          if (ci + 1 < tokens.length) ci += 1;
          else return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
        }
        break;
      }
      if (COMPOSE_GLOBAL_SHORT_HELP_VERSION_CHARS.has(ch)) {
        sawHelpOrVersion = true;
        continue;
      }
      // Fail closed on any unrecognized short flag before the compose subcommand.
      return { sub: '', sawHelpOrVersion, dynamicToken: rawTok };
    }
  }
  return { sub: '', sawHelpOrVersion };
}

export interface ResolvedContainerSubcommand {
  readonly sub: string;
  readonly effectiveSub: string;
  readonly subArgsStart: number;
  readonly isBake: boolean;
  readonly isBuild: boolean;
  readonly isStackDeploy: boolean;
  readonly isKubePlay: boolean;
  readonly dynamicToken?: string;
}

export function resolveContainerSubcommand(
  tokens: readonly string[],
  builtFlags?: readonly boolean[],
  globFlags?: readonly GlobHint[],
  normalizeToken?: (raw: string) => string,
): ResolvedContainerSubcommand {
  const norm = normalizeToken ?? ((s: string) => s);
  const skipped = skipContainerGlobalFlags(tokens, builtFlags, globFlags, norm);
  if (skipped.dynamicToken !== undefined) {
    return {
      sub: '',
      effectiveSub: '',
      subArgsStart: skipped.subIdx,
      isBake: false,
      isBuild: false,
      isStackDeploy: false,
      isKubePlay: false,
      dynamicToken: skipped.dynamicToken,
    };
  }
  const subIdx = skipped.subIdx;
  const sub = subIdx < tokens.length ? norm(tokens[subIdx]!).toLowerCase() : '';
  let effectiveSub = sub;
  let subArgsStart = subIdx + 1;

  const consumeParentFlags = (startIdx: number): { readonly nextIdx: number; readonly dynamicToken?: string } => {
    let idx = startIdx;
    while (idx < tokens.length) {
      const rawF = tokens[idx]!;
      const f = norm(rawF);
      if (f === '--') {
        idx += 1;
        break;
      }
      if (builtFlags?.[idx] || canDynamicWordBeFlag(f, false, globFlags?.[idx])) {
        return { nextIdx: idx, dynamicToken: rawF };
      }
      if (!f.startsWith('-') || f === '-') break;
      const eq = f.indexOf('=');
      const flagName = eq > 0 ? f.slice(0, eq) : f;
      if (CONTAINER_PARENT_VALUE_FLAGS.has(flagName)) {
        idx += eq < 0 && idx + 1 < tokens.length ? 2 : 1;
        continue;
      }
      if (eq < 0 && CONTAINER_PARENT_BOOL_FLAGS.has(flagName)) {
        idx += 1;
        continue;
      }
      // Fail closed on unrecognized options between compound parent and subcommand.
      return { nextIdx: idx, dynamicToken: rawF };
    }
    return { nextIdx: idx };
  };

  if (CONTAINER_PARENT_SUBS.has(sub)) {
    const firstLevel = consumeParentFlags(subIdx + 1);
    if (firstLevel.dynamicToken !== undefined) {
      return {
        sub,
        effectiveSub,
        subArgsStart,
        isBake: false,
        isBuild: false,
        isStackDeploy: false,
        isKubePlay: false,
        dynamicToken: firstLevel.dynamicToken,
      };
    }
    if (firstLevel.nextIdx < tokens.length) {
      effectiveSub = norm(tokens[firstLevel.nextIdx]!).toLowerCase();
      subArgsStart = firstLevel.nextIdx + 1;
      // Multi-level compound unwrapping: `docker buildx dap build` / `docker builder dap build`.
      if ((sub === 'buildx' || sub === 'builder') && effectiveSub === 'dap') {
        const secondLevel = consumeParentFlags(subArgsStart);
        if (secondLevel.dynamicToken !== undefined) {
          return {
            sub,
            effectiveSub,
            subArgsStart,
            isBake: false,
            isBuild: false,
            isStackDeploy: false,
            isKubePlay: false,
            dynamicToken: secondLevel.dynamicToken,
          };
        }
        if (secondLevel.nextIdx < tokens.length) {
          effectiveSub = norm(tokens[secondLevel.nextIdx]!).toLowerCase();
          subArgsStart = secondLevel.nextIdx + 1;
        }
      }
    }
  }

  const isBuildParent = sub === 'buildx' || sub === 'builder';
  const isBake = effectiveSub === 'bake' || (isBuildParent && effectiveSub === 'f');
  const isBuild = effectiveSub === 'build' || (isBuildParent && effectiveSub === 'b');
  const isStackDeploy = sub === 'stack' && (effectiveSub === 'deploy' || effectiveSub === 'up');
  const isKubePlay =
    (sub === 'play' && effectiveSub === 'kube')
    || (sub === 'kube' && (effectiveSub === 'play' || effectiveSub === 'apply'));

  return {
    sub,
    effectiveSub,
    subArgsStart,
    isBake,
    isBuild,
    isStackDeploy,
    isKubePlay,
  };
}

/**
 * Flag-aware check for whether a container subcommand (`bake`, `stack deploy`, `play kube`)
 * strictly requests read-only `--help`/`-h`/`--version` in option position before `--`
 * with NO unknown option, dynamic/globbed option, or flag-value swallowing preceding it.
 */
export function isContainerSubcommandReadOnlyHelp(
  tokens: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  builtFlags?: readonly boolean[],
  globFlags?: readonly GlobHint[],
  normalizeToken?: (raw: string) => string,
  allowVersion = false,
): boolean {
  const norm = normalizeToken ?? ((s: string) => s);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = norm(tokens[i]!);
    if (tok === '--') return false;
    if (builtFlags?.[i] || canDynamicWordBeFlag(tok, false, globFlags?.[i])) return false;
    if (!tok.startsWith('-') || tok === '-') continue;
    if (tok === '--help' || tok === '-h' || (allowVersion && tok === '--version')) {
      return true;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const flagName = eq > 0 ? tok.slice(0, eq) : tok;
      if (valueFlags.has(flagName)) {
        if (eq < 0) {
          if (i + 1 >= tokens.length) return false;
          i += 1;
        }
        continue;
      }
      if (eq < 0 && boolFlags.has(flagName)) {
        continue;
      }
      return false;
    }
    for (let j = 1; j < tok.length; j += 1) {
      const ch = tok[j]!;
      if (ch === 'h') return true;
      const shortFlag = `-${ch}`;
      if (valueFlags.has(shortFlag)) {
        if (j === tok.length - 1) {
          if (i + 1 >= tokens.length) return false;
          i += 1;
        }
        break;
      }
      if (boolFlags.has(shortFlag)) continue;
      return false;
    }
  }
  return false;
}

function parseCsvSpecFields(raw: string): readonly string[] | null {
  const fields: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      fields.push(field);
      field = '';
      continue;
    }
    field += ch;
  }
  if (inQuotes) return null;
  fields.push(field);
  return fields;
}

export interface ContainerBuildHostPath {
  readonly value: string;
  readonly built: boolean;
  readonly isWrite: boolean;
  readonly isDirectoryTree: boolean;
  readonly kind: 'output' | 'cache-to' | 'cache-from' | 'iidfile' | 'metadata-file';
}

export interface ContainerBuildHostPathsResult {
  readonly paths: readonly ContainerBuildHostPath[];
  readonly opaque: boolean;
  readonly dynamicToken?: string;
}

/**
 * Extract host read/write paths from BuildKit container `build` flags (`--output`/`-o`,
 * `--cache-from`, `--cache-to`, `--iidfile`, `--metadata-file`) across separate, `=`,
 * attached `-o...`, and short-cluster `-qo...` forms.
 */
export function extractContainerBuildHostPaths(
  buildArgs: readonly string[],
  builtFlags?: readonly boolean[],
  globFlags?: readonly GlobHint[],
  normalizeToken?: (raw: string) => string,
): ContainerBuildHostPathsResult {
  const norm = normalizeToken ?? ((s: string) => s);
  const paths: ContainerBuildHostPath[] = [];
  let opaque = false;
  let dynamicToken: string | undefined;

  const isDynamicOrGlob = (val: string, built: boolean, glob: GlobHint | undefined): boolean =>
    built || Boolean(glob) || /[$`]/.test(val);

  const inspectSpecValue = (
    kind: 'output' | 'cache-to' | 'cache-from',
    rawVal: string | undefined,
    valBuilt: boolean,
    valGlob: GlobHint | undefined,
  ): void => {
    if (rawVal === undefined) {
      opaque = true;
      return;
    }
    const val = norm(rawVal).trim();
    const dyn = isDynamicOrGlob(val, valBuilt, valGlob);
    if (dyn) {
      opaque = true;
      dynamicToken ??= rawVal;
    }
    if (!val || val === '-') return;

    const fields = parseCsvSpecFields(val);
    if (fields === null) {
      opaque = true;
      paths.push({
        value: val,
        built: true,
        isWrite: kind !== 'cache-from',
        isDirectoryTree: true,
        kind,
      });
      return;
    }

    const hasKeyVal = fields.some((f) => f.includes('='));
    if (!hasKeyVal) {
      // Bare local path shorthand (`-o ~`, `--output ./dist`).
      if (kind === 'output') {
        paths.push({
          value: val,
          built: dyn,
          isWrite: true,
          isDirectoryTree: true,
          kind,
        });
      } else if (dyn) {
        paths.push({
          value: val,
          built: true,
          isWrite: kind !== 'cache-from',
          isDirectoryTree: kind === 'cache-to',
          kind,
        });
      }
      return;
    }

    let specType = '';
    const extracted: string[] = [];
    for (const field of fields) {
      const eq = field.indexOf('=');
      if (eq < 0) continue;
      const k = field.slice(0, eq).trim().toLowerCase();
      const v = field.slice(eq + 1).trim();
      if (k === 'type') {
        specType = v.toLowerCase();
      } else if (
        (kind === 'output' && (k === 'dest' || k === 'path' || k === 'src' || k === 'source'))
        || (kind === 'cache-to' && (k === 'dest' || k === 'path'))
        || (kind === 'cache-from' && (k === 'src' || k === 'source' || k === 'path'))
      ) {
        if (v && v !== '-') extracted.push(v);
      }
    }

    const isArchiveOrRemote =
      specType === 'tar'
      || specType === 'oci'
      || specType === 'docker'
      || specType === 'registry'
      || specType === 'image';
    const isDirectoryTree = kind === 'cache-to' ? specType === 'local' || specType === '' : !isArchiveOrRemote;

    if (extracted.length > 0) {
      for (const p of extracted) {
        const pDyn = dyn || /[$`]/.test(p);
        if (pDyn) opaque = true;
        paths.push({
          value: p,
          built: pDyn,
          isWrite: kind !== 'cache-from',
          isDirectoryTree,
          kind,
        });
      }
    } else if (dyn || specType === 'local') {
      opaque = true;
      paths.push({
        value: val,
        built: true,
        isWrite: kind !== 'cache-from',
        isDirectoryTree,
        kind,
      });
    }
  };

  const inspectFileFlag = (
    kind: 'iidfile' | 'metadata-file',
    rawVal: string | undefined,
    valBuilt: boolean,
    valGlob: GlobHint | undefined,
  ): void => {
    if (rawVal === undefined) {
      opaque = true;
      return;
    }
    const val = norm(rawVal).trim();
    const dyn = isDynamicOrGlob(val, valBuilt, valGlob);
    if (dyn) {
      opaque = true;
      dynamicToken ??= rawVal;
    }
    if (!val || val === '-') return;
    paths.push({
      value: val,
      built: dyn,
      isWrite: true,
      isDirectoryTree: false,
      kind,
    });
  };

  let afterDash = false;
  let prevFlagCouldTakeValue = false;
  for (let bi = 0; bi < buildArgs.length; bi += 1) {
    const rawTok = buildArgs[bi]!;
    const tok = norm(rawTok);
    const built = Boolean(builtFlags?.[bi]);
    const glob = globFlags?.[bi];
    if (!afterDash && tok === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      afterDash = true;
      continue;
    }
    prevFlagCouldTakeValue = false;
    if (!afterDash && canDynamicWordBeFlag(tok, built, glob)) {
      opaque = true;
      dynamicToken ??= rawTok;
      continue;
    }
    if (afterDash || !tok.startsWith('-') || tok === '-') continue;

    if (tok === '--output' || tok === '-o') {
      inspectSpecValue('output', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
      if (bi + 1 < buildArgs.length) bi += 1;
      continue;
    }
    if (tok.startsWith('--output=')) {
      inspectSpecValue('output', tok.slice('--output='.length), built, glob);
      continue;
    }
    if (tok === '--cache-to') {
      inspectSpecValue('cache-to', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
      if (bi + 1 < buildArgs.length) bi += 1;
      continue;
    }
    if (tok.startsWith('--cache-to=')) {
      inspectSpecValue('cache-to', tok.slice('--cache-to='.length), built, glob);
      continue;
    }
    if (tok === '--cache-from') {
      inspectSpecValue('cache-from', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
      if (bi + 1 < buildArgs.length) bi += 1;
      continue;
    }
    if (tok.startsWith('--cache-from=')) {
      inspectSpecValue('cache-from', tok.slice('--cache-from='.length), built, glob);
      continue;
    }
    if (tok === '--iidfile') {
      inspectFileFlag('iidfile', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
      if (bi + 1 < buildArgs.length) bi += 1;
      continue;
    }
    if (tok.startsWith('--iidfile=')) {
      inspectFileFlag('iidfile', tok.slice('--iidfile='.length), built, glob);
      continue;
    }
    if (tok === '--metadata-file') {
      inspectFileFlag('metadata-file', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
      if (bi + 1 < buildArgs.length) bi += 1;
      continue;
    }
    if (tok.startsWith('--metadata-file=')) {
      inspectFileFlag('metadata-file', tok.slice('--metadata-file='.length), built, glob);
      continue;
    }

    if (tok.startsWith('--')) {
      if (!tok.includes('=')) {
        if (CONTAINER_BUILD_VALUE_FLAGS.has(tok) && bi + 1 < buildArgs.length) {
          bi += 1;
        } else if (!CONTAINER_BUILD_BOOL_FLAGS.has(tok)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }

    // Short flag or short cluster (e.g. `-o~/out`, `-qo type=local,dest=~`).
    for (let j = 1; j < tok.length; j += 1) {
      const ch = tok[j]!;
      if (ch === 'o') {
        const attached = tok.slice(j + 1);
        if (attached.length > 0) {
          inspectSpecValue('output', attached, built, glob);
        } else {
          inspectSpecValue('output', buildArgs[bi + 1], Boolean(builtFlags?.[bi + 1]), globFlags?.[bi + 1]);
          if (bi + 1 < buildArgs.length) bi += 1;
        }
        break;
      }
      if (CONTAINER_BUILD_SHORT_VALUE_CHARS.has(ch)) {
        if (j === tok.length - 1 && bi + 1 < buildArgs.length) bi += 1;
        break;
      }
      if (!CONTAINER_BUILD_SHORT_BOOL_CHARS.has(ch)) {
        if (j === tok.length - 1) prevFlagCouldTakeValue = true;
      }
    }
  }

  return {
    paths,
    opaque,
    ...(dynamicToken !== undefined ? { dynamicToken } : {}),
  };
}

export interface ContainerBuildWriteTarget {
  readonly value: string;
  readonly built: boolean;
  readonly isDirectoryTree: boolean;
}

export interface ContainerBuildWriteTargetsResult {
  readonly targets: readonly ContainerBuildWriteTarget[];
  readonly opaque: boolean;
  readonly hasDirectoryTreeWrite: boolean;
}

function isContainerColonSpec(tok: string): boolean {
  const colonIdx = tok.indexOf(':');
  const slashIdx = tok.indexOf('/');
  return (
    colonIdx > 0
    && !tok.startsWith('/')
    && !tok.startsWith('.')
    && !tok.startsWith('~')
    && (slashIdx < 0 || colonIdx < slashIdx)
  );
}

const CONTAINER_CP_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-a', '--archive', '-L', '--follow-link', '-q', '--quiet', '--overwrite', '-h', '--help',
]);
const CONTAINER_CP_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['a', 'L', 'q', 'h']);

const CONTAINER_SAVE_EXPORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--platform', '--format',
]);
const CONTAINER_SAVE_EXPORT_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-m', '--multi-image-archive', '--uncompressed', '-q', '--quiet',
  '--oci-accept-uncompressed-layers', '-h', '--help',
]);
const CONTAINER_SAVE_EXPORT_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['m', 'q', 'h']);

/**
 * Inspect BuildKit `--allow` entitlement value(s) in container `build` args.
 * Any `--allow` value (`security.insecure`, `device`, `network.host`, `fs.read`, `fs.write`,
 * or dynamic/globbed/unrecognized entitlements) grants elevated host capabilities.
 */
export function checkContainerBuildAllowValue(
  rawVal: string | undefined,
  built: boolean,
  glob: GlobHint | undefined,
): string | undefined {
  if (rawVal === undefined || built || Boolean(glob) || /[$`]/.test(rawVal)) {
    return `Container "build" requests dynamic or uninspectable --allow entitlement "${rawVal ?? ''}".`;
  }
  const trimmed = rawVal.trim();
  if (!trimmed) {
    return 'Container "build" requests empty/uninspectable --allow entitlement.';
  }
  return `Container "build" requests privileged BuildKit entitlement (--allow ${trimmed}).`;
}

/**
 * Extract host write targets across container build (`build`/`buildx`/`builder`/`dap build`),
 * `cp` (`container cp`), `save` (`image save`), and `export` (`container export`) for
 * same-command write tracking (`walk-paths.ts`) and run-by-itself mutation detection
 * (`run-by-itself-mutation.ts`).
 */
export function extractContainerBuildWriteTargets(
  argWords: readonly FetchArgWordLike[],
): ContainerBuildWriteTargetsResult {
  const args = argWords.map((w) => w.value);
  const builtFlags = argWords.map((w) => Boolean(w.built));
  const globFlags: GlobHint[] = argWords.map((w) => (w.hasUnquotedGlob ? w.raw : false));
  const resolved = resolveContainerSubcommand(args, builtFlags, globFlags);
  if (resolved.dynamicToken !== undefined) {
    return { targets: [], opaque: true, hasDirectoryTreeWrite: false };
  }
  if (resolved.isBuild) {
    const buildArgs = args.slice(resolved.subArgsStart);
    const buildBuilt = builtFlags.slice(resolved.subArgsStart);
    const buildGlobs = globFlags.slice(resolved.subArgsStart);
    const extracted = extractContainerBuildHostPaths(buildArgs, buildBuilt, buildGlobs);
    const writePaths = extracted.paths.filter((p) => p.isWrite);
    return {
      targets: writePaths.map((p) => ({ value: p.value, built: p.built, isDirectoryTree: p.isDirectoryTree })),
      opaque: extracted.opaque,
      hasDirectoryTreeWrite: writePaths.some((p) => p.isDirectoryTree),
    };
  }

  const subArgs = args.slice(resolved.subArgsStart);
  const subBuilt = builtFlags.slice(resolved.subArgsStart);
  const subGlobs = globFlags.slice(resolved.subArgsStart);

  if (resolved.effectiveSub === 'cp') {
    const targets: ContainerBuildWriteTarget[] = [];
    const positionals: Array<{ readonly value: string; readonly built: boolean; readonly glob: GlobHint }> = [];
    let opaque = false;
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      const tok = subArgs[i]!;
      const built = Boolean(subBuilt[i]);
      const glob = subGlobs[i] ?? false;
      if (!afterDash && tok === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(tok, built, glob)) {
        opaque = true;
        continue;
      }
      if (!afterDash && tok.startsWith('-') && tok !== '-') {
        if (tok.startsWith('--')) {
          if (!tok.includes('=') && !CONTAINER_CP_BOOL_FLAGS.has(tok)) prevFlagCouldTakeValue = true;
        } else {
          for (let j = 1; j < tok.length; j += 1) {
            if (!CONTAINER_CP_BOOL_SHORT_CHARS.has(tok[j]!)) {
              if (j === tok.length - 1) prevFlagCouldTakeValue = true;
              break;
            }
          }
        }
        continue;
      }
      positionals.push({ value: tok, built, glob });
    }
    if (positionals.length >= 2) {
      const src = positionals[0]!;
      const dest = positionals[positionals.length - 1]!;
      if (dest.value !== '-') {
        const destDyn = dest.built || Boolean(dest.glob) || /[$`]/.test(dest.value);
        if (destDyn || !isContainerColonSpec(dest.value)) {
          if (destDyn) opaque = true;
          targets.push({ value: dest.value, built: destDyn, isDirectoryTree: true });
          if (isContainerColonSpec(src.value)) {
            const srcPath = src.value.slice(src.value.indexOf(':') + 1).replace(/\/+$/, '');
            const srcBase = basename(srcPath);
            if (srcBase && srcBase !== '.' && srcBase !== '..' && srcBase !== '/') {
              targets.push({ value: join(dest.value, srcBase), built: destDyn || src.built, isDirectoryTree: false });
            }
          }
        }
      }
    } else if (positionals.some((pos) => pos.built || Boolean(pos.glob))) {
      opaque = true;
    }
    return {
      targets,
      opaque,
      hasDirectoryTreeWrite: targets.some((t) => t.isDirectoryTree),
    };
  }

  if (resolved.effectiveSub === 'save' || resolved.effectiveSub === 'export') {
    const targets: ContainerBuildWriteTarget[] = [];
    let opaque = false;
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    const recordOut = (rawVal: string | undefined, built: boolean, glob: GlobHint | undefined): void => {
      if (rawVal === undefined) {
        opaque = true;
        return;
      }
      const val = rawVal.trim();
      const dyn = built || Boolean(glob) || /[$`]/.test(val);
      if (dyn) opaque = true;
      if (!val || val === '-') return;
      targets.push({ value: val, built: dyn, isDirectoryTree: false });
    };
    for (let i = 0; i < subArgs.length; i += 1) {
      const tok = subArgs[i]!;
      const built = Boolean(subBuilt[i]);
      const glob = subGlobs[i] ?? false;
      if (!afterDash && tok === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(tok, built, glob)) {
        opaque = true;
        continue;
      }
      if (afterDash || !tok.startsWith('-') || tok === '-') continue;
      if (tok === '--output' || tok === '-o') {
        recordOut(subArgs[i + 1], Boolean(subBuilt[i + 1]), subGlobs[i + 1]);
        if (i + 1 < subArgs.length) i += 1;
        continue;
      }
      if (tok.startsWith('--output=')) {
        recordOut(tok.slice('--output='.length), built, glob);
        continue;
      }
      if (tok.startsWith('--')) {
        if (!tok.includes('=')) {
          if (CONTAINER_SAVE_EXPORT_VALUE_FLAGS.has(tok) && i + 1 < subArgs.length) {
            i += 1;
          } else if (!CONTAINER_SAVE_EXPORT_BOOL_FLAGS.has(tok)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let j = 1; j < tok.length; j += 1) {
        const ch = tok[j]!;
        if (ch === 'o') {
          const attached = tok.slice(j + 1);
          if (attached.length > 0) {
            recordOut(attached, built, glob);
          } else {
            recordOut(subArgs[i + 1], Boolean(subBuilt[i + 1]), subGlobs[i + 1]);
            if (i + 1 < subArgs.length) i += 1;
          }
          break;
        }
        if (!CONTAINER_SAVE_EXPORT_BOOL_SHORT_CHARS.has(ch)) {
          if (j === tok.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    return {
      targets,
      opaque,
      hasDirectoryTreeWrite: false,
    };
  }

  return { targets: [], opaque: false, hasDirectoryTreeWrite: false };
}
