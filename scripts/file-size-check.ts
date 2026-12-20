import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const DEFAULT_MAX_LOC = 1_500;
const HARD_BASELINE_CAP_LOC = 2_999;

const SCAN_ROOTS: readonly string[] = ['packages', 'modules', 'apps', 'scripts'];
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git', 'generated']);

/**
 * Grandfathered production files currently between 1,501 and 2,999 LOC.
 *
 * Ratchet rules:
 * 1. Any unlisted production file > 1,500 LOC fails CI.
 * 2. Any baselined file > its recorded LOC fails CI (zero growth allowed).
 * 3. Any baselined file that drops to <= 1,500 LOC MUST be removed from this table.
 * 4. Any baselined path that no longer exists MUST be removed from this table.
 */
export const FILE_SIZE_BASELINE: Readonly<Record<string, number>> = {
  'apps/cli/src/cli-headless.ts': 1583,
  'apps/cli/src/commands.ts': 2172,
  'apps/cli/src/plugin-command.ts': 1510,
  'apps/cli/src/ssh-remote.ts': 1790,
  'apps/cli/src/tui/compositor.ts': 2265,
  'apps/cli/src/tui/session-loop.ts': 2667,
  'apps/cli/src/tui/terminal-events.ts': 1733,
  'apps/daemon/src/auth-principals.ts': 2625,
  'apps/daemon/src/opt-in-catalog.ts': 2564,
  'apps/daemon/src/plugin-loader.ts': 2468,
  'apps/daemon/src/rpc-providers.ts': 2204,
  'apps/daemon/src/rpc-sessions.ts': 2529,
  'apps/daemon/src/rpc-system.ts': 1699,
  'apps/daemon/src/turn-pipeline.ts': 2628,
  'apps/web/src/components/ChatView.tsx': 2536,
  'apps/web/src/components/InfraView.tsx': 1522,
  'apps/web/src/components/InspectorPanels.tsx': 2111,
  'apps/web/src/components/SettingsModal.tsx': 1768,
  'modules/mod-browser/src/history-readers.ts': 1732,
  'modules/mod-calendar/src/index.ts': 2970,
  'modules/mod-channels/src/index.ts': 2446,
  'modules/mod-cloudflare/src/client.ts': 1508,
  'modules/mod-cloudflare/src/manager-provision.ts': 1526,
  'modules/mod-cloudflare/src/resources.ts': 1549,
  'modules/mod-cluster/src/authority-record.ts': 1749,
  'modules/mod-cluster/src/mesh-group-reconcile.ts': 2191,
  'modules/mod-cluster/src/mesh-group-state.ts': 1991,
  'modules/mod-cluster/src/mesh-peer-link.ts': 2196,
  'modules/mod-email/src/service.ts': 1501,
  'modules/mod-hooks/src/index.ts': 1544,
  'modules/mod-knowledge/src/browser-history.ts': 1863,
  'modules/mod-knowledge/src/index.ts': 2586,
  'modules/mod-memory/src/index.ts': 2575,
  'modules/mod-payments/src/index.ts': 1851,
  'modules/mod-remote-access/src/index.ts': 2668,
  'modules/mod-schedules/src/index.ts': 1834,
  'modules/mod-skills/src/index.ts': 2541,
  'modules/mod-triggers/src/index.ts': 1620,
  'modules/mod-watchers/src/index.ts': 2151,
  'modules/mod-workflows/src/index.ts': 2560,
  'packages/driver-core/src/approval-router.ts': 1783,
  'packages/driver-muse/src/index.ts': 1646,
  'packages/driver-native/src/cloud-auth.ts': 1702,
  'packages/driver-native/src/compaction.ts': 2749,
  'packages/driver-native/src/index.ts': 2607,
  'packages/driver-opencode/src/index.ts': 1665,
  'packages/fleet/src/index.ts': 2564,
  'packages/forge-github/src/git-hardening.ts': 1920,
  'packages/kernel/src/event-sink.ts': 2448,
  'packages/kernel/src/session-engine.ts': 2344,
  'packages/policy/src/destructive-ops.ts': 1677,
  'packages/policy/src/product-reach-interpreters.ts': 2375,
  'packages/policy/src/product-reach-paths.ts': 2417,
  'packages/policy/src/product-reach-rules.ts': 2850,
  'packages/policy/src/product-reach.ts': 1910,
  'packages/policy/src/run-by-itself-mutation.ts': 1515,
  'packages/policy/src/shell-ast/command-walk.ts': 1731,
  'packages/policy/src/shell-ast/send-recipients.ts': 2308,
  'packages/policy/src/shell-ast/walk-builtins.ts': 2528,
  'packages/policy/src/shell-ast/walk-paths.ts': 2219,
  'packages/policy/src/shell-ast/walk-wrappers.ts': 2689,
  'packages/redaction/src/stream-scrubber.ts': 1658,
  'packages/secrets/src/index.ts': 2694,
  'packages/tools-core/src/code-index/store.ts': 1630,
  'packages/tools-core/src/codemode/sandbox-worker.ts': 1732,
  'packages/tools-core/src/index.ts': 2947,
  'packages/tools-core/src/mcp-clients.ts': 2348,
  'packages/tools-core/src/mcp-server.ts': 1662,
  'packages/tools-core/src/plugins/bundle-activation.ts': 1578,
  'packages/tools-core/src/plugins/host-lifecycle.ts': 1660,
  'packages/tools-core/src/plugins/quickjs-bridge.ts': 1687,
  'packages/vcs-git/src/hardening.ts': 1900,
  'packages/vcs-git/src/index.ts': 2390,
};

function isProductionTsFile(filename: string): boolean {
  if (!filename.endsWith('.ts') && !filename.endsWith('.tsx')) return false;
  if (filename.endsWith('.d.ts')) return false;
  if (filename.endsWith('.test.ts') || filename.endsWith('.test.tsx')) return false;
  return true;
}

function collectProductionFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && isProductionTsFile(entry)) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function countLines(sourceText: string): number {
  if (sourceText.length === 0) return 0;
  const parts = sourceText.split('\n');
  return sourceText.endsWith('\n') ? parts.length - 1 : parts.length;
}

function isGeneratedSource(sourceText: string): boolean {
  const firstLine = sourceText.split('\n', 1)[0] ?? '';
  return firstLine.trimStart().startsWith('// @generated');
}

const repoRoot = resolve('.');
const scannedFiles = SCAN_ROOTS.flatMap((root) => collectProductionFiles(resolve(repoRoot, root))).sort();

const checkedByRelPath = new Map<string, number>();
let violations = 0;

for (const file of scannedFiles) {
  const sourceText = readFileSync(file, 'utf8');
  if (isGeneratedSource(sourceText)) continue;

  const rel = relative(repoRoot, file).replace(/\\/g, '/');
  const loc = countLines(sourceText);
  checkedByRelPath.set(rel, loc);

  const baseline = FILE_SIZE_BASELINE[rel];
  if (baseline === undefined) {
    if (loc > DEFAULT_MAX_LOC) {
      console.error(
        `FILE-SIZE VIOLATION ${rel}: ${loc} LOC exceeds ceiling of ${DEFAULT_MAX_LOC} LOC (unlisted file; split into smaller modules)`,
      );
      violations += 1;
    }
  } else {
    if (baseline <= DEFAULT_MAX_LOC || baseline > HARD_BASELINE_CAP_LOC) {
      console.error(
        `FILE-SIZE BASELINE ERROR ${rel}: baseline ${baseline} LOC must be in (${DEFAULT_MAX_LOC}, ${HARD_BASELINE_CAP_LOC}]`,
      );
      violations += 1;
    }
    if (loc > baseline) {
      console.error(
        `FILE-SIZE VIOLATION ${rel}: ${loc} LOC exceeds grandfathered baseline of ${baseline} LOC (+${loc - baseline} LOC; zero growth allowed)`,
      );
      violations += 1;
    } else if (loc <= DEFAULT_MAX_LOC) {
      console.error(
        `FILE-SIZE RATCHET ${rel}: dropped to ${loc} LOC (<= ${DEFAULT_MAX_LOC}); remove its entry from FILE_SIZE_BASELINE`,
      );
      violations += 1;
    }
  }
}

for (const baselinePath of Object.keys(FILE_SIZE_BASELINE)) {
  if (!checkedByRelPath.has(baselinePath)) {
    console.error(
      `FILE-SIZE STALE BASELINE ${baselinePath}: path no longer exists (or is ignored/generated); remove from FILE_SIZE_BASELINE`,
    );
    violations += 1;
  }
}

const grandfatheredCount = Object.keys(FILE_SIZE_BASELINE).length;

if (violations > 0) {
  console.error(
    `file-size:check FAILED (${violations} violation(s); checked ${checkedByRelPath.size} files, ceiling ${DEFAULT_MAX_LOC} LOC, ${grandfatheredCount} grandfathered).`,
  );
  process.exit(1);
}

console.log(
  `file-size:check OK (${checkedByRelPath.size} files checked, ceiling ${DEFAULT_MAX_LOC} LOC, ${grandfatheredCount} grandfathered).`,
);
