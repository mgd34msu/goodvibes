# Migrating from GoodVibes v3 to v4

GoodVibes v4.2.1 stores all runtime state in a versioned directory (`~/.goodvibes/v4/` or `$GOODVIBES_HOME`), keeping major releases cleanly separated from v3 and reserving `~/.goodvibes/next/` exclusively for unreleased development branches:

```text
~/.goodvibes/
  v3/       Archived v3 configuration (created via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, daemon.json, cache/, worktrees/)
  next/     Reserved exclusively for unreleased goodvibes-next branches
```

The final v3 codebase (`v3.11.1`) remains accessible on the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

---

## One-Way Read-Only Import & Explicit `--archive-v3` Opt-In

Run from the CLI:

```sh
# Read-only import (auto-detects ~/.goodvibes/v3/ or legacy ~/.goodvibes/)
goodvibes import-v3

# Import AND cleanly move loose legacy ~/.goodvibes/* files into ~/.goodvibes/v3/
# (skips v3/, v4/, v5/, next/, and all other versioned directories)
goodvibes import-v3 --archive-v3

# Import from a custom v3 directory
goodvibes import-v3 --source /path/to/old-goodvibes
```

Or open **Settings → Migration** in the WebUI / Desktop app, optionally enable **Also organize loose legacy `~/.goodvibes/*` v3 files into `~/.goodvibes/v3/` after import**, and click **Run v3 Import**.

By default, `importFromV3` (`packages/import-v3`) is **strictly read-only** (`{ readonly: true }` for SQLite; zero writes or deletes on v3 data) and **idempotent** (`INSERT OR IGNORE`), so it is safe to re-run at any time. Passing `--archive-v3` (or `archiveV3: true` over RPC) moves loose legacy v3 files at the root of `~/.goodvibes/` into `~/.goodvibes/v3/` while leaving `v4/`, `next/`, and all other versioned directories untouched. Running `--archive-v3` when v3 files are already inside `~/.goodvibes/v3/` is a safe no-op.

### What Gets Migrated (16 Store Categories)

1. **Settings & Provider Harness Routing** (`settings.json`, `config.json`, `shared/settings.json`, `daemon/settings.json`, `tui/settings.json`, `agent/settings.json`)
2. **Registered Workspaces & Projects** (`projects.json`, `workspaces.json`, `shared/workspace-registrations.json`, `shared/workspaces.json`, `daemon/workspaces.json`)
3. **Sessions & Companion Chats** (`chats/*.jsonl`, `sessions/*.jsonl`, `companion-chat/sessions/*.jsonl`, `tui/sessions/*.jsonl`, `agent/sessions/*.jsonl`, plus optional `*.meta.json`)
4. **Memories & Knowledge Graphs** (`shared/memory.sqlite`, `shared/knowledge.sqlite`, `daemon/knowledge-wiki.sqlite`, `daemon/knowledge-home-graph.sqlite`, `daemon/knowledge-agent.sqlite`)
5. **Calendar Events** (`daemon/calendar/events.json`, `agent/calendar/events.json`)
6. **Durable Permission Rules** (`shared/permission-rules.json`, `tui/permission-rules.json`, `agent/permission-rules.json`, `permission-rules.json`)
7. **Owner Profile** (`daemon/owner-profile.md`, `shared/owner-profile.md`, `owner-profile.md`, `daemon/owner-profile.json`, `shared/owner-profile.json`)
8. **Skills** (`skills/*.md`, `skills/<name>/SKILL.md`, `shared/skills/*.md`, `shared/skills/<name>/SKILL.md`)
9. **Prompt Templates** (`templates/*.md|.txt`, `shared/templates/*.md|.txt`, `templates.json`, `shared/templates.json`)
10. **Bookmarks** (`bookmarks/*.txt`, `shared/bookmarks/*.txt`, `bookmarks.json`, `shared/bookmarks.json`)
11. **Schedules & Automation Jobs** (`daemon/automation-jobs.json`, `daemon/schedules/jobs.json`, `schedules/jobs.json`, `jobs.json`)
12. **Workflows & Routines** (`agent/routines/routines.json`, `daemon/workflows.json`, `workflows.json`)
13. **Occasions** (`daemon/occasions-state.json`, `occasions-state.json`, `daemon/occasions.json`)
14. **Watchers** (`shared/watchers.json`, `daemon/watchers.json`, `watchers.json`)
15. **Notes** (`agent/notes/notes.json`, `shared/notes.json` — imported into `mod_memories` tagged `["v3-import", "note"]`)
16. **Channel Profiles** (`daemon/channel-profiles.json`, `daemon/channels.json`, `shared/channels.json`, `channels.json`)

---

## Post-Import Steps

> [!NOTE]
> Encrypted v3 `secrets.enc` files are intentionally **not** auto-decrypted during import.

After importing:
1. Run `/login` (or `/providers`) in the TUI — or open **Settings → Providers** in WebUI/Desktop — to sign in to subscriptions (OpenAI ChatGPT/Codex OAuth, GitHub Copilot, Claude Code) or store API keys in v4's isolated, OS-keychain-backed AES-256-GCM vault (`~/.goodvibes/v4/secrets.enc`).
2. Run `/model` to select your default model (persisted automatically in `model.default`).
3. Verify your workspace, daemon health, and routing with `goodvibes doctor`.
