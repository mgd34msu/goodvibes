// check-credential-scope.ts
//
// CI check: a credential this platform stores must be CLASSIFIED
// before it can be stored.
//
// The defect this gate exists to stop recurring. Three times now a credential
// captured on one surface has been unreadable to the daemon that actually uses
// it, Google mail, payment card fields, the Telegram bot username. Each time
// the immediate cause was different (a wrong default, a forced scope, a bare
// key name nothing derived) and each time the underlying cause was the same:
// nothing anywhere in the codebase stated whether the daemon needed that
// credential, so no code could route it and no reviewer could check.
//
// `platform/config/credential-scope-registry.ts` is where that statement lives.
// This script fails the build when a secret-store write names a key the
// registry does not cover, so "which is it" is a question that has to be
// answered before the write can land rather than after an operator finds the
// capability silently dead.
//
// What counts as covered:
//   - a key the registry declares (exact name or declared prefix), OR
//   - a key derived from a daemon-owned config path (daemonSecretKeyFor), OR
//   - a call site that passes an explicit `scope:`, the author said where it
//     goes, on purpose, in code a reviewer can see. This is the escape hatch
//     for names only an operator can choose (a custom provider's key, a
//     `/secrets set` argument), and it is deliberately the LOUD one.
//
// Only literal key names are checked. A computed key (`secretKeyFor(name)`) is
// reported when it has no explicit scope, because that is exactly the shape
// that produced the per-subscription calendar keys nobody classified.
//
// Test-harness overrides:
//   CREDENTIAL_SCOPE_ROOT     , override the repo root directory
//   CREDENTIAL_SCOPE_DIRS_JSON, JSON array of dirs to scan, repo-relative
//
// Usage:
//   bun run credential-scope:check
//   bun packages/engine/scripts/check-credential-scope.ts

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import {
  findCredentialScopeDeclaration,
} from '../platform/src/platform/config/credential-scope-registry.ts';
import { daemonSecretKeyFor, listDaemonOwnedSecretKeys } from '../platform/src/platform/config/daemon-secret-keys.ts';
import { looksLikeSecretKey, undeclaredSchemaKeys } from './credential-key-names.ts';
import { CONFIG_SCHEMA } from '../platform/src/platform/config/schema.ts';
import { getBuiltinSetupSchema } from '../platform/src/platform/channels/builtin/setup-schema.ts';
import { DEFAULT_POLICY } from '../platform/src/platform/channels/reply-policy.ts';
import type { ChannelSurface } from '../platform/src/platform/channels/types.ts';
import { structuredCredentialConfigSchemaFailures } from '../platform/src/platform/config/structured-credential-config.ts';

const REPO_ROOT = process.env['CREDENTIAL_SCOPE_ROOT'] ?? resolve(import.meta.dir, '..', '..', '..');
const DEFAULT_DIRS = [
  'packages/engine/platform/src',
  'packages/engine/terminal-shell/src',
  'products/tui/src',
  'products/agent/src',
  'products/daemon/src',
];
const SCAN_DIRS: readonly string[] = process.env['CREDENTIAL_SCOPE_DIRS_JSON']
  ? (JSON.parse(process.env['CREDENTIAL_SCOPE_DIRS_JSON']!) as string[])
  : DEFAULT_DIRS;

const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', '.git', 'generated', 'vendor', '__snapshots__']);

/**
 * A secret WRITE, in the two shapes the platform uses.
 *
 * `.set(` on a secrets manager or an injected secret port, and the
 * `storeSecret(` helper the Cloudflare manager wraps its writes in. Reads are
 * not scanned: reading an unclassified key is not what strands it.
 */
const WRITE_CALL = /(?:secrets?|secretsManager|secretStore|store|deps\.secrets|this\.secrets)\s*\.\s*set\s*\(|storeSecret\s*\(|setSecret\s*\(/g;

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
  readonly reason: string;
}

function walk(target: string, out: string[]): void {
  let stat: ReturnType<typeof statSync>;
  try { stat = statSync(target); } catch { return; }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) {
      if (SKIP_DIR_NAMES.has(entry)) continue;
      walk(join(target, entry), out);
    }
    return;
  }
  if (target.endsWith('.ts') && !target.endsWith('.d.ts')) out.push(target);
}

/**
 * The call's full argument text, from the opening paren to its match.
 *
 * Read forward across newlines because a multi-line call is the common shape:
 * `await deps.secrets.set(\n  GOOGLE_SECRET_KEYS.oauthRefreshToken,\n  value,\n)`.
 */
function callArguments(source: string, openParenIndex: number): string {
  let depth = 0;
  for (let i = openParenIndex; i < source.length && i < openParenIndex + 4_000; i += 1) {
    const char = source[i];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIndex + 1, i);
    }
  }
  return source.slice(openParenIndex + 1, openParenIndex + 400);
}

/**
 * Blank out comments so prose describing a write is never mistaken for one.
 *
 * Replaced with spaces rather than removed, so every byte offset, and
 * therefore every reported line number, still points at the real source.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (line, lead: string) => lead + ' '.repeat(line.length - lead.length));
}

/**
 * Every `const NAME = 'LITERAL'` in the scanned source.
 *
 * A write almost never spells its key inline, it names a constant
 * (`CLOUDFLARE_API_TOKEN_KEY`). Resolving those is the difference between a
 * gate that checks the real key set and one that shouts at every call site.
 */
function buildConstantTable(files: readonly string[]): ReadonlyMap<string, string> {
  const table = new Map<string, string>();
  // `const NAME = <expr>;`, the expression is evaluated by
  // `evaluateKeyExpression`, so `daemonSecretKeyFor('cluster.groupMaterial')`
  // resolves the same way the routing resolves it.
  // The optional type annotation must not cross a line or a statement: `[^=]`
  // alone matched newlines, so `declare const secrets: {...};` swallowed the
  // NEXT declaration's name and the real constant never entered the table.
  // Only top-level declarations (`^`) enter the cross-file constant table, so a
  // local `const key = ...` inside a function never shadows passthrough `key`
  // parameters in other files.
  const declaration = /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[^=;\n]+?)?=\s*([^;\n]+);/gm;
  // `GOOGLE_SECRET_KEYS = { appPassword: daemonSecretKeyFor('surfaces.email.password') }`
  //, a member of an object literal, which is how the derived key sets are
  // written. Resolved to `OBJECT.member` entries so a call that names one is
  // checked rather than written off as computed.
  const objectLiteral = /^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[^=]+)?=\s*\{([\s\S]*?)\n\}/gm;
  const member = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([^,\n]+)/g;
  const sources = files.map((file) => withoutComments(readFileSync(file, 'utf-8')));

  // Two passes: a constant may name another declared earlier in a file this
  // walk has not reached yet, and a single pass would call it unresolvable.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const source of sources) {
      declaration.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = declaration.exec(source)) !== null) {
        const name = match[1]!;
        if (table.has(name)) continue;
        const value = evaluateKeyExpression(match[2]!.trim(), table);
        if (value !== null) table.set(name, value);
      }
      objectLiteral.lastIndex = 0;
      while ((match = objectLiteral.exec(source)) !== null) {
        const objectName = match[1]!;
        const body = match[2]!;
        member.lastIndex = 0;
        let entry: RegExpExecArray | null;
        while ((entry = member.exec(body)) !== null) {
          const key = `${objectName}.${entry[1]!}`;
          if (table.has(key)) continue;
          const resolved = evaluateKeyExpression(entry[2]!.trim(), table);
          if (resolved !== null) table.set(key, resolved);
        }
      }
    }
  }
  return table;
}

/**
 * Evaluate a key expression the way the platform actually writes them.
 *
 * Three shapes and no more: a string literal, a name already in the table, and
 * `daemonSecretKeyFor(<one of those>)`, the platform-wide derivation. Calling
 * the real function rather than reimplementing it means this gate cannot
 * disagree with the routing about what a key is called.
 */
function evaluateKeyExpression(expression: string, table: ReadonlyMap<string, string>): string | null {
  const literal = /^(['"`])([A-Za-z0-9_.:/-]+)\1$/.exec(expression);
  if (literal?.[2]) return literal[2];
  const derived = /^daemonSecretKeyFor\s*\(\s*(.+?)\s*\)$/.exec(expression);
  if (derived?.[1]) {
    const inner = evaluateKeyExpression(derived[1], table);
    return inner === null ? null : daemonSecretKeyFor(inner);
  }
  const named = /^([A-Za-z_$][A-Za-z0-9_$.]*)$/.exec(expression);
  return named?.[1] ? table.get(named[1]) ?? null : null;
}

/**
 * The key name a call names: a string literal, or a constant that resolves to
 * one. Returns null when the key is genuinely computed at runtime.
 */
function resolvedKey(args: string, constants: ReadonlyMap<string, string>): string | null {
  const quoted = /^\s*(['"`])([A-Za-z0-9_.:/-]+)\1/.exec(args);
  if (quoted?.[2]) return quoted[2];
  const identifier = /^\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*(?:,|$)/.exec(args);
  const name = identifier?.[1];
  if (name === undefined) return null;
  return evaluateKeyExpression(name, constants);
}

/**
 * True when this is the DEFINITION of a helper rather than a call to one.
 * `storeSecret(key: string, value: string)` is a signature; it stores nothing.
 */
function isDefinition(args: string): boolean {
  return /^\s*[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*(?:string|unknown)\b/.test(args);
}

/**
 * Functions that produce a daemon-owned key BY CONSTRUCTION.
 *
 * `daemonSecretKeyFor` is the platform's one derivation: it turns a config path
 * into the secret name that path owns, and `isDaemonNeededSecretKey` recognises
 * exactly what it produces. `replicatedSecretKeyFor` delegates to it. A key
 * built by either is classified whatever the argument turns out to be at
 * runtime, so a call to one is not an unclassified write.
 */
const DERIVING_FUNCTIONS = new Set(['daemonSecretKeyFor', 'replicatedSecretKeyFor']);

/**
 * Grow the deriving set with local one-line wrappers around it.
 *
 * `function tokenKey(provider) { return daemonSecretKeyFor(`calendar.${provider}.tokens`); }`
 * is the derivation with a name on it, and a module is entitled to name it.
 * Found by reading the body rather than by listing the wrapper here, so a
 * wrapper that stops deriving stops being trusted the moment it changes.
 */
function collectDerivingWrappers(sources: readonly string[]): void {
  const wrapper = /function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*:\s*string\s*\{\s*return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  // Repeat so a wrapper around a wrapper is reached.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const source of sources) {
      wrapper.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = wrapper.exec(source)) !== null) {
        if (DERIVING_FUNCTIONS.has(match[2]!)) DERIVING_FUNCTIONS.add(match[1]!);
      }
    }
  }
}

/**
 * Functions that mint a key in a DECLARED prefix family.
 *
 * `function cardSecretKey(id, field): string { return `GOODVIBES_PAYMENTS_CARD_${...}`; }`
 * builds every key it returns under one literal prefix, and when the registry
 * declares that prefix the whole family is classified, which is what "declare
 * the key family (a prefix declaration)" asks for. Found by reading the body,
 * so a minter whose literal prefix no declaration covers stays a finding.
 */
const PREFIX_MINTERS = new Set<string>();

function collectPrefixMinters(sources: readonly string[]): void {
  const minter = /function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*:\s*string\s*\{\s*return\s+`([A-Za-z0-9_.:/-]+)\$\{/g;
  for (const source of sources) {
    minter.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = minter.exec(source)) !== null) {
      const literal = match[2]!;
      const declaration = findCredentialScopeDeclaration(`${literal}x`);
      if (declaration?.match === 'prefix' && literal.startsWith(declaration.key)) PREFIX_MINTERS.add(match[1]!);
    }
  }
}

/** The function a key expression calls, if it is a call at all. */
function calledFunction(args: string): string | null {
  const call = /^\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/.exec(args);
  const name = call?.[1];
  if (name === undefined) return null;
  return name.split('.').pop() ?? name;
}

/**
 * True when the key is a plain identifier this walk could not resolve.
 *
 * That is a PASSTHROUGH, `storeSecret(key, value)` inside a wrapper, or a
 * local `const secretKey` two lines above. The value arrived from somewhere,
 * and the site that MINTED the name is the site that has to classify it. This
 * check sees that site too, so reporting the passthrough as well would be one
 * defect reported twice and would push authors to scatter scope arguments
 * through wrappers instead of classifying at the source.
 */
function isPassthroughIdentifier(args: string): boolean {
  return /^\s*[A-Za-z_$][A-Za-z0-9_$]*\s*(?:,|$)/.test(args) && !/^\s*[A-Za-z_$][A-Za-z0-9_$.]*\s*\(/.test(args);
}

/** True when the call states a scope in code a reviewer can see. */
function statesScope(args: string): boolean {
  return /\bscope\s*:/.test(args);
}

const SECRET_RECEIVER_NAMES = new Set(['secret', 'secrets', 'secretsManager', 'secretStore', 'store']);
const HELPER_WRITE_NAMES = new Set(['storeSecret', 'setSecret']);

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return undefined;
}

function objectHasProperty(obj: ts.ObjectLiteralExpression, propName: string): boolean {
  return obj.properties.some((prop) => {
    if (ts.isPropertyAssignment(prop)) return propertyNameText(prop.name) === propName;
    if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text === propName;
    return false;
  });
}

function objectHasStringProperty(obj: ts.ObjectLiteralExpression, propName: string, expectedValue: string): boolean {
  return obj.properties.some((prop) => {
    if (!ts.isPropertyAssignment(prop) || propertyNameText(prop.name) !== propName) return false;
    return (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
      && prop.initializer.text === expectedValue;
  });
}

function isAstWriteCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return HELPER_WRITE_NAMES.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text;
    if (HELPER_WRITE_NAMES.has(method)) return true;
    if (method !== 'set') return false;
    const target = callee.expression;
    if (ts.isIdentifier(target)) return SECRET_RECEIVER_NAMES.has(target.text);
    if (ts.isPropertyAccessExpression(target) && target.name.text === 'secrets') {
      return target.expression.kind === ts.SyntaxKind.ThisKeyword
        || (ts.isIdentifier(target.expression) && target.expression.text === 'deps');
    }
  }
  return false;
}

function callStatesScopeAst(call: ts.CallExpression, sourceFile: ts.SourceFile): boolean {
  if (call.arguments.some((arg) => ts.isObjectLiteralExpression(arg) && objectHasProperty(arg, 'scope'))) return true;
  const openParen = sourceFile.text.indexOf('(', call.expression.end);
  if (openParen === -1) return false;
  return statesScope(callArguments(sourceFile.text, openParen));
}

function bodyScopesEveryWrite(body: ts.ConciseBody, sourceFile: ts.SourceFile): boolean {
  let writeCount = 0;
  let allScoped = true;
  const visit = (node: ts.Node): void => {
    if (!allScoped) return;
    if (ts.isCallExpression(node) && isAstWriteCall(node)) {
      writeCount += 1;
      if (!callStatesScopeAst(node, sourceFile)) allScoped = false;
    } else if (ts.isObjectLiteralExpression(node) && objectHasStringProperty(node, 'kind', 'set-secret')) {
      writeCount += 1;
      if (!objectHasProperty(node, 'scope')) allScoped = false;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return writeCount > 0 && allScoped;
}

/**
 * Local `setSecret` / `storeSecret` helpers defined in this file whose body
 * explicitly pins a `scope:` on every write they emit. Parsed with the
 * TypeScript AST so comments, unrelated `scope:` properties, or helpers with an
 * unscoped second write never count; removing `scope:` from any write in the
 * helper immediately re-flags its callers.
 */
function localScopedHelpers(source: string): ReadonlySet<string> {
  const sourceFile = ts.createSourceFile('check.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const status = new Map<string, boolean>();
  const record = (name: string, body: ts.ConciseBody): void => {
    const scoped = bodyScopesEveryWrite(body, sourceFile);
    status.set(name, (status.get(name) ?? true) && scoped);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && HELPER_WRITE_NAMES.has(node.name.text) && node.body) {
      record(node.name.text, node.body);
    } else if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && HELPER_WRITE_NAMES.has(node.name.text)
      && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      record(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const helpers = new Set<string>();
  for (const [name, ok] of status) if (ok) helpers.add(name);
  return helpers;
}

/** Covered by the registry, or derived from a daemon-owned config path. */
function isClassified(key: string): boolean {
  if (listDaemonOwnedSecretKeys().has(key)) return true;
  return findCredentialScopeDeclaration(key) !== null;
}

/**
 * Judge a passthrough identifier by the local `const` that minted it.
 *
 * `const key = \`PREFIX_${id}\`; secrets.set(key, v)` mints the name in this
 * file, so no other site will classify it. A literal prefix must be covered by
 * a registry prefix declaration; a template with no literal prefix cannot be
 * classified at all. An identifier with no local initializer (a wrapper
 * parameter) stays a passthrough: the minting site is elsewhere and is checked
 * there. Returns the problem, or null when there is none.
 */
function mintedKeyProblem(source: string, args: string, callIndex: number): string | null {
  const name = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,|$)/.exec(args)?.[1];
  if (name === undefined) return null;
  // The nearest declaration above the call; a parameter of the same name in between shadows it.
  const declarationPattern = new RegExp(`(?:const|let)\\s+${name.replace(/\$/g, '\\$')}\\s*(?::\\s*string)?\\s*=\\s*([^;\\n]+)`, 'g');
  let initializer: string | undefined;
  let declaredAt = -1;
  for (let found = declarationPattern.exec(source); found !== null && found.index < callIndex; found = declarationPattern.exec(source)) {
    initializer = found[1]!.trim();
    declaredAt = found.index;
  }
  if (initializer === undefined) return null;
  const shadow = new RegExp(`[(,]\\s*${name.replace(/\$/g, '\\$')}\\s*[:,)?]|\\b${name.replace(/\$/g, '\\$')}\\s*=>`);
  if (shadow.test(source.slice(declaredAt, callIndex))) return null;
  const template = /^`([^`$]*)\$\{/.exec(initializer);
  if (template === null) return null;
  const literal = template[1]!;
  if (literal === '') {
    return `"${name}" is built from a template with no literal prefix and states no scope, give the key a literal prefix and declare it in credential-scope-registry.ts, or pass an explicit scope`;
  }
  const declaration = findCredentialScopeDeclaration(`${literal}x`);
  if (declaration?.match === 'prefix' && literal.startsWith(declaration.key)) return null;
  return `"${name}" is minted here as \`${literal}\${...}\` and no prefix declaration covers it, declare the prefix in credential-scope-registry.ts, or pass an explicit scope`;
}

function checkFile(path: string, constants: ReadonlyMap<string, string>): Finding[] {
  const source = withoutComments(readFileSync(path, 'utf-8'));
  // A `Map` called `store` also has `.set(`. The alias is kept because real
  // secret writes use it (push/vapid.ts), but only in a file that is about
  // secrets at all, otherwise every cache in the codebase is a finding.
  const aboutSecrets = /secret/i.test(source);
  const scopedHelpers = localScopedHelpers(source);
  const findings: Finding[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < source.length; i += 1) if (source[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (index: number): number => {
    let low = 0, high = lineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (lineStarts[mid]! <= index) low = mid; else high = mid - 1;
    }
    return low + 1;
  };

  WRITE_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WRITE_CALL.exec(source)) !== null) {
    const openParen = source.indexOf('(', match.index);
    if (openParen === -1) continue;
    if (!aboutSecrets && /^store\s*\./.test(match[0])) continue;
    const args = callArguments(source, openParen);
    if (isDefinition(args)) continue;
    if (statesScope(args)) continue;
    const helperName = /^(setSecret|storeSecret)\s*\($/.exec(match[0])?.[1];
    if (helperName !== undefined && scopedHelpers.has(helperName)) continue;

    const key = resolvedKey(args, constants);
    const line = lineOf(match.index);
    const snippet = source.slice(match.index, Math.min(source.length, match.index + 90)).split('\n')[0]!.trim();

    if (key === null) {
      const callee = calledFunction(args);
      if (callee !== null && (DERIVING_FUNCTIONS.has(callee) || PREFIX_MINTERS.has(callee))) continue;
      if (isPassthroughIdentifier(args)) {
        const problem = mintedKeyProblem(source, args, match.index);
        if (problem !== null) findings.push({ file: path, line, snippet, reason: problem });
        continue;
      }
      // A computed key with no stated scope, minted right here. This is the
      // per-subscription calendar-feed shape: nobody could classify it and
      // nobody did.
      findings.push({
        file: path, line, snippet,
        reason: 'writes a computed secret key and states no scope, declare the key family in credential-scope-registry.ts (a prefix declaration), or pass an explicit scope',
      });
      continue;
    }
    if (!isClassified(key)) {
      findings.push({
        file: path, line, snippet,
        reason: `"${key}" is not classified, add it to CREDENTIAL_SCOPE_DECLARATIONS in credential-scope-registry.ts as daemon-needed or surface-local, with the reason`,
      });
    }
  }
  return findings;
}

/**
 * Every schema key that holds a credential must be declared.
 *
 * Scalar secrets use the declared list; structured references require their
 * exact canonical schema, validator and default. A schema key the lists do not
 * name must not be named like a secret (secret, token, password, apiKey ...):
 * declare it in SECRET_BEARING_CONFIG_PATHS, or rename it.
 */
function checkDeclarationsCoverCredentials(): Finding[] {
  const findings: Finding[] = structuredCredentialConfigSchemaFailures(CONFIG_SCHEMA).map(({ key, reason }) => ({
    file: 'packages/engine/platform/src/platform/config/structured-credential-config.ts', line: 0, snippet: key, reason,
  }));
  for (const { key } of undeclaredSchemaKeys()) {
    if (!looksLikeSecretKey(key)) continue;
    findings.push({
      file: 'packages/engine/platform/src/platform/config/secret-bearing-config-keys.ts',
      line: 0,
      snippet: key,
      reason: `"${key}" is named like a credential but is not declared in SECRET_BEARING_CONFIG_PATHS; declare it.`,
    });
  }
  return findings;
}

/**
 * Every bare credential name a channel stores under must be classified.
 *
 * These are the names an operator's credential is actually stored under,
 * `TELEGRAM_BOT_TOKEN`, not the derived `GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN`,
 * and nothing derives them, so nothing else would notice one going undeclared.
 *
 * The names come from where the product declares them: every surface's
 * setup-schema secret targets (`getBuiltinSetupSchema(surface).secretTargets[].envKeys`)
 * over every channel surface, plus the name lists the account surface passes to
 * `describeConfigSecret` in accounts.ts. A check that collects no names, or
 * cannot read accounts.ts, is itself a finding: it would otherwise pass while
 * checking nothing.
 */
function checkChannelSecretNamesAreClassified(): Finding[] {
  const registryFile = 'packages/engine/platform/src/platform/config/credential-scope-registry.ts';
  const accountsFile = 'packages/engine/platform/src/platform/channels/builtin/accounts.ts';
  const names = new Set<string>();
  for (const surface of Object.keys(DEFAULT_POLICY) as ChannelSurface[]) {
    for (const target of getBuiltinSetupSchema(surface).secretTargets) {
      for (const name of target.envKeys ?? []) names.add(name);
    }
  }

  let source: string;
  try {
    source = readFileSync(resolve(REPO_ROOT, accountsFile), 'utf-8');
  } catch (error) {
    return [{
      file: accountsFile,
      line: 0,
      snippet: '',
      reason: `the channel credential check could not read ${accountsFile}: ${error instanceof Error ? error.message : String(error)}`,
    }];
  }
  // `describeConfigSecret(deps, field, label, value, ['NAME', ...])`
  const nameList = /\bdescribeConfigSecret\(([^()]|\([^()]*\))*?\[([^\]]*)\]\s*\)/g;
  for (const match of source.matchAll(nameList)) {
    for (const quoted of match[2]!.matchAll(/'([A-Z][A-Z0-9_]{2,})'/g)) names.add(quoted[1]!);
  }

  if (names.size === 0) {
    return [{
      file: accountsFile,
      line: 0,
      snippet: '',
      reason: 'the channel credential check collected no credential names from the setup schema or accounts.ts, so it checked nothing',
    }];
  }

  const findings: Finding[] = [];
  for (const name of names) {
    if (isClassified(name)) continue;
    findings.push({
      file: registryFile,
      line: 0,
      snippet: name,
      reason:
        `"${name}" is a credential a channel stores under, and nothing classifies it. `
        + 'Nothing derives a bare name, so it will never migrate off a surface silo, declare it in CREDENTIAL_SCOPE_DECLARATIONS.',
    });
  }
  return findings;
}

function main(): void {
  const files: string[] = [];
  for (const dir of SCAN_DIRS) walk(resolve(REPO_ROOT, dir), files);

  const sources = files.map((file) => withoutComments(readFileSync(file, 'utf-8')));
  collectDerivingWrappers(sources);
  collectPrefixMinters(sources);
  const constants = buildConstantTable(files);
  const findings = [
    ...files.flatMap((file) => checkFile(file, constants)),
    ...checkDeclarationsCoverCredentials(),
    ...checkChannelSecretNamesAreClassified(),
  ];
  if (findings.length === 0) {
    console.log(`credential-scope-check: OK, every secret write in ${files.length} file(s) names a classified credential or states its scope.`);
    return;
  }

  console.error('credential-scope-check FAILED:\n');
  for (const finding of findings) {
    console.error(`- ${relative(REPO_ROOT, resolve(REPO_ROOT, finding.file))}:${finding.line}`);
    console.error(`    ${finding.snippet}`);
    console.error(`    ${finding.reason}\n`);
  }
  console.error('A credential nothing classifies is a credential nothing can route. See');
  console.error('packages/engine/platform/src/platform/config/credential-scope-registry.ts for the rule.');
  process.exit(1);
}

main();
