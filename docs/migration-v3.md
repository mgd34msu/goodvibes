# Migrating from GoodVibes v3 to v4

GoodVibes v4 stores all state in an isolated directory (`~/.goodvibes/next` or `$GOODVIBES_HOME`), leaving existing GoodVibes v3 data (`~/.goodvibes`) completely untouched.

## One-Way Read-Only Import

Run from the CLI:

```sh
goodvibes import-v3 --source ~/.goodvibes
```

Or click **Run v3 Import** under **Settings → Migration** in the WebUI / Desktop app.

The importer is strictly read-only (`{ readonly: true }` for SQLite; zero writes or deletes on `~/.goodvibes/`) and idempotent (`INSERT OR IGNORE`). It migrates all 16 v3 store categories into `goodvibes.db`:

1. **Settings & Provider Harness Routing** (`daemon/`, `shared/`, `tui/`, `agent/` JSON configs)
2. **Registered Projects** (`projects.json`, `workspaces.json`)
3. **Companion Chat & CLI Sessions** (`companion-chat/sessions/*.meta.json` & `.jsonl`, `sessions/*.json`)
4. **Memories & Knowledge Graphs** (`shared/memory.sqlite`, `shared/knowledge.sqlite`, `daemon/knowledge-wiki.sqlite`, `daemon/knowledge-home-graph.sqlite`, `daemon/knowledge-agent.sqlite`)
5. **Calendar Events** (`daemon/calendar/events.json`, `agent/calendar/events.json`)
6. **Durable Permission Rules** (`shared/permission-rules.json`, `tui/permission-rules.json`, `agent/permission-rules.json`)
7. **Owner Profile** (`daemon/owner-profile.md`, `owner-profile.json`)
8. **Bookmarks** (`daemon/bookmarks.json`, `agent/bookmarks.json`)
9. **Check-Ins** (`daemon/checkins.json`, `agent/checkins.json`)
10. **Occasions** (`daemon/occasions.json`, `agent/occasions.json`)
11. **Schedules & Automation Jobs** (`daemon/automation-jobs.json`, `daemon/schedules/jobs.json`, `schedules/jobs.json`)
12. **Workflows & Routines** (`agent/routines/routines.json`, `daemon/workflows.json`)
13. **Watchers** (`daemon/watchers.json`, `agent/watchers.json`)
14. **Triggers** (`daemon/triggers.json`, `agent/triggers.json`)
15. **Skills & Prompt Templates** (`skills/`, `templates/`)
16. **Channel Profiles** (`daemon/channel-profiles.json`, `daemon/channels.json`, `shared/channels.json`)

> [!NOTE]
> Encrypted v3 `secrets.enc` files are intentionally NOT auto-decrypted during import; re-enter API keys in v4's isolated AES-256-GCM secrets store (`goodvibes secrets set` or Settings → Providers).
