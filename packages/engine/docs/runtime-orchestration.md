# Runtime orchestration

GoodVibes runtime orchestration is the daemon-side loop that turns user input
into provider calls, tool execution, agent work, contract events, and persisted
session state.

Public API surfaces:

- `@goodvibes/engine/platform/platform/core`
- `@goodvibes/engine/platform/platform/runtime`
- `@goodvibes/engine/platform/platform/orchestration`

> See [Public surface reference](./public-surface.md) for stability status and the full list of exported platform subpaths.

## Turn loop

The core orchestrator owns normal chat/task turns. It resolves the active
provider/model, checks context limits, builds prompt context, streams provider
deltas, executes requested tools, reconciles unresolved tool calls, records
usage, emits runtime events, and performs post-turn context maintenance.

All platform-owned turn paths append a small harness-awareness instruction to the
system prompt. The instruction tells the model to use `goodvibes_context`
before answering questions about GoodVibes settings, configured integrations,
host capabilities, surfaces, provider/model state, or available tools. It also
tells the model not to start agent work for ordinary questions, environment
inspection, or direct research that can be answered in the current turn with
tools.

The TUI delivers composer messages and `goodvibes --prompt` directly to the
selected conversation model. Jev does not approve or divert those inputs into
contract work. Work asked for explicitly (New work in the Work place, or
`/work request <goal>` typed in full) uses the daemon's source-bearing native intake/submission routes, with retained
identity and recovery. See the [TUI input and work controls](../../../products/tui/README.md#conversation-input).

Embedders can still compose legacy `createContractIntake` routing. Its
request-route and owner-reply behavior is a compatibility path, and native-mode
runners reject that source-less intake. The contract lifecycle descriptions
below include those legacy APIs and statuses; current consumers follow the
autonomous decision contract.

Important pieces:

- `ConversationManager` stores the conversation messages for a session.
- `runTurn()` (`core/turn-loop.ts`) is the one turn loop. The main session
  (`executeOrchestratorTurnLoop()`), every worker agent and contract unit, and
  the companion chat run their turns through it, each with a policy: who the
  answer is for, where its text goes (a worker's drafts stay private), the turn
  budget (`agents.maxTurns` for a worker) and whether delegated work is
  awaited. Its rules hold for every caller. A request whose failure is
  retryable by its own status, code or Retry-After is retried after 5, 10, 20,
  40 and 60 seconds; a server asking for more than five minutes, or a spent
  account, is reported instead; so is a failure after text was already shown.
  The loop is the only layer that retries a turn's request: the provider is
  asked not to retry it again. Interim text is read beside its tool calls,
  never ahead of them. Five consecutive rounds in which every call failed
  warn the model; ten end the turn after one closing reply without tools, and
  so do eight runs of the same call with the same arguments and result. A
  spent turn budget ends the turn the same way.
- `executeToolCalls()` routes tool calls through the registered tool runtime.
- A worker agent runs the consecutive tool calls of one assistant turn whose
  definitions declare `concurrency: 'parallel'` together, at most four at a
  time. Any other call is a barrier: everything before it finishes, it runs
  alone, then the rest continue. Results reach the model in the order the calls
  were made, whichever finished first. Permission asks for the calls of a turn
  are made one at a time. On cancellation every in-flight call is aborted and
  every unfinished call gets one "Tool invocation cancelled" result.
  A tool that reports progress while it works (`exec` as output arrives) counts
  as its agent heard from, so a step's row in Work does not read a long printing
  command as quiet; reports are published at most every five seconds. Nothing
  stops a quiet agent: a step ends when its turn ends, its process exits, its
  connection closes, the provider answers an error, or the owner or a decision
  stops it. Each
  turn's `llm_response` record in the agent session log carries the turn's
  cache-read and cache-write tokens (`null` when the provider reported none), and
  what stays the same from turn to turn (the system prompt, the owner block, the
  permission-mode line, the runtime-awareness instruction) comes before what
  changes per turn, so a caching provider keeps reusing the start of the prompt.
- Every turn path names the permission mode in one line of the system prompt
  (what it lets through, what asks, what is refused), for every mode, so the
  model knows before it calls a tool.
- The compactions that only drop messages (the small-window and micro
  compactions) say so: "N earlier messages were dropped, not summarised", and
  that tool results are gone and files must be re-read.
- The orchestrator keeps one turn phase (`idle`, `indicating`, `admitting`,
  `thinking`, `streaming`, `compacting`, `settling`, and the two cancelled
  states that still hold an open stream or compaction). `isThinking`,
  `isTurnInFlight`, `isTurnActive` and the stream and compaction questions are all
  derived from it, and a turn's end resets it in one assignment, so no flag can be
  left set after a turn. A throw while a turn starts releases the turn's
  reservation instead of leaving the orchestrator occupied.
- `checkContextWindowPreflight()` protects turns that exceed model limits.
- `OrchestratorFollowUpRuntime` routes follow-up messages back into active
  sessions. A follow-up that cannot be delivered is retried up to five times in
  all, with a delay that starts at 250 ms, doubles per failed attempt and is
  capped at 30 seconds. After the last attempt it is dropped and the user is
  told.
- `ExecutionPlanManager` tracks structured plans with `pending`, `in_progress`,
  `complete`, `failed`, and `skipped` statuses.

## Completion verification

The main conversation's answer is never held for a check: it stands as soon as
it ends, and a plain answer to a plain question costs no decision-model
request. The one case a check guards is an answer that claims delegated work
finished when it did not. So only a turn that waited for delegated work (agents
or a contract) and handed the model their results gets one reading after its
answer is committed: the completion battery's `unsupported` question over this
turn's messages and the delegates' final states
(`answerClaimsUndoneDelegatedWork` in `core/response-completion.ts`). It has no
clock of its own and ends when the decision model answers or fails. When it
answers yes, the person gets one line, `[Check] The answer above says work was
done that its agents or contract did not do or did not finish; F2 shows what
each one did.`; when it answers no, is unsure, fails, or no decision model is
in use, nothing is said.

`ResponseCompletionGuard` still checks a worker agent's answer for whoever
delegated it (`agents/orchestrator-runner.ts`). Its applicability reading
considers the current request and original user instructions before starting
fulfillment checks: conversation, explanations, factual questions and status
requests can finish without completing an earlier project, and requests to
implement, inspect, audit, run checks or produce an artifact require
verification. The guard checks the requested outcome against native
observations, delegated work and the exact proposed answer; the check ends when
the decision model answers or fails (it has no clock of its own). A draft it
sends back returns to the worker with numbered findings with repair and closure
conditions. An equivalent draft over unchanged evidence gets the held findings
again without another full check; new execution evidence triggers a fresh
check. A worker sends back at most two drafts; the next one stands, and why it
was not verified goes to the log.

Original instructions and execution observations are audited separately.
Read receipts preserve returned ranges, hashes and truncation; reading a file
does not establish that its behavior was reviewed. A historical observation
audit that remains unsettled after three distinct resolution attempts over
unchanged evidence is retained as a disclosed limitation. It is never converted
to approval or established counterevidence. Work-quality, integration and final
publication checks still apply, and a changed evidence binding starts fresh
attempts. Contract reviews also expose [file inventory and version-bound assessments](./contract-criteria.md#project-review-inventory).

Jev authentication, access or billing failures reach the person through the
decision model's own failure notice (one per outage). Completed work is retained.
These mechanisms describe implemented behavior; they do not establish
live-provider accuracy or end-to-end acceptance for an untested candidate.

## Sessions

Session persistence lives under the configured surface root. The session layer
stores session files, recovery files, last-session pointers, lineage, and
session-directory resolution. The runtime distinguishes shared TUI sessions
from isolated remote sessions:

- Shared sessions use the daemon/TUI current provider and model.
- Companion remote sessions keep session-local provider/model selection.
- Home Assistant remote sessions are isolated and expire after the configured
  inactivity TTL.
- ntfy remote chat uses daemon-owned remote chat while ntfy chat-to-TUI uses
  the active shared session.

`POST /api/sessions/:id/messages` defaults to normal conversation routing when
`kind` is omitted. This keeps shared-session messages from becoming agent or
contract work accidentally. Callers must send `kind: "task"` when they
intentionally want session-broker task continuation and possible agent
spawning. See [Companion message routing](./companion-message-routing.md) for
the full `kind` taxonomy (`message` / `task` / `followup`) and the per-kind
response shapes.

## Agents

Agents run work outside the current assistant turn. `AgentOrchestrator` owns
agent lifecycle, provider routing, archetype loading, tool dependencies,
communication policy, channel delivery hooks, and runtime event emission.

Agent features include:

- single-agent spawn
- batch spawn
- status, list, get, cancel, wait, and message operations
- cohorts for related agents
- template/archetype loading from built-ins and `.goodvibes/agents/*.md`
- per-agent provider/model routing
- agent-to-agent communication policy
- budget and plan inspection
- channel reply tracking

The `agent` tool exposes these operations to the LLM when the host registers
the full tool runtime. Its `spawn` and `batch-spawn` modes start a contract
through the runner unless `outsideContract` is set; see [Contracts](#contracts).

## Archetypes and templates

Agent archetypes describe named worker roles. Built-ins cover orchestrator,
planner, engineer, reviewer, tester, researcher, integrator, and general.
Project-level markdown files can add or override archetypes with frontmatter
for name, description, tools, provider, model, family, and prompt content.
`family` (`implement`, `review`, `test`, `research` or `general`) says what kind
of work the archetype does; `/agents` reads it as written (a built-in has its
own), so no model is asked to classify an archetype's prompt.

Templates provide reusable agent/task shapes for scheduler, workflow, and
sub-agent orchestration flows. A contract picks a unit's template from its
role: `engineer` for implement units, `integrator` for integration units,
`researcher` for research units, and a read-only `general` agent for design
units. The planner runs as the `planner` template.

## Contracts

A contract is the unit of checked work. The contract runner
(`@goodvibes/engine/platform/platform/contract`, `createContractRunner` in
`contract/runner.ts`) plans the work, runs it through sub-agents, and has Jev
judge it while it runs. It replaces the retired write-review-fix-confirm loop:
Jev reads the work continuously and nudges the sub-agent instead of running
separate review and fix agents. See [contract criteria](./contract-criteria.md)
for criterion tracing, checking and review inventory.

### Where contracts start

platform callers await `runner.start()`, `startFromPlan()`, `startForOwner()` and
`startOwnedForOwner()`. Repository placement is resolved asynchronously before
the contract is published. Their optional `ContractStartOptions` retains the
original cancellation signal and synchronous `assertCurrent` host callback;
neither is serialized. Cancellation during preparation drains the Git child
and admits no contract. `AgentManager.spawn()` still returns its agent record
immediately and owns the pending preparation through that record's settlement.
The standalone `resolveIsolation()` and `currentBase()` helpers are asynchronous
as well.

| Origin | Entry point |
| --- | --- |
| `turn` | The contract intake reads a person's turn as work (see [Turn loop](#turn-loop)) |
| `agent-tool` | The `agent` tool's `spawn` or `batch-spawn` without `outsideContract`; the tasks become proposed units and the result carries `contractStarted: true` and the contract id |
| `proposal` | A launched plan proposal or workstream draft, through `runner.startFromPlan`; the drafted units are kept and the planner writes their criteria. A goal the planning agent could not split (it failed, was cancelled or is unavailable), or any goal while `planner.decomposition` is `heuristic`, drafts as one work item whose rationale and `fallbackReason` say why |
| `cli` | The command line, `goodvibes-contract run` (`runContractCli` in `contract/cli.ts`); it follows the contract, asks the owner's questions at a terminal, and hosts the session a session-mode contract's turns run in |
| `hosted` | `contracts.start` naming a live hosted session, and `contracts.dispatch`, served by the hosted external work adapter (`createHostedContractWorkAdapter`, composed by a daemon that hosts sessions and reached in process as `HostedSessionManager.contractWork()`); the contract runs on the session's workspace floor. A dispatch that names no session requires `metadata.workspaceRoot` naming a registered workspace or a directory inside one (the folders `sessions.hosted.workspaces` lists) and creates a new hosted session there; that session ends, and the dispatch's `metadata.idempotencyKey` is forgotten, when the contract passes, fails or is cancelled. A turn in a hosted session is read by the same turn intake and starts with origin `turn` |
| `external` | `contracts.start` without a hosted session (under the `operator` session unless one is named), the operator external work adapter (`createOperatorContractWorkAdapter`), and an embedded session's spawn-mode submit |

The daemon's operator methods `contracts.list`, `contracts.get`,
`contracts.start`, `contracts.cancel` and `contracts.reply` (REST
`/api/contracts...`) and `contracts.summaries`, `contracts.status`,
`contracts.dispatch`, `contracts.remove`, `contracts.retryUnit` and `contracts.budget` (invoke) act through one service across the daemon's runner and each hosted floor's
runner. All of them apply one ownership rule. A contract an identified caller
started (`contracts.start` or `contracts.dispatch`) records that principal
(`ownerPrincipalId`) and belongs to it for its whole life, also after the
caller detaches from the session or the session ends. A contract a hosted
session's own turn started belongs to the session's identified owners: the
principals that created it or were shared on it (`sessions.hosted.share`), kept with the session across
detaches and restarts. Another caller's contract reads as `CONTRACT_NOT_FOUND`
(404) and is left out of lists, and starting one in a session other
principals own is refused with `SESSION_NOT_OWNED` (403). `contracts.remove` deletes an ended contract's
record (`CONTRACT_NOT_ENDED`, 409, while it runs; `CONTRACT_NATIVE`, 409, for
native work, whose record its native execution keeps).
A unit that fails (its agent failed, for instance on a connection to its model
that its transport could not make again, or its work item failed; a quiet agent
is never stopped for being quiet) fails at once with what failed in words; the
runner starts nothing again by itself. It does not end the contract: the unit's
question (`retry`, go on without it where nothing still to run needs it, or
`cancel`) is put to the owner in every permission mode, the other units' work
kept and the units depending on the failed one held rather than skipped. `retry` gives the unit a fresh agent (a work item the
engine already failed is reset, so its dependents wait on it again); the owner's
`cancel` stops the contract. Session-mode contracts and best-of-N units keep
their own failure rules.
`contracts.retryUnit` runs one unit of a running contract again: a working
unit gets a fresh agent, a failed unit is retried as if the owner had replied
`retry`, a passed unit whose commit failed has its changes committed again
(in worktree mode its branch is held out of the merge until that commit lands,
then merged), and anything else is refused with the reason. A contract whose
budget is used up waits rather than failing (its status line says so);
`contracts.budget` sets a new ceiling and the waiting unit starts.
`contracts.dispatch` starts the work in a hosted session made for it, so its
questions arrive as that session's replies, and ends the session when the
contract settles; a daemon that hosts no sessions refuses it with
`NOT_HOSTING` (409), and `contracts.start` runs the work on its own runner
instead. A dispatch's `idempotencyKey` is scoped to the caller and kept until
the contract settles. A hosted session lists the contracts it started
on its record (`contractIds`), says each contract's question for its owner
and its outcome in its conversation. An operator's message whose `metadata`
carries `answersContractQuestion` (the open escalation id) goes to that
contract as the owner's answer, with no model request to decide it; any other
message is an ordinary turn. The terminal programs run no contracts: a
question of a piece of work waits in Waiting for you and in Work.
`contracts.reply` answers a question directly. The external work seam (`ContractExternalWorkAdapter`: `dispatch`,
`status`, `cancel`, `result`) maps a contract to a snapshot and a result the
same way in both adapters (`contract-work.ts` in the contracts package).

`contracts.start` without a hosted session works in the daemon's working
directory, or in a folder inside it when `workspaceRoot` names one; a
`workspaceRoot` outside it is refused with `INVALID_ARGUMENT`. A `sessionId`
that names a hosted session that has ended is refused with `SESSION_NOT_LIVE`
(409), not run in the daemon's directory. `contracts.list` leaves out each
contract's input receipt (`inputSnapshot`: the captured git tree and commit),
which `contracts.get` returns, and neither returns the earlier conversation or selected diff of the
session that started the contract. `contracts.get` also leaves out the per-file
list an input receipt from before captures were a git tree keeps, unless
`includeInputFiles` is true. `contracts.summaries` lists one small summary per
contract (status, status line, unit and group counts, open questions, usage,
times) with a `revision`, and `contracts.status` returns one contract's
summary; given the `ifRevision` it last read, an unchanged contract answers
`{ id, revision, notModified: true }`. The revision moves whenever the summary
or a unit's or group's progress (state, agent, checks, nudges, fix rounds,
touched paths) does, so a client lists summaries, polls `contracts.status` and
reads the tree with `contracts.get` only when the revision moved; the web UI's
Work view and the operator external work adapter do. `contracts.cancel` and `contracts.reply`
answer a stored contract this runner is not running with `CONTRACT_NOT_RUNNING`
(409), and a native work contract's cancel with `CONTRACT_NATIVE` (409).

A spawn by an `AgentManager` caller that does not set `outsideContract` goes
through `runner.startForOwner`, which makes the spawned record the contract's
owner. Conversation-level helpers (the planner, conversation continuations,
the surface conversation gate) spawn with `outsideContract: true`. A unit's
own agent cannot spawn agents: units are leaves, and the contract plans
sub-work.

### Lifecycle

1. **Shape.** Jev reads the request shape (`contract.request-shape`): whether
   the person forbids delegation or writing, asks for parallel agents, or
   asks for several attempts.
2. **Plan.** A read-only planner sub-agent writes the goal, the acceptance
   criteria with the person's words each comes from, and groups of units.
   Code checks the plan's structure; Jev checks that each criterion traces to
   the ask, nothing stated is missing, each criterion is checkable, and no
   unit narrows its goal. Problems go back to the planner, then to the owner.
3. **Run.** Each group runs as a workstream on the orchestration engine, one
   work item per unit, one sub-agent per unit.
4. **Check and nudge.** While a unit's agent works, and when it tries to
   finish, Jev reads its work against the unit's criteria and a quality
   battery. Failing work is held open and the agent is told what is wrong,
   until every criterion reads met.
5. **Correct.** When nudging stops making progress, the runner plans a fix
   group, gives the unit a fresh agent, or asks the owner (in every permission
   mode, in Waiting for you: no decision model answers it in the owner's place). The same
   holds for "then to the owner" in step 2.
6. **Finish.** Jev judges each group, then the deliverable. When the
   deliverable passes, the runner commits the contract's work and delivers
   the answer.

How criteria move through these steps is covered in
[Contract criteria](./contract-criteria.md).

### Statuses

| Level | Statuses |
| --- | --- |
| Contract | `queued`, `shaping`, `planning`, `checking-plan`, `running`, `judging`, `fixing`, `committing`, `awaiting-owner`, `passed`, `failed`, `cancelled` |
| Group | `pending`, `blocked`, `running`, `judging`, `fixing`, `awaiting-owner`, `passed`, `failed`, `cancelled` |
| Unit | `pending`, `blocked`, `running`, `checking`, `held`, `nudged`, `fixing`, `awaiting-owner`, `held-merge`, `passed`, `failed`, `cancelled` |

A unit is `held` while a check runs at its completion point and `nudged` when
a nudge was delivered and its next turn is awaited. `held-merge` is a passing
unit whose branch has not yet merged into the contract branch, or a passing
best-of-N attempt waiting for selection.

### The owner record

Every contract has an owner `AgentRecord` with `contractRole: 'owner'`. It
runs no executor. Parents and surfaces wait on it as on any agent: its status,
`fullOutput`, `AGENT_COMPLETED` and `AGENT_FAILED` are the contract's. Unit
agents carry `contractRole: 'unit'` and `contractUnitId`; the planner carries
`contractRole: 'planner'`.

When the contract needs a decision (a plan that cannot be repaired, a stalled
unit, readings that stay unsettled, an undecided best-of-N pick), it moves to
`awaiting-owner` with a question built in code. The owner's reply, from the
conversation (the turn intake) or a host calling `runner.reply`, is read with `contract.owner-reply`
as approve, amend or reject. No reply can pass a criterion that reads unmet.
A second reply to a question whose first reply is still being read is refused
("a reply to <id> is already being read; wait for its result"), and a reply that
cannot be read leaves the question open so the owner can reply again.

Native work has no owner approval of its work, and this is not one. When a
native work session's turn keeps failing (a provider error that outlasts three
retries with backoff, a failure that a retry cannot clear, or a second turn
that ends without its completion check), the contract is not cancelled. It
moves to `awaiting-owner` with its unit and the work done so far kept, and asks
one question with exactly two answers: `retry` runs the turn again with a fresh
set of retries, and `cancel` stops the contract. Any other answer is refused
with those two named and leaves the question open; nothing the owner says passes
a criterion or changes what is required. The question survives a daemon restart.
Answer it through `contracts.reply` (the native work execution's contracts are
listed by `contracts.list` and read by `contracts.get`; stopping native work
itself stays with the native work execution's cancel). `retry` is reported as
`amend`/`amended` and `cancel` as `reject`/`stopped`, the existing reply values;
the TUI and the contract CLI say "retrying" and "cancelled" for them. A unit whose
nudge was still waiting for its next turn goes back to `nudged` after a retry, so
the nudge is still delivered.
Native work execution status reports the contract as `awaiting-owner` while it
waits.

### Isolation, commit and persistence

- **Isolation.** `contract.isolation` is `auto`, `worktree` or `shared`.
  Worktree mode runs the contract on branch `contract/<short>` in
  `.goodvibes/.worktrees/contract/<short>`; each unit works in its own item
  worktree and merges into the contract branch. Shared mode runs one unit at a
  time per working tree. Every process on the machine takes the same lock for a
  shared working tree (`.goodvibes/contracts/.shared-tree.writer.sqlite`, freed
  by the system when its holder exits): a shared-mode group and a session-mode
  contract hold it while they work. A contract waiting for it records a
  `queued` decision and a status line naming the contract that holds it. While
  a unit or group waits on its owner's answer and no other unit of the group is
  working, the lock is released; the answer takes it again.
- **Worktree retention.** A worktree the product created under
  `.goodvibes/.worktrees` is judged when its contract or agent ends (passed,
  failed, cancelled, or ended by a crash and settled at the next start) and
  again when the daemon or a terminal app starts. A contract's own worktree,
  its captured-input view and the unit worktrees nested inside its worktree
  are released together, units first. For them the base is the project's
  branch plus the contract's captured input (a commit made from the person's
  uncommitted files, which their checkout still holds) and, for a unit, the
  contract's branch; installed dependency folders and the product's own
  `.goodvibes/` folder are not counted as the worktree's own files. One that is
  clean and whose commits are all in its base is removed at once, with its
  branch. A terminal app's start names each worktree kept for the owner's
  decision once, with its next steps; the Worktrees list of Code and changes
  shows it while it stays. One that is clean but holds commits its base lacks stays for 14 days
  after the owner ended; then its directory is removed and its branch is kept,
  so the commits stay reachable. One with uncommitted changes (tracked or
  untracked) or with files git ignores (`.env`, local databases, build output,
  which removal would delete and no commit holds) is never removed
  automatically, at any age, and neither is one whose git state cannot be read,
  one whose owner is still running, one marked kept or paused, or one attached
  to a session or task. A worktree in one of the product's own locations that
  does not carry the record the product writes when it creates one was made by
  a version before that record existed: it is removed once no running owner
  holds it and it is no longer being created (git does not hold it locked and
  it is more than ten minutes old), uncommitted changes and ignored files
  included, and its branch is kept unless every commit on it is already in its
  base. A new worktree whose record cannot be written is taken back at once
  and its creation fails, so it is never mistaken for an old one. The
  Worktrees list of Code and changes (and the capabilities `worktree.review`
  and `worktree.inspect`) shows each worktree's age, size on disk and why it is
  kept, with the days left before pruning. When kept worktrees total more than
  1 GB the daemon prints one line at startup naming the count and size.
  "Remove a worktree" (`worktree.discard`) removes one on request: it commits any
  uncommitted state onto the branch first, keeps the branch (a detached HEAD
  that no branch holds gets a `goodvibes/discarded-<commit>` branch so its
  commits stay reachable), says how many ignored files it deleted because they
  cannot be preserved, and refuses (naming what is at stake) while the owner is
  running or when removal cannot finish.
  When a worktree-mode contract ends, once its work has drained, its tree is
  handed to these rules at once. An agent's worktree that is cancelled or fails
  is released the same way: it is removed (never forced, and its branch never
  deleted with `-D`) only when it holds nothing the base branch lacks;
  uncommitted changes, ignored files or commits the base does not have keep
  both the directory and the branch. When an agent's branch is merged, a
  conflict keeps its worktree and branch, restores the base branch and reports
  the conflicting files; a successful merge removes the worktree without force
  and deletes the branch with `-d`.
- **Commit.** When the deliverable passes, `contract.autoCommit` and
  `contract.commitScope` decide whether the contract's changes are committed,
  applied as uncommitted changes, or left in place. A commit failure is a
  warning on a passed contract, never a failure; a git lock another process
  holds is waited for until it goes away (by the lock file's own change, never
  a clock), and a stale lock whose holder is gone is removed and named in the
  warning. A publication the project tree refuses (a merge or rebase in
  progress, a conflict with the owner's edits, a hook that refuses) is undone
  and its result kept on the contract's branch; whether it is tried again is
  put to the owner in every permission mode (they answer `retry` or `cancel`
  in Waiting for you, each try running the project's hooks once), and a
  publication not tried again ends the contract
  failed with its branch named. When the owner
  kept working while the contract ran, Git merges the captured input, the
  owner's tree now and the accepted result: changes to different files are
  published with no model request; only files both sides changed are read for
  compatibility, as diffs; a conflict names the files and the work stays on its
  branch. When the owner switched branches, the note says which branch to
  switch back to. A contract cancelled
  while its result was being published still records that publication, and
  its status line says the result already reached the project.
- **Persistence.** Each contract is kept in
  `.goodvibes/contracts/checkpoints-v7/<contractId>/` (`ContractStore`,
  `contract/store.ts`): a base written once, then one line per save holding
  only what that save changed, so a save costs the size of the change (a few
  hundred bytes for a unit's status, a decision and usage), not the size of the
  contract. Captured inputs set after the start are written once in their own
  file. A native contract's saves are synced before they return. One process
  writes a contract at a time; another is refused and writes nothing. A
  checkpoint saved by an earlier build as one file
  (`checkpoints-v6/<contractId>.json`) is read as before and moved into its
  directory, unchanged, on its first save. A save cut short by a crash is
  ignored on reading: the contract loads as it was saved before it. A
  contract's input is recorded as its git tree and commit only, so the record
  does not grow with the repository. An ended
  contract gets a small summary in `.goodvibes/contracts/ended/`; it leaves
  memory and is read back from disk when asked for. Ended contracts are kept
  30 days, at most 100 per project, then removed (native work is kept with its
  native execution); `goodvibes-contract remove <id>` and `contracts.remove`
  remove one sooner. A failed contract's status line names the reason, the
  criteria still unmet, the work kept (files and branch, or the working tree)
  and the next step. At startup `resumeAll()` imports every unfinished
  contract (ended ones are known from their summaries and not read); one whose workstream snapshot or worktree is gone is failed as a
  zombie, and the rest resume at the step they left. A unit whose check had
  already passed settles its work without a fresh agent, and a working unit
  whose work item ended without it fails with that item's reason.
- **Concurrency.** `contract.maxActiveContracts` (default 6) contracts run at
  once; the rest wait as `queued`. A native session contract paused on its
  owner after a failed turn (retry or cancel, asked in every permission mode)
  is not running, so it does not count against
  the limit; a queued contract takes its place. Answering retry resumes it at
  once, even if that briefly puts more than the limit in flight.
- **Code context.** A contract's agents get code context from an index built
  for that run from the contract's own input, never from your live code index.
  A read-only (captured) input is indexed once per run and serves every turn; a
  changing input is indexed again for each model turn. Every file is checked
  against the read rules of the person and view that started the contract
  before it is read, so a file they could not read adds nothing to the index,
  the embeddings or the model's prompt. It is built only when passive code or
  knowledge context and its storage are on and the turn has room for it. The
  index holds at most 20,000 entries, 4,000 files, 32 MiB of source and 4,096
  chunks; a file over 128 KiB is left out. Past any other limit, or after 120
  seconds of preparing (15 seconds for each lookup), the run carries on without
  code context and reports the code source as unavailable ("too large"); any
  other failure to prepare or read it also leaves that turn without it, and
  only cancelling fails the turn. A source or permission that changes while a
  model request is under way fails that attempt. Only embedding providers that
  admit each attempt themselves are used for it; others are left out of
  contract runs and work as before everywhere else.

### Settings

The runner reads `contract.*` (`config/schema-domain-contract.ts`,
`contract/config.ts`). Where a row says the owner is asked or decides, that is
so in every permission mode, as released: a question of a piece of work waits
for the owner in Waiting for you:

| Key | Default | Meaning |
| --- | --- | --- |
| `contract.autoCommit` | `true` | Commit the deliverable when it passes |
| `contract.commitScope` | `scoped` | `off`, `scoped` (the contract's changes only) or `all` |
| `contract.gates` | typecheck, lint and build, all off | Quality gate commands run at each completion check; each runs only once you enable it (`enabled: true`). A gate command runs until it exits or the work is stopped: no clock stops it, so a command left in watch mode runs on, its step shown being checked, until you stop the work. Any gate, `test` included, passes or fails on its command's exit code; under `bun test` its assertion counts are recorded too. A list with a gate that cannot run (missing name or command, a wrong option, a name used twice, an enabled gate with an empty command) is refused when saved, and a contract reports it when it starts. A gate named `test`, enabled or not, is also the command "Run the project's tests" (Code and changes) runs |
| `contract.acceptanceStakes` | `high` | Which declared pass band the judges use: `high` or `critical` |
| `contract.midRunChecks` | `true` | Check a unit after turns that write, edit or run commands, once a criterion already reads met (before that nothing can regress) |
| `contract.evidenceNudgeLimit` | `3` | Unsettled checks before the owner is asked; with `0` the owner is not asked on this count, and `contract.stallLimit` still applies |
| `contract.stallLimit` | `3` | Consecutive checks without progress that make a stall |
| `contract.maxNudgesPerUnit` | `6` | Nudge ceiling per unit; with `0` a unit is not stopped on this count |
| `contract.maxFixRounds` | `3` | Fix groups plus fresh agents before the owner decides; `0` removes this limit |
| `contract.planRepairLimit` | `3` | Planner repairs before the owner decides; a round that repeats the previous round's problems goes to the owner at once; `0` removes this limit |
| `contract.judgmentCallBudget` | `400` | Decision-model calls one contract may spend; when spent, the next correction asks the owner and says what was spent (`0` off) |
| `contract.maxUnits` | `0` (no limit) | Units per plan; with `0` a plan may hold any number of units |
| `contract.defaultAttempts` | `1` | Attempts per unit without an explicit ask |
| `contract.maxActiveContracts` | `6` | Contracts running at once |
| `contract.maxParallelUnits` | `64` | Units running at once in one group (worktree mode) |
| `contract.isolation` | `auto` | `auto`, `worktree` or `shared` |
| `contract.transportRetryLimit` | `3` | Fresh agents for a workstream phase whose agent failed on a connection error, each at once; a contract unit is never started again by it (a failed unit's question decides that, under the permission mode) |
| `contract.nudgeTtlMs` | `300000` | Lifetime of a mid-run nudge on the message bus |
| `ui.contractMessages` | `both` | Where `[Contract]` system messages show: `panel`, `conversation` or `both` |

### Events and fleet

Contracts report on the `contracts` runtime event domain (`CONTRACT_*` types,
`packages/engine/platform/src/events/contract.ts`); every type is listed in the
[Runtime events reference](./reference-runtime-events.md#contracts). The
fleet shows `contract`, `contract-group` and `contract-unit` nodes, with each
criterion's latest verdict on the node's check summary. The fleet verbs
`fleet.graph.get`, `fleet.attempts.*` and `fleet.conflicts.*` take
contract-qualified ids, `<contractId>:<id>`, because every contract names its
groups `g1`, `g2` and its units `u1`, `u2`.

## Orchestration engine

`@goodvibes/engine/platform/platform/orchestration` is the phase/work-item
pipeline the contract runner runs on: one engine per contract, one workstream
per contract group, one work item per unit. A workstream holds one or more
ordered phases, each with a `PhaseKind` that determines the role of the agent
serving it. A work item advances to its next phase the instant that phase's
gate passes, claimed by whichever capacity slot is free next.

| Phase kind | What the phase does |
| --- | --- |
| `plan` | Decompose or design before implementation begins |
| `engineer` | Implement the work item; a contract unit runs as one `engineer` phase |
| `gate` | Apply a pass/fail quality check; served by a general-role agent |
| `integrate` | Merge finished work items into the combined result |
| `custom` | A host-defined phase that fits none of the built-in kinds |

The engine does not judge work. For a contract work item, the phase waits on
the runner's settlement of the unit, which passes only when Jev reads every
criterion met.

Beyond the phase pipeline itself, the engine provides:

- **Best-of-N attempts.** A work item declared with `attempts: N` runs N
  independent siblings in isolated worktrees. A passing sibling is held
  rather than auto-merged; once every sibling in the group finishes, Jev
  selects a winner (`contract.best-of-n`) or the owner picks one, and it is
  merged through the normal integration lane while the other worktrees are
  cleaned up.
- **Elastic fleet sizing.** A ready task with no available agent spawns one,
  up to a configured fleet ceiling; hitting the ceiling is a visible "N
  ready, M running, at cap" state rather than a silent stall, and an agent
  with nothing left to claim retires instead of idling.
- **Budget ceilings.** Spend is checked before a work item is claimed into a
  new phase, never mid-phase, so an in-flight phase always finishes even if
  a later item would be refused for budget reasons. A contract whose budget
  runs out fails with failure kind `budget` rather than waiting.
- **Dynamic dependency graphs.** Dependency and conflict-serialization edges
  can be added while a workstream is running, with orphan detection and
  cycle prevention. A dependency on a best-of-N group is cycle-checked like any
  other. A conflict-serialization edge goes only to an item still waiting at the
  first phase, the one place a dependency gate holds an item.

Workstream state is snapshotted for resume across restarts, under
`.goodvibes/orchestration/<contractId>/` for a contract's engine. Drafts (a
workstream not yet launched) are held in a capped, swept store so a proposed
plan can be edited before it runs; launching a draft starts a contract with
`runner.startFromPlan`. A launch is refused, with the reason, when an item asks
for best-of-N attempts and the draft is not worktree-isolated. While a launch is
in progress the saved copy of the draft reads as not approved, so a restart in
that window asks for a fresh approval instead of launching it again. A draft
whose latest change could not be written to disk is marked as held in memory
only, and an earlier approved copy on disk is removed so it cannot launch with
the old plan after a restart.

## Runtime events

The runtime bus publishes typed events for turns, sessions, agents, contracts,
tools, communication, providers, routes, state, security, telemetry, and
integration delivery. Clients consume these through the operator realtime
transport, control-plane event streams, or surface-specific streams.

Turn stream events are scoped to provider iterations. `STREAM_START` and
`STREAM_END` carry `scope: "provider"` and `terminal: false`; a single logical
turn can emit more than one stream pair when the model requests tools and then
continues after tool results. Clients that need to flush partial rendering or
audio can react to `STREAM_END`, but they must keep the turn alive until
`TURN_COMPLETED`, `TURN_ERROR`, `TURN_CANCEL`, or `PREFLIGHT_FAIL`.

Generated event schemas live in
[Runtime events reference](./reference-runtime-events.md).

## OpenAI-compatible ingress

The authenticated daemon exposes an OpenAI-compatible ingress at `/v1` by
default. This is an interoperability layer for tools that already know how to
call OpenAI's Chat Completions API and need a simple way to send prompts
through the GoodVibes daemon before they have a native GoodVibes integration.

Supported routes:

- `GET /v1/models`
- `POST /v1/chat/completions`

Set the client base URL to the daemon prefix, for example
`http://127.0.0.1:3421/v1` (default control-plane port; configurable via `controlPlane.port`), and use the daemon bearer token as the API key.
The route accepts `goodvibes/current` and provider-qualified registry keys such
as `openai:gpt-5.4`. Streaming responses use
OpenAI-style `text/event-stream` chunks ending with `data: [DONE]`; a streamed
tool call carries its `index`.

What the route applies: `model`, `messages`, `stream`, `max_tokens` /
`max_completion_tokens`, `tools`, `tool_choice` `"auto"` or `"none"` (none
offers the model no tools), and `reasoning_effort`. An option that would change
what kind of answer comes back and that the route cannot apply is refused with
`400`, `code: "unsupported_parameter"` and `param` naming it: `response_format`
other than `{"type":"text"}`, any other `tool_choice`, `n` other than 1, `stop`,
and `logprobs: true`. Sampling options the providers do not take
(`temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed`,
`logit_bias`, `top_logprobs`) are served without them and listed in the
`x-goodvibes-ignored-params` response header. A provider failure keeps the
provider's own status (a context-too-long 400, a 401, a 429) with the matching
OpenAI error type; one with no status is a `502`.

This layer is intentionally narrow. It maps OpenAI-style requests to the active
GoodVibes provider registry for direct provider calls; it is not a replacement
for native GoodVibes sessions, tools, surfaces, agent routing, Home Graph, or
control-plane APIs. Configure it with:

- `controlPlane.openaiCompatible.enabled`, default `true`
- `controlPlane.openaiCompatible.pathPrefix`, default `/v1`

## Hooks

Hooks attach host-defined behavior to runtime events. Hook paths use:

```text
<phase>:<category>:<specific>
```

The phase says when a hook fires relative to the event it names, and what its
result may do.

| Phase | When it fires and what it can do |
| --- | --- |
| `Pre` | Before the action; its result can allow, deny, or ask, and can modify the tool input |
| `Post` | After the action completes |
| `Fail` | When the action errors |
| `Change` | When observed state changes |
| `Lifecycle` | On lifecycle transitions such as startup and shutdown |

Supported categories are tool, file, git, agent, compact, llm, mcp, config,
budget, session, contract, permission, transport, and communication; each is
the event namespace its name says. Contract events fire as
`Lifecycle:contract:<specific>` (for example `Lifecycle:contract:nudged`), and
a refused spawn fires `Change:contract:spawn-guard`.

Five runner types execute hooks, differing in where the handler logic lives.

| Runner | How it executes |
| --- | --- |
| `command` | Runs a user-authored shell command with the event available to it; commands execute with full process privileges by design |
| `prompt` | Sends the event JSON into an LLM prompt template and parses the response as the hook result; a non-JSON response means fire-and-forget success |
| `agent` | Spawns a subagent whose task is the prompt template with the event substituted in, waiting up to the hook's timeout |
| `http` | POSTs the event JSON to a configured URL and parses the response as the hook result |
| `ts` | Loads a TypeScript module whose default export handles the event in-process |

Pre hooks can allow, deny, ask, modify input, or add context. Hook chains match
multi-event sequences and fire a configured action when their conditions pass.
The hook workbench can load, save, reload, scaffold, simulate, inspect, import,
and export managed hook config.

## Hook actions

A hook action is the workflow tool's `mode: "hook-actions"` rule: when a hook
event matching its pattern fires (and its optional condition holds), it runs a
command. Conditions use `event.*` and `payload.*` paths with `===`, `!==`,
`==`, `!=`, `>`, `<`, `>=`, `<=`, `&&`, `||`, `!` and parentheses. The
command is split into words with no shell (POSIX quoting and escapes).

A hook action and a workflow schedule (`mode: "schedule"`) are admitted once,
when added. The permission gate reads the command as a shell command, with the
same questions and rules an `exec` call gets (the catastrophic and obfuscation
readings included), because nothing asks again when it runs. A condition that
cannot be parsed, a command that cannot be split and a command the exec command
guard refuses are refused there with the reason. When the exec sandbox is on,
the command's boundary is planned once, as for an `exec` command, and every run
starts inside it (no escalation is asked later; `list` shows the boundary).
Each run starts the admitted words in the project root with
credential-bearing environment variables withheld (`GV_HOOK_ACTION_ID`,
`GV_HOOK_EVENT` and `GV_HOOK_PHASE`, or `GV_SCHEDULE_NAME`, are added). A hook
action's command is killed after 60 seconds and at most four of one action run
at once; a scheduled command is killed when it outlasts its interval (at least
60 seconds), and a tick while the previous run is still going is skipped and
counted. `list` and the fleet show each one's last fire or run, exit code and
error. Both live only in the process that added them; durable routines are
the daemon's schedules (the `schedule.*` capabilities, Automation's Schedules
tab).

The fleet shows hook actions as `hook-action` nodes. The `trigger` kind
belongs to the trigger family (`platform/triggers`: stream watchers, condition
checks and on-exit process triggers, persisted and supervised, behind
`watchers.triggers.enabled`).

## Runtime store and state

Runtime state is split between transient event/state managers and durable
stores. The runtime subtree includes:

- auth state
- compaction strategies
- diagnostics panels
- ecosystem catalog state
- event bus and emitters
- capability gates (feature settings)
- health checks
- idempotency
- integration status
- MCP runtime state
- notifications
- provider accounts and health
- remote runners
- retention policies
- sandbox state
- settings
- task adapters
- telemetry
- tool budgets
- transports
- worktree state

The state subsystem supplies SQLite/KV stores, file state cache, file undo,
file watcher, project index, memory vector store, mode manager, and telemetry
recorder.

### Lifecycles

A record with a status (a task, a trigger, an MCP server, a query, a research
run) declares its legal moves once, as a table, in the module that owns the
record. The table is built with `defineLifecycle` from
`@goodvibes/engine/platform/platform/utils`. Each row lists the states that state may
move to; a state with an empty row is final, and a state may move to itself
only where its row says so. Because the table is typed as
`Record<State, readonly State[]>`, adding a state without a row is a compile
error.

The task lifecycle (`runtime/tasks/lifecycle.ts`):

```ts
import { defineLifecycle } from '@goodvibes/engine/platform/platform/utils';

export const taskLifecycle = defineLifecycle<TaskLifecycleState>('task', {
  queued: ['running', 'cancelled'],
  running: ['blocked', 'completed', 'failed', 'cancelled', 'queued'],
  blocked: ['running', 'cancelled', 'failed', 'queued'],
  completed: [],
  failed: [],
  cancelled: [],
});

taskLifecycle.can('queued', 'running');     // true
taskLifecycle.isTerminal('completed');      // true
taskLifecycle.check('completed', 'running');
// { ok: false, from: 'completed', to: 'running', allowed: [],
//   reason: 'task is completed, which is final; it cannot become running' }
```

The returned machine is data and pure functions: `can`, `check`, `assert`,
`next`, `isTerminal`, `isState` and `describe`. It holds no current state; the
owner of the record still stores the status and decides what a refusal means.

A refused move always names what is legal. From a final state the reason reads
`<name> is <state>, which is final; it cannot become <target>`. Otherwise it
reads `<name> is <state> and cannot become <target>; from <state> it can become
<a>, <b>`. `assert` throws `IllegalLifecycleTransitionError`, which carries
`machine`, `from`, `to` and `allowed`. Tools return the reason as their error
text, so a model that attempts an illegal move is told which moves remain.
Event reducers, late callbacks and shutdown paths log a refused move and leave
the record unchanged instead of throwing.

Task rules that follow from the table and its two named exceptions:

- `completed`, `failed` and `cancelled` are final. A late report from a runner
  does not change a finished task or its end time.
- An explicit retry is the only way out of `failed` or `cancelled`; it moves
  the task back to `queued` (`canRetry`).
- A runner bridge may report a `queued` task as `completed` or `failed`
  directly, and may repeat a non-final status to update progress
  (`canMirror`).

## Profiles, bookmarks, and export

Profiles hold named display, provider/model, and behavior overrides that can be
switched per session. Bookmarks are named save-points inside sessions for quick
navigation and branching. Export renderers produce JSON, Markdown, and HTML
session exports with optional sensitive-data redaction.

## Code intelligence

The intelligence layer provides language detection, tree-sitter parsing, LSP
diagnostics, symbol extraction, outline parsing, and hover support. It degrades
when a backend is unavailable and is used by tools, analysis flows, and shell/
code-aware runtime features.

## ACP and remote runners

ACP manages agent communication protocol envelopes, handshake state,
connections, and manager lifecycle. When a hosted ACP agent reports a cancelled
turn, the agent returns to `idle` and accepts further prompts; only an explicit
stop or a failure ends the hosted agent. When a hosted ACP agent asks
permission for an action, the request is decided by the same rules as a native
tool call, with the original prompt as the goal: an approval selects only the
agent's own "allow once" option and a refusal its "reject once" option. A
decision that cannot pick one of those (no such option offered, the decision
model unavailable, the request cancelled or its authority changed) cancels the
request, and nothing is ever widened to "allow always". One prompt runs at a
time per hosted session, and stopping the agent, the prompt ending or a
settings change retires a pending request so a late answer is never sent. A subagent run emits one terminal
event: the first of completed, failed or cancelled. Remote runtime support covers runner pools,
assignment, contracts, artifacts, review, and artifact import. The companion
surface can use daemon-hosted remote sessions without mutating shared TUI
provider/model state.

## Client origin provenance, fleet steering, and fleet cleanup

Every GoodVibes client (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`, `webui`, and CLI helpers) stamps sanitized provenance headers on daemon HTTP requests:

- `x-goodvibes-client-program`: originating program (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`, `webui`, `cli`).
- `x-goodvibes-client-pid`: client OS process ID (Node/Bun clients; omitted in browser WebUI).
- `x-goodvibes-client-host`: client hostname.
- `x-goodvibes-client-started-at`: client process start timestamp (epoch ms, captured at module load).

`fleet.snapshot` returns `daemon` (`{ host, pid, version, startedAt }`) alongside each `ProcessNode`'s optional `origin` (`ProcessOrigin`) and `projectRoot`. For same-host clients, the daemon evaluates process liveness (`origin.alive`), distinguishing exited clients (`[dead]`) from intentionally detached work (`origin.detached === true`, `[detached]`).

The `fleet.steer` operator method (`write:fleet`) delivers bounded steering text (up to 20,000 characters) directly to a live daemon-managed planner or worker agent node and reports `{ woke }` when an idle worker was woken (`fleet.observed.steer` steers observed outside coding-agent sessions with owner confirmation).

The `fleet.clean` operator method (`write:fleet`, exposed to operators via `ps clean`) inspects live jobs for orphaned same-host work (`origin.alive === false` and not detached) and hung/stalled work (excluding `awaiting-approval` and `needsAttention`), protecting standing daemon kinds (`schedule`, `trigger`, `hook-action`, `watcher`, `observed-external`, `code-index`) and detached/`survive`-policy sessions unless `includeDetached` (`--include-detached`) is set. It supports `dryRun`, `orphaned`, `hung`, `stalledForMs`, `projectRoot`, `includeDetached`, and `kinds`. The shared pure CLI engine (`@goodvibes/engine/terminal-shell`, `runPsCli`) drives `ps`, `ps inspect`, `ps stop`, `ps clean`, and `ps wait` identically across `goodvibes-daemon`, `goodvibes`, and `goodvibes-agent`.
