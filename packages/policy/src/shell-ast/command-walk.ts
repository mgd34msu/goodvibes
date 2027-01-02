import { accessSync, constants } from 'node:fs';
import { firstChars } from '@goodvibes/contracts';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import {
  doesOnlyWhenRun,
  DOES_TOO_MUCH,
  foundElsewhere,
  isNotClosed,
  isTooMuch,
  NESTED_TOO_DEEP,
  onlyWhenRun,
  runsFromElsewhere,
  stopsEarly,
} from '../command-reasons.ts';
import {
  parseCommandASTBounded,
  type CommandNode,
  type ShellNode,
  type ShellRedirect,
} from './parser.ts';
import { braceValues, tooManyValues } from './brace-values.ts';
import { SharedMap, SharedSet } from './copy-on-write.ts';
import { printedText } from './stdin-text.ts';
import { isOnlyShownAt, onlyShows } from './output-destination.ts';
import {
  extractArithmeticExprsFromWord,
  extractCompoundArraySubscripts,
  extractEmbeddedSubstitutions,
  extractIndirectParamTargets,
  extractNamedFdRedirectParts,
  extractPromptTransformVars,
  extractUnquotedHeredocSubstitutions,
  findAnsiCQuoteClose,
  findBalancedBracketSubscriptClose,
  findParamExpansionClose,
  isNoForkCmdSubStart,
  lineContinuationLength,
  otherReadings,
  parseShellWord,
  skipLineContinuations,
  type ShellWord,
} from './tokenizer.ts';
import {
  applyShellCaseAttr,
  bumpFnMutation,
  cloneForSubshell,
  cloneWalkState,
  CWD_BUILTIN_FN_NAMES,
  didCwdBuiltinFunctionChange,
  didFolderChange,
  didStateChange,
  findAssignmentEquals,
  flushPendingConditionalFns,
  hasInputRedirect,
  limitsToItsEnd,
  markDynamicVarMutation,
  markOpaqueControlFlow,
  MAX_BRACE_EXPANDED_WORDS,
  MAX_SCRIPT_BYTES,
  MAX_TRACKED_VAR_VALUE_CHARS,
  MAX_TRACKED_VARS,
  mergeConservativeBranchFlags,
  mergeFilesystemWrites,
  ORDINARY_LIMITS,
  POSIX_SPECIAL_BUILTINS,
  recordPendingConditionalFns,
  SAFE_SHELL_BUILTINS_FOR_PATH,
  stripArraySubscript,
  taintChangedFunctions,
  untilLeft,
  WrittenPaths,
  type CarriedOut,
  type CommandWalkOptions,
  type CommandWalkSummary,
  type CommandWalkVisitor,
  type ShellEnding,
  type StoredFunction,
  type Stretch,
  type WalkContext,
  type WalkedCode,
  type WalkedProgram,
  type WalkProgramCallContext,
  type WalkProgramOptions,
  type WalkState,
} from './walk-types.ts';
import { createPathWalkHelpers, resolvePathFollowSymlinks } from './walk-paths.ts';
import { foundOnDisk, lookAtDisk, type OnDisk } from './disk-lookups.ts';
import { isInHaste, remembered, remembering, type Memory } from './judgment-cache.ts';
import type { KnownFolders } from './temporary-folder.ts';
import {
  createWrapperHelpers,
  handleWrapperSpec,
  SHELL_INTERPRETERS,
  WRAPPER_SPECS,
} from './walk-wrappers.ts';
import {
  handleBusyboxAndRunners,
  handleDirectoryBuiltins,
  handleShellInterpreter,
  handleVarAndOptionBuiltins,
} from './walk-builtins.ts';
import { handleInlineInterpreter } from './walk-inline.ts';

export {
  MAX_PARALLEL_COMBINATIONS,
  MAX_SCRIPT_BYTES,
  MAX_WALK_DEPTH,
  type CommandWalkOptions,
  type CommandWalkSummary,
  type CommandWalkVisitor,
  type ParallelOptionMatch,
  type WalkedProgram,
} from './walk-types.ts';

export {
  expandParallelInputGroups,
  getWrapperBoolLongFlags,
  getWrapperOptionalLongFlags,
  getWrapperValueFlags,
  matchParallelOption,
} from './walk-wrappers.ts';

const canBeEntered = lookAtDisk('can be entered', (folder) => {
  try { accessSync(`${folder}/.`, constants.X_OK); return true; } catch { return false; }
});

/**
 * Walk every program executed by a shell command string through AST parsing,
 * wrapper unwrapping, nested `-c`/`eval`/`$(...)`/backtick/`find -exec`/`parallel` expansion,
 * `cd`/`pushd` directory tracking, and bounded local shell script reading.
 */
export function walkShellCommand(
  command: string,
  options: CommandWalkOptions,
  visitor?: CommandWalkVisitor,
): CommandWalkSummary {
  const own = { ...options, env: { HOME: homeOf(options), CDPATH: options.env?.['CDPATH'] } };
  const known = walksOf(command, own);
  let walk = known.find(({ of, walk: { isAboutScripts, usesFolders } }) => !isAboutScripts
    || (of.readScripts === own.readScripts && of.maxScriptBytes === own.maxScriptBytes && (of.knownFolders === own.knownFolders || (of.knownFolders && !usesFolders))))?.walk;
  if (!walk) {
    walk = walkOnce(command, own);
    known.push({ of: own, walk });
  }
  if (visitor) for (const each of walk.told) tell(visitor, each);
  return walk.summary;
}

const homeOf = ({ env }: CommandWalkOptions): string => env?.['HOME']?.trim() || homedir();

/** The walks through this command so far, each with who asked for it. The same command is asked about again and again while it is judged. */
function walksOf(command: string, options: CommandWalkOptions): Array<{ readonly of: CommandWalkOptions; readonly walk: Walk }> {
  const { cwd, isFolderUnknown, env, maxDepth, isToItsEnd, names, scriptsInPlainForm } = options;
  const question = JSON.stringify([
    'walk', cwd, isFolderUnknown === true, homeOf(options), Boolean(env?.['CDPATH']), maxDepth, isToItsEnd, names, scriptsInPlainForm === true,
  ]);
  return remembered<ReturnType<typeof walksOf>>(question, command, () => []);
}

/** What a visitor is told. */
type Told = {
  readonly [K in keyof CommandWalkVisitor]-?: readonly [on: K, ...about: Parameters<Required<CommandWalkVisitor>[K]>];
}[keyof CommandWalkVisitor];

function tell(visitor: CommandWalkVisitor, told: Told): void {
  switch (told[0]) {
    case 'onProgram': return visitor.onProgram?.(told[1]);
    case 'onCode': return visitor.onCode?.(told[1]);
    case 'onStdinCode': return visitor.onStdinCode?.(told[1]);
    case 'onUnread': return visitor.onUnread?.(told[1], told[2]);
    case 'onLeftOut': return visitor.onLeftOut?.(told[1]);
    case 'onScript': return visitor.onScript?.(told[1]);
    case 'onScriptTooLarge': return visitor.onScriptTooLarge?.(told[1], told[2]);
    case 'onTooDeep': return visitor.onTooDeep?.(told[1]);
  }
}

/** What came of a walk. It can be sent from one thread to another. */
interface Walk {
  readonly summary: CommandWalkSummary;
  /** In its order. */
  readonly told: readonly Told[];
  readonly isAboutScripts: boolean;
  /** Whether it asked for the folders for temporary files. */
  readonly usesFolders: boolean;
}

/** Functions that a shell calls by itself: for a program it doesn't find, and zsh before a prompt, in a new folder or for a signal. */
const CALLED_BY_SHELL_RE = /^(?:command_not_found_handler?|precmd|preexec|chpwd|periodic|zshexit|zshaddhistory|TRAP[A-Z]+\d*)$/;

/** So many steps take some ten milliseconds. What needs more is done in a thread, which takes longer than that to start. */
const MOST_STEPS_IN_HASTE = 800;

/** Comes out of a walk that takes long, where nothing may. */
export class LongWalk extends Error {
  constructor(readonly command: string, readonly options: CommandWalkOptions) {
    super('This walk takes long');
  }
}

/** A walk for the thread. */
export interface WalkAsked {
  readonly command: string;
  readonly options: Omit<CommandWalkOptions, 'knownFolders'>;
  /** What `knownFolders` said, where there is one. */
  readonly folders: readonly [known: ReturnType<KnownFolders>] | undefined;
}

export interface FinishedWalk {
  readonly walk: Walk;
  readonly onDisk: OnDisk;
}

/** What the thread does. */
export function walkForAnother({ command, options, folders }: WalkAsked, memory: Memory): FinishedWalk {
  const walk = remembering(() => walkOnce(command, { ...options, knownFolders: folders && (() => folders[0]) }), memory);
  return { walk, onDisk: foundOnDisk(memory) };
}

/** Whoever asks for this walk now gets what the thread found. */
export function noteWalk({ command, options }: LongWalk, walk: Walk): void {
  walksOf(command, options).push({ of: options, walk });
}

function walkOnce(command: string, options: CommandWalkOptions): Walk {
  const told: Told[] = [];
  const visitor: Required<CommandWalkVisitor> = {
    onProgram: (...about) => { told.push(['onProgram', ...about]); },
    onCode: (about) => {
      told.push(['onCode', about]);
      codes.push({ language: about.language, code: about.code, by: programs.at(-1) });
    },
    onStdinCode: (about) => {
      told.push(['onStdinCode', about]);
      codes.push({ ...about, by: programs.at(-1) });
    },
    onUnread: (...about) => { told.push(['onUnread', ...about]); },
    onLeftOut: (...about) => { told.push(['onLeftOut', ...about]); },
    onScript: (...about) => { told.push(['onScript', ...about]); },
    onScriptTooLarge: (...about) => { told.push(['onScriptTooLarge', ...about]); },
    onTooDeep: (...about) => { told.push(['onTooDeep', ...about]); },
  };
  let stepsLeft = isInHaste() ? MOST_STEPS_IN_HASTE : Infinity;
  const noteWork = (steps: number): void => {
    stepsLeft -= steps;
    if (stepsLeft < 0) throw new LongWalk(command, options);
  };
  let usesFolders = false;
  const { knownFolders } = options;
  const limits = options.isToItsEnd ? limitsToItsEnd(command.length) : ORDINARY_LIMITS;
  const maxDepth = Math.max(2, options.maxDepth ?? limits.depth);
  const maxScriptBytes = Math.max(1_024, options.maxScriptBytes ?? MAX_SCRIPT_BYTES);
  const readScripts = options.readScripts !== false;
  const homeDir = homeOf(options);

  const programs: WalkedProgram[] = [];
  const codes: WalkedCode[] = [];
  const startsUnknown = new Set<WalkedProgram>();
  /** Functions and aliases, whose text is walked where they are defined as well. `fn` is undefined for an alias. */
  const definitions: Array<{ readonly name: string; readonly fn: StoredFunction | undefined; readonly here: Stretch }> = [];
  const called = new Set<StoredFunction>();
  const endings: ShellEnding[] = [];
  const unreadReasons: string[] = [];
  const reconstructedCommands: string[] = [];
  const allAssignments: string[] = [];
  const binaryExecutables: string[] = [];
  const visitedScripts: WalkContext['visitedScripts'] = new Map();
  const activeScripts = new Set<string>();

  const openFunctions = new Map<StoredFunction, number>();
  /** Goes into a function. One that calls itself was read by the third time, unless that has to count as too deep. */
  const walkFunction = (fn: StoredFunction, args: readonly ShellWord[], state: WalkState, depth: number, pipedStdin: boolean): void => {
    const times = openFunctions.get(fn) ?? 0;
    if (options.isToItsEnd && times === 2) return;
    called.add(fn);
    openFunctions.set(fn, times + 1);
    const given = calledWith;
    calledWith = args.flatMap(passedOn);
    untilLeft(state, () => {
      for (const child of fn.body) walkNode(child, state, depth + 1, pipedStdin);
    });
    calledWith = given;
    openFunctions.set(fn, times);
  };
  let calledWith: readonly ShellWord[] = [];
  /** What the function was called with, where a word of it stands for that: `"$1"`, `$@`, `"${*}"`. */
  const passedOn = (word: ShellWord): readonly ShellWord[] => {
    const name = word.built ? /^"?\$\{?([@*1-9])\}?"?$/.exec(word.raw)?.[1] : undefined;
    if (name === undefined) return [word];
    return name === '@' || name === '*' ? calledWith : calledWith.slice(Number(name) - 1, Number(name));
  };

  const noteUnread = (reason: string, isGiven = false): void => {
    unreadReasons.push(reason);
    visitor?.onUnread?.(reason, isGiven);
  };
  const noteTooDeep = (reason: string): void => {
    ctx.tooDeep = true;
    visitor?.onTooDeep?.(reason);
  };
  const consumeWalkStep = (): boolean => {
    if (ctx.budgetExhausted) return false;
    noteWork(1);
    ctx.totalWalkSteps += 1;
    if (ctx.totalWalkSteps > limits.steps || programs.length >= limits.programs) {
      ctx.budgetExhausted = true;
      noteTooDeep(DOES_TOO_MUCH);
      return false;
    }
    return true;
  };

  const ctx: WalkContext = {
    options,
    visitor,
    limits,
    maxDepth,
    maxScriptBytes,
    readScripts,
    homeDir,
    programs,
    unreadReasons,
    reconstructedCommands,
    allAssignments,
    binaryExecutables,
    visitedScripts,
    knownFolders: knownFolders && (() => {
      usesFolders = true;
      return knownFolders();
    }),
    activeScripts,
    totalScriptReads: 0,
    totalWalkSteps: 0,
    totalFunctionCalls: 0,
    totalParallelJobs: 0,
    budgetExhausted: false,
    tooDeep: false,
    isCutShort: false,
    scriptTooLarge: false,
    isAboutScripts: false,
    noteUnread,
    noteTooDeep,
    consumeWalkStep,
    noteWork,
    stretchOf: (walk) => {
      const from = programs.length;
      const { totalScriptReads } = ctx;
      walk();
      return { from, to: programs.length, hasReadScript: ctx.totalScriptReads !== totalScriptReads };
    },
    noteEnding: (ending) => { endings.push(ending); },
    walkText: (...a) => walkText(...a),
    walkFromHere: (...a) => walkFromHere(...a),
    walkNode: (...a) => walkNode(...a),
    walkProgramWords: (...a) => walkProgramWords(...a),
    inspectScriptFile: (...a) => pathHelpers.inspectScriptFile(...a),
    inspectWordsForSubstitutions: (...a) => inspectWordsForSubstitutions(...a),
    applyEnvAssignments: (...a) => pathHelpers.applyEnvAssignments(...a),
    applyDirectoryChange: (...a) => pathHelpers.applyDirectoryChange(...a),
    recordWriteWord: (...a) => pathHelpers.recordWriteWord(...a),
    recordWriteRedirects: (...a) => pathHelpers.recordWriteRedirects(...a),
    recordFileWritingProgram: (...a) => pathHelpers.recordFileWritingProgram(...a),
    recordArithmeticAssignments: (...a) => pathHelpers.recordArithmeticAssignments(...a),
    inspectArithmeticExpr: (...a) => pathHelpers.inspectArithmeticExpr(...a),
    inspectPs4IfXtrace: (...a) => inspectPs4IfXtrace(...a),
    scanArraySubscripts: (...a) => pathHelpers.scanArraySubscripts(...a),
    inspectSystemdProperty: (...a) => wrapperHelpers.inspectSystemdProperty(...a),
    recordWrapperEnvWord: (...a) => wrapperHelpers.recordWrapperEnvWord(...a),
    runWrapperCommandFlag: (...a) => wrapperHelpers.runWrapperCommandFlag(...a),
  };

  const pathHelpers = createPathWalkHelpers(ctx);
  const {
    inspectArithmeticExpr,
    collectAllNodeWords,
    scanArraySubscripts,
    recordWriteRedirects,
    recordFileWritingProgram,
    applyEnvAssignments,
    inspectScriptFile,
  } = pathHelpers;
  const wrapperHelpers = createWrapperHelpers(ctx);

  let namesKsh = false;
  const walkText = (text: string, state: WalkState, depth: number, pipedStdin = false): void => {
    if (!text.trim()) return;
    if (!consumeWalkStep()) return;
    if (depth > maxDepth) {
      noteTooDeep(NESTED_TOO_DEEP);
      return;
    }
    state.shell ??= { state };
    const parsed = parseCommandASTBounded(text, {
      maxNodes: limits.nodes, maxDepth: limits.nodeDepth, readsUnclosed: options.isToItsEnd,
    });
    if (!parsed.ok) {
      if (parsed.reason === 'too-deep') noteTooDeep(NESTED_TOO_DEEP);
      else noteUnread(parsed.reason === 'node-limit' || parsed.isTooLong ? DOES_TOO_MUCH : stopsEarly(firstChars(text, 80)));
      ctx.isCutShort = true;
    }
    const node = parsed.ok ? parsed.ast : parsed.runs;
    namesKsh ||= text.includes('ksh');
    const { texts, isCut } = otherReadings(text, parsed, namesKsh);
    if (isCut) {
      noteWork(Infinity);
      noteTooDeep(DOES_TOO_MUCH);
    }
    const others = texts.map((other) => ({ other, own: cloneWalkState(state) }));
    if (node) walkNode(node, state, depth, pipedStdin);
    for (const { other, own } of others) {
      walkText(other, own, depth, pipedStdin);
      mergeConservativeBranchFlags(state, own);
      mergeFilesystemWrites(state, own);
      if (!didStateChange(state, own)) continue;
      if (didFolderChange(state, own)) markOpaqueControlFlow(state);
      state.mutations += 1;
      if (didCwdBuiltinFunctionChange(state, own)) state.cwdBuiltinsOpaque = true;
    }
  };

  /** Walks something without leaving a trace, for what its answer tells. */
  const aside = <T>(walk: () => T): T => {
    const { tooDeep, isCutShort, scriptTooLarge, budgetExhausted, totalScriptReads, totalWalkSteps, totalFunctionCalls, totalParallelJobs } = ctx;
    const lists = [programs, codes, told, unreadReasons, reconstructedCommands, allAssignments, binaryExecutables, definitions, endings];
    const lengths = lists.map((list) => list.length);
    const visited = [...visitedScripts];
    const answer = walk();
    for (const [i, list] of lists.entries()) list.length = lengths[i]!;
    visitedScripts.clear();
    for (const [path, folders] of visited) visitedScripts.set(path, folders);
    Object.assign(ctx, { tooDeep, isCutShort, scriptTooLarge, budgetExhausted, totalScriptReads, totalWalkSteps, totalFunctionCalls, totalParallelJobs });
    return answer;
  };

  const walkFromHere = (text: string, state: WalkState, depth: number, pipedStdin = false): void => {
    if (!state.cwdOpaque) return walkText(text, state, depth, pipedStdin);
    const from = programs.length;
    const known = cloneWalkState(state);
    known.cwdOpaque = false;
    const isKnownThen = aside(() => {
      walkText(text, known, depth, pipedStdin);
      return programs.slice(from).map(({ cwdOpaque }) => !cwdOpaque);
    });
    walkText(text, state, depth, pipedStdin);
    const found = programs.slice(from);
    if (found.length === isKnownThen.length) for (const [i, prog] of found.entries()) if (prog.cwdOpaque && isKnownThen[i]) startsUnknown.add(prog);
  };

  /** Whether a `cd` just walked surely worked: it names a folder that is there, and nothing before it in this command could have taken it away. */
  const didEnterExistingFolder = (node: ShellNode, before: WalkState, after: WalkState): boolean => {
    const command = node.kind === 'pipeline' && !node.negated && node.commands.length === 1 ? node.commands[0]! : node;
    if (command.kind !== 'command' || command.words[0]?.raw !== 'cd' || command.words.length > 2 || command.assignments.length > 0) return false;
    if (before.cwdOpaque || after.cwdOpaque || before.functions.has('cd') || before.aliases.has('cd')) return false;
    if (programs.some((p, at) => canTakeAway(p, after) && !isNotYetRun(at))) return false;
    return canBeEntered(after.cwd);
  };

  const isWithin = ({ from, to }: Stretch, at: number): boolean => from <= at && at < to;
  /** Whether the program at this place in the list is one that `trap … EXIT` keeps for the end, or of a function as it is defined. */
  const isNotYetRun = (at: number): boolean => endings.some(({ isOnlyThen, here }) => isOnlyThen && isWithin(here, at))
    || (unreadReasons.length === 0 && definitions.some(({ here }) => isWithin(here, at)));

  /** Whether the program deletes or moves the folder, one that it is in, or something nobody can name yet. */
  const canTakeAway = ({ program, words, cwd, cwdOpaque }: WalkedProgram, { cwd: folder, logicalCwd, homeMutated }: WalkState): boolean => {
    if (program !== 'rm' && program !== 'rmdir' && program !== 'mv') return false;
    // `mv a b c`: `c` is where they go.
    const isLastTheTarget = program === 'mv' && !words.some((word) => /^-[a-zA-Z]*t|^--t/.test(word.raw));
    return words.slice(1, isLastTheTarget ? -1 : undefined).some((word) => {
      if (word.raw.startsWith('-')) return false;
      if (word.built || word.hasUnquotedBrace) return true;
      const isBelowHome = word.raw.startsWith('~/');
      if (isBelowHome ? homeMutated : word.raw.startsWith('~') || (cwdOpaque && !isAbsolute(word.value))) return true;
      // Of a pattern, the folder in which it looks. It may match everything there.
      const named = word.hasUnquotedGlob ? /^(?:[^*?[]*\/)?/.exec(word.value)![0] : word.value;
      const path = resolve(isBelowHome ? homeDir : cwd, isBelowHome ? named.slice(2) : named);
      // Of a link itself only the link goes.
      const real = named.endsWith('/')
        ? resolvePathFollowSymlinks('/', path)
        : resolve(resolvePathFollowSymlinks('/', dirname(path)), basename(path));
      return [path, real].some((gone) => [folder, logicalCwd].some((each) =>
        (each === gone && !word.hasUnquotedGlob) || each.startsWith(gone === '/' ? gone : `${gone}/`)));
    });
  };

  /**
   * Whether the shell surely ends there: `exit 1`, `{ echo "no src"; exit 1; }`, or a function that does it. What stands behind it
   * then only runs where everything before it worked.
   */
  const surelyEnds = (node: ShellNode | undefined, state: WalkState, calls = 0): boolean => {
    if (!node || calls > 4) return false;
    if (node.kind === 'pipeline') return !node.negated && node.commands.length === 1 && surelyEnds(node.commands[0], state, calls);
    if (node.kind === 'brace-group') return surelyEnds(node.body, state, calls);
    if (node.kind === 'list') {
      const last = node.items.at(-1);
      // Nothing before it may leave the function in another way.
      return last !== undefined && last.operator !== '&' && surelyEnds(last.node, state, calls)
        && node.items.slice(0, -1).every(({ node: each, operator }) => (operator === ';' || operator === '\n') && isOneProgram(each));
    }
    const name = node.kind === 'command' ? node.words[0]?.raw : undefined;
    if (node.kind !== 'command' || name === undefined || state.opaqueFunctions.has(name) || state.aliases.has(name)) return false;
    const body = state.functions.get(name)?.body;
    return body ? body.length === 1 && surelyEnds(body[0], state, calls + 1) : name === 'exit' && node.words.length < 3;
  };
  const isOneProgram = (node: ShellNode): boolean => {
    const command = node.kind === 'pipeline' && node.commands.length === 1 ? node.commands[0]! : node;
    return command.kind === 'command' && !/^(?:return|break|continue|eval|source|\.)$/.test(command.words[0]?.raw ?? '');
  };

  /** Walks one chain and tells whether the folder is still certain after it. */
  const walkAndOrChain = (
    chain: readonly { readonly node: ShellNode; readonly operator?: '&&' | '||' | ';' | '&' | '\n' | undefined }[],
    state: WalkState,
    depth: number,
    pipedStdin = false,
  ): boolean => {
    const chainBefore = cloneWalkState(state);
    let entered: WalkState | undefined;
    let chainMutated = false;
    let chainMoved = false;
    for (let i = 0; i < chain.length; i += 1) {
      const item = chain[i]!;
      const prevOp = i > 0 ? chain[i - 1]!.operator : undefined;
      if (prevOp === '||' && i === 1 && entered) {
        // `cd app || exit 1`: the right side doesn't run, it is only looked at.
        const skipped = cloneWalkState(state);
        walkNode(item.node, skipped, depth, pipedStdin);
        mergeFilesystemWrites(state, skipped);
      } else if (prevOp === '||' && surelyEnds(item.node, state)) {
        const ending = cloneWalkState(state);
        if (chainMoved) markOpaqueControlFlow(ending);
        walkNode(item.node, ending, depth, pipedStdin);
        mergeFilesystemWrites(state, ending);
        entered = cloneWalkState(state);
      } else if (prevOp === '||') {
        // Right side of `||` runs only when the preceding pipeline fails: any prior `cd` or function
        // definition/unset in the preceding `&&` prefix (including nested `{ ... }`/`g()`/`eval`) may have been skipped!
        flushPendingConditionalFns(state);
        if (chainMutated) {
          taintChangedFunctions(chainBefore, state, state);
        }
        const branchState = cloneWalkState(state);
        if (chainMoved) markOpaqueControlFlow(branchState);
        walkNode(item.node, branchState, depth, pipedStdin);
        if (branchState.exitedEarly) state.exitedEarly = true;
        mergeConservativeBranchFlags(state, branchState);
        if (didStateChange(state, branchState)) {
          if (didFolderChange(state, branchState)) {
            markOpaqueControlFlow(state);
            chainMoved = true;
          }
          state.mutations += Math.max(1, branchState.mutations - state.mutations);
          if (didCwdBuiltinFunctionChange(state, branchState)) state.cwdBuiltinsOpaque = true;
          chainMutated = true;
        }
      } else {
        const before = cloneWalkState(state);
        walkNode(item.node, state, depth, pipedStdin);
        if (prevOp === '&&') {
          recordPendingConditionalFns(before, state, state);
        }
        if (i === 0 && didEnterExistingFolder(item.node, before, state)) {
          entered = cloneWalkState(state);
        } else if (didStateChange(before, state)) {
          chainMutated = true;
          chainMoved ||= didFolderChange(before, state);
        }
      }
    }
    return entered !== undefined && !didFolderChange(entered, state);
  };

  const emitRedirectOnlyProgram = (redirects: readonly ShellRedirect[], state: WalkState): void => {
    if (redirects.length === 0) return;
    const colonWord: ShellWord = { raw: ':', value: ':', built: false, substitutions: [] };
    const redirText = redirects.map((r) => `${r.operator} ${r.target.value}`).join(' ');
    const commandText = `: ${redirText}`;
    const walkedProg: WalkedProgram = {
      program: ':',
      rawProgram: ':',
      programBuilt: false,
      args: [],
      words: [colonWord],
      redirects,
      cwd: state.cwd,
      commandText,
      ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
    };
    programs.push(walkedProg);
    reconstructedCommands.push(commandText);
    visitor?.onProgram?.(walkedProg);
  };

  const walkNode = (node: ShellNode, state: WalkState, depth: number, pipedStdin = false): void => {
    const { stdinText } = state;
    if (stdinText === undefined || !('redirects' in node) || !hasInputRedirect(node.redirects)) return walkNodeWithOutput(node, state, depth, pipedStdin);
    // Then it reads that and not what comes through the pipe.
    state.stdinText = undefined;
    walkNodeWithOutput(node, state, depth, pipedStdin);
    state.stdinText = stdinText;
  };

  const walkNodeWithOutput = (node: ShellNode, state: WalkState, depth: number, pipedStdin: boolean): void => {
    if (state.outputTaken || !('redirects' in node) || node.redirects.every(isOnlyShownAt)) {
      walkNodeInside(node, state, depth, pipedStdin);
      return;
    }
    state.outputTaken = true;
    walkNodeInside(node, state, depth, pipedStdin);
    // What `exec` redirects stays that way.
    if (node.kind !== 'command' || node.words[0]?.value !== 'exec') state.outputTaken = false;
  };

  const walkNodeInside = (node: ShellNode, state: WalkState, depth: number, pipedStdin: boolean): void => {
    if (!consumeWalkStep()) return;
    if (depth > maxDepth) {
      noteTooDeep(NESTED_TOO_DEEP);
      return;
    }
    switch (node.kind) {
      case 'list': {
        // Group items into and-or chains separated by `;`, `\n`, or `&`.
        let idx = 0;
        while (idx < node.items.length) {
          const chain: Array<{ readonly node: ShellNode; readonly operator?: '&&' | '||' | ';' | '&' | '\n' | undefined }> = [];
          while (idx < node.items.length) {
            const item = node.items[idx]!;
            chain.push(item);
            idx += 1;
            if (!item.operator || item.operator === ';' || item.operator === '\n' || item.operator === '&') {
              break;
            }
          }
          const terminator = chain[chain.length - 1]?.operator;
          if (terminator === '&') {
            // Background lists execute asynchronously in a subshell (still inherit piped/redirected stdin if any).
            const bgState = cloneForSubshell(state);
            walkAndOrChain(chain, bgState, depth, pipedStdin);
            mergeFilesystemWrites(state, bgState);
            continue;
          }
          const before = cloneWalkState(state);
          const isFolderCertain = walkAndOrChain(chain, state, depth, pipedStdin);
          // Across `;` or `\n`, an earlier `cd` may have failed (`cd /nonexistent; ./evil`) or been
          // skipped by `&&`/`||` (`false && cd /usr/bin; ./evil`), so any cwd/stack mutation leaves
          // subsequent statements with an opaque `cwd` (and any conditional function change taints `opaqueFunctions`).
          if (idx < node.items.length && (terminator === ';' || terminator === '\n')) {
            flushPendingConditionalFns(state);
            if (didStateChange(before, state)) {
              if (!isFolderCertain && didFolderChange(before, state)) markOpaqueControlFlow(state);
              if (chain.length > 1) {
                taintChangedFunctions(before, state, state);
                if (didCwdBuiltinFunctionChange(before, state)) {
                  state.cwdBuiltinsOpaque = true;
                }
              }
            }
          }
        }
        return;
      }
      case 'pipeline': {
        if (node.negated && node.commands.length === 1) {
          // A negated single-command pipeline (`! cmd`) exits 0 precisely when `cmd` failed,
          // so any `cd` inside may have failed or been skipped; mark parent `cwdOpaque` on mutation.
          const pipeState = cloneWalkState(state);
          walkNode(node.commands[0]!, pipeState, depth, pipedStdin);
          if (pipeState.exitedEarly) state.exitedEarly = true;
          mergeConservativeBranchFlags(state, pipeState);
          if (didStateChange(state, pipeState)) {
            if (didFolderChange(state, pipeState)) markOpaqueControlFlow(state);
            state.mutations += Math.max(1, pipeState.mutations - state.mutations);
            if (didCwdBuiltinFunctionChange(state, pipeState)) state.cwdBuiltinsOpaque = true;
          }
          return;
        }
        for (let idx = 0; idx < node.commands.length; idx += 1) {
          const sub = node.commands[idx]!;
          // Sub-commands in a pipeline run in subshells, EXCEPT under `shopt -s lastpipe` where
          // the final stage runs in the current shell — merge mutations conservatively if enabled.
          const pipeState: WalkState = node.commands.length > 1
            ? cloneForSubshell(state)
            : state;
          const isRedefined = (name: string): boolean => state.functions.has(name) || state.opaqueFunctions.has(name) || state.aliases.has(name) || state.opaqueAliases.has(name);
          if (idx > 0) {
            const printed = printedText(node.commands[idx - 1]!);
            const isOther = state.pathMutated || ['echo', 'printf', 'cat'].some(isRedefined);
            pipeState.stdinText = printed && isOther ? { ...printed, isAsWritten: false } : printed;
          }
          if (!node.commands.slice(idx + 1).every((next) => onlyShows(next, isRedefined))) pipeState.outputTaken = true;
          walkNode(sub, pipeState, depth, idx > 0 || pipedStdin);
          if (node.commands.length > 1) {
            mergeFilesystemWrites(state, pipeState);
          }
          if (node.commands.length > 1 && idx === node.commands.length - 1 && state.lastpipeEnabled) {
            if (pipeState.exitedEarly) state.exitedEarly = true;
            mergeConservativeBranchFlags(state, pipeState);
            if (didStateChange(state, pipeState)) {
              if (didFolderChange(state, pipeState)) markOpaqueControlFlow(state);
              state.mutations += Math.max(1, pipeState.mutations - state.mutations);
            }
          }
        }
        return;
      }
      case 'subshell': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
        // Bash arithmetic evaluation `(( cd = 1 ))`, `(( ++cd ))`, `(( (cd = 1) ))`, `(( cd = 1 | 2 ))`
        // parses as nested `subshell` (`( ( ... ) )`), yet mutates variables in the CURRENT shell!
        if (node.body.kind === 'subshell') {
          const arithWords: ShellWord[] = [];
          const arithAssigns: ShellWord[] = [];
          collectAllNodeWords(node.body.body, arithWords, arithAssigns);
          for (const a of arithAssigns) {
            applyEnvAssignments([a], state, depth);
            inspectArithmeticExpr(a.value, state, depth);
          }
          inspectArithmeticExpr(arithWords.map((w) => w.value).join(' '), state, depth);
          if (arithWords.some((w) => w.built) || arithAssigns.some((w) => w.built)) {
            markDynamicVarMutation(state);
            const arithRaw = [...arithAssigns, ...arithWords].map((w) => w.raw).join(' ');
            noteUnread(onlyWhenRun(firstChars(arithRaw, 80)));
          }
        }
        const subState = cloneForSubshell(state);
        walkNode(node.body, subState, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        mergeFilesystemWrites(state, subState);
        return;
      }
      case 'brace-group': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
        walkNode(node.body, state, depth + 1, pipedStdin || hasInputRedirect(node.redirects));
        return;
      }
      case 'compound': {
        inspectRedirectsForSubstitutions(node.redirects, state, depth);
        const compoundPiped = pipedStdin || hasInputRedirect(node.redirects);
        if (node.headerWords && node.headerWords.length > 0) {
          inspectWordsForSubstitutions(node.headerWords, state, depth);
          // For C-style `for (( i=0, CDPATH=1; ... ))`, scan arithmetic assignments across header clauses;
          // for `for`/`select <var> in ...`, record variable assignments & `CDPATH`/`HOME`/`PATH` mutations.
          if (node.keyword === 'for' || node.keyword === 'select') {
            if (node.arithmeticHeader) {
              inspectArithmeticExpr(node.headerWords.map((w) => w.value).join(' '), state, depth);
              if (node.headerWords.some((w) => w.built)) {
                markDynamicVarMutation(state);
                const headerRaw = node.headerWords.map((w) => w.raw).join(' ');
                noteUnread(onlyWhenRun(firstChars(headerRaw, 80), 'for'));
              }
            } else {
              const loopVar = node.headerWords[0]!;
              if (loopVar.built) {
                markDynamicVarMutation(state);
                noteUnread(onlyWhenRun(loopVar.value, node.keyword));
              } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(loopVar.value)) {
                allAssignments.push(`${loopVar.value}=`);
                state.opaqueVars.add(loopVar.value);
                // Preserve literal `in ...` items in `varValues` (bounded) so arithmetic evaluation of `loopVar`
                // both flags `opaqueVars` AND extracts any embedded command substitutions from loop items.
                const inIdx = node.headerWords.findIndex((hw, idx) => idx >= 1 && !hw.built && hw.value === 'in');
                if (inIdx >= 1 && inIdx + 1 < node.headerWords.length) {
                  const loopItemValues = node.headerWords.slice(inIdx + 1).map((hw) => hw.value).join('\n');
                  if (loopItemValues.length > 0) {
                    const prev = state.varValues.get(loopVar.value);
                    const combined = prev ? `${prev}\n${loopItemValues}` : loopItemValues;
                    if (state.varValues.size < MAX_TRACKED_VARS || state.varValues.has(loopVar.value)) {
                      state.varValues.set(loopVar.value, combined.slice(0, MAX_TRACKED_VAR_VALUE_CHARS));
                    } else {
                      state.varTrackingOverflowed = true;
                    }
                  }
                }
                if (state.allexport) {
                  state.exportedVars.add(loopVar.value);
                  state.envRevision += 1;
                }
                if (state.namerefs.has(loopVar.value)) {
                  if (inIdx >= 1) {
                    for (const hw of node.headerWords.slice(inIdx + 1)) {
                      scanArraySubscripts(hw.value, hw.raw, state, depth);
                    }
                  }
                  markDynamicVarMutation(state);
                  noteUnread(onlyWhenRun(loopVar.value, node.keyword));
                }
                if (state.integers.has(loopVar.value)) {
                  if (inIdx >= 1 && inIdx + 1 < node.headerWords.length) {
                    for (const hw of node.headerWords.slice(inIdx + 1)) {
                      inspectArithmeticExpr(hw.value, state, depth);
                      if (hw.built || hw.value.includes('$') || hw.value.includes('`') || hw.hasUnquotedGlob || hw.hasUnquotedBrace) {
                        markDynamicVarMutation(state);
                        noteUnread(onlyWhenRun(loopVar.value, node.keyword));
                      }
                    }
                  } else if (inIdx < 0) {
                    markDynamicVarMutation(state);
                    noteUnread(onlyWhenRun(loopVar.value, node.keyword));
                  }
                }
                if (loopVar.value === 'CDPATH') {
                  state.cdpathSet = true;
                  state.mutations += 1;
                } else if (loopVar.value === 'HOME') {
                  state.homeMutated = true;
                  state.mutations += 1;
                } else if (loopVar.value === 'DIRSTACK') {
                  markOpaqueControlFlow(state);
                  state.mutations += 1;
                } else if (loopVar.value === 'PATH') {
                  state.pathMutated = true;
                  state.mutations += 1;
                } else if (loopVar.value === 'BASH_ENV' || loopVar.value === 'ENV') {
                  if (inIdx >= 1 && inIdx + 1 < node.headerWords.length) {
                    for (const hw of node.headerWords.slice(inIdx + 1)) {
                      if (hw.value.length > 0 || hw.built) {
                        state.bashEnvWords.push(hw);
                      }
                    }
                  } else if (inIdx < 0) {
                    state.bashEnvWords.push({ raw: '"$@"', value: '', built: true, substitutions: [] });
                  }
                  state.mutations += 1;
                  state.envRevision += 1;
                } else if (loopVar.value === 'ZDOTDIR') {
                  if (inIdx >= 1 && inIdx + 1 < node.headerWords.length) {
                    for (const hw of node.headerWords.slice(inIdx + 1)) {
                      if (hw.value.length > 0 || hw.built) {
                        state.zdotdirWords.push(hw);
                      }
                    }
                  } else if (inIdx < 0) {
                    state.zdotdirWords.push({ raw: '"$@"', value: '', built: true, substitutions: [] });
                  }
                  state.mutations += 1;
                  state.envRevision += 1;
                } else if (loopVar.value === 'PS4') {
                  inspectPs4IfXtrace(state, depth);
                }
              }
              if (node.keyword === 'select') {
                allAssignments.push('REPLY=');
                state.varValues.delete('REPLY');
                state.opaqueVars.add('REPLY');
                if (state.allexport) {
                  state.exportedVars.add('REPLY');
                  state.envRevision += 1;
                }
                if (state.integers.has('REPLY') || state.namerefs.has('REPLY')) {
                  markDynamicVarMutation(state);
                  noteUnread(onlyWhenRun('REPLY', 'select'));
                }
              }
            }
          }
        }
        if (node.keyword === '[[') {
          recordWriteRedirects(node.redirects, state);
          const bracketWord: ShellWord = { raw: '[[', value: '[[', built: false, substitutions: [] };
          const headerWords = node.headerWords ?? [];
          // Bash `[[ ... ]]` evaluates operands as arithmetic / array subscripts under `-eq`/`-ne`/`-lt`/`-le`/`-gt`/`-ge`/`-v`/`-R`
          // (or when any operator is dynamically built), even when the operand was single-quoted (`[[ 'a[$(cmd)]' -eq 0 ]]`)!
          const ARITH_COND_OPS = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-v', '-R']);
          const COND_LOGIC_OPS = new Set(['&&', '||', '!', '(', ')']);
          const hasArithCondOp = headerWords.some((w) => ARITH_COND_OPS.has(w.value));
          if (headerWords.some((w) => w.value === '=~' || w.built)) {
            allAssignments.push('BASH_REMATCH=');
            state.varValues.delete('BASH_REMATCH');
            state.opaqueVars.add('BASH_REMATCH');
            if (state.allexport) {
              state.exportedVars.add('BASH_REMATCH');
            }
          }
          if (hasArithCondOp || headerWords.some((w) => w.built)) {
            for (const hw of headerWords) {
              if (!ARITH_COND_OPS.has(hw.value) && !COND_LOGIC_OPS.has(hw.value)) {
                inspectArithmeticExpr(hw.value, state, depth);
                if (hasArithCondOp && (hw.built || hw.value.includes('$') || hw.value.includes('`'))) {
                  markDynamicVarMutation(state);
                  noteUnread(onlyWhenRun(firstChars(hw.value, 80), '[['));
                }
              }
            }
          }
          const walkedProg: WalkedProgram = {
            program: '[[',
            rawProgram: '[[',
            programBuilt: false,
            args: headerWords.map((w) => w.value),
            words: [bracketWord, ...headerWords],
            redirects: node.redirects,
            cwd: state.cwd,
            commandText: ['[[', ...headerWords.map((w) => w.value), ']]'].join(' '),
            ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
          };
          programs.push(walkedProg);
          reconstructedCommands.push(walkedProg.commandText);
          visitor?.onProgram?.(walkedProg);
          return;
        }
        if (node.keyword === 'function') {
          // Record function definition on current `state` (so subshells / `sh -c` / untaken branches stay isolated!)
          // and walk body on a clone so uncalled bodies are still inspected.
          // Monotonic fail-closed rule: defining ANY cwd-builtin override (`cd`/`pushd`/`popd`/`dirs`/`unset`)
          // permanently marks `cwdBuiltinsOpaque = true` for the rest of this shell so no `unset`/`readonly`/arithmetic
          // trick can ever claim `cd` was cleanly restored.
          const fn: StoredFunction = { body: node.body, redirects: node.redirects };
          if (node.name) {
            state.functions.set(node.name, fn);
            state.functionAlternatives.delete(node.name);
            state.mutations += 1;
            bumpFnMutation(state, node.name);
            if (CWD_BUILTIN_FN_NAMES.has(node.name)) {
              state.cwdBuiltinsOpaque = true;
            }
          }
          const fnState = cloneForSubshell(state);
          const here = ctx.stretchOf(() => {
            emitRedirectOnlyProgram(node.redirects, fnState);
            const fnPiped = hasInputRedirect(node.redirects);
            for (const child of node.body) {
              walkNode(child, fnState, depth + 1, fnPiped);
            }
          });
          if (node.name) definitions.push({ name: node.name, fn, here });
          return;
        }
        // Conditional / looping compound commands (`if`/`while`/`until`/`for`/`case`):
        // emit compound-level redirections in the outer `state` before walking branches, then
        // walk each branch on a cloned state; if any branch mutates `cwd`/`dirStack`/`functions`, mark subsequent
        // branches and the parent `state` opaque so unexecuted branches cannot poison parent `cwd`.
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
        let anyMutated = false;
        let anyMoved = false;
        let cwdBuiltinsChanged = false;
        let anyExitedEarly = false;
        for (const child of node.body) {
          const branchState = cloneWalkState(state);
          if (anyMoved) markOpaqueControlFlow(branchState);
          walkNode(child, branchState, depth + 1, compoundPiped);
          if (branchState.exitedEarly) anyExitedEarly = true;
          mergeConservativeBranchFlags(state, branchState);
          if (didStateChange(state, branchState)) {
            anyMutated = true;
            anyMoved ||= didFolderChange(state, branchState);
            if (didCwdBuiltinFunctionChange(state, branchState)) {
              cwdBuiltinsChanged = true;
            }
          }
        }
        if (anyExitedEarly) {
          state.exitedEarly = true;
        }
        if (anyMutated) {
          // For loops (`for`/`select`/`while`/`until`), iteration 2+ runs the condition and earlier body
          // statements in the mutated directory from iteration 1: re-walk with `cwdOpaque = true`.
          if (node.keyword === 'for' || node.keyword === 'select' || node.keyword === 'while' || node.keyword === 'until') {
            // What iteration 1 left behind, such as a function, can lead to another folder only now. Then once more.
            for (let isUnread = true; isUnread;) {
              isUnread = false;
              for (const child of node.body) {
                const iterState = cloneWalkState(state);
                if (anyMoved) markOpaqueControlFlow(iterState);
                walkNode(child, iterState, depth + 1, compoundPiped);
                mergeFilesystemWrites(state, iterState);
                if (!anyMoved && didFolderChange(state, iterState)) anyMoved = isUnread = true;
              }
            }
          }
          if (anyMoved) markOpaqueControlFlow(state);
          state.mutations += 1;
          if (cwdBuiltinsChanged) state.cwdBuiltinsOpaque = true;
        }
        return;
      }
      case 'command': {
        walkSimpleCommand(node, state, depth, pipedStdin);
        return;
      }
    }
  };

  const inspectRawExpansionText = (rawText: string, state: WalkState, depth: number, heredocMode: boolean): void => {
    const normalized = heredocMode ? rawText.replace(/\\\r?\n/g, '') : rawText;
    // Track parameter-expansion default assignments (`${CDPATH:=/ws}`, `${CDPATH[a[0]]:=/ws}`, `${CDPATH[']']:=/ws}`,
    // `${HOME=/tmp}`, `${IFS=x}`, `${BASH_ENV:=./evil.sh}`), respecting quotes, escapes, and nested brackets.
    if (normalized.includes('${')) {
      const recordParamDefaultAssign = (varName: string, rhs: string, unclosed: boolean): void => {
        allAssignments.push(`${varName}=`);
        state.opaqueVars.add(varName);
        if (!unclosed && rhs.length > 0) {
          const rhsVal = parseShellWord(rhs).value;
          if (rhsVal.length > 0) {
            const prev = state.varValues.get(varName);
            const combined = prev ? `${prev}\n${rhsVal}` : rhsVal;
            if (state.varValues.size < MAX_TRACKED_VARS || state.varValues.has(varName)) {
              state.varValues.set(varName, combined.slice(0, MAX_TRACKED_VAR_VALUE_CHARS));
            } else {
              state.varTrackingOverflowed = true;
            }
          }
        }
        if (state.allexport) {
          state.exportedVars.add(varName);
          state.envRevision += 1;
        }
        if (state.namerefs.has(varName)) {
          if (!unclosed && rhs.length > 0) {
            scanArraySubscripts(parseShellWord(rhs).value, rhs, state, depth);
          }
          markDynamicVarMutation(state);
          noteUnread(onlyWhenRun(varName));
        }
        if (state.integers.has(varName)) {
          if (unclosed) {
            markDynamicVarMutation(state);
            noteUnread(isNotClosed(varName));
          } else {
            const rhsWord = parseShellWord(rhs);
            inspectArithmeticExpr(rhsWord.value, state, depth);
            if (rhsWord.built || rhsWord.value.includes('$') || rhsWord.value.includes('`')) {
              markDynamicVarMutation(state);
              noteUnread(onlyWhenRun(varName));
            }
          }
        }
        if (varName === 'CDPATH') {
          state.cdpathSet = true;
          state.mutations += 1;
        } else if (varName === 'HOME') {
          state.homeMutated = true;
          state.mutations += 1;
        } else if (varName === 'DIRSTACK') {
          markOpaqueControlFlow(state);
          state.mutations += 1;
        } else if (varName === 'PATH') {
          state.pathMutated = true;
          state.mutations += 1;
        } else if (varName === 'IFS') {
          state.mutations += 1;
        } else if (varName === 'BASH_ENV' || varName === 'ENV') {
          if (!unclosed) {
            const rhsWord = parseShellWord(rhs);
            if (rhs.length > 0 || rhsWord.built) {
              state.bashEnvWords.push(rhsWord);
              state.mutations += 1;
              state.envRevision += 1;
            }
          } else {
            state.bashEnvWords.push({
              raw: rhs,
              value: '',
              built: true,
              substitutions: [],
            });
            state.mutations += 1;
            state.envRevision += 1;
          }
        } else if (varName === 'ZDOTDIR') {
          if (!unclosed) {
            const rhsWord = parseShellWord(rhs);
            if (rhs.length > 0 || rhsWord.built) {
              state.zdotdirWords.push(rhsWord);
              state.mutations += 1;
              state.envRevision += 1;
            }
          } else {
            state.zdotdirWords.push({
              raw: rhs,
              value: '',
              built: true,
              substitutions: [],
            });
            state.mutations += 1;
            state.envRevision += 1;
          }
        } else if (varName === 'PS4') {
          inspectPs4IfXtrace(state, depth);
        }
      };
      const scanParamDefaultAssignments = (src: string, inDq: boolean, scanDepth: number): void => {
        if (scanDepth > 16 || !src.includes('${')) return;
        const inspectBody = (body: string, unclosed: boolean, dq: boolean): void => {
          let p = 0;
          if (p < body.length && /[A-Za-z_]/.test(body[p]!)) {
            const start = p;
            p += 1;
            while (p < body.length && /[A-Za-z0-9_]/.test(body[p]!)) p += 1;
            const varName = body.slice(start, p);
            if (body[p] === '[') {
              const subClose = findBalancedBracketSubscriptClose(body, p);
              p = subClose >= 0 ? subClose + 1 : body.length;
            }
            if (body[p] === '=' || (body[p] === ':' && body[p + 1] === '=')) {
              const rhsStart = body[p] === ':' ? p + 2 : p + 1;
              recordParamDefaultAssign(varName, body.slice(rhsStart), unclosed);
            }
          }
          if (p < body.length) {
            scanParamDefaultAssignments(body.slice(p), dq, scanDepth + 1);
          }
        };
        let i = 0;
        while (i < src.length) {
          if (!heredocMode) {
            const cont = lineContinuationLength(src, i);
            if (cont > 0) { i += cont; continue; }
          }
          const ch = src[i]!;
          if (ch === '\\' && i + 1 < src.length) {
            if (heredocMode) {
              const next = src[i + 1]!;
              if (next === '$' || next === '`' || next === '\\' || next === '\n') {
                i += 2;
                continue;
              }
              i += 1;
              continue;
            }
            i += 2;
            continue;
          }
          if (ch === '$') {
            const afterDollar = skipLineContinuations(src, i + 1);
            const nextCh = src[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (!heredocMode && !inDq && nextCh === "'") {
              const c = findAnsiCQuoteClose(src, afterDollar + 1);
              i = c >= 0 ? c + 1 : src.length;
              continue;
            }
            if (nextCh === '{') {
              const isNoFork = isNoForkCmdSubStart(src, afterDollar);
              const closeIdx = findParamExpansionClose(src, afterDollar, heredocMode || inDq);
              if (!isNoFork) {
                const body = closeIdx >= 0 ? src.slice(afterDollar + 1, closeIdx) : src.slice(afterDollar + 1);
                inspectBody(body, closeIdx < 0, heredocMode || inDq);
              }
              i = closeIdx >= 0 ? closeIdx + 1 : src.length;
              continue;
            }
          }
          if (!heredocMode && !inDq) {
            if (ch === "'") {
              const c = src.indexOf("'", i + 1);
              i = c >= 0 ? c + 1 : src.length;
              continue;
            }
            if (ch === '"') {
              i += 1;
              while (i < src.length && src[i] !== '"') {
                const dcont = lineContinuationLength(src, i);
                if (dcont > 0) { i += dcont; continue; }
                const dch = src[i]!;
                if (dch === '\\' && i + 1 < src.length) { i += 2; continue; }
                if (dch === '$') {
                  const afterDollar = skipLineContinuations(src, i + 1);
                  const nextCh = src[afterDollar];
                  if (nextCh === '$') { i = afterDollar + 1; continue; }
                  if (nextCh === '{') {
                    const isNoFork = isNoForkCmdSubStart(src, afterDollar);
                    const closeIdx = findParamExpansionClose(src, afterDollar, true);
                    if (!isNoFork) {
                      const body = closeIdx >= 0 ? src.slice(afterDollar + 1, closeIdx) : src.slice(afterDollar + 1);
                      inspectBody(body, closeIdx < 0, true);
                    }
                    i = closeIdx >= 0 ? closeIdx + 1 : src.length;
                    continue;
                  }
                }
                i += 1;
              }
              if (i < src.length) i += 1;
              continue;
            }
          }
          i += 1;
        }
      };
      scanParamDefaultAssignments(normalized, false, 0);
    }
    // Track arithmetic expansion assignments & variable indirection (`$(( x ))`, `${s:x}`, `${a[x]}`, nested `${y:-$(( x ))}`).
    if (normalized.includes('$((') || normalized.includes('${')) {
      for (const expr of extractArithmeticExprsFromWord(rawText, false, 0, heredocMode)) {
        inspectArithmeticExpr(expr, state, depth);
        if (expr.includes('$') || expr.includes('`')) {
          markDynamicVarMutation(state);
          noteUnread(onlyWhenRun(firstChars(expr.trim(), 80)));
        }
      }
    }
    // Indirect parameter expansion `${!x}` / `${!x:-default}` evaluates array subscripts in arithmetic context.
    if (normalized.includes('${!')) {
      for (const targetName of extractIndirectParamTargets(rawText, heredocMode)) {
        const isPlainIdent = /^[A-Za-z_][A-Za-z0-9_]*$/.test(targetName);
        const trackedVal = isPlainIdent ? state.varValues.get(targetName) : undefined;
        if (trackedVal !== undefined) {
          for (const line of trackedVal.split('\n')) {
            if (line.includes('[')) {
              scanArraySubscripts(line, line, state, depth);
            }
          }
        }
        if (
          !isPlainIdent
          || trackedVal === undefined
          || state.opaqueVars.has(targetName)
          || state.varTrackingOverflowed
          || state.namerefs.has(targetName)
        ) {
          markDynamicVarMutation(state);
          noteUnread(onlyWhenRun(`\${!${targetName}}`));
        }
      }
    }
    // Bash 4.4+ prompt transformation `${var@P}` evaluates `var` as PS1 (decoding octal escapes and executing `$(...)` / backticks).
    if (normalized.includes('@P')) {
      const decodePs1PromptEscapes = (rawPrompt: string): string => {
        let decoded = '';
        for (let pi = 0; pi < rawPrompt.length; pi += 1) {
          const ch = rawPrompt[pi]!;
          if (ch !== '\\' || pi + 1 >= rawPrompt.length) {
            decoded += ch;
            continue;
          }
          const next = rawPrompt[pi + 1]!;
          if (next >= '0' && next <= '7') {
            const oct = /^[0-7]{1,3}/.exec(rawPrompt.slice(pi + 1, pi + 4))?.[0] ?? next;
            const code = Number.parseInt(oct, 8) & 0xff;
            if (code > 0) decoded += String.fromCharCode(code);
            pi += oct.length;
          } else if (next === '\\') {
            decoded += '\\';
            pi += 1;
          } else if (next === 'a') {
            decoded += '\x07';
            pi += 1;
          } else if (next === 'e') {
            decoded += '\x1b';
            pi += 1;
          } else if (next === 'n') {
            decoded += '\n';
            pi += 1;
          } else if (next === 'r') {
            decoded += '\r';
            pi += 1;
          } else if (next === '[' || next === ']') {
            pi += 1;
          } else {
            decoded += `\\${next}`;
            pi += 1;
          }
        }
        return decoded;
      };
      const inspectPromptBodyValue = (promptBody: string): void => {
        const variants = new Set<string>([promptBody]);
        const decoded = decodePs1PromptEscapes(promptBody);
        if (decoded !== promptBody) variants.add(decoded);
        for (const variant of variants) {
          const promptSubs: string[] = [];
          const promptCurrentSubs: string[] = [];
          const overflow = { truncated: false };
          extractUnquotedHeredocSubstitutions(variant, promptSubs, overflow, promptCurrentSubs);
          if (overflow.truncated) {
            noteUnread(isTooMuch(firstChars(variant, 80)));
          }
          for (const csub of promptCurrentSubs) {
            walkText(csub, state, depth + 1);
          }
          for (const sub of promptSubs) {
            const subState = cloneForSubshell(state);
            walkText(sub, subState, depth + 1);
            mergeFilesystemWrites(state, subState);
          }
          for (const expr of extractArithmeticExprsFromWord(variant, false, 0, true)) {
            inspectArithmeticExpr(expr, state, depth);
          }
        }
      };
      for (const promptVar of extractPromptTransformVars(rawText, heredocMode)) {
        markDynamicVarMutation(state);
        noteUnread(onlyWhenRun(`\${${promptVar}@P}`));
        if (promptVar.startsWith('!')) {
          const indirectName = promptVar.slice(1);
          const refVal = /^[A-Za-z_][A-Za-z0-9_]*$/.test(indirectName) ? state.varValues.get(indirectName) : undefined;
          if (refVal !== undefined) {
            for (const refLine of refVal.split('\n')) {
              const trimmedRef = refLine.trim();
              if (trimmedRef.includes('[')) {
                scanArraySubscripts(trimmedRef, trimmedRef, state, depth);
              }
              const targetBase = stripArraySubscript(trimmedRef);
              if (targetBase) {
                const targetVal = state.varValues.get(targetBase);
                if (targetVal) inspectPromptBodyValue(targetVal);
              }
            }
          }
        } else {
          const trackedVal = state.varValues.get(promptVar);
          if (trackedVal) {
            inspectPromptBodyValue(trackedVal);
          }
        }
      }
    }
  };

  const inspectPs4IfXtrace = (state: WalkState, depth: number): void => {
    if (!state.xtraceEnabled || ctx.budgetExhausted) return;
    if (depth > maxDepth) {
      noteTooDeep(NESTED_TOO_DEEP);
      return;
    }
    const ps4Val = state.varValues.get('PS4');
    if (state.opaqueVars.has('PS4')) {
      markDynamicVarMutation(state);
      noteUnread(onlyWhenRun('PS4'));
    }
    if (!ps4Val) return;
    const ps4Subs: string[] = [];
    const ps4CurrentSubs: string[] = [];
    const overflow = { truncated: false };
    extractUnquotedHeredocSubstitutions(ps4Val, ps4Subs, overflow, ps4CurrentSubs);
    if (overflow.truncated) {
      noteUnread(isTooMuch('PS4'));
    }
    for (const csub of ps4CurrentSubs) {
      const prevXtrace: boolean = state.xtraceEnabled;
      state.xtraceEnabled = false;
      try {
        walkText(csub, state, depth + 1);
      } finally {
        state.xtraceEnabled = prevXtrace;
      }
    }
    for (const sub of ps4Subs) {
      const subState = cloneForSubshell(state);
      subState.xtraceEnabled = false;
      walkText(sub, subState, depth + 1);
      mergeFilesystemWrites(state, subState);
    }
    if (ps4Val.includes('$((') || ps4Val.includes('${')) {
      inspectRawExpansionText(ps4Val, state, depth + 1, true);
    }
  };

  const inspectWordsForSubstitutions = (words: readonly ShellWord[], state: WalkState, depth: number): void => {
    for (const w of words) {
      if (w.built) {
        inspectRawExpansionText(w.raw, state, depth, false);
      }
      if (w.heredocBodies && w.heredocBodies.length > 0) {
        for (const hdBody of w.heredocBodies) {
          inspectRawExpansionText(hdBody, state, depth, true);
        }
      }
      if (w.currentShellSubstitutions && w.currentShellSubstitutions.length > 0) {
        const before = state.outputTaken;
        state.outputTaken = true;
        for (const csub of w.currentShellSubstitutions) {
          walkText(csub, state, depth + 1);
        }
        state.outputTaken = before;
      }
      const isWriteProcSub = w.raw.startsWith('>(') || /\s>\(/.test(w.raw);
      for (const sub of w.substitutions) {
        const subState = cloneForSubshell(state);
        subState.outputTaken = true;
        walkText(sub, subState, depth + 1, isWriteProcSub);
        mergeFilesystemWrites(state, subState);
      }
    }
  };

  const inspectRedirectsForSubstitutions = (redirects: readonly ShellRedirect[], state: WalkState, depth: number): void => {
    for (const r of redirects) {
      // Bash named fd redirection `{var}>file` / `{arr[expr]}>file` assigns the allocated fd number to `var`
      // and evaluates `[expr]` in arithmetic context (executing embedded `$(...)`/backticks and indirections).
      const namedFd = extractNamedFdRedirectParts(r.operator);
      if (namedFd) {
        const fdVar = namedFd.varName;
        allAssignments.push(`${fdVar}=`);
        state.opaqueVars.add(fdVar);
        if (state.allexport) {
          state.exportedVars.add(fdVar);
          state.envRevision += 1;
        }
        if (fdVar === 'CDPATH') { state.cdpathSet = true; state.mutations += 1; }
        else if (fdVar === 'HOME') { state.homeMutated = true; state.mutations += 1; }
        else if (fdVar === 'DIRSTACK') { markOpaqueControlFlow(state); state.mutations += 1; }
        else if (fdVar === 'PATH') { state.pathMutated = true; state.mutations += 1; }
        else if (fdVar === 'IFS') { state.mutations += 1; }
        else if (fdVar === 'BASH_ENV' || fdVar === 'ENV') {
          state.bashEnvWords.push({ raw: r.operator, value: '', built: true, substitutions: [] });
          state.mutations += 1;
          state.envRevision += 1;
        } else if (fdVar === 'ZDOTDIR') {
          state.zdotdirWords.push({ raw: r.operator, value: '', built: true, substitutions: [] });
          state.mutations += 1;
          state.envRevision += 1;
        }
        if (state.namerefs.has(fdVar)) {
          markDynamicVarMutation(state);
          noteUnread(onlyWhenRun(fdVar));
        }
        if (namedFd.rawSubscript !== undefined) {
          const subWord = parseShellWord(namedFd.rawSubscript);
          const subs: string[] = [...subWord.substitutions];
          const currentSubs: string[] = [...(subWord.currentShellSubstitutions ?? [])];
          const overflow = { truncated: false };
          extractEmbeddedSubstitutions(subWord.value, subs, 0, false, overflow, currentSubs);
          if (overflow.truncated) {
            noteUnread(isTooMuch(firstChars(namedFd.rawSubscript, 80)));
          }
          for (const csub of currentSubs) {
            walkText(csub, state, depth + 1);
          }
          for (const sub of subs) {
            const subState = cloneForSubshell(state);
            walkText(sub, subState, depth + 1);
            mergeFilesystemWrites(state, subState);
          }
          inspectArithmeticExpr(subWord.value, state, depth);
          scanArraySubscripts(`${fdVar}[${subWord.value}]`, `${fdVar}[${namedFd.rawSubscript}]`, state, depth);
          if (subWord.built || subWord.value.includes('$') || subWord.value.includes('`')) {
            markDynamicVarMutation(state);
            noteUnread(onlyWhenRun(firstChars(r.operator, 80)));
          }
        }
      }
      inspectWordsForSubstitutions([r.target], state, depth);
    }
  };

  const walkProgramWords = (
    words: readonly ShellWord[],
    redirects: readonly ShellRedirect[],
    state: WalkState,
    depth: number,
    optionsWalk?: WalkProgramOptions,
  ): void => {
    if (words.length === 0) return;
    if (!consumeWalkStep()) return;
    if (depth > maxDepth) {
      noteTooDeep(NESTED_TOO_DEEP);
      return;
    }

    let effectiveWords = words;
    if (words.some((w) => w.hasUnquotedBrace)) {
      const expandedWords: ShellWord[] = [];
      for (const w of words) {
        if (!w.hasUnquotedBrace) {
          expandedWords.push(w);
          continue;
        }
        if (w.built) {
          noteUnread(onlyWhenRun(w.value));
        }
        const { values, isShortened, isUnclear } = braceValues(w.raw, { quoteAware: true, cwd: state.cwd, names: options.names });
        if (values.length === 1 && values[0] === w.raw) {
          expandedWords.push({ ...w, hasUnquotedBrace: false, ...(isUnclear ? { hasMoreWords: true } : {}) });
        } else {
          for (const rawCand of values) {
            if (rawCand.length === 0) continue;
            const parsed = parseShellWord(rawCand);
            expandedWords.push({ ...parsed, hasUnquotedBrace: false, fromBraceExpansion: true });
          }
        }
        const isTooMany = isUnclear || expandedWords.length > MAX_BRACE_EXPANDED_WORDS;
        if (isTooMany) noteUnread(tooManyValues(w.raw));
        else if (isShortened) visitor.onLeftOut(tooManyValues(w.raw));
        if (expandedWords.length > MAX_BRACE_EXPANDED_WORDS) break;
      }
      if (expandedWords.length > 0) {
        effectiveWords = expandedWords;
      }
    }

    const head = effectiveWords[0]!;
    if (
      !head.fromBraceExpansion
      && !(head.raw.startsWith("'") && head.raw.endsWith("'"))
      && !(head.raw.startsWith('"') && head.raw.endsWith('"'))
      && head.raw.includes('{')
      && head.raw.includes('}')
      && /\{[^}]*(?:,|\.\.)[^}]*\}/.test(head.raw)
    ) {
      noteUnread(onlyWhenRun(head.raw));
    }
    const rawProgram = head.value;
    const prog = basename(rawProgram).toLowerCase();
    const rest = effectiveWords.slice(1);
    const args = rest.map((w) => w.value);
    const commandText = effectiveWords.map((w) => w.value).join(' ');
    const bypassFunctions = optionsWalk?.bypassFunctions === true;

    // Check conditionally-defined/redefined functions BEFORE `definedFnBody` so a stale pre-branch
    // body cannot short-circuit opacity (`f() { :; }; if true; then f() { cd /var; }; fi; f`).
    const isOpaqueFn = !bypassFunctions && !head.built && state.opaqueFunctions.has(rawProgram);
    if (isOpaqueFn) state.mutations += 1;

    // Check defined shell functions FIRST (before builtin side-effect handlers like `unset`/`export`/`cd`)
    // so overriding `unset() { :; }` or `cd() { :; }` behaves identically to bash/POSIX shells!
    const definedFn = !bypassFunctions && !head.built ? state.functions.get(rawProgram) : undefined;
    const altFns = !bypassFunctions && !head.built ? state.functionAlternatives.get(rawProgram) : undefined;
    if (definedFn && !isOpaqueFn && !(altFns && altFns.length > 0)) {
      ctx.totalFunctionCalls += 1;
      if (ctx.totalFunctionCalls > limits.functionCalls) {
        ctx.budgetExhausted = true;
        noteTooDeep(DOES_TOO_MUCH);
        return;
      }
      const walkedFn: WalkedProgram = {
        program: prog,
        rawProgram,
        programBuilt: head.built,
        ...(head.fromBraceExpansion ? { programBraceExpanded: true } : {}),
        args,
        words: effectiveWords,
        redirects,
        cwd: state.cwd,
        commandText,
        ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
      };
      programs.push(walkedFn);
      reconstructedCommands.push(commandText);
      visitor?.onProgram?.(walkedFn);
      const prePrefixCdpath = state.cdpathSet;
      const prePrefixHome = state.homeMutated;
      const prePrefixPath = state.pathMutated;
      const prePrefixBashEnvLen = state.bashEnvWords.length;
      const prePrefixZdotdirLen = state.zdotdirWords.length;
      let prefixTouchedCdpath = false;
      let prefixTouchedHome = false;
      let prefixTouchedPath = false;
      let prefixAddedBashEnv = 0;
      let prefixAddedZdotdir = 0;
      const prefixAddedExports: string[] = [];
      const prefixPrevVarValues = new Map<string, string | undefined>();
      if (optionsWalk?.prefixAssignments?.length) {
        const probe = cloneWalkState(state);
        applyEnvAssignments(optionsWalk.prefixAssignments, probe, depth, true);
        prefixTouchedCdpath = probe.cdpathSet !== prePrefixCdpath;
        prefixTouchedHome = probe.homeMutated !== prePrefixHome;
        prefixTouchedPath = probe.pathMutated !== prePrefixPath;
        if (prefixTouchedCdpath) state.cdpathSet = probe.cdpathSet;
        if (prefixTouchedHome) state.homeMutated = probe.homeMutated;
        if (prefixTouchedPath) state.pathMutated = probe.pathMutated;
        if (probe.bashEnvWords.length > prePrefixBashEnvLen) {
          const added = probe.bashEnvWords.slice(prePrefixBashEnvLen);
          state.bashEnvWords.push(...added);
          prefixAddedBashEnv = added.length;
        }
        if (probe.zdotdirWords.length > prePrefixZdotdirLen) {
          const added = probe.zdotdirWords.slice(prePrefixZdotdirLen);
          state.zdotdirWords.push(...added);
          prefixAddedZdotdir = added.length;
        }
        for (const ev of probe.exportedVars) {
          if (!state.exportedVars.has(ev)) {
            prefixAddedExports.push(ev);
            state.exportedVars.add(ev);
          }
        }
        for (const [k, v] of probe.varValues) {
          if (state.varValues.get(k) !== v) {
            prefixPrevVarValues.set(k, state.varValues.get(k));
            state.varValues.set(k, v);
          }
        }
        for (const ov of probe.opaqueVars) state.opaqueVars.add(ov);
      }
      if (definedFn.redirects.length > 0) {
        inspectRedirectsForSubstitutions(definedFn.redirects, state, depth + 1);
        recordWriteRedirects(definedFn.redirects, state);
        emitRedirectOnlyProgram(definedFn.redirects, state);
      }
      const fnPipedStdin =
        optionsWalk?.pipedStdin === true
        || hasInputRedirect(redirects)
        || hasInputRedirect(definedFn.redirects);
      walkFunction(definedFn, rest, state, depth, fnPipedStdin);
      // Only roll back a prefix-scoped override if the prefix actually touched it
      // (never erase mutations made by the function body itself under an unrelated prefix like `FOO=1 f`!).
      if (prefixTouchedCdpath && !prePrefixCdpath) {
        state.cdpathSet = prePrefixCdpath;
      }
      if (prefixTouchedHome && !prePrefixHome) {
        state.homeMutated = prePrefixHome;
      }
      if (prefixTouchedPath && !prePrefixPath) {
        state.pathMutated = prePrefixPath;
      }
      if (prefixAddedBashEnv > 0 && state.bashEnvWords.length >= prePrefixBashEnvLen + prefixAddedBashEnv) {
        state.bashEnvWords.splice(prePrefixBashEnvLen, prefixAddedBashEnv);
      }
      if (prefixAddedZdotdir > 0 && state.zdotdirWords.length >= prePrefixZdotdirLen + prefixAddedZdotdir) {
        state.zdotdirWords.splice(prePrefixZdotdirLen, prefixAddedZdotdir);
      }
      for (const ev of prefixAddedExports) {
        state.exportedVars.delete(ev);
      }
      for (const [k, prevVal] of prefixPrevVarValues) {
        if (prevVal === undefined) state.varValues.delete(k);
        else state.varValues.set(k, prevVal);
      }
      return;
    }

    if (definedFn || (altFns && altFns.length > 0) || isOpaqueFn) {
      const candidateBodies: StoredFunction[] = [];
      if (definedFn) candidateBodies.push(definedFn);
      if (altFns) {
        for (const alt of altFns) {
          if (!candidateBodies.includes(alt)) candidateBodies.push(alt);
        }
      }
      if (candidateBodies.length === 0 || (altFns && altFns.length >= 8)) {
        // Not all it can stand for is known.
        state.varTrackingOverflowed = true;
        state.cwdBuiltinsOpaque = true;
        markOpaqueControlFlow(state);
        markDynamicVarMutation(state);
        noteUnread(doesOnlyWhenRun(rawProgram));
      }
      for (const fnDef of candidateBodies) {
        ctx.totalFunctionCalls += 1;
        if (ctx.totalFunctionCalls > limits.functionCalls) {
          ctx.budgetExhausted = true;
          noteTooDeep(DOES_TOO_MUCH);
          return;
        }
        const fnBranchState = cloneWalkState(state);
        if (optionsWalk?.prefixAssignments?.length) {
          applyEnvAssignments(optionsWalk.prefixAssignments, fnBranchState, depth, true);
        }
        if (fnDef.redirects.length > 0) {
          inspectRedirectsForSubstitutions(fnDef.redirects, fnBranchState, depth + 1);
          recordWriteRedirects(fnDef.redirects, fnBranchState);
          emitRedirectOnlyProgram(fnDef.redirects, fnBranchState);
        }
        const fnPipedStdin =
          optionsWalk?.pipedStdin === true
          || hasInputRedirect(redirects)
          || hasInputRedirect(fnDef.redirects);
        walkFunction(fnDef, rest, fnBranchState, depth, fnPipedStdin);
        mergeConservativeBranchFlags(state, fnBranchState);
        if (didStateChange(state, fnBranchState)) {
          if (didFolderChange(state, fnBranchState)) markOpaqueControlFlow(state);
          state.mutations += Math.max(1, fnBranchState.mutations - state.mutations);
          if (didCwdBuiltinFunctionChange(state, fnBranchState)) state.cwdBuiltinsOpaque = true;
        }
      }
      // Note: do NOT return early here when `isOpaqueFn` or `!definedFn`, because the conditional
      // definition may not have been taken (or `unset -f` may have run) and the external/builtin command may execute instead!
    }

    // POSIX special builtins (`:`, `export`, `readonly`, `set`, `unset`, etc.) persist prefix assignments
    // under POSIX mode (`set -o posix` / `bash --posix` / `/bin/sh`). Merge conservatively without clobbering
    // prior `varValues` so both POSIX and non-POSIX execution semantics are covered!
    if (optionsWalk?.prefixAssignments?.length && POSIX_SPECIAL_BUILTINS.has(rawProgram)) {
      const prefixClone = cloneWalkState(state);
      applyEnvAssignments(optionsWalk.prefixAssignments, prefixClone, depth, true);
      mergeConservativeBranchFlags(state, prefixClone);
      if (didStateChange(state, prefixClone)) {
        state.mutations += Math.max(1, prefixClone.mutations - state.mutations);
      }
    }

    // Bash `test -v 'a[expr]'` / `[ -v 'a[expr]' ]` (and `-R`) evaluate array subscripts in arithmetic context.
    if (prog === 'test' || rawProgram === '[') {
      const testWords = rawProgram === '[' && rest.length > 0 && rest[rest.length - 1]!.value === ']'
        ? rest.slice(0, -1)
        : rest;
      const TEST_VAR_OPS = new Set(['-v', '-R']);
      const TEST_LOGIC_OPS = new Set(['!', '-a', '-o', '(', ')']);
      const hasVarOp = testWords.some((w) => TEST_VAR_OPS.has(w.value));
      const hasBuiltFlag = testWords.some((w) => w.built);
      if (hasVarOp || hasBuiltFlag) {
        for (let ti = 0; ti < testWords.length; ti += 1) {
          const tw = testWords[ti]!;
          if (TEST_VAR_OPS.has(tw.value)) {
            const operand = testWords[ti + 1];
            if (operand) {
              scanArraySubscripts(operand.value, operand.raw, state, depth);
              if (operand.built || operand.value.includes('$') || operand.value.includes('`')) {
                // Also resolve tracked variable values referenced in `test -v "$x"` so `x='a[$(rm -rf /)]'` is walked directly!
                const refRe = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
                let rm: RegExpExecArray | null;
                while ((rm = refRe.exec(operand.value)) !== null) {
                  const refName = rm[1] ?? rm[2] ?? '';
                  const refVal = state.varValues.get(refName);
                  if (refVal) {
                    for (const line of refVal.split('\n')) {
                      if (line.includes('[')) scanArraySubscripts(line, line, state, depth);
                    }
                  }
                }
                markDynamicVarMutation(state);
                noteUnread(onlyWhenRun(firstChars(operand.value, 80), `${rawProgram} ${tw.value}`));
              }
            }
          } else if (hasBuiltFlag && !TEST_LOGIC_OPS.has(tw.value) && tw.value.includes('[')) {
            scanArraySubscripts(tw.value, tw.raw, state, depth);
          }
        }
      }
    }

    recordFileWritingProgram(prog, rest, state);


    const call: WalkProgramCallContext = {
      words: effectiveWords,
      redirects,
      state,
      depth,
      optionsWalk,
      head,
      rawProgram,
      prog,
      rest,
      args,
      commandText,
      bypassFunctions,
    };

    handleVarAndOptionBuiltins(ctx, call);
    handleDirectoryBuiltins(ctx, call);
    if (prog === 'shift') calledWith = calledWith.slice(Number(rest[0]?.value ?? 1));

    // Track `alias name='cmd...'` definitions and expand alias invocations
    if (prog === 'alias') {
      let afterOpts = false;
      for (const w of rest) {
        if (!afterOpts && w.value === '--') { afterOpts = true; continue; }
        if (!afterOpts && w.value === '-p') continue;
        if (w.built) {
          noteUnread(onlyWhenRun(w.value, 'alias'));
          state.mutations += 1;
        }
        const eq = w.value.indexOf('=');
        if (eq > 0) {
          const name = w.value.slice(0, eq).trim();
          const rawBody = w.value.slice(eq + 1);
          const trimmedBody = rawBody.trim();
          if (name && trimmedBody) {
            state.aliases.set(name, rawBody.trimStart());
            state.aliasAlternatives.delete(name);
            state.opaqueAliases.delete(name);
            state.mutations += 1;
            const own = cloneForSubshell(state);
            own.openAliases = [...state.openAliases, name];
            const here = ctx.stretchOf(() => { walkText(trimmedBody, own, depth + 1); });
            if (!here.hasReadScript) definitions.push({ name, fn: undefined, here });
          }
        }
      }
    } else if (!head.built && (state.aliases.has(rawProgram) || state.aliasAlternatives.has(rawProgram)) && !state.openAliases.includes(rawProgram)) {
      // Alias expansion depends on interactive/`expand_aliases` & line boundaries: walk on a clone so
      // commands inside the alias are inspected, and if it mutates cwd/state, mark parent opaque (NEVER reset `cwd`).
      // Preserve original raw word quoting (`w.raw`) so whitespace/quotes in arguments are never stripped on re-parse.
      const formatAliasArg = (w: ShellWord): string => {
        if (w.raw.length === 0) return "''";
        if (w.raw === '<xargs-stdin>') return "'<xargs-stdin>'";
        return w.raw;
      };
      const candidateBodies = new Set<string>();
      const primaryBody = state.aliases.get(rawProgram);
      if (primaryBody !== undefined) candidateBodies.add(primaryBody);
      for (const alt of state.aliasAlternatives.get(rawProgram) ?? []) {
        candidateBodies.add(alt);
      }
      const aliasPiped = optionsWalk?.pipedStdin === true || hasInputRedirect(redirects);
      for (const initialBody of candidateBodies) {
        const aliasState = cloneWalkState(state);
        const seenChain = new Set<string>([rawProgram]);
        const expandedParts: string[] = [initialBody.trimEnd()];
        let prevEndedWithSpace = /[ \t]$/.test(initialBody);
        let argIdx = 0;
        let chainSteps = 0;
        while (
          prevEndedWithSpace
          && argIdx < rest.length
          && chainSteps < 16
          && !rest[argIdx]!.built
          && state.aliases.has(rest[argIdx]!.value)
          && !seenChain.has(rest[argIdx]!.value)
        ) {
          const nextName = rest[argIdx]!.value;
          const nextBody = state.aliases.get(nextName)!;
          seenChain.add(nextName);
          expandedParts.push(nextBody.trimEnd());
          prevEndedWithSpace = /[ \t]$/.test(nextBody);
          argIdx += 1;
          chainSteps += 1;
        }
        for (let k = argIdx; k < rest.length; k += 1) {
          expandedParts.push(formatAliasArg(rest[k]!));
        }
        const expanded = expandedParts.filter((part) => part.length > 0).join(' ');
        aliasState.openAliases = [...state.openAliases, ...seenChain];
        walkText(expanded, aliasState, depth + 1, aliasPiped);
        if (aliasState.exitedEarly) state.exitedEarly = true;
        mergeConservativeBranchFlags(state, aliasState);
        if (didStateChange(state, aliasState)) {
          if (didFolderChange(state, aliasState)) markOpaqueControlFlow(state);
          state.mutations += Math.max(1, aliasState.mutations - state.mutations);
        }
      }
    }

    const walked: WalkedProgram = {
      program: prog,
      rawProgram,
      programBuilt: head.built,
      ...(head.fromBraceExpansion ? { programBraceExpanded: true } : {}),
      args,
      words: effectiveWords,
      redirects,
      cwd: state.cwd,
      commandText,
      ...(state.cwdOpaque ? { cwdOpaque: true } : {}),
      ...(optionsWalk?.pipedStdin || state.stdinRedirected ? { hasPipedStdin: true } : {}),
      ...(optionsWalk?.prefixAssignments?.length ? { assignments: optionsWalk.prefixAssignments.map((w) => w.value) } : {}),
    };
    programs.push(walked);
    reconstructedCommands.push(commandText);
    visitor?.onProgram?.(walked);

    // If the program word itself is built dynamically (e.g. `"$CMD"` or `/${X}/sh`) or globbed (`r?`, `/bin/r[m]`), ALWAYS mark unread BEFORE early returns!
    if (head.built) {
      noteUnread(onlyWhenRun(rawProgram));
      const meant = effectiveWords.flatMap(passedOn);
      if (/^(?:cd|pushd|popd)$/.test(meant[0]?.value ?? '')) walkProgramWords(meant, redirects, state, depth + 1, optionsWalk);
    } else if (head.hasUnquotedGlob) {
      noteUnread(onlyWhenRun(rawProgram));
    }

    // 1. `eval [--] <args...>`
    if (prog === 'eval') {
      // POSIX `eval` strips a leading `--` option terminator (`eval -- 'cmd'`).
      const evalWords = rest[0]?.value === '--' ? rest.slice(1) : rest;
      const joined = evalWords.map((w) => w.value).join(' ').trim();
      if (joined) {
        if (evalWords.some((w) => w.built)) {
          noteUnread(onlyWhenRun(joined, 'eval'));
        }
        const meant = evalWords.flatMap(passedOn).map((w) => w.value).join(' ');
        const text = /\b(?:cd|pushd|popd)\b/.test(meant) ? meant : joined;
        walkText(text, state, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
      } else if (optionsWalk?.pipedStdin || state.stdinRedirected || hasInputRedirect(redirects)) {
        noteUnread(runsFromElsewhere('eval'));
      }
      return;
    }

    // 2. `source <file>` / `. <file>` (runs in current shell -> propagates `cd`, prefix assignments, & piped/redirected stdin!)
    if (prog === 'source' || rawProgram === '.') {
      if (prog === 'source' && optionsWalk?.prefixAssignments?.length) {
        const prefixClone = cloneWalkState(state);
        applyEnvAssignments(optionsWalk.prefixAssignments, prefixClone, depth, true);
        mergeConservativeBranchFlags(state, prefixClone);
        if (didStateChange(state, prefixClone)) {
          state.mutations += Math.max(1, prefixClone.mutations - state.mutations);
        }
      }
      const target = rest[0]?.value === '--' ? rest[1] : rest[0];
      if (target) {
        if (state.pathMutated && !target.value.includes('/')) {
          noteUnread(foundElsewhere(target.value));
          markOpaqueControlFlow(state);
          state.mutations += 1;
        }
        inspectScriptFile(target, state, depth, true, optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects));
      }
      return;
    }

    // Modified `$PATH` fail-closed check BEFORE Steps 3-7 so early-return interpreters/wrappers (`PATH=sub find`,
    // `PATH=sub bash`, `env PATH=sub script`, `find -exec true`, `env PATH=sub true`) are all caught!
    if (!rawProgram.includes('/')) {
      const effectivePathMutated =
        state.pathMutated
        || Boolean(optionsWalk?.prefixAssignments?.some((a) => stripArraySubscript(a.value.slice(0, Math.max(0, a.value.indexOf('='))).replace(/\+$/, '')) === 'PATH'));
      if (effectivePathMutated && (optionsWalk?.externalExec || !SAFE_SHELL_BUILTINS_FOR_PATH.has(prog))) {
        noteUnread(foundElsewhere(rawProgram));
      }
    }


    // 3. Shell interpreters: `sh -c '...'`, `sh -c - '...'`, `bash -c + '...'`, `bash -s ...`, `bash --rcfile ... -c '...'`
    if (SHELL_INTERPRETERS.has(prog)) {
      handleShellInterpreter(ctx, call);
      return;
    }

    // 4. Busybox, bunx/bun, npx, find -exec, parallel
    if (handleBusyboxAndRunners(ctx, call)) {
      return;
    }

    // 7. Standard wrapper commands (`sudo`, `env`, `xargs`, `timeout`, `setsid`, `flock`, `watch`, `systemd-run`, etc.)
    const spec = Object.prototype.hasOwnProperty.call(WRAPPER_SPECS, prog) ? WRAPPER_SPECS[prog] : undefined;
    if (spec) {
      handleWrapperSpec(ctx, call, spec);
      return;
    }

    // 7b. Inline non-shell interpreter code & local interpreter script files
    handleInlineInterpreter(ctx, call);

    // 8. Direct local script execution (`./tidy.sh`, `./deploy`, `scripts/evil`, `../run`, `/path/to/script`, `~/bin/tool`)
    //    In POSIX shells, ANY program word containing `/` executes directly relative to `cwd` (bypassing `$PATH`).
    //    Apply the system-binary skip ONLY to explicit absolute paths after normalization (`/bin/../tmp/evil`
    //    cannot evade inspection, and `/usr/bin/$CMD` marks unread). Non-absolute paths always route through
    //    `inspectScriptFile` (which handles `opaque-tilde`, `cwdOpaque`, and ignores null-byte ELF/Mach-O binaries).
    if (rawProgram.includes('/')) {
      const scriptPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      if (head.built) {
        inspectScriptFile(head, state, depth, false, scriptPiped);
      } else if (isAbsolute(rawProgram)) {
        const normalizedProgram = resolve(rawProgram);
        if (!/^\/(?:usr\/|bin\/|sbin\/|opt\/|nix\/)/.test(normalizedProgram)) {
          inspectScriptFile(head, state, depth, false, scriptPiped);
        }
      } else {
        inspectScriptFile(head, state, depth, false, scriptPiped);
      }
    }
  };

  const walkSimpleCommand = (node: CommandNode, state: WalkState, depth: number, pipedStdin = false): void => {
    for (const a of node.assignments) {
      allAssignments.push(a.value);
      const eq = findAssignmentEquals(a.value);
      if (eq > 0) {
        const lhs = a.value.slice(0, eq);
        const varName = stripArraySubscript(lhs.replace(/\+$/, ''));
        const caseAttr = varName ? state.varCaseAttrs.get(varName) : undefined;
        if (caseAttr && varName) {
          const rhs = a.value.slice(eq + 1);
          if (a.built || rhs.includes('$') || rhs.includes('`')) {
            allAssignments.push(`${varName}=`);
          } else {
            for (const transformed of applyShellCaseAttr(rhs, caseAttr)) {
              if (transformed !== rhs) {
                allAssignments.push(`${lhs}=${transformed}`);
              }
            }
          }
        }
      }
    }
    inspectWordsForSubstitutions(node.assignments, state, depth);
    inspectWordsForSubstitutions(node.words, state, depth);
    inspectRedirectsForSubstitutions(node.redirects, state, depth);
    if (node.words.length > 0) {
      if (node.assignments.length > 0) {
        for (const a of node.assignments) {
          const eq = findAssignmentEquals(a.value);
          const rawEq = findAssignmentEquals(a.raw);
          const lhs = (eq >= 0 ? a.value.slice(0, eq) : a.value).replace(/\+$/, '');
          const rawLhs = (rawEq >= 0 ? a.raw.slice(0, rawEq) : a.raw).replace(/\+$/, '');
          scanArraySubscripts(lhs, rawLhs, state, depth);
          const rawRhs = rawEq >= 0 ? a.raw.slice(rawEq + 1) : (eq >= 0 ? a.value.slice(eq + 1) : '');
          if (rawRhs.trim().startsWith('(')) {
            for (const sub of extractCompoundArraySubscripts(rawRhs)) {
              inspectArithmeticExpr(sub, state, depth);
              if (sub.includes('$') || sub.includes('`')) {
                markDynamicVarMutation(state);
                noteUnread(onlyWhenRun(firstChars(a.value, 80)));
              }
            }
          }
          const varName = stripArraySubscript(lhs);
          if (eq > 0 && varName && state.namerefs.has(varName)) {
            scanArraySubscripts(a.value.slice(eq + 1), rawRhs, state, depth);
            markDynamicVarMutation(state);
            noteUnread(onlyWhenRun(varName));
          }
          if (eq > 0 && varName && state.integers.has(varName)) {
            const val = a.value.slice(eq + 1);
            inspectArithmeticExpr(val, state, depth);
            if (a.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || a.substitutions.length > 0)) {
              markDynamicVarMutation(state);
              noteUnread(onlyWhenRun(varName));
            }
          }
        }
      }
      recordWriteRedirects(node.redirects, state);
      const opts: {
        readonly prefixAssignments?: readonly ShellWord[] | undefined;
        readonly pipedStdin?: boolean | undefined;
      } = {
        ...(node.assignments.length > 0 ? { prefixAssignments: node.assignments } : {}),
        ...(pipedStdin ? { pipedStdin: true } : {}),
      };
      walkProgramWords(
        node.words,
        node.redirects,
        state,
        depth,
        Object.keys(opts).length > 0 ? opts : undefined,
      );
    } else {
      if (node.assignments.length > 0) {
        // Bare variable assignment (`CDPATH=/foo`, `HOME=/bar`) persists in the current shell.
        applyEnvAssignments(node.assignments, state, depth);
      }
      if (node.redirects.length > 0) {
        recordWriteRedirects(node.redirects, state);
        emitRedirectOnlyProgram(node.redirects, state);
      }
    }
  };

  const initialCwd = resolve(options.cwd);
  walkFromHere(
    command,
    {
      shell: undefined,
      cwd: initialCwd,
      logicalCwd: initialCwd,
      cwdOpaque: options.isFolderUnknown === true,
      dirStack: [],
      cdpathSet: Boolean(options.env?.['CDPATH']),
      homeMutated: false,
      cwdBuiltinsOpaque: false,
      exportedFunctions: false,
      exitedEarly: false,
      mutations: 0,
      moves: 0,
      envRevision: 0,
      cwdFnMutations: 0,
      fnMutationSeq: new SharedMap(),
      functions: new SharedMap(),
      functionAlternatives: new SharedMap(),
      opaqueFunctions: new SharedSet(),
      pendingConditionalFns: new SharedSet(),
      aliases: new SharedMap(),
      aliasAlternatives: new SharedMap(),
      opaqueAliases: new SharedSet(),
      openAliases: [],
      stdinRedirected: false,
      stdinText: undefined,
      outputTaken: false,
      lastpipeEnabled: false,
      pathMutated: false,
      bashEnvWords: [],
      zdotdirWords: [],
      xtraceEnabled: false,
      integers: new SharedSet(),
      namerefs: new SharedSet(),
      varCaseAttrs: new SharedMap(),
      varValues: new SharedMap(),
      opaqueVars: new SharedSet(),
      varTrackingOverflowed: false,
      exportedVars: new SharedSet(),
      allexport: false,
      writtenPaths: new WrittenPaths(),
      opaqueWrite: false,
    },
    0,
  );

  /** Walks each text that `trap … EXIT` sets with its shell as it is at its end. Only this list is told what it comes to. */
  const walkEndings = (): ReadonlyArray<Omit<CarriedOut, 'startsUnknown'> & { readonly here: Stretch }> | undefined => aside(() => {
    const found = [...endings].map(({ text, depth, shell, isFolderKnown, here }) => {
      const [from, fromCode] = [programs.length, codes.length];
      visitedScripts.clear();
      if (shell) (isFolderKnown ? walkFromHere : walkText)(text, cloneWalkState(shell.state), depth);
      return { here, programs: programs.slice(from), codes: codes.slice(fromCode) };
    });
    return ctx.tooDeep || ctx.isCutShort ? undefined : found;
  });

  /** Whether the body of a function runs nowhere but where a call was walked. */
  const isOnlyDefined = (): ((name: string) => boolean) => {
    const canRunUnseen = unreadReasons.length > 0 || programs.some(({ program, args }) => program === 'functions'
      || (!readScripts && (program === 'source' || program === '.'))
      || (program === 'set' && (args.length === 0 || args.some((arg) => /^-\w*a|^allexport$/.test(arg))))
      || (/^(?:export|declare|typeset|local|readonly)$/.test(program) && args.some((arg) => /^-\w*[fF]/.test(arg))));
    if (canRunUnseen) return () => false;
    // `complete -F name`, `PROMPT_COMMAND=name`: what is given its name can call it, but not what prints it or was walked itself.
    const namesIn = (text: string): readonly string[] => text.match(/[^\s'"`$;|&()<>={}]+/g) ?? [];
    const named = new Set([
      ...programs.flatMap(({ program, args }) => (/^(?:echo|printf|trap|eval)$/.test(program) ? []
        : /^(?:bind|complete|compgen|sched)$/.test(program) ? args.flatMap(namesIn) : args)),
      ...allAssignments.flatMap(namesIn),
    ]);
    return (name) => !named.has(name) && !CALLED_BY_SHELL_RE.test(name);
  };

  const whatRuns = (): CarriedOut => {
    const all = { programs, codes, startsUnknown };
    if (ctx.tooDeep || ctx.isCutShort || (definitions.length === 0 && endings.length === 0)) return all;
    const isOnly = definitions.length > 0 ? isOnlyDefined() : undefined;
    const atEnd = endings.length > 0 ? walkEndings() : [];
    const bodies = definitions.flatMap(({ name, fn, here }) => (isOnly?.(name) && !(here.hasReadScript && fn && called.has(fn)) ? [here] : []));
    const leftOut = new Set([...bodies, ...(atEnd ?? []).flatMap(({ here }) => (here.hasReadScript ? [] : [here]))]
      .flatMap(({ from, to }) => programs.slice(from, to)));
    // What a function sets that is only defined isn't set.
    const atEndOfRun = (atEnd ?? []).filter(({ here }) => !bodies.some((body) => isWithin(body, here.from)));
    return {
      programs: [...programs.filter((prog) => !leftOut.has(prog)), ...atEndOfRun.flatMap((end) => end.programs)],
      codes: [...codes.filter(({ by }) => !by || !leftOut.has(by)), ...atEndOfRun.flatMap((end) => end.codes)],
      startsUnknown,
    };
  };
  const carriedOut = whatRuns();

  return {
    told,
    isAboutScripts: ctx.isAboutScripts,
    usesFolders,
    summary: {
      programs,
      unreadReasons,
      tooDeep: ctx.tooDeep,
      isCutShort: ctx.isCutShort || ctx.tooDeep,
      scriptTooLarge: ctx.scriptTooLarge,
      reconstructedCommands: [...new Set(reconstructedCommands)],
      assignments: [...new Set(allAssignments)],
      binaryExecutables,
      carriedOut,
    },
  };
}
