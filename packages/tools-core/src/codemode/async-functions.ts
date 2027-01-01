import ts from 'typescript';

const ARGS = '__gv_args';
const TAKES_UP: ReadonlySet<string> = new Set(['then', 'catch', 'finally']);

type AsyncFunction = ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression | ts.MethodDeclaration;
/** A text can name a function too, as in `o['run']()`. */
type Name = ts.Identifier | ts.PrivateIdentifier | ts.StringLiteralLike;

const isName = (node: ts.Node): node is Name => ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node);

const isAsync = (node: ts.Node): boolean => ts.canHaveModifiers(node) && (node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword) ?? false);

const isSameValue = (node: ts.Node): boolean => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);

/** With the brackets and types around it. */
function whole(node: ts.Node): ts.Node {
  let at = node;
  while (isSameValue(at.parent)) at = at.parent;
  return at;
}

/** Whether the promise of a call is taken up right there: it is awaited, gets a `then`, or an async function ends with it. */
function isTakenUp(call: ts.Node): boolean {
  const { parent } = whole(call);
  if (ts.isAwaitExpression(parent)) return true;
  if (ts.isArrowFunction(parent)) return isAsync(parent);
  if (ts.isPropertyAccessExpression(parent)) return TAKES_UP.has(parent.name.text) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
  if (!ts.isReturnStatement(parent)) return false;
  const around = ts.findAncestor(parent, ts.isFunctionLike);
  return around !== undefined && isAsync(around) && !('asteriskToken' in around && around.asteriskToken);
}

/** The call that this names the function of, if it does. */
function callOf(name: ts.Node): ts.Node | undefined {
  const named = whole(ts.isPropertyAccessExpression(name.parent) && name.parent.name === name ? name.parent : name);
  return ts.isCallExpression(named.parent) && named.parent.expression === named ? named.parent : undefined;
}

/** The names a function gets where it stands. */
function namesOf(node: AsyncFunction): readonly ts.Node[] {
  const { parent } = whole(node);
  const holder = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) ? parent.name : undefined;
  return [node.name, holder].filter((name) => name !== undefined);
}

/**
 * Hands the promise of each call of an async function in a script to `__gv_own` ("unnoticed-failures.ts"), since QuickJS doesn't
 * say which promises fail without anybody noticing. Nothing else about the functions changes: `async (a) => b` becomes
 * `(...args) => __gv_own((async (a) => b)(...args))`. No line gets another number. `main` is the function around the script,
 * whose promise is looked at anyway.
 *
 * A function whose every call takes its promise up stays as it is: one that calls itself can go as deep as ever, and is as fast.
 */
export function ownAsyncFunctions(source: string, main: string): string {
  if (!source.includes('async', source.indexOf(main))) return source;
  const file = ts.createSourceFile('codemode.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** Text that comes in at a place, or that takes the place of `length` characters. Those at one place are in their order. */
  const changes: { readonly at: number; readonly length: number; readonly text: string }[] = [];
  const put = (at: number, text: string, length = 0): void => { changes.push({ at, length, text }); };

  const functions = new Map<AsyncFunction, readonly ts.Node[]>();
  const uses: Name[] = [];
  const find = (node: ts.Node): void => {
    if (ts.isArrowFunction(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) {
      if (isAsync(node)) functions.set(node, namesOf(node));
    }
    if (isName(node)) uses.push(node);
    ts.forEachChild(node, find);
  };
  find(file);
  const definitions = new Set([...functions.values()].flat());
  /** By name, whether all calls take their promise up, and nothing else is done with what has this name. */
  const taken = new Map<string, boolean>();
  for (const use of uses) {
    if (definitions.has(use)) continue;
    const call = callOf(use);
    taken.set(use.text, (taken.get(use.text) ?? true) && call !== undefined && isTakenUp(call));
  }
  const isAlwaysTakenUp = (node: AsyncFunction): boolean => {
    const itself = whole(node);
    if (ts.isCallExpression(itself.parent) && itself.parent.expression === itself) return isTakenUp(itself.parent);
    const names = (functions.get(node) ?? []).map((name) => isName(name) && taken.get(name.text));
    return names.includes(true) && !names.includes(false);
  };

  const visit = (node: ts.Node): void => {
    const isOfThese = functions.has(node as AsyncFunction) && !isAlwaysTakenUp(node as AsyncFunction);
    if (isOfThese && ts.isArrowFunction(node)) {
      put(node.getStart(file), `(...${ARGS}) => __gv_own((`);
      ts.forEachChild(node, visit);
      put(node.end, `)(...${ARGS}))`);
      return;
    }
    const isFunction = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
    const body = isFunction ? node.body : undefined;
    // An arrow function has no `this` among its parameters. That of a generator gives no promise.
    const isOwned = isOfThese && isFunction && body && !node.asteriskToken && node.parameters[0]?.name.getText(file) !== 'this';
    const asyncWord = isOwned ? node.modifiers?.find(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword) : undefined;
    const bracket = isOwned ? node.getChildren(file).find(({ kind }) => kind === ts.SyntaxKind.CloseParenToken) : undefined;
    if (!isOwned || !asyncWord || !bracket || (ts.isFunctionDeclaration(node) && node.name?.text === main && node.parent === file)) {
      ts.forEachChild(node, visit);
      return;
    }
    put(asyncWord.getStart(file), '', asyncWord.getWidth(file));
    put(node.parameters.pos - 1, `(...${ARGS}) { return __gv_own((async `);
    for (const part of [node.name, ...node.parameters]) if (part) visit(part);
    // Before a new line: an arrow has to stand on the line where its parameters end.
    put((node.type ?? bracket).end, ' =>');
    visit(body);
    put(body.end, `)(...${ARGS})) }`);
  };
  visit(file);

  let text = '';
  let upTo = 0;
  for (const { at, length, text: added } of changes.sort((a, b) => a.at - b.at)) {
    text += source.slice(upTo, at) + added;
    upTo = at + length;
  }
  return text + source.slice(upTo);
}
