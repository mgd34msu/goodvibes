import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { BUILTIN_PROVIDERS } from '../packages/driver-native/src/provider-catalog.ts';
import { DEFAULT_LOCAL_OPENAI_RUNTIMES } from '../packages/sandbox/src/local-discovery.ts';
import { classifyCredentialScope, CREDENTIAL_SCOPE_DECLARATIONS } from '../packages/policy/src/credential-scope.ts';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const SECRET_RECEIVER_RE = /(?:secrets|secretStore|secretsStore)$/i;
const CREDENTIAL_SCOPE_FILE = resolve('packages/policy/src/credential-scope.ts');
const VALID_EXPLICIT_SCOPES: ReadonlySet<string> = new Set(['daemon-needed', 'surface-local']);

export function unwrapReceiverExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isNonNullExpression(cur)
    || ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function bindingNameContains(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target;
  if (ts.isObjectBindingPattern(name)) {
    return name.elements.some((el) => bindingNameContains(el.name, target));
  }
  if (ts.isArrayBindingPattern(name)) {
    return name.elements.some((el) => !ts.isOmittedExpression(el) && bindingNameContains(el.name, target));
  }
  return false;
}

export function resolveIntraFileConstString(identName: string, callNode: ts.Node): string | undefined {
  let cur: ts.Node | undefined = callNode.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      if (cur.parameters.some((p) => bindingNameContains(p.name, identName))) {
        return undefined;
      }
      if (ts.isFunctionExpression(cur) && cur.name?.text === identName) {
        return undefined;
      }
    }
    if (ts.isClassExpression(cur) && cur.name?.text === identName) {
      return undefined;
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingNameContains(cur.variableDeclaration.name, identName)) {
      return undefined;
    }
    if (
      (ts.isForOfStatement(cur) || ts.isForInStatement(cur) || ts.isForStatement(cur))
      && cur.initializer
      && ts.isVariableDeclarationList(cur.initializer)
      && cur.initializer.declarations.some((d) => bindingNameContains(d.name, identName))
    ) {
      return undefined;
    }

    let statements: ts.NodeArray<ts.Statement> | undefined;
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      statements = cur.statements;
    }
    if (statements) {
      for (const stmt of statements) {
        if (ts.isVariableStatement(stmt)) {
          const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              if (decl.name.text === identName) {
                if (
                  isConst
                  && decl.initializer
                  && (ts.isStringLiteral(decl.initializer) || ts.isNoSubstitutionTemplateLiteral(decl.initializer))
                ) {
                  return decl.initializer.text;
                }
                // Shadowed by a non-const or non-string-literal binding in this scope — do not resolve outward
                return undefined;
              }
            } else if (bindingNameContains(decl.name, identName)) {
              return undefined;
            }
          }
          continue;
        }
        if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === identName) {
          return undefined;
        }
        if (ts.isClassDeclaration(stmt) && stmt.name?.text === identName) {
          return undefined;
        }
        if (ts.isEnumDeclaration(stmt) && stmt.name.text === identName) {
          return undefined;
        }
        if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          if (stmt.importClause.name?.text === identName) return undefined;
          const nb = stmt.importClause.namedBindings;
          if (nb) {
            if (ts.isNamespaceImport(nb) && nb.name.text === identName) return undefined;
            if (ts.isNamedImports(nb) && nb.elements.some((el) => el.name.text === identName)) return undefined;
          }
        }
        if (ts.isImportEqualsDeclaration(stmt) && stmt.name.text === identName) {
          return undefined;
        }
      }
    }
    cur = cur.parent;
  }
  return undefined;
}

function collectSourceTs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const e of entries) {
      if (IGNORE_DIRS.has(e)) continue;
      const full = join(d, e);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && (e.endsWith('.ts') || e.endsWith('.tsx')) && !e.endsWith('.test.ts') && !e.endsWith('.test.tsx')) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

if (import.meta.main) {
const files = [
  ...collectSourceTs(resolve('packages')),
  ...collectSourceTs(resolve('modules')),
  ...collectSourceTs(resolve('apps')),
];

let violations = 0;
let checkedWrites = 0;

// Collect every string/template literal referenced in non-test runtime source (excluding credential-scope.ts)
// plus every literal/template prefix written to `secrets.set(...)`.
const runtimeStringLiterals = new Set<string>();
const secretWritePrefixes: string[] = [];

// 1. Verify every built-in native provider & default local runtime API key env var is declared as `daemon-needed`
const providerKeys = new Set<string>();
for (const prov of BUILTIN_PROVIDERS) {
  if (prov.apiKeyEnv) providerKeys.add(prov.apiKeyEnv);
  if (prov.altApiKeyEnv) providerKeys.add(prov.altApiKeyEnv);
}
for (const rt of DEFAULT_LOCAL_OPENAI_RUNTIMES) {
  if (rt.apiKeyEnv) providerKeys.add(rt.apiKeyEnv);
}
for (const key of providerKeys) {
  const decl = classifyCredentialScope(key);
  if (!decl || decl.scope !== 'daemon-needed') {
    console.error(`CREDENTIAL SCOPE VIOLATION provider-catalog.ts: provider key "${key}" must be declared as "daemon-needed" in packages/policy/src/credential-scope.ts`);
    violations += 1;
  }
}

// 2. AST-verify every literal/template `secrets.set(...)` write AND index all runtime string literals
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const isRegistrySelf = resolve(file) === CREDENTIAL_SCOPE_FILE;

  const visit = (node: ts.Node): void => {
    if (!isRegistrySelf) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        runtimeStringLiterals.add(node.text);
      } else if (ts.isTemplateExpression(node)) {
        if (node.head.text) runtimeStringLiterals.add(node.head.text);
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'set') {
      const receiverText = unwrapReceiverExpression(node.expression.expression).getText(sf);
      if (SECRET_RECEIVER_RE.test(receiverText)) {
        const firstArg = node.arguments[0];
        if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
          checkedWrites += 1;
          const key = firstArg.text;
          secretWritePrefixes.push(key);
          if (!classifyCredentialScope(key)) {
            console.error(`CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: secret key "${key}" is not declared in packages/policy/src/credential-scope.ts`);
            violations += 1;
          }
        } else if (firstArg && ts.isTemplateExpression(firstArg) && firstArg.head.text) {
          checkedWrites += 1;
          const prefixKey = firstArg.head.text;
          secretWritePrefixes.push(prefixKey);
          if (!classifyCredentialScope(prefixKey)) {
            console.error(`CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: template secret key prefix "${prefixKey}..." is not declared in packages/policy/src/credential-scope.ts`);
            violations += 1;
          }
        } else {
          checkedWrites += 1;
          const resolvedConst = firstArg && ts.isIdentifier(firstArg)
            ? resolveIntraFileConstString(firstArg.text, node)
            : undefined;
          if (resolvedConst !== undefined) {
            secretWritePrefixes.push(resolvedConst);
            if (!classifyCredentialScope(resolvedConst)) {
              console.error(`CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: resolved const secret key "${resolvedConst}" is not declared in packages/policy/src/credential-scope.ts`);
              violations += 1;
            }
          } else {
            const thirdArg = node.arguments[2];
            const explicitScope = thirdArg && (ts.isStringLiteral(thirdArg) || ts.isNoSubstitutionTemplateLiteral(thirdArg))
              ? thirdArg.text
              : undefined;
            if (!explicitScope || !VALID_EXPLICIT_SCOPES.has(explicitScope)) {
              console.error(
                `CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: dynamic/computed secret key write "${node.getText(sf)}" must pass an explicit scope literal ('daemon-needed' | 'surface-local') as its 3rd argument`,
              );
              violations += 1;
            }
          }
        }
      }
    }
    // `secrets.setAll({ KEY: ... })` always writes for the daemon, so a computed name needs no scope of its own.
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'setAll'
      && SECRET_RECEIVER_RE.test(unwrapReceiverExpression(node.expression.expression).getText(sf))
    ) {
      const changes = node.arguments[0];
      for (const property of changes && ts.isObjectLiteralExpression(changes) ? changes.properties : []) {
        const name = property.name && ts.isComputedPropertyName(property.name) ? property.name.expression : property.name;
        const key = !name
          ? undefined
          : ts.isTemplateExpression(name) ? name.head.text : ts.isIdentifier(name) && name === property.name || ts.isStringLiteral(name) ? name.text : undefined;
        if (!key) continue;
        checkedWrites += 1;
        if (classifyCredentialScope(key)?.scope === 'daemon-needed') continue;
        console.error(`CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: secret key "${key}" is not declared as "daemon-needed" in packages/policy/src/credential-scope.ts`);
        violations += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// 3. Reverse zero-ghost check: EVERY declared exact key and prefix MUST be backed by real runtime code
for (const decl of CREDENTIAL_SCOPE_DECLARATIONS) {
  if (decl.match === 'exact') {
    if (!runtimeStringLiterals.has(decl.key)) {
      console.error(`CREDENTIAL SCOPE GHOST KEY packages/policy/src/credential-scope.ts: exact key "${decl.key}" is never referenced in runtime source`);
      violations += 1;
    }
  } else {
    // A template that begins with the prefix counts too: the names for `setAll` are often put together first.
    if (!runtimeStringLiterals.has(decl.key) && !secretWritePrefixes.some((k) => k.startsWith(decl.key))) {
      console.error(`CREDENTIAL SCOPE GHOST PREFIX packages/policy/src/credential-scope.ts: prefix "${decl.key}" is never used in runtime source`);
      violations += 1;
    }
  }
}

if (violations > 0) {
  console.error(`credential-scope:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log(
  `credential-scope:check OK (${CREDENTIAL_SCOPE_DECLARATIONS.length} declarations — 0 ghosts, ${providerKeys.size} built-in provider keys + ${checkedWrites} secret writes verified across ${files.length} files).`,
);
}
