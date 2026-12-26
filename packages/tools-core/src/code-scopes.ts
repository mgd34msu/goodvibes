import { extname } from 'node:path';

export const AST_GREP_LANG_BY_EXTENSION: Readonly<Record<string, 'TypeScript' | 'Tsx' | 'JavaScript' | 'Css' | 'Html'>> = {
  '.ts': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.tsx': 'Tsx',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'Tsx',
  '.css': 'Css',
  '.html': 'Html',
  '.htm': 'Html',
};

export interface AstGrepNodeLike {
  range(): { start: { index: number; line: number }; end: { index: number; line: number } };
  text(): string;
  kind(): unknown;
  field(name: string): AstGrepNodeLike | null;
  parent(): AstGrepNodeLike | null;
  children(): AstGrepNodeLike[];
  getMatch(name: string): AstGrepNodeLike | null;
  getMultipleMatches(name: string): AstGrepNodeLike[];
  findAll(pattern: string | Record<string, unknown>): AstGrepNodeLike[];
}

export interface AstGrepModuleLike {
  Lang: Readonly<Record<string, unknown>>;
  parse(lang: unknown, source: string): { root(): AstGrepNodeLike };
}

function isAstGrepModuleLike(mod: unknown): mod is AstGrepModuleLike {
  if (!mod || typeof mod !== 'object') return false;
  const lang: unknown = Reflect.get(mod, 'Lang');
  return typeof Reflect.get(mod, 'parse') === 'function' && Boolean(lang) && typeof lang === 'object';
}

let cachedAstGrep: AstGrepModuleLike | null | undefined;

export async function loadAstGrep(): Promise<AstGrepModuleLike | null> {
  if (cachedAstGrep !== undefined) return cachedAstGrep;
  try {
    const rawMod: unknown = await import('@ast-grep/napi');
    cachedAstGrep = isAstGrepModuleLike(rawMod) ? rawMod : null;
  } catch {
    cachedAstGrep = null;
  }
  return cachedAstGrep;
}

export interface CodeRange {
  readonly start: number;
  readonly end: number;
}

/** Where the functions and classes named in the hints are; a part that is missing could not be told from the syntax. */
export interface NamedScopes {
  readonly functions?: readonly CodeRange[] | undefined;
  readonly classes?: readonly CodeRange[] | undefined;
  /** The file has syntax errors, so what is found may reach too far. */
  readonly isBroken?: boolean | undefined;
}

const FUNCTION_KINDS = ['function_declaration', 'generator_function_declaration', 'function_expression', 'generator_function', 'method_definition', 'variable_declarator'];
const FUNCTION_VALUE_KINDS: ReadonlySet<unknown> = new Set(['arrow_function', 'function_expression', 'generator_function']);
const CLASS_KINDS = ['class_declaration', 'abstract_class_declaration', 'class'];

function nodesOfKind(root: AstGrepNodeLike, kind: string): readonly AstGrepNodeLike[] {
  try {
    return root.findAll({ rule: { kind } });
  } catch {
    // A kind that this language does not have.
    return [];
  }
}

/** With the `const` and the `export` that belong to it. */
function wholeDeclaration(content: string, node: AstGrepNodeLike): CodeRange {
  const { start, end } = node.range();
  let from = start.index;
  const declaration = node.parent();
  const outer = declaration?.kind() === 'export_statement' ? declaration : declaration?.parent();
  if (declaration && /^(?:const|let|var)\s+$/.test(content.slice(declaration.range().start.index, from))) from = declaration.range().start.index;
  if (outer?.kind() === 'export_statement' && /^[^{}()]*$/.test(content.slice(outer.range().start.index, from))) from = outer.range().start.index;
  return { start: from, end: end.index };
}

/** Finds functions and classes by the syntax tree, in the languages that have one here (JavaScript and TypeScript). */
export async function findNamedScopes(
  content: string,
  filePath: string | undefined,
  names: { readonly functionName?: string | undefined; readonly className?: string | undefined },
): Promise<NamedScopes | undefined> {
  if (!names.functionName && !names.className) return undefined;
  const lang = AST_GREP_LANG_BY_EXTENSION[filePath ? extname(filePath).toLowerCase() : ''];
  if (lang !== 'TypeScript' && lang !== 'Tsx' && lang !== 'JavaScript') return undefined;
  const astGrep = await loadAstGrep();
  if (!astGrep || astGrep.Lang[lang] === undefined) return undefined;
  let root: AstGrepNodeLike;
  try {
    root = astGrep.parse(astGrep.Lang[lang], content).root();
  } catch {
    return undefined;
  }
  // What the parser puts in for something missing, such as a closing brace, is empty.
  const isBroken = nodesOfKind(root, 'ERROR').length > 0 || root.findAll({ rule: { regex: '^$' } }).length > 0;
  const rangesOf = (kinds: readonly string[], name: string): readonly CodeRange[] | undefined => {
    const ranges = kinds
      .flatMap((kind) => nodesOfKind(root, kind))
      .filter((node) => node.field('name')?.text() === name
        && (node.kind() !== 'variable_declarator' || FUNCTION_VALUE_KINDS.has(node.field('value')?.kind())))
      .map((node) => wholeDeclaration(content, node));
    // In a file with syntax errors a function may be missing from the tree.
    return ranges.length === 0 && isBroken ? undefined : ranges;
  };
  return {
    isBroken,
    functions: names.functionName ? rangesOf(FUNCTION_KINDS, names.functionName) : undefined,
    classes: names.className ? rangesOf(CLASS_KINDS, names.className) : undefined,
  };
}
