import ts from 'typescript';

const ARGS = '__gv_args';

/**
 * Hands the promise of each call of an async function in a script to `__gv_own` ("unnoticed-failures.ts"), since QuickJS doesn't
 * say which promises fail without anybody noticing. Nothing else about the functions changes: `async (a) => b` becomes
 * `(...args) => __gv_own((async (a) => b)(...args))`. No line gets another number. `main` is the function around the script,
 * whose promise is looked at anyway.
 */
export function ownAsyncFunctions(source: string, main: string): string {
  if (!source.includes('async', source.indexOf(main))) return source;
  const file = ts.createSourceFile('codemode.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** Text that comes in at a place, or that takes the place of `length` characters. Those at one place are in their order. */
  const changes: { readonly at: number; readonly length: number; readonly text: string }[] = [];
  const put = (at: number, text: string, length = 0): void => { changes.push({ at, length, text }); };

  const visit = (node: ts.Node): void => {
    const asyncWord = ts.canHaveModifiers(node) ? node.modifiers?.find(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword) : undefined;
    if (asyncWord && ts.isArrowFunction(node)) {
      put(node.getStart(file), `(...${ARGS}) => __gv_own((`);
      ts.forEachChild(node, visit);
      put(node.end, `)(...${ARGS}))`);
      return;
    }
    const isFunction = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
    const body = isFunction ? node.body : undefined;
    // An arrow function has no `this` among its parameters. That of a generator gives no promise.
    const isOwned = asyncWord && isFunction && body && !node.asteriskToken && node.parameters[0]?.name.getText(file) !== 'this';
    if (!isOwned || (ts.isFunctionDeclaration(node) && node.name?.text === main && node.parent === file)) {
      ts.forEachChild(node, visit);
      return;
    }
    put(asyncWord.getStart(file), '', asyncWord.getWidth(file));
    put(node.parameters.pos - 1, `(...${ARGS}) { return __gv_own((async `);
    for (const part of [node.name, ...node.parameters]) if (part) visit(part);
    put(body.getStart(file), '=> ');
    visit(body);
    put(body.end, `)(...${ARGS})) }`);
  };
  visit(file);

  let text = '';
  let taken = 0;
  for (const { at, length, text: added } of changes.sort((a, b) => a.at - b.at)) {
    text += source.slice(taken, at) + added;
    taken = at + length;
  }
  return text + source.slice(taken);
}
