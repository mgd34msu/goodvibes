# Migrating from GoodVibes v3 to v4

GoodVibes v4 stores all state in an isolated directory (`~/.goodvibes/next` or `$GOODVIBES_HOME`), leaving existing GoodVibes v3 data (`~/.goodvibes`) completely untouched.

## One-Way Read-Only Import

Run from the CLI:

```sh
goodvibes import-v3 --source ~/.goodvibes
```

Or click **Run v3 Import** under **Settings → v3 Import & System** in the WebUI / Desktop app.

The importer reads (never modifies) v3:
- Settings across `daemon/`, `shared/`, `tui/`, and `agent/`
- Registered projects
- Companion chat transcripts (`companion-chat/sessions/*.meta.json` and `.jsonl`)
- Persistent memory SQLite records (`shared/memory.sqlite` → `mod_memories`)
- Calendar events (`daemon/calendar/events.json` → `mod_calendar_events`)
