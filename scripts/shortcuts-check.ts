import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { KeybindingsManager } from '../apps/cli/src/tui/keybindings.ts';
import { buildTuiShortcutsHelpLines } from '../apps/cli/src/tui/modal-key-contexts.ts';
import { findShortcutCollisions, SHORTCUT_REGISTRY } from '../apps/web/src/lib/shortcut-registry.ts';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);

/**
 * Strict allowlist of non-test WebUI source files permitted to attach global
 * `window` / `globalThis` `keydown` listeners. Every other component must route
 * shortcuts through `shortcut-registry.ts` / `keyboard-shortcut-guards.ts` or
 * `modal-portal.ts`.
 */
const ALLOWED_WINDOW_KEYDOWN_FILES = new Set<string>([
  'apps/web/src/lib/modal-portal.ts',
  // Before all others, so that one press answers one thing.
  'apps/web/src/lib/keypress-guard.ts',
  // Only notes when a key was pressed, for any key.
  'apps/web/src/lib/click-guard.ts',
  // Only notes that typing goes on, for any key.
  'apps/web/src/lib/type-ahead.ts',
  // Only while a chat is carried with the mouse: Escape puts it back.
  'apps/web/src/lib/drag-row.ts',
  // Only in the field for what is typed into the agent's browser: every key there is for the page that is shown.
  'apps/web/src/components/BrowserStage.tsx',
  'apps/web/src/App.tsx',
  'apps/web/src/components/ChatView.tsx',
]);

function collectWebSourceFiles(rootDir: string): string[] {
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
      } else if (
        st.isFile()
        && (entry.endsWith('.ts') || entry.endsWith('.tsx'))
        && !entry.endsWith('.test.ts')
        && !entry.endsWith('.test.tsx')
        && !entry.endsWith('.d.ts')
      ) {
        out.push(full);
      }
    }
  };
  walk(rootDir);
  return out.sort();
}

function isGlobalWindowTarget(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) {
    return expr.text === 'window' || expr.text === 'globalThis';
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return expr.expression.text === 'globalThis' && expr.name.text === 'window';
  }
  return false;
}

function main(): void {
  const violations: string[] = [];

  // 1. WebUI SHORTCUT_REGISTRY collision check
  if (SHORTCUT_REGISTRY.length === 0) {
    violations.push('WebUI SHORTCUT_REGISTRY is empty');
  }
  const webCollisions = findShortcutCollisions(SHORTCUT_REGISTRY);
  for (const col of webCollisions) {
    violations.push(
      `WebUI shortcut collision in scope "${col.scope}" on chord "${col.chordKey}": ${col.specA} vs ${col.specB}`,
    );
  }

  // 2. TUI KeybindingsManager conflict check across all default contexts
  const kb = new KeybindingsManager();
  const contextIds = kb.getRegisteredContextIds();
  if (contextIds.length === 0) {
    violations.push('TUI KeybindingsManager registered zero contexts');
  }
  const tuiConflicts = kb.getConflicts();
  for (const conflict of tuiConflicts) {
    violations.push(`TUI keybinding conflict: ${conflict.sentence}`);
  }

  // 3. Registry-backed TUI shortcuts help lines check
  const helpLines = buildTuiShortcutsHelpLines(kb);
  const helpText = helpLines.join('\n');
  const requiredHelpMarkers: ReadonlyArray<{ readonly token: string; readonly label: string }> = [
    { token: 'Ctrl+G p', label: 'MCP leader chord (Ctrl+G p)' },
    { token: '/ d', label: 'approval detail shortcut (d)' },
    { token: 'Ctrl+D', label: 'modal delete shortcut (Ctrl+D)' },
  ];
  for (const marker of requiredHelpMarkers) {
    if (!helpText.includes(marker.token)) {
      violations.push(`buildTuiShortcutsHelpLines() missing required registry-backed entry: ${marker.label}`);
    }
  }
  if (!kb.getBindings('approval.detail').includes('d')) {
    violations.push('KeybindingsManager approval.detail default binding must include "d"');
  }

  // 4. AST scan of apps/web/src/**/*.{ts,tsx} (non-test) for window.addEventListener('keydown', ...)
  const repoRoot = resolve('.');
  const webSrcRoot = resolve('apps/web/src');
  const webFiles = collectWebSourceFiles(webSrcRoot);
  const foundWindowKeydownFiles = new Map<string, number>();

  for (const file of webFiles) {
    const rel = relative(repoRoot, file).replace(/\\/g, '/');
    const sourceText = readFileSync(file, 'utf8');
    const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        if (node.expression.name.text === 'addEventListener' && isGlobalWindowTarget(node.expression.expression)) {
          const eventArg = node.arguments[0];
          if (eventArg && ts.isStringLiteralLike(eventArg) && eventArg.text === 'keydown') {
            foundWindowKeydownFiles.set(rel, (foundWindowKeydownFiles.get(rel) ?? 0) + 1);
            if (!ALLOWED_WINDOW_KEYDOWN_FILES.has(rel)) {
              const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              violations.push(
                `${rel}:${pos.line + 1}:${pos.character + 1}: unallowlisted window.addEventListener('keydown', ...) — route through shortcut-registry.ts or modal-portal.ts`,
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // Ensure allowlist stays tight and never retains stale entries
  for (const allowed of ALLOWED_WINDOW_KEYDOWN_FILES) {
    if (!foundWindowKeydownFiles.has(allowed)) {
      violations.push(`Stale allowlist entry in scripts/shortcuts-check.ts: ${allowed} no longer calls window.addEventListener('keydown', ...)`);
    }
  }

  if (violations.length > 0) {
    console.error(`shortcuts:check FAILED (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  const listenerSummary = [...foundWindowKeydownFiles.entries()]
    .map(([file, count]) => `${file}(${count})`)
    .join(', ');
  console.log(
    `shortcuts:check OK (WebUI: ${SHORTCUT_REGISTRY.length} specs / 0 collisions; TUI: ${contextIds.length} contexts / 0 conflicts / ${helpLines.length} help lines verified; AST scanned ${webFiles.length} WebUI files, allowlisted keydown listeners: ${listenerSummary}).`,
  );
}

main();
