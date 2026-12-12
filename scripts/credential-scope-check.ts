import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { BUILTIN_PROVIDERS } from '../packages/driver-native/src/provider-catalog.ts';
import { DEFAULT_LOCAL_OPENAI_RUNTIMES } from '../packages/sandbox/src/local-discovery.ts';
import { classifyCredentialScope, CREDENTIAL_SCOPE_DECLARATIONS } from '../packages/policy/src/credential-scope.ts';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const SECRET_RECEIVER_RE = /(?:secrets|secretStore|secretsStore)$/i;
const CREDENTIAL_SCOPE_FILE = resolve('packages/policy/src/credential-scope.ts');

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
      const receiverText = node.expression.expression.getText(sf);
      if (SECRET_RECEIVER_RE.test(receiverText)) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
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
        }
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
    const backedBySecretWrite = secretWritePrefixes.some((k) => k.startsWith(decl.key));
    if (!backedBySecretWrite) {
      console.error(`CREDENTIAL SCOPE GHOST PREFIX packages/policy/src/credential-scope.ts: prefix "${decl.key}" has no matching secrets.set(...) usage in runtime source`);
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
