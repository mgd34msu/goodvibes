# Tool system

The tool system is the daemon-side execution layer used by sessions, agents,
contracts, and remote surfaces. Tools are registered through
`registerAllTools()` and guarded by config permissions plus feature-flagged
contract checks.

Accessible via `@goodvibes/engine/platform/platform/tools` (daemon embedders). Consumer apps interact through sessions and operator methods.

For how tool-call arguments are parsed, validated, and dropped when malformed, see [Tool Safety](./tool-safety.md).

## What a model request carries

Every model request (the TUI, the Agent, worker agents, contract units, daemon hosted sessions and companion chat) carries the core tools in full: those whose definition says `core: true` (`read`, `find`, `edit`, `write`, `exec`, `fetch`, `agent`, `task`, `state`, `repl`, `web_search`, and `codemode` when `tools.codemode.enabled` is `true`, the default). With `tools.profile: 'codemode-first'`, only the lean core set plus `codemode` and `tool_schema` is sent up front and secondary tools are discovered via `searchTools()` inside `codemode` or loaded on demand via `tool_schema`. Every other registered tool in the default `full` profile is one line: its name, the first sentence of its description and `[parameters: tool_schema]`. The `tool_schema` tool returns the full definitions of the tools it names, and from the next request on those tools are sent in full. A call to a one-line tool that was not loaded runs as usual when its arguments fit the tool's full schema, as sent or once the repairs that need no reading are made (an argument name in the other case style or another tool's name for it, JSON text where an object or a list belongs, a number or a literal boolean sent as text); its result then names the repair (`[Auto-repaired: ...]`). Any other such call is not run: its result is a refusal (`decision.state: refused`) that carries the tool's full definition and says to send the call again; the tool is sent in full from then on. Every call is checked against the tool's full schema either way.

A tool can name the modes with which it only reads (`readModes` on its definition). A call in one of those modes is classed as a read, and runs beside the other reads of the same response; any other mode is decided by the permission gate as a change. The Agent sets these for `remote`, `channel`, `mcp`, `control`, `task` and `query`, and for its harness facades (`models`, `memory`, `settings`, `screens_keys_commands`, `setup`, `personal_ops`, `research`, `computer`, `device`); `agent_harness` declares every mode its catalog does not list as an effect; `work_plan` declares `list` itself. A facade whose every action reads (`audit`, `autonomy`, `channels`, `context`, `delegation`, `execution`, `host`, `route`, `security`, `sessions`, `support`) is a read tool.

A read is settled by code with no decision-model request: a read of files inside the allowed directories, a read of the app's own state, and a call the tool's own input projection declared read-only. A read of a file outside them, or one that reaches the network on its own, is judged.

## Built-in tools

| Tool | Purpose | Main modes or operations |
|---|---|---|
| `read` | Read text, structured files, and media-aware inputs | per-file extraction, image handling, global extraction defaults; one response is capped at `output.max_tokens` (25,000 by default) and clipped files are listed in `summary.truncated` with the line to continue from; standard output leaves out each file's `resolvedPath` and `readObservation` (which lines were actually returned), which travel on the result's host-only `hostEvidence.reads` for evidence collection and are never shown to the model; `verbose` keeps them in the text |
| `write` | Write files with project/cache/undo integration | modes `fail_if_exists`, `overwrite`, `backup` (newest 5 copies per file in `.goodvibes/.backups/`), `restore` (puts the newest backup back); `transaction.mode` atomic, partial or none; a file auto-heal rewrote is listed under `healed` at every verbosity |
| `edit` | Apply targeted edits | exact, fuzzy, regex, notebook operations, validation, rollback; an edit to a file that changed since it was last read is refused until the file is read again |
| `find` | Search the workspace | files, content, symbols, references, structural AST search; files mode lists paths relative to the reported `root`; the queries of one call share its size ceiling (`output.max_tokens`, or about 25,000 tokens for the whole call and at most 10,000 per query), so every query's page arrives whole and continues with `next_offset`; content mode reads each file once and skips files over 8 MiB, saying how many; symbols come from the tree-sitter parser (a language without a grammar uses line patterns and says so); references are the language server's answer when one is attached, an empty answer included, limited to `path`; a search runs until it is done or cancelled; `timeout_ms`, when given, is a budget: a query still scanning then stops and returns what it found so far, and its `warnings` say how far it got; content, symbols, structural and references searches leave out what the project's `.gitignore` and `.ignore` files exclude (nested ones where they live, root rules from the repository root), never enter an ignored folder, and say how much they left out, unless `path` or `glob` names the ignored place; the product's state folder `.goodvibes` is never walked into (hidden files included) unless `path` names a place inside it, so a task running inside one of its worktrees searches that worktree |
| `exec` | Run shell commands through the process manager | retries, timeouts, expectations, pre-command file ops, AST guard |
| `fetch` | Fetch HTTP resources | raw/text/markdown/structured extraction, rate limits, sanitization, trusted hosts; a call where every URL failed or every response was an HTTP error (`summary.http_errors`) is an unsuccessful call, and the per-URL results are still returned |
| `analyze` | Analyze code and changes | impact, dependencies, dead code, security, diff, preview, upgrade, surface; output over `output.max_tokens` (25,000 tokens by default) is cut with a note saying how much was kept |
| `inspect` | Inspect project shape | project, API, database, components, layout, accessibility, scaffold (a plan by default; with `dryRun: false` it creates new files only, through the write tool, so the call is asked about and recorded as a write and can be undone, and an agent without `write` is refused); `output.max_tokens` caps the response (25,000 tokens by default) |
| `agent` | Spawn and manage agents | spawn, batch-spawn for independent roots, status, cancel, list, templates, get, budget, plan, wait, message, contracts, contract-history, activity, cohorts |
| `goodvibes_context` | Inspect the current GoodVibes harness safely | runtime summary, redacted config reads/schema, integrations, tool catalog, Cloudflare status/token requirements |
| `goodvibes_settings` | Change GoodVibes settings through the config manager | set, reset with explicit confirmation; rejects raw credential persistence |
| `profile` | Record what the owner says about themselves into the owner profile | registered only when profile collaborators are provided; write authority is bound per turn by the composition root, never supplied by the model |
| `repo_map` | Model-invoked repository outline | directory summary plus source files and their exports, ranked by import-graph centrality, unbounded unless a token budget is passed; no LLM and no process spawn |
| `context_accounting` | Let the model read its own context composition | recall-contract floors and exclusions, per-turn injection records; measured token counts reported as fact, estimates flagged as estimates; for a worker agent it reports that worker's turns used and left (warning at 80% of the limit) once the host binds the worker as its source |
| `state` | Store and inspect runtime state | get, set, list, clear, budget (the session's measured token usage and turns), context (the context window: last request size, window size, compaction), memory (get, set, list, delete by key: a memory is one record in the project memory store, the record prompts retrieve; while a connected host serves memory it is read and written there, and a write that cannot reach the store fails; a value holding a credential is refused), telemetry, mode; `list` returns the key inventory unless `view=full`; `runtime.workingDir` is the session's own folder and is read only (a `set` of it is refused: work in another folder is started there); a memory key is the session's project's; `hooks` and `analytics` only when the host provides them; `analytics` reads recorded calls (the model cannot record rows) and its export is size-capped; an added hook needs a unique name and lasts for the session only; `hooks` lists registered hooks, and adding, enabling, disabling or removing one is an owner-only `grant-access` item (never settled by a category, preset stakes, or Jev): put to the owner with optional remembered session or durable rules (except channel requests, which are asked one at a time with nothing to remember), held at the end of the run in `just-vibes`, refused in `plan` mode (and refused when denied by a remembered deny or tool-deny setting, or when the session cannot ask), and allowed unasked in `yolo` mode |
| `workflow` | Start and control workflows | start, status, transition, cancel, hook-actions (run a command when a hook event fires), schedule (run a command on an interval); hook actions and schedules last until the process exits |
| `registry` | Discover skills/agents/tools | search, recommend, dependencies, preview, content; files are read only from `.goodvibes/skills` and `.goodvibes/agents` of the project and the home directory, after `..` and symlinks are resolved, and an `@include` that leaves those directories is refused |
| `task` | Manage cross-session tasks | create, list, show, status, depend, cancel, handoff, handoffs, acknowledge, withdraw; the graph is shared by every terminal open in the project, and each change is seen by the others; a handoff blocks its task until the destination accepts it (`acknowledge`), the source takes it back (`withdraw`), or it expires after 30 days, and each of these returns the task to its earlier status; every result lists the handoffs waiting for the calling session |
| `work_plan` | Keep the project work plan | list, add, update, set_status, remove, clear_completed; the items the work plan view shows, kept per project. Offered where the host has no work plan tool of its own (the Agent's is `agent_work_plan`). A team of agents is an `agent` cohort: spawn the members with one `cohort`, each with its template and `communicationLane`, brief each with `context` and `successCriteria`, and read the team back with `cohort-status` |
| `mcp` | Inspect and operate MCP servers | servers, tools, schema, security, auth, quarantine/trust |
| `query` | Leave the owner a question | ask, show, list, withdraw; the question goes to the owner inbox, one store per home that the daemon and every terminal app read and write at once (Waiting for you in either terminal app, the web UI, and a push notification when push is on), and is recorded as asked by the session or agent (agents a hosted session starts included); the asker takes the answer on its next model request while it is running, otherwise when it is next opened (any resume, headless included; a hosted session when it is opened again, also for an agent it started that has stopped; a channel's session on its next message; a failed or reopened agent on its next run). Whether the asker is running is a lock the running process holds while it waits on a question, released by the kernel when that process ends. Each answer says where it is: delivered, waiting for its asker to be opened, or not deliverable with the reason (the session was deleted or ended for good, the agent can never run again); the answer stays on the question in every case |
| `remote` | Manage distributed runners | create-pool, pools, assign, unassign, contracts, artifacts, review, import-artifact |
| `repl` | Evaluate bounded code when an isolating backend is available | eval, history |
| `codemode` | Run sandboxed TypeScript inside a QuickJS-WASM Bun `Worker` thread | off-main-thread QuickJS-WASM execution with `SharedArrayBuffer`/`Atomics` interrupt signaling, 256 MB memory ceiling, zero host ambient globals, permission-gated `tools.<name>()` bridges, `Promise.all` parallel calls, BM25 `searchTools()`, branch-scoped `store()`/`load()` on `SessionTree`, `models.classify()`, `models.generateImages()`, and automatic large-output spillover; controlled by `tools.codemode.enabled` (default `true`) and `tools.profile` (`full` \| `codemode-first`) |
| `control` | Inspect host control data | commands, panels, subscriptions, sandbox presets |
| `channel` | Use channel-owned runtime tools | surface-specific tool bridge |
| `contract_self_check` | Read how a contract unit's acceptance criteria read now | read-only, no parameters; answers for the calling worker's own unit from the last check without ending its turn; it passes nothing and describes the last check, not work done since |
| `web_search` | Run provider-backed web search | query, safe-search, evidence fetching |

## Record status rules

Tools that manage a record with a status refuse a move the record's lifecycle
does not allow. The call returns `success: false` and the error text names the
current status and the moves that remain, for example
`query is closed, which is final; it cannot become answered`. See
[Lifecycles](./runtime-orchestration.md#lifecycles).

| Tool | Rule |
|---|---|
| `query` | A question is `open` until the owner answers it or it is withdrawn; the first answer is kept, and a closed question cannot be answered or withdrawn again. |
| `workflow` | `cancel` applies to a workflow that is still in progress. Cancelling a workflow that already finished or was already cancelled is refused with the reason, and its completion time is unchanged. |
| `task` | `create` never replaces an existing task ref; use `status` to move it. A handoff to a session this host does not know, or of a finished task, is refused. A handoff marks the task `blocked` until the destination session runs `acknowledge` with the handoff id, which returns the task to the status it had. |

## Captured commands

A command in a contract view runs in one Linux bubblewrap spawn that mounts the
member's view (its worktree) in place: read-write for a member that may change
it, read-only for a planner or any other read-only view. Nothing is copied. The
owner's read rules are turned into mount masks once per command: a denied or
reserved directory (`.git`, `.goodvibes`, `.ssh`, `.aws`, `.gnupg`) is an empty
tmpfs and a denied file is `/dev/null`, so the command cannot read them; writes
there are discarded. The project's `node_modules` is mounted read-only with the
same masks (computed once per agent), and the pinned Node, npm and Bun runtimes
are read-only binds. Authority over the view is proven before the spawn and
before the result is returned; a member's writes land in its own worktree as the
command makes them, and integration detects conflicts when the work merges. The
result names how many paths were hidden.

## Captured Bun commands

Captured `exec` consumes its construction-owned ordinary Bun admission directly;
it does not need an earlier REPL call or validator. Source hosts admit their
interpreter, while compiled products use their packaged `.bun` sibling. Runtime
source, canonical path and captured alias permissions, executable identity and
owner/view lifetime are checked before execution and output delivery.

A missing or refused runtime leaves an explicit refusal at the captured Bun
alias. Shell and separately admitted Node commands remain available. A compiled
product executable and known OS Bun aliases cannot substitute for that admission.
No package download or interpreter-mode environment override is introduced.
Authorized project Bun configuration and preloads retain their normal behavior;
generated files land only in a mutable member view.

## Captured REPL evaluation

Captured contract/Agent views support one-shot JavaScript and TypeScript eval
through the captured command backend above and the trusted Bun runtime.
The normal tool admission and exec safety reading still apply. The backend checks
the live original-owner and captured-view authority before execution and result
delivery. A supplied workspace path cannot change that binding.

Each call starts a fresh process. JSON bindings become named globals, and the
printed completion value and console output are returned in `result`. Variables
do not survive the call. Authorized file changes persist only in mutable member
views; immutable views remain unchanged. Results report `stateless`, `isolated`
and `workspace_changes_persist`. Network access and the ambient host environment
are unavailable. Evaluation stops after `timeout_ms` (120 seconds when omitted;
`0` waits for completion or cancellation) and has a 64 KiB command limit, in
addition to the captured executor's output and workspace limits. A snippet that
exits non-zero without error output is reported with its exit code; a cancelled
eval says it was cancelled.

Captured `history` returns `{ count, history }` for the exact construction-owned
run and authority in the current process. Entries retain the runtime, expression,
timestamp, per-attempt session ID, actual backend metadata and result/error.
Authorized runtime/safety refusals are recorded, but malformed/oversized input
and cancelled or revoked attempts are not. Timed-out attempts retain the timeout
error without partial output. History never opens or updates the ordinary host
history file and does not store bindings. Recreated registries can retain the
same run's history; new runs (including wake/steer) and resumed/rebound authorities start empty,
even at the same path. Each history read revalidates current owner/view authority
and the original bindings' cumulative source-read provenance before disclosure.

Retention is limited to 100 entries and 2 MiB of encoded entries per run.
Oldest entries are evicted, and an individual entry above that byte limit is
omitted rather than truncated. When entries have been omitted, the response also
reports `omitted`; `count` is the number retained. This is in-process history,
not durable history or shared interpreter state.

Python, SQL and GraphQL evaluation remain explicitly unavailable. Ordinary
live-tree REPL behavior is unchanged: its local backend does not isolate code,
so eval refuses and history continues to list attempts. Neither path falls back
to host evaluation.

## Registration requirements

`registerAllTools()` requires host-owned collaborators instead of implicitly
constructing global state. Required collaborators include file undo, mode
manager, process manager, agent manager, message bus, workflow services,
config manager, provider registry, tool LLM resolver, sandbox session registry,
session orchestration, working directory, and surface root.

Optional collaborators enable web search, MCP, the contract runner, remote runners, channel
tools, overflow handling, change tracking, service-backed credential
resolution, and secret-aware integration status.

## Runtime and settings awareness

The platform registers `goodvibes_context` and `goodvibes_settings` for all full
tool runtimes, including TUI turns, companion remote chat, Home Assistant
chat, ntfy remote chat, agents, and channel-backed surfaces.

`goodvibes_context` is read-oriented. It lets the model inspect:

- the host surface root, working directory, and daemon home directory
- the current provider/model and provider/model catalog size
- all config keys by key, category, or prefix, with schema metadata
- configured channel surfaces, service registry posture, and available channel
  tools
- registered tool names and descriptions
- Cloudflare status and token requirement guidance

Credential-like values are always redacted. Sensitive keys report only whether
a credential is configured and whether it is a `goodvibes://` secret reference
or another credential-like value.

`goodvibes_settings` is write-capable and permissioned as a write tool. It can
set or reset scalar config keys through `ConfigManager`, requires
`confirm: true`, and refuses raw token/secret/password values. Clients should
store credentials through the secret system and set config keys to
`goodvibes://` references.

Every platform-owned turn path adds a small harness-awareness system instruction
that tells the model to call `goodvibes_context` before answering questions
about local settings, configured integrations, host capabilities, tools,
providers, or surfaces. The same instruction tells the model not to start
agent work for ordinary questions or direct environment inspection.

The instruction also treats a configuration value the user states (a bot name,
chat id, token, host, port, model, or path) as a request to set it. The model
is told to call `goodvibes_settings` and report the key and the store it
persisted to, rather than merely repeating the value back in prose. When the
key or intent is unclear it asks one short question instead of writing config
nobody asked for, and setup-style requests are held to a setup-intent contract
that asks what the setup is for before acting literally.

## Contract verification

Every tool, built-in, product or plugin, is checked where it is registered:
a definition a provider or the gate cannot use is refused with each problem
named. The check always runs; there is no setting to turn it off.

See [Tool safety: tool contract verification](./tool-safety.md#tool-contract-verification)
for what the verifier checks (schema shape, permission class, timeout/cancellation
support, output policy, and idempotency metadata) and how error- versus
warning-level violations are handled.

## Permissions

Tool permissions are configured under `permissions.tools.*` and enforced by the
runtime permission layer. `permissions.mode` selects the execution mode
(`ask-me`, `jev-decides` default, `just-vibes`, `yolo`, or `plan`), and each tool category has its own
key with a built-in default:

| Config key | Default | Covers |
|---|---|---|
| `permissions.tools.read` | `allow` | the read tool (find and analyze have their own keys) |
| `permissions.tools.write` | `prompt` | file write |
| `permissions.tools.edit` | `prompt` | file edit/patch |
| `permissions.tools.exec` | `prompt` | shell command execution |
| `permissions.tools.find` | `allow` | file/directory search |
| `permissions.tools.fetch` | `prompt` | outbound network fetch |
| `permissions.tools.analyze` | `allow` | code/project analysis |
| `permissions.tools.inspect` | `allow` | runtime/object inspection |
| `permissions.tools.agent` | `prompt` | spawning subagents / delegating tasks |
| `permissions.tools.state` | `allow` | runtime/session state reads |
| `permissions.tools.workflow` | `prompt` | multi-step workflow automation |
| `permissions.tools.registry` | `allow` | tool/skill registry queries |
| `permissions.tools.mcp` | `prompt` | MCP (external server) tool calls |
| `permissions.tools.delegate` | `prompt` | unknown or unregistered tools (see below) |

In operation without a decision model the default posture therefore allows read/find/analyze/inspect/state/registry
and prompts for write/edit/exec/fetch/agent/workflow/delegate/MCP. These per-tool defaults are
read only without a decision model; in the other operations the stakes reading decides whether a
call asks, and `fetch` is treated as a read-category tool.
For the broader security posture and how these keys interact with secrets, see
[Security](./security.md) and [Secrets](./secrets.md).

### The two meanings of `delegate`

`delegate` names two distinct things:

- **`permissions.tools.delegate`** is the catch-all permission category for
  unknown or unregistered tools. `PermissionManager.getCategory()` maps any tool
  name that is not in the built-in category table to `'delegate'`
  (`TOOL_CATEGORIES[toolName] ?? 'delegate'`), so this key gates anything the
  runtime does not otherwise recognize.
- A separate, **conditionally-registered ACP `delegate` tool** exists. It is
  registered by `Orchestrator.registerDelegateTool()` only after an `AcpManager`
  is attached, which is why it is absent from the Built-In Tools table above even
  though `delegate` appears in the permission list.

### Policy engine and tool capability settings

The permissions policy engine (`permissions.engine`), the shadow simulation
(`permissions.simulation`, default on), and the policy bundle registry
(`policy.registryEnabled`) add stricter policy evaluation when enabled.
Related tool settings:

- `permissions.divergenceDashboard` (default on): aggregates
  permission-simulation divergence by tool/prefix/mode and gates enforce-mode
  transitions on the divergence rate.
- `runtime.toolBudget.enforced` (default off): holds each tool call to the
  wall-clock, token, and cost limits (`runtime.toolBudget.maxMs`, `maxTokens`,
  `maxCostUsd`). The wall-clock limit stops the call when it is reached and the
  result says so. A call that finishes its action anyway (it ignored the stop),
  or finishes over its token or cost limit (known only when it returns), is
  reported as succeeded, with its output and a note naming the limit it went
  over.
- `tools.overflowSpillBackend`: selects the overflow spill backend
  (`file`, `ledger`, or `diagnostics`); `file` is the stock behavior. The
  choice is read when the runtime starts, so a change applies after a restart.

See [Feature settings](./feature-settings.md) for the full capability catalog.

## Fetch safety

The fetch tool sanitizes by default (`fetch.sanitizeMode`, default
`safe-text`). It classifies initial and redirected hosts, blocks
link-local/metadata targets absolutely and private-network targets unless the
call wrote the host and it is listed in `fetch.allowedPrivateHosts` (your own
settings) or, written as an IP address, the call runs in YOLO or was admitted;
a redirect into a private address is always refused. It gates localhost dev servers
behind a one-tap approval saved in your own settings (`fetch.allowLocalhost`; a project file cannot turn it on), applies
safe-text handling for unknown hosts, and enforces streaming response-size
caps. `fetch.sanitizeMode: none` skips content sanitization only. Host
blocking is unaffected.

## Shell safety

The exec tool runs through `ProcessManager` and uses shell AST normalization
by default (`permissions.commandParser`, default `ast`). AST normalization
evaluates compound commands segment-by-segment and gives structured denial
reasons for unsafe command forms.

A foreground command runs with piped output and no controlling terminal. When
it fails because it needed one (`sudo` without `-S` or `-n`, an `ssh` password
ask), the result carries `tty_note` saying to rerun with `interactive: true` or
a non-interactive form. Interactive runs put prompts to the user; an answer the
user typed that was overtaken by more program output is counted in
`prompts_dropped`, the prompt is asked again, and a timeout, cancel or decline
stops the command's whole process tree, including `nohup`ed children.

## File safety

Read/write/edit tools share `FileStateCache`, `ProjectIndex`, and
`FileUndoManager` instances within a session. Write and edit operations support
transaction modes so hosts can roll back failed multi-file changes.

The file cache compares exact private text snapshots and tracks observation
versions. Its memory budget covers those snapshots in both response modes:
`metadata_only` returns bookkeeping; `with_content` also returns text and diffs.

## Agent and contract integration

The `agent` tool can spawn individual agents, spawn batches of independent
root work, group agents into cohorts, send messages, wait for completion,
inspect budgets and plans, and inspect contracts.

- **Who may start agents.** What the owner said in the conversation decides,
  not only their latest message: an instruction to use agents stands until a
  later message about agents changes it. Plain words are read without any
  model request: when the owner asked for agents (fan out, a set of agents,
  use or assign agents, delegate) and did not later forbid or limit them, the
  agents start; when the owner forbade them in plain words (do not use agents,
  do it yourself), the call is refused with the owner's words quoted in full
  and what would be accepted. Only when the owner's words do not settle it
  (they said nothing about agents, a message both asks and restricts, or the
  call starts more agents than a number they named) is the decision model asked, once per state of the
  conversation; its answer is "go" or the one thing to change. When the
  decision model cannot answer, the permission mode decides: yolo and
  just-vibes start the agents; ask-me and jev-decides put the agents and their
  tasks to the owner in the ordinary approval prompt, and their answer stands
  for the rest of the conversation. A call identical to one refused earlier in
  the same turn is not sent again: the model is given the refusal again in
  full and the owner sees one `[Blocked]` line.
- **`spawn` and `batch-spawn`** start a contract through the contract runner
  unless `outsideContract` is set. The contract's ask is the work as the owner
  asked for it (their latest message that asked for agents, else the first
  thing they asked in the conversation), followed by the planned tasks; the spawned
  tasks become the contract's proposed units, which the planner weighs when it
  writes the plan. A plan the planner returns unchanged after it was sent back
  is not checked again, and when the decision model cannot check a plan the
  plan goes ahead unchecked (unless Decision Model Only is chosen). The result
  JSON carries `contractStarted: true`, the contract id and the owner agent id.
  A contract's planner chooses each unit's tools and write scope, so a call
  that sets `tools`, `restrictTools`, `writeScope` or `executionIntent`
  without `outsideContract` is refused with the parameters named. Other
  per-agent settings (`model`, `successCriteria`, `cohort` and the like) are
  not carried into the contract; the result lists them under `notApplied`.
- **`outsideContract: true`** runs an ordinary agent with no contract and no
  checks, and keeps every per-agent setting. In a batch, tasks that find no
  free agent slot are not started and are not queued: the result lists them
  under `notStarted`, and a spawn that fails partway lists the agents already
  running and the tasks not started.
- **`cancel`** stops a running agent; an agent that already finished is
  refused with its state, and a cascade lists only the agents it stopped.
- **`message`** is read by the agent at the start of its next turn and stays
  queued until the agent reads it or is removed. The message is reported as
  delivered when that turn runs, not when it is queued.
- **`contracts`** lists the session's contracts with their status and units.
- **`contract-history`** shows one contract's events: plan, checks, nudges,
  escalations and outcome.
- **`activity`** answers "what did my agents and contracts do" in one call,
  from the product's records and across a restart of the app: each contract of
  the session with its state and units, and each agent it or the session
  started with its state, the files it read (whole or by line range), the
  files it changed, the commands it ran and its last report.
- An agent id this process no longer runs (agents do not survive a restart;
  their contracts do) is answered by `status`, `get` and `wait` with what the
  agent was and what its contract is now; the acting modes refuse with the
  same fact.

A batch is not the way to add reviewer, tester or fixer agents for one
deliverable. Jev checks every unit's work against its criteria while it runs
and nudges the unit's agent until the work passes, so the planner folds any
"tests pass" or "reviewed" requirement into the criteria of the unit that
does the work. A unit's own agent cannot spawn agents. See
[Runtime orchestration](./runtime-orchestration.md#contracts) and
[Contract criteria](./contract-criteria.md).
