/**
 * The admission scan the test runner applies to selected files before running.
 * Refuses flaky/anti-pattern forms: clock sleeps (`Bun.sleep`, `Bun['sleep']`,
 * `Atomics.wait`, `setTimeout`-resolved promises, `Promise.withResolvers` +
 * `setTimeout`, `timers/promises`, `page.waitForTimeout`), snapshot matchers,
 * module mocks (`mock.module`, `jest.mock`, `vi.mock`), committed
 * `.skip`/`.todo`/`.fixme`/`.only` modifiers (`fit`, `fdescribe`, `xit`,
 * `xtest`, `xdescribe`), and retries in `bunfig.toml` or `playwright.config.ts`.
 *
 * Each file is parsed with the TypeScript parser so strings, templates, comments,
 * and unrelated object methods never match.
 *
 *   bun packages/engine/scripts/test-scan.ts             scan Playwright journeys, helpers, and Playwright config
 *   bun packages/engine/scripts/test-scan.ts <file>...   scan the named files
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export interface ScanFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Test files the runner does not start: the web UI's Playwright journeys run under Playwright. */
const OUTSIDE_RUNNER_DIRECTORIES = ['products/webui/e2e'];
const OUTSIDE_RUNNER_FILE = /\.e2e\.ts$/;
/** Test roots whose non-test, non-fixture `.ts`/`.tsx` support and harness files are scanned alongside tests. */
const HELPER_DIRECTORIES = [
  'packages/engine/test',
  'packages/judgment/test',
  'products/agent/src/test',
  'products/daemon/src/test',
  'products/tui/src/test',
  'products/webui/src/test',
  'products/webui/src/test-support',
  'products/webui/e2e/support',
  'products/webui/scripts/helpers',
  'scripts/test-helpers',
];
/** Subdirectory names under test roots that hold non-helper fixtures or compile-only type tests. */
const HELPER_SKIP_DIRECTORIES = new Set(['fixtures', 'types']);
/** Individual test setup/helper files outside helper directories scanned alongside tests. */
const HELPER_FILES = [
  'products/webui/src/test-setup.ts',
];
const HELPER_FILE = /\.tsx?$/;
const TEST_OR_TYPE_TEST_FILE = /\.(?:test|type-test|e2e)\.tsx?$/;
/** Playwright config files checked for non-zero retries. */
const PLAYWRIGHT_CONFIG_FILES = ['products/webui/playwright.config.ts'];

const CHAIN_ROOTS = new Set(['test', 'it', 'describe']);
const SKIPPING = new Set(['skip', 'todo', 'skipIf', 'todoIf', 'fixme', 'only']);
const SKIPPING_ALIASES = new Set(['xit', 'xtest', 'xdescribe']);
const FOCUSING_ALIASES = new Set(['fit', 'fdescribe']);
const SNAPSHOTS = new Set(['toMatchSnapshot', 'toMatchInlineSnapshot', 'toThrowErrorMatchingSnapshot', 'toThrowErrorMatchingInlineSnapshot']);
const TIMER_PROMISE_MODULES = new Set(['timers/promises', 'node:timers/promises']);

function scriptKind(path: string): ts.ScriptKind {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function memberText(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const arg = node.argumentExpression;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  return undefined;
}

/** Scan one file's text for disallowed flaky/mock test forms. */
export function scanTestSource(file: string, text: string): ScanFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const findings: ScanFinding[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const report = (node: ts.Node, rule: string): void => {
    findings.push({ file, line: lineOf(node), rule });
  };

  const aliases = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const from = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (from === 'bun:test' && bindings) {
      if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const element of bindings.elements) aliases.set(element.name.text, (element.propertyName ?? element.name).text);
    }
    if (TIMER_PROMISE_MODULES.has(from)) {
      if (statement.importClause?.name) {
        report(statement.importClause.name, `default import from ${from} (use named non-timer imports only)`);
      }
      if (bindings && ts.isNamespaceImport(bindings)) {
        report(bindings, `namespace import from ${from} (use named non-timer imports only)`);
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (imported === 'setTimeout' || imported === 'scheduler') report(element, `${imported} from ${from} (a promise resolved by a timer)`);
        }
      }
    }
  }

  const apiName = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) return aliases.get(expression.text) ?? expression.text;
    if ((ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      && ts.isIdentifier(expression.expression) && namespaces.has(expression.expression.text)) {
      return memberText(expression);
    }
    return undefined;
  };

  const chain = (callee: ts.Expression): { root: string | undefined; modifiers: string[] } => {
    const modifiers: string[] = [];
    let current = callee;
    for (;;) {
      const named = apiName(current);
      if (named !== undefined && (CHAIN_ROOTS.has(named) || SKIPPING_ALIASES.has(named) || FOCUSING_ALIASES.has(named))) {
        return { root: named, modifiers };
      }
      if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
        const name = memberText(current);
        if (name !== undefined) modifiers.unshift(name);
        current = current.expression;
      }
      else if (ts.isCallExpression(current)) current = current.expression;
      else return { root: undefined, modifiers };
    }
  };

  const mentions = (node: ts.Node, name: string): boolean => {
    if (ts.isIdentifier(node) && node.text === name) return true;
    return ts.forEachChild(node, (child) => mentions(child, name) || undefined) ?? false;
  };

  const isSetTimeout = (callee: ts.Expression): boolean =>
    (ts.isIdentifier(callee) && callee.text === 'setTimeout')
    || ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && memberText(callee) === 'setTimeout');

  const isPromiseWithResolvers = (expr: ts.Expression): boolean => {
    if (!ts.isCallExpression(expr)) return false;
    const callee = expr.expression;
    if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false;
    return ts.isIdentifier(callee.expression) && callee.expression.text === 'Promise' && memberText(callee) === 'withResolvers';
  };

  const enclosingScope = (node: ts.Node): ts.Node => {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (ts.isBlock(current) || ts.isSourceFile(current) || ts.isCaseClause(current) || ts.isDefaultClause(current)) return current;
      current = current.parent;
    }
    return source;
  };

  const scanScopeForDeferredTimeout = (scope: ts.Node, resolveIdentifier: string | undefined, deferredIdentifier: string | undefined): void => {
    if (!resolveIdentifier && !deferredIdentifier) return;
    const referencesDeferredResolve = (node: ts.Node): boolean => {
      if (resolveIdentifier && ts.isIdentifier(node) && node.text === resolveIdentifier) return true;
      if (deferredIdentifier && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && ts.isIdentifier(node.expression) && node.expression.text === deferredIdentifier && memberText(node) === 'resolve') {
        return true;
      }
      return ts.forEachChild(node, (child) => referencesDeferredResolve(child) || undefined) ?? false;
    };
    const walkScope = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isSetTimeout(node.expression) && node.arguments[0] && referencesDeferredResolve(node.arguments[0])) {
        report(node, 'a Promise.withResolvers() promise resolved by setTimeout');
      }
      ts.forEachChild(node, walkScope);
    };
    walkScope(scope);
  };

  const checkWithResolversDecl = (decl: ts.VariableDeclaration): void => {
    if (!decl.initializer || !isPromiseWithResolvers(decl.initializer)) return;
    let resolveIdentifier: string | undefined;
    let deferredIdentifier: string | undefined;
    if (ts.isIdentifier(decl.name)) {
      deferredIdentifier = decl.name.text;
    } else if (ts.isObjectBindingPattern(decl.name)) {
      for (const element of decl.name.elements) {
        const prop = element.propertyName;
        const key = prop === undefined
          ? (ts.isIdentifier(element.name) ? element.name.text : undefined)
          : (ts.isIdentifier(prop) || ts.isStringLiteral(prop) ? prop.text : undefined);
        if (key === 'resolve' && ts.isIdentifier(element.name)) {
          resolveIdentifier = element.name.text;
        }
      }
    }
    scanScopeForDeferredTimeout(enclosingScope(decl), resolveIdentifier, deferredIdentifier);
  };

  const checkPromise = (expression: ts.NewExpression): void => {
    if (!ts.isIdentifier(expression.expression) || expression.expression.text !== 'Promise') return;
    const executor = expression.arguments?.[0];
    if (!executor || !(ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))) return;
    const first = executor.parameters[0]?.name;
    if (!first || !ts.isIdentifier(first)) return;
    const resolveName = first.text;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isSetTimeout(node.expression) && node.arguments[0] && mentions(node.arguments[0], resolveName)) {
        report(node, 'a promise resolved by setTimeout');
      }
      ts.forEachChild(node, visit);
    };
    visit(executor.body);
  };

  const checkCall = (call: ts.CallExpression): void => {
    const callee = call.expression;
    const named = apiName(callee);
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const method = memberText(callee);
      if (method !== undefined) {
        if (SNAPSHOTS.has(method)) report(ts.isPropertyAccessExpression(callee) ? callee.name : callee, method);
        if (method === 'waitForTimeout') report(ts.isPropertyAccessExpression(callee) ? callee.name : callee, 'waitForTimeout(');
        if (method === 'module' && apiName(callee.expression) === 'mock') report(callee, 'mock.module(');
        if (method === 'mock' && ts.isIdentifier(callee.expression) && (callee.expression.text === 'jest' || callee.expression.text === 'vi')) {
          report(callee, `${callee.expression.text}.mock(`);
        }
        if (SKIPPING.has(method)) {
          const { root } = chain(callee.expression);
          if (root !== undefined && CHAIN_ROOTS.has(root)) {
            report(ts.isPropertyAccessExpression(callee) ? callee.name : callee, `.${method}(`);
          }
        }
      }
    }
    if (named !== undefined && SKIPPING_ALIASES.has(named)) report(callee, `${named}( (a skipped test)`);
    if (named !== undefined && FOCUSING_ALIASES.has(named)) report(callee, `${named}( (a focused test)`);
  };

  const resolveFromObjectLiteral = (obj: ts.ObjectLiteralExpression): string | undefined => {
    for (const prop of obj.properties) {
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'resolve') {
        return prop.name.text;
      }
      if (ts.isPropertyAssignment(prop)) {
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)
          ? prop.name.text
          : undefined;
        if (key !== 'resolve') continue;
        const target = ts.isBinaryExpression(prop.initializer) && prop.initializer.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ? prop.initializer.left
          : prop.initializer;
        if (ts.isIdentifier(target)) return target.text;
      }
    }
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) checkCall(node);
    else if (ts.isNewExpression(node)) checkPromise(node);
    else if (ts.isVariableDeclaration(node)) checkWithResolversDecl(node);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isPromiseWithResolvers(node.right)) {
      if (ts.isIdentifier(node.left)) {
        scanScopeForDeferredTimeout(enclosingScope(node), undefined, node.left.text);
      } else if (ts.isObjectLiteralExpression(node.left)) {
        scanScopeForDeferredTimeout(enclosingScope(node), resolveFromObjectLiteral(node.left), undefined);
      }
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression)) {
      const member = memberText(node);
      if (node.expression.text === 'Bun' && (member === 'sleep' || member === 'sleepSync')) {
        report(node, ts.isPropertyAccessExpression(node) ? `Bun.${member}` : `Bun['${member}']`);
      } else if (node.expression.text === 'Atomics' && member === 'wait') {
        report(node, ts.isPropertyAccessExpression(node) ? 'Atomics.wait' : "Atomics['wait']");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return findings;
}

/** Scan files on disk; `label` maps an absolute path to the name findings carry. */
export function scanTestFiles(paths: readonly string[], label: (path: string) => string = (path) => path): ScanFinding[] {
  return paths.flatMap((path) => scanTestSource(label(path), readFileSync(path, 'utf8')));
}

/** Keys of a `[test]` table in bunfig.toml that would retry a failure. */
const BUNFIG_RETRY_KEYS = new Set(['retry', 'rerunEach', 'rerun-each']);

/** `[test]` settings in a bunfig.toml that retry failures, as findings. */
export function scanBunfig(file: string, text: string): ScanFinding[] {
  const findings: ScanFinding[] = [];
  let table = '';
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/#.*$/, '').trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { table = header[1]!.trim(); return; }
    const key = /^([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
    const dotted = /^test\.([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
    const name = table === 'test' ? key : dotted;
    if (name !== undefined && BUNFIG_RETRY_KEYS.has(name)) findings.push({ file, line: index + 1, rule: `bunfig [test] ${name}` });
  });
  return findings;
}

/** Playwright config settings that would retry a failure (`retries > 0`) or allow `.only` (`forbidOnly: false`), as findings. */
export function scanPlaywrightConfig(file: string, text: string): ScanFinding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const findings: ScanFinding[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const checkRetriesExpr = (expr: ts.Expression): void => {
    if (ts.isNumericLiteral(expr)) {
      const value = Number(expr.text);
      if (value > 0) findings.push({ file, line: lineOf(expr), rule: `playwright.config retries (${value})` });
      return;
    }
    ts.forEachChild(expr, (child) => {
      if (ts.isExpression(child)) checkRetriesExpr(child);
    });
  };
  const checkForbidOnlyExpr = (expr: ts.Expression): void => {
    if (ts.isParenthesizedExpression(expr)) {
      checkForbidOnlyExpr(expr.expression);
      return;
    }
    if (expr.kind === ts.SyntaxKind.FalseKeyword) {
      findings.push({ file, line: lineOf(expr), rule: 'playwright.config forbidOnly (false)' });
      return;
    }
    if (ts.isConditionalExpression(expr)) {
      checkForbidOnlyExpr(expr.whenTrue);
      checkForbidOnlyExpr(expr.whenFalse);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined;
      if (name === 'retries') checkRetriesExpr(node.initializer);
      else if (name === 'forbidOnly') checkForbidOnlyExpr(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function walkFiles(
  root: string,
  directories: readonly string[],
  pattern: RegExp,
  options?: { readonly skipDirectories?: ReadonlySet<string>; readonly excludeFile?: RegExp },
): string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.') || options?.skipDirectories?.has(entry.name)) continue;
        visit(path);
      } else if (entry.isFile() && pattern.test(entry.name) && !options?.excludeFile?.test(entry.name)) {
        found.push(path);
      }
    }
  };
  for (const directory of directories) visit(join(root, directory));
  return found.sort();
}

/** The test files the runner does not start, from the repository root. */
export function outsideRunnerTestFiles(root: string = REPO_ROOT): string[] {
  return walkFiles(root, OUTSIDE_RUNNER_DIRECTORIES, OUTSIDE_RUNNER_FILE);
}

/** Shared test helper and support files scanned alongside tests. */
export function helperTestFiles(root: string = REPO_ROOT): string[] {
  const fromDirs = walkFiles(root, HELPER_DIRECTORIES, HELPER_FILE, {
    skipDirectories: HELPER_SKIP_DIRECTORIES,
    excludeFile: TEST_OR_TYPE_TEST_FILE,
  });
  const direct = HELPER_FILES.map((path) => join(root, path)).filter((path) => existsSync(path));
  return [...new Set([...fromDirs, ...direct])].sort();
}

/** Playwright config files checked for non-zero retry settings. */
export function playwrightConfigFiles(root: string = REPO_ROOT): string[] {
  return PLAYWRIGHT_CONFIG_FILES.map((path) => join(root, path)).filter((path) => existsSync(path)).sort();
}

if (import.meta.main) {
  const named = process.argv.slice(2);
  const label = (path: string): string => relative(REPO_ROOT, path).split(sep).join('/');
  const sourcePaths = named.length > 0
    ? named.map((path) => resolve(path))
    : [...new Set([...outsideRunnerTestFiles(), ...helperTestFiles()])].sort();
  const configPaths = named.length > 0
    ? sourcePaths.filter((path) => /^playwright\.config\.[cm]?[jt]s$/.test(basename(path)))
    : playwrightConfigFiles();
  const findings = [
    ...scanTestFiles(sourcePaths, label),
    ...configPaths.flatMap((path) => scanPlaywrightConfig(label(path), readFileSync(path, 'utf8'))),
  ].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const finding of findings) console.log(`  ${finding.file}:${finding.line}  ${finding.rule}`);
  const totalFiles = new Set([...sourcePaths, ...configPaths]).size;
  console.log(`test-scan: ${totalFiles} file(s), ${findings.length} finding(s)`);
  process.exitCode = findings.length > 0 ? 1 : 0;
}
