/** Under which name a piece of code is saved. */

/** Languages whose files end otherwise than the language is called in an answer. */
const ENDINGS: Readonly<Record<string, string>> = {
  typescript: 'ts', javascript: 'js', node: 'js', python: 'py', python3: 'py', rust: 'rs', golang: 'go', markdown: 'md',
  bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', 'shell-session': 'sh', shellscript: 'sh', powershell: 'ps1', pwsh: 'ps1', batch: 'bat', cmd: 'bat',
  'c++': 'cpp', 'c#': 'cs', csharp: 'cs', 'f#': 'fs', fsharp: 'fs', vbnet: 'vb', 'objective-c': 'm', objectivec: 'm', objc: 'm', matlab: 'm',
  kotlin: 'kt', ruby: 'rb', perl: 'pl', haskell: 'hs', elixir: 'ex', erlang: 'erl', clojure: 'clj', ocaml: 'ml', julia: 'jl', lisp: 'lisp',
  htm: 'html', yml: 'yaml', jsonc: 'json', json5: 'json5', ndjson: 'jsonl', protobuf: 'proto', terraform: 'tf', hcl: 'tf', latex: 'tex',
  postgresql: 'sql', postgres: 'sql', mysql: 'sql', sqlite: 'sql', plsql: 'sql', gql: 'graphql', solidity: 'sol', assembly: 'asm', nasm: 'asm',
  mermaid: 'mmd', plantuml: 'puml', dotenv: 'env', patch: 'patch', make: 'mk', makefile: 'mk', docker: 'dockerfile', fortran: 'f90', pascal: 'pas',
};
/** Those that are called as their files end. */
const SAME = new Set((
  'asm astro awk bat c cc cfg cjs clj cmake conf cpp cs css csv cts cxx dart diff dockerfile env erl ex exs fish fs go gradle graphql groovy h hpp hs html ini '
  + 'java jl js json jsonl jsx kt kts less lua m md mdx mjs ml mts nim nix php pl prisma proto ps1 py r rb rs sass scala scss sh sol sql svelte svg swift tcl '
  + 'tex tf toml ts tsv tsx txt v vb vim vue wat xhtml xml xsl yaml zig'
).split(' '));

function endingOf(language: string): string {
  const name = language.trim().toLowerCase().replace(/^language-/, '');
  return Object.hasOwn(ENDINGS, name) ? ENDINGS[name]! : SAME.has(name) ? name : 'txt';
}

/** What an answer calls a piece of code. `note` stands behind its language: `src/app.py`, or `title="src/app.py"`. */
export function codeTitle(note: string): string {
  const [, quoted, single, word] = /(?:^|\s)(?:title|file|filename)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(note) ?? [];
  return (quoted ?? single ?? word ?? note).trim();
}

const MOST_CHARS = 48;
/** What has an ending, and files such as `Dockerfile` and `Makefile` that have none. */
const FILE_NAME = /^\S*(?:\.[a-z]\w*|(?:^|\/)(?:[a-z]+file|license|readme))$/i;
/** Letters and digits, which every drive takes, without the dot at the start that hides a file. */
const plainName = (title: string): string => title.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '');

/** `title`: what the answer calls it. The name of a file keeps its ending, and of a long one its last part. */
export function codeFileName({ title, language }: { readonly title: string; readonly language: string }): string {
  const signs = [...plainName(title.trim())];
  if (FILE_NAME.test(title.trim()) && signs.length > 0) return plainName(signs.slice(-MOST_CHARS).join(''));
  const ending = endingOf(language);
  const name = signs.slice(0, MOST_CHARS).join('') || 'code';
  return name.toLowerCase().endsWith(`.${ending}`) ? name : `${name}.${ending}`;
}
