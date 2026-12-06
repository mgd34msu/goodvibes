# Decision models

Every `judgment.*` setting is in one advanced section, **Models & Routing,
Decision models**, in both terminal programs (`/settings`,
or `/settings open decision-models`) and in the web UI's Settings; search finds each
by its name or key.

Choose **Decision provider** and **Decision model** in that category to configure
Jev, Clef, Clef-flash, DiffusionGemma Jev, Kev-9B, Laya, or a compatible custom
model. The terminal setup asks for the deployment endpoint and a credential
reference. Use an environment-variable name or secret-store entry name, never
the key value. Local deployments can explicitly select no authentication.

**Backup decision models** adds, edits, removes, and orders backup targets.
Each target can use its own model, protocol, endpoint, and credential reference.
WebUI provides editable fallback rows and an Advanced JSON view.

**Jev request timeout** (`judgment.timeoutMs`, default `30000`; `0` uses `30000`) bounds
how long one attempt at one decision target may go without its answer before that
target is treated as not answering, so the next target or the decision's own fallback
is used; a target that fails three times in a row is skipped for a minute. A target
whose address refuses the connection is not asked a second time for the same decision.

**Jev fallback policy** (`judgment.policy`, in the same
section):

- **Hybrid (default)**: while a set decision model gives no usable answer, a call
  it would read or decide is decided as Ask me decides it (held to the end of the
  run in Just vibes).
- **Decision Model Only**: while a set decision model fails, a call it would decide
  is refused with the reason in every mode.
- **No Decision Model**: no decision model is asked (reported with
  `reason: 'selected'`), as with none set; every decision takes its fallback
  (asking you, or held in Just vibes).

With no decision model set, Jev decides behaves as Ask me whatever this setting.

When the set decision model gives no usable answer, for any reason (unreachable,
too slow, a request too large for it, an HTTP error, a refused or missing key, a
malformed answer, a closed connection), every other decision takes its own
fallback and the work goes on; you are told once per outage, naming the model,
what failed and the next step.

**With no decision model set** (no `judgment.endpoint`, `judgment.model`,
`judgment.fallbacks`, credential choice, `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL`
or `TYPESAFE_DEFAULT_MODEL`), GoodVibes works without one: no decision model
is asked, nothing waits and nothing reports an error.

## What one decision request sends

This is what GoodVibes sends; it says nothing about what a decision service
keeps.

**Where it goes.** One HTTP `POST` to the decision target you set: for the
hosted Jev, `https://api.typesafe.ai/v1/systemone`; for a model you run
yourself, `<your endpoint>/v1/systemone`; for Clef or Clef-flash, the
Cloudflare run address you set. A fallback target is asked only when the one
before it gave no answer. Redirects are refused, not followed.

**Headers.** `Authorization: Bearer <your decision model key>` (left out for a
local target set to no authentication), `Content-Type: application/json`,
`Accept: application/json`, and `TypeSafe-Danger-Zone-Long-Context: true` when
the request is larger than the model's ordinary context (more than about 64,000
tokens, or after the endpoint answered that it was).

**Body.** Exactly `{"state": ..., "questions": ..., "model": "<model>"}`.
`questions` are GoodVibes' own fixed questions and options. `model` is the
model name you chose. `state` is the evidence, and for a tool call it holds:

- the tool's name and its **complete arguments** as the coding model wrote them.
  These are your content: the command text of a shell command, the file paths
  the call names, and, for a write or an edit, the text it would put in the file
  (all of it). GoodVibes does not read files from disk to add to a request;
  file contents go only when they are in the call's own arguments;
- the absolute path of the working folder;
- the request the call serves: the text of your prompt for the turn (or the
  original goal of a contract) and its criteria, and, when the host attached
  them, earlier messages of the conversation and a diff it selected;
- what GoodVibes already worked out about the call (its own boundary checks and
  the decision model's earlier reading of it), the permission mode in force,
  whether your own permission settings allow the call, and which surface it
  came from (for example the terminal or a chat channel);
- the alternatives the host offers in its place, when there are any, and
  identifiers that tie the answer to this one call (its id and revision
  numbers).

A tool call is read first (does it change things, reach outside, touch
secrets, is it reversible), with only the tool name, its complete arguments and
the working folder in the state; the decision about the call is a second
request with the state above. Every other decision (whether a message gets a
reply or becomes work, contract steps, a question from an MCP server, knowledge
and memory decisions) sends the same body with its own state, which holds the
content it decides about: the message decision's state includes the text of
the message.

**What a tool call never sends.** Before its requests, the state is checked: a call whose
arguments hold a credential (a value under a credential's name, a value shaped
like a key or token, or a password inside a URL) or card details is not sent to
the decision model at all; that call is refused or put to you instead. A tool
call's requests carry only what is listed above: nothing else from your
settings files, your secret store or your saved sessions.

**Truncation.** None: arguments are sent whole, and a request over 32 MB is
refused before sending rather than shortened. When a request does not fit what
every target accepts, it is sent as several requests split by question; a
question that does not fit even alone is sent with the parts of the state most
related to it, and each part left out is replaced by a marker saying it was
left out of that request. A target that reports it cut the state is treated as
having given no answer.

**What the hosted service keeps.** What the hosted service keeps of a decision request, and for how long, is set by TypeSafe's own terms, not by GoodVibes; this page states only what GoodVibes sends.

## How much you are asked

The permission mode (`permissions.mode`) decides how often a person is in the
loop. In every mode, code settles what it
already knows first: reads, edits inside the workspace, and calls a saved rule
or your `permissions.tools.*` setting allows run at once, and a deny rule
refuses. In every mode but `yolo`, the owner-only items (granting access, loosening a security, judgment or payment setting, a call your own "always ask me" rule covers, a change asked for from a channel, a deletion nothing keeps a copy of, sending to a new recipient, sending content derived from untrusted text, and changing what a contract requires) always come to you, whether or not a decision model is set:
asked, or held for the end of the run in `just-vibes`; Jev never answers one.
The program recognises deletions itself in shell commands, file operations and
operator methods that cannot be undone, and a new recipient as an address a
call chooses that is not one of your own destinations, wherever it can read
it: a tool's declared recipients, shell commands that mail or post to a
messaging service, `fetch` requests to one, and MCP or plugin tools naming a
mail address or phone number (the list is in the 3.3.0 release notes). A
recipient it cannot read, such as one sent from inside a script, is a judgment
call. Spending over your
limits and payment steps are put to you by the payment windows in every mode,
`yolo` included. What is left is a judgment
call.

**One setting decides who answers a judgment call: Approval mode**
(`permissions.mode`), one of five modes:

- **Ask me** (`ask-me`): you answer the risky ones. With a working decision
  model, Jev reads each call and you are asked only about what it reads as
  critical, irreversible or weakening a safety setting; without one, you are
  asked about every judgment call your tool settings do not allow.
- **Jev decides** (`jev-decides`, the default): Jev answers them; owner-only
  items ask you. Without a working decision model (or, while Jev decides is only
  the default and not your choice, on a decision model the shipped calibration
  did not measure) you are asked, as in Ask me.
- **Just vibes** (`just-vibes`): nothing interrupts you. Jev answers what it
  can; anything that needs you (with no working decision model, every judgment
  call your tool settings do not allow) is held and listed at the end of the run.
- **YOLO** (`yolo`): the permission check asks you nothing, except about a
  change asked for from a channel, a tool server's call outside the limits you
  set it, and a call your own hook asks about; the questions every mode asks
  still come to you (a folder's trust, a purchase outside your limits, Work's
  questions, a new sender), and an act only you perform is refused to the model. Authentication, workspace containment, secret
  storage and spending limits still apply. No decision model is consulted.
- **Plan** (`plan`): read-only. Read-only tools run, and every mutating or exec
  call is refused; the Plan mode row of This conversation in Permissions and safety toggles it.

The shipped calibration record covers the hosted endpoint and `jev-latest`
(answered by `jev-1.14.0`). While `jev-decides` is only the default, Jev decides
only when the endpoint, the model and every fallback target that can answer
match that record. Choosing `jev-decides` yourself (in `/settings`,
with Shift+Tab, for a hosted session or in a channel profile)
lets Jev decide on any working decision model. Waiting for you (the menu) lists, approves or sets aside what
`just-vibes` held, and its Decisions tab lists what Jev decided for you with keep, never, always and ask.
`yolo` still keeps authentication, workspace containment, secret storage and
spending limits.

**You can always tell when no decision model is in use.** The conversation says
so once (none set), says once when a set model
starts failing and once when it answers again, and never repeats a failure every
turn. `goodvibes status` and `goodvibes-agent status` show a "Decision model"
block; a headless run prints the line on stderr and adds
`diagnostics.decisionModel` to its JSON result without changing the exit code;
WebUI shows it in the mode chip in its header, and the terminal programs' status bar shows it after `Permissions:`, in the same words: what is in force first, then the choice and when it takes effect (for example "Permissions: asking you, for now · Jev decides once a decision model is set").

Without a decision model, conversation, tools, editing, command and test
execution, final responses and saved-session recovery work as usual; ordinary
conversation models are still required. The Decision Router uses its General
target without categorization. Tool permissions remain separate: `jev-decides`
asks you instead, and YOLO keeps its meaning. Authentication, workspace
boundaries, secret handling, spending limits, cancellation and
duplicate-execution protection stay in force, and results say no decision
model checked them rather than claiming model verification.

Link validation always requires HTTPS, no embedded user credentials,
a named host on the standard HTTPS port, and a matching authorized registrable
domain. Redirect following applies these checks at every hop. Domain mismatches
refuse locally without a decision-model request. With a decision model, matching
hosts are also checked for lookalikes and shortening services; without one,
accepted links are marked as not checked for those, and internationalized
domain names are not refused solely because they use punycode.

Continuing without the decision model keeps conversation history and completed
work without replaying actions. An answer the model gave (including an abstention or a privacy rejection), a
cancellation or stale authority does not trigger the fallback. An action already
refused stays refused.

Local knowledge ingestion/search, explicit review and links, structural planning,
diagnostics, credential masking, speech and catalog browsing work without a
decision model. Autonomous contract execution, independent semantic knowledge
verification, merchant/checkout interpretation and semantic recommendations or
grading need a decision model and say so when none is in use.

Installation does not require a decision-model connection.

## Permission modes

The five modes are listed under "How much you are asked" above.

- **For one session:** `Shift+Tab` in `goodvibes` or `goodvibes-agent` cycles the mode of the
  current session only and asks once before switching to `yolo`; the key is
  the rebindable `cycle-permission-mode`.
- **For one launch:** `--just-vibes` or `--yolo` on `goodvibes` or
  `goodvibes-agent` picks a mode without changing settings.
- **For good:** `/settings` (Approval mode) saves the default; a channel
  profile can set one per channel.
- **Waiting for you, Decisions** (the menu) lists what Jev decided for you, and
  for each one lets you turn it into a standing rule (never, always, or always
  ask me), or keep it. A decision is made before its call runs, so it is not
  undone from there; a change a turn made is taken back with `/undo`.
- **Waiting for you, Held calls** lists what `just-vibes` held, and approves or
  sets aside each one.
- **`/permissions`** shows the permission settings and where each came from,
  and `/permissions rules` lists and revokes remembered approval rules. An
  explicit `permissions.tools.<name>` set to `deny` blocks that tool.
- **Older saved values still load:** `safe-owner`, `prompt`, `normal`,
  `accept-edits` and `custom` as `ask-me`; `safe-jev` and `auto` as
  `jev-decides`; `allow-all` as `yolo`.

## Decision Router

Choose **Models & Routing → Decision router** in the terminal settings to
assign each category an answer provider, model and effort level. Set **General**
as the catch-all; unassigned categories use General. WebUI provides the same
category controls, custom categories and routing-context limits. Advanced
terminal configuration exposes custom categories and context limits as well.

Select **Decision Router / auto** in the ordinary model picker to enable this
routing for the conversation. Selecting other providers adds no categorization
calls. Classification uses bounded context; the chosen answer model receives
the conversation and tool history.

## Call-volume alerts

In **Settings → Models & Routing → Decision models** (Jev volume alerts), edit
`judgment.volumeMonitor` to enable local alerts and set budgets. For example:

```json
{"enabled":true,"budgets":[{"name":"All decisions","maxLogicalDecisions":1000,"maxWireAttempts":2000}]}
```

The default window is one hour, checked once a minute. Optional `battery` or
`site` fields restrict a budget to that category; `windowMs`, `intervalMs` and
`limit` control the window, cadence and maximum log entries inspected. Alerts
appear in runtime logs and do not call a model or stop work. Native monitoring
reads attribution and dispatch counters without loading questions, answers or
notes into JavaScript. Settings apply to
the running monitor when changed. Disabled product monitoring still honors an
explicit `GOODVIBES_JUDGMENT_MONITOR` budget-file override.

Enabled monitoring requires 1–100 budgets. `intervalMs` accepts 1 second to 1 day,
`windowMs` accepts 1 second to 30 days, and `limit` accepts 1–100000 entries.
