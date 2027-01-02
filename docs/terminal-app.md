# Terminal App Guide

`goodvibes` is one app for the terminal. It shows your chats and has a window for everything else: models, settings, changes, schedules and more. You can use it with the keyboard and the mouse, and with **73 slash commands**.

---

## Launching the Terminal App

```sh
goodvibes                    # The whole app, over the whole terminal
goodvibes --agent            # The same, with the fleet beside the chat
goodvibes --inline           # Line by line, below what stands in the terminal (also --no-alt-screen)
goodvibes --accessible       # For screen readers: as --inline, without colors
goodvibes --ssh user@host    # Work in a folder on another computer over SSH
goodvibes --standalone       # Apart from everything else: nothing is taken along, nothing is kept
```

With `--inline` and `--accessible`, a chat you go on in begins with its last message and the answer to it, so that you see where it stands.

The folder you start in becomes a project. In a folder below a project you already have, GoodVibes uses that project (the nearest one above) and works in the folder you are in. A project in your home folder counts only for the home folder itself.

---

## The Screen

- **Header**: One line with the version, the title of the chat, the computer you are connected to, and whether it can be reached. While an agent of the chat has a page open in the browser, **Browser** stands there too; a click shows the page.
- **The Chat**: Your messages stand in a tinted card. Replies appear as they are written, with colored code and Mermaid diagrams, and with their tokens when `display.showUsage` is on. Images in a reply aren't drawn here; the web app shows them.
- **Steps of a Reply**: When a reply uses tools or starts subagents, its steps are drawn as one tree in their place in the chat: a header with the model, tool count and time, the calls and what the assistant wrote between them along a single line, and the answer closing it. Each call shows what it did, its result and its time in columns; a running call has a turning circle and a live time, and reads or searches that succeed one after another share a row (`Read 6 files`), while anything that failed keeps its own. However often the agent looks after a command in the background, that takes one row. It scrolls with the conversation. Click a row or press `Alt+Up` to select it, and click it again or press `Enter` to open it. `←` closes the selected row, and on a closed one the part of the tree it is in: the steps before and after it become one row (`8 steps`), which `→` opens again. The whole reply folds on its first row.
- **Agents & Workflows**: Every agent is one row where it was started. While it is at work, the row has a turning circle and says what the agent is doing just now, and later how it went, with columns for its result, tool calls, cost and time. What it does and writes stays out of the chat: `→`, or a click on the `▸` of the row, shows its steps on a branch of their own and `←` puts them away, and `Enter` opens its chat full screen, from which `Esc` goes back. A workflow lists its steps, each as such a row. Steps that run at the same time run side by side and join again where a later step waits for them; steps still to come say what they wait for, and steps that never ran say `not run`. An agent or workflow you start in a new chat, before any reply, stands under `started by you`. With Show Thinking on, thinking is a row in its place in the reply; otherwise it stays closed.
- **Your Assistant**: [One lasting chat](web-desktop-and-remote.md#workspaces--100-webdesktop-parity) with an agent that also works between your messages. Its row is the first one in the list of chats, with how the last message begins and how many you haven't seen. `Enter` opens its chat, or sets it up the first time, and `→` opens its list, where you add something to keep an eye on, change it, say that it is done or let it go, pause the assistant, and open **Customize** with all of its settings. The menu (`Ctrl+K`) has all of these too, and a click on its name at the top of its chat opens the list. In its chat a line says when a day begins, and above a message it wrote by itself stands what it is about; click the underlined words, or press `Alt+Up` and `Enter`, to open the mail, the event, the date, the checks or the agent. The chat opens at the first message you haven't seen. `/retry` begins a branch in this chat and keeps what was there before; `/tree` shows the branches. While another chat is open, a line above the message box shows what it has written; a click goes there.
- **Failed Replies**: Under the reason is a row for each thing you can do about it: try again, choose another model, sign in or enter a key, or open the settings of the connection or of the agents. Click one, or press `Alt+Up` and `Enter`. They are gone once the chat goes on.
- **Chats That Wait**: A chat that waits for a signal or a time says so at its end, with the row **Go on now**, which you take in the same way.
- **The Agent's Browser**: Below the last steps that used the browser is the row **Show the browser**. It opens the chat in the web app with the page beside it, where you can [take the browser over](web-desktop-and-remote.md#workspaces--100-webdesktop-parity). When the agent can't go on without you, the chat ends with what it asks and the row **Open the browser**. While you have the browser, **Hand it back** lets the agent go on from here as well.
- **Talking While It Works**: What you send with `Enter` while a reply runs goes into it. The agent answers below your message, and what it was at, such as a command or an agent it waits for, goes on meanwhile. A message for after the reply is written in the window **Waiting to Be Sent** (`/queue`).
- **Messages from Other Devices**: A message sent to the open chat from the web app, a phone or a channel shows here as it starts, in the same card as your own. One that has to wait is in the queue above the message box until then.
- **Replies Nobody Asked For**: When another agent program goes on by itself, one muted line in place of a card says why, and the reply stands below it. See [Working With Another Agent Program](providers-and-models.md#working-with-another-agent-program).
- **Reopened Chats**: A chat looks the same when you open it again as it did when you left it: the order of each reply, its agents and workflows, tool results, and the notices and `!` command output shown between messages.
- **Search**: `Ctrl+F` also finds text inside closed rows, folded agents and the ends of long output. `Enter` opens the row the search is at, then goes to the next match.
- **Links**: A web or mail link in a reply opens when you click it. So does an address that stands in the text as it is, in a reply, your own message, the output of a command or a table, also when it goes on over several rows.
- **Tables**: Drawn as boxes up to the full width of the terminal, with long text wrapped inside its cells. When a table has more columns than fit, the last column says how many are missing (`+3`), and `Open full table` under it opens the whole table as a temporary Markdown file, or inside the app over SSH. Copying a selection leaves out borders and copies each table row once, with every column.
- **Code & Changes**: An edit shows what it changed right under its row: the file's own line numbers, removed and added lines on red and green, and the exact words that changed picked out brighter. The first 12 lines are shown, and `→` or a click on `show all` opens the rest. Reads and command output stay closed until opened, unless the call failed. Code in replies has line numbers and its language on a light tint, and long blocks fold. Copying gives only the code, without numbers or marks. Tool output is kept with the chat up to a size limit.
- **Message Box & Footer**: A message can have several lines. `@` completes the names of files, `Ctrl+V` pastes text and images, and long pasted text is folded. The footer shows the autonomy level (`Shift+Tab` changes it), how much the model reads, what the conversation cost so far (a click opens the usage history), the model, and `Ctrl+K` for the menu.

---

## Windows & Slash Commands

`Ctrl+K` (or `/menu`) opens the menu, where typing finds every window and all **73 slash commands**. `/help all` lists the commands.

### Windows

| Command | Window | What You Can Do |
| --- | --- | --- |
| `/settings` (`/config`) | **Settings** | All settings by section, with switches and sliders in place. **Decision Model** under Autonomy opens [the model that decides at `medium` and `high`](autonomy-and-permissions.md#system-one--jev-decision-engine-goodvibesjudgment--goodvibespolicy), with its key and fallbacks, how well it decides, and from how many decisions on you are told. **Models for Agents** opens [the models your agents can have](providers-and-models.md#models-for-agents). **Backup Models** and **Models by Difficulty** open [the models that answer besides the one of a chat](providers-and-models.md#backup-models-and-models-by-difficulty). **Background Schedules & Watchers** under Automation turns all schedules and file watchers off and on |
| `/model` (`/models`) | **Models** | The [models you pinned and those you chose last](providers-and-models.md#finding-a-model), then the providers, those that are ready first, and their models. `→` pins the selected model and takes that back. Typing searches in all of them, `Ctrl+R` loads the lists again, and the model you choose stays the default. With another agent program, the models that program lists for your account, and under **Model options…** what can be set for the one in use |
| `/providers`, `/login` | **Providers** | Sign in with a subscription (`openai-codex`, `github-copilot`), see the sign-ins of other agent programs (`claude-code`, `antigravity`, `codex`, ACP agents), enter an API key for any of the 54 built-in providers, which is stored encrypted, connect your own proxies and model servers, and see which model servers run on this computer |
| `/drivers`, `/driver` | **Programs** | Switch between GoodVibes itself and other agent programs (`claude-code`, `codex`, `opencode`, `muse`, `acp`, `antigravity`), and the one you choose stays the default; install (`i`) and update (`u`) Claude Code and Antigravity; open the [accounts and settings](providers-and-models.md#accounts-and-settings-of-a-program) of a program (`a`), which are also under `/settings`; import a program's conversations (`o`) |
| `/autonomy`, `/mode` | **Autonomy** | Choose the level: `off`, `low`, `medium`, `high`, `max` or `yolo`, which asks you to confirm it first |
| `/permissions`, `/rules`, `/exposure` | **Permissions** | See and remove the rules GoodVibes keeps, add and remove commands that never run, and see what the chat has read from outside and empty that list |
| `/diff`, `/changes` | **Changes** | See what changed in the folder, since the last commit or in this chat, stage and unstage it, undo single parts or files, delete a file that is new, comment on lines, and commit. The row above the files compares two Git branches of the project: which files differ, and their lines. In a folder you trust (`t`) Git hooks run on your commits; the window shows which one runs and stops it (`x`). See [Git hooks](security.md#git-execution-hardening-goodvibesvcs-git) |
| `/context`, `/compact` | **What the Model Reads** | How many tokens each part takes. `/compact`, or `C` in this window, shortens a long chat for the model. Your last question and the whole reply to it stay as they are, as long as something else can be shortened and the model has room for them. A line in the chat says so and opens like a step of a reply, with the summary the model reads. **Shortened Before** in the menu does so too, and brings back what was shortened. With another agent program, `/compact` lets that program shorten its own conversation |
| `/usage` (`/cost`) | **Usage** | Cost and tokens of the past 24 hours, 7, 30 or 90 days by program, model, day, project and conversation; own prices (`p`); leave a program out (`Space`) or a model (`x`). See [Usage History](providers-and-models.md#usage-history) |
| `/mcp` | **MCP Servers** | Browse, add (`Ctrl+N`), edit (`Ctrl+E`), remove (`Ctrl+D`), import `.mcp.json` (`Ctrl+O`), and reload (`Ctrl+R`) MCP servers; sign in to a server or give it a key when it asks for it (`Enter`), and sign out (`Ctrl+X`) |
| `/modules` | **Modules** | Search all 38 modules and turn them on and off |
| `/sessions` (`/ls`) | **Chats** | Search by title, model, branch and what was written (each chat shows how many of its messages match; `/search <words>` opens the list with these words), see the branches and messages of a chat, open another one, begin a new one (`Ctrl+N`), or import conversations of another agent program (`Ctrl+O`). `Ctrl+P` pins a chat above the others and `Ctrl+A` archives it, as in the web app, and the same key takes that back; `Tab` shows the archived ones, and a search finds them too. `→` opens a page for the chat, where you rename or delete it, move it to another project, compare it line by line with a chat that was forked from it or that it was forked from, or let it go on when it waits for something. The first rows open your assistant, **Move or Save a Chat** and **Rooms** |
| `/fleet` | **Fleet** | The agents at work, each below the one that started it. Open the chat of one, tell it something in the middle of its work, pause it, let it go on or stop it, bring the work of one with [a copy of the project](web-desktop-and-remote.md#agents-with-a-copy-of-the-project) into the project, and start another agent beside the chat, also with another model and on another machine. Claude Code, Codex, OpenCode and Muse that run in another terminal on a Linux computer with GoodVibes are listed from their start to their end. Those that have ended and the background services come on request. A click on an agent in the list above the message box (`F2`) opens it here |
| `/queue` | **Waiting to Be Sent** | The messages that go out when the reply has ended or the chat is no longer paused, in their order. Read one whole, change it or take it away, or write another with **Write a Message**. A click on the line above the message box that shows them opens it too |
| `/theme` (`/themes`) | **Themes** | Choose the colors, seen while you choose: 14 themes (`goodvibes-dark`, `goodvibes-neon`, `dracula`, `nord`, `catppuccin`, `tokyo-night`, `gruvbox`, `solarized-dark`, `solarized-light`, `one-dark`, `monokai`, `rosepine`, `github-dark`, `github-light`) and `auto`, which is `github-light` in a light terminal and `goodvibes-dark` in a dark one |
| `/effort` | **Reasoning Effort** | How long the model thinks: `none`, `low`, `medium`, `high` or `max`. It stays set; `auto` takes it back and leaves the level to the model. With another agent program, the levels its model has, kept for this conversation and as the last choice for that model |
| `/cluster` | **Your Machines** | Make a [group of your machines](web-desktop-and-remote.md#multi-machine-cluster-mesh--power-management), let another one in, see how each is linked and which projects it has, wake one that is off, connect or disconnect it, rename it, say whether it takes work, and take it out |
| `/ssh` | **SSH Hosts** | The computers you reach over SSH. `↑` and `↓` move, `Enter` chooses, and `Esc` goes back. `Enter` on a host opens its page, where you run a command, change the host or remove it, and the row below the hosts adds one. A host that shows a key GoodVibes doesn't know yet, or another one than before, stands there with its fingerprint, and nothing runs there until you trust it. Below the hosts stand the commands that run or have ended, each with its output as it comes, where you stop it, save all of its output or take it off the list |
| `/setup` (`/onboarding`) | **Setup** | Choose a provider, a model and a folder, step by step, as when GoodVibes starts for the first time |
| `/bookmarks` | **Bookmarks** | The parts of chats you kept: read, copy and remove them |
| `/help` (`/?`) | **Keys** | All keys, and the slash commands |
| `/memory`, `/knowledge`, `/skills`, `/hooks`, `/workflows`, `/schedules`, `/channels`, `/templates`, `/browser`, `/worktrees`, `/work`, `/checkpoint list` | A list of each | Typing searches the list, and beside it stands more about the selected item. `Enter` opens or uses it, `Ctrl+D` removes it, except a channel, a checkpoint and a skill that is a file, and `Ctrl+R` reads the list again. `→` opens an item with its whole text, which scrolls. The last row makes a new one: a memory, an entry, a hook, a schedule, a template, a worktree or a work contract. In `/browser` it opens a page, and among the checkpoints it keeps one of the files as they are now. In `/templates`, `Enter` opens the template: there you fill in what is asked for and put the text into your message, or change its name and its text. Before the text of another template is replaced, GoodVibes asks you. In `/memory` the text you type filters the list, and the row below it searches the memories for any of the words and for similar ones. In `/knowledge` an entry stands with its text, its other names, its links to other entries and when it was changed. In `/work`, `Enter` opens the contract. There you change its title and goal, reword, drop and add criteria, which gives it new rounds, add, change and delete its tasks, choose the candidates and run it, cancel it, and see how far its attempts are and what tokens and cost each used. Deleting it, there or with `Ctrl+D` in the list, stops its attempts and keeps their chats. `Enter` on an attempt opens it: all it said, why its result was refused and what it changed. There you compare it with another attempt, ask the Judge about it, take it and open its chat. In `/channels`, `Enter` opens the channel, where you choose who answers there, your assistant or a project, add your account and send a message. In `/schedules`, `Enter` opens the schedule with its switch and the history of its runs, which says why one failed. A new one runs once at a date and time, on days of the week, every so often, or by a cron line. In `/workflows`, `Enter` opens the workflow, where you run it, read its steps and see its runs: what each step wrote or why it failed, its chat, and what waits for you. There you approve or reject a step and cancel a run. `Ctrl+D` says what goes with the workflow and what still needs it, and deletes it. In `/hooks`, those that run right now stand at the top, where `Enter` stops one. On a hook, `Enter` shows when it is ended and changes that. In `/worktrees`, `Ctrl+D` shows which files, commits and submodule work are only in a worktree, and a second `Ctrl+D` removes it |

The menu also opens **Purchases**, which shows [what the agent buys](autonomy-and-permissions.md#purchases) and lets you confirm, decline or cancel it, with your cards, your shipping addresses and your limits for shops. Under **Cards** you add a card, store its number and its CVV, which are not shown while you type them, see what was bought with it, and delete it. The menu opens as well:

- **Move or Save a Chat**: [Move a chat](web-desktop-and-remote.md#moving-and-saving-a-chat) to another computer, save it as a file in your Downloads folder, or take one in from a file. You see how far it is, and can stop it. It goes on when you close the page.
- **Projects**: The folders you work in. Begin a chat in one, add a folder, or take a project off the list: its folder and its chats stay, and starting GoodVibes in the folder brings it back.
- **Rooms**: Ask several agents in one conversation: write `@` and the name of the one that should answer. Make a room, whose agents work in the project of the open chat, add agents to it or take them out, read what was written there back to the first message, and open the chat an agent answers in. These chats work at your autonomy level like every other one. A message you haven't sent yet stays in its room until you close the app.
- **Pull Requests and Issues**: Those of the open project at GitHub, GitLab, Forgejo, Bitbucket (which has no issues) and Azure DevOps, with the checks of its branch, except at Azure DevOps. Open or review one, make a new pull request or a new issue, enter the token for the service, or look at another repository. A new work item at Azure DevOps can be of any type its project has.
- **Watched Checks**: The branches whose checks GoodVibes watches, at GitHub, GitLab, Forgejo and Gitea. Add one, look at its checks now, open a check in the browser, or stop watching.
- **Issues on Jira**: Your open issues, and others that you look for with words, a key or JQL. Open one in the browser, and give it another status, as its workflow allows: where Jira needs something for that, such as a resolution, you are shown its fields. Make a new one of any type its project has, also a subtask, and enter the address and the token for your Jira. The fields that Jira demands for it, such as a component, stand below its title, and **Another field…** has the rest.
- **Issues on Linear**: The issues of all your teams, or of one, and those that you look for with words or the number. Give one another status, open it in the browser, make a new one for a team you choose, and enter your API key.
- **Board**: What is to be done, being done and finished. Put a card on it, or a pull request or an issue, move it to another column, change its text, take one or give it back, and delete it. What the agent puts there or changes shows up by itself.
- **Check-ins**: A journal of your days. Write how you are, read what you wrote before, back to the first entry, and delete what you don't want to keep. It is also in the settings, under Workspace.
- **Saved Links**: Web pages you or the agent saved, each with a note and tags. They are the bookmarks in the **Library** of the web app; the **Bookmarks** of the terminal app are the parts of chats you kept. Type to search them, open one in the browser, copy its address, change or delete it, and add a new one. It is also in the settings, under Workspace.
- **About You**: Your name, email address and time zone, and the notes about you. Add a note, choose whether the agent is told, delete one, and undo your last change. It is also in the settings, under Workspace.
- **Profile**: Your name, a few words about you and your links, a calendar of the tokens you used in the past year, your streaks, and the skills and plugins your agents used most ([more](providers-and-models.md#your-profile)). Your picture is chosen in the web app. It is also in the settings, under Workspace.
- **Proposed Skills**: What GoodVibes would like to keep as a skill. Read it, take it or turn it down.
- **Triggers**: What starts by itself when something happens. Make a new one that asks the agent for something or runs a command of yours, see which commands run for a trigger and stop one, take out what waits, read what it did and why something failed, let it do something else, or delete it. The commands that triggers can run are here too.
- **Remote Access**: Pair a phone or another computer with a code to scan, rename or remove those that are paired, stop lending a device to the agent, [reach this computer through a relay](web-desktop-and-remote.md), and add or remove the [addresses of your own web server](web-desktop-and-remote.md#your-own-web-server). It also lists your passkeys, which you remove there and make in the web app, and the keys other programs reach GoodVibes with: make one, which is shown once, put a new one in its place, or end it.
- **Tailscale**: Open GoodVibes to the devices of your Tailscale network, see everything on this computer that is open to them, and close one address at a time.
- **Cloudflare**: Reach GoodVibes under a name of your own domain: give it a key for Cloudflare, set up the name and the email addresses that get in, open and close the tunnel, and switch it all off.
- **Linked Computers**: Other computers with GoodVibes that chats can move to. Link one, enter its token, or end the link.
- **Measurements**: Send how long replies and tools took and how many tokens they used to a program of yours that takes OpenTelemetry, with its address and key, or save them as a file. Use of a model that GoodVibes did not see is added to the history here.
- **Cut Off or Not Delivered**: Replies, messages, notifications and other things that a restart cut off, or that failed at every try. Read what happened, have it done again, or leave it.
- **Copied Installation**: Only in a copy of an installation that goes on (`goodvibes backup import --mode clone`). Stop the assistant, schedules, watches and chat listeners that came with the copy on this computer, or let them run on both.
- **Keys and Passwords**: The names of what GoodVibes keeps encrypted. Store a key, with the address of the server it is for when that service can run on a server of your own, enter another one in its place, or delete it. Typing finds one by its name.
- **Speech Services**: What listens, writes down, answers and speaks when you talk with GoodVibes in the web app, on the phone or in the desktop app, [each part chosen for itself](web-desktop-and-remote.md#talking-with-goodvibes). Enter the key of a service, add [a speech server of your own](web-desktop-and-remote.md#your-own-speech-server), and choose the models, the voice and the speed. The terminal app itself makes no calls.

### More Slash Commands

- **Chats & Replies**: `/new`, `/clear`, `/switch` (`/resume`), `/rename`, `/delete`, `/fork`, `/tree`, `/undo`, `/redo`, `/retry`, `/rewind`, `/steer`, `/queue`, `/copy`, `/export`, `/search`
- **Agents & Other Computers**: `/fleet`, `/agent`, `/delegate`, `/hosts` (`/host`: [the computers GoodVibes runs on](web-desktop-and-remote.md#other-computers-hosts): go to another one, add, change or remove one, or choose where the terminal app opens)
- **Workspace & Checkpoints**: `/trust` and `/untrust` (trust the folder of the chat, or trust it no more), `/checkpoint [create|list|restore <id>]` and `/rollback <checkpointId>` (going back takes the files in all folders of the chat and the chat itself back: its messages from after the checkpoint are removed. One that you keep with `create` stays until you delete the chat, the others [for a while](web-desktop-and-remote.md#workspaces--100-webdesktop-parity)), `/worktrees`
- **Permissions & Secrets**: `/approve <id>`, `/deny <id> [why]`, `/secret` (sensitive arguments are automatically redacted from command history)
- **Plugins & System**: `/plugins` (`/plugin`: install, start, stop or remove one), `/panels` (`/panel`: open and use the pages plugins bring along), `/reload` (read plugins and lists again), `/tailscale`, `/bug`, `/status`, `/update` ([update GoodVibes](installation.md#updating); `/update check` only shows the installed and the newest version), `/quit` (`/exit`)

---

## Keyboard Shortcuts

You can give an action other keys in `~/.goodvibes/v4/keybindings.json`, which the terminal app reads when it starts:

```json
{ "version": 1, "overrides": { "palette.open": ["ctrl+l"], "modal.bookmarks": ["leader l", "f4"] } }
```

A key is a letter, a digit, a sign, `f1` to `f12`, `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `insert`, `delete`, `tab`, `enter`, `space`, `backspace` or `esc`. `ctrl+`, `alt+` and `shift+` go before it. `leader` stands for the first key of two, `Ctrl+G`. An empty list, `[]`, takes an action its key, and the list of keys leaves it out. The chat says at the start, and the list of keys (`?`) shows, when something in this file can't be used and when two actions have the same key. These actions can have other keys:

- **Screens**: `leader`, `palette.open`, `history.search`, `transcript.search`, `mode.cycle`, `fleet.toggle`, `work-tree.focus`, `editor.open`, `modal.models`, `modal.diff`, `modal.context`, `modal.bookmarks`, `modal.mcp`, `modal.setup`, `blocks.actions`, `secret.field`
- **Message box**: `composer.paste`, `composer.undo`, `composer.yank`, `composer.yank-pop`, `composer.kill-to-start`, `composer.kill-line`, `composer.kill-word-back`, `composer.kill-word-forward`, `composer.line-start`, `composer.line-end`, `composer.word-left`, `composer.word-right`
- **Moving**: `scroll.page-up`, `scroll.page-down`, `scroll.top`, `scroll.bottom`, `nav.move-up`, `nav.move-down`, `nav.move-left`, `nav.move-right`, `nav.next-field`, `nav.choose`, `nav.back`

The other keys inside a screen stay as they are.

### Everywhere & Message Box

On a Mac, `Alt` is the `Option` key, and the app names it so there. Terminal types signs such as `´` with it until you turn on **Use Option as Meta key** in its settings, under Profiles and Keyboard; in iTerm, set the Option key to **Esc+** in the keys of the profile. Over SSH, the app often can't tell which keyboard you have and says `Alt`.

With a keyboard layout of another script, such as Cyrillic, Greek or Hebrew, the keys with `Ctrl` and `Alt` are where they are on a US keyboard.

| Key | Action |
| --- | --- |
| `Ctrl+K` or `Ctrl+P` | Open the menu |
| `Esc` or `Ctrl+C` (while a reply runs) | Stop the reply; again ends another program at once |
| `Esc` (after the reply) | Stop what another program still does in the background, or what GoodVibes works on for more than a few seconds, such as an MCP server that starts slowly. The line above the message box says what that is |
| `Esc` or `Ctrl+C` (while a command typed with `!` runs) | Stop the command. While a reply runs too, `Esc` stops the command and `Ctrl+C` the reply |
| `Esc` or `Ctrl+C` (when nothing runs) | Empty the message box. `Ctrl+Z` brings the text back |
| `Ctrl+Z` | Take back what you typed, cut or emptied last |
| `Shift+Tab` | Go to the next autonomy level |
| `Ctrl+R` | Search what you wrote before |
| `Ctrl+F` | Search in the chat |
| `F2` or `Ctrl+O` | Show or hide the fleet |
| `Alt+Up` or click | Go into the steps of the replies (`↑/↓` move, `Enter` or a second click opens, `←/→` fold and unfold, `n` next problem, `y` copy, `s` save, `b` bookmark, `Esc` back) |
| `Alt+E` or `Ctrl+G E` | Write the message in your editor (`$VISUAL` or `$EDITOR`) |
| `Shift+Enter` or `Ctrl+J` | Begin a new line |
| `Ctrl+V`, `Ctrl+Shift+V` or `Shift+Insert` | Paste text or an image (of any size, with every program; Linux needs `wl-clipboard` or `xclip`; over SSH use your terminal's own paste, text only). With `--inline` and `--accessible`, paste with your terminal too: several lines stay one message and go out with `Enter`. With `--accessible`, `Ctrl+C` throws them away |
| `Ctrl+U` / `Ctrl+W` / `Alt+D` / `Alt+K` / `Ctrl+Y` / `Alt+Y` | Cut everything before the cursor / the word before it / the word after it / the rest of the line, put back what was cut last / what was cut before that |
| `Shift+Arrows` | Select text (`y` copy, `Esc` clear) |
| `?` (empty message box) | Show the keys |
| `y` / `a` / `w` / `A` / `n` (when you are asked for approval, empty message box) | Approve once / for this chat / for this project, which is this folder / always / deny |
| `o` (when the card says that the command runs without the network, empty message box) | Approve once, with the network for this one run |
| `N` (when you are asked for approval, empty message box) | Deny with a reason, which the agent reads |
| `Alt+D`, or a click on its row (when another chat asks for approval, empty message box) | Open the card of the other chat, with its name. The keys above answer it, and `Esc` puts it away again. It stays a row above the message box until then, so that what you type answers nothing by mistake. With `--accessible`, `Enter` on an empty line opens it |
| `d` (when you are asked for approval, empty message box) | Show all that is asked: the whole command, and every path it deletes. The keys above answer there too |
| A number or an answer, then `Enter` (while a question is open) | Answer it. An answer goes out as you typed it, also when it begins with `/`; `n` alone declines. `Esc` stops the reply, or `Ctrl+C` with `--inline` and `--accessible` |
| `Ctrl+S` or click (while the agent asks for a secret) | Go to the hidden field for the secret, and back to your message. With `--inline` and `--accessible`, `Enter` on an empty line does this. With `--accessible` it does so too when another program asks a question whose answer is a secret; `--inline` shows dots for that answer |
| `Ctrl+C` or `Ctrl+D` (empty message box) | Leave GoodVibes. What you copied last still goes on the clipboard. When that takes a moment, a line says so, and `Ctrl+C` stops it: the clipboard then keeps what it had |

### Two Keys, One After the Other (`Ctrl+G`)

| Keys | Opens |
| --- | --- |
| `Ctrl+G M` | Models |
| `Ctrl+G D` | Changes |
| `Ctrl+G C` | What the Model Reads |
| `Ctrl+G B` | Bookmarks |
| `Ctrl+G P` | MCP Servers |
| `Ctrl+G S` | Setup |
| `Ctrl+G E` | External `$EDITOR` |

### In Windows With a Search

What you type goes into the search, so every other action has a key with `Ctrl` or one of its own:

- **Every search:** `Ctrl+U` empties it · `Esc` empties it, goes back or closes the window · `↑/↓`, `PgUp/PgDn` and `Home/End` move · `Enter` opens or uses the selected row
- **Models:** `→` pins a model or takes that back · `Tab` / `Shift+Tab` show all, free, paid or subscription models · `Ctrl+G` groups them another way · `Ctrl+A` only those that are ready · `Ctrl+R` loads the lists again · `Ctrl+P` goes to Providers
- **Providers:** `Tab` shows all, subscriptions, those that are ready or those that are off · `Ctrl+O` goes to Models · `Ctrl+R` reads the list again · `Ctrl+X` signs out or removes the key · `Ctrl+Y` copies the address or the code of a sign-in
- **MCP Servers:** `Enter` sign in to the server, give it the key it needs, reconnect it, or try again to start it · `Ctrl+X` sign out · `Ctrl+Y` copy the link of a sign-in · `Ctrl+N` add · `Ctrl+E` edit, with its key or variables · `Ctrl+D`/`Del` remove, also a key or variable in the form · `Ctrl+O` import `.mcp.json` · `Ctrl+R` reload · `Ctrl+T` use new or changed tools of a server
- **Bookmarks & other lists:** `Ctrl+D`/`Del` remove · `Ctrl+R` read the list again

---

## Your Own Commands, Files & Other Computers

- **`!<command>`** — Runs `<command>` directly, as your own shell would (on the remote host with `--ssh`), and shows its output as it comes. It runs until it ends. A line says what runs and for how long, and `Esc` stops it with everything it started (`Ctrl+C` with `--inline` and `--accessible`). Leaving GoodVibes stops it too. A message or another command that you enter meanwhile waits for it.
  - The output goes along with your next message in the same chat, also when you leave that chat or GoodVibes before you write it. The agent gets a short output whole. Of a long one it gets the beginning and the end, with how much is left out and the file that holds all of it. When several long outputs go with one message, each is shortened further, and GoodVibes says so.
  - The screen shows up to 256 KB of an output, with the beginning and the end of a longer one.
- **`!!<command>`** — The same, but the output doesn't go to the agent.
- **`@path/to/file`** — Gives the agent a file of the folder along with your message. Any part of the path is enough: the list shows all files and folders it fits, without what `.gitignore` names, and `Tab` or `Enter` puts in the one you choose. A name with spaces stands in quotes, as in `@"my notes.md"`. When you type such a name yourself, write `\"` for a quotation mark in it and `\\` for a backslash. Files that are too long together go along with their beginning and their end. GoodVibes says so, and the agent reads the rest itself. Pictures, PDFs and Office files go along as the files they are, as in the web app.
- **`--ssh <destination>`** — Everything the agent does happens on that computer, such as `me@build.example.com:~/project`. It needs Python 3.6 or later; GoodVibes doesn't have to be installed there. GoodVibes answers itself there, without other agent programs, and what would touch this computer is off: `/diff`, `/checkpoint`, `/worktrees`, `/delegate`, `/mcp`, `/modules`, `/hosts` and `/reload`. A command there runs until it is done, however long that takes. When you stop it, it ends there with everything it started, and you are told if that could not be made sure. An output that is too long to be shown is kept on that machine until you leave GoodVibes, and the agent can read all of it. Keys, sign-ins and connections that you enter meanwhile are saved in the GoodVibes of this computer, as anywhere else. Files of any size are searched there. As on this computer, those with passwords and keys are left out, and so is what `.gitignore` and the like name.
