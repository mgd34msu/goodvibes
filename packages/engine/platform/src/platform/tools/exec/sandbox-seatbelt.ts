/**
 * macOS Seatbelt (SBPL) profile and argument-vector construction for the
 * per-command exec sandbox.
 */
import { realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import {
  buildHomeSecretsList,
  goodVibesStateCovers,
  goodVibesStateRoots,
  isProtectedCoverRoot,
  sandboxHomeView,
} from './sandbox-home.js';

/** Pure inputs for {@link buildSeatbeltProfile} and {@link buildSeatbeltArgv}. */
export interface SeatbeltProfileInput {
  readonly seatbeltPath?: string | undefined;
  readonly workspaceDir: string;
  readonly readOnlyWorkspace?: boolean | undefined;
  readonly writableExtras: readonly string[];
  /** Extra absolute paths explicitly granted read-only access inside the Seatbelt boundary. */
  readonly readOnlyExtras?: readonly string[] | undefined;
  readonly networkEnabled: boolean;
  readonly maskHomeDir?: string | undefined;
  /** Per-command private temp directory (`mkdtempSync`), isolated from shared host `/tmp`. */
  readonly privateTmpDir?: string | undefined;
  /** Ephemeral host loopback port for the sandbox egress proxy (only permitted outbound endpoint when networkEnabled is false). */
  readonly egressProxyPort?: number | undefined;
}

const SEATBELT_MACOS_SENSITIVE_HOME_SUBPATHS = [
  '.goodvibes',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Documents',
  'Desktop',
  'Downloads',
] as const;

const SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS = new Set<string>(['Documents', 'Desktop', 'Downloads']);

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function normalizeSbplPath(rawPath: string): string {
  const normalized = resolve(rawPath);
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '') || '/';
}

/**
 * Resolve the canonical (`realpathSync`) form of `rawPath`. When `rawPath` itself
 * does not exist yet (e.g. a sensitive subpath under a symlinked `$HOME` or
 * `/var/folders/...` on macOS), resolve the longest existing ancestor and rejoin
 * the trailing segments.
 */
function canonicalizeSbplPath(rawPath: string): string {
  const lexical = normalizeSbplPath(rawPath);
  try {
    return normalizeSbplPath(realpathSync(lexical));
  } catch {
    const suffix: string[] = [];
    let cursor = lexical;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return lexical;
      suffix.push(cursor.slice(parent === '/' ? 1 : parent.length + 1));
      cursor = parent;
      try {
        const realAncestor = normalizeSbplPath(realpathSync(cursor));
        const tail = suffix.reverse().join('/');
        return realAncestor === '/' ? `/${tail}` : `${realAncestor}/${tail}`;
      } catch {
        // Keep walking up until an existing ancestor resolves.
      }
    }
  }
}

/** Emit lexical, parent-canonicalized leaf, and canonical path forms when they differ. */
function sbplPathVariants(rawPath: string): string[] {
  const lexical = normalizeSbplPath(rawPath);
  const canonical = canonicalizeSbplPath(lexical);
  const variants = [lexical];
  if (lexical !== '/') {
    const parent = dirname(lexical);
    const base = lexical.slice(parent === '/' ? 1 : parent.length + 1);
    const canonicalParent = canonicalizeSbplPath(parent);
    const parentCanonical = canonicalParent === '/' ? `/${base}` : `${canonicalParent}/${base}`;
    if (parentCanonical !== lexical && parentCanonical !== canonical) {
      variants.push(parentCanonical);
    }
  }
  if (canonical !== lexical) {
    variants.push(canonical);
  }
  return variants;
}

function isPathInside(candidate: string, ancestor: string): boolean {
  const normCandidate = normalizeSbplPath(candidate);
  const normAncestor = normalizeSbplPath(ancestor);
  if (normAncestor === '/') return normCandidate.startsWith('/');
  return normCandidate === normAncestor || normCandidate.startsWith(`${normAncestor}${sep}`);
}

/**
 * Build a strict macOS Seatbelt (SBPL) profile matching Linux bubblewrap's
 * home-masking and private-temp containment posture:
 * - Denies everything by default; allows process execution, read-only access
 *   to system toolchains outside `$HOME`, and `file-read-metadata` so `getcwd()`,
 *   `realpath()`, and `git` work inside `$HOME` workspaces.
 * - Canonicalizes paths with `realpathSync` (emitting both lexical and canonical
 *   variants when they differ, such as `/var/folders/...` + `/private/var/folders/...`).
 * - Orders rules strictly general -> specific (last matching rule wins in SBPL):
 *   base rules -> `$HOME` read deny + `file-read-metadata` -> read allows ->
 *   write allows -> highest-precedence secret/state/sensitive denies LAST.
 * - When `privateTmpDir` is set, restricts temporary writes to that private
 *   per-command directory (bound as `TMPDIR`) instead of shared host `/tmp`.
 * - Denies all network access unless `networkEnabled` is explicitly true.
 */
export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork signal sysctl-read mach-lookup)',
    '(allow file-read*)',
  ];

  const workspaceVariants = sbplPathVariants(input.workspaceDir);
  const privateTmpVariants = input.privateTmpDir ? sbplPathVariants(input.privateTmpDir) : [];
  const writableExtraVariants = [...new Set(input.writableExtras.flatMap(sbplPathVariants))];
  const cleanHome = input.maskHomeDir ? normalizeSbplPath(input.maskHomeDir) : undefined;
  const homeVariants = cleanHome ? sbplPathVariants(cleanHome) : [];
  const homeView = cleanHome ? sandboxHomeView(cleanHome) : undefined;

  // 2. Default-deny ALL reads under $HOME, then allow file-read-metadata so
  // getcwd(), realpath(), and git can stat ancestor directories inside $HOME
  // without exposing file contents or directory listings (secret denies in step 5
  // still override metadata on sensitive paths).
  if (homeVariants.length > 0) {
    for (const homePath of homeVariants) {
      lines.push(`(deny file-read* (subpath "${escapeSbplString(homePath)}"))`);
    }
  }
  lines.push('(allow file-read-metadata)');

  // 3. Read allows: privateTmpDir, workspaceDir, writableExtras, readOnlyExtras, and toolchain/cache binds.
  const readOnlyExtraVariants = [...new Set((input.readOnlyExtras ?? []).flatMap(sbplPathVariants))];
  const readAllowedSubpaths = new Set<string>([
    ...privateTmpVariants,
    ...workspaceVariants,
    ...writableExtraVariants,
    ...readOnlyExtraVariants,
  ]);
  if (homeView) {
    for (const bind of homeView.binds) {
      for (const variant of sbplPathVariants(bind.path)) {
        readAllowedSubpaths.add(variant);
      }
    }
  }
  for (const subpath of readAllowedSubpaths) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(subpath)}"))`);
  }

  // 4. Write allows: /dev/null, /dev/tty, privateTmpDir (or /tmp fallback),
  // homeView.binds ordered shallowest-first (emitting write allows for 'write' binds
  // and write denies for deeper 'read' binds nested inside a shallower 'write' bind),
  // then workspaceDir (unless readOnlyWorkspace) and writableExtras LAST so they win.
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/tty"))');
  const baseTmpWriteSubpaths = new Set<string>(
    privateTmpVariants.length > 0
      ? privateTmpVariants
      : ['/tmp', '/private/tmp', '/private/var/tmp'],
  );
  for (const subpath of baseTmpWriteSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
  }
  if (input.readOnlyWorkspace === true) {
    for (const wsPath of workspaceVariants) {
      if ([...baseTmpWriteSubpaths].some((tmpPath) => isPathInside(wsPath, tmpPath))) {
        lines.push(`(deny file-write* (subpath "${escapeSbplString(wsPath)}"))`);
      }
    }
  }

  const preWorkspaceWriteSubpaths: string[] = [...baseTmpWriteSubpaths];
  const homeWriteVariantGroups: string[][] = [];
  if (homeView) {
    // Flatten every bind's lexical + canonical variants and sort by each variant's OWN path
    // depth (never canonical depth of another variant) so shallower write allows always precede
    // deeper read-only write-denies even when a read-only bind is a symlink to a shorter path.
    // Seed with `baseTmpWriteSubpaths` so read-only binds under /tmp are write-denied too.
    const variantAccess = new Map<string, 'read' | 'write'>();
    const bindVariantsList: { readonly variants: string[]; readonly effectiveAccess: 'read' | 'write' }[] = [];
    for (const bind of homeView.binds) {
      const effectiveAccess: 'read' | 'write' = input.readOnlyWorkspace === true ? 'read' : bind.access;
      const variants = sbplPathVariants(bind.path);
      bindVariantsList.push({ variants, effectiveAccess });
      for (const variant of variants) {
        const existing = variantAccess.get(variant);
        if (existing === undefined || effectiveAccess === 'read') {
          variantAccess.set(variant, effectiveAccess);
        }
      }
    }
    const sortedVariantEntries = [...variantAccess.entries()].sort(([a], [b]) =>
      a.split(sep).length - b.split(sep).length
      || a.length - b.length
      || (a < b ? -1 : a > b ? 1 : 0),
    );
    const allowedHomeWriteSubpaths: string[] = [...baseTmpWriteSubpaths];
    for (const [variant, access] of sortedVariantEntries) {
      if (access === 'write') {
        lines.push(`(allow file-write* (subpath "${escapeSbplString(variant)}"))`);
        allowedHomeWriteSubpaths.push(variant);
        preWorkspaceWriteSubpaths.push(variant);
      } else if (allowedHomeWriteSubpaths.some((writePath) => isPathInside(variant, writePath))) {
        lines.push(`(deny file-write* (subpath "${escapeSbplString(variant)}"))`);
      }
    }
    for (const { variants, effectiveAccess } of bindVariantsList) {
      if (effectiveAccess !== 'write') continue;
      const writeVariants = variants.filter((v) => variantAccess.get(v) === 'write');
      if (writeVariants.length > 0) homeWriteVariantGroups.push(writeVariants);
    }
  }
  const readOnlyWriteDenies = new Set<string>();
  for (const roPath of readOnlyExtraVariants) {
    if (preWorkspaceWriteSubpaths.some((writePath) => isPathInside(roPath, writePath))) {
      readOnlyWriteDenies.add(roPath);
    }
    for (const group of homeWriteVariantGroups) {
      if (group.some((homeWrite) => isPathInside(homeWrite, roPath))) {
        for (const variant of group) {
          readOnlyWriteDenies.add(variant);
        }
      }
    }
  }
  for (const denyPath of readOnlyWriteDenies) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(denyPath)}"))`);
  }

  const finalWritableSubpaths = new Set<string>();
  if (input.readOnlyWorkspace !== true) {
    for (const wsPath of workspaceVariants) {
      finalWritableSubpaths.add(wsPath);
    }
  }
  for (const extraPath of writableExtraVariants) {
    finalWritableSubpaths.add(extraPath);
  }
  for (const subpath of finalWritableSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
  }

  // 5A. Blanket-deny every GoodVibes state root (including configured absent roots and
  // relocated/symlinked roots outside $HOME) plus any external/ancestor-allowed Documents/Desktop/Downloads
  // root, emitting each root's blanket deny immediately followed by ONLY its own strictly nested
  // kept carve-outs, shallowest canonical root first so a deeper nested root's deny is never
  // cancelled by an ancestor carve-out. Emitted BEFORE Step 5B so every secret and sensitive-path
  // deny in Step 5B has strictly higher precedence (SBPL last-match-wins).
  const stateRootVariants = [...new Set(
    goodVibesStateRoots(process.env, input.maskHomeDir, { includeAbsent: true })
      .flatMap((rootPath) => sbplPathVariants(rootPath)),
  )];
  const stateRootSet = new Set(stateRootVariants);
  const isHomeAncestor = (candidate: string): boolean =>
    homeVariants.some((hv) => isPathInside(hv, candidate));
  const isStateRootVariant = (candidate: string): boolean =>
    stateRootSet.has(candidate) || stateRootSet.has(canonicalizeSbplPath(candidate));
  const workspaceOrExtraVariants = [...workspaceVariants, ...writableExtraVariants];
  const eligibleFolderCandidates = [...workspaceOrExtraVariants, ...privateTmpVariants];
  const step5aRoots: string[] = [...stateRootVariants];
  const seenStep5aRoots = new Set<string>(step5aRoots);
  if (homeVariants.length > 0) {
    for (const sub of SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS) {
      const targetVariants = [...new Set(homeVariants.flatMap((hv) => sbplPathVariants(`${hv}/${sub}`)))];
      const insideEligibleFolder = eligibleFolderCandidates.some((candidate) =>
        targetVariants.some((target) => isPathInside(candidate, target)),
      );
      if (!insideEligibleFolder) continue;
      // Blanket-deny Documents/Desktop/Downloads whenever a strictly nested candidate lies inside
      // it (so neither external symlinks nor homeView.binds nor $HOME ancestors expose sibling files),
      // then carve out only the strictly nested workspace/extra/tmp subpaths below.
      for (const target of targetVariants) {
        if (isProtectedCoverRoot(target) || isHomeAncestor(target) || seenStep5aRoots.has(target)) continue;
        const canonicalTarget = canonicalizeSbplPath(target);
        if (eligibleFolderCandidates.some(
          (candidate) => candidate === target || candidate === canonicalTarget || canonicalizeSbplPath(candidate) === canonicalTarget,
        )) continue;
        seenStep5aRoots.add(target);
        step5aRoots.push(target);
      }
    }
  }
  // Sort by each root's OWN path depth: whenever `kept` is strictly inside `rootA` and `rootB`
  // lies inside `kept`, `depth(rootA) < depth(kept) <= depth(rootB)` holds unconditionally
  // (including for symlinked lexical paths), so `rootB`'s deny always runs AFTER `rootA`'s
  // carve-out while preserving `rootB`'s own strict worktree carve-outs.
  step5aRoots.sort((a, b) =>
    a.split(sep).length - b.split(sep).length
    || a.length - b.length
    || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const rootToCarve of step5aRoots) {
    if (isProtectedCoverRoot(rootToCarve) || isHomeAncestor(rootToCarve)) continue;
    const escapedRoot = escapeSbplString(rootToCarve);
    lines.push(`(deny file-read* (subpath "${escapedRoot}"))`);
    lines.push(`(deny file-write* (subpath "${escapedRoot}"))`);
    const rootCarvedMeta = new Set<string>();
    const rootCarvedRead = new Set<string>();
    const rootCarvedTmpWrite = new Set<string>();
    const rootCarvedExplicitWrite = new Set<string>();
    const canonicalRootToCarve = canonicalizeSbplPath(rootToCarve);
    const collectStrictCarveOut = (keptPath: string, writeBucket: 'none' | 'tmp' | 'explicit'): void => {
      if (isStateRootVariant(keptPath)) return;
      let targetPath: string | undefined;
      if (keptPath !== rootToCarve && isPathInside(keptPath, rootToCarve)) {
        targetPath = keptPath;
      } else if (
        canonicalRootToCarve !== rootToCarve
        && keptPath !== canonicalRootToCarve
        && isPathInside(keptPath, canonicalRootToCarve)
      ) {
        const suffix = canonicalRootToCarve === '/' ? keptPath : keptPath.slice(canonicalRootToCarve.length);
        const projected = rootToCarve === '/' ? suffix : `${rootToCarve}${suffix}`;
        if (projected !== rootToCarve && !isStateRootVariant(projected)) {
          targetPath = projected;
        }
      }
      if (!targetPath) return;
      rootCarvedRead.add(targetPath);
      if (writeBucket === 'tmp') rootCarvedTmpWrite.add(targetPath);
      else if (writeBucket === 'explicit') rootCarvedExplicitWrite.add(targetPath);
      let cursor = dirname(targetPath);
      while (cursor !== '/' && isPathInside(cursor, rootToCarve)) {
        rootCarvedMeta.add(cursor);
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      rootCarvedMeta.add(rootToCarve);
    };
    for (const wsPath of workspaceVariants) collectStrictCarveOut(wsPath, input.readOnlyWorkspace === true ? 'none' : 'explicit');
    for (const extraPath of writableExtraVariants) collectStrictCarveOut(extraPath, 'explicit');
    for (const tmpPath of privateTmpVariants) collectStrictCarveOut(tmpPath, 'tmp');
    for (const ancestor of rootCarvedMeta) {
      lines.push(`(allow file-read-metadata (literal "${escapeSbplString(ancestor)}"))`);
    }
    for (const subpath of rootCarvedRead) {
      lines.push(`(allow file-read* (subpath "${escapeSbplString(subpath)}"))`);
    }
    // Emit write rules in Step-4 precedence order: privateTmp allows -> readOnlyWorkspace deny -> explicit workspace/writableExtra allows.
    for (const subpath of rootCarvedTmpWrite) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
    }
    if (input.readOnlyWorkspace === true) {
      const readOnlyWsTargets = new Set<string>(workspaceVariants);
      if (canonicalRootToCarve !== rootToCarve) {
        for (const wsPath of workspaceVariants) {
          if (wsPath !== canonicalRootToCarve && isPathInside(wsPath, canonicalRootToCarve)) {
            const suffix = canonicalRootToCarve === '/' ? wsPath : wsPath.slice(canonicalRootToCarve.length);
            readOnlyWsTargets.add(rootToCarve === '/' ? suffix : `${rootToCarve}${suffix}`);
          }
        }
      }
      for (const wsPath of readOnlyWsTargets) {
        if ([...rootCarvedTmpWrite].some((writePath) => isPathInside(wsPath, writePath))) {
          lines.push(`(deny file-write* (subpath "${escapeSbplString(wsPath)}"))`);
        }
      }
    }
    for (const subpath of rootCarvedExplicitWrite) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
    }
  }

  // 5B. LAST (highest precedence in SBPL): emit ALL secret, GoodVibes state-cover, nested
  // state-root, and macOS sensitive-home denies after every allow/carve-out above.
  const finalDeniedRules = new Set<string>();
  const pushFinalDeny = (kind: 'file' | 'dir', targetPath: string): void => {
    const predicate = kind === 'file' ? 'literal' : 'subpath';
    const escaped = escapeSbplString(targetPath);
    const readRule = `(deny file-read* (${predicate} "${escaped}"))`;
    const writeRule = `(deny file-write* (${predicate} "${escaped}"))`;
    if (!finalDeniedRules.has(readRule)) {
      finalDeniedRules.add(readRule);
      lines.push(readRule);
    }
    if (!finalDeniedRules.has(writeRule)) {
      finalDeniedRules.add(writeRule);
      lines.push(writeRule);
    }
  };
  if (homeView) {
    for (const hidden of homeView.hidden) {
      for (const variant of sbplPathVariants(hidden.path)) {
        if (stateRootSet.has(variant) || isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
        pushFinalDeny(hidden.kind, variant);
      }
    }
  }
  if (cleanHome) {
    // Deny every HOME_SECRETS entry (plus relocated CARGO_HOME, XDG_CONFIG_HOME, and XDG_CACHE_HOME
    // browser caches) even when workspace/writableExtras includes $HOME or a secret is symlinked
    // outside $HOME. `.goodvibes` roots are handled with strict worktree carve-outs in Step 5A.
    for (const secretPath of buildHomeSecretsList(cleanHome, process.env)) {
      for (const variant of sbplPathVariants(secretPath)) {
        if (stateRootSet.has(variant) || isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
        let kind: 'file' | 'dir' = 'dir';
        try { kind = statSync(variant).isDirectory() ? 'dir' : 'file'; } catch { /* absent: subpath blocks creation */ }
        pushFinalDeny(kind, variant);
      }
    }
  }
  for (const cover of goodVibesStateCovers([...workspaceVariants, ...writableExtraVariants, ...privateTmpVariants], process.env, input.maskHomeDir)) {
    for (const variant of sbplPathVariants(cover.path)) {
      if (isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
      pushFinalDeny(cover.kind, variant);
    }
  }
  if (homeVariants.length > 0) {
    for (const sub of SEATBELT_MACOS_SENSITIVE_HOME_SUBPATHS) {
      const targetVariants = [...new Set(homeVariants.flatMap((hv) => sbplPathVariants(`${hv}/${sub}`)))];
      // Do not block Documents/Desktop/Downloads when the workspace, a writableExtra, or
      // privateTmpDir itself lives inside that folder; Step 2 (for $HOME) and Step 5A (for
      // external symlink targets) already denied sibling files.
      if (SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS.has(sub)) {
        const insideEligibleFolder = eligibleFolderCandidates.some((candidate) =>
          targetVariants.some((target) => isPathInside(candidate, target)),
        );
        if (insideEligibleFolder) continue;
      }
      for (const target of targetVariants) {
        // Never deny protected system/runtime roots or $HOME ancestors (e.g. `~/.npmrc -> /dev/null` or `~/.goodvibes -> $HOME`).
        if (isProtectedCoverRoot(target) || isHomeAncestor(target)) continue;
        // `.goodvibes` roots already blanket-denied in Step 5A (with strict worktree carve-outs)
        // must not be re-denied wholesale here when a valid worktree was carved out.
        if (stateRootSet.has(target)) continue;
        pushFinalDeny('dir', target);
      }
    }
  }

  if (input.networkEnabled) {
    lines.push('(allow network*)');
  } else {
    lines.push('(deny network*)');
    if (
      input.egressProxyPort !== undefined
      && Number.isInteger(input.egressProxyPort)
      && input.egressProxyPort >= 1
      && input.egressProxyPort <= 65535
    ) {
      lines.push(`(allow network-outbound (remote tcp "localhost:${input.egressProxyPort}"))`);
    }
  }
  return lines.join('\n');
}

/** Build the macOS `sandbox-exec` argv prefix to prepend to a command argv. */
export function buildSeatbeltArgv(input: SeatbeltProfileInput): string[] {
  const seatbeltPath = input.seatbeltPath ?? '/usr/bin/sandbox-exec';
  return [seatbeltPath, '-p', buildSeatbeltProfile(input)];
}
