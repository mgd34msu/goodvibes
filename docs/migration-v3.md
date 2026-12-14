# Migrating from GoodVibes v3 to v4

GoodVibes v4 stores all runtime state in a versioned directory (`~/.goodvibes/v4` or `$GOODVIBES_HOME`), keeping major releases cleanly separated and reserving `~/.goodvibes/next/` exclusively for unreleased development branches (such as a future v5 `goodvibes-next` branch):

```text
~/.goodvibes/
  v3/       Archived v3 configuration (created via --archive-v3)
  v4/       GoodVibes v4 runtime state (goodvibes.db, secrets.enc, daemon.json, cache/, worktrees/)
  next/     Reserved exclusively for unreleased goodvibes-next branches
```

The final v3 codebase remains accessible on the `v3-archive` branch.

---

## One-Way Read-Only Import & Optional v3 Archiving

Run from the CLI:

```sh
# Read-only import (auto-detects ~/.goodvibes/v3 or legacy ~/.goodvibes)
goodvibes import-v3

# Import AND cleanly move loose legacy ~/.goodvibes/* files into ~/.goodvibes/v3/
# (skips v3/, v4/, v5/, next/, and all other versioned directories)
goodvibes import-v3 --archive-v3
```

Or click **Run v3 Import** under **Settings → Migration** in the WebUI / Desktop app.

By default, `importFromV3` (`packages/import-v3`) is **strictly read-only** (`{ readonly: true }` for SQLite; zero writes or deletes on v3 data) and **idempotent** (`INSERT OR IGNORE`), so you can safely re-run it at any time. Passing `--archive-v3` tidies loose legacy v3 files at the root of `~/.goodvibes/` into `~/.goodvibes/v3/` so `~/.goodvibes/` contains only clean versioned folders (`v3/`, `v4/`, future `v5/`).

### What Gets Migrated (14 Store Categories)

1. **Settings & Provider Harness Routing** (`settings.json`, `config.json`, `daemon/`, `shared/`, `tui/`, `agent/` JSON configs)
2. **Registered Projects** (`projects.json`, `workspaces.json`, `daemon/projects.json`)
3. **Companion Chat & CLI Sessions** (`companion-chat/sessions/*.meta.json` & `.jsonl`, `sessions/*.json`)
4. **Memories, Notes & Knowledge Graphs** (`shared/memory.sqlite`, `shared/knowledge.sqlite`, `daemon/knowledge-wiki.sqlite`, `daemon/knowledge-home-graph.sqlite`, `daemon/knowledge-agent.sqlite`, `agent/notes/notes.json`, `shared/notes.json`)
5. **Calendar Events** (`daemon/calendar/events.json`, `agent/calendar/events.json`, `calendar/events.json`)
6. **Durable Permission Rules** (`shared/permission-rules.json`, `tui/permission-rules.json`, `agent/permission-rules.json`)
7. **Owner Profile** (`daemon/owner-profile.md`, `owner-profile.json`, `shared/owner-profile.md`)
8. **Bookmarks** (`bookmarks/*.txt`, `bookmarks.json`, `shared/bookmarks.json`, `daemon/bookmarks.json`)
9. **Occasions** (`daemon/occasions.json`, `agent/occasions.json`, `occasions.json`)
10. **Schedules & Automation Jobs** (`daemon/automation-jobs.json`, `daemon/schedules/jobs.json`, `schedules/jobs.json`)
11. **Workflows & Routines** (`agent/routines/routines.json`, `daemon/workflows.json`)
12. **Watchers** (`shared/watchers.json`, `daemon/watchers.json`, `watchers.json`)
13. **Skills & Prompt Templates** (`skills/`, `templates/`)
14. **Channel Profiles** (`daemon/channel-profiles.json`, `daemon/channels.json`, `shared/channels.json`)

---

## Post-Import Steps

> [!NOTE]
> Encrypted v3 `secrets.enc` files are intentionally **not** auto-decrypted during import.

After importing:
1. Run `/login` (or `/providers`) in the TUI — or open **Settings → Providers** in WebUI/Desktop — to sign in to subscriptions (OpenAI ChatGPT/Codex OAuth, GitHub Copilot, Claude Code) or store API keys in v4's isolated AES-256-GCM secrets store (`~/.goodvibes/v4/secrets.enc`).
2. Run `/model` to select your default model (persisted automatically in `model.default`).
3. Verify your workspace and routing with `goodvibes doctor`.
