<!-- GENERATED FILE: DO NOT EDIT BY HAND.
     Regenerate with `bun run --cwd products/tui docs:commands` (or `bun run docs:commands` inside `products/tui`).
     Source of truth: the slash-command registry (products/tui/src/input/commands.ts),
     the `/work` command definition (@goodvibes/engine/terminal-shell/native/work-command),
     and the Places registry (@goodvibes/engine/terminal-shell/places).
     Only that command rewrites it; rerun it after changing a command or place. -->

# Command Reference

GoodVibes ships **25** built-in slash commands across **8** categories in `goodvibes` (`products/tui/src/input/commands.ts` and the `/work` ledger host). Everything else lives in the **14 Places** menu (`Ctrl+G` then `m`), where each action is a key or form on the thing it acts on.

Every command and Place below is generated directly from the live registries, so this list is always complete and current. Type a command in the composer prefixed with `/`, or press `Ctrl+P` (or `?`, or run `/help`) to search every command and keyboard shortcut in one list.

## The 14 Places (`Ctrl+G` then `m`)

Most operations that used to have standalone slash commands now live in the menu:

| Place | Tabs |
| --- | --- |
| **Waiting for you** | Questions, Approvals, Purchases, Held calls, Sends, Decisions, Telegram, Answered, Kinds |
| **Automation** | Schedules, Runs, Triggers, Commands, CI watches, Check-ins, Routines |
| **System** | This session, Setup, Health, Notices, Sleep, Updates, Voice, Sign-in, Workspaces, Support and transfer, Release, Links, Keys |
| **Sessions** | Sessions, Branches, Record, Hand-offs, Hosted, Chats, Joined here |
| **Mail, calendar and channels** | Inbox, Calendar, Calendar accounts, Calendar feeds, Channels, Notifications, Failed notifications, Google |
| **Work and agents** | Work, History, Unanswered, Checklist, Tasks here, Daemon tasks, Your agents, Archetypes, Coding agents, Handed off, Research, Sources, Evaluations, Runners, Runner pools, Handed back, Recorded runs |
| **Money** | Cards, Addresses, Repeat purchases, Spending |
| **Devices and network** | Paired, Waiting to pair, Phones, Always allowed, Captures, Relay, Machine group, Machines, Nearby groups, Cloudflare settings, Addresses and ports, Phone and voice settings, Network scan, Settings sync, Cloudflare |
| **Code and changes** | Changed files, Commits, Worktrees, Code index, Code intelligence, Results |
| **Tools and extensions** | Hooks, Hook runs, Hook points, Tools, Servers, Server files, Plugins, Published plugins, Marketplace, Installed, Skills, Skill bundles, Published skills, Presets, Managed settings |
| **Permissions and safety** | This conversation, Rules, Secrets, This folder, Sign-in, Signed in, Who is who, Device tokens, Phone grants, Policy, Sandbox setting, Sandbox sessions |
| **Memory and knowledge** | Memory, Proposals, Copies and files, Sources, Entries, Issues, Jobs, Connectors, About you, Templates, Notes, Personas, Routines, Drafts, Artifacts, Agent homes, Starters |
| **Models and providers** | Models, Providers, Routing, Services, Comparisons, Media, Move |
| **This conversation** | Controls, Pinned lines |

## Categories

- [Agents and work](#agents-and-work): 2
- [Change code](#change-code): 2
- [Memory and knowledge](#memory-and-knowledge): 1
- [Run and check](#run-and-check): 2
- [Sessions and history](#sessions-and-history): 11
- [Settings and safety](#settings-and-safety): 3
- [Tools and extensions](#tools-and-extensions): 3
- [Work](#work): 1

## Agents and work

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/agents` | None | `hostable \| host <coding agent> [<folder>] \| team \| start <kind of agent> <what to do...> \| recipe <recipe> <what to do...> \| archetypes \| archetype <archetype> \| start-archetype <archetype> <what to do...> \| hand-off [--review] [--reason <why>] [--success <done when>] [--workspace <where>] [--priority <priority>] <the work...> \| handed-off [<hand-off>] \| stop <agent> [--note <why>] \| stop-group <group> \| stop-branch <agent>` | What your agents are doing: open them in the Work place, start agents, host a coding agent, hand work on, and stop work |
| `/settings` | None | `open [<where...>] \| list [--program <program>] [<matching...>] \| get <setting> [--program <program>] \| set <setting> [--program <program>] <value...> \| reset <setting> [--program <program>]` | See and change every setting |

### /agents: Your agents

`/agents` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See coding agents you can host | `/agents hostable` | Lists the third-party coding agents found on this machine (Claude Code, Codex, opencode) that can be hosted. | None |
| Host a coding agent | `/agents host <coding agent> [<folder>]` | <coding agent> starts as a long-running session in the folder given; it is listed in the Sessions place as a shared session, where you send it work and close it. | loosens a protection |
| See team modes and recipes | `/agents team` | Shows the team modes and recipes you can start agents from, with the tasks running now. | None |
| Start an agent in a team mode | `/agents start <kind of agent> <what to do...>` | An agent (<kind of agent>) starts on "<what to do>"; Your agents shows its progress and its record, for this session only. | None |
| Run a recipe of agents | `/agents recipe <recipe> <what to do...>` | The <recipe> recipe runs on "<what to do>": each step starts when the one before it finished, and a step that fails stops the rest. | None |
| See agent archetypes | `/agents archetypes` | Lists the built-in and project agent archetypes, their family, and any that have problems to fix. | None |
| See one archetype | `/agents archetype <archetype>` | Shows archetype <archetype>: its family, how it works, its tools, where it is defined and its problems. | None |
| Start an agent from an archetype | `/agents start-archetype <archetype> <what to do...>` | An agent from archetype <archetype> starts on "<what to do>" in this session; Your agents shows its progress. | None |
| Hand over coding work to the terminal app | `/agents hand-off [--review] [--reason <why>] [--success <done when>] [--workspace <where>] [--priority <priority>] <the work...>` | "<the work>" goes to the terminal app as a new shared session on the daemon, which asks before it changes anything; the hand-off is kept in Handed off. | None |
| See work you handed off | `/agents handed-off [<hand-off>]` | Shows the work you handed off <hand-off>, with its session, whether it was taken, and its latest answer. | None |
| Stop one of the agents you started | `/agents stop <agent> [--note <why>]` | Agent <agent> is stopped; what it has not finished is not done. | cannot be undone |
| Stop a group of agents | `/agents stop-group <group>` | Every agent still running in the group <group> is stopped. | cannot be undone |
| Stop an agent and every agent it spawned | `/agents stop-branch <agent>` | Agent <agent> and every agent it spawned, and they spawned, are stopped. | cannot be undone |

### /settings: Settings

`/settings` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Open settings | `/settings open [<where...>]` | Opens settings at <where>. | None |
| List my settings, or the settings that mention some words | `/settings list [--program <program>] [<matching...>]` | Shows every setting whose name, key or description mentions <matching>, with its value, as the program reads it. | None |
| What a setting is set to: see its value | `/settings get <setting> [--program <program>]` | Shows what one GoodVibes setting (<setting>) is set to: its value, where the value is set, and what the setting does. | None |
| Change a setting to a new value | `/settings set <setting> [--program <program>] <value...>` | The setting <setting> will hold the value given until you change it; a password or key goes to the secret store, never into a settings file. | None |
| Put a setting back to its default | `/settings reset <setting> [--program <program>]` | <setting> goes back to its default until you change it. | None |

## Change code

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/changes` | None | None | Opens Code and changes: changed files, git, worktrees and code lookups |
| `/checkpoint` | None | `list \| make [<name...>] \| restore <checkpoint> \| rewind <turn> [<what goes back>]` | Snapshots of the workspace's files: see them, make one, put the files back, or go back to an earlier turn |

### /changes: Code and changes

`/changes` opens the **Code and changes** Place directly; it takes no arguments.

### /checkpoint: Checkpoints

`/checkpoint` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See your checkpoints | `/checkpoint list` | Lists the workspace checkpoints (snapshots of your files), newest first, with how old each is and how much it added. | None |
| Make a checkpoint now | `/checkpoint make [<name...>]` | A snapshot of the workspace's files as they are now is kept as a checkpoint (before a refactor, say), held longer than the automatic ones; nothing changes in the files. | None |
| Put the files back to a checkpoint | `/checkpoint restore <checkpoint>` | The workspace's files are put back the way they were at checkpoint <checkpoint>; the current files are kept as a checkpoint first, which a restore brings back, and the conversation is unchanged. | None |
| Go back to an earlier turn | `/checkpoint rewind <turn> [<what goes back>]` | What changed after turn <turn> is taken back (<what goes back>): messages after it are dropped and files go back to how they were then. Undoing the rewind brings them back only while no new message has been added. | cannot be undone |

## Memory and knowledge

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/memory` | None | None | Opens Memory and knowledge: what the project remembers, your knowledge, what is known about you, and your templates |

### /memory: Memory and knowledge

`/memory` opens the **Memory and knowledge** Place directly; it takes no arguments.

## Run and check

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/bug` | None | `bundle [<bug description...>]` | Package a secret-scrubbed diagnostic zip archive for bug reports. |
| `/status` | None | None | See this session at a glance: model, context window and what is in force |

### /bug: Create diagnostic bug bundle

`/bug` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Package a diagnostic bug bundle | `/bug bundle [<bug description...>]` | Create a secret-scrubbed diagnostic bug bundle. | None |

### /status: Status

`/status` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See this session at a glance | `/status` | Shows the model in use, its context window and where it came from, and the session's other states. | None |

## Sessions and history

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/clear` | None | None | Start a fresh conversation; the current one is saved as its own session |
| `/compact` | None | `[<focus instructions...>]` | Summarise the older part of the conversation to free the context window |
| `/fork` | None | `[<name...>]` | Save a copy of this session and go on in the copy |
| `/help` | None | `[<about>]` | The commands that remain and every key in one searchable list; everything else is in the menu |
| `/model` | None | `choose \| list \| use <model> \| refresh \| backup <model> \| drop-backup <backup model>` | Choose the model this conversation uses and the backup models, and read the list of models again |
| `/quit` | None | None | Close this program |
| `/redo` | None | `[<what>]` | Bring back what was undone last |
| `/resume` | None | `<session> [--force]` | Continue a saved session here |
| `/retry` | None | `[<changed message...>]` | Send your last message again, as it was or changed |
| `/tree` | None | `show \| goto <tree node> [--summarize <summarize abandoned branch>] \| label <tree node> <label text...> \| labels` | Inspect, branch, and label nodes in the conversation DAG. |
| `/undo` | None | `[<what>]` | Take back the last turn, file change or /checkpoint rewind |

### /clear: Start a fresh conversation

`/clear` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Start a fresh conversation | `/clear` | Starts over: the current conversation is saved as its own session and a fresh chat starts; /resume brings the saved one back. | None |

### /compact: Compact the conversation

`/compact` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Compact the conversation now | `/compact [<focus instructions...>]` | The conversation is made shorter: the older messages are replaced by a summary, so the model has room again; "See what compaction removed" lists what each compaction removed. | None |

### /fork: Continue in a copy

`/fork` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Continue in a copy of this session | `/fork [<name...>]` | A copy of this chat is saved under the name given and you keep going in the copy; this session stays as it is now, until you change it. | None |

### /help: Help

`/help` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See the commands, every key and the menu | `/help [<about>]` | Shows the few commands that remain and every key, says the menu reaches everything else, or shows one command's actions and lines. | None |

### /model: Model

`/model` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Choose a model | `/model choose` | Opens the model picker: the Recommended short list first, each model with its price tier, and a tab for each job a model does. | None |
| See your model and the others you can use | `/model list` | Shows the model in use, its backup models, and every model you can switch to, by provider. | None |
| Switch this conversation's model | `/model use <model>` | This conversation uses <model> from its next message. The default model for new conversations is not changed: that is "make it the default" in Models and providers. | None |
| Read the list of models again | `/model refresh` | Asks every provider you have set up for its models again, here and on the daemon, and says for each how many it has or why its list could not be read. | None |
| Add a backup model | `/model backup <model>` | When a turn fails on your model, it moves to <model> (after any backups already listed), in every program, until you change it. | None |
| Stop falling back to a backup model | `/model drop-backup <backup model>` | A turn that fails will no longer fall back to <backup model>, in any program, until you change it. | None |

### /quit: Quit

`/quit` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Close this program | `/quit` | This program closes; work the daemon runs goes on without it. | None |

### /redo: Redo

`/redo` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Redo the step undone last | `/redo [<what>]` | The step of the kind chosen that was undone last is brought back. | None |

### /resume: Resume a session

`/resume` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Resume a saved session | `/resume <session> [--force]` | You go back to <session>: this conversation is set aside and that one continues here, with its messages, model and agent records. | None |

### /retry: Ask again

`/retry` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Send the last message again | `/retry [<changed message...>]` | Asks again: your last message, the same question, is sent again (changed, when you typed a new one) and answered as a new turn. | None |

### /tree: Conversation tree

`/tree` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Show the conversation tree | `/tree show` | Show every branch and entry in this conversation tree. | None |
| Navigate to a tree node | `/tree goto <tree node> [--summarize <summarize abandoned branch>]` | Move the active conversation leaf to <tree node> for this session only. | None |
| Label a tree node | `/tree label <tree node> <label text...>` | Attach durable label "<label text>" to <tree node> until you change it. | None |
| List durable tree labels | `/tree labels` | List every durable label recorded in this conversation tree. | None |

### /undo: Undo

`/undo` runs its one action; it asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Undo the last step | `/undo [<what>]` | The last step of the kind chosen is taken back; /redo brings it back. | None |

## Settings and safety

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/login` | None | `status \| copilot [--domain <github domain>] \| openai \| logout <provider>` | Check provider login status or sign in via OpenAI Codex OAuth or GitHub Copilot device code. |
| `/permissions` | None | `mode \| show \| rules \| never <command...> \| add <then> <for> <which...> \| revoke <rule>` | See which permission settings are in force, and the rules that decide calls without asking |
| `/update` | None | `check \| apply \| rollback \| daemon [--check] \| review \| save-review <file> [--replace] \| read-review <file>` | See whether a newer release is out, install it, or go back to the version before |

### /login: Sign in to model providers

`/login` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Show provider login status | `/login status` | Show which OAuth and device-code provider logins are active on this machine. | None |
| Sign in to GitHub Copilot | `/login copilot [--domain <github domain>]` | Sign in to GitHub Copilot on <github domain> using GitHub device code and store the credential until you change it. | None |
| Sign in to OpenAI Codex | `/login openai` | Start OpenAI Codex PKCE OAuth sign-in in your browser and store the session until you change it. | None |
| Sign out of a provider | `/login logout <provider>` | Remove stored <provider> sign-in credentials until you change it. | None |

### /permissions: Permissions

`/permissions` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See what GoodVibes asks you about now, and why | `/permissions mode` | Shows the permission mode in force: what GoodVibes asks you before it runs a command or changes a file, why it differs from the one you chose, and the setting that changes it. | None |
| See the permission settings in force | `/permissions show` | Shows the permission mode and settings in force, where each comes from, and how many rules there are. | None |
| See the permission rules | `/permissions rules` | Lists every rule that decides a call here without asking: this project's and those of every project, what each covers, allow or deny. | None |
| Never run a command | `/permissions never <command...>` | Every tool is refused a command that runs "<command>", in every permission mode and every project, until you change it. | None |
| Add a permission rule: always allow, ask or refuse | `/permissions add <then> <for> <which...>` | In this project, until you change it, a call that matches (For: <for>; Which: <which>) gets: <then>. | None |
| Remove a permission rule | `/permissions revoke <rule>` | <rule> is removed, so a call it covered is decided as usual again (it may run, or be asked), until you change it. | None |

### /update: Updates

`/update` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See whether a newer release is out | `/update check` | Asks the release page for the newest release and compares it with the one installed here. | None |
| Install the newer release | `/update apply` | The newest release is downloaded, checked and installed for every GoodVibes program here, until you change it; the version replaced is kept for going back. | cannot be undone |
| Go back to the previous version | `/update rollback` | The version kept by the last update is put back for every GoodVibes program here, until you change it. | cannot be undone |
| See the daemon's updates | `/update daemon [--check]` | Shows whether the daemon keeps itself up to date, a release it found or is installing, and failing checks; with Check now, it looks for a newer release first. | None |
| See this install | `/update review` | Shows the version installed, the newest release, how it was installed, whether a previous version is kept and what an update keeps. | None |
| Save this install's update state to a file | `/update save-review <file> [--replace]` | What "See this install" shows will be written to <file>, until you change it; it is a record, not an update. | None |
| Read a saved update state | `/update read-review <file>` | Reads the update state saved in <file> and shows what it recorded. | None |

## Tools and extensions

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/mcp` | None | `servers \| tools [<server>] \| add <name> [--url <address>] [--trust <trust>] [--role <role>] [--scope <kept for>] [--path <folders it may use>]... [--host <sites it may reach>]... [--env <environment>]... [--header <request header>]... [-- <command>...] \| remove <server> [--scope <from>] \| block <server> <tool> [--keep] \| unblock <server> <tool> \| exempt <server> <tool> \| unexempt <server> <tool> \| trust <server> <trust> \| restore-trust <server> \| role <server> <role> \| restore-role <server> \| quarantine <server> [<why...>] \| accept-tools <server> \| reload \| review \| repair [<server>] \| files` | Opens Tools and extensions, where your tool servers (MCP) are |
| `/panel` | None | `open [<panel id>] \| list` | Open or list declarative panels registered by plugins. |
| `/reload` | None | `all` | Live-reload plugins, skills, prompt templates, custom themes, and hooks. |

### /mcp: MCP servers and tools

`/mcp` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See your servers | `/mcp servers` | Shows every tool server (MCP), whether it is connected, its trust level, role and tool rules. | None |
| See a server's tools | `/mcp tools [<server>]` | Lists the tools <server> offers right now. | None |
| Add a server | `/mcp add <name> [--url <address>] [--trust <trust>] [--role <role>] [--scope <kept for>] [--path <folders it may use>]... [--host <sites it may reach>]... [--env <environment>]... [--header <request header>]... [-- <command>...]` | <name> will be added to the <kept for> MCP config and started, until you change it. | None |
| Remove a server | `/mcp remove <server> [--scope <from>]` | <server>'s entry (its command, arguments, environment and trust) will be deleted from the <from> MCP config and its tools stop being offered. | cannot be undone |
| Block a tool | `/mcp block <server> <tool> [--keep]` | Every call to <tool> on <server> will be refused for this session only. | None |
| Stop blocking a tool | `/mcp unblock <server> <tool>` | <tool> on <server> will be callable again, under <server>'s usual trust and limits, until you change it. | loosens a protection |
| Let a tool go beyond its server's limits | `/mcp exempt <server> <tool>` | Calls to <tool> on <server> will pass <server>'s folder and site limits until you change it. A block of <tool>, a held-back server or a server set to refuse every call still refuses it. | loosens a protection |
| Make a tool follow its server's limits again | `/mcp unexempt <server> <tool>` | Calls to <tool> on <server> will be held to <server>'s folder and site limits again, until you change it. | None |
| Set a server's trust level | `/mcp trust <server> <trust>` | Sets <server>'s trust level to <trust> until you change it. | None |
| Go back to the saved trust level | `/mcp restore-trust <server>` | <server> goes back to the trust level saved in its MCP config, which may allow more than the level set for this session, until you change it. | loosens a protection |
| Set a server's role | `/mcp role <server> <role>` | <server> will be treated as a <role> server until you change it. | None |
| Go back to the saved role | `/mcp restore-role <server>` | <server> goes back to the role saved in its MCP config, until you change it. | None |
| Hold back a server's tools for review | `/mcp quarantine <server> [<why...>]` | <server>'s tools will not be offered for this session only, until you accept them again. | None |
| Accept a server's changed tools | `/mcp accept-tools <server>` | <server>'s changed tools will be accepted and offered again for this session only. | loosens a protection |
| Reconnect every server from its config | `/mcp reload` | Every tool server of this program is read again from its config file and reconnected. | None |
| See which servers need attention | `/mcp review` | Shows the tool servers that are not connected or whose tools are held back, with what to do next. | None |
| See how to fix a server | `/mcp repair [<server>]` | Shows <server>'s state and the steps that fix it. | None |
| See where servers are configured | `/mcp files` | Shows each MCP config file in use, whether it can be written, and which servers come from it. | None |

### /panel: Plugin panels

`/panel` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Open a plugin panel | `/panel open [<panel id>]` | Open plugin panel <panel id>. | None |
| List registered plugin panels | `/panel list` | List every declarative panel currently registered by plugins. | None |

### /reload: Reload extensions and themes

`/reload` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| Reload plugins, skills, templates, themes, and hooks | `/reload all` | Reload plugins, skills, prompt templates, custom themes, and hooks for this session only. | None |

## Work

| Command | Aliases | Usage | Description |
| --- | --- | --- | --- |
| `/work` | None | `list \| start <work> \| status <work> \| cancel <work> \| resume <work> \| answer <work> <question> <answer...> \| retry <work> <step> \| go-on-without <work> <step> \| budget <work> <most it may spend> \| plan-redo <work> \| step-edit <work> <step> <what the step does...> \| step-drop <work> <step> \| step-move <work> <step> [--to <new place>] \| approve <work> \| plan-discard <work> \| branch-merge <work> \| branch-discard <work> \| propose [--done-when <done when>] [--steps <plan>] <what you want done...> \| request <what you want done...> \| new [--done-when <done when>] [--file <from a file>] [<what you want done...>] \| submission \| submission-retry \| submission-discard \| intake \| intake-retry \| intake-resume \| intake-cancel \| checklist \| checklist-markdown \| checklist-export \| checklist-add [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...> \| checklist-edit <item> [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...> \| checklist-mark <item> <state> \| checklist-next <item> \| checklist-remove <item> \| checklist-clear-done \| tasks [--status <only>] [--kind <kind>] \| task <task> \| task-output <task> \| processes \| task-add <kind> <owner> <title...> \| task-start <task> \| task-change <task> <what changes> <new text...> \| task-done <task> [<result...>] \| task-failed <task> <what went wrong...> \| task-pause <task> [<note...>] \| task-resume <task> [<note...>] \| task-cancel <task> [<note...>] \| task-retry <task> [<note...>]` | Your work: ask for it, start, check, stop or resume it, answer what it asks, run a failed step again or go on without it, its spending limit, and the project's checklist |

### /work: Work

`/work` alone opens these actions to choose from; each asks for what it needs.

| Action | Line | What happens | Risk |
| --- | --- | --- | --- |
| See your work | `/work list` | Shows what work is going on right now and every piece of work before it: where each stands (not started, its plan waiting for you, running, needs you, stopped at a failed step, done, failed, stopped), its plan and its results. | None |
| Start a piece of work | `/work start <work>` | <work> starts (kick off the job you asked for): its plan is written and its steps run on the daemon until it is done or you stop it. | None |
| Check on a piece of work | `/work status <work>` | Shows how far along <work> is (the job you asked for): whether it runs, how many of its steps are done and how many of its results are met. | None |
| Stop a piece of work | `/work cancel <work>` | Stop the job <work>, for one going the wrong way: it is called off and the steps running are cancelled. | cannot be undone |
| Go on with a piece of work after a stop | `/work resume <work>` | Carry on with the job <work> that stopped halfway: it goes on from where it stopped; a finished one has its results checked and kept. | None |
| Answer a question a piece of work asks | `/work answer <work> <question> <answer...>` | Your answer "<answer>" to the question <work> asks you (<question>); the work goes on from there. | None |
| Run a failed step again | `/work retry <work> <step>` | Step <step> of <work> failed and runs again now with a fresh agent; the steps waiting on it run once it is done. | None |
| Go on without a failed step | `/work go-on-without <work> <step>` | Step <step> of <work> failed; the work goes on without it and its result, where no step still to run needs that result. Its results are checked as usual. | None |
| Change what a piece of work may spend | `/work budget <work> <most it may spend>` | Let the work <work> spend up to <most it may spend> US dollars in all on its model calls, until you change it. | spends money |
| Write a plan again | `/work plan-redo <work>` | The plan of <work> is written again from what you asked for; it waits for you again. | None |
| Change a step of a plan | `/work step-edit <work> <step> <what the step does...>` | Step <step> of <work>'s plan will do "<what the step does>"; the plan waits for you again. | None |
| Take a step out of a plan | `/work step-drop <work> <step>` | Step <step> is taken out of <work>'s plan; the plan waits for you again. | None |
| Move a step of a plan | `/work step-move <work> <step> [--to <new place>]` | Step <step> of <work>'s plan moves to place <new place>; the plan waits for you again. | None |
| Approve a plan and start the work | `/work approve <work>` | The plan of <work> is approved and the work starts with exactly its steps. | None |
| Throw a plan away | `/work plan-discard <work>` | The waiting plan of <work> is thrown away; the work stays, not started. | cannot be undone |
| Merge a work's kept branch in | `/work branch-merge <work>` | The changes <work> kept on its own branch are merged into the project's branch; that branch and the work's folder are then removed. | None |
| Discard a work's kept branch | `/work branch-discard <work>` | Every change <work> kept on its own branch is thrown away, with the work's own folder, and the other side of a conflict it kept on a branch of its own. | cannot be undone |
| Propose a piece of work with its plan | `/work propose [--done-when <done when>] [--steps <plan>] <what you want done...>` | Proposes the work "<what you want done>" (done when: <done when>; plan: <plan>) for you to approve: it waits in Work, where you can change, move, take out or rewrite a step, approve it (that starts the work) or throw it away. Nothing runs until you approve. | None |
| Ask for work in your own words | `/work request <what you want done...>` | "<what you want done>" is sent to the daemon, which answers it or makes it a piece of work. | None |
| Ask for new work, and say what done means | `/work new [--done-when <done when>] [--file <from a file>] [<what you want done...>]` | New work is sent to the daemon: what you want done and the results that mean it is done, written here or read from a file. A copy is kept here until the daemon answers. | None |
| Check work you asked for that has no answer | `/work submission` | Asks the daemon whether the work you asked for from this folder reached it, while that request has no answer yet. | None |
| Send work you asked for again | `/work submission-retry` | The work you asked for that has no answer is sent to the daemon again, exactly as before; the daemon keeps it once. | None |
| Drop work you asked for that has no answer | `/work submission-discard` | The work you asked for that the daemon has no record of is dropped here, so you can ask again. | cannot be undone |
| Check a message that has no answer | `/work intake` | Asks the daemon what became of the message you typed that has no answer yet. | None |
| Try a message again | `/work intake-retry` | The message you typed that has no answer is sent to the daemon again; the daemon takes it once. | None |
| Go on with a message | `/work intake-resume` | The message the daemon was taking when it was interrupted goes on to its answer. | None |
| Drop a message that has no answer | `/work intake-cancel` | The message you typed that has no answer is dropped and nothing starts from it. | cannot be undone |
| See the checklist | `/work checklist` | Shows every item on this project's checklist (the things to do the model and you keep) with where each stands. | None |
| See the checklist as Markdown | `/work checklist-markdown` | Shows this project's checklist as a Markdown checklist. | None |
| Save the checklist as a Markdown file | `/work checklist-export` | Writes this project's checklist as a Markdown file in your GoodVibes folder and says where. | None |
| Put an item on the checklist | `/work checklist-add [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...>` | "<title>" is put on the checklist (your to-do list of things to do in this project) as a new item, until you change it. | None |
| Change a checklist item | `/work checklist-edit <item> [--owner <for whom>] [--notes <notes>] [--source <where it came from>] <title...>` | Item <item> becomes "<title>", with the other details you gave, until you change it. | None |
| Mark a checklist item done, blocked or another state | `/work checklist-mark <item> <state>` | Item <item> is marked <state> until you change it. | None |
| Move a checklist item to its next state | `/work checklist-next <item>` | Item <item> moves on one state (not started, in progress, done, then back to not started) until you change it. | None |
| Take an item off the checklist | `/work checklist-remove <item>` | Item <item> is deleted from the checklist. | None |
| Clear the finished checklist items | `/work checklist-clear-done` | Every checklist item that is done or cancelled is deleted. | None |
| See your tasks | `/work tasks [--status <only>] [--kind <kind>]` | Shows the tasks here and on the daemon, newest first, with their state, kind and owner. | None |
| See one task | `/work task <task>` | Shows task <task>: its state, owner, times, parent and children, and where it runs. | None |
| See what a task produced | `/work task-output <task>` | Shows the result of task <task>, or its error. | None |
| See commands running in the background | `/work processes` | Lists the commands running in the background here, which have finished, and whether a running one can be given input, a terminal, or sudo. | None |
| Add a task to run here | `/work task-add <kind> <owner> <title...>` | Task <title> (<kind>, for <owner>) is added to this program and waits to be started, until you change it. | None |
| Start a waiting task | `/work task-start <task>` | Task <task> starts now, until you change it. | None |
| Change a task's title, description or result | `/work task-change <task> <what changes> <new text...>` | <what changes> of task <task> becomes "<new text>", until you change it. | None |
| Mark a task done | `/work task-done <task> [<result...>]` | Task <task> is marked done, until you change it. | None |
| Mark a task failed | `/work task-failed <task> <what went wrong...>` | Task <task> is marked failed with "<what went wrong>", until you change it. | None |
| Pause a task | `/work task-pause <task> [<note...>]` | Task <task> waits where it is, until you change it. | None |
| Resume a paused task | `/work task-resume <task> [<note...>]` | Task <task> goes on from where it waited, until you change it. | None |
| Cancel a task | `/work task-cancel <task> [<note...>]` | Task <task> is stopped and marked cancelled. | cannot be undone |
| Run a failed task again | `/work task-retry <task> [<note...>]` | Task <task> is queued to run again, until you change it. | None |

## Related docs

- [Tools and commands](tools-and-commands.md) for built-in model tools, hooks, plugins, MCP integration, and keyboard shortcuts
- [CLI flags](cli-flags.md) for command-line flags and headless `goodvibes run`
- [Work on the host](native-work.md) and [The native work ledger](native-work-ledger.md) for `/work` workflows
- [docs/llms-full.txt](../../../docs/llms-full.txt) for the auto-generated complete reference of every slash command, CLI command, tool, setting, and operator API method
