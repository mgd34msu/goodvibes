# Changelog

All notable changes to GoodVibes are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For earlier GoodVibes v3 history (through `v3.11.1`), see the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

---

## [4.4.0] - 2026-12-25

Claude Code, Codex, OpenCode, Muse, Antigravity and ACP agents now run in GoodVibes as they do in your terminal, with your own settings and sign-in. They decide themselves what to ask, and you see every request, question and plan. You can use several accounts with each, bring in the conversations you began there, and see what all of them used and cost.

GoodVibes' own agent buys things for you from the checkout to the order, reads passwords and keys as they are, and asks far less at `high` and `max`. The limit of 16 sources per session is gone, and more than 170 other faults are fixed.

### Added

- **Questions and plans from other programs**: Questions that Claude Code, Codex, OpenCode, Muse, Antigravity and ACP agents ask appear as cards, and your answers go back to them. A plan that Claude Code finishes is shown for your answer. Prompts of MCP servers and apps inside Claude Code and Codex are shown too, and so are requests from the helpers a program starts.
- **OpenCode 2**: Works alongside OpenCode 1.
- **ACP version 2**: GoodVibes also works with agents that speak version 2 of the Agent Client Protocol.
- **Antigravity**: Sign in from the terminal app, the web app or the phone, with a Google account, Gemini Enterprise, a Gemini API key or Google Cloud, and use every model your account has, each with its own thinking levels, and your own rules, skills and MCP servers. When a sign-in does not work, it says why. Antigravity can also be added as an ACP agent.
- **The models of your account**: In a conversation with Claude Code, Codex, OpenCode, Muse, Antigravity or an ACP agent, the model list shows what that program has for your account, with its own names and thinking levels, and nothing else. GoodVibes keeps the last list for each account, so it appears at once. `goodvibes drivers models <program>` prints it.
- **Several accounts for one program**: Use Claude Code, Codex, OpenCode, Muse, Antigravity and ACP agents with more than one account, for example a private and a work account, and choose the account above the models in the model picker. Codex accounts can share their conversations, settings and skills, each with its own sign-in. An account can be turned off everywhere or in one project. When the account of a conversation cannot be used, your message is not sent, and you see why and which accounts can go on with it.
- **Settings for each account**: Path, launch arguments, environment variables, limits and models of each account are set in **Settings → Providers**, or with `a` in `/drivers`. Secret values are stored encrypted, or read from 1Password when the program starts.
- **ACP agents from the public list**: Add an agent by choosing it there instead of typing its command.
- **Taking a conversation along**: You choose how much of it goes along when another program or account continues it. Files you attached are named to it with their path.
- **Options of a model**: A button beside the model name sets the thinking level, speed, context window and whatever else the program offers for that model: fast mode, the 1M context window and Ultracode in Claude Code, the speed in Codex, the agent that answers in OpenCode, and the options of ACP agents. On the phone they are under **All options**, in the terminal under **Model options…** in `/model`, and `Alt+↑` and `Alt+↓` in the web app step the thinking level. Your choices stay with the conversation on all your devices, and a new conversation starts with your last ones for that model. When a model does not have what you chose, or a program refuses it, your message still goes out and one line says so. When a reply of Claude Code did not run fast, it says why.
- **Long conversations with Codex**: Codex writes the summary of a long conversation while it goes on working, so you no longer wait for it. It begins when the model's memory is 85 % full, and needs Codex 0.164 or newer with OpenAI's own models. What your own Codex settings say about `features.async_compaction` counts.
- **Their own commands**: Type `/` to use the commands of the program you work with. `/compact` lets it shorten its own conversation.
- **Going on after a restart**: A reply of another program that an update, a crash or a restart cut off goes on by itself, unless you stopped it or it was waiting for your answer. Claude Code is also told which background work it lost, and goes on with what it waits for. You can turn this off in the settings.
- **Signing in to Claude Code**: Settings → Providers in the web app has a sign-in for it, with a Claude subscription, an Anthropic Console account or single sign-on. From a phone, or when no browser opens, you paste the code the page shows.
- **Signing in to Codex and ACP agents**: Codex takes a ChatGPT account in the browser, a code from another device or an API key. ACP agents offer their own ways, and signing out where they support it. A page an agent wants to open opens only after you agree.
- **When a sign-in is missing**: The conversation ends with a message and a button to sign in. An MCP server from your own Codex or Claude Code settings that needs a sign-in is named, with the choice to sign in, leave it out or stop the notice.
- **Signing in line by line**: `/login` also works with `--inline` and `--accessible`. It asks for codes, addresses and fields one after the other, and Ctrl+C cancels it.
- **Installing and updating Claude Code and Antigravity**: The settings, `/drivers` in the terminal and `goodvibes drivers install|update <program>` install them with the model providers' own installers, show when a newer version is out, and update them with their own updater or the package manager you installed them with. Where Google's installer does not work, GoodVibes keeps a copy of Antigravity for itself.
- **Suggested next message**: Claude Code can suggest what to say after a reply; Tab takes the suggestion over. Turn it on in the settings under **Suggest the next message**. It costs one more request on your plan each time.
- **Task list**: The steps a program keeps for itself are shown as the plan.
- **Pictures and files**: Attachments reach every program, also while it works. With a Word, Excel or PowerPoint file goes its text, so that every program can read it.
- **Retries and limits**: The reply says when a program tries a failed request again, and why. When Claude Code or Codex reaches a usage limit, you see which one and when it resets. The settings show Antigravity's limits too, once for Gemini and once for the models of other providers.
- **Importing conversations**: Bring what you began in Claude Code, Codex, OpenCode, Muse or an ACP agent into GoodVibes, read it there and go on in it. **Import conversations** is beside a project, in a new conversation and in the settings of each program, `Ctrl+O` in `/sessions` and `o` in `/drivers` open it in the terminal, and `goodvibes sessions import` does it from the command line. Conversations of all your accounts are listed, and each goes on with the account it came from. Each comes in once, and one you began in GoodVibes is shown as already here. GoodVibes goes on working while long ones come in.
- **Work in the background**: A line above the message box says what another program still does after its reply. Stop beside it, or Esc in the terminal, ends that work.
- **Replies a program begins by itself**: When a helper, a background command or a monitor makes another program go on by itself, its reply appears in the conversation as a turn of its own, with the reason above it. Codex now goes on by itself when a command or helper it left running has ended, and its work toward a goal shows as one reply. Your phone says a reply has finished only once the program's helpers are done.
- **Usage history**: See what every agent program and GoodVibes' own agent used and cost, by hour or day, program, model, project and conversation, in the web app, on the phone and in the terminal. All your accounts count, also one you have removed. The usage of several machines can be added up, and the same records are counted once. Beside its context display, a conversation shows what it used since it began.
- **Your own prices**: Set a price for a model, count a name like another model, or leave a model out.
- **Web pages without setup**: GoodVibes' own agent clicks and types on web pages in a browser of its own. It gets a page's text along with its controls, sees what is in frames from other sites, follows links into new tabs, and can answer the boxes a page brings up.
- **The agent buys by itself**: It goes from the checkout to the order, and you are asked once about each purchase. At `low`, `medium` and `high` it buys only what you confirm. At `max` and `yolo` it buys without an answer after 10 minutes, within the card's limit and your rule for the shop; what you decline is not bought. You change the waiting time under **Personal** → **Payments**. When the shop's total goes up, you are asked again.
- **Answering a purchase**: On the card in the web app, on the phone and in the terminal, by writing "confirm" or "decline" in the chat, or from your connected Telegram chat. A purchase that waits goes on after a restart or a change of the autonomy level, and schedules, workflows and `goodvibes run` ask and wait in the same way.
- **CVV and expiry date of payment cards**: Both are stored encrypted with the card, and you enter them only once. The Payments page says when a card has no CVV yet.
- **Search in your lists**: Notes, bookmarks and Home Assistant devices have a search field, and the lists show all of them.

### Changed

- **High decides on its own**: At `high` the decision model decides alone. It knows what you asked for in the conversation (passwords and keys are masked before it sees that), so a push or pull request you asked for simply runs. When it isn't sure, the agent is told why and finds another way. You get a card only for extremely serious damage that can't be undone, such as destroying production data or overwriting the shared history of a main branch.
- **Passwords and keys stay readable**: The agent reads passwords, keys, tokens and card numbers in files, output, pages and mails as they are, and can use them in files, commands and messages. Conversations show the same text on all your screens, and exports, shared links and sessions you hand over carry it too, so treat an export as you treat the session. A secret the agent asks you to type can be used as often as needed, also after a restart. Before, all of these showed `[REDACTED]`. Cards you stored for purchases are still never shown to the agent.
- **Logs without passwords**: Passwords, keys, tokens and card numbers are taken out of the service's log output, traces and support bundles.
- **Max shows no cards, except for purchases**: `max` runs everything else except what is on the `never-run` list, such as wiping the system, and what your own rules refuse. Outside tools, MCP servers and the browser follow the same rule. `yolo` is never stricter than `max`.
- **Medium and High without a decision model**: They now act like `max` instead of `low`. If a model is set but doesn't answer, you are told once, not for every command.
- **Schedules, triggers and other runs you don't watch**: Your level now means the same there as in a session you work in, also for the network. Only what would need your answer on a card is not run, and the run says so.
- **Deletions name the actual path**: At every level a deletion with a wildcard, a variable or another pattern in its path is not run. The same goes for `git clean -fd` without a path, and for Python, JavaScript, Perl, Ruby or PHP code in a command. The agent is told to look up the files and name them. `rm -rf dist` is fine. Cards show the full path of what would be deleted.
- **Your level sets the program's own mode**: Off plans, Low asks, Medium accepts edits, High uses the program's own reviewer where it has one, Max and YOLO give full access. The `never-run` list, GoodVibes' rules, your GoodVibes hooks and the decision model no longer stand in front of these programs; they still apply to GoodVibes' own agent. The table is in the [permissions guide](docs/autonomy-and-permissions.md#other-agent-programs).
- **Your own setup**: These programs load your settings, hooks, instructions, MCP servers, memory and environment, and run without GoodVibes' sandbox unless a managed policy requires one.
- **Claude Code and Antigravity, with caution**: GoodVibes now works with these two in a similar way to [T3 Code](https://github.com/pingdotgg/t3code), whose approach has, as far as we know, not led to banned accounts. Other tools that do it differently have had problems. More in the [providers guide](docs/providers-and-models.md#working-with-another-agent-program).
- **Subscriptions show only your account's models**: ChatGPT, GitHub Copilot, Qwen, Xiaomi, Z.ai, Kimi Code and OpenCode Go list the models your plan has. GoodVibes no longer adds others, and says why when a list cannot be read.
- **A model for each program**: The model and thinking level you pick are kept for the program they belong to, and no longer replace the default of GoodVibes' own agent. The model you used with a program before is carried over.
- **Changing level, model or program**: You can do this while another program works. It applies from the next message, and the conversation is kept. When it would end work the program still does in the background, that message is held back, and you see what would be lost.
- **Closing idle programs**: A program closes after some minutes without work, and its conversation goes on with your next message, also after a restart of GoodVibes. One that waits for your answer, still works in the background or has started a server that still runs stays open.
- **What a program has started**: Commands, servers and browsers another program started end with it, also when it crashes or GoodVibes ends.
- **Rewind**: Claude Code, Codex and OpenCode go back inside their own conversation. What Claude Code wrote into its memory in the part you take back is undone too.
- **Messages while it works**: GoodVibes' own agent stops its reply for a message you send with `/steer` or `Ctrl+Enter` and goes on from it at once, with everything it did so far. Claude Code and OpenCode 2 read such messages at once too, and commands they wait for go on in the background. Antigravity takes them into the running reply.
- **How Claude Code is run**: GoodVibes runs your installed Claude Code through Anthropic's Agent SDK. Its conversations carry the name of the session, also after you rename it, PDFs reach it as documents, its task list outlives a restart and `/clear`, and an MCP server that does not start is named in the reply instead of holding it up.
- **Signing in to another account**: Signing in to or out of Claude Code or Antigravity stops its running conversations first, so none goes on with the earlier account. They go on with your next message.
- **Your profile and instructions**: Claude Code and Antigravity get them as instructions instead of in front of your first message.
- **Antigravity's MCP servers**: Its first message waits until they have started, for 10 seconds at most, so that it can use them from the beginning.
- **The OpenAI-compatible address**: It answers only with GoodVibes' own agent, never through Claude Code or another program.
- **`/login codex` and `/login chatgpt`**: The first signs in to the Codex program, the second to ChatGPT for GoodVibes' own agent. `/login openai-codex` does the same as the second.
- **`/cost` and `/usage`**: They open the usage history. An unknown cost reads "No price" instead of $0.
- **Subfolders of a repository**: When your project is a folder of a larger repository, changes, staging, reverting, committing, rewinding and contracts stay inside that folder, and the rest of the repository is read-only for the agent's commands. A merge, rebase, cherry-pick, `git reset --hard` or stash that has to change files outside it fails there. New worktrees are put next to the repository instead of inside it.
- **Paused, killed and interrupted sessions**: They stay stopped after a restart until you start them again.
- **`goodvibes ssh exec`**: Everything from the first word of the command on goes to the other computer, a `--json` at its end too. When the command fails, GoodVibes ends with exit code 1.
- **`localhost`**: GoodVibes opens there instead of at `127.0.0.1`, because passkeys only work there. Your settings come along. The browser asks once more for notifications and the microphone.

### When you update

- Settings that had no effect in 4.3.0 take effect now. If you had switched the OS sandbox off, named a tunnel or picked a default provider for `/login`, look at them once in the settings.
- Payment cards you stored earlier keep 12/2029 as their expiry date until you store them again. Enter their CVV once under **Personal** → **Payments** for shops that ask for it.
- At `max` and `yolo` the agent now buys by itself when you don't answer within 10 minutes. Look at the limits of your cards and your rules for shops once.
- Sessions you paused in 4.3.0 go on once at the first start. After that they stay paused.
- Machines linked in a group: connect each link once more after the update, because 4.3.0 didn't store its address. A session can move with its Git state only between machines that both have the new version.
- Key storage: if an earlier `goodvibes backup export` moved the key of your saved secrets to the keychain, start GoodVibes once from a desktop terminal so that the service gets it back.
- Text that 4.3.0 saved as `[REDACTED]`, long mails it cut and bookmarks it shortened cannot be brought back. Calendar files imported with a wrong time zone have to be imported again.

### Fixed

#### Approvals and decisions

- **Allowed means allowed**: What you allow for the session, the workspace or always is not asked again there, at any level, also a command with a password in it. The card says what a longer answer covers, for example `example.com` or exactly this command. Saved rules stay as they are.
- **Fewer cards about ordinary commands**: Commit messages, pull request texts and searches that only mention a dangerous command, `cd` into a folder followed by more commands, simple `for` loops and `xargs`, `python -m pytest` and similar tools, ordinary Python and JavaScript scripts, patterns such as `*`, work in a worktree GoodVibes made, and MCP tools with an argument called `environment` or `commands` no longer look like something to ask about or refuse.
- **Backup decision models**: A backup model now also answers when the main one hangs or fails part of a long request, a hanging one is left out for a while, and its answers no longer count as a changed model. Saving the settings keeps the key and protocol of each backup model.

#### Conversations with GoodVibes' own agent

- **Stopped and failed replies**: Your message and what was done until then stay with the model. Before, it forgot them.
- **After a restart**: The model still knows which commands ran and what they printed.
- **Long pastes and results**: They reach the model whole. A message that can't fit isn't sent, and you see how large it is and how much fits.
- **Summaries**: Your own words go unchanged from one summary into the next, up to a tenth of what the model takes. Undoing a summary brings back the labels and output of the tool rows too.
- **Going back**: A checkpoint takes the same turns from the model as from the screen, and `/undo` after `/steer` undoes the whole turn.
- **Forks and branches**: Messages you left out stay out after a fork or a move, a fork keeps attached folders, and a message sent during a reply no longer disappears in a session with branches.
- **Length of answers**: New Claude models no longer stop after 4,096 tokens.
- **New chats without a model**: They use a provider you are signed in to.
- **Context display in the terminal app**: It uses the real size of the model.
- **Several ChatGPT accounts**: Each request carries the ID of its own account.
- **Helpers**: They start in the project's folder even when it is not in the last commit.
- **Session search**: It finds titles with umlauts and accents.

#### MCP servers, skills and plugins

- **Results of MCP tools**: Pictures, files, links and structured results reach the model and show in the conversation, also after a restart. When a model cannot look at pictures, the conversation goes on without them.
- **Servers with many tools**: All tools are available, also when a server lists them on several pages.
- **Servers that crash or hang**: They show why and are started again. After five failures in ten minutes a server stays off until you press **Reconnect**.
- **Saving an MCP server**: Only what you edited changes. A server keeps its sign-in when you rename it, and its old name when the new one does not work.
- **MCP servers of one project**: A server can be for one project or for all, and only those projects get its tools.
- **Skills of a project**: Each project has its own, plus your global ones. A skill whose file is gone leaves the list.
- **Trusting a plugin**: In the terminal app and on the command line it takes effect at once, and a plugin that stays off says why.
- **Rules of policy and hook packs**: They apply however a path is written, and their warnings show in the conversation.

#### The agent's files, commands and scripts

- **Files with passwords in them**: Writing or editing a file that holds a password no longer puts `[REDACTED]` in its place, also when a hook changed the call, and a plugin gets its stored text back as it wrote it.
- **Numbers and code that look like secrets**: Ordinary code, order numbers and numbers in tables no longer turn into `[REDACTED]`, and prompt templates keep their `{{placeholders}}`.
- **Working in your home folder**: Files that commands create or move there are kept. Before, they were gone when the command ended.
- **Text encodings**: An edit keeps the encoding of the file, so umlauts and accents in older files stay intact.
- **Undoing an edit**: It takes back only the agent's change and keeps lines you wrote later. When the two overlap, nothing is changed and the agent is told.
- **Edits limited to one function**: They stay inside it.
- **Programs in your home folder**: The agent's commands find Bun and others that are installed there.
- **Background commands**: The agent can read their output.
- **Searching**: A folder that can't be opened no longer ends a search, and the answer names it. The code search also finds code outside functions.
- **Scripts**: They see the output of a command that failed and can change the values they load. Whole numbers from Python and SQL stay exact however long they are, and long texts and lists are saved whole, or the script is told why not. A Python script that ran out of time no longer runs its command when you approve it later.
- **Files of MCP servers**: Pictures and other files that are not text reach programs unchanged through GoodVibes' own MCP server.
- **Links from your browser's history**: They reach the agent whole.

#### Git and changes

- **Rewinding with repositories inside your project**: Repositories and worktrees in it are no longer deleted. You are told which ones were left alone.
- **Commits of the agent**: They carry your name and email. Git also works in an agent's own worktree, in subfolder projects and in submodules.
- **Worktrees with new files**: They are kept, also when Git is set to hide new files.
- **git-crypt, Git LFS and other filters**: Files that go through them are stored and checked out correctly. When the program is missing, GoodVibes says so and commits nothing wrong.
- **File names with spaces, accents or quotes**: The Changes panel handles them.
- **Single changes**: They can be staged, unstaged and reverted in files with Windows line ends or other encodings, and after a rename.
- **Before the first commit**: The Changes panel shows all files as new. It was empty.
- **Changes window of the terminal app**: It shows every changed line and what is in new files, with correct counts.
- **`:wq` after `git mv`**: It commits a file you renamed and then edited.
- **Pull request lists**: They are complete for GitHub, GitLab, Forgejo, Bitbucket and Azure DevOps.

#### Claude Code, Codex and other programs

- **Costs of Claude Code**: Each reply shows what it cost. It showed the running total of the session. Stored costs are corrected once when the new version first starts.
- **Usage of Codex and Muse**: Every model request of a reply is counted.
- **OpenCode Go**: Its models work again; GoodVibes called an address that no longer exists.
- **Approval cards**: They show the full command, folder, files, address and reason, also after a reload or on another device, and offer only answers that take effect. Requests that come after a reply has ended, and those of scheduled runs, stay open until you answer.
- **Approved MCP tools**: A tool you approved in Claude Code or Codex runs instead of being refused a second time.
- **Lost conversations**: A program that crashed, was stopped by force or was replaced takes up its earlier conversation. A message it never received goes along with the next one.
- **Long conversations after a restart**: Codex and ACP agents get the time they need to open one again. When another Codex has it open, GoodVibes says so. Before, a new conversation could begin instead.
- **Messages sent while a program works**: Claude Code's answer to them is shown in the right place. A message that cannot be sent stays in the input box with the reason.
- **OpenCode**: Steering, rewind and usage work, replies can run longer than five minutes, and a failed start says why.
- **Stop**: The button reads **Stopping…** until the program has stopped, and pressing it again ends the program at once. A reply of Claude Code, Codex, OpenCode or Antigravity counts as stopped only when the program has ended it or is gone. Whatever it asks after you stopped it is refused. Stop and Pause are offered only for programs GoodVibes runs.
- **ACP agents**: The chosen agent and model are kept when a session is forked or changed, finished steps stay finished, and files attached in an editor reach the model.
- **Steps of Antigravity**: Its checklist appears as the plan, a command that failed is shown as failed, and the steps of its helpers no longer mix with its own. Notices, and that it shortens its conversation, appear in the reply.
- **Failed replies of Antigravity**: They looked finished. Now the reply says what went wrong, such as a limit that is used up and when it resets. After a lost connection it goes on by itself once.
- **Work after Antigravity's answer**: The reply stays open until its helpers and commands are done, and shows what they found. Token counts include what came from its cache, and the reply names the model that was used.
- **Edits of ACP agents**: The line numbers are those of the file, also when the same text stands in it more than once. When the place is not certain, none are shown.
- **Disk space of Antigravity**: What it unpacks at each start is removed again, also after a crash.
- **Silence**: A reply of Antigravity that has sent nothing for 15 minutes ends with an error instead of running forever, and so does one of Claude Code whose request has had no answer for 10 minutes.
- **Notices of Claude Code**: When it switches to another model or one of your hooks holds it back, the reply says so. After a switch the conversation shows the model it goes on with.
- **Programs that were not found**: Agents and the tools they need start also when GoodVibes runs as a service.
- **Restoring checkpoints**: Files are restored also when the running program cannot rewind its conversation.
- **Codex with an API key**: The account is shown as signed in. The list of programs says "not known" when a program hasn't told yet, instead of "not signed in".

#### Chat in the web app

- **Following a reply**: The chat stays at the newest message until you scroll up, and the end of a reply is fully visible. A conversation opens at its last message, and searching no longer moves the chat while you scroll.
- **Drafts**: Each session keeps its own, with its files, also after a reload or when sending fails.
- **Attachments**: Long text files and the text of Word and Excel files reach the model whole, or you are told they are too large. You can attach any number of files, up to 10 MB per message, and "Regenerate" and "Edit & resend" send them again.
- **PDF and Excel previews**: PDFs show their real text, and one that can't be read says so. Spreadsheets show every row, with empty cells in their place.
- **Search in a conversation**: Each match is scrolled into view.
- **Japanese, Chinese and Korean**: Enter confirms a word without sending the message.
- **New versions**: The web app notices when GoodVibes was updated and offers to load the new version.
- **Settings on a phone**: They fit the screen.
- **Artifacts and share links**: "Copy" copies, also when GoodVibes is opened over plain http.

#### Terminal app and command line

- **Reconnecting**: Open windows, in the web app too, connect again by themselves after GoodVibes restarts.
- **Built-in terminal**: Prompts, typing and progress appear as they arrive.
- **Pasted text**: It keeps its line breaks.
- **Undoing the first turn**: `/undo` and `/retry` work on it too, files included.
- **`--continue` and `--resume`**: They use the model and program you name.
- **Sessions of another project**: A window that shows one uses that session's folder everywhere.
- **Trusting a folder**: Ctrl+D at the question means No and closes the app.
- **Settings that did nothing**: The sandbox, memory, metrics, voice, the provider `/login` opens and the tunnel address now do what they say. "Voice & Companion Controls" is now two switches, "Voice" and "Paired Devices".
- **`--allowed-tools` and `--disallowed-tools`**: For GoodVibes' own agent, a tool you allow isn't asked about, and one you disallow stays off at every level, YOLO included.
- **`goodvibes --inline`**: It ends when its window is closed.
- **Stars in replies**: Every `*` that doesn't mark bold or italic text is shown.
- **`goodvibes web --port … --open`**: It opens the GoodVibes that is already running.
- **Plugins**: `goodvibes plugin build --out` replaces only files of an earlier build, and `goodvibes plugin init` names files that are already there and stops, instead of overwriting them.
- **Exit codes and options**: They match the documentation, and `/update` shows the version you run.

#### Service, backups and API

- **Lost sessions**: They are kept when another program opens the GoodVibes database. Commands such as `goodvibes doctor`, run over and over, no longer crash the service.
- **Backups**: A backup is checked completely before an import changes anything, and an import that is cut off leaves either the old data or the new. Exporting one leaves the key of your saved secrets where the service can read it. `goodvibes backup` works in the downloaded program, where it wasn't available.
- **Attaching a folder**: It no longer stops the running reply, and counts from the next one on.
- **API connections**: They stay open while the model thinks or a command runs. Each program gets only the reply to its own message, and hanging up ends only that one. Failed, cancelled and cut-off replies are reported as such, and a signal that arrives twice counts once.
- **Editors**: Closing one no longer cancels a reply you started in the web app.
- **Installation from source**: Its background service starts, and uses your `GOODVIBES_HOME`.

#### Workflows, schedules, CI and contracts

- **The right project**: Workflows, schedules, triggers, watchers and CI repairs run in the project they were made or started in, and their rows show it.
- **Long jobs**: Scheduled jobs and workflow steps may take as long as they need. Only one that gives no sign of life for 30 minutes is stopped. It was 10 minutes for any job.
- **Workflows after a restart**: They go on once their MCP servers are connected, without repeating finished steps.
- **CI**: It counts as passing only when every check has passed, with commit statuses and jobs still to come.
- **`goodvibes workflows run --wait`**: It returns an error when the run fails, and follows `--timeout`.
- **Watchers**: File watchers keep working when an editor replaces the file, and "Poll Now" and "Check" show what they found.
- **Contracts**: They accept deletions and large changes, let you pick any good attempt and end the others then, and go on after a restart.
- **Schedules**: One missed while the computer slept runs once when it wakes. "Create Cron Schedule (UTC)" uses UTC, and each row shows its time zone.
- **Triggers**: You can attach a command you have granted to a trigger.

#### Mail

- **Sending**: Mail goes out through your connected account, exactly as you wrote it. With several accounts you choose one. Replies to senders with a name go out too.
- **Inbox**: "Sync Inbox" fetches the mail of every connected account and names any that fail. The inbox shows only received mail; sent mail, drafts and archived mail have their own buttons, and Gmail mail is in the folder Gmail has it in.
- **Complete mail**: Long mail from IMAP accounts is fetched whole, with its own date, and Outlook accounts get every new mail, also when many arrive at once. Accents in subjects, names and file names arrive correctly.
- **Waiting for a mail**: Only one that arrives after you began to wait counts.

#### Calendar

- **Times**: New events suggest a time on your own clock, events from Outlook and other calendar files show at the right time, and all-day events on their own date.
- **Repeating events**: Deleting one asks whether you mean that date or the whole series, and a series is deleted together with its moved dates. Cancelled events are marked.
- **Changes by the agent**: It can move or change an event kept in GoodVibes instead of adding a second one.
- **Syncing**: Outlook calendars load completely, with the dates of repeating meetings, and large CalDAV calendars sync. Events deleted at their source, or of an account or feed you removed, disappear, and one already deleted at Google or Microsoft can be deleted here.

#### Web pages and purchases

- **Forms**: Enter in a field sends the form. The agent chooses from a list by the text it shows, and gets an error when the choice isn't there.
- **Order numbers**: They and page addresses are no longer refused as card data.
- **Card limits**: Every order that was sent counts. One that wasn't placed can be taken out under **Personal** → **Payments**.
- **Stored cards**: They show as stored, and typing the CVV with the card no longer gets the card refused.
- **Card details in the agent's browser**: What the agent filled in stayed in plain text in the profile of its browser. It is no longer written there, and what earlier versions left is removed when that browser next starts.
- **Bank checks**: A purchase that waits for your bank can no longer be approved again and sent twice, and the chat tells you that the bank wants to check it.
- **Carts and checkout steps**: Buttons such as "Add to cart" and "Continue to payment" are no longer blocked as something that can't be undone.
- **Purchases with a decision model**: The agent can buy when a decision model is set. The model has no say in what is bought.

#### Notes, memory and profile

- **Your profile**: Saving it changes only the fields you edited. Your phone number and other names stay.
- **Notes with similar titles**: "C++" and "C#" no longer overwrite each other.
- **Combining notes and memories**: Those too long to combine stay as they are instead of losing text.
- **Bookmarks**: They keep the whole link, without tracking and sign-in data, and are found by words with umlauts and accents.
- **Occasions**: Notes you emptied stay empty, and you are reminded of dates that only mention your name, such as your wife's birthday.

#### Phone, other devices and voice

- **Your phone, sign-ins and linked machines are you**: Writing to a session from a paired phone, a share link, SSO or a linked machine no longer locks it to reading, lowers its autonomy level or counts your words as untrusted content. The level you pick for a machine link is still the upper limit for sessions started over that link. Sessions that were locked are unlocked when the new version first starts. They keep the level they were lowered to until you raise it.
- **Reading never locks a session**: A session can read from as many websites, mails, MCP tools and other places as it needs. The limit of 16 is gone, and sessions it had locked to reading are unlocked when the new version first starts.
- **No extra questions after reading**: What a session has read no longer causes an approval, a refusal or a restart of its program. Every action is decided as in a session that has read nothing: `low` asks before everything except reading, and on `medium` the decision model still asks about what it sees as going out.
- **Buying what the agent has read about**: A purchase is no longer refused because its shop, item or total also stands on a page or in a mail the agent has read, which was the case in most shops.
- **Saving while a session has read something**: Bookmarks, check-ins, templates, occasions, your profile, SSH hosts, Home Assistant, issues and pull requests can be saved and created again. They were refused as soon as a session had read a web page.
- **Steering and triggers after reading**: A message you send into a running reply reaches it directly, and your triggers start on a session's messages, also after the session has read a web page.
- **Approvals from your phone**: A phone paired with `goodvibes pair` can answer approvals and change settings. Phones paired earlier get the same once. To pair one that can only chat, untick approvals in **Places**.
- **Notes from your phone**: Memories, knowledge and room messages you write from a paired device are saved as yours. Earlier ones are corrected.
- **Relay connections**: One that dies is noticed and made again, and your message is sent once.
- **Large sessions on other devices**: They open with the newest messages first, and older ones load as you scroll up or search.
- **Voice**: Replies are spoken to their end, and the microphone button records on the device you are using.
- **Tailscale**: `goodvibes remote discover` shows its real state.
- **Cloudflare**: The buttons no longer fail with "Expected object, received array". "Update Ingress" leaves the tunnel's other hostnames and settings alone, and "Update Policy" and "Update App" change only what you edited.

#### Your other machines

- **Moving a session to another machine**: It arrives in its own project, with its Git state, all its folders and every changed or new file, pictures and other binary files too. A session that is still working moves once its work is finished, and until then **Keep It Here** calls the move off. There it can go on editing files, running commands and starting agents, at that machine's level. A lower level you set on the session goes with it, and the level picked for the machine link stays the upper limit.
- **Links between your machines**: They come back by themselves after a restart, a sleep or a lost connection. The list shows a machine that can't be reached right now.
- **Agents on another machine**: An agent you send to another machine of your group runs at the lower of the two machines' levels, High included, so it can edit files and run commands there. When it or a workflow step waits for your answer there, you see that here, with the name of the machine. An agent whose session has read many long pages can be sent too.
- **Stop and Pause for work on another machine**: They reach agents and workflow steps there. A machine that is away is told as soon as it is back, and the conversation says so until then.
- **Failed steps**: A workflow step that failed or was lost on another machine isn't run a second time on this one.
- **Schedules in a group**: Those you made on a machine that doesn't lead the group run too, once each. Before, they never ran.
- **`never-run` rules in a group**: A machine that joins keeps its own rules and gets those of the group, and the other machines get the rules it brings.

#### Slack, Discord and other channels

- **Only your account writes from Slack and Discord**: A Slack or Discord channel without a list of account IDs let everyone in that channel give GoodVibes work, and Slack's webhook did so even with a list. Now only accounts you have added can write, on every way a message arrives. The same goes for WhatsApp set to accept any number.
- **Adding your account**: Setting up such a channel shows a code. Send it once in the channel from your own account and GoodVibes remembers that account as yours. Entering your account ID works too. **Channels you already have on Slack or Discord without account IDs take no messages until you do this**. Their other settings stay, and the channel says what to do in the web app under **Places** → **Channels** and in the terminal app under `/channels`.
- **Messages you send from a channel**: What you write from Slack, Discord, Telegram, WhatsApp or ntfy, and what you type or say to Home Assistant, runs at your level, as if you typed it in the terminal. It no longer locks the session to reading, counts as untrusted content, is held back or stops a running agent. Sessions that such messages had locked are unlocked when the new version first starts, and run at your current level.
- **Starting a second Telegram channel**: It no longer takes over the sender list of the first one.
- **Telegram messages**: One with a card number in it, or with few digits, is no longer dropped.

---

## [4.3.0] - 2026-12-24

The terminal app draws every reply in a new way: one connected work tree with agents and workflow steps on their own branches, results in columns, edits shown as colored changes, and tables you can read in full. A session looks the same when you open it again as it did when you left it. This release also fixes image and text paste, and approvals that `high` and `max` asked for when they should not have.

### Added

- **Work tree in the transcript**: Each reply that uses tools is drawn where it happened, with one row per call showing what it did, its result and its time. A running call has a turning circle and a live time. Reads and searches that succeed one after another share a row; anything that failed keeps its own.
- **Agents and workflows as branches**: Every agent and workflow step has its own branch inside the one that started it, with result, tool calls, cost and time in columns. Steps that run together are drawn side by side and join where a later step waits for them. Steps still to come say what they wait for, and steps that never ran say `not run`. `Enter` opens an agent or step full screen and `Esc` goes back.
- **Selecting and opening rows**: Click a row or press `Alt+Up` to select it, then click again or press `Enter` to open it. `n` goes to the next problem, `y` copies, `←` and `→` fold and unfold.
- **What an edit changed**: Edits show the file's own line numbers, removed and added lines on red and green, and the exact words that changed. The first 12 lines are shown and the rest opens on request.
- **Full tool output**: Any call can be opened to see all it gave back, also after the session is reopened. Output is kept with the session up to a size limit, with secrets removed.
- **Tables**: Drawn as boxes up to the full width of the terminal, with long text wrapped inside its cells instead of cut off. When columns do not fit, `Open full table` opens the whole table as a Markdown file, or inside the app over SSH.
- **Code in replies**: Line numbers, the language and a light tint. Copying gives only the code.
- **Search in closed rows**: `Ctrl+F` finds text inside closed rows, folded agents and long output, and opens the row it is in.
- **Links and checklists**: Web and mail links in a reply open when clicked, and checklists are drawn as checklists.
- **Messages from other devices**: A message sent to the open session from the web app, a phone or a channel shows in the terminal as it starts.

### Changed

- **Reopened sessions**: The order of each reply, its agents and workflows, tool results, thinking, notices and `!` command output are kept with the session and drawn the same way when it is opened again, also in a terminal app connected from another machine. Sessions from earlier versions open as before, with what was stored for them at the time.
- **Finished work scrolls away**: The work tree is part of the conversation and scrolls with it, instead of staying at the bottom of the screen after the reply ends.
- **Thinking**: With Show Thinking on, thinking is a row in its place in the reply. With it off, it is one closed row that can be opened.
- **Handing a session to another machine**: Tool output, the order of each reply, its agents and workflows, and the notices shown in the session go along.
- **Files that commands send out**: When a command on `high` or `max` uploads files or copies them to another machine, they are compared with text the session read outside, and you are asked only when one holds a passage of it. Of a folder, only the files written since that text was read are compared. Data written in the command itself, as with `curl -d`, is compared more strictly: an address or a few words in a row that also stood in that text are enough to ask, and so is a source that was too long to keep whole.
- **Links that name another address**: When a link's text looks like a web address other than the one it opens, the real address is shown beside it.
- **Copying from the terminal**: Copied text leaves out borders, line numbers and tree lines, keeps blank lines, and copies each table row once with every column.

### Fixed

- **Paste**: `Ctrl+V`, `Ctrl+Shift+V` and `Shift+Insert` paste text and images again. Linux needs `wl-clipboard` or `xclip` to read images.
- **Approvals on `high` and `max`**: After a session had read a web page or other outside text, ordinary commands, file edits and lookups asked for approval. Having read such text no longer holds these up at those levels; it is asked about only before something is sent out that could carry the text. What `high` and `max` ask about for other reasons is unchanged.
- **Network access approved once**: A command approved once with network access now gets it.
- **Tool calls from OpenAI models**: Optional fields are no longer filled with invented values, which made some calls fail.
- **Messages that could not be sent**: When sending from the terminal app fails, the text and images return to the input box. Images in one message can be 10 MB together, as in the web app.
- **Long sessions**: A session with about a thousand tool calls or more opens whole. Its last replies were missing.
- **Deleted queued messages**: A message taken out of the queue leaves the transcript right away.
- **Agents started first**: `/delegate` in a new session shows the agent in the transcript, not only in Fleet.

---

## [4.2.6] - 2026-12-22

Patch release raising and surfacing the built-in agent's tool-call round limit, wiring CLI `/compact` to in-place structured compaction, making external-agent network-isolation approvals honest across all surfaces, preserving and auto-reconnecting offline MCP servers across daemon restarts, bundling `goodvibes-daemon` inside desktop installers, swapping `@goodvibes/plugin-sdk` during auto-updates, fixing supervisor detection and workflow `--wait` timeouts, and eliminating git SHA false positives in card redaction.

### Added

- **Configurable Built-In Agent Max Tool Rounds (`packages/driver-core`, `packages/driver-native`, `apps/daemon`, `apps/web`, `apps/cli`)**:
  - Raised the default native driver `maxToolRounds` from `24` to `200`, added a live `agent.maxToolRounds` setting (`0` = unlimited, `1–1000`) editable in WebUI Settings and the CLI/TUI Settings modal without restarting the daemon, and surfaced an explicit limit-reached notice (`hitToolRoundLimit`) instead of silently reporting a truncated run as completed.
- **Offline MCP Server Visibility & Automatic Background Reconnection (`apps/daemon`, `apps/web`, `apps/cli`)**:
  - Persisted MCP servers that fail to connect at daemon startup are no longer silently dropped: the daemon logs a warning, tracks `reconnecting`/`offline` status and `lastError`, surfaces them in `mcp.servers.list` across WebUI (`PlacesView`), CLI (`goodvibes mcp list`, `/mcp`), and TUI, schedules bounded exponential-backoff background retries (`5s -> 60s`), and exposes `mcp.servers.reconnect` (`goodvibes mcp reconnect <id>`, `/mcp reconnect <id>`, WebUI Reconnect button, TUI Enter).
- **Bundled Daemon Sidecar Inside Desktop Installers (`.github/workflows/release.yml`, `apps/desktop`)**:
  - Packaged `goodvibes-daemon` as a Tauri `externalBin` sidecar inside Linux (`.AppImage`, `.deb`) and macOS (`.dmg`) desktop install images so standalone desktop installs can start and connect to a local daemon out of the box, with CI bundle verification checks and `~/.goodvibes/v4/runtime` candidate discovery in `daemon.rs`.

### Fixed

- **CLI `/compact` In-Place Structured Compaction (`apps/cli`, `apps/daemon`)**:
  - Replaced `/compact`'s ad-hoc new-session 12-message/180-char truncation with the daemon's real `session.compact` RPC (saving a restorable pre-compaction snapshot) and added optional `focus` instruction support to `session.compact`.
- **Honest External-Agent Network Approval UI (`packages/contracts`, `packages/kernel`, `apps/daemon`, `apps/web`, `apps/cli`)**:
  - Restricted `networkIsolated: true` and the **"Approve Once (Offline)" / "Approve Once (With Network)"** controls strictly to sessions where GoodVibes actually enforces per-command network isolation (`native` driver with OS containment active), and added `networkIsolationUnavailable: true` with an explicit warning and honest **Approve Once / Deny** controls across WebUI (`ChatView`, `WorkView`) and TUI for external agents and unconfined host execution.
- **Accurate Supervisor Detection, `goodvibes daemon` Self-Relaunch & Auto-Updater `sdk/` Swap (`apps/daemon`, `apps/cli`)**:
  - Stopped trusting inherited `INVOCATION_ID` / `NOTIFY_SOCKET` / GUI terminal `XPC_SERVICE_NAME`; `isDaemonSupervised` now verifies `GOODVIBES_SUPERVISED=1`, `SYSTEMD_EXEC_PID === String(pid)` on Linux, or `XPC_SERVICE_NAME === 'dev.goodvibes.daemon'` on macOS, strips inherited supervisor env vars on detached spawns, and updates `goodvibes daemon` to cleanly self-relaunch when unsupervised.
  - Updated `archive-extract.ts` and `DaemonAutoUpdater` to extract and atomically swap `sdk/` (preserving `sdk.previous`) alongside `web-dist/` during self-updates.
- **Long-Running Workflow CLI/TUI Execution (`apps/cli`, `scripts/`)**:
  - Updated `goodvibes workflows run --wait`, `/workflows run --wait`, and the TUI Workflows Inspector to start via `workflows.start` and poll `workflows.runDetail` without hitting the 30-second default RPC timeout.
- **Git SHA-1/SHA-256 False-Positive Card Redaction (`packages/redaction`)**:
  - Excluded canonical mixed-hex SHA-1/SHA-256/SHA-512 digests from payment-card Luhn matching so clean git commits and handoff bundles never randomly fail closed with `HandoffSecretDetectedError`.

---

## [4.2.5] - 2026-12-22

Patch release adding governed payment agent tools, 3-way passkey step-up scoping, persistent channel listener settings, one-time workspace folder trust, non-breaking `protocolVersion: 1`, unsupervised auto-update self-relaunch, packaged Tauri v2 desktop install images (`.AppImage`/`.deb`/`.dmg`), distributable `@goodvibes/plugin-sdk` release packaging, full owner UI wiring, and bidirectional RPC checks in CI.

### Added

- **Governed Payment Agent Tools (`modules/mod-payments`, `modules/mod-browser`, `apps/daemon`)**:
  - Registered 8 owner-session-bound agent tools (`payments_profiles_list`, `payments_addresses_list`, `payments_checkout_verify`, `payments_checkout_reprice`, `payments_window_open`, `payments_window_status`, `payments_window_fill_card`, `payments_window_submit_order`) backed by the existing fail-closed taint, spend-cap, approval-window, and live card-redaction handlers, and updated `mod-browser`'s "Place order" refusal message to name those exact tools.
- **One-Time Workspace Folder Trust (`packages/kernel`, `modules/mod-skills`, `apps/daemon`, `apps/web`, `apps/cli`)**:
  - Added core migration v6 (`trusted_workspaces`, grandfathering all existing registered projects on upgrade) and `workspace.trust.{status,set,list}` RPCs.
  - Kept `~/.goodvibes/v4/skills/`, installed skill bundles, owner DB skills, and built-ins always auto-approved, while prompting once per unseen workspace directory across WebUI, interactive CLI/TUI, `/trust`/`/untrust`, `goodvibes trust`/`untrust`, and `--trust` for headless `goodvibes run`.
- **Packaged Desktop Install Images & Distributable `@goodvibes/plugin-sdk` (`apps/desktop`, `scripts/`, `.github/workflows/release.yml`, `apps/cli`)**:
  - Configured Tauri v2 bundling with GoodVibes app icons and added Linux (`.AppImage` / `.deb`) and macOS (`.dmg`) desktop install image builds to `.github/workflows/release.yml` and `SHA256SUMS.txt`.
  - Built and packaged `@goodvibes/plugin-sdk` (`dist/index.js`, `dist/index.d.ts`, `package.json`) into every release archive (`~/.goodvibes/v4/runtime/sdk/` via `scripts/install.sh`) and as a standalone `goodvibes-plugin-sdk-v4.tgz` GitHub Release asset, with `goodvibes plugin init` automatically copying/referencing local SDK types offline.
- **Non-Breaking `protocolVersion: 1` Handshake & Bidirectional RPC CI Check (`packages/contracts`, `packages/client-runtime`, `apps/daemon`, `scripts/`)**:
  - Added `PROTOCOL_VERSION = 1` / `MIN_COMPATIBLE_PROTOCOL_VERSION = 1` on `/health` and WebSocket `snapshot` frames without blocking backward-compatible minor/patch differences.
  - Extended `scripts/rpc-surface-check.ts` with a bidirectional AST check that fails CI if any literal client RPC call targets an unregistered method.

### Fixed

- **3-Way Passkey Step-Up Scope & OIDC Blank-Allowlist Guard (`apps/daemon`, `modules/mod-remote-access`, `apps/web`)**:
  - Added 3-way `remote.stepUpScope` (`off` default / `relay` / `all-remote`) across HTTP, WebSocket, MCP, preview, and auth routes plus WebUI selector in `PlacesView.tsx`.
  - Added explicit `openToAllVerifiedAccounts` warning in `auth.oidc.configure` / `auth.oidc.status` and required explicit confirmation in `OidcSsoControls.tsx` before saving OIDC with blank email and domain allowlists.
- **Persistent Channel Listener Settings (`modules/mod-channels`, `apps/web`)**:
  - Persisted `allowedSenderIds` and `quarantineNonOwner` in SQLite (`mod_channel_profiles` migration v2), hydrated them on restart in `restoreEnabledListeners()` across Telegram, Slack, and Discord, and reflected them in `PlacesView.tsx`.
- **Unsupervised Auto-Update Self-Relaunch, Workflows CLI & Checkpoint Restore (`apps/daemon`, `apps/cli`, `packages/vcs-git`)**:
  - Stamped `GOODVIBES_SUPERVISED=1` on generated `systemd`/`launchd` units; unsupervised daemons now stop cleanly and detached-relaunch the swapped binary instead of exiting dead on `EX_TEMPFAIL`.
  - Switched `goodvibes workflows run` to non-blocking `workflows.start` by default (with `--wait` opt-in).
  - Added atomic rollback to the pre-restore safety snapshot if single-repo checkpoint checkout fails mid-restore.
- **Remaining Owner UI Controls, Plugin Packs, Push Deep-Link & macOS CI Stability (`apps/web`, `apps/cli`, `packages/tools-core`, `docs/`)**:
  - Wired Owner Notes & Undo, Occasion Plans/Travel, Email Reply Expectations, GitHub PR Review, Fleet Pause/Resume, and Cluster Placement controls across WebUI, `/delegate`, and the `delegate` agent tool.
  - Fixed `goodvibes plugin init --kind skill|hook-pack|policy-pack` and `plugin pack` for non-code bundles, enforced `manifest.json` `minRuntimeVersion` at load time, deep-linked failed-turn push notifications in `sw.js`, removed the unserved `/api/artifacts/` branch in `MarkdownMessage.tsx`, rejected plain-HTTP chunked handoff cleanly in `SessionOpsPanel.tsx`, eliminated the macOS FSEvents double-event race in `worker-storage-and-hot-reload.test.ts`, and documented single-daemon native sessions + auto-update/protocol versioning in `docs/architecture.md`.

---

## [4.2.4] - 2026-12-21

Patch release making user-placed and user-installed skills work immediately without manual approval, fixing standalone OIDC user revocation, scoping plugin file/exec APIs to the calling session's project, hardening boot-order outbox draining and detached CLI daemon startup, fixing workflow timeouts and session handoff on real repositories, fixing subdirectory/attached-repo checkpoint restores and preserved worktree discard, and wiring remaining owner UI controls.

### Fixed

- **User-Placed & User-Installed Skills (`modules/mod-skills`, `apps/daemon`, `apps/web`, `apps/cli`)**:
  - Auto-approved all user-placed disk skills (`.goodvibes/skills/`, `.agents/skills/`, `~/.goodvibes/v4/skills/`, `extraRoots`), owner `skills.upsert` skills, and user-installed enabled skill bundles (`trusted` and `limited`) immediately on discovery, edit, and install, while keeping agent auto-curated proposals (`skills.proposals.*`) strictly quarantined until promoted.
  - Added schema migration v3 promoting legacy pre-v4.2.4 disk-backed `'draft'` rows to `'approved'`, served live on-disk edits without demoting back to draft (keeping secret-literal and symlink confinement checks enforced), and added `allowUnapproved` preview support on admin `skills.read`.
  - Wired `skills.governance` (Approve/Reject/Enable/Disable) across WebUI (`LibraryView.tsx`), CLI (`/skills`, `goodvibes skills`), and TUI Skills Inspector, plus skill delete and ledger/rollback controls in WebUI.
- **Standalone OIDC Revocation & Multi-Project Plugin Scoping (`apps/daemon`, `packages/tools-core`, `apps/web`)**:
  - Persisted a durable local block on `auth.oidc.revokeUser` enforced in `/api/auth/oidc/callback` (`403 USER_REVOKED`) even outside a cluster, listed revoked users in `auth.oidc.status`, and added admin `auth.oidc.unrevokeUser` + WebUI **Restore** controls in `OidcSsoControls.tsx`.
  - Added `AsyncLocalStorage` + Bun Worker invocation-scoped `workspaceRoot` propagation across plugin tools, commands, hooks/events, gateway methods, and panel actions so multi-project plugin `api.fs.*` and `api.exec(...)` always target the calling session's project/worktree instead of the most recently updated session.
- **Boot Order, Detached CLI Daemon & Crash Rollback (`packages/kernel`, `apps/daemon`, `apps/cli`)**:
  - Deferred `SessionEngine` outbox draining until opt-in modules, hooks, plugins, and MCP servers finish initializing at boot, and skipped claiming outbox rows whose handler belongs to a disabled opt-in module instead of burning retries into the DLQ.
  - Spawned the CLI's shared daemon in its own POSIX session (`detached: true`, `stdio: 'ignore'`, `unref()`) so closing a terminal or pressing `Ctrl+C` cannot stop it, and extended startup polling while the spawned PID stays alive on slow boots.
  - Added a 30-second stability window (`scheduleHealthyBootCommit`) before clearing boot crash counters so post-boot crash loops still trigger automatic rollback.
- **Workflows, Remote Cluster Delegation, Push & Sandbox Warnings (`modules/mod-workflows`, `apps/daemon`, `packages/tools-core`, `apps/web`, `apps/cli`)**:
  - Switched WebUI workflow **Run** and `/workflows run` to non-blocking `workflows.start` (avoiding the 30s RPC timeout), added configurable per-step `timeoutMs` (default 10 minutes), and paused the step timeout countdown whenever a step is parked in `waiting_approval`.
  - Enforced subagent depth (3) and concurrency (8) caps before remote cluster placement, included project identity (`projectId`, `projectName`, `projectPath`) in remote `job.claim` with fail-closed multi-project resolution on workers, added redacted `turn.failed` push notifications, and surfaced unconfined-host fallback warnings from `exec` / `bg_exec`.
- **Session Handoff, Checkpoint Restores, Discard Worktree & Owner Controls (`packages/vcs-git`, `apps/daemon`, `apps/web`, `apps/cli`)**:
  - Scoped handoff git secret scanning to real credentials/vault secrets (stopping OS username false positives in commit authors), lifted/streamed scan limits (250k objects / 256 MiB with upstream delta scoping), resolved subdirectory Git roots with `resolveGitRepoRoot`, bundled hidden checkpoint refs, emitted explicit warnings when git state or checkpoints are omitted, and added masked Target Bearer Token + Git/Scrub controls in `SessionOpsPanel.tsx` (rejecting empty tokens on raw Target URLs).
  - Normalized subdirectory and attached-repo checkpoint restores across daemon RPCs, WebUI Git panel, and TUI `/checkpoints`, and fixed **Discard Preserved Worktree** after `session.delete` to actually force-remove the preserved managed worktree and branch (throwing on failure instead of reporting a no-op success).
  - Wired remaining owner WebUI controls for Calendar RSVP & ICS import, Occasions edit & gifts, Watchers pause/resume, Payments cancel purchase window, and Cluster forget member & rotate keys.

---

## [4.2.3] - 2026-12-21

Patch release fixing OIDC email/domain allowlist persistence and session revocation, non-destructive worktree deletion on session delete, non-blocking approval concurrency slots, interactive subagent/workflow approvals, detached shared daemon bootstrap in CLI, WebUI guest share-link redemption, turn-bound channel reply routing, cluster mesh liveness/failover/UI, plugin capability risk floors, desktop iframe CSP tightening, and GitHub HTTPS plugin clone fallback.

### Fixed

- **OIDC Allowlists, Worktree Safety, Approvals & Git (`apps/daemon`, `packages/vcs-git`, `packages/kernel`, `apps/cli`, `apps/web`)**:
  - Persisted `allowedEmails` and `allowedEmailDomains` in `auth.oidc.configure` / `auth.oidc.status` and revoked existing OIDC sessions when allowlists or role mappings change.
  - Made `session.delete` preserve dirty or unmerged managed worktrees by default (returning worktree metadata and a warning unless `forceDeleteWorktree: true` is explicitly confirmed in WebUI/RPC) and updated orphan worktree GC and v1 `session.handoff` to preserve clean worktrees with unmerged commits.
  - Released active outbox concurrency slots while turns are parked in `waiting_approval` so concurrent `yolo`/`jev-decides` sessions never stall behind pending approval prompts, and routed interactive subagent and workflow runs through real approval prompts instead of auto-declining.
  - Fixed multi-repo checkpoint restores (`groupId`), subdirectory Git repository root resolution (`resolveGitRepoRoot`), `/undo` clarity, `/hooks add --command` / `--http` flags, and clickable `#/share/<token>` WebUI copy/open links.
- **CLI Shared Daemon Detach, Guest Links, MCP OAuth, SSE & Service Worker Push (`apps/cli`, `apps/daemon`, `apps/web`, `modules/mod-cloudflare`)**:
  - Launched detached `goodvibes-daemon` in non-standalone CLI mode so exiting one terminal does not terminate the daemon used by other sessions or the WebUI, and enabled `goodvibes-daemon.service` on Linux `goodvibes service install`.
  - Wired `#/share/<token>` / `?share=<token>` / `/share/<token>` redemption via `POST /api/share/redeem` with immediate URL scrubbing, scoped `HttpOnly` cookie auth, and a guest banner.
  - Added `--origin` and loopback QR warning on `goodvibes pair`, `--allow-http` / `--allow-private-host` flags on `goodvibes mcp oauth` (metadata hosts remain blocked), bounded SSE backpressure queues on `/v1/runs` and `/a2a`, cookie-authenticated Service Worker `pushsubscriptionchange` updates, and deterministic signal registration in the `mod-cloudflare` probe lifecycle test.
- **Channels, Cluster Mesh Liveness/Failover & Owner UI (`apps/daemon`, `modules/mod-channels`, `modules/mod-cluster`, `apps/web`)**:
  - Replaced FIFO channel reply routing with message/turn-bound reply tracking, routed `plugin:<pluginId>:<channelId>` replies through `pluginHost.sendChannelMessage(...)`, sent redacted failure/cancellation notices on `turn.failed`/`turn.cancelled`, and made channel health alerts `process_bound` with deterministic idempotency keys.
  - Added periodic `node.heartbeat` emission and inbound mesh-traffic liveness refresh, wired peer disconnect and stale-worker reconciliation into `handleWorkerDisconnect` to fail orphaned leases and release subagent slots, failed fast before creating child sessions when delegating outside an active mesh group or to an unreachable worker, and exposed Cluster Mesh Group controls in `PlacesView.tsx`.
  - Wired owner UI controls for command/HTTP hooks, trigger grants, schedule run history, ICS calendar subscriptions, Telegram unknown-sender quarantine/review, companion operator tokens, native APNs/FCM push credentials, and OIDC allowlists; cleaned up a Discord channel placeholder in `PlacesView.tsx` that triggered Gitleaks.
- **Plugin Risk Floor, Desktop CSP & GitHub HTTPS Plugin Clones (`packages/tools-core`, `apps/daemon`, `apps/desktop`, `apps/web`)**:
  - Enforced capability-derived minimum `riskClass` floors (`shell.exec` -> `exec`, `network.outbound` -> `network`, `filesystem.write` -> `write`) on all plugin-registered tools.
  - Restricted desktop Tauri `frame-src` to loopback origins and locked plugin panel iframes to `sandbox="allow-scripts"` with strict CSP (`form-action 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'`).
  - Added a contained, DNS-pinned shallow `git fetch` fallback (symlinks/hooks/redirects disabled, SHA-256 verified) when `git archive --remote` is unsupported by remote Git hosts such as GitHub HTTPS.

---

## [4.2.2] - 2026-12-21

Patch release fixing worktree and checkpoint data-safety bugs, installed CLI web/service/MCP OAuth workflows, end-to-end chat-app channels, WebAuthn passkey registration, multi-step DAG workflow and payment approval UIs, remote cluster delegation, `python_ptc` never-run/product-reach enforcement, and one-shot network approval on exposed sessions.

### Fixed

- **Worktree, Handoff, Checkpoint & Turn Reliability (`@goodvibes/vcs-git`, `@goodvibes/kernel`, `@goodvibes/mod-contracts`, `apps/daemon`, `apps/cli`, `apps/web`)**:
  - Distinguished user-created worktrees (`user`) from ephemeral managed worktrees (`subagent`, `contract`, `handoff`) and hardened orphan worktree cleanup to skip all user-created and dirty worktrees (`git status --porcelain` non-empty) without force-removal.
  - Defaulted WebUI `session.handoff` to protocol `version: 2` and prevented v1 handoff from closing dirty managed-worktree sessions.
  - Stopped auto-retrying turns on transient provider errors after any tool has already executed.
  - Reordered checkpoint restore to take a safety checkpoint and restore files before rolling back the driver conversation, allowed restoring when no live driver process is attached, and enabled individual attached-repository checkpoint restores.
  - Added pre-migration SQLite `VACUUM INTO` snapshots restored alongside binary crash-rollback, and moved crash-rollback boot attempt recording after port bind so `EADDRINUSE` conflicts do not trigger rollback.
  - Preserved worktree, driver, model, and session overrides in CLI `/compact`, auto-committed clean contract attempt edits before verification, and reported automatic subagent worktree/branch metadata back to parent agents.
- **Installed CLI, Service Auto-Update, MCP OAuth & Client Runtime (`apps/cli`, `apps/daemon`, `@goodvibes/client-runtime`, `@goodvibes/driver-native`, `apps/web`, `scripts/`)**:
  - Updated installed `goodvibes web` and `goodvibes daemon` to resolve packaged `web-dist` (`resolveCliWebDistDir`), wire `autoUpdate` restart handovers (`EX_TEMPFAIL`), write discovery files for non-standalone embedded daemons, recover from `HomeLockBusyError` by attaching, and prefer sibling `goodvibes-daemon` in systemd/launchd service units; extended `scripts/release-smoke.ts` to verify compiled `goodvibes web --port 0`.
  - Added `GET /api/mcp/oauth/callback` in `apps/daemon/src/http-router.ts` and `goodvibes mcp oauth complete` in the CLI to finish MCP OAuth flows end-to-end.
  - Fixed WebUI chat blanking after event bursts (`resyncEpoch` auto-reload), wired TUI `context.autoCompactThreshold` and `channels.enabled` toggles, and split mobile CSS slider thumb selectors.
- **ACP Selection, Channels End-to-End, Passkeys, Workflows, Payments & Cluster (`@goodvibes/mod-channels`, `@goodvibes/mod-remote-access`, `@goodvibes/mod-workflows`, `@goodvibes/mod-payments`, `apps/daemon`, `apps/web`)**:
  - Wired persisted `acpAgentId` selection across daemon RPCs, `turn-pipeline.ts`, and `ChatView.tsx`.
  - Wired WebAuthn passkey registration/removal, admin-scoped QR pairing for approval pushes, 24h Web Push TTL (`86400s`), inline device rename, OIDC email/domain allowlists & role/workspace UI, channel listener boot restore + UI Start/Stop controls, channel placeholders & `[REDACTED]` target protection, per-channel `projectId`, persistent per-sender session bindings, reply-back on `turn.completed`, channel DLQ replay, outbox unknown-effect recovery, multi-step DAG workflow creation + run approval/cancel UI, purchase window approve/deny UI, and remote cluster `job.claim` / `workflows.executeStep`.
- **Policy, One-Shot Network Approval, Plugin Confinement & MCP Gateway (`@goodvibes/policy`, `@goodvibes/sandbox`, `@goodvibes/tools-core`, `packages/driver-*`, `apps/daemon`, `apps/cli`, `apps/web`)**:
  - Inspected `python_ptc` and `repl` code against never-run rules and `ProductReachProbe` even in `yolo` mode.
  - Added strictly one-shot `allowNetworkOnce` approval on exposed sessions showing exact commands, detected destinations, `Approve Always` + posture-widening guidance, and network-isolation diagnostic hints on failed `exec` tool calls.
  - Made operator-confirmed unsigned `trusted` plugin grants consistent between grant and reload, failed closed on read-only plugin `api.exec` without an OS sandbox, emitted unconfined fallback warnings across all 6 external drivers, bounded MCP gateway SSE queues, and cleaned up the public-suffix snapshot header.

---

## [4.2.1] - 2026-12-21

Patch release fixing compiled release binaries so QuickJS-WASM plugins, QuickJS-WASM codemode, all three OS Worker threads, and cross-target `@ast-grep/napi` native bindings work out of the box in standalone release archives, along with live agent `codemode` policy gating and audit hardening.

### Fixed

- **Compiled Release Binaries (`@goodvibes/tools-core`, `@goodvibes/kernel`, `apps/daemon`, `scripts/`, `.github/workflows/release.yml`)**:
  - Statically embedded the QuickJS WASM binary (`@jitl/quickjs-wasmfile-release-sync/wasm` `with { type: 'file' }`) via `packages/tools-core/src/quickjs-module.ts` so both QuickJS plugins and `codemode` execute cleanly inside `bun build --compile` binaries without external `node_modules`.
  - Bundled all three runtime Worker entrypoints (`plugin-worker-entry`, `sandbox-worker`, `sqlite-read-worker-entry`) with `--root .` via `scripts/build-release-binaries.ts` and updated all three Worker launchers to resolve their `/$bunfs/root/...` paths so Worker thread isolation and off-thread SQLite WAL reads stay active in compiled releases.
  - Updated `.github/workflows/release.yml` to install target OS/arch native bindings (`--os`/`--cpu`), verify embedded WASM + Workers + `@ast-grep/napi` `.node` bindings on every target, and run `scripts/release-smoke.ts` against the compiled binaries installed via `scripts/install.sh` from an isolated temp workspace.
  - Fixed `GOODVIBES_PORT=0` ephemeral port binding in `apps/daemon/src/index.ts` and exposed `readWorkerRunning` in `daemon.status` DB diagnostics.
- **Live Turn Policy Gating for Non-Shell `exec` Tools (`@goodvibes/driver-core`)**:
  - Updated `detectUnverifiableCommand` so GoodVibes' structured non-shell `exec` tools (`codemode`, `python_ptc`, `repl`, `delegate`, `bg_exec` `list`/`read`/`stop`, `workflows_run`) validate their structured payloads instead of being denied for lacking a shell `command` string, while keeping strict command verification on shell tools and unknown external `exec` tools.
- **Plugin `minRuntimeVersion` Enforcement (`@goodvibes/tools-core`, `apps/daemon`)**:
  - Enforced manifest `minRuntimeVersion` semver checks in both `PluginRuntimeHost` and `BundleActivationLoader` (wired to `DAEMON_VERSION`), quarantining incompatible or malformed manifests fail-closed before activation.
- **Harness Environment Isolation & Test Hermeticity (`@goodvibes/driver-core`, `scripts/test.ts`)**:
  - Stripped all ambient `CLAUDECODE` and `CLAUDE_CODE_*` keys by prefix across all harness sanitizers (allowing only the 4 explicit benign Claude hygiene switches via caller overrides) and stripped ambient nested-session env vars from isolated test subprocesses.
- **UUID Redaction False Positive (`@goodvibes/redaction`)**:
  - Prevented `collectPaymentCardSpans` from corrupting canonical RFC 4122 `8-4-4-4-12` UUIDs whose middle hex groups happen to be Luhn-valid decimal digits.
- **WebUI Personal Operations Wiring & Polish (`apps/web`, `@goodvibes/driver-antigravity`, `.github/workflows/ci.yml`)**:
  - Wired `calendar.accounts.{list,register,remove}`, `calendar.sync{Google,CalDav,MicrosoftGraph}`, `email.accounts.{list,register,remove}`, and `payments.card.{set,status,delete}` into `PersonalView.tsx`.
  - Wired `isAntigravityVersionSupported` into `AntigravityAgentDriver.probeStatus()` and updated the CI validation step label to `(19 checks)`.

---

## [4.2.0] - 2026-12-21

Minor feature and architecture release delivering Worker-isolated QuickJS-WASM plugins with persistent SQLite KV storage, opt-in npm bundling and live dev hot reload, Desktop Shell v2 native controls, Antigravity + ACP presets, SQLite-persisted external protocol runs, daemon opt-in module decoupling, and sandbox/crypto cleanup.

### Added

- **Worker-Isolated QuickJS-WASM Plugin Runtime (`@goodvibes/tools-core`, `apps/daemon`)**:
  - Moved third-party QuickJS-WASM plugin execution off the main daemon event loop into dedicated Bun `Worker` threads (`worker-proxy.ts`, `plugin-worker-entry.ts`) backed by a `SharedArrayBuffer` Atomics interrupt channel and cross-thread `AsyncLocalStorage` context propagation (`eventDepthStore`), keeping daemon RPC/WS/UI handling responsive even if a plugin enters a tight synchronous loop.
- **Plugin-Scoped Persistent SQLite KV Storage (`@goodvibes/plugin-sdk`, `@goodvibes/kernel`, `@goodvibes/tools-core`, `apps/daemon`)**:
  - Added `api.storage.{get,set,delete,list}` backed by SQLite table `plugin_kv_storage` (`CORE_MIGRATIONS` v5) with strict per-plugin namespace isolation, per-plugin quotas (500 keys, 64 KiB per value, 2 MiB total), vault-secret redaction on write, and automatic cleanup on bundle uninstall.
- **Opt-In `--bundle-npm` Plugin Bundler (`@goodvibes/tools-core`, `apps/cli`)**:
  - Added opt-in `--bundle-npm` to `goodvibes plugin build` (off by default) with strict `<pluginDir>/node_modules/` confinement (zero upward walking), symlink-escape rejection, Node/Bun built-in & `.node`/`.wasm` blocking, triple-parser import-macro validation across every transitive dependency file, 250-file / 4 MiB output caps, and supply-chain safety warnings.
- **Opt-In Live Dev Plugin Hot Reload (`@goodvibes/tools-core`, `apps/daemon`)**:
  - Added opt-in `plugins.devHotReload` (default `false`, toggleable live via `settings.set`) watching local `limited` dev plugin directories with debounced `fs.watch`, ignoring `.git/`, `node_modules/`, swap files, and symlinks, never escalating `untrusted` or silently rebinding `trusted` plugins, and broadcasting `plugin.changed` (`reason: 'hot_reload'`) so WebUI and TUI refresh commands, tools, and panels live.
- **Desktop Shell v2 (`apps/desktop`, `apps/web`)**:
  - Removed unused `load_window_state` / `save_window_state` IPC commands and enforced 1:1 Rust/TypeScript IPC conformance (`desktop:bundle-check`, 19/19 IPC commands).
  - Wired `startLocalDaemon`, `openNewWindow`, `openDeepLink`, and multi-host switching (`DesktopHostSwitcher`, `DesktopShellSettings`) into Desktop WebUI controls.
  - Added dedicated loopback-only desktop preview window (`preview_window.rs`), native Linux (Wayland/Hyprland/KDE/GNOME/X11) and macOS screenshot capture with lazy-loaded canvas annotator (`media.rs`, `ScreenshotAnnotatorModal`), native OS speech dictation hook, and workspace-contained file reveal/open (`files.rs`).
- **SQLite-Persisted External Protocol Runs & Antigravity / ACP Presets (`@goodvibes/kernel`, `@goodvibes/driver-core`, `@goodvibes/driver-antigravity`, `apps/daemon`, `apps/cli`, `apps/web`)**:
  - Persisted `/v1/runs` and `/a2a` tasks in `external_protocol_runs` (`CORE_MIGRATIONS` v4) with bounded pruning and startup reconciliation across daemon restarts.
  - Enabled Antigravity (`agy`) runtime with steer/rollback support via ACP (keeping unit tests strictly stubbed against `spawnImpl`) and added first-class ACP presets (`claude-code-acp`, `cursor-agent`, `kiro-cli`, `pi-acp`) across daemon, CLI, and WebUI.

### Changed

- **Decoupled Daemon Startup from Opt-In Modules (`apps/daemon`, `@goodvibes/redaction`, `scripts/architecture-check.ts`)**:
  - Moved `CardMaterialRedactor` into spine `@goodvibes/redaction`, eliminated all static runtime imports from `modules/` across `apps/daemon/src/` via typed lazy runtime ports (`opt-in-ports.ts`), and added a permanent AST check in `scripts/architecture-check.ts`.
- **Sandbox, Crypto & Codebase Simplification (`@goodvibes/sandbox`, `@goodvibes/relay-protocol`, `apps/desktop`, `scripts/`)**:
  - Removed host `python3` dependency from Linux Landlock using native `bun:ffi` `libc` syscalls.
  - Replaced BigInt Poly1305 with constant-time 10×13-bit fixed-limb Poly1305 in `@goodvibes/relay-protocol`.
  - Removed unwired `remote-sandbox.ts` (1,275 LOC), removed dead code across `packages/` and `apps/`, dropped the arbitrary file-size check, and decomposed `apps/desktop/src-tauri/src/lib.rs` into focused Rust modules.

---

## [4.1.1] - 2026-12-21

Patch release focusing on PWA hardening and cleaning up unsupported scaffolded targets (removing the unused `apps/mobile` Expo scaffold and native Windows runtime/CI/release code; GoodVibes targets Linux, macOS, and Windows via WSL2).

### Changed

- **Hardened WebUI PWA & Phone Node (`apps/web`, `apps/daemon`)**:
  - Updated `manifest.webmanifest` with subpath-safe `./` `id`, `start_url`, `scope`, shortcuts (`./#/chat`, `./#/work`, `./#/phone`), and separated `purpose: "any"` and `purpose: "maskable"` icon entries for `192x192` and `512x512`.
  - Updated `apps/daemon/src/http-router.ts` to serve `manifest.webmanifest` with `application/manifest+json; charset=utf-8` + `Cache-Control: no-cache`, `sw.js` with `Service-Worker-Allowed: /` + `Cache-Control: no-cache`, and content-hashed `/assets/*` with `Cache-Control: public, max-age=31536000, immutable`.
  - Added `apps/web/src/lib/pwa.ts` managing `beforeinstallprompt`, standalone install state, iOS Safari install guidance, Service Worker registration/update/`SKIP_WAITING` reload, and live `online`/`offline` state, wired into `AppTopbar` and `PhoneNodeView` with unit tests and Playwright E2E coverage (`apps/web/e2e/pwa-and-phone-node.e2e.ts`).
- **Removed unused `apps/mobile` Expo scaffold**:
  - Deleted `apps/mobile/` and updated `tsconfig.json`, `bun.lock`, and documentation to reflect WebUI PWA + Phone Node as the mobile surface.
- **Removed native Windows runtime, CI, and release targets (WSL2 only)**:
  - Removed `windows-latest` / `--windows-smoke` from `.github/workflows/ci.yml` and `scripts/validate.ts`, removed `windows-x64` archive packaging from `.github/workflows/release.yml`, and deleted `scripts/install.ps1`.
  - Removed native Windows runtime code: `packages/sandbox/src/windows-sandbox.ts` (extracting shared resource limits to `packages/sandbox/src/resource-limits.ts`), Windows AppContainer/Job Object sandbox branches, Windows PowerShell shell/keychain fallbacks, Windows `iphlpapi.dll` loopback FFI, `WindowsDpapiKeychainBackend`, Windows `.zip`/`.exe` release extraction, native Windows branches in Tauri Rust (`apps/desktop/src-tauri/src/lib.rs`), and native `win32` branches in browser/knowledge/voice/cloudflare/preview modules (keeping full Linux, macOS, and WSL2 support including WSL2 `clip.exe` clipboard bridging).

---

## [4.1.0] - 2026-12-21

GoodVibes v4.1.0 is a major platform parity, multi-surface architecture, and defense-in-depth hardening release across all **25** packages, **37** opt-in modules, and **4** applications (`cli`, `daemon`, `web`, `desktop`).

### Added

- **Multi-Repo Workspaces, Durable Turns, Session Trees & Unified MCP Gateway (`apps/daemon`, `@goodvibes/kernel`, `@goodvibes/tools-core`)**:
  - Multi-repository workspace groups with coordinated Git status, diffs, and cross-repo tool boundaries.
  - Durable turn checkpoints, interactive session tree branching/navigation, and resumable multi-turn execution across daemon restarts.
  - Unified MCP Gateway exposing workspace-pinned MCP tools, MCP Apps HTML panels, and standardized `/v1` + A2A HTTP endpoints with strict per-principal authorization.
  - Added `forge-azure-devops` and `forge-bitbucket` opt-in forge modules, expanding the catalog to **37** lazily loaded `defineModule(...)` extensions.
- **Distributed Execution, Thread Handoff v2 & Multi-User SSO / Rooms (`apps/daemon`, `modules/mod-cluster`, `apps/web`)**:
  - Cross-daemon Thread Handoff v2 with arrival fencing, replay protection, and workspace-scoped permission ceiling preservation.
  - Multi-user OIDC/SSO authentication, role-scoped collaborative rooms (`rooms.create`, `rooms.addAgent`, `rooms.postMessage`), and strict monotonic permission ceiling clamping for non-admin devices.
  - Hardened mobile PWA (`apps/web`) with install/update/offline lifecycle, QR pairing, Web Push alerts, and durable Phone Node command sync (`phone.pendingCommands`).
- **Database Durability, Migrations, WAL Read Worker & Encrypted Backups (`@goodvibes/kernel`, `apps/cli`)**:
  - Versioned SQLite schema migration runner, dedicated WAL read-worker offload for heavy queries, configurable event archival/retention, offline database salvage CLI (`goodvibes db salvage`), and encrypted portable `~/.goodvibes/v4/` backup & restore (`goodvibes backup`).
- **Virtual QuickJS `@goodvibes/plugin-sdk`, ModuleContext ABI & Signed v2 Catalog (`@goodvibes/plugin-sdk`, `@goodvibes/tools-core`, `apps/cli`, `apps/web`)**:
  - Virtual QuickJS `@goodvibes/plugin-sdk` runtime with full WebUI and TUI plugin panel parity, signed v2 plugin catalog verification, and `goodvibes plugin build` confined bundling.
  - Migrated all **37** opt-in modules onto the canonical `ModuleContext` ABI with zero eager `mod_*` table creation at boot (`module-abi:check`) and zero duplicate DDL across 147 tables (`ddl:check`).
  - Added sandboxed Python Programmatic Tool Calling (PTC) and Codemode execution with strict host-API capability validation.
- **Daily-Driver Performance, Polish & Automated Static Ratchets (`apps/web`, `apps/cli`, `apps/desktop`, `scripts/`)**:
  - Virtualized long transcripts and diff multibuffers, TUI frame coalescing, collision-free keyboard shortcut registry (`shortcuts:check`), Tauri desktop multi-monitor window-state clamping, single-instance handoff, and verified daemon PID lifecycle management.
  - Expanded `bun run validate` from 12 to **20** automated verification checks, adding `ddl:check`, `file-size:check` (1,500 LOC ceiling), `module-abi:check`, `rpc-auth:check` (all **643** RPCs classified), `rpc-surface:check` (`ui-planned=0`, `uncovered=0`), `shortcuts:check`, `web:bundle-budget` (eager JS `<= 550 KB`), and `desktop:bundle-check`, plus Playwright E2E and performance benchmarks (`scripts/perf-bench.ts`).

### Changed

- Decomposed 19 large core files into focused modules, eliminated all production `as unknown as` double-casts (0 in production, strict AST ceiling on tests), and maintained **0** `any` types across 1,218+ TypeScript files.
- Upgraded `goodvibes` multi-binary auto-updater (`goodvibes`, `goodvibes-daemon`, `goodvibes-agent`) with versioned sidecars and automatic boot rollback, plus cross-OS loopback auto-login (Linux peer-UID, macOS `lsof`/peer checks, Windows loopback checks) and binary plist (`bplist00`) support.
- Updated `commands:check` to **71** declarative slash commands and `credential-scope:check` to **148** scope-classified credential keys with zero ghosts.

### Security & Hardening

- **Unified WHATWG HTML5 Sandbox Sanitizer (`@goodvibes/client-runtime/sandbox-html`)**: Replaced separate hand-rolled HTML scanners in `apps/daemon` and `apps/web` with one `parse5@8.0.1` WHATWG HTML5 §13.2 serializer (`scriptingEnabled: false`) plus post-emit dual-mode round-trip verification (`assertSafeFinalHtml`), defeating `<noscript>` and foreign-content mXSS differentials across MCP Apps and plugin panels while adding 0 bytes to eager WebUI JS; added `frame-ancestors` to `MCP_APPS_OPAQUE_CSP` and mandatory single-shot `MessageChannel` liveness handshakes on `McpAppFrame`.
- **Triple-Parser Plugin Macro Blocking & Confined Builds (`@goodvibes/tools-core`, `apps/cli`)**: Upgraded `assertNoPluginImportMacros` to require agreement across TypeScript's ECMA-262 AST + `transpileModule` diagnostics, non-executing `Bun.Transpiler.scanImports` specifier cross-checks, and `@ast-grep/napi`, closing parser-differential macro RCE; confined `goodvibes plugin build` (`Bun.build`) with `env: 'disable'`, canonical `O_NOFOLLOW` source reads, and canonical output directory resolution.
- **Comprehensive Shell AST & Policy Evaluator Hardening (`@goodvibes/policy`)**:
  - Unified `canDynamicWordBeFlag`, `canDynamicWordBeAtList`, and strict allowlist-only same-class alphanumeric bracket-glob matching (`globCanMatchLeadingChar` + locale-collation case-inclusive letter ranges in `compilePosixGlobBracket`), plus `shopt -u globasciiranges` / `nocaseglob` detection.
  - Audited and fixed flag-arity misclassifications across container runtimes (`podman --transient-store`), `man` (`--troff-device`, `-T`/`-X`), `gawk`, `vim`/`nvim`, `cmake`, `cargo`, `git`, `bun`/`deno`, and `strace`; added GNU `getopt_long` 3-char unique prefix unwrapping for wrapper commands (`env --s`, `script --c`, `su --c`, `runuser --c`) and bounded alternate-branch option parsing for `watchexec` and `gdb`/`lldb`.
  - Added linear O(N) SQL comment stripping handling flat + nested `/* ... */` block comments, UTF-8 PostgreSQL/DuckDB dollar-quote tags, and SQLite/MySQL backtick/bracket identifiers; hardened DB CLI execution and file-I/O checks across `sqlite3`, `psql`, `mysql`/`mariadb`, `duckdb`, `mongosh`/`mongo`, `redis-cli`, `valkey-cli`, and `cqlsh` (including `-f`/`<` script payload propagation, `--defaults-file`, `LOAD_FILE`, `LOAD XML`, `COPY`, `read_*`, and stdin/heredoc inspection).
  - Hardened container host-path, build-entitlement (`--allow security.insecure`/`device`/`network.host`), alias (`buildx`/`builder` `f`/`b`, `dap build`, `stack deploy`/`up`, `play kube`/`kube play`/`kube apply`), host file-writer (`build -o`, `cp`, `save -o`, `export -o`), and unrecoverable volume deletion (`docker`, `podman`, `nerdctl`, `finch`, `podman system reset`) rules.
  - Added directory-tree ancestor checks (`pathEnclosesRunByItselfFolder`) so archive/sync/container writers targeting `~/.config`, `.git`, `/etc`, or `~/Library` cannot bypass auto-execution protection, unified same-command script overwrite tracking across all file writers, and synchronized `isSafeRememberedCommandPrefix` with all wrappers, DB CLIs, and exec tools.
- **OS Containment, Windows UNC & Symlink Parity (`@goodvibes/sandbox`, `apps/desktop`, `apps/cli`, `apps/web`)**:
  - Added Windows AppContainer/JobObject and Linux cgroup v2 containment support, hardened Windows UNC loopback/admin-share/WebDAV (`@SSL`/`@port`) and subpath/ADS normalization in `packages/sandbox/src/paths.ts`, and closed symlink TOCTOU edges in Tauri Rust boot logs/host stores (`O_NOFOLLOW` + `symlink_metadata`), CLI private JSON state files (`writePrivateJsonAtomic`), SSH PTY sockets (`keeper_open`), and Phone Node expiry/denial re-checks.
- **Multi-Driver & Daemon Hardening (`packages/driver-*`, `apps/daemon`)**:
  - Enforced monotonic `ClaudeCodeAgentDriver` `updatedInput` re-validation, Python PTC post-queue posture re-checks, canonical SSRF/header/size caps on QuickJS `hostFetch` and `hostFs*` callbacks, `OWNER_ONLY` `session.setOverrides` isolation, and post-parse `secretPrompt.*` `idempotencyKey` stripping.

---

## [4.0.0] - 2026-12-20

GoodVibes v4.0.0 is a ground-up architectural release built on **Bun 1.3.14**, **strict TypeScript** (zero `any`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), **React**, and **Tauri v2 (Rust)**. It unifies the terminal app, Web UI, native Desktop shell, mobile PWA, background daemon, remote relay, and multi-machine Cluster Mesh on a single event-sourced SQLite kernel and layered platform spine.

### Added

- **Event-Sourced Local Control Plane (`apps/daemon`, `@goodvibes/kernel`)**:
  - Single WAL `bun:sqlite` `SessionEngine`, `EventSink`, `EffectWorker`, command receipts, and durable turn/session projections.
  - Cursor-resumable WebSocket RPC and delta streaming with automatic SSE fallback and wire-ID compaction.
  - Seamless local loopback browser auto-connect at `http://127.0.0.1:4878/` using a same-origin bootstrap token and OS peer-UID verification (falling back cleanly to bearer sign-in when unavailable).
  - User-level OS background service management (`goodvibes service install|start|stop|restart|status|check|print|uninstall` for `systemd --user` and `launchd`).
- **Unified Terminal Application & Scriptable CLI (`apps/cli`)**:
  - Borderless 2D cell-grid ANSI TUI compositor with mouse and Kitty keyboard support, syntax highlighting, inline images, on-demand multi-lane Work Tree inspection (`Alt+Up`), and 14 bundled themes plus `system`/`auto` palette probing.
  - Interactive two-column workspace modals (`/settings`, `/model`, `/providers`, `/drivers`, `/autonomy`, `/permissions`, `/diff`, `/context`, `/mcp`, `/modules`, `/sessions`, `/theme`, `/effort`, `/help`, and 14 live resource inspectors) backed by 70 declarative slash commands (`defineCommand`).
  - Rebindable keybindings (`~/.goodvibes/v4/keybindings.json`), `Ctrl+G` leader chords, Emacs kill-ring editing, inline sandboxed shell (`!cmd` / `!!cmd`), and `@file` mentions.
  - `--inline` scrolling REPL, `--accessible` screen-reader mode, `--standalone` ephemeral daemon mode, `--ssh <destination>` remote-only workspace attachment, and `/hosts` multi-host switching.
  - Headless `goodvibes run` (`--output text|json|stream-json`, `--schema`, `--timeout`, `--max-turns`, `--max-budget-usd`, `--answer-permissions`, durable intake journal recovery flags) and standardized exit codes (`0`, `1`, `2`, `3`, `124`, `130`).
- **Shared React Web UI & Native Tauri v2 Desktop App (`apps/web`, `apps/desktop`)**:
  - Single code-split React UI shared across browser, mobile PWA, and the thin Tauri v2 Rust desktop shell with 100% feature parity: Chat, Developer Cockpit (Fleet DAG, Diff Multibuffer, multi-tab xterm VT100 PTY, Live Preview), Work, Library, Personal, Automation, Places, Infra, Phone Node, and Settings.
  - Multi-Environment Connection Pool (`@goodvibes/client-runtime`) managing simultaneous connections across local, LAN, Tailscale, Cloudflare, SSH, and E2EE relay routes with 6-tier route selection and power-state awareness.
- **Unified `AgentDriver` Layer & Live Model Catalog (`packages/driver-*`)**:
  - 7 drivers behind one `AgentDriver` contract: GoodVibes Native (`native`), sandboxed external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`), bidirectional ACP JSON-RPC 2.0 (`acp` and `goodvibes acp`), and the Antigravity driver (`antigravity`, built and unit-tested against local stubs only; live/E2E execution paused pending Google ToS/AUP clarification).
  - 54 built-in native providers plus user-defined `~/.goodvibes/v4/providers.json`, live `models.dev` sync, parallel `/models` discovery, local loopback runtime detection (Ollama, LM Studio, llama.cpp, vLLM, SGLang), and automatic same-tier `multi/<slug>` failover pools.
  - Subscription OAuth sign-in for OpenAI ChatGPT / Codex (PKCE S256 with dual-stack loopback callback), GitHub Copilot (Device Flow), and Claude Code.
  - Resilient streaming across all 4 native wire protocols (`openai`, `openai-responses`, `anthropic`, `google`), prompt caching, multi-strategy compaction with snapshot restore, and parallel tool execution.
- **6-Stop Autonomy Slider & Model-Agnostic System One / Jev (`@goodvibes/judgment`, `@goodvibes/policy`)**:
  - Live 6-stop Autonomy Slider (`off`, `low`, `medium`, `high`, `max`, `yolo`) mapped onto 5 permission modes (`plan`, `ask`, `jev-decides`, `just-vibes`, `yolo`).
  - 22 security gate batteries and 90 total System One decision batteries with ordered provider failover, calibration support (`bun scripts/calibrate.ts`), and fail-safe model-free fallback to `ask`.
  - Managed enterprise/operator policy overlays, durable SQLite permission rules, and persistent `session_exposure` taint tracking across restarts, forks, and child subagents.
- **35 Opt-In Modules, MCP Ecosystem & Sandboxed Plugins (`modules/`, `@goodvibes/plugin-sdk`, `@goodvibes/tools-core`)**:
  - 35 lazily loaded, live-toggleable `defineModule(...)` extensions covering forges (GitLab, Forgejo alongside built-in GitHub), issue trackers (Linear, Jira), CI watch, verifiable contracts, memory, knowledge graphs, skills, hooks, templates, bookmarks, owner profile, schedules, workflows, watchers, triggers, headless browser, calendar, email, chat channels, check-ins, occasions, voice, Home Assistant, tokenized payments, remote access, Cloudflare Zero Trust, Tailscale, peer links, Cluster Mesh, power management, and 1Password.
  - Full MCP client and stdio server (`goodvibes mcp serve`) supporting stdio/HTTP/SSE transports, `.mcp.json` import, SHA-256 tool schema digest pinning (`goodvibes mcp repin`), OAuth 2.1 (RFC 9728 PRM, RFC 8414, PKCE S256, RFC 7591 DCR, rotating refresh tokens), and strict `elicitation/create` validation.
  - Capability-gated plugin and bundle system (`goodvibes plugin init|validate|sign|verify|trust|bundles|status|reload|panel`, `/panels`, `/reload`) with Ed25519 manifest/code-digest signing, SHA-256 pinned USTAR bundles, content-bound trust tiers (`untrusted`, `limited`, `trusted`), and QuickJS-WASM isolation.
- **Remote Access, Multi-Host & Cluster Mesh (`@goodvibes/relay-protocol`, `mod-remote-access`, `mod-cloudflare`, `mod-tailscale`, `mod-peer-links`, `mod-cluster`)**:
  - Zero-knowledge E2EE remote relay (`goodvibes relay serve`) using a Noise-NK-shaped handshake (`P-256` and `X25519`), `aes-256-gcm` / `chacha20-poly1305` AEAD, counter- and transcript-bound AAD, and deterministic SAS verification codes.
  - Scoped single-use QR device pairing (`goodvibes pair`), durable Phone Node command dispatch (`PhoneCommandStore` + `PhoneNodeView`), and WebAuthn passkey step-up authentication (`ES256`, `EdDSA`, `RS256`) with monotonic `signCount` clone detection.
  - Cloudflare Zero Trust control plane (`cloudflared` tunnel management, Access JWT `RS256`/`ES256` verification with JWKS caching, and redirect-safe service token headers), Tailscale integration, Peer Links with monotonic permission ceilings, and Cluster Mesh with group cryptography, leader election, CRDT authority replication, fencing, and capability-based job routing.
- **Isolated v4 State & Read-Only v3 Migration (`@goodvibes/import-v3`)**:
  - Versioned runtime state under `~/.goodvibes/v4/` (`~/.goodvibes/next/` reserved exclusively for unreleased development branches).
  - Strictly read-only, idempotent `goodvibes import-v3` covering 16 v3 store categories, with explicit `--archive-v3` opt-in to organize loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/`.

### Changed

- Replaced the legacy v3 monolith with 25 layered workspace packages (`packages/`), 35 opt-in modules (`modules/`), and 4 unified applications (`apps/`) enforced by 12 automated CI validation gates (`bun run validate`).
- Unified CLI and agent workflows under the single `goodvibes` binary (`goodvibes --agent` opens the Fleet cockpit pane; `goodvibes-agent` remains as a compatibility shim).
- Persisted `model.default`, `drivers.default`, `autonomy.level`, and `model.reasoningEffort` directly in SQLite so new sessions across TUI, Web UI, Desktop, and headless CLI inherit defaults automatically without CLI per-run flags overwriting them.
- Moved encrypted secrets storage to isolated `~/.goodvibes/v4/secrets.enc`; v3 `secrets.enc` files are never auto-decrypted during migration.

### Security & Hardening

- **Bounded Shell AST Walker & `ProductReachProbe` (`@goodvibes/policy`)**: Parses shell commands through a bounded AST tokenizer/walker unwrapping nested wrappers (`sudo`, `env`, `sh -c`, `bash -c`, `eval`, `xargs`, `find -exec`, `parallel`, `nohup`, `nice`, `time`, `exec`), tracking variable assignments, redirects, and directory changes to enforce `never-run` hard-deny rails (even in `yolo` mode) and protect GoodVibes homes and credentials.
- **OS Process Containment (`@goodvibes/sandbox`)**: Routes shell commands, CLI harnesses, and stdio MCP servers through `runContained` / `wrapContainedCommand` using Linux `bubblewrap` (`--unshare-pid/ipc/uts`, `--new-session`, `--die-with-parent`, read-only system mounts, sensitive `$HOME` overlays) with Linux Landlock fallback and macOS Seatbelt `(deny default)` profiles, stripped dynamic-linker/secret environments, and canonical SSRF + DNS-rebinding protection (`ssrf.ts`).
- **Streaming Secret Scrubber & 3-Tier Redaction (`@goodvibes/redaction`)**: Added `StreamingSecretScrubber` (Aho-Corasick exact secret matching with bounded lookahead holdback and ANSI escape awareness) alongside 3-tier redaction (`local`, `export`, `telemetry`) and Luhn+IIN payment card masking across tool outputs, SSE/WebSocket streams, PTY output, and support bundles.
- **Write-Only Encrypted Vault & OS Keychain Custody (`@goodvibes/secrets`)**: AES-256-GCM v2 envelopes with per-entry AAD (`['goodvibes.secrets.v1', key]`) and outer envelope AAD (`goodvibes.secrets.v2`), OS keychain master-key custody (macOS Keychain, Linux Secret Service, Windows DPAPI) with secure keyfile wipe on migration, cross-process SQLite locking, write-only RPC surface (secrets are never returned in plaintext over RPC), and 127 scope-classified credential keys (`credential-scope:check`).
- **Git Execution Hardening (`@goodvibes/vcs-git`)**: Runs Git with hooks, `fsmonitor`, external diff/merge tools, credential helpers, SSH/remote protocols, submodule recursion, and symlink escapes disabled, plus bounded config/index inspection.
- **Per-Principal Daemon Isolation (`apps/daemon`)**: Enforces strict principal scoping across owner, paired device, restricted device, peer-link, and session-scoped tokens across HTTP, WebSocket, SSE, and RPC dispatch, with constant-time token checks, `Origin` validation, and WebAuthn step-up enforcement on high-privilege RPCs.
- **QuickJS-WASM Plugin Isolation (`@goodvibes/tools-core`)**: Runs `untrusted` and `limited` plugins inside QuickJS-WASM with zero host globals, transitive relative-only import validation, 64 MiB heap / 256 KiB stack / 10 s execution caps, and deny-by-default capability enforcement.
