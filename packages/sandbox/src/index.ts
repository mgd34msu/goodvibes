export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  assertSafePublicHttpsUrl,
  assertSafePublicHttpsUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  BlockedAddressError,
  CloudAddressError,
  isAtHome,
  isCloudMetadataHost,
  isRestrictedHost,
  jsonOfAnswer,
  jsonOfNeededAnswer,
  NoAnswerError,
  onlyToTheInternet,
  ONLY_TO_SAVE,
  openlyOnInternet,
  openSafePublic,
  pinnedHttpRequest,
  pinnedHttpRequestAnyAddress,
  pinnedHttpsFetch,
  boundedPieces,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  readBoundedTextStream,
  readBoundedTextStrict,
  readNeededJson,
  RedirectLoopError,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  TooLargeError,
  UnreadableAnswerError,
  wasConnectionLost,
  wasNeverSent,
  type DnsLookupFn,
  type PinnedHttpsFetchImpl,
  type PinnedHttpsFetchOptions,
  type ResolvedDestination,
} from './ssrf.ts';
export {
  chmodPrivateFile,
  ensurePrivateDir,
  readFileNoFollowSync,
  readTextFileNoFollowSync,
  removeTree,
  removeTreeSync,
  syncDirectoryBestEffort,
  verifyHomeCustody,
  writeFileAside,
  writeFileAtomic,
} from './fs-safety.ts';
export { carryOver, carryWhole } from './file-metadata-copy.ts';
export { fileAsItWas } from './consistent-file-read.ts';
export {
  openFolder, openInPlace, openOrMakeFolder, putWholeIn, removeInPlace, thoseInPlace, TO_READ, writeAllSync, writeWholeIn, type EntryName, type HeldFolder,
} from './folder-handle.ts';
export { filesBelow, type FileBelow } from './walk-files.ts';
export { finishChanges, notesOnChanges, saveIn, textOnChange, whenWhole, type UnfinishedChange } from './hard-link-writes.ts';
export { hasSeveralNames, otherNamesIn, otherNamesOf } from './hard-links.ts';
export { hasUnfinishedName, isLeftBehind, isMakerRunning, removeIfUnfinished, removeUnfinishedFiles, unfinishedName } from './partial-files.ts';
export { WrittenFolders } from './write-journal.ts';
export { freeMemory, hasRoomForText, LONGEST_TEXT, roomForGrowing } from './free-memory.ts';
export { fetchPublicFile, piecesOfBody } from './public-file-fetch.ts';
export { lookUpName, untilNameIsKnown } from './dns-lookup.ts';
export { ANY_ADDRESS, isForOthers, networkHosts } from './network-hosts.ts';
export { askerAt, reasonGiven, serviceRefusal, waitSaid } from './service-refusal.ts';
export { endThread, keepGoingFor, startThread } from './thread-lifecycle.ts';
export { joinText } from './string-join-thread.ts';
export { KeptThread } from './persistent-thread.ts';
export { endAsInterrupted, endProgram, endSignals, endWithout } from './program-end.ts';
export { terminalLine, type TerminalLine } from './terminal-line-mode.ts';
export { bytesMoved, Progress, STUCK_AFTER_MS, Unanswered, waitsForDisk } from './stall-detection.ts';
export { canCloneIn, cloneFile } from './clone-file.ts';
export { exchangePaths } from './atomic-path-swap.ts';
export { writeOut } from './sync-file-range.ts';
export { syncTree } from './sync-tree.ts';
export { canBeStoredLater, freeSpaceIn, freeText, isDiskFull, isStorageError, liesInMemory, openUnseen, roomAndWhy, sizeText, waitsForRoom, whyDiskFull, whyNoRoom, withReason } from './free-space.ts';
export { runStatements } from './sql-statements.ts';
export {
  fillMessageIndex,
  giveMessageIndexUp,
  isMessageIndexWhole,
  keepMessageIndex,
  leaveOutOfIndex,
  leftOutOfIndex,
  NO_CHAT,
  renewMessageIndex,
  takeIntoIndex,
  UNINDEXED_ROWS,
} from './message-search-index.ts';
export {
  commitHomeReplacement,
  dropHomeReplacement,
  finishHomeReplacement,
  HOME_REPLACEMENT_NAMES,
  isHomeReplacementReady,
  prepareHomeReplacement,
} from './home-replacement.ts';
export {
  DEFAULT_LOCAL_OPENAI_RUNTIMES,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
  type CustomLocalEndpointInput,
  type DiscoveredLocalRuntime,
  type DiscoverOpenAiModelsOptions,
  type LocalRuntimeDescriptor,
} from './local-discovery.ts';
export {
  compileSafeRegex,
  SafeRegex,
  safeRegexOrWhy,
  type SafeRegexOptions,
} from './safe-regex.ts';
export { beforeIn, PatternScan } from './pattern-scan.ts';
export { compileSearchPattern, isInSet, type NeededText, type PatternStep, type SearchPattern } from './search-pattern.ts';
export {
  bundledPublicSuffixRules,
  isPublicSuffix,
  registrableDomain,
  sameRegistrableDomain,
  type BundledPublicSuffixRules,
  type BundledPublicSuffixSnapshot,
} from './public-suffix.ts';

export {
  assertNotGoodVibesProductHome,
  assertSafeNewWorkspaceDir,
  assertSafeWorkspaceDir,
  assertWithinAnyWorkspace,
  assertWithinOwnFolder,
  assertWithinWorkspace,
  ensurePrivateSafeTmpCwd,
  foldCase,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  HARNESS_PROFILES,
  harnessProfileOf,
  inPlainLetters,
  isCaseInsensitivePlatform,
  isGoodVibesDatabaseFile,
  isInHarnessProfile,
  isInOneOf,
  isPathAtOrInside,
  isPathEqual,
  escapesRelative,
  assistantFolder,
  isV4GoodVibesWorktreePath,
  isWindowsStylePath,
  leadsElsewhere,
  listGoodVibesProductHomes,
  listV4GoodVibesWorktreeRoots,
  matchesForbiddenSystemPath,
  OutsideWorkspaceError,
  realPath,
  resolvePathThroughSymlinks,
  startIn,
  tooManyLinks,
  watchFolder,
  withSlashes,
} from './paths.ts';
export { asTyped, stopCommand } from './stop-command.ts';
export {
  assertLeadsWhereAdded,
  canCommandsWriteTo,
  placesClosedToCommands,
  projectPlacesNow,
  takeProjectPlaces,
  useProjectPlaces,
  whyNotThere,
  type PlacesNow,
  type ProjectPlaces,
} from './project-path-guard.ts';
export { START_FILES, START_FOLDERS } from './autorun-paths.ts';
export {
  buildSanitizedEnv,
  DANGEROUS_INJECTION_ENV_KEYS,
  sshAgentFor,
  stripDynamicLinkerEnv,
} from './env.ts';
export {
  ContainmentUnavailableError,
  detectBubblewrapNetworkIsolation,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  detectSeatbeltPath,
  hasNetworkIsolationBackend,
  hasOsContainmentBackend,
  type ContainmentCapabilities,
  type ContainmentResourceLimits,
  type LandlockBackendInfo,
  type SandboxBackend,
} from './backends.ts';
export {
  hasActiveResourceLimits,
  normalizeContainmentResourceLimits,
  type NormalizedContainmentResourceLimits,
} from './resource-limits.ts';
export {
  buildSystemdRunScopeArgv,
  detectLinuxCgroupAvailability,
  formatSystemdCpuQuota,
  wrapWithLinuxCgroup,
  type DetectLinuxCgroupOptions,
  type LinuxCgroupCapability,
  type LinuxCgroupWrapResult,
  type WrapWithLinuxCgroupOptions,
} from './linux-cgroup.ts';
export { discardFolder, removeOldSessionFolders, removeSessionFolder, sessionFolder, shareSessionFolder, temporaryFolderOf, temporaryPath } from './session-folder.ts';
export {
  resolveShellCommandArgv,
  type ResolveShellCommandOptions,
} from './shell.ts';
export {
  DARWIN_SOCKET_FDINFO_SIZE,
  DARWIN_SOI_FAMILY_OFFSET,
  DARWIN_SOI_KIND_OFFSET,
  DARWIN_TCP_FADDR_OFFSET,
  DARWIN_TCP_FPORT_OFFSET,
  DARWIN_TCP_LADDR_OFFSET,
  DARWIN_TCP_LPORT_OFFSET,
  DARWIN_TCP_STATE_OFFSET,
  DARWIN_TCP_VFLAG_OFFSET,
  normalizeLoopbackAddress,
  ownLoopbackPeerSockets,
  parseDarwinSocketFdInfo,
  type DarwinLoopbackSocketProbe,
  type LoopbackPeerOwnerOptions,
  type LoopbackTcpSocketRecord,
} from './loopback-peer.ts';
export { markWhatIsStarted } from './socket-owner.ts';
export { shortenCrashFile } from './crash-log-trim.ts';
export { getReadyToFindHolders, isUsersConnection } from './socket-owner-thread.ts';
export { buildSeatbeltProfile } from './seatbelt.ts';
export { buildLandlockWrappedCommand } from './landlock.ts';
export { carryOverNewFiles, newFolderBehindLink, StandInFolders } from './new-file-staging.ts';
export { wrapContainedCommand, type WrappedCommand } from './wrap.ts';
export { isGitDir } from './git-dir.ts';
export { folderOfGitFolder, gitFoldersToShow, isGitFolderOf, isOwnWorktreeSetting, isTrustedFolder, setTrustedFolderCheck } from './worktree-git.ts';
export { canLeaveOutFiles, makeCommonFolder, planGitFilters, runGitAlsoOutsideSparse, usesFilters, type ForLfs, type GitFilterInput, type GitFilterPlan } from './git-filters.ts';
export {
  CommitHookRun, endGit, findCommitHooks, hookLabel, HooksUnderWay, type CommitHook, type CommitHookEnd, type CommitHookProgram, type CommitHooks,
} from './git-hooks.ts';
export { JOINING } from './git-merges.ts';
export { boxGit, canGitWriteInSandbox, hasGitBox, type BoxedGit, type ForGit, type GitReach } from './git-sandbox.ts';
export { ownTransfers } from './git-lfs.ts';
export { betweenFolders, thatStays } from './git-relay.ts';
export { LEAVING_BUN_ARGS, OWN_BUN_ARGS } from './bun-runtime.ts';
export { inDataFolder, isInWorkFolder, isOwnPlace, makeWorkFolder, PrivateFolder } from './private-folder.ts';
export { isMacKeychainUnlocked } from './mac-keychain.ts';
export { findTailscale, TAILSCALE_ENV, TAILSCALE_IN_MAC_APP } from './tailscale-program.ts';
export { inSessionOnMac, programOnMac } from './mac-processes.ts';
export { isProcessRunning, lockHolder, processName } from './process-start.ts';
export { everyGitSetting, forgetGitSettings, gitIgnoreFolder, gitSettings, inBytes, isSystemGitSettingsBroken, isWithoutSystemGitSettings, keepGitSettings, lineFor, withoutHook, withoutPersonalHooks, type GitSettings } from './git-identity.ts';
export { inOneLine, noSignIn, ONLY_WHERE_TRUSTED, refusedSignIn, type AsPerson } from './git-host-run.ts';
export { personIn } from './git-remote-config.ts';
export { readServerAddress } from './git-remotes.ts';
export { placeOfSshRemote, whatHelpsSsh, type SshPlace } from './git-ssh.ts';
export { openGitServers, type GitServers, type GitServersFor } from './git-servers.ts';
export { NOT_STORED, UNFINISHED_CONTENTS, type ContentsSource } from './git-partial-clone-fetch.ts';
export type { SignInSource } from './git-sign-in.ts';
export { MAX_LIST_CURSOR_CHARS, MAX_LIST_PAGE_BYTES, nextPageQuery, pageQuery, queryOfLink } from './paged-list.ts';
export { asItCounts, meaningOfFailedJob, type FailedJobMeans, type RunOfCheck, type RunOfJob } from './workflow-jobs.ts';
export { changedInSteps, doAtOnce, doInSteps, Pace, rest, sortedInSteps, STEP_MS, textPieces, type LongStep, type Steps } from './cooperative-scheduling.ts';
export { isLongJson, JSON_AT_ONCE_CHARS, JsonInOrder, parseLongJson, readJsonBytes, readJsonLine, readRestOfJson } from './large-json.ts';
export { makePausable, unsentTo } from './connection-checks.ts';
export { afterAwake, awakeTime, computingTime } from './thread-cpu-time.ts';
export { OUT_OF_MEMORY, startExpendable, watchMemory } from './memory-shortage.ts';
export { memoryBelow } from './memory-use.ts';
export { proxyTo, requestHeld, type HeldRequestInit } from './pinned-http-request.ts';
export { answerConnection, headerOf, type AskedRequest, type HeaderLines, type OwnAnswer, type PassedOn } from './http-passthrough.ts';
export { pinnedHttp2Request } from './http2-request.ts';
export { isRefused, removeIfPossible } from './file-permission-repair.ts';
export { requestUntilSilent, SILENCE_MS } from './idle-timeout-request.ts';
export { mayHaveArrived, requestFromService, requestsToOther, whyServiceFailed } from './service-request.ts';
export {
  hasRoom,
  IncomingMessage,
  KeptInMemory,
  noRoomText,
  readFittingJson,
  readFittingText,
  SseFrameParser,
  type ParsedSseEvent,
  type RoomFor,
  type TooLargeMessage,
} from './message-framing.ts';
export { amountText, JoinedOutput, LongOutput, newLinesIn, shownOutput, shownParts, startSizeOf, wholeCharacters, type OutputParts, type OutputPlace, type WholeOutput } from './large-output.ts';
export { readOn, type RestOfStream } from './background-output-reader.ts';
export { startWithOutputs, type OutputEnd, type WithOutputs } from './output-pipes.ts';
export { LONGEST_ARGUMENT_BYTES, overSsh } from './large-command-file.ts';
export { listenForPushes } from './git-pushes.ts';
export type { GitPush } from './git-reports.ts';
export { endCommand } from './command-termination.ts';
export { finishingProcesses, letCommandsFinish, letFinish } from './graceful-shutdown.ts';
export { takeOver, UNIT_GROUPS, withoutService } from './systemd-scope.ts';
export { hangUp } from './terminal-hangup.ts';
export { carriedWith, hasFinished, markForCommand, signalCommand, startMarked, type ProgramMark } from './process-ownership.ts';
export { forgetOpenFile } from './mac-process-marker.ts';
export {
  canReadProcesses, hasVariable, isInUnit, listensOnPort, lookAt, mayEnd, numbersBelow, processorTime, readProcesses, readUntold, readWithHolders, saysItHelps,
  signalProcesses, stillRunning, withChildren, type SeenProcess,
} from './processes.ts';
export {
  afterAskingGit,
  askGitBeforehand,
  inputOf,
  keepLauncher,
  launchDetachedCommand,
  readPieces,
  readStreamBounded,
  removeTemporary,
  detectWhatConfines,
  isSandboxBeingTried,
  runContained,
  runInteractiveTtyCommand,
  spawnContainedProcess,
  stopChildGracefully,
  unrefTimer,
  untilSandboxIsKnown,
  type ContainedProcessHandle,
  type ContainedProcessOptions,
  type ContainedRunOptions,
  type ContainedRunResult,
  type SpawnSandboxPolicy,
  type StopChildOptions,
} from './spawn.ts';
export { NEXT_TRY_MS, regularJob, RepeatedTrouble, StoreWhenPossible } from './regular-jobs.ts';
export { byProgram, endToldPrograms, programName, waitingFor, type SayWaiting } from './shutdown-wait.ts';
export { withinLimit } from './abortable-wait.ts';
export {
  createContainedKeychainRunner,
  KEYCHAIN_ALLOWED_EXECUTABLES,
  type ContainedKeychainCommandOptions,
  type ContainedKeychainCommandResult,
  type ContainedKeychainCommandRunner,
  type CreateContainedKeychainRunnerOptions,
} from './keychain.ts';
