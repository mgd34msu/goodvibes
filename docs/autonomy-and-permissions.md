# Autonomy Slider, Permissions & System One / Jev

GoodVibes v4.3.0 governs every tool call, shell command, file edit, network request, browser action, MCP tool/elicitation call, payment action, and memory promotion of its own agent through a unified policy evaluator backed by a 6-stop **Autonomy Slider**, a bounded **Shell AST Walker & `ProductReachProbe`**, and a model-agnostic **System One / Jev** decision engine. Other agent programs (Claude Code, Codex, OpenCode, Muse, ACP agents, Antigravity) decide themselves what to ask, and their requests are shown to you.

---

## 6-Stop Autonomy Slider

Cycle autonomy live in the TUI with `Shift+Tab`, adjust it in `/autonomy` or `/settings`, or pass `--autonomy <level>` on the CLI:

| Autonomy Stop | Mapped Permission Mode | Behavior |
| --- | --- | --- |
| `off` | `plan` | Read-only planning & exploration; writes and mutating execution are blocked |
| `low` | `ask` | Prompts the owner before writes, shell execution, network egress, and admin actions |
| `medium` | `jev-decides` | System One / Jev evaluates routine decisions; unsure or high-stakes actions ask the owner |
| `high` | `jev-decides` | Broader System One / Jev autonomy with elevated thresholds; high-risk and uncertain actions still ask |
| `max` | `just-vibes` | High-autonomy execution; still enforces OS sandbox, SSRF guards, `ProductReachProbe`, and `never-run` hard-deny rails |
| `yolo` | `yolo` | Skips interactive confirmations (requires explicit opt-in confirmation in UI); **built-in and owner `never-run` hard-deny rails, OS sandboxing, and payment-card containment remain strictly enforced** |

### Other agent programs

The table above is for GoodVibes' own agent. Another program gets its own mode for your level:

| Level | Claude Code | Codex | OpenCode | Muse | Antigravity | ACP agents |
| --- | --- | --- | --- | --- | --- | --- |
| `off` | Plan | Plan, read-only | Plan agent | Asks | Plan, if it has it | Plan or architect mode, if it has one |
| `low` | Default | Asks before anything untrusted, read-only | Asks for commands, edits, web and outside folders | Asks | Asks | Asks |
| `medium` | Accept edits | Edits the project, asks for the rest | As Low, edits without asking | As Low | Edits the session's folders, asks for the rest | As Antigravity |
| `high` | Auto | Codex reviews its own requests | As Low | Auto review | Auto, if your account has it; else as Low | Allows what it asks |
| `max`, `yolo` | Bypass permissions | Full access | Allow all | Allow all, unrestricted | Allows what it asks | Allows what it asks |

- The `never-run` list, GoodVibes' rules and System One / Jev do not stand in front of these programs. What they do without asking, they do.
- Questions are always shown to you, and so are Codex requests for network access and whatever Claude Code still asks at `max` and `yolo`, with one exception: a delete that Claude Code itself finds dangerous is not run there and you are not asked. Claude goes on and tells you what is left to delete.
- When a question of an MCP server offers an answer for the session, Claude Code does not ask it again in this conversation until the program is closed or you use `/clear`.
- OpenCode 2 follows your own OpenCode rules for web access and the tools of MCP servers, except at `max` and `yolo`, which allow all; OpenCode 1 asks.
- Antigravity and ACP agents may read and search without a card at every level.
- At `off` these programs keep your MCP servers and may ask to use them.
- A new level applies from the next message. A reply that is running keeps the level it started with.
- A message from a channel stays read-only, whatever the level.
- When Claude Code cannot have the mode for your level, the turn says so.

---

## System One / Jev Decision Engine (`@goodvibes/judgment` & `@goodvibes/policy`)

GoodVibes does not lock governance to a single vendor. You can point System One at hosted Jev or any self-hosted OpenAI-compatible decision model (`decision.baseUrl`, `decision.model`, `decision.lowStakesBaseUrl`, `decision.fallbacks`).

### Decision Batteries (22 Core Security / 90 Platform Batteries)

GoodVibes ships **22 core security decision batteries** and **90 total registered System One decision batteries** (`platformDecisionRegistry`) across platform and module domains:

- **Core security gates (`engine.gate.*`, `engine.security.*`, `engine.redaction.*`, `config.credential-key`)**: Execution purpose, risk family, side effects, policy breadth, sandbox needs/advisories, autonomous disposition, read scope, ledger arguments, link hosts, content derivation, payment-card fields/talk, credential headers, and export privacy.
- **Daemon & runtime (`engine.daemon.*`, `engine.core.*`, `engine.compaction.*`, `engine.llm.*`, `engine.state.*`, `engine.tools.*`)**: Inbound message & approval-reply triage, surface control, response completion, context compaction fidelity/retention, routing, and tool safety.
- **Module domains (`engine.browser.*`, `engine.payments.*`, `engine.contracts.*`, `engine.knowledge.*`, `engine.memory.*`, `engine.email.*`, `engine.hooks.*`, `engine.occasions.*`, `engine.owner-profile.*`)**: Browser action safety & credential-page detection, guarded payment checks (`engine.payments.fused-checkout`), deliverable judging (`engine.contracts.fused-deliverable-review`), memory/knowledge promotion, and personal-ops guardrails.

### Fail-Safe & Model-Free Fallback

- Confident negative readings **deny**.
- Unsure, timed-out, or unavailable readings **fail safe to `ask`**.
- When no System One / Jev model is configured in `medium` / `high` (`jev-decides`), GoodVibes automatically falls back to safe mode: read-only operations proceed, while writes, shell execution, network egress, and admin actions fail safe to `ask`.
- Calibrate local decision models with `bun scripts/calibrate.ts`.

---

## Bounded Shell AST Walker, `ProductReachProbe` & Hard Safety Rails

### Bounded Shell AST Walker (`packages/policy/src/shell-ast/`)

Before any shell command is evaluated or executed, `walkShellCommand` parses it with a bounded AST tokenizer and walker:

- Unwraps nested wrappers and inline execution chains (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `find -exec`, `parallel`, `nohup`, `nice`, `time`, `command`, `exec`, `systemd-run`, `strace`).
- Tracks shell variable assignments, arithmetic/parameter expansions, `$(...)` / backtick substitutions, unquoted heredocs, redirections, `cd`/`pushd` working directory transitions, and bounded local shell script reads.
- Marks opaque control flow or unreadable scripts conservatively so policy evaluation fails safe rather than bypassing checks.

### `ProductReachProbe` (`packages/policy/src/product-reach.ts`)

`ProductReachProbe` inspects parsed commands, file paths, container bind mounts, `tar`/`rsync`/`socat`/remote-shell arguments, inline interpreters (`python`, `node`, `bun`, `perl`, `ruby`, `awk`, `sed`), and environment mutations to detect attempts to reach or tamper with GoodVibes state directories (`~/.goodvibes/`), vault files, daemon credentials, or policy configuration.

### Owner & Built-In `never-run` Rail

Catastrophic command patterns (`rm -rf /`, `rm -rf ~`, fork bombs, `mkfs`, raw block-device `dd`/redirection, `chmod -R 777 /`) and custom owner patterns registered via `/permissions` (`permissions.neverRun.add`) are **unconditionally denied across every autonomy level — including `yolo`**.

### Managed Policy & Remembered Permission Rules

- **Managed Policy (`packages/policy/src/managed-policy.ts`)**: Operators can layer immutable allow/deny ceilings and tool restrictions that sessions cannot weaken.
- **Remembered Rules**: Approving a prompt of GoodVibes' own agent once (`y`) stores nothing. `a` (session) and `w` (workspace) store a rule where a safe one exists, in SQLite (`permission_rules`), scoped by `toolName`, `commandPrefix`, and `pathPrefix`; the card offers only what works. A card of another agent program offers the answers that program takes, and the program keeps them itself. Remembered rules apply to GoodVibes' own agent. Inspect or revoke rules anytime in `/permissions` or `/rules`.
- **Policy Diagnostics**: Run `goodvibes doctor explain "<tool or command>"` to inspect how `PolicyGate` classifies a specific call.

---

## Persistent Exposure & Taint Boundaries

Ingesting untrusted external content (web fetch, browser pages, email, external chat channels, MCP tool outputs) records a durable `session_exposure` entry in SQLite (`ExposureTracker` and `UntrustedContentLedger`) that:

- Survives daemon restarts.
- Automatically propagates (`exposure.inherit`) to forked sessions and spawned child subagents.
- Tightens policy gates on sensitive actions (such as network egress, credential-adjacent actions, or memory promotion) until explicitly cleared by the owner via `/exposure clear`, `/permissions` → **Exposure** (`exposure.clear`), or a fresh session.
