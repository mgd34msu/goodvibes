# Autonomy Slider, Permissions & System One / Jev

GoodVibes v4 governs every tool call, shell command, file edit, network request, browser action, payment action, and memory promotion through a unified **PolicyGate** backed by a 6-stop **Autonomy Slider** and a model-agnostic **System One / Jev** decision engine.

---

## 6-Stop Autonomy Slider

Cycle autonomy live in the TUI with `Shift+Tab`, adjust it in `/autonomy` or `/settings`, or pass `--autonomy <level>` on the CLI:

| Autonomy Stop | Mapped Permission Mode | Behavior |
| --- | --- | --- |
| `off` | `plan` | Read-only planning & exploration; writes and mutating execution are blocked |
| `low` | `ask` | Prompts the owner before writes, shell execution, network egress, and admin actions |
| `medium` | `jev-decides` | System One / Jev evaluates routine decisions; unsure or high-stakes actions ask the owner |
| `high` | `jev-decides` | Broader System One / Jev autonomy with elevated thresholds; high-risk and uncertain actions still ask |
| `max` | `just-vibes` | High-autonomy execution; still enforces OS sandbox, SSRF guards, and `never-run` hard-deny rails |
| `yolo` | `yolo` | Skips interactive confirmations (requires explicit opt-in confirmation in UI); **built-in and owner `never-run` hard-deny rails remain strictly enforced** |

---

## System One / Jev Decision Engine (`packages/judgment`)

GoodVibes does not lock governance to a single vendor. You can point System One at hosted Jev or any self-hosted OpenAI-compatible decision model (`decision.baseUrl`, `decision.model`, `decision.lowStakesBaseUrl`, `decision.fallbacks`):

### Decision Batteries (22 Security Gate / 89 Platform Batteries)

GoodVibes ships **22 security gate batteries** (`gateRegistry`) and **89 total System One decision batteries** (`platformDecisionRegistry`) across 19 domains, including:

- **Core security gates (`engine.gate.*`, `engine.security.*`, `engine.redaction.*`, `config.credential-key`)**: Execution purpose, risk family, side effects, policy breadth, sandbox needs/advisories, autonomous disposition, read scope, ledger arguments, link hosts, content derivation, payment-card fields/talk, credential headers, and export privacy.
- **Daemon & runtime (`engine.daemon.*`, `engine.core.*`, `engine.compaction.*`, `engine.llm.*`, `engine.state.*`, `engine.tools.*`)**: Inbound message & approval-reply triage, surface control, response completion, context compaction fidelity/retention, routing, and tool safety.
- **Module domains (`engine.browser.*`, `engine.payments.*`, `engine.contracts.*`, `engine.knowledge.*`, `engine.memory.*`, `engine.email.*`, `engine.hooks.*`, `engine.occasions.*`, `engine.owner-profile.*`)**: Browser action safety & credential-page detection, guarded payment checks, deliverable judging, memory/knowledge promotion, and personal-ops guardrails.

### Fail-Safe & Model-Free Fallback

- Confident negative readings **deny**.
- Unsure, timed-out, or unavailable readings **fail safe to `ask`**.
- When no System One / Jev model is configured in `medium` / `high` (`jev-decides`), GoodVibes automatically falls back to safe mode: read-only operations proceed, while writes, shell exec, network egress, and admin actions fail safe to `ask`.
- Calibrate local decision models with `bun scripts/calibrate.ts`.

---

## Hard Safety Rails & Durable Rules

### Owner & Built-In `never-run` Rail

Catastrophic command patterns (`rm -rf /`, `rm -rf ~`, fork bombs, `mkfs`, raw block-device `dd`/redirection, `chmod -R 777 /`) and custom owner patterns registered via `/permissions` (`permissions.neverRun.add`) are **unconditionally denied across every autonomy level — including `yolo`**.

Commands are parsed and unwrapped through nested wrappers (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `nohup`, `nice`, `time`, `command`, `exec`) before evaluation.

### Remembered Permission Rules

When approving a prompt (`y` once, `a` session, `w` workspace), durable rules are stored in SQLite (`permission_rules`) scoped by `toolName`, `commandPrefix`, and `pathPrefix`. Inspect or revoke them anytime in `/permissions`.

### Persistent Exposure & Taint Boundaries

Ingesting untrusted external content (web fetch, browser pages, email, external chat channels, MCP tool outputs) records a durable `session_exposure` entry in SQLite that:

- Survives daemon restarts.
- Automatically propagates (`exposure.inherit`) to forked sessions and spawned child subagents.
- Tightens policy gates on sensitive actions (such as egress or memory promotion) until explicitly cleared by the owner via `/permissions` → **Exposure** (`exposure.clear`) or a fresh session.
