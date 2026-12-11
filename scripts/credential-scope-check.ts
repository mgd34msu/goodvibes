import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { BUILTIN_PROVIDERS } from '../packages/driver-native/src/provider-catalog.ts';
import { classifyCredentialScope, CREDENTIAL_SCOPE_DECLARATIONS } from '../packages/policy-jev/src/credential-scope.ts';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const SECRET_RECEIVER_RE = /(?:secrets|secretStore|secretsStore)$/i;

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

// 1. Verify every built-in native provider API key env var is declared as `daemon-needed`
const providerKeys = new Set<string>();
for (const prov of BUILTIN_PROVIDERS) {
  if (prov.apiKeyEnv) providerKeys.add(prov.apiKeyEnv);
  if (prov.altApiKeyEnv) providerKeys.add(prov.altApiKeyEnv);
}
for (const key of providerKeys) {
  const decl = classifyCredentialScope(key);
  if (!decl || decl.scope !== 'daemon-needed') {
    console.error(`CREDENTIAL SCOPE VIOLATION provider-catalog.ts: provider key "${key}" must be declared as "daemon-needed" in packages/policy-jev/src/credential-scope.ts`);
    violations += 1;
  }
}

// 2. AST-verify every literal `secrets.set("<key>", ...)` write across all source files
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'set') {
      const receiverText = node.expression.expression.getText(sf);
      if (SECRET_RECEIVER_RE.test(receiverText)) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
          checkedWrites += 1;
          const key = firstArg.text;
          if (!classifyCredentialScope(key)) {
            console.error(`CREDENTIAL SCOPE VIOLATION ${relative(process.cwd(), file)}: secret key "${key}" is not declared in packages/policy-jev/src/credential-scope.ts`);
            violations += 1;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (violations > 0) {
  console.error(`credential-scope:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log(
  `credential-scope:check OK (${CREDENTIAL_SCOPE_DECLARATIONS.length} declarations, ${providerKeys.size} built-in provider keys + ${checkedWrites} literal writes verified across ${files.length} files).`,
);
