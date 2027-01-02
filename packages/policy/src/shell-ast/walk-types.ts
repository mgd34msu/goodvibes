import type { ShellNode, ShellRedirect } from './parser.ts';
import { SharedMap, SharedSet } from './copy-on-write.ts';
import type { PrintedText } from './stdin-text.ts';
import type { KnownFolders } from './temporary-folder.ts';
import { stripRedirectFdPrefix, type ShellWord } from './tokenizer.ts';

export const MAX_WALK_DEPTH = 10;
export const MAX_SCRIPT_BYTES = 256 * 1024;
export const MAX_PARALLEL_COMBINATIONS = 64;
export const MAX_WALK_STEPS = 4_096;
export const MAX_WALK_PROGRAMS = 1_024;
export const MAX_BRACE_EXPANDED_WORDS = 16_384;
export const MAX_FUNCTION_INVOCATIONS = 128;
export const MAX_PARALLEL_JOBS_TOTAL = 128;
export const MAX_TRACKED_VARS = 256;
export const MAX_TRACKED_VAR_VALUE_CHARS = 4_096;

/** How much of a command is read. */
export interface WalkLimits {
  readonly depth: number;
  readonly steps: number;
  readonly programs: number;
  readonly functionCalls: number;
  /** How many commands `parallel` makes of its lists, of one and of all together. */
  readonly parallelCombinations: number;
  readonly parallelJobs: number;
  readonly nodes?: number | undefined;
  readonly nodeDepth?: number | undefined;
}

export const ORDINARY_LIMITS: WalkLimits = {
  depth: MAX_WALK_DEPTH,
  steps: MAX_WALK_STEPS,
  programs: MAX_WALK_PROGRAMS,
  functionCalls: MAX_FUNCTION_INVOCATIONS,
  parallelCombinations: MAX_PARALLEL_COMBINATIONS,
  parallelJobs: MAX_PARALLEL_JOBS_TOTAL,
};

/** Room for everything that stands in a command of this length. Only functions that call each other over and over come to more. */
export function limitsToItsEnd(length: number): WalkLimits {
  const count = Math.max(10_000, length);
  return {
    depth: 100, steps: count * 4, programs: count * 4, functionCalls: count, parallelCombinations: count, parallelJobs: count,
    nodes: count, nodeDepth: 200,
  };
}

export interface WalkedProgram {
  /** Normalized program basename (e.g. `rm`, `git`, `goodvibes`, `curl`). */
  readonly program: string;
  /** Raw unquoted program word (may include path prefix). */
  readonly rawProgram: string;
  /** True when the program word itself contains `$VAR` / `$(...)` / backticks. */
  readonly programBuilt: boolean;
  /** True when the program word originated from an unquoted shell brace expansion (e.g. `/{bin,usr/bin}/echo`). */
  readonly programBraceExpanded?: boolean | undefined;
  /** Unquoted arguments following the program. */
  readonly args: readonly string[];
  /** Raw `ShellWord` entries (including `built` flags) for the program + args. */
  readonly words: readonly ShellWord[];
  /** Redirections attached to this command node. */
  readonly redirects: readonly ShellRedirect[];
  /** Effective working directory at this point in the shell walk (`cd`/`pushd` tracked). */
  readonly cwd: string;
  /** Full reconstructed command text of this walked simple command. */
  readonly commandText: string;
  /** True when dynamic or conditional directory changes (`cd "$D"`, `cd -`, `if ...; then cd ...; fi`) made `cwd` opaque. */
  readonly cwdOpaque?: boolean | undefined;
  /** Prefix environment assignments (`VAR=val`) attached directly to this command invocation. */
  readonly assignments?: readonly string[] | undefined;
  /** True when this program receives piped stdin (e.g. `cmd | prog`) or shell-wide `exec < ...` stdin. */
  readonly hasPipedStdin?: boolean | undefined;
}

export interface CommandWalkVisitor {
  onProgram?(prog: WalkedProgram): void;
  onCode?(info: { readonly language: string; readonly code: string; readonly path?: string | undefined }): void;
  /** Code an interpreter or a shell gets from a here-document or a pipe, where the command shows it. */
  onStdinCode?(info: { readonly language: string; readonly code: string }): void;
  /** `isGiven`: it is about code that `onStdinCode` was told of, all of it and as it is written. */
  onUnread?(reason: string, isGiven: boolean): void;
  /** Words that are like others for everything but a rule that names one of them. */
  onLeftOut?(reason: string): void;
  /** A script that a shell carries out, also when it isn't read. */
  onScript?(path: string): void;
  onScriptTooLarge?(path: string, bytes: number): void;
  onTooDeep?(reason: string): void;
}

export interface CommandWalkOptions {
  readonly cwd: string;
  /** It starts in a folder that nobody can name: `cwd` is the last one that was known. */
  readonly isFolderUnknown?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly readScripts?: boolean | undefined;
  /** What the scripts find in TMPDIR, TEMP and TMP. In the command itself they are written out already. */
  readonly knownFolders?: KnownFolders | undefined;
  /** A script is read in the plain form in which a typed command is judged: with known values filled in, and `x` for what is only text. */
  readonly scriptsInPlainForm?: boolean | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxScriptBytes?: number | undefined;
  /**
   * With limits that grow with the command, and up to the place from which on it can't be read, as a shell carries out the lines
   * before that. For what has to be known of all of it. The answer to the others stays the one they get for a shorter command.
   */
  readonly isToItsEnd?: boolean | undefined;
  /** Paths that matter beside the home folder: the number in a very long range that makes one of them is among its words. */
  readonly names?: readonly string[] | undefined;
}

export interface CommandWalkSummary {
  readonly programs: readonly WalkedProgram[];
  readonly unreadReasons: readonly string[];
  readonly tooDeep: boolean;
  /** Whether something was left out: behind a quote that is never closed, or because there is more of it than was read. */
  readonly isCutShort: boolean;
  readonly scriptTooLarge: boolean;
  readonly reconstructedCommands: readonly string[];
  readonly assignments: readonly string[];
  readonly binaryExecutables: readonly string[];
  /**
   * What of all this runs, in the folder in which it runs: without the body of a function where it is only defined, and with what
   * `trap … EXIT` sets at the end of its shell. Where that can't be told apart, it is all of it.
   */
  readonly carriedOut: CarriedOut;
}

export interface CarriedOut {
  readonly programs: readonly WalkedProgram[];
  readonly codes: readonly WalkedCode[];
  /**
   * Those whose folder is unknown only because the text they stand in starts in an unknown one: what `trap … EXIT` sets in a known
   * folder runs where the shell ends, and a shell reads a here-document where the command has gone before.
   */
  readonly startsUnknown: ReadonlySet<WalkedProgram>;
}

/** Code that the command itself shows. */
export interface WalkedCode {
  readonly language: string;
  readonly code: string;
  /** The program that is given it. */
  readonly by: WalkedProgram | undefined;
}

/** Which programs a part of the walk came to: from one place in the list up to, but without, another. */
export interface Stretch {
  readonly from: number;
  readonly to: number;
  /** A script is read only once. */
  readonly hasReadScript: boolean;
}

/** A shell of its own, such as `( … )`, `$( … )` or `bash -c …`. */
export interface OwnShell {
  /** When nothing is left to walk, as it is at its end. */
  readonly state: WalkState;
}

/** What `trap … EXIT` sets. */
export interface ShellEnding {
  readonly text: string;
  readonly depth: number;
  readonly shell: OwnShell | undefined;
  /** Whether it is set for no other signal, which could come before the end. */
  readonly isOnlyThen: boolean;
  /** Whether the folder is known where it is set. */
  readonly isFolderKnown: boolean;
  /** Where the text is walked as well, like that of every trap. */
  readonly here: Stretch;
}

export interface WrapperSpec {
  readonly valueFlags?: ReadonlySet<string> | undefined;
  /** Option flags that consume multiple consecutive argument tokens (e.g. `bwrap --bind SRC DEST` -> 2, `--overlay RW WORK DEST` -> 3). */
  readonly multiValueFlags?: Readonly<Record<string, number>> | undefined;
  /** Known-safe boolean long options (`--flag`, no `=val`). Any unrecognized/abbreviated `--...` option fails closed. */
  readonly boolLongFlags?: ReadonlySet<string> | undefined;
  /** Known-safe boolean short options (`-x`). When set, any unrecognized short option fails closed. */
  readonly boolShortFlags?: ReadonlySet<string> | undefined;
  /** Known-safe long options that take an optional `=value` (`--flag` or `--flag=val`, e.g. `xargs --replace[=STR]`). */
  readonly optionalLongFlags?: ReadonlySet<string> | undefined;
  /** Short flags whose optional argument is attached-only (e.g. GNU `xargs -i`/`-e`/`-l`, `watch -d`): remainder of token is the value, not more clustered flags. */
  readonly attachedOptionalFlags?: ReadonlySet<string> | undefined;
  readonly commandFlags?: ReadonlySet<string> | undefined;
  readonly chdirFlags?: ReadonlySet<string> | undefined;
  readonly positionals?: number | undefined;
  readonly positionalPattern?: RegExp | undefined;
  readonly runsRest?: false | undefined;
  /** Runs its inner command in the current shell (so `cd`/`pushd`/`popd` mutate parent `state`). */
  readonly sameShell?: boolean | undefined;
  /** Bypasses shell function overrides when resolving the inner command (`command`, `builtin`). */
  readonly bypassFunctions?: boolean | undefined;
}

export type ParallelOptionMatch =
  | { readonly kind: 'opaque'; readonly reason: string }
  | { readonly kind: 'replace'; readonly value: string; readonly step: number }
  | { readonly kind: 'value'; readonly step: number };

export interface DirStackEntry {
  readonly cwd: string;
  readonly logicalCwd?: string | undefined;
  readonly opaque: boolean;
}

export interface StoredFunction {
  readonly body: readonly ShellNode[];
  readonly redirects: readonly ShellRedirect[];
}

/**
 * Paths that only become more. A state is copied for every command and hardly ever goes another way than its copy, so both keep
 * one list for as long as they don't, each up to its own length.
 */
export class WrittenPaths {
  private shared: { readonly list: string[]; readonly places: Map<string, number> };

  constructor(shared?: WrittenPaths['shared'], private length = 0) {
    this.shared = shared ?? { list: [], places: new Map() };
  }

  has(path: string): boolean {
    return (this.shared.places.get(path) ?? this.length) < this.length;
  }

  add(path: string): void {
    if (this.has(path)) return;
    const { list } = this.shared;
    if (this.length < list.length && list[this.length] !== path) {
      const own = list.slice(0, this.length);
      this.shared = { list: own, places: new Map(own.map((each, i) => [each, i])) };
    }
    if (this.length === this.shared.list.length) {
      this.shared.places.set(path, this.length);
      this.shared.list.push(path);
    }
    this.length += 1;
  }

  addAll(other: WrittenPaths): void {
    if (other.shared === this.shared) {
      this.length = Math.max(this.length, other.length);
    } else {
      for (const path of other.shared.list.slice(0, other.length)) this.add(path);
    }
  }

  copy(): WrittenPaths {
    return new WrittenPaths(this.shared, this.length);
  }
}

export interface WalkState {
  /** Nothing before the first text of this shell is walked. */
  shell: OwnShell | undefined;
  cwd: string;
  /** Logical shell PWD tracked for Bash default `cd -L` symlink divergence detection. */
  logicalCwd: string;
  cwdOpaque: boolean;
  dirStack: DirStackEntry[];
  cdpathSet: boolean;
  homeMutated: boolean;
  /** True when a conditional branch defined/unset a cwd-mutating function (`cd`/`pushd`/`popd`). */
  cwdBuiltinsOpaque: boolean;
  /** True if `export -f` / `declare -fx` exported shell functions to child bash processes. */
  exportedFunctions: boolean;
  /** After a `return`, `break` or `continue`, which can leave out what follows in the function, the script or the loop. After an `exit` nothing follows. */
  exitedEarly: boolean;
  /** Monotonic counter incremented on EVERY state mutation (defeats net-zero `cd a && false && cd b` tricks). */
  mutations: number;
  /** Raised at everything that can lead to another folder, so that `cd a && false && cd b` isn't taken for none. */
  moves: number;
  /** Monotonic counter incremented whenever exported/tracked env vars or BASH_ENV change (invalidates `visitedScripts` cache without poisoning `didStateChange`). */
  envRevision: number;
  /** Monotonic counter incremented whenever `cd`/`pushd`/`popd`/`dirs`/`unset` function bindings change (defeats net-zero `cd() { :; } && false && unset -f cd;`). */
  cwdFnMutations: number;
  /** Monotonic per-function mutation counter (defeats net-zero create+unset on arbitrary functions `f`). */
  readonly fnMutationSeq: SharedMap<string, number>;
  readonly functions: SharedMap<string, StoredFunction>;
  /** Alternative function definitions merged from conditional branches so conditional bodies are inspected on call. */
  readonly functionAlternatives: SharedMap<string, readonly StoredFunction[]>;
  /** Functions defined/modified inside conditional branches; calling any marks `cwd` & `cwdBuiltins` opaque. */
  readonly opaqueFunctions: SharedSet<string>;
  /** Functions mutated on the RHS of `&&` (possibly nested inside `{ ... }` / `g()` / `eval` / `source`); flushed into `opaqueFunctions` at `;`/`\n`/`||`. */
  readonly pendingConditionalFns: SharedSet<string>;
  readonly aliases: SharedMap<string, string>;
  /** Alternative alias bodies merged from conditional branches so all branch alias expansions are inspected. */
  readonly aliasAlternatives: SharedMap<string, readonly string[]>;
  /** Aliases defined/modified conditionally or dynamically. */
  readonly opaqueAliases: SharedSet<string>;
  /** Aliases in whose own text this is. There a shell leaves their names as they are. */
  openAliases: readonly string[];
  /** True if bare `exec < ...` / `exec <<< ...` redirected stdin for the rest of the current shell. */
  stdinRedirected: boolean;
  /** What the program before the pipe prints, when the command shows it. */
  stdinText: PrintedText | undefined;
  /** Something takes what is printed here and could carry it out: a shell behind a pipe, a `$( )`, a file. */
  outputTaken: boolean;
  /** True if `shopt -s lastpipe` (or dynamic `shopt`) ran in this shell so final pipeline stage may mutate parent state. */
  lastpipeEnabled: boolean;
  /** True if `PATH` was modified in this shell or prefix env (monotonic fail-closed for bare commands / `source`). */
  pathMutated: boolean;
  /** Startup script paths set via `BASH_ENV` or `ENV` (append-only so `ENV=` never clobbers `BASH_ENV`). */
  bashEnvWords: ShellWord[];
  /** Startup directories set via `ZDOTDIR` for non-interactive `zsh` `.zshenv` inspection. */
  zdotdirWords: ShellWord[];
  /** True while `set -x` / `set -o xtrace` / `bash -x` is active so `PS4` expansions are evaluated. */
  xtraceEnabled: boolean;
  /** Variables declared with the integer attribute (`declare -i` / `typeset -i` / `local -i`) whose assignment RHS is arithmetic-evaluated. */
  readonly integers: SharedSet<string>;
  /** Variables declared as namerefs (`declare -n` / `typeset -n` / `local -n`). */
  readonly namerefs: SharedSet<string>;
  /** Case-conversion attributes declared via `declare`/`typeset`/`local` (`-l`, `-u`, `-c`). */
  readonly varCaseAttrs: SharedMap<string, 'lower' | 'upper' | 'cap'>;
  /** Tracked concrete variable assignments (bounded) so bash arithmetic variable indirection (`x='a[$(cmd)]'; (( x ))`) is resolved. */
  readonly varValues: SharedMap<string, string>;
  /** Variable names whose runtime value is unknown/truncated (`read`, `printf -v`, `mapfile`, `getopts`, >4096 chars). */
  readonly opaqueVars: SharedSet<string>;
  /** True once `varValues` exceeded `MAX_TRACKED_VARS`, so untracked variables referenced in arithmetic must fail closed. */
  varTrackingOverflowed: boolean;
  /** Variable names explicitly exported (`export x`, `declare -x x`, `set -a`, `env x=...`, prefix assignments) so child processes inherit their tracked values. */
  readonly exportedVars: SharedSet<string>;
  /** True while `set -a` / `set -o allexport` is active so every subsequent variable assignment is marked exported. */
  allexport: boolean;
  /** Canonical/lexical paths written earlier in this command so `inspectScriptFile` never trusts stale disk content. */
  writtenPaths: WrittenPaths;
  /** True when an earlier command/redirect wrote to a dynamic, globbed, archive-extracted, or unresolvable path. */
  opaqueWrite: boolean;
}

export interface WalkProgramOptions {
  readonly bypassFunctions?: boolean | undefined;
  readonly prefixAssignments?: readonly ShellWord[] | undefined;
  readonly pipedStdin?: boolean | undefined;
  readonly externalExec?: boolean | undefined;
}

export interface WalkProgramCallContext {
  readonly words: readonly ShellWord[];
  readonly redirects: readonly ShellRedirect[];
  readonly state: WalkState;
  readonly depth: number;
  readonly optionsWalk?: WalkProgramOptions | undefined;
  readonly head: ShellWord;
  readonly rawProgram: string;
  readonly prog: string;
  readonly rest: readonly ShellWord[];
  readonly args: readonly string[];
  readonly commandText: string;
  readonly bypassFunctions: boolean;
}

export interface WalkContext {
  readonly options: CommandWalkOptions;
  readonly visitor?: CommandWalkVisitor | undefined;
  readonly limits: WalkLimits;
  readonly maxDepth: number;
  readonly maxScriptBytes: number;
  readonly readScripts: boolean;
  readonly homeDir: string;
  readonly programs: WalkedProgram[];
  readonly unreadReasons: string[];
  readonly reconstructedCommands: string[];
  readonly allAssignments: string[];
  readonly binaryExecutables: string[];
  readonly visitedScripts: Map<string, KnownFolders | undefined>;
  /** For the text that is being walked. */
  knownFolders: KnownFolders | undefined;
  readonly activeScripts: Set<string>;
  totalScriptReads: number;
  totalWalkSteps: number;
  totalFunctionCalls: number;
  totalParallelJobs: number;
  budgetExhausted: boolean;
  tooDeep: boolean;
  isCutShort: boolean;
  scriptTooLarge: boolean;
  /** Whether it came to a script, so that it counts whether scripts are read, and with which folders for temporary files. */
  isAboutScripts: boolean;
  noteUnread(reason: string, isGiven?: boolean): void;
  noteTooDeep(reason: string): void;
  consumeWalkStep(): boolean;
  /** So much work is done or comes now, counted in steps. Where nothing may take long, too much of it ends the walk. */
  noteWork(steps: number): void;
  stretchOf(walk: () => void): Stretch;
  noteEnding(ending: ShellEnding): void;
  walkText(text: string, state: WalkState, depth: number, pipedStdin?: boolean): void;
  /** The same, and notes what is in `CarriedOut.startsUnknown`. */
  walkFromHere(text: string, state: WalkState, depth: number, pipedStdin?: boolean): void;
  walkNode(node: ShellNode, state: WalkState, depth: number, pipedStdin?: boolean): void;
  walkProgramWords(
    words: readonly ShellWord[],
    redirects: readonly ShellRedirect[],
    state: WalkState,
    depth: number,
    optionsWalk?: WalkProgramOptions,
  ): void;
  inspectScriptFile(
    word: ShellWord,
    state: WalkState,
    depth: number,
    propagateCwd?: boolean,
    pipedStdin?: boolean,
    forceShell?: boolean,
    forcedLanguage?: string,
  ): void;
  inspectWordsForSubstitutions(words: readonly ShellWord[], state: WalkState, depth: number): void;
  applyEnvAssignments(
    assignments: readonly ShellWord[],
    state: WalkState,
    depth?: number,
    exportAssigned?: boolean,
    isNamerefDeclaration?: boolean,
  ): void;
  applyDirectoryChange(state: WalkState, target: ShellWord, isInlineFlagValue?: boolean, honorCdpath?: boolean, physical?: boolean): void;
  recordWriteWord(word: ShellWord | undefined, state: WalkState): void;
  recordWriteRedirects(redirects: readonly ShellRedirect[], state: WalkState): void;
  recordFileWritingProgram(prog: string, rest: readonly ShellWord[], state: WalkState): void;
  recordArithmeticAssignments(expr: string, state: WalkState): void;
  inspectArithmeticExpr(expr: string, state: WalkState, depth: number, visitedVars?: Set<string>): void;
  inspectPs4IfXtrace(state: WalkState, depth: number): void;
  scanArraySubscripts(lhs: string, rawLhs: string, state: WalkState, depth?: number): void;
  inspectSystemdProperty(propWord: ShellWord, targetState: WalkState): void;
  recordWrapperEnvWord(envWord: ShellWord, targetState: WalkState): void;
  runWrapperCommandFlag(prog: string, flagName: string, cmdWord: ShellWord, targetState: WalkState, depth: number, pipedStdin?: boolean): void;
}

export const cloneWalkState = (state: WalkState): WalkState => ({
  shell: state.shell,
  cwd: state.cwd,
  logicalCwd: state.logicalCwd,
  cwdOpaque: state.cwdOpaque,
  dirStack: state.dirStack.map((e) => ({
    cwd: e.cwd,
    ...(e.logicalCwd !== undefined ? { logicalCwd: e.logicalCwd } : {}),
    opaque: e.opaque,
  })),
  cdpathSet: state.cdpathSet,
  homeMutated: state.homeMutated,
  cwdBuiltinsOpaque: state.cwdBuiltinsOpaque,
  exportedFunctions: state.exportedFunctions,
  exitedEarly: state.exitedEarly,
  mutations: state.mutations,
  moves: state.moves,
  envRevision: state.envRevision,
  cwdFnMutations: state.cwdFnMutations,
  fnMutationSeq: state.fnMutationSeq.copy(),
  functions: state.functions.copy(),
  functionAlternatives: state.functionAlternatives.copy(),
  opaqueFunctions: state.opaqueFunctions.copy(),
  pendingConditionalFns: state.pendingConditionalFns.copy(),
  aliases: state.aliases.copy(),
  aliasAlternatives: state.aliasAlternatives.copy(),
  opaqueAliases: state.opaqueAliases.copy(),
  openAliases: state.openAliases,
  stdinRedirected: state.stdinRedirected,
  stdinText: state.stdinText,
  outputTaken: state.outputTaken,
  lastpipeEnabled: state.lastpipeEnabled,
  pathMutated: state.pathMutated,
  bashEnvWords: [...state.bashEnvWords],
  zdotdirWords: [...state.zdotdirWords],
  xtraceEnabled: state.xtraceEnabled,
  integers: state.integers.copy(),
  namerefs: state.namerefs.copy(),
  varCaseAttrs: state.varCaseAttrs.copy(),
  varValues: state.varValues.copy(),
  opaqueVars: state.opaqueVars.copy(),
  varTrackingOverflowed: state.varTrackingOverflowed,
  exportedVars: state.exportedVars.copy(),
  allexport: state.allexport,
  writtenPaths: state.writtenPaths.copy(),
  opaqueWrite: state.opaqueWrite,
});

/** For `( … )`, `$( … )`, a part of a pipe and what runs in the background: it begins like the shell it stands in, and has an end of its own. */
export const cloneForSubshell = (state: WalkState): WalkState => {
  const own = cloneWalkState(state);
  own.shell = { state: own };
  return own;
};

/**
 * Fresh exec'd child process state (`bash -c`, `sh -c`, `busybox`, `find -exec`, `parallel`,
 * external wrappers, non-sourced scripts): clears parent shell-local `functions`, `dirStack`,
 * `aliases`, `lastpipeEnabled`, and `exitedEarly` while preserving `cwd`/`CDPATH`/`HOME`/`PATH`/`BASH_ENV`/`stdinRedirected`.
 * When `exportedFunctions` is true, marks `cwdOpaque = true` because exported parent functions
 * (`export -f f`) can execute `cd` inside child bash processes even though `functions` is cleared.
 */
export const cloneChildProcessState = (state: WalkState): WalkState => {
  const inheritedVars = new SharedMap<string, string>();
  const inheritedOpaque = new SharedSet<string>();
  for (const name of state.exportedVars) {
    const val = state.varValues.get(name);
    if (val !== undefined) inheritedVars.set(name, val);
    if (state.opaqueVars.has(name)) inheritedOpaque.add(name);
  }
  return {
    shell: undefined,
    cwd: state.cwd,
    logicalCwd: state.logicalCwd,
    cwdOpaque: state.cwdOpaque || state.exportedFunctions,
    dirStack: [],
    cdpathSet: state.cdpathSet,
    homeMutated: state.homeMutated,
    cwdBuiltinsOpaque: state.exportedFunctions,
    exportedFunctions: state.exportedFunctions,
    exitedEarly: false,
    mutations: state.mutations,
    moves: state.moves,
    envRevision: state.envRevision,
    cwdFnMutations: state.cwdFnMutations,
    fnMutationSeq: new SharedMap(),
    functions: new SharedMap(),
    functionAlternatives: new SharedMap(),
    opaqueFunctions: new SharedSet(),
    pendingConditionalFns: new SharedSet(),
    aliases: new SharedMap(),
    aliasAlternatives: new SharedMap(),
    opaqueAliases: new SharedSet(),
    openAliases: [],
    stdinRedirected: state.stdinRedirected,
    stdinText: state.stdinText,
    outputTaken: state.outputTaken,
lastpipeEnabled: false,
    pathMutated: state.pathMutated,
    bashEnvWords: [...state.bashEnvWords],
    zdotdirWords: [...state.zdotdirWords],
    xtraceEnabled: false,
    integers: new SharedSet(),
    namerefs: new SharedSet(),
    varCaseAttrs: new SharedMap(),
    varValues: inheritedVars,
    opaqueVars: inheritedOpaque,
    varTrackingOverflowed: state.varTrackingOverflowed,
    exportedVars: state.exportedVars.copy(),
    allexport: false,
    writtenPaths: state.writtenPaths.copy(),
    opaqueWrite: state.opaqueWrite,
  };
};

export const mergeFilesystemWrites = (parent: WalkState, child: WalkState): void => {
  if (child.opaqueWrite) parent.opaqueWrite = true;
  parent.writtenPaths.addAll(child.writtenPaths);
};

/** Apply shell `declare`/`typeset`/`local` `-l`/`-u`/`-c` case-conversion attributes. */
export const applyShellCaseAttr = (
  value: string,
  attr: 'lower' | 'upper' | 'cap',
): readonly string[] => {
  if (attr === 'lower') return [value.toLowerCase()];
  if (attr === 'upper') return [value.toUpperCase()];
  const firstCap = value.length > 0 ? value[0]!.toUpperCase() + value.slice(1).toLowerCase() : value;
  const wordCap = value.replace(/(^|[^A-Za-z0-9])([A-Za-z])/g, (_, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);
  return firstCap === wordCap ? [firstCap] : [firstCap, wordCap];
};

export const markOpaqueControlFlow = (state: WalkState): void => {
  state.cwdOpaque = true;
  state.dirStack = [];
  state.moves += 1;
};

/** Walks a function or a script that runs in this shell. Where it can be left before its end and goes to another folder, nobody can tell where it ends up. */
export const untilLeft = (state: WalkState, walk: () => void): void => {
  const { exitedEarly, moves } = state;
  state.exitedEarly = false;
  walk();
  if (state.exitedEarly && state.moves !== moves) markOpaqueControlFlow(state);
  state.exitedEarly = exitedEarly;
};

/**
 * A variable was set whose name is only known when it runs (`export "$X"`, `read "$V"`, `declare -n`, `(( $V = 1 ))`). It can be any
 * of those that `cd` and `popd` go by. The folder it is in stays the same.
 */
export const markDynamicVarMutation = (targetState: WalkState): void => {
  targetState.cdpathSet = true;
  targetState.homeMutated = true;
  targetState.pathMutated = true;
  targetState.dirStack = [];
  targetState.mutations += 1;
};

export const hasInputRedirect = (redirects: readonly ShellRedirect[]): boolean =>
  redirects.some((r) => {
    const op = stripRedirectFdPrefix(r.operator);
    return op === '<' || op === '<>' || op === '<&' || op.startsWith('<<');
  });

export const CWD_BUILTIN_FN_NAMES = new Set(['cd', 'pushd', 'popd', 'dirs', 'unset']);

export const bumpFnMutation = (state: WalkState, fnName: string): void => {
  state.fnMutationSeq.set(fnName, (state.fnMutationSeq.get(fnName) ?? 0) + 1);
  if (CWD_BUILTIN_FN_NAMES.has(fnName)) state.cwdFnMutations += 1;
};

const addFunctionAlternative = (state: WalkState, fnName: string, fnDef: StoredFunction): void => {
  const alts = state.functionAlternatives.get(fnName) ?? [];
  if (alts.length < 8 && !alts.includes(fnDef)) state.functionAlternatives.set(fnName, [...alts, fnDef]);
};

/** What was perhaps not replaced, since the line that does it may not have run. */
const keepFormerFunction = (before: WalkState, target: WalkState, fnName: string): void => {
  for (const former of [before.functions.get(fnName), ...before.functionAlternatives.get(fnName) ?? []]) {
    if (former && former !== target.functions.get(fnName)) addFunctionAlternative(target, fnName, former);
  }
};

/** The functions that were defined, replaced or removed in between. */
function changedFunctions(before: WalkState, after: WalkState): readonly string[] {
  if (before.functions.isSameAs(after.functions) && before.fnMutationSeq.isSameAs(after.fnMutationSeq)) return [];
  const names = new Set<string>([
    ...before.fnMutationSeq.keys(),
    ...after.fnMutationSeq.keys(),
    ...before.functions.keys(),
    ...after.functions.keys(),
  ]);
  return [...names].filter((name) =>
    (before.fnMutationSeq.get(name) ?? 0) !== (after.fnMutationSeq.get(name) ?? 0) || before.functions.get(name) !== after.functions.get(name));
}

export const taintChangedFunctions = (before: WalkState, after: WalkState, target: WalkState): void => {
  for (const fnName of changedFunctions(before, after)) {
    keepFormerFunction(before, target, fnName);
    target.opaqueFunctions.add(fnName);
    if (CWD_BUILTIN_FN_NAMES.has(fnName)) {
      target.cwdBuiltinsOpaque = true;
    }
  }
};

export const recordPendingConditionalFns = (before: WalkState, after: WalkState, target: WalkState): void => {
  for (const fnName of changedFunctions(before, after)) {
    keepFormerFunction(before, target, fnName);
    target.pendingConditionalFns.add(fnName);
  }
};

export const flushPendingConditionalFns = (state: WalkState): void => {
  if (state.pendingConditionalFns.size === 0) return;
  for (const fnName of state.pendingConditionalFns) {
    state.opaqueFunctions.add(fnName);
    if (CWD_BUILTIN_FN_NAMES.has(fnName)) {
      state.cwdBuiltinsOpaque = true;
    }
  }
  state.pendingConditionalFns.clear();
};

/** All of what a branch has, or nothing while it is what the parent has too. */
const whatDiffers = <K, V>(branch: SharedMap<K, V>, parent: SharedMap<K, V>): Iterable<[K, V]> => (branch.isSameAs(parent) ? [] : branch);

export const mergeConservativeBranchFlags = (parent: WalkState, branch: WalkState): void => {
  if (branch.exportedFunctions) parent.exportedFunctions = true;
  if (branch.cdpathSet) parent.cdpathSet = true;
  if (branch.homeMutated) parent.homeMutated = true;
  if (branch.stdinRedirected) parent.stdinRedirected = true;
  if (branch.lastpipeEnabled) parent.lastpipeEnabled = true;
  if (branch.pathMutated) parent.pathMutated = true;
  for (const bw of branch.bashEnvWords) {
    if (!parent.bashEnvWords.some((e) => e.raw === bw.raw && e.value === bw.value)) {
      parent.bashEnvWords.push(bw);
    }
  }
  for (const zw of branch.zdotdirWords) {
    if (!parent.zdotdirWords.some((e) => e.raw === zw.raw && e.value === zw.value)) {
      parent.zdotdirWords.push(zw);
    }
  }
  if (branch.xtraceEnabled) parent.xtraceEnabled = true;
  parent.opaqueFunctions.addAll(branch.opaqueFunctions);
  parent.pendingConditionalFns.addAll(branch.pendingConditionalFns);
  taintChangedFunctions(parent, branch, parent);
  for (const [fnName, fnDef] of whatDiffers(branch.functions, parent.functions)) {
    if (parent.functions.get(fnName) !== fnDef) addFunctionAlternative(parent, fnName, fnDef);
  }
  for (const [fnName, branchAlts] of whatDiffers(branch.functionAlternatives, parent.functionAlternatives)) {
    for (const fnDef of branchAlts) addFunctionAlternative(parent, fnName, fnDef);
  }
  for (const [fnName, seq] of whatDiffers(branch.fnMutationSeq, parent.fnMutationSeq)) {
    const cur = parent.fnMutationSeq.get(fnName) ?? 0;
    if (seq > cur) parent.fnMutationSeq.set(fnName, seq);
  }
  parent.integers.addAll(branch.integers);
  parent.namerefs.addAll(branch.namerefs);
  parent.exportedVars.addAll(branch.exportedVars);
  if (branch.allexport) parent.allexport = true;
  parent.opaqueVars.addAll(branch.opaqueVars);
  if (branch.varTrackingOverflowed) parent.varTrackingOverflowed = true;
  for (const [k, v] of whatDiffers(branch.varValues, parent.varValues)) {
    const existing = parent.varValues.get(k);
    if (existing === undefined) {
      parent.opaqueVars.add(k);
      if (parent.varValues.size < MAX_TRACKED_VARS) {
        parent.varValues.set(k, v);
      } else {
        parent.varTrackingOverflowed = true;
      }
    } else if (existing !== v) {
      parent.opaqueVars.add(k);
      const combined = existing.includes(v) ? existing : `${existing}\n${v}`;
      parent.varValues.set(k, combined.slice(0, MAX_TRACKED_VAR_VALUE_CHARS));
    }
  }
  const addAliasAlternatives = (name: string, bodies: readonly string[]): void => {
    const known = parent.aliasAlternatives.get(name) ?? [];
    parent.aliasAlternatives.set(name, [...new Set([...known, ...bodies])].slice(0, 8));
    parent.opaqueAliases.add(name);
  };
  for (const [aliasName, aliasBody] of whatDiffers(branch.aliases, parent.aliases)) {
    const existing = parent.aliases.get(aliasName);
    if (existing === undefined) {
      parent.aliases.set(aliasName, aliasBody);
      parent.opaqueAliases.add(aliasName);
    } else if (existing !== aliasBody) {
      addAliasAlternatives(aliasName, [existing, aliasBody]);
    }
  }
  for (const [aliasName, branchAlts] of whatDiffers(branch.aliasAlternatives, parent.aliasAlternatives)) {
    addAliasAlternatives(aliasName, branchAlts);
  }
  parent.opaqueAliases.addAll(branch.opaqueAliases);
  if (branch.envRevision > parent.envRevision) parent.envRevision = branch.envRevision;
  mergeFilesystemWrites(parent, branch);
};

export const didStateChange = (before: WalkState, after: WalkState): boolean =>
  before.mutations !== after.mutations ||
  before.cwd !== after.cwd ||
  before.cwdOpaque !== after.cwdOpaque ||
  before.cdpathSet !== after.cdpathSet ||
  before.homeMutated !== after.homeMutated ||
  before.cwdBuiltinsOpaque !== after.cwdBuiltinsOpaque ||
  before.dirStack.length !== after.dirStack.length ||
  before.dirStack.some((e, idx) => {
    const a = after.dirStack[idx];
    return !a || a.cwd !== e.cwd || a.opaque !== e.opaque;
  });

/** Whether it can be in another folder now. A function, an alias or a `PATH` that came in between leaves it where it is. */
export const didFolderChange = (before: WalkState, after: WalkState): boolean =>
  before.moves !== after.moves || before.cwd !== after.cwd || before.cwdOpaque !== after.cwdOpaque;

export const didCwdBuiltinFunctionChange = (before: WalkState, after: WalkState): boolean =>
  before.cwdBuiltinsOpaque !== after.cwdBuiltinsOpaque ||
  before.cwdFnMutations !== after.cwdFnMutations ||
  (['cd', 'pushd', 'popd', 'dirs', 'unset'] as const).some((fn) => before.functions.get(fn) !== after.functions.get(fn));

export const stripArraySubscript = (rawName: string): string => {
  const bracket = rawName.indexOf('[');
  const base = bracket >= 0 ? rawName.slice(0, bracket) : rawName;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(base) ? base : '';
};

/** Find the index of the assignment `=` outside any balanced `[...]` array subscript (respecting quotes/escapes inside subscripts). */
export const findAssignmentEquals = (token: string): number => {
  let bDepth = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (bDepth > 0) {
      if (ch === '\\' && i + 1 < token.length) {
        i += 1;
        continue;
      }
      if (ch === "'") {
        const close = token.indexOf("'", i + 1);
        if (close < 0) return -1;
        i = close;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < token.length && token[i] !== '"') {
          if (token[i] === '\\' && i + 1 < token.length) i += 2;
          else i += 1;
        }
        continue;
      }
    }
    if (ch === '[') bDepth += 1;
    else if (ch === ']') {
      if (bDepth > 0) bDepth -= 1;
    } else if (ch === '=' && bDepth === 0) {
      return i;
    }
  }
  return -1;
};

export const SAFE_SHELL_BUILTINS_FOR_PATH = new Set([
  ':', 'cd', 'pushd', 'popd', 'dirs', 'pwd', 'export', 'declare', 'typeset', 'local', 'readonly',
  'unset', 'shift', 'set', 'shopt', 'alias', 'unalias', 'eval', 'exec', 'command', 'builtin',
  'read', 'mapfile', 'readarray', 'let', 'trap', 'return', 'exit', 'break', 'continue', 'wait',
  'echo', 'printf', 'test', '[', '[[', 'true', 'false',
]);

/** POSIX special builtins whose prefix assignments persist in the current shell under POSIX mode (`set -o posix` / `/bin/sh`). */
export const POSIX_SPECIAL_BUILTINS = new Set([
  ':', '.', 'break', 'continue', 'eval', 'exec', 'exit', 'export',
  'readonly', 'return', 'set', 'shift', 'times', 'trap', 'unset',
]);

/** POSIX/GNU `find` predicates & options that consume 1 following argument token. */
export const FIND_ONE_ARG_PREDICATES: ReadonlySet<string> = new Set([
  '-name', '-iname', '-lname', '-ilname', '-path', '-ipath', '-wholename', '-iwholename',
  '-regex', '-iregex', '-regextype', '-type', '-xtype', '-perm', '-user', '-uid', '-group', '-gid',
  '-size', '-links', '-inum', '-samefile', '-newer', '-anewer', '-cnewer',
  '-atime', '-ctime', '-mtime', '-amin', '-cmin', '-mmin', '-used',
  '-maxdepth', '-mindepth', '-fstype', '-printf', '-context', '-D', '-files0-from',
  '-fprint', '-fprint0', '-fls',
]);

/** GNU `find` predicates that consume 2 following argument tokens (`-fprintf <file> <format>`). */
export const FIND_TWO_ARG_PREDICATES: ReadonlySet<string> = new Set(['-fprintf']);

export const isFindOneArgPredicate = (flag: string): boolean =>
  FIND_ONE_ARG_PREDICATES.has(flag) || /^-newer[aBcm][aBcmt]$/.test(flag);

/** Split a `socat` dual-address spec (`ADDR1!!ADDR2`) respecting socat single/double quotes and backslash escapes. */
export const splitSocatDualAddresses = (rawAddr: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  for (let ci = 0; ci < rawAddr.length; ci += 1) {
    const ch = rawAddr[ci]!;
    if (ch === '\\' && ci + 1 < rawAddr.length) { ci += 1; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === '!' && rawAddr[ci + 1] === '!') {
      parts.push(rawAddr.slice(start, ci));
      ci += 1;
      start = ci + 1;
    }
  }
  parts.push(rawAddr.slice(start));
  return parts;
};

/** Split a `socat` address parameter from trailing `,opt1,opt2` options at the first unquoted comma. */
export const splitSocatAddressParamAndOptions = (rawParam: string): { readonly param: string; readonly options: string } => {
  let inSingle = false;
  let inDouble = false;
  for (let ci = 0; ci < rawParam.length; ci += 1) {
    const ch = rawParam[ci]!;
    if (ch === '\\' && ci + 1 < rawParam.length) { ci += 1; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === ',' && !inSingle && !inDouble) {
      return { param: rawParam.slice(0, ci), options: rawParam.slice(ci + 1) };
    }
  }
  return { param: rawParam, options: '' };
};

/**
 * Parse `socat` CLI arguments into address operands and file-writing CLI options (`-r`, `-R`, `-lf`, `-L`, `-W`),
 * never mistaking `-`, `-!!...` dual addresses, or quoted/colon addresses for CLI options.
 */
export const parseSocatCliArgs = <T extends { readonly value: string }>(
  args: readonly T[],
): {
  readonly addresses: readonly T[];
  readonly writeFiles: readonly { readonly path: string; readonly source: T }[];
} => {
  const writeFiles: Array<{ readonly path: string; readonly source: T }> = [];
  const SOCAT_NON_WRITE_VALUE_FLAGS = new Set(['-b', '-S', '-t', '-T', '-lp']);
  const SOCAT_WRITE_VALUE_FLAGS = new Set(['-r', '-R', '-L', '-W', '-lf']);
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx]!;
    const v = a.value;
    if (v === '--') {
      return { addresses: args.slice(idx + 1), writeFiles };
    }
    if (!v.startsWith('-') || v === '-' || v.includes('!!') || v.includes(':')) {
      return { addresses: args.slice(idx), writeFiles };
    }
    if (SOCAT_WRITE_VALUE_FLAGS.has(v)) {
      const next = args[idx + 1];
      if (next) {
        writeFiles.push({ path: next.value, source: next });
        idx += 2;
      } else {
        idx += 1;
      }
      continue;
    }
    if (v.startsWith('-lf') && v.length > 3) {
      writeFiles.push({ path: v.slice(3), source: a });
      idx += 1;
      continue;
    }
    if ((v.startsWith('-r') || v.startsWith('-R') || v.startsWith('-L') || v.startsWith('-W')) && v.length > 2) {
      writeFiles.push({ path: v.slice(2), source: a });
      idx += 1;
      continue;
    }
    if (SOCAT_NON_WRITE_VALUE_FLAGS.has(v)) {
      idx += idx + 1 < args.length ? 2 : 1;
      continue;
    }
    idx += 1;
  }
  return { addresses: [], writeFiles };
};

/**
 * Split a single `socat` address segment into its `nestlex()`-unquoted uppercase keyword
 * and the remainder after the first unquoted `:`.
 */
export const splitSocatAddressKeywordAndRest = (
  segment: string,
): { readonly keyword: string; readonly rest: string } | null => {
  const trimmed = segment.trim();
  let inSingle = false;
  let inDouble = false;
  for (let ci = 0; ci < trimmed.length; ci += 1) {
    const ch = trimmed[ci]!;
    if (ch === '\\' && ci + 1 < trimmed.length) { ci += 1; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === ':' && !inSingle && !inDouble) {
      const rawKeyword = trimmed.slice(0, ci);
      const keyword = unquoteSocatArg(rawKeyword).trim().toUpperCase();
      if (!keyword) return null;
      return { keyword, rest: trimmed.slice(ci + 1) };
    }
  }
  return null;
};

/**
 * Unquote a `socat` address parameter (matching socat `nestlex()`):
 * strips unescaped outer/paired `"..."` / `'...'` quotes and decodes `\` escapes.
 */
export const unquoteSocatArg = (raw: string): string => {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      out += raw[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    out += ch;
  }
  return out;
};
