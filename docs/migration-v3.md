# Migrating from GoodVibes v3 to v4

GoodVibes v4 stores all runtime state in an isolated directory (`~/.goodvibes/next` or `$GOODVIBES_HOME`), leaving existing GoodVibes v3 data (`~/.goodvibes`) completely untouched. The final v3 codebase remains accessible on the `v3-archive` branch.

---

## One-Way Read-Only Import

Run from the CLI:

```sh
goodvibes import-v3 --source ~/.goodvibes
```

Or click **Run v3 Import** under **Settings → Migration** in the WebUI / Desktop app.

The importer (`packages/import-v3`) is **strictly read-only** (`{ readonly: true }` for SQLite; zero writes or deletes on `~/.goodvibes/`) and **idempotent** (`INSERT OR IGNORE`), so you can safely re-run it at any time.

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
1. Run `/login` (or `/providers`) in the TUI — or open **Settings → Providers** in WebUI/Desktop — to sign in to subscriptions (OpenAI ChatGPT/Codex OAuth, GitHub Copilot, Claude Code) or store API keys in v4's isolated AES-256-GCM secrets store (`~/.goodvibes/next/secrets.enc`).
2. Run `/model` to select your default model (persisted automatically in `model.default`).
3. Verify your workspace and routing with `goodvibes doctor`.
