import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import type { RpcAuthAccess, RpcAuthPolicy, RpcSessionScopeMode, RpcStepUpMode } from '@goodvibes/contracts';
import { RPC_AUTH_POLICY_MAP } from '../apps/daemon/src/rpc-auth-policy.ts';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const SCAN_ROOTS: readonly string[] = ['packages', 'modules', 'apps'];

const VALID_ACCESS: ReadonlySet<string> = new Set<RpcAuthAccess>(['owner-only', 'admin', 'scoped']);
const VALID_SESSION_SCOPED: ReadonlySet<string> = new Set<RpcSessionScopeMode>(['required', 'filtered', 'forbidden']);
const VALID_STEP_UP: ReadonlySet<string> = new Set<RpcStepUpMode>(['never', 'relay', 'always']);

interface InlineAuthPolicySummary {
  readonly access?: string | undefined;
  readonly peerAllowed?: boolean | undefined;
  readonly sessionScoped?: string | undefined;
  readonly stepUp?: string | undefined;
  readonly requiredScopes?: readonly string[] | undefined;
}

interface RegisteredRpc {
  readonly method: string;
  readonly file: string;
  readonly line: number;
  readonly hasInlineAuthPolicy: boolean;
  readonly inlineAuthPolicy?: InlineAuthPolicySummary | undefined;
}

function collectTsFiles(root: string): string[] {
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
      } else if (st.isFile() && (entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.d.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function isTestFile(filePath: string): boolean {
  return filePath.endsWith('.test.ts') || filePath.endsWith('.test.tsx');
}

function parseSourceFile(filePath: string, sourceText: string): ts.SourceFile {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
}

function readStringLiteralValue(node: ts.Expression): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function readPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function readInlineAuthPolicy(expr: ts.Expression): InlineAuthPolicySummary | undefined {
  if (!ts.isObjectLiteralExpression(expr)) return undefined;
  let access: string | undefined;
  let peerAllowed: boolean | undefined;
  let sessionScoped: string | undefined;
  let stepUp: string | undefined;
  let requiredScopes: string[] | undefined;

  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = readPropertyName(prop.name);
    if (key === 'access') {
      access = readStringLiteralValue(prop.initializer);
    } else if (key === 'peerAllowed') {
      if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) peerAllowed = true;
      else if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) peerAllowed = false;
    } else if (key === 'sessionScoped') {
      sessionScoped = readStringLiteralValue(prop.initializer);
    } else if (key === 'stepUp') {
      stepUp = readStringLiteralValue(prop.initializer);
    } else if (key === 'requiredScopes' && ts.isArrayLiteralExpression(prop.initializer)) {
      const scopes: string[] = [];
      for (const el of prop.initializer.elements) {
        if (ts.isExpression(el)) {
          const val = readStringLiteralValue(el);
          if (val !== undefined) scopes.push(val);
        }
      }
      requiredScopes = scopes;
    }
  }
  return { access, peerAllowed, sessionScoped, stepUp, requiredScopes };
}

function extractRegisteredRpcs(prodFiles: readonly string[], repoRoot: string): RegisteredRpc[] {
  const registered: RegisteredRpc[] = [];
  for (const file of prodFiles) {
    const sourceText = readFileSync(file, 'utf8');
    if (!sourceText.includes('registerRpc')) continue;
    const sf = parseSourceFile(file, sourceText);
    const rel = relative(repoRoot, file).replace(/\\/g, '/');

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const isRegisterRpcCall =
          (ts.isIdentifier(node.expression) && node.expression.text === 'registerRpc')
          || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'registerRpc');
        if (isRegisterRpcCall) {
          const arg0 = node.arguments[0];
          if (arg0 && ts.isObjectLiteralExpression(arg0)) {
            let methodValue: string | undefined;
            let hasInlineAuthPolicy = false;
            let inlineAuthPolicy: InlineAuthPolicySummary | undefined;
            for (const prop of arg0.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const propName = readPropertyName(prop.name);
              if (propName === 'method') {
                methodValue = readStringLiteralValue(prop.initializer);
              } else if (propName === 'authPolicy') {
                hasInlineAuthPolicy = true;
                inlineAuthPolicy = readInlineAuthPolicy(prop.initializer);
              }
            }
            if (methodValue !== undefined) {
              const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              registered.push({
                method: methodValue,
                file: rel,
                line: pos.line + 1,
                hasInlineAuthPolicy,
                inlineAuthPolicy,
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return registered;
}

function validatePolicyObject(method: string, source: string, policy: RpcAuthPolicy): string | null {
  if (!VALID_ACCESS.has(policy.access)) {
    return `RPC INVALID AUTH POLICY "${method}" (${source}): invalid access "${String(policy.access)}"`;
  }
  if (policy.sessionScoped !== undefined && !VALID_SESSION_SCOPED.has(policy.sessionScoped)) {
    return `RPC INVALID AUTH POLICY "${method}" (${source}): invalid sessionScoped "${String(policy.sessionScoped)}"`;
  }
  if (policy.stepUp !== undefined && !VALID_STEP_UP.has(policy.stepUp)) {
    return `RPC INVALID AUTH POLICY "${method}" (${source}): invalid stepUp "${String(policy.stepUp)}"`;
  }
  if (policy.access === 'scoped') {
    const scopes = policy.requiredScopes;
    if (!scopes || scopes.length === 0 || scopes.some((s) => typeof s !== 'string' || s.trim().length === 0)) {
      return `RPC INVALID AUTH POLICY "${method}" (${source}): scoped policy requires non-empty requiredScopes`;
    }
  }
  return null;
}

const repoRoot = resolve('.');
const prodFiles = SCAN_ROOTS
  .flatMap((root) => collectTsFiles(resolve(repoRoot, root)))
  .filter((file) => !isTestFile(file))
  .sort();

const registeredRpcs = extractRegisteredRpcs(prodFiles, repoRoot);

let violations = 0;

// 1. Zero duplicate registered RPC method names.
const registeredByMethod = new Map<string, RegisteredRpc>();
for (const rpc of registeredRpcs) {
  const existing = registeredByMethod.get(rpc.method);
  if (existing) {
    console.error(
      `RPC DUPLICATE "${rpc.method}": registered at both ${existing.file}:${existing.line} and ${rpc.file}:${rpc.line}`,
    );
    violations += 1;
  } else {
    registeredByMethod.set(rpc.method, rpc);
  }
}

// 2. Exhaustive authPolicy classification for every registered RPC.
const accessCounts: Record<RpcAuthAccess, number> = {
  'owner-only': 0,
  admin: 0,
  scoped: 0,
};
let inlineCount = 0;

for (const method of [...registeredByMethod.keys()].sort()) {
  const rpc = registeredByMethod.get(method);
  if (!rpc) continue;

  const hasMapEntry = Object.prototype.hasOwnProperty.call(RPC_AUTH_POLICY_MAP, method);
  const mapPolicy = hasMapEntry ? RPC_AUTH_POLICY_MAP[method] : undefined;

  if (!rpc.hasInlineAuthPolicy && mapPolicy === undefined) {
    console.error(
      `RPC UNCLASSIFIED AUTH POLICY "${method}" (${rpc.file}:${rpc.line}): declare inline authPolicy or add to RPC_AUTH_POLICY_MAP in apps/daemon/src/rpc-auth-policy.ts`,
    );
    violations += 1;
    continue;
  }

  if (rpc.hasInlineAuthPolicy) {
    inlineCount += 1;
    if (rpc.inlineAuthPolicy) {
      if (rpc.inlineAuthPolicy.access !== undefined && !VALID_ACCESS.has(rpc.inlineAuthPolicy.access)) {
        console.error(
          `RPC INVALID INLINE AUTH POLICY "${method}" (${rpc.file}:${rpc.line}): invalid access "${rpc.inlineAuthPolicy.access}"`,
        );
        violations += 1;
        continue;
      }
      if (rpc.inlineAuthPolicy.sessionScoped !== undefined && !VALID_SESSION_SCOPED.has(rpc.inlineAuthPolicy.sessionScoped)) {
        console.error(
          `RPC INVALID INLINE AUTH POLICY "${method}" (${rpc.file}:${rpc.line}): invalid sessionScoped "${rpc.inlineAuthPolicy.sessionScoped}"`,
        );
        violations += 1;
        continue;
      }
      if (rpc.inlineAuthPolicy.stepUp !== undefined && !VALID_STEP_UP.has(rpc.inlineAuthPolicy.stepUp)) {
        console.error(
          `RPC INVALID INLINE AUTH POLICY "${method}" (${rpc.file}:${rpc.line}): invalid stepUp "${rpc.inlineAuthPolicy.stepUp}"`,
        );
        violations += 1;
        continue;
      }
      if (
        mapPolicy !== undefined
        && rpc.inlineAuthPolicy.access !== undefined
        && rpc.inlineAuthPolicy.access !== mapPolicy.access
      ) {
        console.error(
          `RPC AUTH POLICY MISMATCH "${method}" (${rpc.file}:${rpc.line}): inline access "${rpc.inlineAuthPolicy.access}" conflicts with RPC_AUTH_POLICY_MAP "${mapPolicy.access}"`,
        );
        violations += 1;
        continue;
      }
    }
  }

  if (mapPolicy !== undefined) {
    const err = validatePolicyObject(method, 'RPC_AUTH_POLICY_MAP', mapPolicy);
    if (err) {
      console.error(err);
      violations += 1;
      continue;
    }
    accessCounts[mapPolicy.access] += 1;
  } else if (rpc.inlineAuthPolicy?.access && VALID_ACCESS.has(rpc.inlineAuthPolicy.access)) {
    accessCounts[rpc.inlineAuthPolicy.access as RpcAuthAccess] += 1;
  }
}

// 3. Zero stale entries in RPC_AUTH_POLICY_MAP.
const mapKeys = Object.keys(RPC_AUTH_POLICY_MAP);
for (const method of mapKeys) {
  if (!registeredByMethod.has(method)) {
    console.error(
      `RPC STALE AUTH POLICY ENTRY "${method}": listed in RPC_AUTH_POLICY_MAP but not registered by any registerRpc() call`,
    );
    violations += 1;
  }
}

const summary =
  `total=${registeredByMethod.size} `
  + `owner-only=${accessCounts['owner-only']} `
  + `admin=${accessCounts.admin} `
  + `scoped=${accessCounts.scoped} `
  + `inline=${inlineCount} `
  + `map=${mapKeys.length}`;

if (violations > 0) {
  console.error(`rpc-auth:check FAILED (${violations} violation(s); ${summary}).`);
  process.exit(1);
}

console.log(`rpc-auth:check OK (${summary}).`);
