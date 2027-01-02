# Changelog

All notable changes to GoodVibes are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For earlier GoodVibes v3 history (through `v3.11.1`), see the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

---

## [4.7.2] - 2027-01-02

This version repairs several hundred faults in every part of GoodVibes, found by going through the whole program. A full disk or an unexpected error no longer ends what runs. Agents that work side by side in one project don't get in each other's way, and you bring their work back with one button. Models that think keep working after their first tool at every provider, and the agent's browser gets along with pages it failed on before.

### When you update

- **Each of your computers has a tunnel of its own at Cloudflare now.** Two computers that you set up with an earlier version share one, and a request can land on either. Set up Cloudflare once more on each of them.
- **The list of your Workers at Cloudflare** needs a new key. The page says so and which right your token needs.
- **A saved rule that refuses a command** refuses only that one. Commands that GoodVibes can't read in full are no longer refused because of it, unless its words stand in them.
- **A key that you stored with `goodvibes auth set openai`**, so under the name of a provider, was never used. Enter it once more, and the provider finds it.
- **Actions of Home Assistant integrations** that open, unlock or disarm something ask as the plain ones do.
- **After an unexpected error** GoodVibes goes on, and shows the error under **Diagnostics**. Before, it ended and started again.

### Changed

- **Agents that work side by side**: An agent gets a copy of the project only while another one is at work in the same folder, and the copy begins with the files as they are now. You bring its work back with **Bring Into the Project** at its row under **Fleet** or with `goodvibes ps bring`, and the agent that started it can do that too.
- **Agents in a room** work at your general level, or at the one you pick in their chat. Only what comes in through a share link is answered at Low at most.
- **Programs that speak A2A 0.2 to 1.0** can work with GoodVibes. A further message to a task goes to the same chat, the result of a task can be fetched later, and a task can be cancelled as a whole.
- **Cloudflare in the terminal app**: A page of its own sets it up with your key, a name and the email addresses that get in, opens and closes the tunnel, and switches it off. Before, that was only in the web app.
- **Diagnostics in the terminal app** shows unexpected errors, how often each came and when. So do the web app and `goodvibes doctor`.
- **Projects can be taken off the list**: in the web app behind `…` beside a project, in the terminal app on the new page **Projects**, where you also add folders and begin chats. The folder and its chats stay, and adding the folder again or starting GoodVibes in it brings the project back.
- **Trust in a folder** is asked about only once. Your answer counts in every browser and on every device, and you change it in the side panel, under **Chat** → **Folders**.
- **The network from a card**: When a command is kept off the network, you can give it the network once from its card in the terminal app, with `--accessible` and in editors too. Before, only the web app had that.
- **Sandbox for Commands** has a switch in the web app, under **Settings** → **Permissions**.
- **Downloads in the agent's browser** are kept with the chat. The agent can read them, and you find them under the browser view, where you save, stop or delete them.
- **CI Watch for GitLab, Forgejo and Gitea**: It follows branches there as it does at GitHub, and what the agent pushes is watched by itself once you have signed in.
- **Issues on Linear and Jira**: You change the status of an issue in both apps and look for issues with words or a number such as `ENG-12`. The agent changes status, title and description. When Jira wants something for a status, such as a resolution or a comment, you fill it in right there.
- **Backup models, and a model for easy, ordinary and hard messages**, are chosen in the settings of both apps. There you also choose whether Claude keeps what it has read, and for how long.
- **Pages that you open in the browser yourself** can be used by agents, and they are told which ones are open. The first chat that uses a page has it from then on, and the page stays open when that chat is deleted.
- **Several web pages and searches at once**: The agent no longer reads them one after the other.
- **Your own whisper.cpp server** writes down dictations and voice messages.
- **Skills, hook packs and policy packs** can be signed and checked as plugins are.
- **A plugin can answer a webhook with plain text**, which some services want before they accept an address.
- **Calls of the service that nothing in GoodVibes used** are gone. They were about work contracts, triggers, schedules, remote access and phones.

### Fixed

#### GoodVibes itself

- **A full disk**: When the disk fills up while an agent works, only that reply ends and says so. What it said and did is kept, and your next message goes on from there. Messages, sign-ins and settings that can't be stored say in plain words that there is no space left and where. Once there is room, everything goes on by itself: messages from and to your channels, answers about a purchase, notifications and news for your assistant are no longer lost.
- **`goodvibes db salvage`** saves every message that can still be read from a damaged database, also behind the damaged part or when the end of the file is missing, and says how many are lost. Chats and projects that were missing from their lists are back, and GoodVibes starts with the saved database also when its list of changes was lost.
- **Your answer to a question of an agent** that can't be stored leaves the question open, and an Always allow that failed doesn't count.
- **A message that waited during a restart** is answered also when an older question is open in the same chat.
- **Characters that can't be seen** are all named in a question of the agent, also behind a full stop or an emoji. Emojis and Chinese, Mongolian, Persian and Indian texts stay as they are.
- **Settings**: A value that a setting doesn't understand is refused, and GoodVibes says what it expects. Switches take on and off, yes and no as well. Such values from earlier versions count now.
- **A managed policy that locks a setting which can't be locked** is named in Diagnostics and in the log. Before, such a lock did nothing and nobody was told.
- **What you set for one run**, with `--autonomy`, `--allowed-tools`, `-c` and the like, goes back to what it was also when the command is killed or the computer goes off. Before, a chat could stay at Max.
- **A huge list with wrong entries**, in a request or a file, no longer takes several gigabytes of memory.
- **Programs of yours that add agents to the list** can do so however many chats were answered. When the list is full, the message says so, and clearing it helps.
- **`goodvibes support-bundle inspect`** says when a file is no report of GoodVibes. `goodvibes support-bundle import` is gone, as it did the same and imported nothing.
- **`goodvibes sessions import`** ends with an error code when a program could not give its conversations.

#### Chats, agents and projects

- **Finished steps in a chat** say what was done, such as "Clicked "Buy"" or "Looked at the board", without the internal name of the tool in front.
- **A chat that you move to another project while it works** moves as soon as its reply is over, with its agents.
- **Moving a chat to another computer, or saving it as a file**, takes only the chat and its agents along. The chat you moved takes no more messages here, and you are told which folders still hold changes.
- **A project folder that you rename or move** is no longer made anew with only one file in it. The chat says how to go on in the new one.
- **Agents with a copy of a project in a subfolder** follow the `AGENTS.md` files of the folders above it, as a chat there does.
- **Full-screen programs in the terminal of the web app** have their whole screen again when you come back to them, and the arrow keys work.
- **Deleting a chat with a mistyped ID** says that there is no such chat. In the terminal app the beginning of an ID is enough.
- **The request that writes a summary** counts in the figures of the chat when you shorten it yourself.
- **Chats from your channels on several computers**: What you went back before or deleted on one of them doesn't come back from another.
- **An agent that you add twice to a room** keeps its chat.
- **`/model default`** gives the chat the model that new chats begin with, in both apps, and leaves the model of all chats as it is. A model that you type in the web app is kept for new chats, like a picked one.
- **Archived chats** are no longer opened by themselves, at the first start in a browser or after you deleted the open chat.
- **How many characters may stay** when you shorten a chat is asked only where the number counts. The older messages are read whole also with a small number.
- **A chat can't get an empty title** any more.
- **The branches of a chat** are only the chats that were forked from it, no longer the agents it has started, also right after the chat has arrived from another computer or a file.
- **A contract that is run again** numbers its attempts on, so that they can be told apart.

#### Changes, commits and checkpoints

- **Going back to a checkpoint** puts back every folder the chat works in, in both apps, and names those that went back and those that stayed, with the reason. Both apps say that the chat goes back together with the files, and how many messages went.
- **A checkpoint that you keep yourself** holds the files of all folders of the chat and stays as long as the chat. Before, it held only the first folder and could be gone after 20 more messages or 14 days.
- **A file that came after the last commit** can be deleted from the changes, after you confirm. Both apps say that Git can't bring it back. Before, taking it back only said to delete it yourself.
- **A file that was renamed and then changed again** is unstaged and taken back whole from every view.
- **Commits without a signature**: When your Git signs every commit, you read beside **Commit**, and once it is made, that GoodVibes doesn't sign it.
- **`:wq`** sees new files also when your Git is set not to list them, and says how many files are really committed. Before, it could say that nothing had changed and close the app.
- **In the middle of a merge**, `:wq`, **Commit everything** and a commit for GitHub name the files that still have conflict marks in them, and commit nothing until the conflict is solved. Before, the marks went into the commit.
- **Before you remove a worktree**, GoodVibes names the chats that are at work in it.
- **Compare Branches** names the commit that is checked out when no branch is, and you can choose it.
- **Empty views of the changes** say what is true for each, such as "Nothing is staged.", and over SSH that the changes can't be shown.

#### Web app

- **A project whose folder doesn't exist**: The web app says so and offers to create it. The path of a file is refused with the reason, and a project that is in the list already is named as such.
- **Keys**: The key that opened the search, the settings, the shortcuts or the files closes them too. `Ctrl+P` no longer opens the browser's print window while a window is open. The search has an entry for the settings.
- **"Offline"** is shown only when GoodVibes can't be reached, no longer whenever the internet is missing. A wrong or outdated access token is named as the reason, with where to find one that works.
- **Terminals** are easy to read in light themes, in all their colors, and open faster. The output of commands has no leftover terminal signs in it.
- **Fork and export** before the first chat say that no chat is open yet.
- **Hints** no longer send you to pages that aren't shown because they are switched off. They say where to switch them on.
- **Colors** of a bad number in a plugin's panel, of the branch that is shown and of the dot for the wake word are there. The chosen autonomy level, also the word "YOLO!", and "Set it up" beside the assistant are easy to read in every theme.
- **The 12 tabs of Work, Automation** stand on one row.
- **When the open chat is deleted elsewhere**, the web app says so and goes on in another one. What you were writing and its files go along.

#### Terminal app

- **Shortcuts** with Ctrl and Alt work with Cyrillic, Greek, Hebrew and other keyboard layouts, and the number pad works without Num Lock.
- **The message you are writing** is not lost when you look at an earlier one with Up and change it, or when Esc or Ctrl+C has emptied the message box. Undo (`Ctrl+Z`) brings it back.
- **Hindi, Thai, Tamil and Bengali** are shown with every letter in terminals like tmux, and no stray letters stay behind.
- **The branch of the chat's folder**, changes that aren't committed, and the autonomy level are those of the chat that is open, also after you went to another one or stopped a reply.
- **A key in `keybindings.json`** that can't be used is named, and its action keeps the usual key. Spellings such as `pgup`, `del` and `shift+k` work.
- **Scrolling sideways and the side buttons of the mouse** no longer move the chat or count as a click.
- **A slash command** that is unfinished or mistyped shows how it goes and does nothing else. `/checkpoint restore` without an ID no longer saves a new checkpoint.
- **The line "Back to bottom"** names the key that leads there while you are writing.
- **With `--inline` and `--accessible`**, a chat you go on in begins with its last message and the answer to it, also while that answer is still being written.
- **When the open chat is deleted elsewhere**, the terminal app says so and goes on in another chat or a new one. What you were writing stays.

#### Command line

- **`goodvibes run`**: A setting given with `-c` counts for that run alone. `--schema` checks the answer against the whole schema and names the field that doesn't fit. `--max-budget-usd` says when the price of a model isn't known. `--continue` goes on in your own last chat, not in that of an agent, and doesn't add the folder to your projects.
- **Keys of providers**: `/login openai <key>` and `goodvibes auth set openai` store the key where the provider looks for it, and say that the provider is set up. `goodvibes auth delete openai` deletes it there. When you choose a model whose provider isn't set up, they say so at once.
- **Commands that only read** no longer switch a part of GoodVibes on. They say that it is off and how you switch it on. Commands that make something switch their part on only when they succeed, and say so.
- **Mistyped IDs and names**: Commands that find nothing to switch, delete, cancel or close say so and end with exit code 1. `goodvibes mcp change` no longer adds a second server, and `goodvibes trust` says when there is no such folder.
- **A rule or a flag with an unknown tool name** is taken, and GoodVibes says which tool you may mean, such as `exec` for `bash`.
- **When your organization allows no more**, setting the autonomy level says which one counts and why.
- **`goodvibes ps wait`** waits until the agent has answered every message that waited for it. It ends with exit code 130 when the agent was stopped, and names the reason when it failed.

#### Your assistant

- **With the daily briefing switched off**, it looks within the hour at what would have waited for the briefing, and brings up an entry for a day at 8:00 that day. A new time for the briefing counts once you have typed it.
- **Changes to an entry of its list** while it looks for a computer to do the work stay, and an entry that you mark as done meanwhile isn't handed off. It reads the times of its entries on your clock, and a day that doesn't exist is named as such.
- **A channel that isn't set up** is no longer confirmed when you ask it to write there. It is told which ones there are.
- **Old chats in which it only looked at something** are deleted on each of your computers. Chats you wrote in stay.
- **The terminal app** says of a schedule the assistant does itself that the assistant does it, and its list of keys leaves out keys that you took away.
- **Its settings** count only the connected calendars that are switched on.

#### Groups of machines

- **All machines share** the limit for tool rounds, when a chat is shortened, how much another program is given of a chat, what the terminal app shows, the default program, and the prices of the usage history.
- **When you disconnect a machine**, the other one says so, on which machine that was, and that you connect it again there.
- **Changes on two machines that can't reach each other**, such as a new name for the group and a new key, both stay.
- **A computer that you take out** loses its access token here too. When one can't be let in, groups of machines are switched off there again if they were off before.
- **`goodvibes cluster route`** names the machine that a workflow step would really go to.

#### Remote access and your devices

- **The code for the relay** can be scanned in GoodVibes, and alone connects a browser, a terminal app or a desktop app that is paired already. Showing it again adds no second one to the list, and each row says when its code was made and whether it was used.
- **When the relay gets another address**, GoodVibes names the devices that need a new code. In a group of computers they learn the address by themselves when they connect another way.
- **A relay of your own**: The app, the docs and `goodvibes relay serve` say what it needs in front of it.
- **The browser on the computer itself** is a device of its own and no longer passes for the phone that was paired last.
- **Keep it awake** says when the computer can still go to sleep and why, and also counts while remote access goes through your own web server.
- **Passkeys**: The card says that a passkey is only asked for once you have chosen when. A second one in the same password store no longer replaces the first, and closing the browser's question says "No passkey was made."
- **Stop it** for a device you lend keeps what you set to **Never**.
- **A notification that reached a device** is no longer listed as not delivered.
- **A device that may only chat** no longer gets forms, switches and keys in the settings, on the Automation page and on the board that are refused when it uses them. It sees how things are set. Lists of triggers, schedules, workflows and folders don't show it the path of your home folder.

#### Signing in, backups and updates

- **`goodvibes backup transfer https://…`** fetches the backup from a computer that you reach over Tailscale, Cloudflare or your own web server.
- **Passkey: through a relay** asks for one only when a request comes through the relay.
- **Wrong pairing codes, wrong passcodes and unsigned webhooks** count only for the address they come from, so strangers can't keep you from pairing a device or hold up messages from Slack and WhatsApp.
- **A phone that is connected over the relay** keeps the computer awake, as others do.
- **With GoodVibes open in your network** and nobody signed in by itself, the start says that every browser needs a code.
- **The web app for phones and browsers** is there also when only the desktop app is installed. When its files are missing, the page says so.
- **A copied installation** says that its assistant works on both computers, and **Stop Here** stops it with its schedules, watches and channels.
- **The uninstaller** names and deletes the data of the background service also when it lies in a folder of your own. `goodvibes service uninstall` says when the service could not be stopped and what still runs.
- **The docs** no longer say that the checksums of the desktop packages are signed, say that version 4.7 gets security updates, and describe the settings that stand in no screen.

#### Desktop app

- **Open new window** works on the Assistant and Profile pages, and says why when no window can be opened. Links with `goodvibes://` open Plugins, the Assistant and your Profile too.
- **With several windows open**, a request of an agent to use the browser brings one notification.
- **When GoodVibes can't be started**, the app says which program it tried and why, and no longer that GoodVibes isn't installed.
- **Dictations** are written down by the service you chose. Before, a program on the computer did it whenever one was installed.

#### Cloudflare and other computers over SSH

- **A pasted address** such as `https://chat.example.com:443/` is taken as the name in it. A name that can't be set up is refused with the reason.
- **Another name at Cloudflare** leaves the email addresses that get in, and your own rules, as they are.
- **After Switch off**, GoodVibes can be reached again as soon as you open the tunnel. If Cloudflare asks for no sign-in there any more, the tunnel stays closed and says so. Setting it up works again after the tunnel or the sign-in was deleted, renamed or moved at Cloudflare.
- **When Cloudflare refuses a step of the set-up**, the message says which one, such as the DNS record, so that you know which right the key needs.
- **A tunnel that has lost its connection**, or never got one, says so with the reason.
- **The tunnel leads to the port where GoodVibes really is**, also after that has changed.
- **cloudflared from Homebrew**, or in a folder that only your own group may change, is used. If one isn't, the page says which file is the reason and what to do.
- **Tunnels that you deleted** are no longer listed. A sign-in can be for a path or have a `*`, a DNS name can have a `*` or an underscore, and GoodVibes finds the name of your team by itself.
- **Work with `--ssh` that can't start** says what is missing there. The top line names the other computer.
- **A search with a pattern over SSH** also finds long matches in very long lines.

#### Triggers, schedules, workflows, hooks and work contracts

- **When you write in the chat of a run**, such as one of a schedule or a trigger, you get the permission cards there as in any other chat, also those of agents it has started, and also when you write from a channel such as Telegram. Before, what needed a card was refused.
- **A hook that asks you** shows a card before a reply, and the reply goes on or stops by your answer. Before, it refused every reply. The card says which hook asks and what, and so do the message to your phone, your assistant, an editor and `goodvibes run`.
- **A hook that decides by a command or a web address** does what you chose when that says no: it warns, refuses, asks you or skips the hooks after it. Hooks before and after a reply always run, and the choices after a tool or a reply are only what can still happen then. "Allows" is now called "Skips the hooks after it".
- **Work contracts**: With a decision model set, the work of an attempt is checked by the criteria, and one that misses them goes into another round with the reason. A criterion that you add or reword is checked for finished attempts too. Taking an attempt says what happens to the others, and a worktree with files that are in no commit, or with another chat at work in it, stays. A contract is "ready to take" when one of its attempts can be taken and none is at work any more.
- **The words a trigger waits for** are looked for in what was said, whatever the capitals, and both apps show them with the trigger.
- **The folder of a trigger's command**, such as `tools`, is looked for in the project of the trigger.
- **A time that has passed**: When the agent plans something for it, it is told so, and nothing starts. What came due while GoodVibes was off still runs.
- **Before you delete a workflow**, GoodVibes says that something starts it only when that is certain, and otherwise where its name occurs.

#### Commands, rules and levels

- **A rule that refuses a folder** counts also for deleting, moving or copying the folder around it, and for code that reads, moves or copies it where the path is written out.
- **What you allow or refuse for a chat** counts for the agents it starts, and is kept over a restart.
- **When the decision model is in doubt or doesn't answer**, a message that you let through is passed on, and failed checks are told and repaired.
- **At Medium**, a command is kept off the network only when the decision model is sure that it needs none, and the message names what gives it the network. Commands written out in the command itself (`<<EOF`) are read like those in `bash -c`, so no card comes for harmless ones.
- **A never-run entry** that only stands in a comment, or in a text that is shown, searched for or used as a message of Git, no longer stops the command.
- **A script piped from the internet into a shell** from Python or JavaScript is treated as the same plain command is. Before, it was refused at every level.
- **No card comes** for copying a start-up file or looking at Git's hooks. When something changes them, the card says that they run by themselves.
- **The agent's commands** get the folders, settings files and certificates of your own environment, such as your company's certificate for Node. Its Git reaches servers directly where your `no_proxy` names their range.
- **Git remotes** that the agent renames or removes in a worktree or a subfolder are changed in full. GoodVibes says that Git pushed only when the server has taken something, and `git subtree push` signs in as a plain push does.
- **Closed files in a repository**: `git add -A` stages everything else, and the agent is told which file was left out. When it commits your dotfiles, your Git settings stay out of the commit instead of going in as a dead link. Adding a closed folder such as `.ssh` says so too.
- **Build tools such as CMake** that note where Git is find it there in the next command too, and when you build yourself. Before, the noted path held only while a command ran, in every project on macOS and with a closed file in the repository on Linux.
- **Deletions**: One written as `node -pe "…"` is seen like one behind `node -e`. For `git -C`, `trap … EXIT`, functions and `rm "~/notes.txt"`, the path shown is the file that is really deleted. A folder called `~` in a project can be deleted with `rm -rf "~"`.
- **Commands that only search for or show a dangerous text** run with `sudo`, `timeout`, `ssh`, `docker exec` or `watch` in front too. Everyday `awk` commands, Node options, `tsx watch` and aliases such as `ls='ls --color=auto'` no longer bring cards.
- **Projects on a USB stick or an external drive** can be added and worked in, and so can those in root's home folder when GoodVibes runs as root.
- **Conditions of workflows, hooks and skills** that ignore capitals find them outside English too.
- **On a Linux without a folder `/lib`**, such as Guix System, commands of plugins and commands that may only read work.
- **A command that succeeded** no longer shows the false error "Function not implemented".
- **A decision model that failed its measurement** is shown as failed, with the result and what is needed. The page counts only the kinds of decisions that GoodVibes really asks about.
- **Models of the servers in `providers.localEndpoints`** are in the list of models, also when the address is written without `http://`.

#### The agent's tools

- **Edits**: A regular expression keeps amounts like `$5` and shell variables in the new text. Edits of notebooks follow the match mode and name every cell they changed. A forgotten content leaves a file or a plan as it is.
- **Searching the code by meaning** looks again at files that have changed. Keeping the index current stays on after a restart and covers every folder, and the index of a project or a copy that is gone is deleted.
- **The map of a project** lists real declarations only, with exported constants and abstract classes.
- **Scripts of the agent** hand over paths, dates and sets as they are meant, call the tools of MCP servers by the names the agent knows, and name a call that failed unnoticed. One that was cut off goes on where it was.
- **Several SQL queries in one call** each give their rows, and columns of the same name are all shown.
- **Gemini models** are told the right kind of value for every parameter of connected tools.
- **Background processes**: The agent can read what one put out after it was stopped.
- **Search results from Brave** are plain text.

#### The agent's browser

- **A page waits as long as its site needs**, and a press is never sent twice.
- **Every page an agent works on keeps moving**, also when another one is opened.
- **A press that the level lets through, or that you allow, is carried out**, and the card says what the agent presses, types or chooses and on which site.
- **Menus, lists and ticks**: The agent clicks with the mouse, sees the choices of a page's own lists and menus, whether a box is ticked and what a field holds, and is told when a field doesn't take what it typed.
- **Live connections of pages work**, so chats and boards do too. Where a page may not connect, you and the agent are told which address and why.
- **Large pages load as fast as in any other browser**, and very large ones open. Large files that a page sends go out at once, also in a Chrome of your own that you connected (from version 142 on).
- **When you close a page on which the agent had asked you for something**, the chat goes on.
- **Lists that take several entries**: The agent chooses several, takes one back and is told what is chosen now.
- **Typing**: Search fields and lists that react to keys show their suggestions. A period, a percent sign and the like arrive as what they are; before, a period deleted the next character. Into a field that can only be read, the agent no longer writes, and it is told so.
- **Scrolling** goes as far as the agent asks, in the page or in a part of it, and it hears how much is left.
- **Tags, sliders and color fields** take what the agent enters, and an order with a card and a code from the bank goes through where the button waits for keys.
- **Buttons that count down or change their name** under the mouse are pressed.
- **Downloads** also arrive when the files of your chats lie on another drive.
- **A PDF that a page shows inside itself** is named to the agent with its address.
- **When a site can't be reached or answers with nothing**, the agent and the apps say which address that was and why.
- **Addresses without `https://`**, such as `example.com`, open from both apps and the command line.
- **A file that could not be sent to a page** can be chosen again.

#### Models and providers

- **Models that think** at DeepSeek, Kimi, OpenRouter and other services in OpenAI's format go on after their first tool. Before, the service refused the request. The same holds for a chat in which another model used tools before, at Gemini 3, Claude, GPT and Mistral.
- **OpenRouter's Auto, NVIDIA's Nemotron** and other models with the provider in their own name answer again.
- **Google Gemini**: A short limit no longer looks like an unpaid bill. GoodVibes waits as long as Google asks and sends the request again. What the model thinks is shown while it works, and counts in the price of a picture.
- **The thinking of MiniMax and of local servers** is shown as thinking, not in the answer. The answers of Mistral's models that think are shown whole.
- **Claude at OpenRouter** and other services in OpenAI's format keeps what it has read of a chat, so that only what is new costs the full price.
- **A model at several of your providers** shows the price and size of the one that is asked first. Of those where it can read equally much, that is the cheapest. Its name also works without the way it is billed.
- **Long chats**: A summary that is made without a model keeps the newest results, and the next one keeps what stood in the one before. When a chat could not be shortened, it says so once, and you don't pay for another summary with every message.
- **A limit of a provider** disappears from the settings once it is over.
- **An answer that breaks off** in the middle of the work has the reason below it, and the agent answers your message with its next step.
- **The limit in dollars for keeping a chat ready** counts what the chat had cost before a restart.
- **When the decision model can't be reached**, the chat and the settings say so, whatever it was asked. For each message it is asked only once whether a model is up to it. Replies that you stop no longer count as its failures.
- **A decision model on your own server** whose name is a path or has spaces in it is asked like any other. Before, every decision with it failed. `scripts/calibrate.ts` also measures a Laya server, and with `--all` the decision of the assistant too.
- **Use of a model that GoodVibes did not see** can be added in the terminal app too, under **Measurements**, and counts for every program. What you added earlier is shown now as well.
- **Measurements that your program refuses** are shown as failed, with its reason, and no longer as sent.

#### Claude Code, Codex, Muse and OpenCode

- **Used-up limits**: The chat says which limit it is and when it resets, with the time zone. Codex's limits are called by their real length.
- **A server that a program has started** no longer holds back your message when the program has to start again. The chat says what ended with it.
- **Stop on a reply of Claude Code** ends only what that reply has started.
- **After `/clear` as the first message to Claude Code**, the earlier conversation stays away.
- **When Claude Code asks you something**, the step says what it asks, no longer the name of its tool. **A sentence of Claude Code** is shown once, also when a result comes while it is written. What you typed to it in a terminal reaches it once.
- **Launch arguments**: Every value reaches Claude Code, and a word that belongs to no option is named when you save.
- **PDFs** reach Claude Code as documents also when they are packed or were saved more than once.
- **Imported conversations** show only your own words.
- **Muse** is shown as signed in only once that is known. **OpenCode** is no longer called "not signed in" when it works with a key from elsewhere.
- **Back to the program's own model**: OpenCode and Codex answer on their default model again when you go back to it. Before, they went on with the one you had chosen.
- **The thinking level at OpenCode** counts also when you leave the model to it, and **None** reaches models that have it. `goodvibes run --effort` says when a program did not take the level.
- **A missing MCP server**: The chat says when OpenCode works without one of yours, and why.
- **Photos** that are turned or converted for a program no longer become larger than the program takes.
- **The ways to sign in to Antigravity** have the same names everywhere.
- **After you sign in with another account or sign out**, both apps show the limits and models of the account that is signed in then. Where Codex isn't signed in, it says so in place of its limits.
- **Your OpenCode server**: Its card says whether it doesn't answer or doesn't take the password. Before, OpenCode was shown as signed in.
- **A new name for a program** shows at once everywhere, and GoodVibes asks the program again after every saved change.

#### Other ACP agents, and GoodVibes in your editor

- **Your MCP servers and GoodVibes' tools** reach agents that take no servers over HTTP. When an agent can take none at all, the chat names what is missing.
- **An agent counts as installed when its chats find it**, also by the path or the `PATH` in its settings. Its conversations are taken in, and `goodvibes drivers` and `/drivers` list it. The terminal app can remove one that you have added.
- **Shortening a chat** with an agent that has no command for it: The agent goes on from the summary. Before, it kept the whole chat. When you take the summary back, the agent knows the whole chat again.
- **A message that an agent or Antigravity refuses while it works** no longer stops the reply from ending as usual.
- **In your editor**, a question waits until you answer it, also when the reply has ended meanwhile, and no longer counts as denied after two minutes. When the editor can't show it, you answer it in the web app or the terminal app. Questions of Claude Code, OpenCode and Muse come there too. Commands, edits, searches and reads are shown as what they are.
- **Messages that another program sends for later** are kept over a restart. A program that reads an answer as a stream learns which chat was made, and one that names a message that isn't there is told so.

#### Plugins and MCP servers

- **The page of a plugin works in the project of its chat**, in both apps and on the command line, and says which one that is. Before, it worked in whichever project was used last. Pages made for **Work** or **Places** stand there, under **Plugins**.
- **Trust**: The screens say that a plugin doesn't run until you choose how far you trust it, and what it needs to run.
- **A button that a plugin marks as dangerous** is asked about once in the terminal app too.
- **Catalogs**: The command line goes by your list of trusted publishers as the web app does, and another catalog of the same name can't make the real one look outdated.
- **A new version that needs a newer GoodVibes or more trust** leaves the version before it running, and the row says why. A plugin that you stopped stays stopped.
- **Hooks**: When several change a message, each works on what the one before made of it. What they warn of stands in the chat, failed commands and rules without effect stand in the log, and a message you write into a running reply is shown as you wrote it.
- **Requests, webhooks and texts of plugins**: A trusted plugin can set the Authorization header, a webhook gets what stands behind the `?`, and long texts are encoded whole.
- **`goodvibes plugin`** stops at an option it doesn't know. An address that ends in `.git` is taken for a Git repository.
- **Questions of MCP servers** come as a card however their fields are described. When one can't be shown, the chat says what was asked.
- **Sign-ins and keys of MCP servers**: When a service refuses to renew one, GoodVibes says so. A server whose key can't be read at the moment is saved all the same and starts when the key is there. The header for a saved key can be changed.
- **A lost connection to an MCP server** is noticed, also after your computer slept.
- **MCP servers from a `.mcp.json`** with `${VARIABLES}` in their headers, addresses or arguments get the values. When you take them over, GoodVibes says which server gets a key, and which variable has no value and where to enter it.

#### Knowledge, memories, skills and templates

- **The line under a reply** names only the memories and the knowledge that the reply was really given, including what the agent looked up. It says "Given" now. You switch it on under **Appearance**.
- **The agent finds more**: by a part of a word, and in languages without spaces, however many newer entries there are. It is told how many memories wait for your review and can read all of them.
- **Collect** brings the newest entries when you give no task, and says why when it finds nothing. **Insert in Chat** puts what was collected into the message box and sends nothing by itself.
- **Suggestions about memories** go away when one of the memories was changed or deleted, or when you keep it.
- **Memories that count only in one chat** are deleted with it, also while memories are switched off.
- **The list of memory runs** says how many memories were looked through, how many were marked as out of date and how many suggestions there are.
- **Going back to an earlier text of a skill** says beforehand what it does, also works on changes from the time the skill was a file, and stays after a restart for a skill of a plugin. Every change to a skill's file stands in its history.
- **Deleting a skill** deletes its history too, and the question says so. The terminal app can delete skills that are kept in GoodVibes: `Ctrl+D` or `Delete`, pressed twice.
- **What a skill needs**: The list and the agent are told which programs and environment variables are missing.
- **Proposed skills** keep the letters of every script in their names, come only once for the same instructions, and go with their chat. Nobody asks any more why you turn one down.
- **Deleting a template** that others take in names those others first. One with a missing part says so instead of being sent with the placeholder in it.

#### Files, pictures and web pages

- **Numbers in Excel files** have their currency, unit, thousands, leading zeros and fixed text, such as `02134`, `INV-0042`, `$1,234.50` and `(500)`, in the web app and for the agent. All digits are kept where Excel would round.
- **Files of this chat**: **Copy** copies a picture as a picture, and a PDF or an Office file as its text. Pieces of code are saved with the right ending, such as `main.go` or `install.sh`. An empty file is shown as empty, and one whose contents are still on their way says so.
- **HTML mails and web pages** reach the agent with the numbers of their lists and the columns of their tables, also those written with Outlook. Lists that go on, count down or have letters are numbered as a browser shows them.
- **A cropped AVIF picture** is shown and sent to the model without the parts that were cut away.

#### Mail, calendar, notes about you and your home

- **Mails you wait for** are waited for on every machine of a group, so the notice also comes when the one you entered it on is off. It comes once, also when the mail server hands the mail over only at a later try.
- **When the agent answers a mail** and names no sender, the answer goes out from the address the mail came to.
- **Mailboxes that only receive**, set up in the settings, are in the list with the others. When their password is refused, the mail screens say so.
- **Another mailbox in the settings**: All its mails appear, also when it is another user of the same server. The assistant isn't given the old one's mails as new, and sent mails don't land in the Sent folder of the wrong mailbox.
- **A mail that was out of the inbox** for a while stays in the list once. Those that are there twice from earlier become one again.
- **Your answer to an invitation** is for one date or for the whole series of a repeating meeting, as you choose. When the invitation is from a calendar file or a feed, GoodVibes says that the organizer doesn't hear of the answer, and keeps it. If it doesn't know with which address you were invited, it asks for it.
- **Calendar files**: GoodVibes says when a file is no calendar or cut off, and how many events could not be read. The name you give the calendar stands at its events, and the terminal app has a field for it too. Importing the same file again updates its events instead of doubling them, and those that were doubled before are there once again. Copies that you changed or answered all stay.
- **Repeating events** keep their times when you change the whole series from a date that you had moved. When the agent enters a time zone that doesn't exist, it is told so and corrects it.
- **Your own birthday or anniversary** is brought up when you chose a reminder for it.
- **Notes about you**: "Undo Last Change" brings back the notes you deleted, one after the other. A note that the agent is to be told "Always" is told, also with an address in it, and ordinary notes no longer pass for an address.
- **Chats that you export or share** keep words such as "will", "rose" or "user" when your name or the user name of your computer is such a word. Your name itself stays out.
- **Home Assistant**: The agent is told correctly which actions wait for your approval.

#### Purchases and stored keys

- **Whether the shop took an order** is read from what its page says about this order. An order that failed isn't shown as bought because the page names an order number, and a thank-you page that mentions reCAPTCHA or 3-D Secure counts as what it is.
- **Shops in German, French, Spanish, Italian, Dutch and Portuguese**: Their thanks for an order and their words for a refused payment are understood without a decision model too. Before, such a purchase stayed open as sent.
- **An order that was sent** counts as missing only when the shop's list of orders really shows that. Before, the agent could order the same thing a second time.
- **A purchase that wasn't ordered in its time** is shown as not bought at once, and not only after the next start.
- **Limits that you change on another computer of your group** count for a purchase that waits here: you are asked about it anew.
- **Exchange rates that could not be read** are named as the reason why your limits don't count a purchase. They are read once more before the order.
- **A place in 1Password** works as the client secret of single sign-on, and of an app you registered for an MCP server.
- **The email address for Jira, the user names of mailboxes and calendar servers, and the address you send from** are no longer hidden like passwords in logs and from the decision model.
- **Logs and support bundles** hide the password in every kind of address, such as those of MariaDB, SQL Server, MQTT or Neo4j.
- **Chats that you export or share** keep the line breaks of a message that is JSON, and a value whose name holds your home folder.

#### Channels and voice

- **Telegram** is heard again after a week without messages. What was written while you had stopped the channel isn't answered later.
- **Slack channels given as `#general`** and Telegram groups given as `@my_group` reach GoodVibes.
- **A channel whose secret address was deleted** says so and has a field for a new one.
- **A channel that doesn't work** is only told when that lasts for more than five minutes or its token is refused. That it works again is told too, also after another token or a restart.
- **Dictating in the web app** uses the service you chose.
- **A wake word of your own** is the only one that counts, and the card names what writes down the message after it. Every voice of your own speech server can be used.

#### GitHub, GitLab, Forgejo, Jira and the others

- **Failed checks**: A run that was canceled or waits isn't called failed. One failure starts one repair, in a project that has the repository. A watch goes on after the first checks, so that later ones are told too.
- **Pull requests** go to the real main branch when you name no other.
- **GitLab** shows the pipelines that decide on your branch.
- **Jira and Azure DevOps**: Issues and work items of the agent keep their headings, lists, code and links.
- **`goodvibes ci`** waits until the checks are finished and ends with an error code when one failed.
- **Webhooks**: Their secret is entered where you sign in to GitHub, GitLab and Forgejo. A report about a failed check reaches every branch it is about.

## [4.7.1] - 2027-01-01

What is switched off is no longer shown, and comes as soon as you switch it on. An approval card shows the lines that change, and the terminal app answers the cards of other chats. Three things GoodVibes could do already have a place in the apps now: the memories it is unsure of, the last runs of your hooks, and the history of your browsers.

### When you update

- **Pages of parts that are switched off are gone** from the web app and the terminal app, with their rows in the menus and their commands. Nothing is deleted: switch a part on under **Settings** → **Modules** or in `/modules`, and its page is back with all that was there. ([Why](docs/design-choices.md#what-is-switched-off-is-not-shown))

### Changed

- **The card shows the change**: When the agent wants to change a file, its approval card has the lines that go and those that come, in the web app, in the terminal app and with `--accessible`. The cards of Claude Code, Codex, OpenCode and ACP agents have them as far as the program tells what it is about to change. Before, you saw only which file it was. ([More](docs/autonomy-and-permissions.md#what-a-card-says-and-your-answer))
- **Cards of other chats in the terminal app**: `Alt+D` or a click opens the card of another chat, with its name, and you answer it without leaving yours. Until then it is a row above the message box, so that what you type answers nothing by mistake. The web app could do this already.
- **An edit that can't work is not asked about**: When the text it is to replace isn't in the file, the agent is told at once. Before, you allowed it first and then it failed.
- **Memories to review**: Memories that are uncertain, or not confirmed for a long time, stand under **To Review** in the web app, where you keep or delete each. In the terminal app they are the first ones in the list, and `Ctrl+A` keeps one. The agent can go through them with you.
- **The last runs of your hooks** stand with them: what each was about, whether it allowed or stopped that, and why. The agent can look them up.
- **Browser History** under **Knowledge** reads in the history of the browsers you choose and keeps a note about each site. Before, only a program or a script could start that.
- **`goodvibes run --output json`** lists `steps`, what the agent did and how each step ended, and `changedFiles`. ([More](docs/cli-flags.md))

### Fixed

- **Replies that a restart cut off**, or that were not delivered, leave the list of those once their chat has gone on. Before, they stayed until you put each away.
- **An agent that gets another message while it works** is waited for until it has answered that one too. Before, the chat that started it went on with the first answer.
- **A model of another ACP agent** that you choose in a chat switches the chat to that agent. Before, the chat stayed with the one it had.
- **How long a step took** counts only the work, and no longer the time the card waited for your answer.
- **The terminal app for screen readers** (`--accessible`) says **You** and **GoodVibes** before what each wrote, and no longer repeats its first lines or shows an internal name for the Medium level.
- **Finished steps in an editor** (ACP) keep their title.
- **The list of modules in the web app** begins with those you can switch on and off.
- **The model button of a new chat** in the web app says **Automatic** when GoodVibes picks the model. Before, it said "Choose a model", as if nothing worked without that.
- **`/queue delete`** says so when no such message waits. Before, it always reported success.
- **What you chose for the skills of a plugin** is forgotten when you uninstall it, also while GoodVibes is stopped.
- **The texts about channels** say with which messengers you can chat, and to which ones GoodVibes only sends: Matrix, Microsoft Teams, Mattermost, IRC and webhooks. The fields for a webhook secret of Teams and Mattermost, which did nothing, are gone.
- **The texts about rules for tools**, `--allowed-tools` and `--disallowed-tools` say that they count for GoodVibes' own agent. `goodvibes run` tells you when the chat runs with another program.
- **The settings `decision.secretKey`, `embeddings.secretKey` and `voice.wake.enabled`** changed nothing and are gone.

## [4.7.0] - 2027-01-01

GoodVibes' own agent works with models on your own computer now: it gives them the tools they have room for, and knows how much they take in. The Medium level asks you when no decision model answers, a card says why you are asked, and you can say why you deny it. Where nothing is set up yet, GoodVibes shows what can answer and sends your message once something can.

### When you update

- **Medium without a decision model asks you about everything but reading.** Before, it ran everything, like Max. Set up a decision model, or choose High or Max, to let the agent work without asking. High still acts like Max without one.
- **Schedules, triggers, watchers and fixes of failed CI checks at Medium can only read while no decision model answers**, because nobody is there to be asked. The **Automation** page says so. With a decision model, or at High or Max, they do their work.
- **Programs that use GoodVibes as an MCP server** follow Medium when you have never chosen a level. Before, they followed Low.

### Added

- **Tools that fit the model**: All 33 tools of the agent take 6,000 to 9,000 tokens, which is half of what many models on your own computer take in. Such a model now gets those for files and commands in full and the others in a short form, and with the error the explanations when it calls one wrongly. A model with very little room gets as many as fit, what you use most before what you never use, and looks up the rest by name. ([More](docs/providers-and-models.md#tools-that-fit))
- **Models on your own computer**: GoodVibes asks Ollama, LM Studio and llama.cpp how much a model takes in, and shortens a chat in time. That also holds for a server you have added by its address, on this computer or on another one in your network. Ollama often sets only about 4,000 tokens aside and leaves out the beginning of a longer chat without a word, so GoodVibes has it use 32,768 and tells you. When a model is loaded with too little for an agent, the chat says so, and how to change it. ([More](docs/providers-and-models.md#models-on-your-own-computer))
- **Context size in the terminal app**: **Context Size of This Model** under **Context** in `/settings` sets how much of a chat a model takes in at once. The web app had this already.
- **A guide where nothing can answer yet**: An empty chat shows what you can use: Claude Code or another program on your computer, a ChatGPT subscription, an API key, or a model of your own. A message you have already written is kept and goes out as soon as something can answer. Before, you got an error.
- **Why you are asked**: An approval card says what made it necessary. When the reason is that no decision model is set up, it has a button that leads to where you set one up.
- **Deny with a reason**: **Deny Because…** in the web app, `N` in the terminal app, and `/deny <id> <why>`. The agent reads it and goes by it. ([More](docs/autonomy-and-permissions.md#what-a-card-says-and-your-answer))
- **The list of the agent's tools** is in the docs, with what each kind of model gets of it, and why. ([More](docs/providers-and-models.md#the-tools-of-the-agent))

### Changed

- **A new chat is named after its first message.** Before, it stayed "New chat" or "Terminal session" until you gave it a name.
- **GoodVibes' own agent knows the date, the time and the Git branch** with each message.
- **`goodvibes setup`** lets you choose an autonomy level. Before, it offered permission modes by their internal names.
- **The names of 760 files in the source** now say what is in them. Nothing else changes with that.

### Fixed

#### Chats

- **A step that never ran** no longer says "Ran" or "Edited", for example after you denied it. A command that ran and failed still says so.
- **Line breaks in your messages** stay as you typed them in the web app.
- **The summary of a long chat** lists files that were changed in several places at once.
- **Reading aloud in the web app** keeps the speed you chose, with every voice.
- **The answers of an approval card** stay in sight on a phone, however long the card is.

#### Command line and terminal app

- **`goodvibes status`** tells you that the service doesn't run. Before, it started it. `goodvibes-daemon --help` shows its help and starts nothing.
- **`goodvibes run` without a model** says what to set up and leaves no empty chat behind.
- **A mistyped command** gets a suggestion: `/setings` asks whether you mean `/settings`.
- **A short message in the bottom line** leaves the autonomy level and the approvals that wait in sight. Before, it covered them in a narrow window.
- **The details of a question** (`d`) take the same keys for your answer as the question itself.
- **The start screen** shows how many tools the agent of the chat has. Before, it also counted one that it only has while a device is lent to it.
- **`/plugins unload`** without a name says what it needs. Before, it stopped every plugin.
- **`/tree summarize`** with a branch that doesn't exist says so. Before, it took the last message.

#### Plugins, skills and other programs

- **Ollama frees the memory of a model again** when it has not been used for five minutes, or for the time you have set there. Before, GoodVibes told it to keep every model loaded until Ollama is restarted.
- **Installing a plugin from a Git address** works without a branch.
- **A skill that an agent suggests** gets a number when another one has its name. Before, it replaced that one.
- **A chat that is used over the OpenAI-compatible address** answers with its own model, and says which one that is.
- **The settings for the cache of Anthropic and OpenAI** (`promptCache.enabled`, `promptCache.extendedTtl`) count at once. Before, they waited for the next start of the service.

## [4.6.1] - 2026-12-31

A release of fixes. Long chats with GoodVibes' own agent cost less, the agent follows the instructions a project keeps for agents, and undo, `goodvibes run` and several screens now do what they say.

### When you update

- `goodvibes run` now ends with exit code `1` when the agent was refused something. Before, it ended with `0`. Scripts that go by the exit code notice this.
- `goodvibes config set` and the agent can no longer store a setting whose name doesn't exist.
- While you pause in a chat, GoodVibes sends short requests to Anthropic and OpenAI that count as usage, see **What a chat costs**. You can switch that off.

### Fixed

#### What a chat costs

- **Tools are loaded when they are needed**: Claude from 4.5 and GPT from 5.4 on begin with the tools for files, commands, search, the web and agents, and load any other one before they first use it. The text about tools that they read is about 40 percent shorter after the installation, and two thirds shorter with every optional module switched on. Before, every request carried the descriptions of all tools. Other models still get all of them. ([More](docs/providers-and-models.md#tools-on-demand))
- **A pause no longer makes the next message expensive**: Anthropic and OpenAI forget a chat some minutes after the last request, and your next message then paid the full price for all of it. GoodVibes now has them read it once more in time, at a fraction of the price, and stops as soon as that would cost more than it saves. This also works with a ChatGPT subscription, and with Gemini 4 from January 12, 2027 on. It is on from the start. To switch it off, use **Keep chats ready at the provider while you pause** in the settings of both apps. ([More](docs/providers-and-models.md#keeping-a-chat-ready))
- **Long work with Claude**: What a step gives back is stored at Anthropic with the first request that carries it. Before, it was paid for at the full price first and stored only with the request after that.
- **Gemini 4**: Google keeps the beginning of a chat with it by itself. GoodVibes no longer asks Google to store it, which Google refused.

#### Chats and agents

- **Instructions of a project**: GoodVibes' own agent follows the `AGENTS.md` and `CLAUDE.md` of the folders you trust. Before, only Claude Code, Codex and the other programs read theirs. ([More](docs/modules-and-mcp.md#instructions-of-a-project))
- **Undo** takes back only what the chat shows. Other branches of it stay, and so do its other beginnings when you undo the first message. Before, they were deleted too.
- **Two messages sent while Claude Code, Codex or another program is being stopped** are answered in the order you sent them. Before, the second one came first.
- **The first message when no model is chosen yet** says so, and where to choose one. Before, it named a model you had never picked.
- **Steps** say when they wait for you, when they were denied and when they are over, and a reply that waits for you says so too. Before, both could go on saying that they run.
- **The list of chats in the web app** marks a chat that waits for your answer.
- **An approval card** shows the command once. With `--accessible`, it no longer has a frame that screen readers read aloud.
- **The menu of the autonomy level** says whether a choice counts for this chat or for all that have no level of their own.
- **A skill of a plugin** that you switched off, turned down or deleted stays that way after the next start.

#### Git

- **Committing in the web app** takes only what is staged when you have staged some of the changes. Before, **Commit everything, also what is not staged** was always ticked at first.
- **Deleting a chat whose worktree stays** says why it stays, also when the agent had switched to another branch there. Before, nothing was said.
- **Deleting the chat of an agent that was moved to another repository** removes its worktree when nothing would be lost. Before, the worktree stayed, with a warning about work that wasn't there.

#### Command line, editors and installation

- **`goodvibes run`** lists each action that was refused, in the output and with `--json`, and ends with exit code `1`. The agent is told that nobody could be asked. Before, it was told that you had said no.
- **`goodvibes providers use <model>`** counts for the program that new chats begin with. When that program can't use the model, new chats begin with GoodVibes' own agent. Before, the command had no effect when another program was the default.
- **A setting whose name doesn't exist** is refused, with the one you probably meant. Before, it was stored and did nothing.
- **Opening a stored chat in an editor** over ACP shows its messages. Before, it was empty.
- **`install.sh`** works when programs and commands go into the same folder.

#### Settings

- **The web app on a light computer** is light from the first start. It follows the computer until you choose a theme.
- **The name of a group of machines** can be changed in both apps, under **Machines**, and a computer can get a new identity at the relay, under **Remote Access**. Before, neither app had a button for it. When you leave the name of a group empty in the terminal app, it says that one is needed.

## [4.6.0] - 2026-12-31

GoodVibes has an assistant of its own now: one lasting chat with an agent that also works between your messages, on whichever of your machines is on. You can call it, and the agent of any other chat too. While an agent works you go on talking with it, and you see its browser and can take it over.

### Added

- **Your assistant**: One lasting chat above all others, in the web app, the desktop app, the terminal app and on the phone. It looks at new mails, your calendar, dates, GitHub checks, and what schedules and agents have done, and writes to you when something is worth it. Once a day, at the time you choose, it writes a briefing. What has a day or needs another look later stands on its list, which you can read and change. You need nothing but a click on its place to set it up.
- **What you make of it**: Its name, its figure or a picture of your own, how it talks, its voice, and in your own words how it works. You choose the program, the model and the autonomy level in its chat, as in any other. All of it can be changed under **Customize**, or by telling it.
- **Work for other agents**: The assistant gives longer work to agents, in any project on any of your machines, and tells you when it is done or when one of them asks something. When the machine with that project is off, GoodVibes wakes it, or the assistant says which one has to be turned on, and the work begins once it is.
- **The assistant in your chat channels**: For each channel you choose who answers there, the assistant or a project, and which channels get what it writes by itself.
- **The assistant on all your machines**: In a group of machines, its chat, its list, its settings and its files are on all of them. It works on one at a time. When that one goes off, another one goes on after a few seconds, also in the middle of a reply, and when its main machine is back, it returns to it.
- **Calls**: Press the phone in any chat and talk. The agent hears when you have finished and answers aloud, without another press. When you speak, it falls silent and listens. It says in a word or two what it is doing while it works, and everything that was said stands in the chat. Calls work in the web app, on the phone and in the desktop app.
- **Each part of a conversation chosen for itself**: What listens, what writes down, which model answers and what speaks, in the voice settings of the web app and under **Speech Services** in the terminal app. A smaller, quicker model can answer in calls while the chat keeps its own. **Begin the answer in the first pause** makes answers come sooner; it is off until you switch it on.
- **Speech servers of your own**: Enter the address of a server on your computer or in your network, such as Speaches, vLLM, Kokoro, LocalAI, whisper.cpp or Piper. GoodVibes finds out what it can do and uses it for what you choose: dictation, reading aloud, calls and the voice of the assistant.
- **Talking while the agent works**: What you write while a reply runs goes into it, in the web app, the terminal app, calls and chat channels. GoodVibes' own agent answers at once, and its command, the agent it waits for or a step that needs your approval goes on meanwhile. The answer stands below your message, and the result comes by itself when it is there. Claude Code, Codex, OpenCode, Muse and ACP programs take messages in the same way, as soon as they can.
- **Agents in hand**: The agent of a chat sees what the agents it has started are doing, passes on what you say about their work, and stops them when you ask for it.
- **The agent's browser**: See the page an agent is at live beside its chat, or on the whole screen of a phone. With **Take Over** you use it yourself, for example to sign in or enter a code, and with **Hand Back** the agent goes on. The terminal app leads there too.
- **Waking a machine over the network**: **Wake** in the list of your machines turns one on that is off or asleep, when another one is on in the same network. When a machine can't be woken, the list says what to switch on there.
- **The projects of all machines**: The list of your machines shows which projects each one has, also one that is off, and when it was last on.
- **One group, one setup**: Keys, mailboxes, calendars, channels, model servers, speech servers, cards and orders that you set up on one machine of a group are there on all of them.
- **A phone for the whole group**: A phone or browser that is paired with one machine is let in by all of them, and goes on with another one by itself when its own can't be reached.
- **Your profile**: Your name, a picture, a few words about you and links, with a calendar of the tokens you used in the past year, by day, by week or in all. Below it stand all tokens so far, the day with the most, your longest reply, your streaks, how much ran in fast mode, the thinking level used most, and the skills and plugins your agents used. It opens from your name at the bottom left of the web app and from the menu of the terminal app, and only you see it. The thinking level is counted from this version on.
- **Models for agents**: Agents can have other models than the chat that starts them, of other providers and programs too: your main chat can run on Claude while its agents run on Gemini and on Codex. Choose the models in the settings and write what each is good for. The model of your main chat picks the one that suits the task, takes another one when you name it, and changes the list when you say so. The list is the same on all machines of a group.
- **Agents from chats with Claude Code, Codex and other programs**: They start agents of GoodVibes too, with every model you have, and you see them at work like all others.
- **Pull requests and issues by the agent**: The agent opens a pull request or an issue for the project at GitHub, GitLab, Forgejo, Gitea or Azure DevOps, a pull request also at Bitbucket, and an issue also at Jira and Linear. The autonomy level decides whether you are asked first, as for everything it sends out.
- **New issues** at GitHub, GitLab, Forgejo and Gitea, and work items at Azure DevOps, are made in the side panel of the web app and in the terminal app too.
- **Memories in the agent's hands**: Tell the agent that something it remembers has changed or is to be forgotten, and it changes or deletes that memory.
- **Triggers the agent can read**: Ask it which triggers there are, what each one did and why one failed.
- **Triggers in the terminal app**: Make them there, and the commands they run.
- **Web addresses in the terminal app** open with a click, also those that stand in a text as they are or go over several rows.
- **Projects as folders in the sidebar**: A click opens a project and shows its chats. Drag a chat onto a project to move it there, or press the folder button of the chat; in the terminal app, open the chat from the list. Pinned chats have a part of their own above the projects.
- **Five more themes in the web app**: Tokyo Night, Catppuccin, Nord, Gruvbox and Solarized Light.
- **Help** in the account menu of the web app: the docs, what is new, the keyboard shortcuts, a way to report a bug, and your version.

### Changed

- **`Enter` while a reply runs** sends your message into the reply. To send it when the reply has ended, use **Send After** or `Ctrl+Enter` in the web app, or **Write a Message** in the window **Waiting to Be Sent** (`/queue`) in the terminal app.
- **Each agent is one row**, in both apps. It says what the agent is doing just now and later how it went, and opens to its steps. What an agent does no longer stands between the steps of the reply that started it, and waiting for one no longer takes a row each time. A turning mark shows that it is at work.
- **Agents on another of your machines** show their steps in their chat, each in its place among the texts, as on this machine, and what a step gave back is loaded when you open it. An agent that has ended there and gets more to do goes on there, with its files and all it knows. When that machine can't be reached, your message waits for it, and the chat says so. Before, only the texts were shown, and the agent began anew on this machine.
- **Rows of buttons in the web app** no longer break in a window of usual width: the answers of an approval card, the tabs of Places and of its Machines, the buttons above the calendar, and the suggestions of an empty chat.
- **A reply that ended because its machine or GoodVibes went off**, or because the chat was paused, says "cut off". "Cancelled" now only means that you stopped it.
- **The autonomy level in the web app** stands below the message box. Its slider opens for a choice and closes by itself.
- **Settings in the web app**: All buttons have one size, and the parts of a page stand on one row. The providers you have set up come first, and a mark beside one only says what is wrong with it.
- **The message box of the web app** has no colored outline any more while you write, and its controls have the same height on a phone. Listening for the wake word is switched on with a button like the ones beside it. The word "connected" is gone from the sidebar: a notice says when there is no connection.
- **The model for new chats and agents** can be set by itself, in the settings of the web app beside their program and in those of the terminal app. Before, it only changed when you picked a model in a chat. What has begun keeps its model.
- **An agent on another of your machines** for which you have chosen no model begins with the default model of that machine, and its chat shows the model it has. Before, it began with the program that new chats have on the machine it was started from, and its chat could show another model than the one that answered. The form for a new agent begins with the program for new chats, no longer always with GoodVibes' own agent.
- **A reply in a chat for which no model was chosen** says which model wrote it. Before, it only said that GoodVibes' own agent did.

### When you update

- In a group of machines, what you have set up on each one comes to all of them once they are updated and linked. Where two machines have a different key, mailbox or channel under the same name, each keeps its own until you change one of them.
- `Enter` in a running reply now sends into it, see **Changed**.

### Fixed

- **The row that shows what is running** in the terminal app has an empty row above it. Before, it stood directly below the output.
- **The left arrow in the terminal app** closes the part of the reply the selected row is in. Before, it could jump to the beginning of the chat.
- **An agent that is still working** is no longer shown in red as if it had failed, and one that is done no longer shows the time it was started as if that were how long it took.
- **When the decision model answers again**, the chat says so and the level goes back by itself. GoodVibes tests one that gave no answer until it does, and after a refused key or an error any answer ends it. Before, the red line stayed for good, and the level kept showing "max".
- **While the decision model fails**, the web app shows below the message box how the level acts meanwhile, such as "Auto: Med → Max", and says why in the menu of the levels and in the settings. Before, only the terminal app did. Where your organization allows no level as high as Max, both now say "Low", which is how Medium and High act there.
- **Two texts of one reply with a step between them** are kept apart also where the reply is read as one text, such as in the answer an agent gives to the one that started it. Before, they stood together without a space.
- **Agents and workflow steps in a worktree**: They work in the worktree of the chat that started them, with its changes, and with the folders attached to that chat. Folders attached for reading stay that way. Before, they worked in the project's main folder and didn't see the others.
- **Messages after a reload without a connection** go to the chat that was open. Before, one could begin a new chat in a new project called "Workspace". When that chat has been deleted meanwhile, the message stands in the message box again, and the web app says why.
- **Commands at Medium with a decision model** run on Linux computers that can't close the network for a single command. Before, they were refused there when the decision model judged that they don't need the network.
- **Pictures from code mode**: The agent makes them with OpenAI, ChatGPT, Google, OpenRouter or xAI, whichever you have connected, and the usage shows what they cost. Before, this always failed.
- **Agents for other programs**: `delegate` and `delegate_wait` in `goodvibes mcp serve` start agents in your running GoodVibes and wait for them, also through a restart. Before, they always failed.
- **A machine that is linked with the group only over a third one** gets new keys of the group, its new name, and the devices that were paired or removed. Before, it heard nothing of the group any more once the keys had been changed, until its link was opened anew.
- **Machines with a wrong clock** stay together with the others. Before, two machines whose clocks were more than five minutes apart lost sight of each other. The list of your machines says which clock is wrong.
- **An answer that broke off** because a proxy or a model server of your own lost its model in the middle of it is no longer taken for a whole one. The reply begins anew, or says that it was cut off.
- **Skills in the chat**: When Claude Code or OpenCode takes in a skill, its row says which one.
- **Issues at Bitbucket**: The side panel no longer shows an error for them. Bitbucket has had none since August 20, 2026.
- **After you stop an agent on another machine**, the messages that wait in its chat go out. Before, they stayed there.
- **How long an agent on another machine worked** is right also when the link to that machine was lost meanwhile. Before, the time until the link was back counted too.
- **When the clock of your computer is set back**, new messages stand below the ones before them. Before, they appeared above them until the clock had caught up.
- **How long a step, a reply, a hook or an SSH command has been running** is right also where the clock of your phone or browser differs from that of the computer GoodVibes runs on. Before, it was wrong by that difference.
- **Home Assistant** continues the same conversation in the same chat, also after a restart. Before, every sentence began a new chat.
- **Contracts**: A task can't be completed before the ones it depends on, and an order that goes in a circle is refused. Both say the reason.
- **A full disk or another storage error** while a failed reply is recorded no longer ends GoodVibes. The reply is stored once the disk can be written again.
- **Enter right after a chat opens** sends what you have written. Before, nothing happened for a bit more than half a second.
- **When a reply goes on by itself**, after a restart, a pause or an answer about a purchase, the chat says so in one line. Before, the instructions GoodVibes gives the agent for that stood in the chat as if you had written them.
- **A terminal window in which you wrote nothing** leaves no empty chat behind when you close it, so `goodvibes --continue` opens the last chat you worked in. A chat with a text you haven't sent stays.
- **A large file that the agent uploads to a page** over plain `http` arrives whole. Before, it could stop half way for good.
- **A new share link** stays marked when you click it in the desktop app and Safari, so that you can copy it.
- **What is selected in the terminal panel** can be seen in the light theme too.
- **What you write in `goodvibes --inline` while an answer comes** stays in its own line below the answer. Before, both were mixed, and the answer began behind `gv>`. With a menu open, no rows of the answer get lost any more, and what you had begun to write is still there afterwards.
- **Retry** after a reply that failed goes on from what the agent had done by then. Before, the agent did all of it once more, and its first steps were gone from the chat.
- **When the connection to the model is lost in the middle of an answer**, the reply goes on by itself, also after the agent has used a tool. Before, such a reply ended with an error.
- **When an answer breaks off and begins anew**, `goodvibes run`, `goodvibes --inline`, editors and connected programs get the whole new answer, below a line that says so. Before, the beginning of the first answer and the end of the second were mixed into one text.
- **Shortening a chat by hand** keeps the replies that failed below your last question.
- **The buttons below a reply** stay on one row on a phone, also where the reply is marked as failed or names its program.
- **An approval card for another chat** keeps a long chat name inside the card, and on a phone its title stands on one row.
- **The sidebar of the web app** closes when the window gets narrow, and comes back when it is wide again. Before, it covered the chat until you closed it.
- **The web app in Firefox** is connected again as soon as GoodVibes is back after a restart or an update. Before, it could take another half minute, with "You are not signed in" above the chat.
- **A computer that sleeps right after an order was sent** reads the shop's answer when it wakes. Before, GoodVibes stopped waiting at once, and the purchase stayed without an outcome.
- **A dictation that was kept** says "Not in a message yet" in the web app. Before, it said "Nobody has used" it.
- **After a trip**, a GoodVibes that kept running goes by the time zone your computer has now: briefings, schedules, the calendar, and the commands of the agent. Before, it kept the old one until it was started again.
- **The sign-in of a chat channel**: When it is missing, the channel says so in words, such as "The bot token is missing", and in the web app a button beside it leads to the field. Before, it named the key, such as `TELEGRAM_BOT_TOKEN`, and the web app didn't lead there.
- **Themes in the terminal app**: Code on a tinted ground, the signs and numbers of changed lines, the title of an approval card, and **Back to bottom** can be read in every theme. Solarized Light has the darker colors of the web app.
- **Sign-ins in the agent's browser** stay when GoodVibes starts again, also at sites that tie them to the running browser. Before, you had to sign in there anew after each restart and update.
- **A click right after the settings or a linked page open** counts. Before, the app could jump back to the section or the tab it had opened with.
- **Fields to choose in and links** in the web app and the desktop app: Fields to choose in look the same in every browser. Before, the desktop app on Linux drew gray boxes. Links in a chat have a color of the theme.

## [4.5.0] - 2026-12-29

GoodVibes keeps your files, conversations and replies through restarts, updates and changes of machine, and says plainly what happened when something could not be done. Each provider and each agent program now has one account. You add your own proxies and model servers in the settings, sign in at MCP servers from every app, and update GoodVibes from the web app and the terminal app, whatever the size of a release.

### Added

- **Your own proxies and model servers**: Add, test, change and remove them in the settings under **Add a connection**, or ask the agent to. They work like any other provider.
- **Updating GoodVibes from the apps**: Settings in the web app and in the terminal app show the installed and the newest version and install it. An installation from source fetches and installs its own update too. When a version can't be installed, both say why.
- **Updating the desktop app**: The AppImage, the Mac app and the `.deb` package bring themselves up to date together with GoodVibes. The app shows its own version and starts again with the same windows, texts, attached files and half-filled forms.
- **Signing in at MCP servers**: **Sign in** and **Sign out** stand at each server in the web app and the terminal app, also for servers on your own network and on this computer. For a service that doesn't let apps register themselves, you enter the client ID and secret it gave you, also on the command line. A server that takes a key or variables instead gets them in a form there, or on the command line. Servers that need neither work as before.
- **Changing a contract**: Change its title, goal and criteria and give it new rounds in the web app, the terminal app and through the agent. In both apps it can be cancelled and deleted; its attempts stop, and their chats stay. Its tasks can be renamed, set to another state, put behind other tasks and deleted, and the terminal app shows them too. A contract can be run from the terminal app.
- **Files that came with a mail**: Open and save them in the web app, in the terminal app and through the agent. Files kept in OneDrive or SharePoint are links you can open.
- **Files in a mail you write**: Choose, drop or paste them in the web app, and enter their path or drop them in the terminal app. Each shows its size and how far it is, and stays with a draft, also in the other app. The agent can send files of the project and of its conversation and pass on those of other mails; the question before sending names each with its size. When a file changes on the disk while it is added, you are told.
- **Files of any size in a message**: Attach them in the web app, also over the relay, and pictures of any size in the terminal app. You see how much has been sent and can stop it. The agent and outside programs get a copy to work with, so the attached file stays as you sent it.
- **PDFs as they look on paper**: The web app shows the pages themselves, sharp at every zoom, and you can select, copy and find their text.
- **Removing a worktree with work in it**: The web app and the terminal app show what would be lost with it and remove it once you confirm.
- **Schedules in both apps**: Create a schedule in a form, also for certain days of the week, turn it on and off, delete it, and look through all its runs with what came of each. When it runs is said in words. The agent can do all of this too. Each schedule keeps its last 2,000 runs, whatever the others do.
- **Saving a chat as a file**: Under **Move** beside a chat in the web app, or **Move or Save a Chat** in the menu of the terminal app, you save all of it as one file: its agents, files and checkpoints, and if you tick it, the files and the Git history of its folders. Take it in again there, on this computer or another one. The file leaves out your home folder, user name and profile; passwords stay readable in it.
- **Deleting a workflow**: In both apps, on the command line and through the agent. You see first which schedules, triggers, hooks and other workflows still name it. Its history goes with it, and a run that is not over goes on to its end.
- **Decision model**: Choose the format its server speaks, also that of an ordinary chat server such as llama.cpp, vLLM, Ollama or LM Studio, and test it before you save. Each fallback can have a key of its own. When a key is missing or refused, the settings and the levels say so.
- **WhatsApp, Slack and Discord**: What you write while GoodVibes is off is answered when it starts again, however long it was off, also in old threads. When a permission is missing for that, the channel says which one.
- **Messages that did not arrive** are listed in the terminal app too, in the channel they belong to, and can be sent again. Messages of unknown senders on Telegram can be let in or refused there.
- **Plugin logs**: The web app and the terminal app show the log of each plugin, also what it wrote before a restart. Plugins can bring their own style sheets with fonts and pictures for their panels.
- **Speech in your language**: Speech recognition uses the language of the browser, or one you choose in the voice settings. Without a chosen voice, a text is read with a voice for its language, from the speech service, another one you have set up, or the browser. When none speaks it, GoodVibes says so. OpenAI's present speech models are used; it switches the ones before off in January and February 2027.
- **Asking for a secret in the plain terminal**: The line-by-line terminal app can take a secret the agent asks for, without showing it.
- **Searching your conversations by chat**: The search in both apps lists each chat once, with the number of its messages that match and the place that fits best, and goes on to the last chat. Before, one chat with many matches could hide all others.
- **Older mails by themselves**: When you scroll to the end of a mail list, older mails come from the mail server, and a search looks there too.
- **Mail in the terminal app**: Answer and write mails, keep them as drafts and go on with them later, and connect, sign in again and disconnect mailboxes. The web app goes on with a draft too.
- **Seeing and stopping what takes long**: Both apps show what GoodVibes is still working on for you, since when, and with what you can stop it, for example fetching mails or opening a large file.
- **Searching plugins in the terminal app**, with any letter.
- **New entries in the terminal app**: Its lists have a row at the end with which you make a new entry in a form, such as a memory, a schedule or a contract. A template is filled in the same way and then stands in the message. The start screen says which key opens the menu.
- **GitHub, GitLab, Forgejo, Bitbucket and Azure DevOps in the apps**: In the web app, the panel beside a chat shows the pull requests, issues and checks of the repository the open project belongs to, and **Work** shows them for all of them. In the terminal app, **Pull Requests and Issues** in the menu does the same: read a pull request, review and approve it, and open a new one. You sign in right there.
- **More screens in the terminal app**: Its menu has the board with its cards, the skills GoodVibes proposes, **Remote Access** with a code to scan for a phone, **Linked Computers** and **Speech Services**. **New channel…** in the list of channels adds one, with the token of its service. All of this was only in the web app.
- **GitHub Enterprise and Bitbucket Data Center**: Both work at an address of your own, and so does a Jira of your own. Checks at Bitbucket are shown and watched too.
- **Jira in the terminal app**: Your open issues, a search, new issues and the sign-in have a screen there. In both apps a new issue can be of any type its project has. Before, each was sent as a "Task", which projects without that type refused.
- **Linear and Jira**: The page of Linear issues shows your teams by name, and you choose one for a new issue. Before, it asked for an ID that GoodVibes showed nowhere. You enter the key right there, and the issues load by themselves. The agent can list the teams, and it moves an issue at Linear or Jira to another state by the name of that state.
- **Changing an MCP server**: Give a server another address or command in the web app, or with Ctrl+E in the terminal app, and change its key and variables there too. Those you don't change stay as they are, also at the new address.
- **Saved keys, tokens and passwords** go along when you change an address: The mailbox, the calendar, the chat channel or the Git host works at the new one without signing in again, and so does Home Assistant, whose token can also be changed without its address. When a calendar moves to another server, its events come from there. The servers and the password of a connected mailbox, and those of a CalDAV calendar, are changed in both apps with **Change Server or Password**. A mailbox can have a user name that isn't its address there; before, only the agent could enter one. Before, a mailbox or a calendar wanted a new sign-in for that, and a saved password didn't work with a server from the environment.
- **Passwords from 1Password for mail and calendars**: The password of any mail or calendar server can be a place in 1Password (`op://…`). Before, IMAP and CalDAV refused it.
- **Servers at home**: Channels for ntfy, webhooks, Mattermost, Microsoft Teams and IRC, calendar feeds, and a speech server that works like OpenAI's can be on this computer or in your own network, there with `http://` too (Teams and IRC stay encrypted). For Matrix and Mattermost the address of the channel is enough. A CalDAV or Home Assistant server is also taken with `http://` under any name it has in your network, such as `http://nas.lan`. Before, all of these were refused.
- **Choosing the machine for an agent**: A new agent or a workflow step gets its machine from a list with the names of your machines, which also says when one is off or not connected. Before, you had to type an ID.
- **Changing calendar events**: Change an event where it is shown: its name, times, place and notes, for one date of a series or for all of them. A new event can have an end, a place and notes, or last whole days. The terminal app has the calendar too, under **Settings**, **Workspace**, with the connected calendars and feeds.
- **Staying signed in at Google and Microsoft**: Mailboxes and calendars take a refresh token with its client, and GoodVibes renews their sign-in by itself. Before, they stopped working about an hour after you connected them. When a sign-in has ended, the account says so, and you sign in again without losing mails or events.
- **The agent can ask your phone**: When you have lent it a phone or browser, it can ask that device for a picture from the camera or of the screen, its location or the text copied last, or have it show a notification. For each of these you set on the device whether it asks you every time, may always do it, or never. Both apps list the lent devices, and you can take each one back there. Before, a lent device was never asked for anything.
- **Changing plans and gifts**: Plans can be changed, and gifts noted for a date can be changed and deleted, in both apps. Names and notes can be as long as you like, notes can have several lines, and gifts from before 2000 can be noted.
- **Birthdays, plans, gifts and Home Assistant in the terminal app**: Everything the web app does with them works there too. Home Assistant is shown by rooms in both apps, with switches where a device has one, and follows what changes at home.
- **Rooms in the terminal app**: Ask several agents in one conversation there too. A room is made from the menu or above the list of chats. You add agents or take them out, write to them by name, read all messages, and open the chat an agent answers in.
- **Tailscale, passkeys, access keys and the measurements in the terminal app**: What the web app sets there can be set in the terminal too, and it shows how well the decision model decides.
- **All calendars of an account**: A connected Google or Outlook account lists every calendar it has, each with a switch. For a CalDAV server, any of its addresses is enough: GoodVibes finds the calendars, and a wrong address or password is told right in the form.
- **Reminders of birthdays and dates** stand in both apps until you acknowledge them. The agent sees every date of the next 30 days and how far its reminder has come.
- **The agent's tasks on the board**: When the board is on, the agent keeps its tasks there, where you see, change and delete them. The tasks it had before move there once. Cards can be changed and deleted in both apps.
- **Changing a saved workflow**: Change its steps in the web app; steps keep their connections when they get other names. A workflow of the same name, or a command of the same name for triggers, is replaced only after you confirm.
- **Workflow runs on the command line**: Answer what a run asks there, or cancel it. `goodvibes workflows run --wait` says when the run waits for you.
- **Writing to your channels**: The agent can send a message to one of your chat channels by its name or its service.
- **Links that begin with `goodvibes://`** open their screen in the desktop app and in the terminal app.
- **Questions of MCP servers** with several choices or fields to fill in are shown as such and answered in both apps.
- **Keys and Passwords in the terminal app**: This page in its menu shows the names of the stored keys. You can store one, enter another one in its place, or delete it.
- **About You in the terminal app**: This page shows your own details and the notes about you, to change and delete them.
- **Purchases in other currencies**: The agent can buy in them. The total counts toward your limits at the daily rates of the European Central Bank, and the request shows both amounts. Without a rate, it is bought only when you confirm it.
- **Pinned models, and the ones you chose last,** are the same in every browser, the desktop app, the terminal app and on every machine of a group. The terminal's Models window shows them first, and the → key or a click pins a model or unpins it. Before, each browser kept its own.
- **Your chats in the terminal app**: → on a chat in the list opens a page for it, where you rename, delete, pin and archive it and compare its branches. **Changes** compares two Git branches there too.
- **Linear, payment cards and saved links in the terminal app**: It has a screen for your issues at Linear, for all teams or one, with new issues and your key. Under **Purchases** you add cards with number and CVV, give them another limit and delete them. The links you saved can be searched, opened, copied, added, changed and deleted.
- **Bookmarks in the web app** show their notes and tags. You can give a new one both, and change a saved one.
- **New issues in Jira projects that want more than a title**, such as a component or a priority: Both apps show the fields Jira needs and offer the others.
- **Details for Home Assistant actions**, such as the code of an alarm or the position of a cover, are entered in both apps.

### Changed

- **Models**: The choice of a model shows exactly what the provider's own list has for your key or sign-in, its main models first. Prices, sizes, thinking levels and the order come from models.dev; a model that has no price there shows all the same. Where a provider gives no list, the models come from models.dev. Each release brings a copy of that list, so there are models at a first start without a connection too. A chat without a chosen model begins with a new main model of the provider that is not among its most expensive ones.
- **Thinking**: Every model gets the level you choose, also the newest ones of Claude and OpenAI, and what it thinks is shown. When a model doesn't take the level, the reply says so. A level chosen in one window, on the phone or in the terminal app shows everywhere at once. While none is chosen, both apps say "auto", because each model then thinks as much as it does by itself, and with "auto" you take a chosen one back.
- **Your message comes first**: What you write begins at once, however much works by itself. Schedules, triggers and workflow runs beyond what runs at the same time wait for a free place. Before, they were left out or refused. A schedule that was missed while GoodVibes was off runs once when it is back, however long that was.
- **Lists of agents** show those at work, each one once. Those that have ended come on request, on the command line with `goodvibes ps --all`. A paused agent can be stopped.
- **Decisions of the decision model** are kept for 30 days, those you allowed or refused yourself for good, and the space goes back to the disk.
- **Removing a mailbox or a connected calendar, and signing out of a program,** asks you first.
- **Devices and sign-ins without full rights** show exactly the pages they can use, and say plainly what needs another device.
- **Very large commands** are checked by what they do and are no longer refused for their size. Only one that is too large to be read to its end and names a program that can delete everything goes back to the agent, which sends it in smaller parts.
- **Deletions by their full path**: The agent, Claude Code, Codex and OpenCode are told from the start to write out the full path of what they delete, without variables or wildcards. Before, the agent learned that only when a deletion had been sent back.
- **One account for each provider and program**: Every provider has one key or sign-in, and Claude Code, Codex, OpenCode, Muse, Antigravity and each ACP agent have one account. The one in use stays, and your conversations go on with it. See **When you update**.
- **What is allowed is allowed everywhere**: The sandbox lets a command write outside the project when the level or you have allowed it.
- **A new level counts at once**: When you change the level of a chat while a reply runs, the reply goes on, and the new level counts from the agent's next action.
- **MCP tools take as long as they need**: GoodVibes ends no call by itself. You see the progress and since when the server is silent, and the server is told when you stop a call.
- **Models get what they can read**: PDFs go to every model in the fullest form it reads, pictures in any common format and turned upright. When something does not fit or a provider refuses it, the reply goes on and says so. A refusal for another reason, such as an empty account, no longer takes a picture out of the chat.
- **Your commits run your hooks**: Commits you make in GoodVibes run the repository's own Git hooks, also those from Git's settings, in folders you trust. The question whether to trust a folder names them and comes before anything is made for the start.
- **`goodvibes --yolo` in a folder you said you don't trust** opens the chat at your usual level and says so. With `--trust --yolo` you trust the folder and start at YOLO.
- **Lists load by themselves**: Issues and pull requests show the first page at once and all others after it.
- **Requests last as long as GoodVibes works on them.** The apps no longer give one up after 30 seconds while it goes on, and find out how it ended when the connection was away meanwhile.
- **The command line in plain words**: `goodvibes --help` has one line for each command, and `goodvibes <command> --help` explains that command alone. What a command did, what went wrong and what to do next is said in plain sentences. The fields of `--json` and the exit codes are the same as before; the error texts in them are the new ones. On a terminal, the lists of memories, skills, schedules, workflows, channels and others are lines to read. In a file or another program they are JSON as before, and `--json` always gives JSON.

### When you update

- **From 4.2.6, 4.3.0 and 4.4.0, run the installer once.** The update built into these versions refuses releases as large as this one. Later updates work from the apps again.
  `curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.sh | sh`
- Providers with several keys or sign-ins keep the one in use; the others are deleted once the new version has run for a while. The same goes for further accounts of Claude Code, Codex and the other programs. Their own folders with sign-ins and conversations are not touched.
- Some MCP servers may ask for a sign-in once more.
- In the terminal app's `/plugins`, letters now search. The keys for a plugin are shown at the bottom of the screen.
- When a new version does not run, the one before comes back by itself, and everything you did since the update is kept.
- Google and Outlook calendars are read once more, and the search data of your projects is made once more. When a paid provider makes it, the text of the project is sent there once more.
- A Slack app needs the permission `files:read` before GoodVibes can take files from Slack. The channel says so when it is missing.

### Fixed

#### Conversations and replies

- **Commands that go on after a reply** of Codex, OpenCode, Antigravity or another ACP agent get their result in the chat when they end, also after a crash or a restart, and so do OpenCode's helpers. A copy or branch of the chat, a chat saved as a file and one moved to another computer show how they ended too. Before, they said "Still running in the background" for good. **Stop** between two replies ends what OpenCode still does in a server that you run yourself.
- **OpenCode**: A failed command is shown as failed, with its exit code. A chat shows only its own work when several use the same OpenCode 1 server. Imported chats show how commands and helpers in the background ended.
- **Rules for a project, a folder or a chat** are saved for the place they name, or you are told why not. Without a project, "in this project" asks for one.
- **The decision model on the board and in contracts**: When it is unsure or fails, a pull request or an issue goes under **To sort** instead of being held back, and the Judge and the comparison of attempts say why and leave it to you. What is held back stays readable for you. Pull requests and issues of a repository with a space or a ~ in its name (Azure DevOps, Bitbucket), or with a number written as "#7", are no longer held back as not valid. The Judge's clear no is shown as a no, and a verdict goes away once the attempt or its criteria have changed.
- **After a restart**: A cut-off reply of GoodVibes' own agent goes on by itself, in the app and in a chat. If it can't, for example because GoodVibes crashed several times over it, the chat says why, and when the agent had asked something, the session says what. Work in the background that brings GoodVibes down each time is not begun again without end. That also holds when GoodVibes ends again while it starts, however often, and nothing is told twice.
- **Pictures and PDF pages the agent opened** stay with the conversation after a restart, also when the file has changed or is gone.
- **Paused sessions**: Resuming one goes on with the interrupted reply, and its helpers go on too. A message you send meanwhile waits once, not twice, and an agent on another machine can be paused and resumed as quickly as you like.
- **Messages with many files or a very long text** no longer stop everything that comes after them, also over a relay. A web page or terminal app of an earlier version still gets the whole contents.
- **Texts with half an emoji**: A title, message or reply that was cut in the middle of one no longer comes back empty or with other characters. The texts this happened to in earlier versions are there again after the update. GoodVibes itself no longer cuts one in half when it shortens a text.
- **A message sent while the connection breaks** arrives once. It leaves the box when it has arrived, also when you load the page anew meanwhile.
- **Programs that start slowly**: Claude Code, Codex, OpenCode, Muse and the ACP agents are waited for as long as they run, for a reply as well as for the lists of their models and conversations. The chat says "Starting" and the program's name, **Stop** ends it at once, and a program that ends by itself says why. Before, it was given up after 15 seconds.
- **A program that ends by itself**: When Claude Code, Codex, OpenCode, Muse or an ACP agent does, the chat says so in plain words with what the program said last, and offers to try again. Before, it showed internal words and could take it for a failed connection. GoodVibes keeps running when a program or a tool server ends while a large message is being handed to it. The terminal app shows a failure of several lines in its lines.
- **A reply may use as many tools as it needs.** Before, it ended after 1,000 rounds at the latest.
- **Replies of any length** arrive whole, from models and from outside programs. Before, a long one was cut or broken off, and one very long line ended the whole program. A single message that has no room in the free memory is left out, the chat names its size, and the reply goes on. While a very long reply is written, everything else keeps its speed.
- **OpenCode chats of any length** can be rewound, compacted and imported. Before, that ended at 32 MB, and taking a message back in a long one took most of a minute.
- **The end of a reply**: When the connection breaks, or you pause the agent, just after a reply was complete, it counts as finished. Before, it was called failed, or the model was asked for it a second time. When Codex or Muse never say that a reply has ended, GoodVibes finds out by itself.
- **Stop with Codex** also ends the commands and helpers that the stopped reply had started, and no longer ends Codex itself for it. What earlier replies left running goes on.
- **Several chats that start Codex or OpenCode at the same moment** for the first time or right after an update no longer fail.
- **Several texts in one reply** of an outside program, for example before and after a tool or after something you added meanwhile, stand apart. Before, the second ran on from the first without a space.
- **The message box** is empty as soon as you press Enter. What is still on its way stands above it, goes out in order, and comes back in front of what you typed since when it could not be sent. What you type over a message that is being sent is kept too, and so is what you type over one that another window takes back or sends meanwhile. Two equal messages one after the other both arrive.
- **Naming a file with `@`** works for every file in both apps, also with spaces, brackets or letters of any language in its name. The list finds every file and folder of the project by any part of its path, leaves out what `.gitignore` names, shows its first page at once, loads more as you go down, and says how many fit. In the terminal it is the same list instead of the names in one folder, `Tab` and `Enter` count also when you press them before the files are there, and a name can be completed in the middle of a message.
- **Every file you name in a message** goes along, with its text as far as the model has room for it, also in a message you add to a running reply or change while it waits. The message shows the names instead of the texts, and says which files did not go whole and why. Before, at most eight went, and in the web app one with a space or an umlaut in its name went without its text.
- **Waiting is no silence**: A long command or tool, a question to you, an agent that still works, and a pause that Claude Code announces before it tries again no longer make GoodVibes give up on a program.
- **Exporting a long chat**, and a very long message that arrives, no longer hold up GoodVibes or the window.
- **`goodvibes run`** ends and says why when an answer to a question has the wrong number of choices, when its chat is deleted or moved to another computer, when its waiting message or the instruction its answer was stopped for is deleted, when an agent it waits for is deleted, when its chat is stopped in the list of agents, and when GoodVibes ends, also while the agent has nothing to say. Before, it waited for ever or gave no reason. It waits for its agents also when they are paused or work on another computer, and names those that failed. When you stop it or one of its agents, the exit code is 130, and with `--output json` you get the text that has come so far, with the reason in `error`. `--intake-resume` gives the answer of a run that was cut off also when it went on after a restart, a pause or an instruction.
- **What you write in the own app of OpenCode, Codex, Claude Code or Muse** into a conversation of GoodVibes shows in GoodVibes too, with your words, its files and the answer, when you open the chat, send a message there or a reply ends. With OpenCode it stays when you take a message back in GoodVibes. The chat then goes on in a copy of the conversation. Before, everything after that message was deleted there. Codex opens such a conversation in its own app about a minute after the last reply in GoodVibes. Before, it refused for up to 8 minutes. Pictures and PDFs you sent in Muse come along, also when you import a conversation. A picture or file you sent in the app of another program that can't be shown any more stands in the message with its name and the reason. Before, it was missing without a word.
- **ACP agents**: All options an agent has are offered, with every choice. Before, it was 16 options with 64 choices each. A long list can be searched in the web app too. An agent you add or remove shows at once in every window and in the terminal app, and a chat for which no agent is chosen says so. So does one whose agent was removed, and the settings opened from it offer to add the agent again. A step that never said how it ended is no longer shown as done.
- **A chat without a chosen model** no longer waits a minute for a provider that is silent while another one can answer. When none of them has a model, the chat says why for each.
- **Long Claude Code conversations** are read back whole.
- **What a reply costs** always shows. When the program or service doesn't say it, it is worked out from the tokens and has a "~" before it. A "+" after it means that the price of one of its models is not known. It still counts after you undo or stop the reply or delete its chat, with the real cost where that comes later.
- **A key you change while a reply runs** is used from its next request on, and that the old one was refused no longer counts against it.
- **Your own system prompt and your profile** reach outside programs whole.
- **A message sent into a running reply** also reaches the agent when a hook of yours runs before each reply. One you send after a stop is not lost when the outside program ends before it gets it: GoodVibes starts the program again and sends the message.
- **Apps that stay open** follow what GoodVibes knows of a session: its branches, the marked place in its tree, its folders, and the order of the list. The open list of chats in the terminal app follows new, renamed and deleted ones. When one window switches to another branch, the others go along and keep what is typed there.
- **Deleting a chat** also clears what you were still writing in it, with its pictures and files, when the app was closed at that moment. The same chat on another computer keeps what you wrote there. Branches that were lost because the session they came from was deleted are listed again.
- **What you typed in the settings** stays when the connection comes back or something else is saved, and a field is emptied only once its value is stored.
- **A model server on this computer** can be given a key in the terminal app too, under `/providers`.
- **A question about an action** no longer appears after the reply it belongs to has ended or was stopped while the action was still being checked.
- **Long conversations**: They are not shortened or refused any more because a model was asked for more words than its window had room for. The summary of a shortened one names the files that were changed last first, and says how many more there are.
- **Long numbers**: Every digit reaches the tools, the model and the decision model.
- **Failed commands**: The model and outside programs get their output, once, not only the exit code.
- **The settings of the decision model**: Address, model and key are saved in one step, also while its server can't be found, for example offline, and what you typed stays when the settings change meanwhile.
- **Measurements for a program of yours**: Its key has a field in the settings, under **Diagnostics**. When the program refuses them, a plain sentence says why. While it is away, busy or silent, or its key can't be read, the measurements wait, also over a restart, and are sent once it works again. Before, they were lost.
- **A decision model that does not answer** holds you up only once. The chat says so, and GoodVibes notices in the background when it is back. One that works is no longer called silent because of questions that were stopped. After a restart it still knows what you asked an agent's session for.
- **A slow decision model** gets the time that is set for it everywhere, also for purchases, web pages, notes, memories, birthdays, the repair of a tool call and labels in a script of the agent. Before, it was given up there after 8 to 15 seconds, and its answer didn't count. When it fails there, GoodVibes says why and uses its own rules.
- **When a provider refuses a request or breaks off**, the chat gives the reason in a plain sentence with the name of your connection. Before, it showed the raw answer. Every message you send goes out to the provider. Before, after ten failures in a row nothing was sent for a minute, and the reason was hidden.
- **Chats with the newest Claude models** go on when a tool is added, the instructions change, or the chat is shortened. Before, the model then refused every further message of that chat. Chats that were stuck go on with your next message.
- **A server for embeddings that is slow**, such as one on this computer that first loads its model, is waited for as long as it works. Before, it was given up after 30 seconds.
- **Requests that could do something twice** are not sent a second time.
- **Adding a connection** saves it at once and tests it meanwhile, with a way to stop the test. Before, a server that can't be found held you up for half a minute.
- **Stopping something that is under way**, such as a mail being sent or an action of Home Assistant, says what became of it: that it was stopped, that it had gone through already, or that this isn't known. When only the waiting for it can end, it says that the work goes on, and nothing calls it failed.
- **`/retry`, `/undo` and `/redo`** in the terminal app keep the pictures and files of the message.
- **Trying a reply again** that broke off after you had sent an outside program a second message sends all your messages of that reply, not only the last one. That also works when you open the chat later.
- **A paused chat** says so in both apps where its messages wait, and a waiting message shows the names of its files. Before, the terminal app said that it was sent.
- **Signing in to ChatGPT or Copilot** in the browser shows in the web settings by itself. Signing out of Copilot deletes everything that was stored for it, and deleting a key that isn't there says so.
- **A connection to a model that breaks** before the answer has begun is tried again, also after a tool has run. Before, the whole reply ended.
- **What the agent says later by itself** goes to the chat the session is in, once, and long answers arrive whole.
- **Hooks** get everything a tool is called with on their standard input, however long, also after the tool, and run for as long as they need. Before, a long input was left out, so a hook let through what it should have refused, and every hook was ended after 15 seconds. The chat shows that a hook runs and what it warns of. The list of hooks in both apps shows those that run, also of plugins, with a way to stop them, and there you set the seconds a hook may take. In the terminal app you can also create a hook in that list. Both apps say in words when a hook runs and what it does.
- **Conditions of hooks, workflows and skills** look through the whole text, however long it is. Before, a plugin's hook saw only the first 50,000 characters of a command or a file, and let through what it was there to refuse when that stood further on. A pattern may have any length, such as a list of thousands of words; before, it ended at 256 characters. One that can't be used is named with the reason: at the plugin, in the list of skills, and when you save a workflow.
- **When a service can't be reached**, a plain sentence says which address and why, instead of a code: models, mail, calendars, chat channels, Git hosts, speech and every other one.
- **What GoodVibes refuses, asks and reports** is said in whole, plain sentences that name what to do, also when GitLab, Bitbucket, Azure DevOps, Forgejo, Linear or Jira refuse something. When a service sends a web page or half an answer, you are told which one and what to do instead of "JSON Parse error", and if something was to be created or changed there, that it may have been done all the same.
- **Compressed answers** of services are read everywhere.
- **An open web page** stays as it is when GoodVibes restarts or updates: the open screen, what you typed and your place in it, in every tab and in the desktop app. It signs in again by itself and goes back to its quick connection, however many tabs are open. What you open meanwhile comes as soon as GoodVibes is back. Before, the page was loaded anew, or stayed on a slower connection. After an update it loads the new version by itself once you type nothing and nothing is open or running in it, and comes back to the same page, tab and row, with what was typed, chosen and unfolded there. When only an open terminal, preview or page of a plugin or MCP server is in the way, a notice names it and offers **Load Now**. Passwords and keys are never stored for that.
- **A page opened with a share link** has a sign-in of its own, which new tabs opened from it keep. Opening one no longer signs out your other tabs.
- **Lists of models**: Every provider's list is read whole and for as long as something still comes, and the others are there meanwhile. When one can't be read, the choice of a model says why and from what date the names are that it shows instead. Before, a list ended after 8 seconds or at 500 models, some at 20, without a word, and a server on this computer that took a moment had no models at all.
- **Gemini**: A reply no longer waits while Google saves the beginning of the chat.
- **Models that read only text**: When a chat goes on with one, it names the pictures from earlier that the model does not get.
- **The web app shows what the terminal app keeps in a session**: notices, errors and the output of commands.
- **A chat that opens** says that it is loading instead of greeting you like a new one.
- **Reading aloud**: Only the words of a message are read, and every word is spoken and taken down as it is. A long text is read to its end. Replies in Chinese, Japanese, Hindi, Arabic and other languages are read sentence by sentence while they are written, and what Google understands in Chinese, Japanese or Thai has no spaces between its parts any more.
- **A speech service that fails** says why in plain words.
- **Long replies** reach the apps without a wait and to their end, however many steps they have and however fast they come. Before, the end of a very fast one could be missing until the chat was opened again.
- **Dictation** may be as long as you like, in the web app, in the desktop app and at the computer's own microphone. When the connection breaks, the page closes or the speech can't be written down, the recording is kept and stands above the message box, where you have it written down or delete it. Before, it ended after 15 or 60 seconds, and what you had said could be lost. In the desktop app, the second click on the microphone ends it instead of throwing the words away. When recording can't begin, you are told whether the microphone or the program that records is missing. When GoodVibes gets no sound from the computer's microphone, the browser's takes over in the same press, and "Recording" is only shown once sound is really taken. A dictation you begin while GoodVibes can't be reached, or while the page is still loading, says so and starts as soon as it can.
- **"Hey goodvibes"** also wakes GoodVibes when speech recognition writes "hey good vibes", or writes the name in the letters or words of the language it is set to.
- **A question shows everything that is in a command**: Characters that can't be seen, or that turn text around, are shown by a sign. Before, they could hide what stood after them. That also holds for the questions of workflows and for commands on another computer, whose whole text is shown.
- **The order of a reply**: Texts and calls stand in the order in which they came, in both apps and also after a restart.
- **Code in replies** of the web app is recognized however it is written, also inside lists while the reply arrives, and is left out when the reply is read aloud.
- **Dates, ports and IDs** in the result of a tool are shown as they are, without commas in them.
- **An answer that a provider ended**, because of its rules, a failure or its longest length, counts as failed, with the reason, and can be tried again. Before, it could stand there as a finished, empty reply. A message that a provider's rules refuse no longer stops the chat.
- **Stopped and broken-off requests** count with what the provider charges for them. A reply that another model took over is named after the model that wrote it.
- **Choosing another model or program** works while a reply starts or runs. The next message uses it. Before, the reply that was just starting could fail.
- **Shortened chats**: What a chat was before is kept for as long as the chat is there, also after it moved to another computer or was saved as a file, and what was written since stays when you bring it back. A card in the web app and a line in the terminal app show where it was shortened and open the summary. Before, the summary for the model stood there as a message of yours. When a chat can't be shortened or taken back right now, you are told why, and which hook or plugin doesn't allow it.
- **A chat that is shortened more than once** keeps what the earlier summary said, such as a decision, as far as there is room, also with a small model and when no model writes the new one. A sentence that nobody said, "Compacted context received. Resuming from current state.", no longer comes into the summary as the agent's.
- **Long chats** are branched, shortened, brought back, taken back and deleted without holding up anything else.
- **A chat with a level or a thinking level of its own**, for example one started with `--autonomy` or `--mode` or moved here from another computer, shows it in both apps, and you can change it there. A level picked in such a chat counts for that chat only. Ending it in the terminal no longer takes back what you picked in it since, and the chosen ACP agent stays.
- **Turns that a program began by itself** are no longer listed as written by you, and a branch is also summarized when no message is named for it.
- **Taking a message back with its files**: When the chat is deleted or GoodVibes ends meanwhile, the files are put back and you are told so.
- **Pinned and archived chats** are the same in every browser, in the desktop app and in the terminal app, and stay so when a chat moves or is saved.
- **Two windows with the same chat, mail or form** each keep what is typed in them. What you typed in a window that is closed is kept too, as a text of its own. The unsent text of a chat that was deleted goes with it, also when that was long ago.
- **Files that a tool of an MCP server gives** stay in the chat at any size, also when Claude Code, Codex or another program called the tool.
- **Files for an outside program**: When one can't be read, the program is told why. Before, it was missing without a word.
- **Muse**: Its steps say what they are about, edits show the changed lines, and long messages and outputs are whole.
- **A run or task that another program started** goes on after a restart, and so does an agent that waits for another one. It gets the whole answer of that one. While it waits, both apps show the title of the agent it waits for, and the opened row shows what that one wrote, or that it failed, was stopped or was deleted. A tool that a restart cut off is shown as cancelled and no longer counts seconds.
- **What can't be done with a chat, a message or an agent**, for example because it is gone, has ended or was already answered, its program is busy or GoodVibes is stopping, is said in plain words without IDs, also while a reply runs.
- **How long a reply took** no longer counts calls that ended after it.
- **A chat that waits for a signal or a time** says in plain words what it waits for, also after the app was opened again. The terminal app has a row **Go on now** at its end and on its page.
- **Stop or Esc pressed twice in quick succession** stops only the reply on the screen, not the one to your next message too.
- **Several approvals** stand in the order they came, and a key answers the one that has waited longest.
- **After a restart of GoodVibes on the same computer**, both apps are connected again within about a second. Before, it took up to ten.
- **Stopping a reply while it starts an agent**: That agent no longer starts afterwards.
- **A decision model's server that sends on to another address**: GoodVibes says that the new address has to be entered, instead of telling you to try again.
- **Amazon Bedrock**: Its models are read again at once when you change the region or the AWS access keys, and Mantle lists its models also when it is used with these keys.
- **A connection that you add while its server is off** finds its address and format by itself once the server answers, also in Anthropic's or Gemini's format and behind a proxy.

#### The agent's files and commands

- **Chromium in the agent's commands**: Screenshots, PDFs, Playwright and Electron work also where only Landlock is available, with Chromium's own sandbox, and while you use Chromium yourself. It gets a profile for the session; yours stays closed.
- **Shared memory where only Landlock is available**: Programs can use it in `/dev/shm`, as Python's `multiprocessing` does.
- **Harmless scripts and commands run**: Those that delete a folder of their own, such as `D=${D%/}; rm -rf "$D/out"`, `BUILD=${BUILD:-build}` or `T=$(mktemp -d); rm -rf "$T"/*`, and those that only print, look for or mention `rm -rf /`, are no longer refused as deleting the whole system. Autotools' `config.guess` and `install-sh`, `git filter-branch`, `git mergetool` and `makepkg` work in the agent's commands, and so does a build script that goes through its options, such as `--out`, in a loop and then clears a folder. Before, 50 of 1,226 scripts that come with a Linux system were refused at every level. The same goes for writing to a terminal or a file whose name is only known when the script runs, such as `/dev/tty$N`, and for reading a disk.
- **Long scripts** are looked through to their end for what is never run, up to 4 MB, where it was 256 KB, and nothing else waits for that. Scripts whose texts grow without end, or with thousands of functions or here-documents, no longer fill the memory while they are checked. When the check itself fails, the command isn't run and the reason is said.
- **SSH hosts and `--ssh`** take the users and hosts that `ssh` takes, such as `alice@example.com`, `DOMAIN\alice` or `fe80::1%eth0`, and key files with a `%` in their name. When something can't be used, they say why.
- **Home Assistant**: A lock, scene, script, cover or alarm that you approved on its card runs now. Before, the agent was refused even then. The card names the device.
- **Antigravity's folders**: A link in them no longer leads GoodVibes to delete, copy, write or count files elsewhere, and GoodVibes also starts when one of these folders is a link that leads to itself. Where the folder of Antigravity or another program in your home folder is a link, such as one to your dotfiles, the program finds its rules, skills and settings also in a contained chat that may only read.
- **Commands start in about half the time** where Bubblewrap is the sandbox: the one for the next command is made ready while the model writes.
- **Folders attached as read-only**: Commands also start when `~/.config` leads into one, and on macOS and with Landlock such a folder stays read-only also when a key lies in it. With Landlock, a session that may only read can read a project that has a key in it.
- **Files with several names** (hard links) keep all of them when they are changed, here and over SSH, and are never left half written. A protected file, or one with passwords, is treated the same under every one of its names.
- **On Linux 5.2 to 5.8**, commands can delete, rename and replace what lies directly in your home folder, and protected files there stay protected when another program replaces them, also in a project on another disk. For that, GoodVibes makes a hidden folder named `.goodvibes-` and your user number on such a disk while a command runs.
- **Projects and folders on another drive** under `/home`, and folders attached from there, work for commands as everywhere else. A folder whose name begins with two dots is no longer taken for a way out of the project, and a program that lies above the folder it works in starts.
- **Deletions**: One of more than 50 paths says how many there are and shows all of them. A deletion that is put together from several branches of a command, stands before a quote that is never closed, behind a here-document that not every shell ends at the same line, or beside a long number range is judged by what it really deletes. A command with a range such as `{1..300}` is judged like the same command with a few numbers, and no longer said to use passwords or GoodVibes' own files because of it. A command of several lines is no longer refused as deleting the whole system because one line deletes a folder and another one names your home folder, and neither are `rm -rf ~/{a,b}`, which names two folders in it, and `find … -exec rm -rf {} \;`.
- **`git push` beside another command with `-f`** is no longer held for a forced push.
- **Long commands** are checked in a fraction of the time and no longer hold up GoodVibes.
- **A stopped command** gets a moment to end in order before it is ended.
- **Worktrees of other sessions**: A command can't delete, overwrite or empty what Git holds for the worktree of another session.
- **Why a command isn't run** is said in plain words, and a call you denied says "You denied this.". When a command can't make, rename or delete anything in a folder because something in it is closed, it says so too.
- **Card numbers, tokens and passwords in logs and at the decision model**: They are hidden there also behind very long texts, when a private key comes as a list of lines, and when a command is given a password behind an option, in a list or beside the name of its header, comes through a pipe or `$(…)`, stands in Base64, or goes to programs such as `docker login`, `sudo -S`, `curl -b`, `npm config set`, `aws configure set`, `vault login`, `gh secret set` or `htpasswd`. At High, the decision model sees the rest of such a command. The agent itself reads all of them as they are.
- **Very large pictures** and scanned plans are read. Only too little free memory stops that, and the message says how much is needed. A script of the agent can show pictures up to the size it is told.
- **Office files**: Numbers, percentages, dates and lengths of time from Excel look as in Excel, also in Japanese, Chinese and Korean files. Word tables of any length are read, and the agent and the viewer say where links go. The automatic numbers of lists and headings in Word and PowerPoint files are shown, so that "see point 3.2" can be found, headings are recognized in every language, and documents that stand in a Word file are read with it.
- **Comments and unusual folder names**: The agent's search for code finds what stands in comments, and folders named `dist`, `target` or `.next` when Git takes them in too. When a provider asks for a pause while the search data is made, it is kept, and searches go on by words meanwhile.
- **Tools of plugins and MCP servers** are judged by what they do, however their input is built. Tools of plugins that may run programs work.
- **A workflow step that a restart cut off** doesn't run a second time when it may already have changed something. One that had not begun, or only reads, is taken up again. When GoodVibes crashes four times in a row during the same step or attempt of a contract, it fails with that reason.
- **Workflows**: A called workflow is waited for until it is over. You can answer one step while others work, and the time you take for it counts against no step. The agent gets what the steps wrote, and the run shows it. Values can have names of any script, and step texts any length. The chats of a workflow you started, of its agents and of copies of these ask you also after a restart and from another computer, where they refused before.
- **The agent's browser**: When Chromium doesn't start, its own reason is given. The agent sees a page sooner, and when the decision model fails, checking a page and filling in a password go on without it.
- **`--ssh host:~/folder`** starts in that folder.
- **Home folder and `/tmp`**: What commands put there is kept, and they can rename, replace and delete there. The same goes for MCP servers, outside programs that run in the sandbox, and Git hooks and filters. Commands start faster in the home folder.
- **Commands of a plugin** have a home folder of their own that lasts until you uninstall the plugin. A backup takes it along. Writing elsewhere gives an error instead of being lost.
- **`/tmp` on a Mac**: Commands of the agent can use `/tmp` under its own name, and tmux works in them. Before, only `$TMPDIR` worked, and everything in `/tmp` ended with "Operation not permitted".
- **A tool call with something missing or wrong** says so in the chat in a sentence instead of raw JSON.
- **An address that GoodVibes doesn't connect to** is named in plain words, with the reason and what to check, instead of "Blocked host … resolving to restricted IP".
- **Names in `/tmp`**: When a command can't use one because another session or program has it, it is told so.
- **Security: files of a project**: `bunfig.toml`, `tsconfig.json` and other files of a project can no longer run code or change settings when you start GoodVibes in its folder. Before, a `bunfig.toml` ran what it named with your rights, before you were asked whether you trust the folder, also with `goodvibes --version`. The installer starts an earlier version outside of your folder. The terminal's list of commits no longer starts a program that the Git settings of a project name for signatures.
- **Security: signing in without a code**: What GoodVibes itself has started, such as a command, an outside program or an extension, no longer signs in to the web app by itself. Before, it could sign in as you and, with your rights, answer questions and change settings. Your browsers go on signing in by themselves, also through an SSH tunnel.
- **Security: deleting everything in disguise**: A command that deletes your whole system or home folder is refused at every level, also when it stands in a variable, is put together from parts, comes from an argument, a function, a loop, an alias or a name that stands for another one, is handed to `su -c`, `xargs`, `ssh` or a script that another program starts, is run by Python or JavaScript code in the command, or comes through a here-document that is left open. Before, `C="rm -rf /"; eval "$C"` ran at Max and YOLO.
- **What is closed to commands**, such as sign-ins, password stores and the hooks of a repository, stays closed even when another program replaces them, or a folder they lie in, while a command runs. On macOS the same goes for those that are not there yet, and however their names are spelled.
- **Links**: When the agent wants to change a file through a symbolic link, the question names the file that is really changed. An answer you keep is for that file; once the link leads somewhere else, you are asked again.
- **The agent's file tools and commands** stay in the project also while another command swaps its folders for links.
- **When the folder of a project was deleted**, a command, a shell, a hook or a schedule says so, instead of naming a program that isn't missing.
- **When a link to a place that is closed to commands**, such as `~/.ssh`, has taken the place of a project's folder, the agent's tools and commands stop there and name both places. A project you move to any other folder or drive, with a link in its place, goes on as before.
- **PDFs, pictures, Office files and notebooks** in the project are read as what they are, also on another computer. Before, Office files came as unreadable characters. An attached Office file is read to its end, however long that takes and however many rows it has. Before, it was given up after 15 seconds, a table ended after 10,000 rows, and a large one was said to hold no text. The web app shows every row and column of a table, and a Word file whole. Formulas, symbols, headers and footers, text boxes, charts, SmartArt, notes and comments are read too, in Word, Excel and PowerPoint, and Excel files made by other programs come with all their texts. Of a TIFF with several pages, those that can be read are shown, and the others are named with the reason.
- **`$TMPDIR`, `$TEMP` and `$TMP`** in a command count as the folder they stand for. Before, a command that deleted or wrote something there was refused at every level.
- **A file you save while GoodVibes moves what a command has made** to another disk is no longer overwritten when both have the same name. Both are kept, and the command's output says so.
- **Very large files**, such as logs, are read at once, also with zero bytes in them. Before, the first read went through the whole file.
- **Programs with a socket in the temporary folder**, such as gpg, tmux and browsers, work in the agent's commands.
- **Systems that only have Landlock**: Bun programs, their scripts and tests run, also in the home folder and in containers that don't let GoodVibes watch a command's calls, and find `node` when only Bun is installed. When Bun can't list a folder because of the sandbox, the output names the folder. Commands can list the home folder, use any number of files there and see programs that came later. They can also list the folders above the project, so that `rsync` works, and list, make, rename and delete files directly in a project with a protected file in it, such as the one `KUBECONFIG` names. Git works there too, with a Git that is called by its full path or that has no shared libraries, and in several linked worktrees one after the other.
- **Changing files**: The agent changes files of any size and in every encoding, here and on another computer, and everything else goes on meanwhile. A changed file keeps its group, its access list and its attributes. New lines get the line breaks and the indentation of the file. Where the right indentation can't be told, the file stays as it is and the agent is shown the lines; before, a broken Python or YAML file could be reported as edited. Editing a cell of a notebook changes only that cell. On another computer it is saved as a whole or not at all, also when the connection breaks in the middle. Before, it was emptied first, and files over 2 MB were refused there.
- **Finding code in a project**: The first look through a large project no longer keeps GoodVibes from answering, and later ones read only what has changed. It takes in every file, however many there are and however large they are, and finds each by its name as well. Before, it stopped at 50,000 files and left out those over 1 MB without a word. A first look that is stopped goes on later where it was. When the disk is nearly full, the agent is told what is missing. It leaves out what Git ignores and finds files whatever their folders are called. The map of a project says what it doesn't show, and the agent can ask for the rest. When a provider works out the search data, the agent is told how many files were sent to which one. Opening the search data of a large project no longer holds up your chats, and it is made again when it was deleted or damaged.
- **Ctrl+C and Ctrl+Z** work in a terminal where a policy requires the sandbox, and a terminal that has just been opened stays open when you press one right away. Before, Ctrl+C ended the whole terminal.
- **The time limit of a script** of the agent, in JavaScript, TypeScript or Python, counts only what the script itself computes. It is no longer ended while a tool it called works or waits for your approval, and the question stays until you answer it.
- **Any file can be named with `@`** in a message, also one with quotation marks or line breaks in its name. The list writes it for you in both apps. On Linux and macOS, files with a backslash in their name can be read, searched and changed, also by plugins and over ACP, and the permission check judges them and links of such a name by themselves. Before, they were refused, or another file was taken. Projects, the data of GoodVibes and plugins can also be in a folder with a backslash in its name.
- **Stopping a command** ends everything it started, also in its first moment, and also what put itself into the background. Before, a server started with `setsid` went on running on macOS, with Landlock and without a sandbox.
- **Searching files**: The agent's search goes through files of any size, with lines of any length, and always says how to get the matches it doesn't show at once. It works the same on this computer and on another one, and leaves out what `.gitignore`, `.ignore` and your own list for Git name and, as before, files with passwords and keys. A folder you name is searched all the same. Before, large files and matches beyond the first ones were missing without a word.
- **Long answers of tools**: Of an answer that is too long to show at once, whether of an MCP server, a plugin or GoodVibes itself, the agent sees the beginning and the end and can read all of it.
- **Searching the web**: A search takes as long as something still comes, and its answer is read whole. When it fails, the agent is told why in the service's own words, for example that the key is wrong, the credits are used up, or DuckDuckGo takes it for a robot. Before, that looked like no results. The results of DuckDuckGo lead to the pages themselves and come with their descriptions.
- **Web pages in the agent's browser**: The agent can read a page to its end, however long it is, in parts, with all its fields and buttons, and is told what it doesn't see. Before a purchase, the whole checkout page is checked.
- **The agent's commands** run until they are done, you stop them, or a time the agent has set itself is over, and any number of them can run in the background. Before, they were ended after a minute, or after ten at most, and eight could run in the background. An agent waits for its helper until that is done, where it was told after two minutes that this had failed, and reads artifacts of any size.
- **Long output of a command**: The agent sees its beginning and its end, where a build says why it failed, and can read all of it. The same goes for commands in the background. It reads text files of any size and lines of any length in parts.
- **What a script prints**: The agent sees the beginning and the end of what its JavaScript and Python print and can read all of it, also when the script ends with an error or is stopped in the middle of something. Before, the middle was lost.
- **Tools in scripts**: The tool calls that a script makes at once run side by side, however many there are. Before, they ran one after another, and code mode refused the 17th at once and the 257th in all, Python the 65th.
- **Scripts and queries of any length** run in the agent's REPL, in Python sessions and in code mode, and GraphQL queries and schemas of any size are checked. Before, scripts above 120 or 256 KB were refused.
- **What scripts keep**: The agent's plan, the values its scripts store and the edits it can take back stay when GoodVibes starts again, whatever happens in other chats, and the first two go along when a chat is copied, moved or saved. The variables of its Python scripts stay as long as the chat. Before, they were gone after five minutes without a script. When they are gone, the next script is told, and why, and a script that fails says that what it stored wasn't kept.
- **Python scripts** of the agent can be stopped whatever they do, together with the copies and programs they have started, and what stands under `if __name__ == "__main__":` runs.
- **Other worktrees of a repository**: A command in one can't change what Git runs in another, also when it takes the permissions of a folder away. Settings GoodVibes can't read or that are very long stay as they are.
- **Ending a plugin, a search or a code run while it starts**, or cutting the reading of a document short, no longer takes the service down.
- **Files on another computer (`--ssh`)**: The agent reads files and folders of any size there, in every encoding, and is told how many lines there are and how to get the next ones. Before, it got at most the first 512 KB without a word about the rest.
- **Links inside a project**: The agent reads and changes files through a link to another place in the project, here and on another computer. A link that leads out of it is refused, and the agent hears where it leads.
- **Commands on another computer (`--ssh`)** run until they are done, several beside each other, and show their output as it is written. When you stop one, or the connection breaks, it ends there with everything it had started, also on a Mac, and when something could not be ended you are told what. Before, a command was ended after a minute and long output was cut without a word.
- **Commands on SSH hosts you added** run until they are done, also while no app is open, with their output as it comes and **Stop** in both apps and at the command line. Stopping one ends everything it had started there. Before, it was ended after 30 seconds and showed nothing until then. The agent can run commands on these hosts too, under the same rules as its other commands.
- **Adding an SSH host**: A host that is new to this computer shows its key with the fingerprint, and nothing runs there until you trust it. Before, you had to run `ssh` by hand first. A key that has changed stands beside the one that was known, and has to be forgotten before the new one counts. The keys stay where `ssh` keeps them. Hosts can be changed, and the terminal app adds, changes and removes them too.
- **Folders are deleted whole**, also while another program is still writing in them. When something is left, GoodVibes says so.
- **Edits limited to one function** stay in it when a closing brace is missing, and an edit by syntax keeps the semicolon behind what it replaces.
- **Edits by syntax** keep the comments at the end of a line, and an `else`, a `finally` or a second variable the edit didn't mention; the agent is told about any other code that is left out. They no longer leave a comma too many or put an argument behind a comment, where it is lost. One whose replacement names a placeholder that its target doesn't have changes nothing, and the agent is told why. Before, the placeholder was written into the file. The agent also hears that such edits work on TypeScript, JavaScript, CSS and HTML.
- **Searching code by words with a decision model** gives the hits in the order the model puts them, and asks it several questions at a time. When the model fails, the hits stay in the order of their words and the result says why.
- **Restoring**: Every file comes back byte for byte, with its line ends, its encoding and its permissions, and files that are as they were stay untouched. A change made in the same second as a checkpoint is no longer missed. When a restore fails, the files from before stay within reach. Ignored files that were staged or in the way come back. Files that Git ignored when a checkpoint was made, such as a database, a key or `node_modules`, are never deleted by going back to it, also when the ignore rules have changed since. Where a checkpoint can't tell whether a file was there, the file stays and is named. One file that can't be read no longer keeps the whole project from getting a checkpoint or from going back to one; it stays as it is and is named. A file only you may read stays that way. Before, everybody on the computer could read it once it had come back.
- **Databases on this computer**: Commands reach PostgreSQL, MySQL, MariaDB, Redis, Valkey, MongoDB and memcached by their sockets, so `psql` and `mysql` work without a host name.
- **New files** of the agent can be read and changed by those your shell's settings or the folder allow, as with every other program. Before, everybody on the computer could read them.
- **Pages**: The agent gets the text of a web page, with its headings, tables and links, in every encoding, and can read a long one to its end piece by piece. Its browser gives the same when there is no Chromium on your computer. Before, it got the first 128 KB of the page's code. It can give a time limit when it fetches one. Without one it waits as long as the page needs. When an address can't be reached, a plain sentence says why.
- **Failed workflow steps** say what their command wrote, in the run, in the chat and to the steps after them. A run that still goes on no longer shows an end, and one that has ended no longer shows as running. The agent can look up the past runs of a workflow.
- **Fewer questions**: A sentence such as "Missing token: check the settings" in a command no longer makes GoodVibes ask, and a line break at the end of a command makes no difference any more. Before, `git commit -m "block rm -rf ~ in hooks"` with one was asked about as if it deleted your home folder. At Medium, an edit such as `login({ password: $P })` no longer counts as one with a password, and an answer for a chat or project given at an edit counts for that file. Before, the next edit of the same file asked again.
- **A damaged PDF or picture** no longer holds up the others, nor the service, and you are told at once that it can't be read.
- **JavaScript, TypeScript and SQL** that the agent works out in an installed GoodVibes run. Before, GoodVibes started itself again instead. A command or an MCP server whose program is not on your computer says which one is missing.
- **Excel and Word files in Japanese** are read without their reading aids, also those you attached before the update.
- **Forms and open pages in the agent's browser** are remembered by Chromium as in any browser. Version 4.4.0 had stopped it from keeping open pages.
- **Your saved passwords in the agent's browser**: The agent types or pastes them into any page and any field by the name you saved them under. It can paste text of any length, too.
- **Files that a command makes in your home folder** keep their attributes, access lists, exact times and empty parts when GoodVibes keeps its data on another disk, and a file with several names stays one file. The command can rename such a file into another folder; before, that failed with "Invalid cross-device link". A new file with a very long name is saved beside the one that has taken its name meanwhile, where it stayed in GoodVibes' own folder. In a folder that gives its group to new files, they get that group.
- **Taking back edits**: The agent can take back every edit it made in a chat, however many and however large. Before, it was the last 50 or 8 MB. When a file was already put back by hand or with Git, it can go on with the edits before that one.
- **Several chats in the agent's browser**: A click or a typed text is no longer lost while another chat opens a window. A window that has closed again is no longer reported as a new tab.
- **While the computer sleeps**, the time of a command or script with a time limit stands still. Before, it was ended as soon as the computer woke up.
- **Firefox in the agent's commands** starts, and so do browsers made from it: they get a profile of their own for the session, and yours stays closed. On macOS, Chrome gets a new one too when it runs without a window.
- **A command that goes on after GoodVibes was ended by force on a Mac** is looked after again from the next start: its Git keeps working, and what it does with branches and worktrees is saved. Deleting a chat or a plugin on a Mac also deletes temporary files that a command has locked.
- **A browser that a crash left running** no longer keeps the next one from your sign-ins, and a sign-in made right before GoodVibes ends is kept.
- **Browser clicks that can't be undone** are checked at Medium and High when a managed policy forbids Max and no decision model answers.
- **Values for scripts and workflows** can have any name, also `command` or `args`.
- **Deletions in a project** are no longer refused because "It isn't certain in which folder this is" when they come after a function, an alias, an `exit` or a change of `PATH`, after a deletion in another folder, or after a `cd` that ends the command when it fails. A quoted text that only looks like a deletion counts as one only where a shell or another program runs it. The agent can run GoodVibes' own uninstaller when you ask for it.
- **What a command does** is recognized more exactly: `git push -uf` and a `+` in front of a branch as a forced push, a loop that reads a key file wherever the file stands in its list, and a long text with a star in it as no password file. Plan mode lets the agent search for texts such as `git push --force`.
- **Very long pasted scripts, and code with thousands of calls inside each other,** are checked in seconds at most, and all other chats go on meanwhile. Code whose text doubles again and again is no longer refused with "Out of memory", and shell commands above 128 KB run.
- **Rules**: The list says which project or chat a rule is for, and why one never counts. Folders such as `src/app/[slug]/` can be allowed, `/rules` lists the rules in the plain mode of the terminal app too, and the card for a command of a plugin or an MCP server says that a longer answer counts wherever a call sends that command.
- **What a command leaves running**: When a command starts a server with `&`, the agent goes on at once, also without the sandbox, on macOS and where only Landlock is available. Before, it waited there for a minute or for as long as the server ran. What the server writes later goes into a file that the answer names. On macOS, programs of the system such as `sleep` that an agent, a command or an MCP server without a sandbox has left running end with it.
- **Links in the home folder**: One that leads to itself in place of `~/.var` or `~/snap` no longer keeps every command from starting, and commands can rename a folder they have just made there, also when GoodVibes' data is on another disk.
- **Where only Landlock is available**, programs written in Go can make, rename and delete files beside something closed, Git commits beside a protected file it tracks however it is started, folders can be moved into such a project, new scripts start there also on another disk, commands that run at the same time share the folders one of them makes, and a file that another program replaces at that moment can be opened.
- **`bun run` on macOS**: Commands of the agent can run the scripts of a project with it.
- **`/dev/stdout` and `/dev/stderr`**: Commands of the agent can write to them by name.
- **SSH in the agent's commands** works on Fedora and Omarchy.
- **Scripts of the agent** start sooner, and the service no longer grows with each one.
- **Large files and folders** that a command has made or left behind no longer hold up chats and screens while they are copied to another disk or deleted.
- **Raw photos** built like a TIFF, such as DNG, are shown as one picture, and a Word file's text has the numbers inside of paragraphs that its LISTNUM and AUTONUM fields make.
- **Notebooks**: When the agent edits a cell, only the source of that cell changes; the rest of the file stays exactly as it was.
- **Lines that the agent puts into a file** get its indentation also when they were written with levels of another width, and end like the others in files with single returns.
- **A code search** shows the lines of the part it found in a long function, instead of those of the whole function.
- **Watching a file or folder**: Automation asks for a project first, instead of watching the folder the service was started in.
- **Pages in the agent's browser**: The agent can type into fields for rich text, such as the text of a mail, reads mails and editors that a page holds in a frame of its own without emptying them, and gets the whole answer of a script it runs in a page, with what a promise gives and why one failed. More than 50 pages stay open; one is closed only when the computer is short of memory, and the chat says which.
- **Card and password fields far down a long form** are recognized too when a decision model is set.
- **Levels in a chat with `--ssh`** mean the same as in any other chat: files can be read at Off, and reading and searching bring no question at Low.
- **When `--ssh` can't connect**, GoodVibes says why, such as a host key that is new or has changed.
- **When Antigravity isn't installed**, the message says where both apps install it, instead of naming a command to type.
- **A command such as `rm -rf build & ls /`** is no longer refused as deleting the whole system.
- **A command that gets its files or options through `xargs`**: The question about it says in plain words that they aren't known yet, instead of showing empty quotation marks.
- **Very long shell scripts** start sooner, as checking them takes less time.
- **Files behind a link that the agent may not have anyway** no longer lead to a question first, here and with `--ssh`.
- **Notes about you that the agent is to be told** are told to it also when your decision model takes longer than 10 seconds to answer. When one isn't told although you chose that it is, GoodVibes says why.
- **A slow web page in the agent's browser**: When it has only partly loaded, the agent is told so and can read the rest later. A page with very many buttons and fields no longer holds up everything else.
- **Damaged Word, Excel and PowerPoint files** are named as damaged, to the agent and in the web app. Before, half of the rows could be shown as if they were all.
- **A line end in the result of an Excel formula** is shown as a line end and no longer as `_x000D_`.
- **A damaged index of a project's code** is made anew by itself, also when only its vectors are damaged. Before, every search in it failed.
- **A workflow step that did not run** says why in plain words.
- **A contract in a project without a Git repository** says in plain words what is needed, before any agent starts.
- **Stop while the agent uses its browser** ends the reply at once, whether the browser is still starting, loads a page, clicks or types. A button that was still being checked is no longer pressed after it, and the next message doesn't wait.
- **The agent's browser** gets a minute to start, so it also works on a slow or busy computer.
- **Unusual commands**, such as those with thousands of blank lines, a very long run of slashes, dots or stars, or thousands of mail addresses in one word, are checked at once. Before, that could take many seconds, and one with very many @ signs was refused.
- **A harmless command after an `&`** is no longer refused as a deletion of everything when a name in quotes before it ends with "rm" or "chmod".
- **Pictures in print colors (CMYK)** that have to be made smaller or turned upright reach the agent like any other.
- **Hooks that refuse or ask without a reason**: The chat shows the hook's own message or says in plain words that a hook refused it.
- **A picture that a power failure left empty** is back in every chat that has it once you attach it again in one of them.

#### Git and Cloudflare

- **Deleting a worktree with very deep folders** takes a fraction of a second. Before, it could take half a minute and hold up everything else.
- **Watching checks**: A repository that was deleted or made private is asked for less and less often.
- **Git folders in unusual places**: The agent's commands work with them, and pushing a new branch saves which remote branch belongs to it, on macOS and on Linux systems with only Landlock too, also when a program calls Git by its full path, and in a worktree on Linux, except on Ubuntu 26.04, also for programs with a Git library of their own. With only Landlock, everything Git does with the files now also works in a subfolder, a worktree and a submodule: committing, merging, switching branches, pulling and stashing. A Git that can't work there changes nothing and says so. Before, a switch or a pull could stop halfway. A commit is kept when GoodVibes is ended by force right after it.
- **Your own Git settings** count in the agent's commands too, such as `pull.rebase`, `push.default` and `init.defaultBranch`, and so do your own lists of ignored files and attributes. Settings that start a program or can hold something private stay out. Before, only your name and email reached a command.
- **Staging and committing everything** works when a folder of the project is a new repository without a commit: the rest is staged, and you are told what was left out and why. Before, nothing was staged.
- **Programs that start Git without your variables**, such as pre-commit and tox, work in the agent's commands. Before, Git ended there with an error about its settings.
- **Large repositories**: Staging, commits, pushes, new worktrees and the checkpoint before a reply take as long as they need. A checkpoint reads only what has changed since the last one, and going back to one touches only the files that differ. With 100,000 files that takes about half a second instead of several, and with 430,000, which was refused before, a few seconds. Neither the number of files nor of submodules matters, nor the size of Git's settings. Replies and commands in a Git project start sooner.
- **The repository of a project** is known by itself: The agent lists its pull requests, merge requests and issues without being told its name, also at a forge on an address of your own and with names from your `ssh` settings. The checks of a push are watched there too, also when another agent program pushed without saying which command it ran.
- **GitHub, GitLab, Forgejo, Bitbucket, Azure DevOps, Linear and Jira**: The address of your own server and its token are saved in one step.
- **Security: Git work of GoodVibes** stays in the project, also when a command swaps one of its folders for a link at that moment. Before, going back to a checkpoint could change or delete files outside of it. A private file is private from its first moment when it comes back. What commands can't read, such as `~/.ssh` in a project that is your home folder, stays as it is when you go back; a `.env` is stored and comes back like every other file.
- **An address that can't be right** for a Git host, Linear or Jira is refused with an example, and the one that worked stays.
- **Slow Git hosts, Linear and Jira**: A list may take as long as something still comes, can be stopped, and comes compressed, which makes a long one a small fraction of its size. Before, it was given up after 15 seconds. When the answer to a new pull request, issue or comment gets lost, you are told that it may have been made all the same.
- **Watched checks** say why their last look failed. All checks of a commit count, however many there are. Before, with more than 1,000 of them a watch could say that all had passed while some had failed or were still running. The same goes for Forgejo, Gitea and GitLab when they give out their lists in short pages.
- **A folder below an empty or unfinished `.git`** is no longer taken for a repository, just as Git doesn't take it for one. When a worktree's repository was moved or deleted, one sentence says which folder is missing. Before, a raw error stood there.
- **Going back to a checkpoint** takes the chat back together with its files, also when a message, a schedule or a channel starts a reply at that moment; that reply begins afterwards. The list of changed files is up to date in every open app then.
- **Checkpoints that Git has cleared away** are no longer listed, and going back to one says so in plain words. Undo works without its checkpoint too: the chat goes back, and you read which folders stay as they are. With several folders, those whose checkpoint is still there are put back and the others are named. Before, one missing checkpoint stopped all of it. One you keep by hand gets the next number of the chat.
- **When no checkpoint can be made**, the chat says so and why, and the other folders of the session get theirs. File names in any encoding, and files Git would refuse because of their line ends or their encoding, no longer keep one from being made. Neither does a filter that fails, such as Git LFS.
- **When a commit can't be made**, GoodVibes says why and what to do: nothing was changed or staged, files are still in conflict, Git doesn't know your name and email address, or another Git is at work in the repository. Before, Git's raw output stood there.
- **Git filters and hooks** are never passed over when Git is slow to answer or is ended: GoodVibes waits, or says why nothing was stored or committed. Before, a file could be stored without its filter, for example unencrypted, and a commit made without its hooks. Repositories with several filters, filters in a file that your own Git settings include, and Git versions before 2.26 work too.
- **A commit during a restart** is made once, and GoodVibes says how it ended, also when you closed the app or loaded the page anew meanwhile.
- **Branches of any name** that Git takes, with #, + or letters such as ö, can be created, compared, merged, pushed and watched. Before, a worktree with such a branch counted as safe to delete although it held commits of its own. Where a tag has the name of a branch, the branch is meant.
- **Hooks of any name** in Git's settings no longer keep a repository from opening.
- **Submodules**: In a project with 1,000 of them, the checkpoint before a reply takes a few tenths of a second instead of half a minute, and so does going back. One whose folder is missing, broken or replaced by a link no longer keeps checkpoints and the list of changes from working. A worktree is kept while work exists only in its submodules, contracts look into them, and you can stage and commit in them, also with a sparse checkout or in a worktree made from a submodule.
- **Changes, branches and worktrees**: Both apps show all of them, however many there are: new, changed, moved and deleted files and those in conflict. A file that can't be read is named and no longer hides the others. The changes panel takes every file name and undoes renames. Files outside a sparse checkout stay as they are.
- **Policies that require the sandbox**: Your commits carry your name and email.
- **Bitbucket**: New and on-hold issues are listed as open.
- **CI**: No repair starts for a job that may fail, for one that GitLab is about to try again, or for a run that a newer commit replaced. A run that fails right after another one is noticed, and each failure is repaired once. A watch on a merge request passes only when both its pipelines have. A paused repair goes on later, and a stopped one does not count as failed. A failed run that can't be stored no longer ends the service. The checks of every push are watched, with each of its branches, also when a script, an alias, `gh` or an outside program such as Claude Code or Codex has made it, in the background or in another folder of the session, and only when the push went through.
- **Contracts**: The next attempt learns everything about why the ones before failed, and which task comes after which, and you can read it whole in the web app. The chat of an attempt says why its result was refused. The Judge reads the whole answer of an attempt, and says what it could not read when one is too long for the decision model. Attempts, status and rounds update by themselves, every contract and attempt is listed, each attempt shows the tokens and the money it used, and a file that a contract expects and that is missing is named. The files of a result may have any size. A contract on which nothing works any more shows as stopped and can be run again without losing a round. One you make with a typed command has its goal as its criterion when you name none. Deleting an attempt's session ends the attempt without using up a round, and an agent can't change the contract it works on. Each attempt leads to its chat, in both apps, and an attempt no longer fails as if nothing had changed when its agent committed its work in a project without a commit so far.
- **DNS**: Adding a record of any type keeps the others of the same name, and you can pick the one to change from the list. Turning a hostname off keeps its record while the tunnel has rules of your own for it. What you made at Cloudflare yourself is left alone.
- **Cloudflare** has one page in the web app, with its tunnels, names, access rules and workers, each list to its end. The email addresses you enter there are let in, and no others. Before, a rule made in the app let nobody in. The account you choose stays chosen, and when the tunnel's program ends, the page says why. An answer that takes long or gets lost no longer leaves something at Cloudflare that GoodVibes doesn't know of: it goes on with what was made, and **Switch off** deletes that too. Names can have letters of any language. Setting GoodVibes up in a second account no longer makes it forget what it has in the first one: the list names the account, and switching off with deleting goes through all of them. What GoodVibes' key can't reach is named as still there, with its account.
- **Repositories with settings of their own**, such as a proxy, a certificate, an allowed protocol, a mirror, a pager or a name in an old encoding, and those whose `.git`, settings or objects lie behind links, can be used. Before, everything in the Git panel ended with an error there. When a repository's settings have a mistake, you are told in which file and in which line.
- **Partial clones**: What is missing is fetched from the server the clone came from, with your own Git settings and sign-in, in a folder you trust. When that fails, you see which files are missing and the command that fetches them.
- **Pushing** uses the proxy and the certificates from your own Git settings. When only the repository names one, you are told which setting it is and where it belongs.
- **Signing in for a push**: In a folder you trust, a push from the Git panel signs in with the programs your own Git is set up with, or with `~/.netrc`.
- **Pushing over SSH**: The Git panel also pushes to remotes such as `git@github.com:owner/repo.git`, in a folder you trust, with your own SSH settings, keys and agent, and a push can be stopped. Before, it refused every remote that wasn't HTTPS. When it can't push, it names the remote and says what is wrong: an unknown or changed key of the server, a key of yours that was refused, or the address.
- **Git servers at home**: In a folder you trust, GoodVibes also pushes to a server in your own network or on this computer, such as Forgejo or GitLab, over HTTPS, SSH and `http://`. In any other folder it does so once you have entered the server's address at its Git host. Before, it refused all of them but your own GitHub server.
- **`gh` in the agent's commands**: When it asks to sign in although you are signed in, the output says that this sign-in isn't available in commands, and which of the agent's own tools for GitHub do the same.
- **A push from the Git panel** also sends the files of Git LFS. When one can't be sent, nothing is pushed, and you see which file and why. Before, the server refused such a push, or got the names of the files without their contents.
- **The agent's `git push`, `fetch`, `pull` and `clone`** sign in as you do, over HTTPS and SSH, also through a proxy, for the files of Git LFS, for `git submodule add`, and when your own Git alias stands for one of them. Before, every push and every fetch from a private repository failed in the sandbox. The command never gets your password or key: GoodVibes reaches the server for it, in a folder you trust, for the repositories your project's remotes name and for what `git clone` names. When you are asked stays as it was. When there is no sign-in or a server is unknown, the output names the server and says what to do. A command can change where a remote leads, and a later push you allowed then goes there; the output names the address.
- **Merging** the winner of a contract or the branch of a worktree keeps commits and edits you make in the project meanwhile. A file in the way is named. A merge program of your Git settings may print what it likes, and neither it nor a filter of a repository reaches your closed files.
- **After a power cut** right after a checkpoint, the repository goes on working. One that was damaged that way before is put right at the next start.
- **Commits that only the history names** survive `git gc` and `git prune` of the agent on systems that only have Landlock.
- **A protected file that Git tracks** no longer keeps the agent from committing, stashing, pulling and rebasing. The file stays as it is.
- **Git LFS**: The agent's commands store and fetch large files as your own Git does, also in worktrees, and a push sends them.
- **Watched checks in the background**: A watch ends and says why when its branch is gone or no check shows up within a day. Any number of branches can be watched. When GitHub, GitLab or Forgejo were asked too often, nothing more is asked until the time they name, and the page says until when.
- **Stopping Git** leaves no filter running, and a filter that answers wrongly is reported at once. Before, Git waited for it without an end. Status, staging, commits and merges don't wait either for something a filter or a merge program has left running, such as a server.
- **Security: closed files and Git LFS**: A command can't have Git LFS bring one of your closed files into a checkout.
- **Comparing two attempts or two chats** finds the lines both have, also when more than a thousand others differ, and an edit of the agent can be taken back when that many other lines of the file have changed since. Before, everything between the first and the last difference was shown as different. Of two branches of a chat, both are shown whole, from the first difference on, and what is written in them meanwhile shows at once. Before, only the first 800 lines were compared. When they can't be loaded, **Retry** loads them.
- **Single changes of a file**: One of more than 512 KB can be staged, unstaged and taken back. In a file whose lines repeat, it is always the one you picked; before, another place that looks the same could be changed. It also works where Git is set to leave empty lines unmarked, to show no lines around a change, or to write names that are not UTF-8 as they are. The question before a change is taken back shows its lines one below the other and stays within the screen, also for a very long line.
- **Undoing the change of a renamed file** keeps its attributes, access list and times when the Git folder is on another disk than the files and the undo fails.
- **A project inside a larger repository** with protected files, such as a folder in `~/.config`: A slow Git no longer holds up everything else before each command, and it is asked again only when something has changed there. Neither does a link among the branches of a submodule that leads to a large folder.
- **A rebase begun in another chat's new worktree** by one of the agent's commands is named in the output of that command when the rebase would run commands of its own, on macOS and on Linux systems before 5.9 or with only Landlock.
- **Submodules whose settings were written by hand**, with a comment or everything on one line, work in the agent's commands. Before, Git said "not a git repository".
- **Submodules from a subfolder**: `git submodule update`, `git checkout --recurse-submodules` and commits in `git submodule foreach` work there on macOS and where only Landlock is available.
- **Hooks and settings that are links**: The agent can commit and make branches in a worktree or a subfolder of a repository whose `.git/hooks`, `.git/config` or `config.worktree` is a link, for example to settings kept with other dotfiles.
- **Changes and checkpoints**: The part of a change that is shown can be staged after something was written near it. A project's files can be used when Git can't read the computer's settings. Checkpoint numbers go on in a chat that was moved, and checkpoints made in the same second keep their order.
- **Agents before a project's first commit** work in its folder. Before, they got an empty worktree.
- **A policy that requires the sandbox**: Changes, history, commits, checkpoints, staging everything, going back and new worktrees work in a project with closed places in it, such as `~/.config`.
- **What GoodVibes has at Cloudflare** is named instead of shown with long numbers, and errors say in plain words what happened and what to do. An earlier key that couldn't be deleted there is tried again until it is gone. The tunnel opens again by itself after an update or a restart, until you close it.
- **An empty or half answer** of GitHub, GitLab, Azure DevOps, Bitbucket, Forgejo, Jira, Linear or Home Assistant is named as such. Before, it showed as an empty list, a pull request 0 or a technical error.
- **Staging, unstaging, undoing or committing files quickly one after the other** no longer fails with "Another Git is changing something" in larger repositories.
- **Merging two branches into the same folder shortly after one another** no longer refuses the second one because of changes that nobody has made.
- **Very large projects**, and checkouts that leave many files out, no longer hold everything else up for up to half a second while their status is read, and staging files in a repository with hundreds of thousands of them holds up other chats and windows less.
- **Comparing Git branches** no longer lists the name of a remote, such as "origin", as if it were a branch.
- **Another Git at the same moment**, such as the prompt of your shell, no longer makes staging, unstaging, reverting or committing fail now and then.
- **Repositories with hundreds or thousands of Git filters or submodules** show their changes at once and can be staged, committed and checked out like any other, without Git needing gigabytes of memory. Files also pass through a filter whose name is that of another one with a dot behind it.
- **A failed CI run** is told and repaired also when GoodVibes stopped or ended before it got to that. A check that you start again and that fails again is told and repaired too, also when its service gives GitHub the same page every time or another check of the branch still fails.
- **When a deleted chat leaves several worktrees behind** and one of them can't be removed, the others are removed all the same, and GoodVibes names the one that is still there.
- **The name you type for GoodVibes' key at Cloudflare** is also used when GoodVibes already has a key: it gets a new one with that name, and the earlier one is deleted.

#### MCP servers and plugins

- **What a plugin logs or fails with** is shown with its contents instead of "[object Object]", and the web app names the command that failed.
- **One unsuitable tool** no longer makes a whole MCP server unusable. It is left out and named at the server.
- **When an MCP server refuses with an HTTP error**, what it says about it is shown.
- **Programs that use GoodVibes' own MCP server** can open a new session for every call, as often as they like, and send up to 32 MB in one call. Before, they were refused after 256 sessions and at 1 or 2 MB. A request that is too large for `goodvibes acp` or `goodvibes mcp serve` gets an answer with its number.
- **A new version of a plugin** begins once the one before has saved what it wants to keep. When the new one fails, the one that ran last goes on, also when other new versions came in between or you trusted the new one only after installing it, and its row says why. A plugin may store as much as the disk has room for; before, it was 64 KB for a value and 2 MB in all.
- **What a plugin gives back** arrives whole, up to its own 64 MB.
- **Questions of plugins** stay until you answer them, show in every app and close in all of them once one has the answer. A plugin's status lines and widgets show in every app too.
- **The page of a plugin** keeps its lines and columns in the terminal and on the command line. You can type and paste into it.
- **1Password**: The entries of a vault can be listed whatever its name, and a reference that needs an ID in place of a name says so. You have two minutes to unlock it; before, it was 15 seconds. While it is locked, only what needs one of its keys waits, and a reply that waits says so. The lists of models, providers, mailboxes and calendars show at once which keys it still has to give, a mailbox gets its mail as soon as the key is there, and a program such as Claude Code or Codex goes on by itself then. When it doesn't give one, you are told why, also for a program and for Home Assistant. Before, a reply said that no key had been entered.
- **Names of tools**: Every provider takes them. Before, OpenAI and Anthropic refused each request as soon as an MCP server was connected.
- **What OpenCode asks or answers while its connection is broken** shows as soon as it is back: questions, text, tools and the end of the reply. Before, such a question never showed and the reply waited for ever.
- **OpenCode** gets the MCP servers of GoodVibes, also an OpenCode server that you run yourself, on this computer or on another one. When they can't be brought there, the chat says why. The first message no longer goes out before OpenCode has their tools. A server that starts slowly comes along as soon as it is there, and a call takes as long as it needs.
- **Starting**: GoodVibes no longer waits for its MCP servers and plugins, however slow they are. They connect side by side, and a message you send meanwhile waits up to 15 seconds for the servers of its project. The chat says so.
- **Adding a server**: It is saved first and then started, for as long as its first start takes, for example when `npx` has to download it. Its row says "starting…", and its tools are there as soon as it is up. When you change a running server and it does not start with the change, the old one runs on.
- **Models that plugins add** stay in the list when you refresh it.
- **Renewing a sign-in** works for servers on private addresses, and a renewed one is kept when the change it was renewed for fails. Signing in and renewing wait for a slow server as long as something still comes. Before, they failed after 10 seconds.
- **A long call whose sign-in runs out** keeps its result: the sign-in is renewed meanwhile. A sign-in page that was open for too long ends at once, also after the computer slept. Outside programs get a proper answer when a server is removed during their call.
- **A very large answer** of a server is taken as long as there is memory for it. When there isn't, only that call ends, not the server and its other calls.
- **Changing a server** restarts only that server, after its running calls. Of two keys, the one you don't change stays. When you remove a server, the calls that run there come to their end first.
- **One wrong entry in a project's `.mcp.json`** no longer keeps out the other servers in it.
- **A plugin you stopped** can be loaded again on its own, in both apps and with `goodvibes plugin reload <id>`, and stays stopped until then. Before, only loading all plugins again brought it back.
- **Pages of plugins and MCP servers** are shown whatever their size, and so is what such a page reads from its server, a film for example. Before, a plugin's page was cut after 128 KB without a word, and one of an MCP server over 2 MB was refused.
- **What a plugin reads** comes whole: every name in a folder, the output of a command, the answer of a web service. Before, lists ended after 2,000 names, outputs after 512 KB and answers after 2 MB without a word. What has no room in the plugin's own memory gives an error that says so.
- **What a plugin runs, asks for, reads or writes** may take as long as it needs, and a time limit the plugin sets counts as it is. It ends when you stop the reply, the hook or the command that waits for it, or the plugin. Before, a program was ended after 10 seconds, or after 30 when the plugin asked for more. An event reaches all plugins that listen at the same time.
- **Plugins that do much at once**: Of a plugin's files, requests and programs, 32 of each are at work at a time and the others wait their turn, and so do its events when there are more than 64 in a second. Before, everything beyond that got an error or was lost.
- **Tables of plugins** show all of their rows, which come as you scroll, in both apps and at the command line. Before, a long one was cut off or refused.
- **Panels of plugins and pages of MCP servers** run their scripts in the web app and the desktop app. A plugin's page stays as it is while a reply is written, with what you typed into it, and is never shown under another page's name.
- **Pages of MCP tools** open from **Show the page** at the tool's call. They get what the tool was called with and what it answered, and take on size, colors and language of the app. The pages of all connected servers can also be opened without a chat. What a page wants the agent to know goes along with your next message, where you can read it first.
- **Catalogs of plugins and the plugins in them** load for as long as something still comes, and you can stop them, in the web app with **Stop** and at the command line with Ctrl+C. Before, a catalog ended after 30 seconds or at 4 MB, and a plugin from a server that had fallen silent was waited for without an end. What goes wrong is said in words. `goodvibes plugin bundles browse` shows the whole command that installs each plugin, and a signed catalog with more fields than GoodVibes knows can be installed from in the web app.
- **A plugin or pack that does not run** says why in a plain sentence, and so does a hook of a plugin whose command can't run. A module of GoodVibes that doesn't start is named in both apps with the reason, and its pages say so instead of looking empty.
- **Plugins with ordinary npm libraries** can be built and run. The one limit for a plugin's script is 64 MB. A test file beside the plugin no longer keeps it from being built, checked or signed.
- **Stop** works while a server starts, while its tools are read again, and for what its pages ask. A stopped server leaves none of the programs behind that it had started.
- **Keys of a server** no longer stand in the texts of its errors.
- **Two servers at one address** with the same client ID can be signed in to with different accounts.
- **Two plugins with a panel of the same name** each open their own.
- **Plugins load and stop on their own**, without waiting for another one that still saves. One that waits for GoodVibes on a busy computer is no longer ended after ten seconds, and one that writes very much into its log slows nothing down. A plugin that stays blocked says why.
- **Files beside a skill**, such as scripts, guides and pictures: the agent sees them, reads the texts and runs the scripts, also for skills that come with a plugin. It can read a long skill to its end; before, it could not get past the first part. The guides in the folder of a plugin's skill no longer show up as skills of their own.
- **Descriptions over several lines** of skills, templates and documents of plugins are read whole.
- **What an MCP server offers to read** can be listed and read by other agent programs too, all of it. GoodVibes' own agent can read the files and other resources that a tool of a server only links to, with the same rights and questions as that server's tools. Signing out at a server where you are not signed in leaves it as it is.
- **A key and the address it is for** are saved together, for MCP servers and their variables, single sign-on, the accounts of the programs, mail and calendars. When GoodVibes ended between the two, the new key could go to the former address after the next start.
- **Servers of the older kind (SSE)** show their progress, and long calls of them are not ended.
- **Uninstalling a plugin** at the command line deletes what it stored, and the running service knows about it at once.
- **When an update or the removal of a plugin is cut off**, the next start finishes it or brings the plugin back. Before, the plugin could be gone.
- **When a new version doesn't start or can't be used**, the version of the plugin, skill, hook or policy pack that ran last goes on, also after a restart. A plugin that goes on this way counts as running, and why the newer version didn't start stands beside it.
- **Plugins of any size** that the disk has room for can be installed, and what you typed on a plugin's page stays while GoodVibes or the plugin starts again.
- **MCP servers** connect at once again after GoodVibes was ended by force while it saved what a server offers.
- **Your own skills**: Links in their folder are followed, new ones are in every list as soon as their files are there, and the list names what is not used and why. Claude Code, Codex and the other programs hear of an added or changed skill also when the message that carried the change did not reach them. Only replies written as instructions are proposed as skills.
- **When a hook changes what a tool is called with**, the approval card and the chat describe the changed call. When the program that makes the call can't take the change, as with Codex and OpenCode, the call that really runs is judged and shown, and the chat says once that the hook can't change it.
- **Keys from 1Password**: Lists that wait for it say so and ask you to unlock it. When it doesn't give a key, mail, calendars, Home Assistant, chat channels, voice, Git hosts, Jira and Linear say which key it is and why.
- **Saving a key, a connection, an MCP server or an account** no longer holds up everything else while the disk is busy.
- **What the managed policy of a computer doesn't allow** is said in the same plain sentence everywhere.
- **A part of GoodVibes that you switch off or on** in one window or on another device shows so at once in all others, and opening its page no longer switches it on again. When something of a switched-off part is asked for, GoodVibes names the part.
- **A very long line in the log of a plugin** shows its beginning and how many more characters it had, instead of only a mark.
- **When a hook gives no answer**, the chat says why in plain words: it took too long, its address has an error, or what it sent can't be read. When a plugin or a hook pack refuses something without a reason, or its hook fails, GoodVibes names it.
- **The addresses of your MCP servers** stand in their list and in errors about them. Before, `[REDACTED]` could stand there.
- **Signing in to an MCP server** over plain `http://` says plainly where that works, also for computers in your own network. After the computer has slept, the sign-in begins anew instead of leading to a page that is already over.
- **Questions of a local MCP server** that several conversations with outside programs use are shown instead of being declined. A question goes when the server no longer waits for the answer, and holds up neither the reply nor other conversations. It stays until you answer it when Claude Code or another program gives up a different call to that server.
- **What a plugin's command answers** keeps its lines in the terminal app and on the command line, and the web app shows all of it, where it was cut after 280 letters. A command with nothing to show says that it is done. In the web app, the command gets what you type after it as it is, with its lines and spaces, and the terminal's color codes are left out of its answer.
- **Uninstalling a plugin with very many files** no longer holds up everything else.

#### Mail, calendar and knowledge

- **When your bank checks a payment**, GoodVibes tells you with the shop and the bank, in whichever chat you are. Confirm it in your banking app, or write the bank's code in the chat or in Telegram, and the agent enters it.
- **What you write in Telegram about a purchase** is always answered. A card number or security code isn't passed on, and you hear that; "stop" stops the payment, and "confirm" counts for the purchase that waits for you.
- **Shipping addresses and limits for shops** can be changed and deleted, in the web app and in the terminal app, which had neither. The address of a shop can be entered as the browser copies it, a shipping address needs no state or region, and a changed limit counts at once for a purchase that waits for you.
- **Purchases on pages that can't take the card** no longer ask you first. An order button that is hidden isn't pressed, an order isn't sent twice, and a shop's own "Payment successful" counts.
- **Changes in connected calendars**: A calendar that was deleted at its service, or is no longer shared with you, says so and what to do. The agent gets the notes you saved for a date.
- **Mails** are readable in every character set, with all their texts in order and pictures and files where they belong. HTML mails show where their links go. Outlook mails show the name of the sender. Mails without a subject stay apart.
- **All your mails**: Both apps show the first ones at once and the others as you scroll, with the true number, and the search looks through the whole text of every mail in the folder. New mail appears in the open list by itself. The agent can page and search the same way. Searching tens of thousands of mails, memories and notes, or reading a long mail, no longer holds everything else up.
- **Reading and answering in the web app**: A mail opens in the place of the list, and the answer is written directly under it. **Back** leads to the same row, and what you typed is kept until you send or discard it.
- **Replies** go to the addresses a mail names for answers and stay in the conversation.
- **Attachments** show with name and size. Before, the raw data could show instead. HEIC, AVIF and TIFF pictures show as pictures, TIFFs of every bit depth, and a kind that can't be read is named. A damaged one no longer fills the memory. When pictures can't be loaded, the mail says why, with a button to try again.
- **Large files in a mail you send** can be as large as your mail service takes them: about 25 MB with Gmail, up to 150 MB with Outlook, and what the server says with any other. Before, 10 MB were the end. One that is too large is named with its size before anything is sent. Everything else goes on while a large one is sent, stored or opened. When the connection is lost at the very end, you are told that the mail can have gone out and where to look, so that it isn't sent twice.
- **A mail you wait for** can be taken off the list again, and the terminal app has that list too. One that does not come in time says so instead of vanishing.
- **A mail with a very long or oddly written list of addresses** no longer holds up the service, and neither does one with thousands of odd characters or pictures.
- **On a slow line** mails are fetched, opened and sent for as long as something still comes, and one slow account no longer holds up the others.
- **Mails that came in while GoodVibes was off** or an account was not connected are all fetched, however many there are and however long it was. An older mail that comes in late joins its conversation. A mail from Gmail is no longer left out when only half of its header came or when it went to thousands of addresses.
- **When a mail server stops sending**, the mails read so far are kept, and what is missing is fetched later, for as long as it takes. A mail that is not complete says so.
- **A file opened from a mail in the terminal app** keeps what you change in it. What the web app keeps of an opened file goes with the mail or its account.
- **Drafts**: A draft can be kept without an address, its files go along, and one from Gmail is gone there too once you sent or deleted it. When Gmail doesn't delete it at once, you are told, and it doesn't come back with the next sync. Pressing **Send** twice sends a draft once.
- **After a start**, mailboxes and calendars are asked for what is new at once. Before, that took up to a minute.
- **Mail servers** at another port than the usual one, and those that want the name and the password one after the other, can be used too. When a server takes no connection, no sign-in or no mail, you are told why, with its own words.
- **A mail, draft, event or account that is gone meanwhile** is said to be gone, in a plain sentence instead of an ID.
- **When a mailbox or calendar can't be read**, the account says why, and a mistyped address says how to write it. When a calendar has come only in part, it says that events are still missing. Links that begin with `webcal://` can be added as a feed.
- **CalDAV events with large files in them** show in the calendar. Events of more than 8 MB were missing before, without a word. When an event can't be read, the calendar says how many and why. Google and Outlook calendars are read to the end, however many events they have.
- **When no answer comes** after you change an event in a connected calendar, GoodVibes says that the change may have been made, instead of calling it failed.
- **A mailbox or calendar that you connect again** goes on with what it had, instead of listing everything twice. What earlier versions listed twice is put together.
- **Schedules** run by your computer's clock when your profile names no time zone, and can be turned off and on. Each shows when it runs. A single run without a time zone is read by the same clock, and days that don't exist are refused. When that clock changes, no run is lost or comes twice. One that you turn on again goes on with its next time instead of starting at once, and a single run that was missed says so.
- **Calendars**: The web app shows every month, however far away, with the place and the notes of each event. Its weeks begin with the day they begin with in your country, instead of always with Sunday, and in a browser set to Persian the heading names the month that is shown. Events without a title are shown, times are read in the zone the calendar names, and deleted events stay deleted. Repeating events show on all of their dates, also by the hour, at several times of a day and by the week or the day of the year; one on the 31st is left out in shorter months. An event whose rule can't be worked out shows on its first date and says so. Connected calendars and feeds fetch what is new by themselves, and what changes shows in the open calendar at once.
- **Notes**: "C++", "C#" and "C" are kept apart, "100 coverage" finds "100% Coverage", aliases can be in any language, and long source links stay whole. Merging notes with the same title no longer holds up everything else, and can be stopped.
- **Memory and knowledge**: The lists show every entry, each by what it says instead of an ID, as the list of skills does too, and the names on the knowledge map no longer lie on each other. Two links between the same entries that say the same, such as "relates to" and `relates_to`, count as one, also those you have already. Searching goes on to the last one, and only entries that share a word with your search are found. A search goes by what an entry says now, on macOS as on Linux; before, an entry changed on macOS or with some versions could still be found by its old text. With 10,000 memories it takes about 5 ms instead of 30 to 70, and with 100,000 everything else goes on meanwhile. The agent reads long entries and mails to their end, and in both apps an entry of the knowledge opens with its whole text, its links, its other names and its changes. **Run Consolidation** compares all memories and says how many are still to come. Before, it looked at 40 of them and said it was done. An entry of any length is kept whole, wherever it comes from, and is found by every part of it; the agent gets the part that fits its question. Before, the end of a long one could be lost without a word. A memory you merged or deleted doesn't come back from another machine.
- **Your details** can be saved without a name. The field for the time zone offers all of them, and when schedules can't go by what stands there, such as "Berlin", the page says which one they go by. Text you have not saved stays when a note about you is added, and the page says that there are no notes only when there are none. The web calendar answers invitations with your address also when you never opened that page.
- **All notes about you count**, however many there are. The list under **Personal** goes on to the oldest one, where you can delete it, and the agent is told every note you chose to tell it. Before, only the newest 200 counted, with the ones it isn't told among them.
- **Home Assistant**: When the rooms can't be read, the agent hears the real reason instead of always being sent for another token. An action that takes long, such as a script with waits, no longer counts as failed while Home Assistant is still at it. What you ask through it and the answer arrive whole, and an answer may take as long as the agent works on it. Before, both were cut after 16,384 characters, and after a minute it counted as failed.
- **Dates and limits** follow your computer's time zone when your profile has none: days to an occasion, a card's daily limit and the month.
- **Shops that take the card in a frame**, of a payment service such as Stripe, Shopify or Adyen or of their own: the agent can fill it in and press the order button there, after comparing the total in both places. It also pays on the page or in the window of a known payment service that the shop led to, and with payment links. The question before the purchase says who gets the card, and names every service when the shop offers several. It can also pay with a button such as "Pay with PayPal". An order whose button wasn't pressed no longer counts as sent, and neither does a button that only leads on to the payment. It picks the month and year of the card's expiry however the shop writes them. When part of a page is still loading, it is told so.
- **A draft in two places**: When a draft is changed while it is sent, or saved in two windows, both texts stay. What you typed into a draft that is sent or deleted elsewhere becomes a new draft with its files, and you are told. Unsent mails are still there after the terminal app has ended.
- **Sent mails** show in the Sent folder of the mailbox too, also those sent over SMTP. When GoodVibes ends just after the server took a mail, its draft says that it may have gone out. A mail that did not go out says so at once, with the server's reason.
- **Mail addresses with letters like ö** work. When a mail server can't take one, or takes no password, that is what you read.
- **Waiting for a mail** lasts as long as you say. Before, it ended after 30 days. Sender and subject are found with and without accents.
- **Connected calendars**: Past events stay, and any other month is fetched when you open it. The whole notes of an Outlook event are shown instead of the first 255 characters, and descriptions made by Google read as text instead of HTML. An event you delete, or an invitation you answer, while its calendar is being read stays that way.
- **The history and bookmarks of your browsers**: The agent reads a history of any size, also while the browser is open, learns how many entries there are, and can go on to the older ones. Before, one over 128 MB was left out without a word. Firefox's new folder, Snap and Flatpak installations and the bookmarks of Safari are found too, and when something can't be read, the answer names the file and the reason. Knowledge notes from the history cover all pages instead of the newest 150 of each profile.
- **Your calendars as a file**: The saved file holds every event, also of months you never opened, with the rules of its time zones. A calendar that could not be read is named, and saving can be stopped.
- **Calendar feeds** follow their server to another address. An address that gives a web page instead of a calendar says so.
- **Bookmarks**: The agent finds all of them: it is told how many there are, gets the next ones, and sees their notes and tags. Links, titles, notes and tags can have any length, and a bookmark is found by the link you copied it from, also when that has tracking parts such as `utm_source`. In the Library, a long link no longer hides the title.
- **A gift for a date that was deleted meanwhile** is refused in plain words instead of with an ID.
- **Unused memories**: A memory counts as unused only when the answers show it, in every language. Marks that were made only by comparing words are taken back once.
- **Searching memories in the web app**: They are found while you type. **Find Similar**, or Enter, also finds similar ones, best match first.
- **Sending a very long mail** no longer holds everything else up, and the mail goes out faster. Before, nothing else got an answer for up to one and a half seconds.
- **A draft that a script saves to a mail account several times** is there once: each save replaces the earlier copy, and a draft you changed in another mail program stays.
- **Mails of any size**: Mails with more than 4 MB of text are kept, shown and searched to their end, and those with many hundred receivers or attachments, or forwarded within each other many times, show all of them. Syncing Gmail or Outlook no longer fails when the list of new mails is very large, and saving a draft works when the mail server first reports thousands of other changes. In the web app, a mail that went to very many people shows its text right below a small list of them that scrolls.
- **Calendars of any size**: Calendar files and feeds of any size can be read. Before, more than 32 MB or 100,000 events were refused, and files attached to events counted toward that. A month opens quickly also with tens of thousands of events, and importing, syncing, removing or saving such a calendar no longer holds up everything else. An event can have more than 200 guests or 500 single dates. More than four calendar files can be imported at the same time, also over a slow line.
- **Searching for "m²", "H₂O"** and other raised, lowered or circled digits finds them when you type them as plain ones.
- **Drafts on IMAP servers** reach the drafts folder also where it has another name, lies within the inbox or is not there yet. When the mailbox is out of reach, a draft that a script saves is kept, and the answer says why it is not in the mailbox.
- **A call with a file or text of many megabytes** no longer noticeably holds up everything else.
- **A CalDAV calendar or feed that can't be read** is named with the reason, by the calendar and by the agent, instead of missing without a word.
- **Invitations** are answered only with your own address. When none is known, GoodVibes asks for it instead of offering the address of another participant, and an open calendar uses an address you changed elsewhere.
- **Large calendars**: Removing their account, switching the calendar off and on, or saving one as a file holds everything else up far less.
- **Limits for a shop** such as example.com also count at www.example.com and at the addresses below it, unless a lower one is set there.
- **An order** is no longer stopped by other amounts on the page, such as "Free shipping on orders over $59.00", a crossed-out price or another product, when the total is the one you approved.
- **A longer answer to a sentence or script for Home Assistant** lets the same one run again without a card, and another one gets a card of its own.
- **Searching Jira** for words with `=` or `<` in them, such as "page = 1 is empty", finds issues instead of showing Jira's error. A title that is too long for Jira is answered with how long it may be.
- **Home Assistant actions that carry a command**, such as those of a remote control or a vacuum, can be run by the agent.
- **A text that is too long to be saved** is refused in plain words.
- **A schedule whose time comes while GoodVibes is stopping**, for example for an update, runs after the next start. Before, its history said that it had run although it had not, and a schedule for one time was lost.
- **A mailbox whose inbox was empty when you connected it** gets every mail that came in since, however many came at once, and a mail you wait for is noticed among them. Before, it got only the newest 20.
- **A mailbox or calendar that is removed or connected again while it is being used**: The message says so plainly instead of showing an internal ID.
- **A calendar feed that breaks off in the middle**: GoodVibes says that some of its events can be missing instead of showing the part as the whole.

#### Several machines, chats and the relay

- **A cut-off move of a chat** no longer keeps GoodVibes from starting, or holds it up, when what is left of it is deleted.
- **Tokens for chat services**: One the service refuses is tried once, and again as soon as you save another. Discord connects anew when it never says that the bot is signed in.
- **Triggers and schedules**: Triggers in the web app can wait for changes of watched files. A missed schedule for one time stands once in its history. A workflow started by an agent of a workflow step belongs to the same run.
- **Files from a chat**: Pictures, voice messages and other files you send over Telegram, WhatsApp, Slack, Discord or ntfy come into the session with their text, as if you had added them in the app. A voice message is written down when a speech service is set up. Before, they were lost without a word, with the text under them.
- **Telegram** messages are taken the moment they are written, also right after a start. Slack, Discord and ntfy get the time a slow line needs.
- **When nothing comes from a channel** because its service refuses it or can't be reached, both apps say why instead of only "not listening". One you start by hand is tried until its service can be reached, and both apps say "Connecting…" until then. A channel can be deleted in the terminal app too.
- **Going to another computer** is tried also when it was last heard of as asleep or off. When it can't be reached over its relay, or something else answers at its address, that is said in plain words.
- **A phone away from home** can be paired over the relay when its page was opened at home, and has every page of the web app there. Answers of any size come over the relay.
- **A chat moved here** by a device or a linked computer without full rights attaches only folders of projects that are open here.
- **Undelivered messages** that failed at every try can be left as they are.
- **Purchases on linked computers**: You are asked in your Telegram chat also when the computer that buys has no chat of its own, and your answer there counts for that purchase instead of going to the agent as a message.
- **Copied installations**: A copy made with `goodvibes backup import --mode clone` says in both apps that its schedules, watches and chat listeners run on both computers, and lets you stop them on this one or let both run. You can change that later.
- **Bringing a machine into your group**: Places, Machines in the web app makes a group and brings in another computer with one press when the app is connected with both. Otherwise the new machine shows one line to copy, a machine of the group answers it with the join key, and with that answer the new one joins. Each machine is shown with its name and how it is linked. The machines then find each other without an address being typed in, also after a restart, a sleep or a new address; it is enough that one of two can reach the other. Each of them takes work from the others from then on, until you turn that off for it. A machine you disconnect stays disconnected until you connect it again. Before, joining asked for keys that nothing showed. The terminal app has the same page, under **Your Machines** in the menu. With a machine that runs an earlier version, both say what has to be updated.
- **Leaving a group**: A machine that leaves, or that you remove, is gone from all the others at once. One that was off hears of it when it is back.
- **Agents on other machines** go only to machines that have the project, always into the right one, also without Git. They go on after a restart there, and keep working when you turn the link off. Their sessions show the task, your messages and the answer while it is written, and a message from you interrupts them as it does an agent on this machine. The hooks of both machines run before they begin. When a machine was lost and comes back, the agent that waited for its result still gets it. When the chosen machine isn't free, the agent runs here if you allowed that, and says why. When Git can't open the project on one of the two machines, you are told on which and why; before, it said that the other one didn't have the project. Any work on another machine takes as long as it needs, where it was given up after 20 seconds although it went on, and stopping it stops it there too. When it fails there, is stopped or can't be reached, its chat says so in plain words below what it wrote, with the name of the computer. Before, a line such as "[Remote worker error: …]" stood in its text.
- **Computers with the same name** can be told apart: the later ones get a number, such as "laptop 2". You can rename every machine of a group in both apps, and all of them show the new name.
- **Messages, tool calls and other calls to GoodVibes** are no longer refused by a fixed size, whether they come from the apps, over a relay, from an MCP or ACP program or from another machine. Only the free memory of the computer decides, and a refusal says so. A very large one no longer stops everything else while it is read or saved, and neither do pictures and files you send, a reply in which tools bring many pictures, or the first message after a start.
- **Conversations stored by OpenCode** are listed however many there are, and long ones are taken over.
- **Large settings** reach a linked computer in parts, and GoodVibes keeps answering while they come in. Before, they could end the link, and above 8 MB nothing arrived.
- **Chat channels**: A channel listens as soon as it is on and its tokens are saved, also after a new token, and says which token is missing. You can change the project of a channel at any time. In the terminal app, open a channel to choose its project, add your account, start or stop listening, send a message, and turn it on or off. A message that did not arrive says so and why, with the service's own words, and notices call a channel by the name you gave it. Matrix, Mattermost and IRC can be set up in the web app; the sign-in is checked before anything of it is saved, and IRC channels may have any name, such as `##linux`. An ID that can't be right for Discord, WhatsApp or Home Assistant is refused when you save the channel, with what belongs there. Before, it was saved and every message failed. When there is none for a message, or a hook turns it down, the chat says so. Two quick first messages stay in one session. What you wrote on ntfy while GoodVibes was off is answered when it starts, and Slack, Discord and ntfy are listened to again as soon as they can be reached.
- **When GoodVibes ends in the middle of a chat**, nothing is lost: A finished reply reaches the chat after the next start, once, and a message that had just arrived is answered then, also when GoodVibes was ended by force as the reply began.
- **Tokens for chat channels** are used as soon as they are saved. An ntfy token or an IRC password is used for all your ntfy topics or IRC channels, or only for one server when you enter that beside it.
- **Messages from Slack** reach the agent as they show there, with names, links and signs such as & and <, and what GoodVibes writes shows as it was written. Before, both came in Slack's own code. No message of GoodVibes calls everybody in a Slack or Discord channel. A message that arrived is no longer shown as failed when Slack's answer can't be read, and a channel that couldn't start listening for that reason is tried again by itself.
- **Matrix rooms of the newest version** can be used.
- **What GoodVibes sends to a chat channel** arrives whole, whatever its length, as several messages where one is not enough, and each of them once. When the answer of the service is lost, GoodVibes looks there whether the message has arrived. Where it can't look, it says that the message may have arrived. What did not arrive waits in the app with the reason, from the place on where it broke off. Before, long texts were cut or refused, and some messages came twice.
- **Telegram** listens again as soon as it takes the token, also in channels that version 4.4.0 turned off because Telegram had refused it. A message that waits for your approval is kept whole. Before, it was cut after 32,768 characters. A message that goes out while GoodVibes is ended by force or the connection breaks comes once.
- **Long texts from outside**, such as a message from a channel or an issue, are checked to their end before the agent gets them, and it gets all of them.
- **What a session has read** goes along to an agent on another machine. A workflow step there also gets the workflow's level and effort, and says what it has read itself.
- **Moving a chat to another computer** takes all of it along, whatever its size: its files, what the model was given, its branches and agents, and the history of its repositories. Most of it goes while you can still use the chat. You see how much has gone and can keep the chat here at any time. A move that is cut off goes on where it was. What can't go along is named in the chat on both computers. Before, files beyond 64 MB stayed behind without a word, and a larger repository was refused. The chat keeps its words as you wrote them, so the agent there can go on using names, paths and sign-ins from it. Before, your user name, home folder and email address were replaced on the way. A chat can also be taken in from a file of any size.
- **One answer**: A chat that several machines have set up is answered once, also when the machines can't reach each other or are linked only through a third one, and another machine takes over when one is off. That also holds while one of the machines still has version 4.4.0 or went back to it, and when a machine ends in the middle. It knows what was said in the chat so far, and when a reply waits for a machine that went off, the chat says so.
- **A machine that is busy, or whose link is down for a moment,** is waited for before an agent or a workflow step is given up, and the run says what it waits for. A machine with a version too old to answer is named at once.
- **Long results and long tasks** go to and from an agent on another machine whole, however long they are and however slow the line is, and go on after a lost connection where they stopped. Everything else goes on meanwhile.
- **A workflow step on a computer that is reached over an access token** goes on there when a proxy in between cuts long requests, when the connection is gone, or when GoodVibes restarts here, and its answer is fetched as soon as that computer can be reached. When you cancel the workflow meanwhile, the step stops there as soon as it can be reached.
- **A machine that was cut off, frozen or removed** no longer looks connected, and its agents neither stay paused for ever nor keep a place that others need.
- **A reply for a channel you turned off meanwhile** is kept, and you can send it once the channel is on again.
- **Watchers and CI repairs** run once, whichever machine notices.
- **Purchases** are asked about in the chat they were asked for in, and not again after a restart unless something changed. One you approved stays approved when GoodVibes ends while the card is filled in. When it ends right after an order was sent, the agent looks in the shop before it buys the same again: an order the shop has is recorded as bought, one it doesn't have no longer counts toward the card's limit. The terminal app lists the purchases too, under **Purchases** in the menu, both apps list all of them, and you can say yourself whether an open order was placed.
- **Slow connections and programs**: An app that takes its time, or stands still for a while, no longer fills the memory of the service, is not let go for being slow, and gets everything it has missed. On a slow line, a list or another short answer comes after about two seconds also while a long reply is on its way, and the end of a long reply comes right behind the rest of it. The web app gets the text of a reply once. Before, all of it came a second time at the end, and a slow line was busy with that for another 20 seconds after a long one. A long conversation or a file that is fetched over a slow line comes whole, where it could break off shortly before its end.
- **Relay**: A connection is no longer cut off for being slow, however slow it is, and doesn't hold up others. Before, a long chat never loaded on one, because it was ended about every 25 seconds. A paired browser stays paired after a reload. The last answer arrives also when the connection ends right after it, so you see why something was refused.
- **Your own programs on GoodVibes' OpenAI-compatible API and A2A**: The model gets the whole conversation a program sends, with its pictures, files and tool calls, at any length. A program that reads slowly gets the whole reply, a reply that failed says why the way OpenAI's API does, and as many calls a minute as you like are answered. Runs that wait are not forgotten, however many there are. Before, a slow reader was cut off without an error, a file was dropped without a word, more than 1 MB was refused, and 60 calls a minute were the end.
- **What such a program asks for in `/v1/chat/completions`** is done: The reply ends before its `stop` texts and after `max_tokens` or `max_completion_tokens`, with `length` as the `finish_reason` when it could have gone on. `temperature`, `top_p`, `seed`, `presence_penalty`, `frequency_penalty` and `reasoning_effort` go to the models that take them, `n` gives that many answers, and `response_format` is kept to, also with a JSON schema. The limits and the format are kept to as well when the chat was switched to Codex, Claude Code or another program before the request had its turn. All of these were ignored before.
- **Names of computers**: Those you gave are kept. Computers that a browser is paired with can be renamed there, those with the same name are told apart, and all lists of computers are in the order of their names.
- **Computers you reach with an access token** get workflow steps for as long as they can be reached, not only in the first minute after you entered them. The token of a paired device with full rights works too, also after GoodVibes was restarted there. The forms say which token lasts, and a step that waits there for your answer says so here.
- **The list of hosts in the terminal app** follows when a computer is linked, joins the group or leaves it, and calls a computer online only while it is connected.
- **An SSH host or an address of your own that you were about to remove**: The question goes away when the entry does, and doesn't come back when it is added again.
- **Keys, sign-ins and connections that you enter while you work with `--ssh`** are saved in the GoodVibes of this computer and are still there afterwards.
- **Long errors in a chat channel** say when they are shortened.
- **Slack**: GoodVibes connects again when Slack opens the connection but never begins to bring messages, and says so. A forwarded message reaches the agent also when you write something with it.
- **Telegram**: Messages that wait for your decision name the account plainly, and an account you add with "tg:" in front of its ID can write.
- **The address of a channel that can't be read**, such as one without `https://`, is answered with a plain sentence that shows how to write it.
- **Clicks over a slow relay** are answered quickly also while a long chat is loading.
- **An action whose answer was lost** while the connection was broken is shown as done. Before, the app could say that GoodVibes can't be reached.
- **A long reply from another computer** goes to the terminal app only once, so on a slow line what comes after it no longer waits for it to be sent again.
- **Schedules in a group of computers**: One that was due when GoodVibes stopped runs after the next start also when it had not yet been handed to the computer that leads the group.
- **What can't be read**, such as the token of a linked computer, the paired devices, the machines or the prices of the models, is named as such with the reason. Before, it looked as if there were none.
- **Previews over a relay** show the page a dev server leads on to, such as `/login`, also when the server calls itself `0.0.0.0` or `[::]`, and say where a page leads when that can't be shown.
- **A webhook that can't be reached** is named with its whole server, such as `hooks.zapier.com`.

#### Terminal app

- **Questions of other programs** are shown whole in the plain chats (`--inline`, `--accessible`), with their line breaks. When you come back to a half-answered one, the open question is shown. When the last answer doesn't arrive, the ones before it are kept, and what you typed is back in the line. Of several that wait, the one you answer stands right above the prompt.
- **Plain chats show what comes from elsewhere**: what you write to the same chat in another window or on your phone, and what is added after a reply.
- **What this chat has read from outside** shows the day and the time in a narrow terminal too.
- **Commands you type with `!`** run until they end, show their output as it comes, and stop with Esc together with everything they started. The agent gets the outputs of all of them with your next message, long ones as it gets those of its own commands. Before, a command was ended after a minute, and long output and all but the last five were lost without a word.
- **With `--accessible` and in plain-text terminals** a line can be as long as you like. Before, the end of one with more than 4,095 characters was gone without a word. A line you are typing is shown again below a message, an answer or a question that comes in meanwhile, and `Ctrl+Z` and `fg` work there too when GoodVibes was started from a script.
- **Long paths and addresses** can be read whole in every window. Before, the end was cut off.
- **Check marks** stand only before what was done; what failed has a cross.
- **Under a failed reply** stands what you can do about it, to click or to select: try again, choose another model, sign in, or open the settings. The reason is the provider's sentence instead of its raw answer.
- **`goodvibes pair`** prints a code that fits into the terminal and that every phone can read. The code leads to an address the phone can open, from Cloudflare, Tailscale, your own web server or your own network, and so do the pairing card and the links to a chat in the web app and **Remote Access** in the terminal app. That only this computer can open it is said only when it is so.
- **A question with yes or no** takes only those as its answer. Anything else you type goes to the chat as a message, and the question stays. Before, a message typed there counted as No and was gone.
- **A busy disk** no longer holds up the window while you type or press Enter, and two windows with the same chat keep what was written in each.
- **Keys typed while it starts** are kept, also a long paste with accents or emoji, and keys are answered at once while many agents begin.
- **Contracts**: The attempts of a contract stand under it. Open one to see why it was refused and what it cost, compare two of them, and take the result of one. When a change to a contract can't be saved, the form says why and keeps what you typed. Its page stays fast when there are many attempts or when they changed thousands of lines.
- **Marking a large file as reviewed** while it loads no longer leaves it without lines.
- **Pastes of any size** arrive whole, and as many of them as you like. Before, text beyond 2 million characters was cut off without a word. In a terminal that doesn't mark pastes, several lines stay together as one paste. Deleting a word, cutting and moving the cursor treat a pasted text as one thing.
- **Copying inside tmux** reaches your clipboard, also over SSH and on a computer without a program for it.
- **Copying**: Of two things you copy one after the other, the last one is on the clipboard, also when the first is very long. The sign-in screens say so when a code or a link could not be copied.
- **`:wq`** also closes the app on another computer when the folder there has no Git.
- **Very long texts**: A message, a reply, code or a tool's output of many megabytes no longer freezes the window, and you can scroll through all of it, also while it is still being written. Whoever has scrolled up sees the same text after the window got another width. Copying a very long part goes on beside everything else.
- **Drafts and earlier messages** are kept whole at any length, for every chat, also when several windows are open or one is ended by force. Copying takes the whole text along.
- **Keys of several lines**, such as private keys, can be pasted wherever the terminal and the command line ask for a secret.
- **Plain terminals**: A paste of several lines is one message, a half-typed line is not sent when the terminal closes, and answers keep their spaces and may begin with a slash.
- **Home and End** go to the first and last entry of every list, and a long entry can be opened and read whole.
- **A list or a setting that could not be loaded** says so and why, instead of looking empty or switched off. The settings of the web app do the same. While GoodVibes can't be reached, every list in both apps says so in the same words, and it loads by itself once it can.
- **Ctrl+R** searches everything the history keeps. Before, it looked through the newest 100.
- **Long pastes** in the input history no longer hold up the terminal app when you press Enter, open it or go on writing after one. When the disk runs full, no part of a long prompt gets lost without a word.
- **Copying and pasting on macOS** keeps letters such as ü and 日 in a terminal without language settings, too.
- **The list of shortcuts** shows the names of all keys whole, at every width.
- **The decision model** can be set there: address, model, format, key and fallbacks, with a test.
- **What you are writing** is kept while you write it, with its pictures and pasted texts. It is still there after the terminal app was ended by force, and so are messages that were waiting for their turn.
- **Other computers (Hosts)**: You pair this computer with another one right in the list, with the code or the link that `goodvibes pair` shows there. What it signs in with is kept encrypted and goes to that address only. `goodvibes` opens on the host you made the default, in the same folder when the host has it. While the host can't be reached, the app opens on this computer, says why, and moves over once it answers, unless you have begun something here. `--resume` looks for a chat on the default host and on this computer. Before, the choice did nothing, and a saved host could not be signed in to. A saved host can be changed in the list, and when its address changes, the way it is reached follows.
- **After a crash** the terminal is put back as it was, and you can use it at once. Before, it could take no key for half a minute while the crash file was written.
- **Files the terminal app can't read**, such as your saved hosts, bookmarks or earlier messages, are named and kept. Before, they looked empty, and the next thing you saved replaced them. A mistake in `keybindings.json` is named too.
- **Trusting a plugin** works there, and a name that no plugin has is refused.
- **Code in an installed GoodVibes** has its full colors, also comments and texts over several lines.
- **`goodvibes relay serve`** starts the relay in an installed GoodVibes.
- **`goodvibes run --max-turns`** takes any number. Before, it refused more than 500.
- **Small terminals**: In windows of 80 or 60 columns, messages, questions and reasons are shown whole, long names and paths can be read, and every tab, filter and key hint can be reached. The levels of autonomy are explained in full there too. Before, texts ended in the middle, and tabs without room were missing.
- **Fields**: The arrow keys, Home, End and Delete work in every field of one line. A paste goes in at the cursor, and a long text shows the part around it.
- **Holding a key**: Holding Enter switches, sends or removes something once. Before, it did so several times.
- **Clicking** on an action of a window works the first time, and a second click right after it doesn't answer the question it has just brought up. In the accounts of other programs, the chosen row stays chosen when the list changes elsewhere; before, Space could switch another program on or off.
- **Opening and saving files**: The files of your own messages and those a tool gives stand in the chat, and you open or save them there. Opened full tables no longer stay in the temporary folder.
- **Agents**: Open, pause, resume and stop them in the window **Fleet**, tell them something, and start a new one.
- **Running agents of other programs**: The desktop apps of Claude, Codex and OpenCode, and programs in a project of the same name, are no longer listed as agents. A program installed with npm stands once instead of twice, and one that runs from a folder with a space in its path is listed. On Linux, both apps list Claude Code, Codex, OpenCode and Muse by themselves when they run in another terminal, and take them off the list when they end.
- **Waiting messages** have a window of their own, where you read, change and remove them. They no longer stand in the chat as if they were sent.
- **What a restart cut off or what was not delivered** is listed there too, and what failed at every try can be left as it is.
- **Moving and saving a chat** works from there as in the web app.
- **Code in replies** is recognized however it is written: with four backticks, with `~~~`, behind the number of a list or in a quote. Code copied from a list loses its indentation. `#` and `//` are colored as comments only where they begin one.
- **Diagrams** show every arrow, text and line they have. One that can't be drawn whole is shown as its source.
- **Terminals without colors**: The chosen row, the open tab and marked text can be seen.
- **Output cut in the middle of a control sequence** no longer hides the text after it, and progress lines show what they ended as.
- **`/retry` and Try again** send the message in one step, so it can't get lost in between. `/undo` and `/retry` work on a device that may only use the chats too; its files stay as they are, and that is said.
- **`--continue`** and going to another computer never open an archived chat. When no chat can be opened there, you stay where you are and are told why.
- **Comments on a change** are added to the message you are writing. Before, they replaced it.
- **Ctrl+C on the command line** also stops the work in GoodVibes that the command was waiting for, where it can be stopped, and otherwise says that the work goes on.
- **Closing with Ctrl+C pressed twice** no longer cuts off what is being copied or saved, and no longer leaves the settings and the level given for one run in place, or the temporary home and unsent text of `--standalone` on the disk. When a slow program is still taking what you copied, a line says so, and Ctrl+C stops only that.
- **The main screen** names the keys you have set.
- **Models** are found by their whole ID and by words with spaces, such as "gpt 5", in the web app too.
- **`goodvibes ps --watch`** says when the connection is lost and shows the list again when it is back.
- **Programs that use GoodVibes as their model**: The calls of their own tools reach the model together with the answers. Before, the answers stood there without what had been asked. A program that insists on a call of one of its tools is told that GoodVibes works with its own.
- **A plugin's provider without a key** no longer makes the whole list of providers fail.
- **`goodvibes acp`**: An editor stays connected over a restart or an update. Its message goes out once GoodVibes is back, and the reply goes on.
- **`--output stream-json`, `providers use`, `config set` and `support-bundle export`** answer in JSON everywhere they are asked to.
- **`goodvibes doctor`** finds programs outside the folders of `PATH`.
- **A question in a plain chat** that is still open is shown again after another one was answered. Its choices stand on lines of their own instead of beside the prompt.
- **Low and narrow terminals**: Every window shows its chosen row, and the heading of its group stays in sight while you scroll. Headings say where you are, and a long message below the chat is shown whole and stays as long as reading it takes.
- **What a tool does** is said in words, such as "Ran Python" or "Ran SQL", instead of an inner name.
- **A step that you copy or save while its output still loads** is finished before the app closes, or the app says why it can't be. When the output can't be loaded, the clipboard stays as it was.
- **A window with `--standalone` or `--ssh` that was ended by force**: The next start clears its unsent text and its temporary folder.
- **Dates and times** in the terminal app and on the command line are written the way your computer is set to (`LC_ALL`, `LC_TIME` or `LANG`).
- **Ctrl+C in `goodvibes run`** and other commands that stop their work first also ends the loop or script of the shell around them.
- **The Option key of a Mac** is named as such in the terminal app too.
- **Accounts of other programs**: When you open another page while a reset, a sign-out or turning a program off is still being carried out, that page stays open. Before, you were taken away from it.
- **A level you type in one chat** no longer shows in another one that you open while it is being saved.
- **After going back to a checkpoint**, what is said about the files stays on the screen instead of being written over.
- **The list of plugins** keeps the selected plugin when another one is installed or removed, so the next key no longer acts on its neighbour.
- **A question that was answered in another window or on a phone**: With `--inline` and `--accessible`, the chat says so, and an answer you are still typing no longer goes to the agent as a message.
- **Saving one of the settings for sending measurements** no longer puts back the others when they were changed in another window meanwhile.
- **A step of a chat that you click** stays where it is, so a second click opens it, also in a chat that is scrolled up.
- **The summary of a branch** (`/tree summarize`) has a line for each message.
- **The key that stops running work** is named only while it does so, not while a window or the search is open over the chat or you type a secret.
- **`--inline` and `--accessible`**: A password you are typing stays hidden and doesn't go to the agent when its question is answered somewhere else meanwhile. What you have typed of an answer stays in sight when other tools begin or end, or a message comes from another window. After Ctrl+Z and `fg`, what the shell has shown in between stays in place.
- **The usage of another computer** and its prices show when it comes back while the window is open, and "read again" asks that computer too.
- **A slash command with a very long line of dashes** no longer stops the app.
- **The completions for the fish shell** also offer `goodvibes mcp reconnect` and `goodvibes plugin build`.

#### Phone and web app

- **Screen readers** hear that a reply has begun, then the finished reply once, and errors. Before, they read the whole reply again with every new word. Opening another chat no longer reads all of its messages aloud. They read the row the arrow keys get to in the search and in the lists behind `/` and `@`, have a name for every field, and say which chat, contract, model, page or tab is the chosen one. Before, only its color showed it.
- **Searching in a long chat** goes to the first match and stays there when the next message comes in, and no longer slows the app down while a reply is written.
- **The first chat** is there sooner over a slow line: it comes in 48 files instead of 114, and what reads Word, Excel and PowerPoint files is loaded only when you open one.
- **Sending a message from further up in a chat** goes to the end, so that you see it and its answer.
- **Keyboard shortcuts**: On a Mac, iPhone or iPad the apps name Cmd and Option. Option+N makes a new chat, also on Dvorak and similar keyboards, and types its sign, such as ~ or ñ, in a text field. The shortcuts, and the letters that answer a question, work on Russian, Greek, Arabic, Hebrew and other keyboards too. A key held down counts once: Alt+N makes one chat, Ctrl+Shift+N in the desktop app opens one window, and the panels no longer flicker.
- **After New Chat** you can type at once: What you type while the chat is being made arrives in its message box.
- **GoodVibes Neon**: Switching it off brings back the look you had before. It always gave Dark.
- **Opening GoodVibes on your Tailscale devices** works at every address of this computer in your Tailscale network that leads to it, also at one you opened with `tailscale serve` in a terminal. Before, the page opened there but stayed empty. GoodVibes no longer takes the usual address from another page of yours. On a Mac, the app from the App Store is enough.
- **Permission settings**: Long rules, commands and addresses no longer push their buttons out of the window, and what a chat has read from outside shows its day.
- **The desktop app on Linux** shows each event at once also when it has no WebSocket. Before, one could wait for the next.
- **Buttons of a reply**: **Send Now**, **Stop** and **Send** are whole on every phone width. Tables in replies have lines.
- **Forms, lists and the bar at the top** fit the width of a phone, and what a field is for can be read whole there. Under **Work**, long titles are shown whole and thousands of chats no longer slow the page down.
- **Places** is made anew: machines, paired devices, passkeys, remote access, chat channels, MCP servers, saved keys and speech each have a page of their own, in plain words. On a phone, the calendar and the purchases stand above their forms.
- **The choice of a model** can be scrolled with the mouse wheel again.
- **Templates** can be changed in both apps, and one that would replace another of the same name does so only after you confirm. All of them are listed, where it was the last 200, and one for a single project names it. A template that takes in others is sent whole, however many they are, and you are asked for everything it needs filled in. You can save any number of them, of any length. Before, the 2,001st was refused, and so was one of more than 262,144 characters. Names to fill in may be in any language and of several words, such as `{{größe}}` or `{{first name}}`, and an amount such as $500 stays in the message.
- **The library** says when memories, entries, templates or the knowledge map could not be loaded, and why, and an entry opens from the map.
- **Long lists** go on to their end and say how many entries there are: workflow runs, messages that did not arrive, messages of unknown senders, purchases of a card, changes of a skill, memories to decide on, checkpoints, SSH hosts, machines, linked computers and phone activity. You can link any number of computers and share any number of links. The knowledge map adds more entries around those it shows. With thousands of mails, memories or chats loaded, a new one no longer makes the page stand still.
- **Check-ins**: The web app shows how many there are and reaches all of them, back to the first; before, it showed the last 50 and didn't say there were more. A note or a mood can be as long as you like. They are in the terminal app too, in the menu and under **Settings**, **Workspace**: write one, read the earlier ones and delete them.
- **Esc in the message box** stops the reply, also while it waits for your approval. An open list of commands or files closes first, also when a space stands before the slash.
- **Renaming a chat**: The new name is saved when you press elsewhere, and Esc throws it away. Before, pressing elsewhere threw it away. When it can't be saved, it stays in its field so that you can try again.
- **Touch screens**: Only the open chat shows its buttons, and a tap on another chat opens it. On a laptop with a touch screen, the buttons below a message are always visible. Before, a tap on their empty-looking place could ask the model again.
- **The list of chats** ends at the lower edge of the window, however many chats it has, and the buttons of each chat can be reached with the keyboard.
- **Previews from another device**: Previews of dev servers work from another computer or a phone as they do at home, with scripts, storage, sign-ins, forms, streams, WebSockets and live updates: in the same network, over Tailscale, through Cloudflare and over the relay. Over Tailscale and Cloudflare each one gets an https address of its own. A paired browser gets three addresses ahead, so that previews open away from home too. In the desktop app they come over its own connection, with no port to open on the other computer; before, it looked for the dev server on this computer or showed only the HTML. A preview can reach neither GoodVibes nor the storage of another preview, and never gets the cookies of GoodVibes. GoodVibes finds out by itself whether a dev server is on this computer, also behind a tunnel, and names the port that has to be let through.
- **A sign-in over the https address** of Tailscale or Cloudflare is kept by the browser for https alone. Before, that needed the setting for a proxy.
- **HTTPS for your phone**: GoodVibes names the ways it has, Tailscale, Cloudflare and the relay, with their places in the app. Before, it told you to enter a certificate in settings that don't exist.
- **The computer stays awake** while tasks run, however many there are.
- **Rooms**: A message can be of any length. Every agent you mention gets it once, and one that can't take it is named with the reason. Before, sending it again wrote it twice. A new room belongs to the project of the open chat and says in which project its agents work. Before, it was the project that had changed last. Without a project, adding an agent says that one has to be added first.
- **Previews of a dev server** have pages of any size and wait as long as the server needs to build them. What has arrived shows at once, over the relay too, with how much it is. A page that never ends is held at the dev server until you want more of it. Before, a preview ended after 15 seconds or 16 MB.
- **While the service is away**, a page you open says so and loads by itself once it is back.
- **Starting**: The web app loads less before it shows, and says what the service is doing while that gets ready. The desktop app hears the local service from its first moment. When a part of the page could not be loaded, such as the one for the camera or for colors in code, it is loaded as soon as the service answers. Before, it was missing until you loaded the page anew. The desktop app offers to start the service when it doesn't run and to restart it when it does, not both beside each other.
- **Other computers in the desktop app**: A host in its list takes a pairing code, is signed in to with a key of its own that is kept encrypted, and can be reached over a relay. New windows open on the default host as soon as it answers, as in the terminal app. Choosing a host moves the window in front and no other one, and the title, the menu and the list name the computer a window is really on. You can remove a host, which ends the pairing. Before, the window stayed on this computer while its title named another.
- **Opening the web app** no longer holds up replies that are being written on a computer with many processes.
- **Saving files in the desktop app**: They go to your downloads folder under a name that is still free there, and the app says where they are. On macOS, **Download** did nothing before. There, a file that came with a mail also carries the mark that makes the system ask before it runs a program, in the terminal app too.
- **Away from home**, the passkey is asked for only when you press something. What loads by itself says what it needs, with a button. A file you send and a dictation ask for it once, not for each of their pieces. The files of a mail need it once for each mail you open, however large they are. When something goes to a computer other than the open one, the question names it; before, it was refused without one. A page of an MCP tool can't bring up the question for it: you first read what the page wants.
- **Proposed skills** can be seen, taken and turned down from a paired phone. They and the board load by themselves, with whole texts and every card.
- **Diagnostics** load by themselves and say in words and tables what the service measures: how long replies and tools take, how well the decision model decides, how the last starts and updates went, what was not delivered, and what keeps the computer awake. What can't be read says why and offers to try again.
- **The settings** say in plain words what each switch and field is for, with a label above every field, in the same words as the terminal app.
- **The first page** of the web app comes in fewer and smaller files, so it opens sooner on a slow line.
- **An entry that was refused** after you had typed something else into its form stands above the form with the reason, and you can copy it. A password, key or card number is only named there, to be typed again.
- **Notices** stand beside the open side panel and off the buttons of the message box, approvals, dialogs and phones, and can be reached while a dialog is open. The newest one shows when several come at once, and a long one stays as long as it takes to read.
- **The panel beside a chat** loads by itself and is written in plain words: what the chat waits for, which messages the model no longer gets, its branches and folders, moving it to another computer, its links and rooms. A new link can be copied from there, and every message of a room can be read. A message you took away from the model can be given back to it.
- **Paired devices**: The list shows all of them, and every app learns at once when one is paired, renamed or removed. Before, it ended at the newest 200, and older ones got no notifications. When another computer has removed this device while the app was closed, the app says so when it opens. What you typed in the chats there is kept.
- **Signing out** ends the sign-in at the service too, in every tab. When the service can't be reached at that moment, it is told as soon as it can be.
- **Single sign-on** that fails leads to a page that says why and back to GoodVibes, instead of to raw data. A provider on the same computer can be set up without https. Email addresses, domains and projects have no fixed number any more, and the list of blocked accounts goes on past 200.
- **The buttons under a failed reply** open the settings right at the provider, connection or program it is about. When a model has no key yet, the chat says for which provider, and a button leads to where you enter it.
- **On a phone or tablet**, Enter on the touch keyboard begins a new line in the message box, and the button sends. Before, it sent, so a message of several lines couldn't be written.
- **On a phone**, what a link, a notification, **Back** or a button in the side panel opens no longer stands behind that panel. The field for a message in a room grows with what you write. The list of keyboard shortcuts scrolls on a small screen.
- **Links to a chat** close the settings when these are open, and open wherever you made them: in the desktop app, over the relay or under an address of your own. Where one opens only on this computer, the panel says so and what helps.
- **Moving a chat with its files** works from a page that is open without https too.
- **An address with a path**, such as `https://example.com/goodvibes/`, works for the web app, with the slash at its end and without it, and for single sign-on too. `tailscale serve` with a path names the address to open. A link to a shared chat that ends in `/share/…` no longer shows an empty page.
- **Bitbucket and Azure DevOps**: Their pull requests and issues load page by page, like those of the other hosts. Azure DevOps projects and repositories can have umlauts, other scripts, brackets or signs in their names, and work items any state. When its token has expired, both apps say so and offer the fields for a new one.
- **Keyboard**: When a button goes away while you are on it, such as **Stop** or an answer you gave, you go on from what stands in its place instead of from the top of the page.
- **One press answers one question**, in both apps. A key held down, a second Enter or a double click no longer allows, buys, sends or deletes the next thing that comes up, and in the web app a button pressed twice does its thing once. In a list of the terminal app, a key or a click counts only for the row that stood there when you pressed, also when the list has just changed. In the web app, a click or a tap does nothing when another button has just taken the place of the one you meant, and a line says so. Text you were writing when a question came up is not sent as its answer.
- **Searching chats** ignores accents and capitals, and "strasse" finds "Straße", "lodz" finds "Łódź". The same goes for mails, memories and the knowledge.
- **What you type or choose on one tab** of a page, of the settings or of the side panel stays while you look at another one, also in the form of a plugin. The page of an MCP server stays open with it.
- **Forms** are sent once, however often you press, and keep what you go on typing while an entry is still being saved.
- **The microphone**: When it can't be used, you are told the real reason, for example that another program has it. Recordings of every browser work with every speech service, and the last words are kept when you close the page on a slow line.
- **The terminal app** says in plain words what its settings, lists, menus and commands do, and what went wrong when something could not be done.
- **A request for a secret** shows only in the chat that asks, and what you typed is kept when the service does not take it.
- **Pasted keys and answers** arrive as they are: A private key keeps its lines in every field for a secret, and an answer to the agent can have several lines.
- **The terminal in the web app** takes a paste of any length, and Ctrl+C stops one that is still on its way. You can open as many terminals as you like. Before, 16 were the end, and signing in to a program needed one of them.
- **When the agent asks your phone** for its location, a picture or what you copied, and that needs your passkey, the phone shows what would be sent, with **Send** and **Don't send**. Before, the question for the passkey came up by itself.
- **What changes elsewhere shows at once**: Workflows, triggers, watched files, hooks, the library, check-ins, cards, your profile, SSH hosts, linked computers, saved keys, access keys and MCP servers follow in the open page when the agent, another device or the command line changes them. So does the open list of the terminal app. An open form keeps what you typed, and a key that was ended elsewhere is no longer offered to be copied.
- **Watched files**: A watch takes folders with any number of files and notices every change in them. What can't be watched, for example because the system has no more room for it, is named with the reason. Before, changes beyond a few thousand files were missed.
- **Triggers** see the whole of an event, however large it is. Before, one of more than 512,000 characters was not looked at. What stands in quotes in a trigger's command stays one piece, as in a terminal. Any number of outputs can be watched at the same time. Before, it was 64.
- **Devices with limited rights** don't see home folders, user names and your profile in a reply while it is written either, also at the end of a sentence, as in exports and logs, and the words before a tool's call stay above it. Your own devices with full rights and your own programs now get every reply as it is.
- **Terminals** get the size of their window, also above 400 columns, above 200 rows and in very small windows. A program that fills the terminal follows when that changes; a few, such as htop and nano, follow only its height and keep the width they were started with. A terminal that is open in two windows has the size of the one in which you use it.
- **Tailscale**: The page lists everything on this computer that is open to your Tailscale devices, where it leads and whether the whole internet can open it, and closes each address by itself. It follows what you open and close in a terminal. What another program changes there at that moment stays. Before, closing GoodVibes' own address ended all others too. The agent sees all devices of your network, and can search them.
- **The automation page** shows its schedules, workflows, triggers and runs by itself, says when something could not be loaded, and keeps the lists while they are read again.
- **Previews of Vite and other dev servers** whose scripts need an address of their own show their pages, with their storage and live updates. Dev servers that listen only on `::1` are found, and an address of this computer that is really a tunnel to another one is no longer taken for this computer. In the desktop app, the previewed page is told nothing about your computers, and links and the tray never open in its window.
- **Notifications** reach phones and browsers also after a hold-up, for as long as what they tell about is still so, and Apple devices at all. What is refused for good stands under **Diagnostics**, where it can be sent again. All open windows show one notification together. It opens in the window with its chat and offers **Look at It**. A device can have any number of addresses for them, and a new address from the browser takes the place of the former one.
- **The desktop app's own notifications** carry its name and lead to the approval when pressed.
- **The desktop app on macOS** can be opened. Before, macOS called it damaged. The docs say how it is opened the first time. macOS asks for the microphone with a reason, and dictation there no longer ends at a pause.
- **Menu and window of the desktop app**: **Quit** works on Linux, with `Ctrl+Q`, and the menu on macOS has Hide, Minimize and Close. A window keeps its size and its zoom and no longer grows at each start on Linux.
- **Starting the desktop app** also works while the one before is still ending, and after a page stopped in the middle of saving a file. An address in `GOODVIBES_DAEMON_URL` that can't be used is told at once. A list of computers that can't be read is kept, and the entries that can't be used are named.
- **Programs for speech** are found in the desktop app also when they are installed outside the folders of the system.
- **A picture of the screen** can have any size and come from any monitor, and when it fails you are told why.
- **Web links** open whatever signs are in them. When nothing on this computer opens one, the address is shown.
- **While the page opens** and GoodVibes doesn't answer yet, it says so and opens by itself as soon as it can.
- **Fields on small phones** show the whole of what they are for, and the menu scrolls on a low screen. The message box can still be reached while an approval waits.
- **A dialog** stays open when marking text ends beside it, text dragged into the message box is taken, and the list of `Ctrl+K` follows the arrow keys while the pointer rests on it.
- **The panel beside a chat**: **Changed Files** and the terminals are up to date in every window, and what you marked as reviewed stays marked. A comment on a change takes along the whole part it is about.
- **The passkey** is asked for once for each change of a date, a gift, a plan, the calendar, the payments or your details, and not for opening a page.
- **Pages of plugins, hooks and calendars** no longer show an error for a part of GoodVibes that is switched off. The calendar offers to switch it on, also when that was done in another window.
- **Share links**: The form says how long a link can work and how often it can be opened. One that is opened while GoodVibes can't be reached opens its chat by itself as soon as it can, also after the page was loaded again; before, the link was lost. It no longer counts as used up when the answer to it got lost on a bad connection, and loading the page again while it asks for the passcode asks for it again.
- **When there is no connection to GoodVibes**, the web and desktop apps say why in plain words, instead of texts such as "SSE connection failed (403)". A page opened at an address that GoodVibes doesn't answer says what to do instead of "Disallowed Origin", and so does a pairing code that is too short or comes while pairing is off. A page that was opened while GoodVibes was away or answered with an error connects by itself as soon as it can.
- **Your own web server in front of GoodVibes**: The addresses at which it passes GoodVibes on are added and removed under **Remote Access**, in both apps. An address also counts when it is entered with a path, with `:443` or without `https://`. GoodVibes opens at the name you set up at Cloudflare in the app; before, it refused the page until you allowed that address by hand too.
- **"Update" and "Load Now"** in the web app load the new version at once, and are shown only while there is one. Before, they did nothing for as long as the browser was still waiting for a file of the old version, and a window that already had the new one showed them too.
- **Unsent text of any length** is kept. Before, what went beyond about five million characters, all chats and forms together, was lost without a word when the page was loaded again. When the browser can't store it at all, the page says so.
- **Very large messages**: Chats with them open in a fraction of a second, where they took seconds to minutes, and a very long reply no longer makes the page stall while it is written. Words longer than a line, such as long addresses or encoded data, go on in the next line instead of running out of the window.
- **Links that a program writes in a terminal** of the web app and the desktop app can be pressed and open in your browser. Pointing at one shows its address. Before, only their text was shown.
- **The preview in the side panel** says when a dev server has ended and keeps its last page with what you typed there; before, the server was still shown as running. One that starts while the preview is open is shown by itself, and one the agent registered opens as soon as it runs, in place of an error page of the browser.
- **Choosing a program**: The lists for a new agent, an attempt of a contract, a room and new chats say which programs are installed. An agent or an attempt that starts on this computer can only be given one that is there; before, it failed at once with another. A chat whose program is not installed says so and where to get it. The settings, the setup and the lists of the terminal app call the programs by the names people know and say which ones are not installed.
- **On phones, and on tablets without a trackpad or mouse**, no keys are named that nobody can press there, and the search has a button that closes it.
- **Google Vertex and Amazon Bedrock**: Project and region are entered beside the key, in both apps. When a reply fails because one of them is missing or wrong, or because the sign-in file of Google Cloud can't be used, it says so and leads to the place where it is entered.
- **The title of a chat** can be read beside the open side panel, in the browser and in the desktop app. Buttons that don't fit next to it go to a second line. Before, they lay under the panel, where they couldn't be pressed. Long names of the project and the branch show whole when the mouse is over them.
- **The search window (`Ctrl+K`)** shows long names of chats whole. On a phone they no longer lie over the next row, and its Esc key no longer sticks out over the edge.
- **Cancelling a sign-in** to a program or an MCP server works from any of your devices, also in the terminal app, not only from the one that started it. A sign-in that is only just beginning shows on all of them.
- **When something fails after you opened another page**, the web app still says why.
- **Where a key comes from**: Each provider shows it, and when a key from the environment is used instead of the one you stored, you are told where you enter it.
- **Hidden, marked and ordered models**: There can be any number of them.
- **How well the decision model decides** counts all decisions, however many there are.
- **An empty choice of models** says why: still loading, not set up, not signed in, no list from the provider, or nothing with that name. One that was opened without a connection fills itself once the connection is back, and **Refresh** with **Several Providers** chosen asks all of them, where it asked none, and says which gave no list. Its models are marked as ready only when at least two of your providers have them, and those stand first. A provider whose key you removed is no longer said to have refused it. The list of conversations to import says when no other program is on.
- **Above and below a reply** stands "Thinking…" and then how long it took, instead of a number of characters, and the name of the program as people call it, such as "Claude Code" instead of "claude-code".
- **What you type, choose or open on a page** is still there after you opened another page, also on a plugin's page and in the side panel. Card numbers and CVVs are not kept. Text you type right after a new version of the web app has loaded is no longer replaced by what stood there before, and a form you have just sent stays empty.
- **The mail page, and every other one,** no longer stands still for up to a minute when the browser has no WebSocket and a slow service doesn't answer.
- **Approvals under Work**: The page no longer jumps back to the approval of a notification whenever the list changes. Pressing the same notification again leads there again.
- **The cross of a notice** that has just gone by itself no longer closes the open dialog or presses what lay under the notice.
- **A page that is loaded again** stays on the chat that was open, instead of going to the newest one.
- **The message box** grows with what you write, and its buttons stay on the page on small screens.
- **The steps of an answer** open with what they gave back, such as what a command put out or how a file was changed.
- **Names of files in a message** are shown as they were written, such as `@__init__.py`, and a question of several lines keeps its lines.
- **Searching in a chat and its files**: A new search loads the earlier messages again after the loading was stopped, and both say when some were not looked through. "0 matches" no longer stands there before you have typed anything, and on a phone the search box keeps its width.
- **When you stop waiting for something that is only loaded**, it says "Loading was stopped."
- **Something pressed in the side panel** that fails after the panel was closed is reported on the page. Closing the question for the passkey there shows no error.
- **Drafts in the side panel**: A commit message, the name of a branch, a task for a new agent or a comment on a change that you have begun stays with its project or chat while you close the panel or look at another chat.
- **Passkeys**: A paired phone can make one of its own, within half an hour after pairing or later with **Let it make a passkey** beside the device. They also work over a relay, at any address where GoodVibes answers pages. GoodVibes can only be set to ask for a passkey once there is one, so you no longer lock out your other devices. A browser signed in with an access token stays signed in when the page is loaded again, also when changes from other devices need a passkey; each change still asks for it. One that belongs to another address is explained in plain words, and when you leave a page before it can be asked for, the open page says that what you pressed was not done. Changes show at once in every open window and in the terminal app.
- **A setting that could not be changed** says so even if you closed the settings right after pressing.
- **Esc on a phone or in a narrow window** first closes the list of chats or the side panel.
- **Touch**: The first tap on a chat opens it, also at the end of its row and while the name of another one is being changed. Every field for a longer text grows with what is typed. Long states no longer push out the titles of issues, and the card of a shortened chat and the buttons of a linked computer fit the screen.
- **The notification of an approval** keeps its card in view while the page is still loading.
- **Previews** list every dev server, also beyond 64.
- **The chat of a workflow step** can be opened from the list of runs, in the terminal app too.
- **Links to other pages**, such as **Open it** beside a link to a chat or **Open in a New Tab** of a preview, open in the browser from the desktop app.
- **Any number of tabs** work at the same time on a network that lets no WebSocket through. Before, the seventh never loaded.
- **A page at an address GoodVibes doesn't know yet** says so at the top and where to add the address, and loads everything by itself once it is added.
- **A relay that takes the connection and never answers** no longer keeps the page waiting for ever: It tries again.
- **The first dialog after the page was loaded** keeps the keyboard, so that one Esc closes it.
- **The search of the web app** keeps the row you moved to marked when more results come in above it.
- **The page that a tapped notification or a link to the desktop app opens** stays open when the web app is loaded again, and **Back** leads to the page before it.
- **Saving a file on an iPhone** works also when you answer the question about the download after more than a second.
- **How much history another program takes over** is also saved when you type the usual number while the stored one could not be read.
- **White text in the output of commands** can be read in the light colors, and black text in the dark ones.
- **"Connecting"** no longer stays for good when the service starts, or the computer wakes up, just while the app connects.
- **The desktop app** finds unsent messages and settings again also when it is started right after it was closed.
- **The price of a model** can be set although GoodVibes or the computer it belongs to was away when the window for it was opened. What was typed stays.
- **A number such as 1e5** for how much of a chat may stay when it is shortened is taken as it is meant.
- **Low and narrow windows**, such as on a phone held sideways: The models can be chosen again, also those of outside programs, "Send" can be reached also with several questions above the message box, and the tabs of Usage and the search of the memories are no longer cut off.
- **A module** keeps its place in the list when it is switched on or off, so the next press doesn't switch another one.
- **The open lists of schedules and watched checks** show at once what the agent, another app or the command line added, changed or deleted, and deleted ones no longer stay among the background services.
- **The side panel** shows the changes of the project that is open also when something done in another project ends only then.
- **The knowledge map** is drawn also when a title holds a control character.
- **The calendar** names the months it shows in every language, also where dates are written in another calendar, such as the Persian or the Islamic one.
- **Deleting a chat while you open another one**: The one you open stays open. A link to a chat that is deleted at that moment leads to another chat instead of staying at the deleted one.
- **A long chat** no longer slows down while a reply is written because its files are looked for again and again.
- **Starting a workflow** says its name instead of an ID.
- **Files of a chat** are saved under their own names, also long ones and those with letters like Ü.

#### Updating, logs and licenses

- **The way back** to the version before stays until the new one has run for 30 seconds. Before, it was gone when GoodVibes was closed right after an update.
- **`goodvibes db restore`** changes nothing while another program has the database open, and names it.
- **Your own servers in logs**: Their names are shown. The login, the path and the keys in their addresses stay hidden.
- **Size**: An update is no longer refused because it is large. GoodVibes looks for enough space on the disk first and says how much is missing, or that the disk takes no more files. Nothing is changed then. When a start finds no room, it waits, says why, and goes on by itself as soon as there is some.
- **Safe updates**: The programs of a new version are started once before they replace the old ones, modules included. After a power cut in the middle, the next start finishes the update or takes it back, so all programs are of the same version.
- **An update of your database that fails** changes nothing and says which step failed and why, also when the disk is full. Before, an error in the middle could go unnoticed. When that happened with an earlier version, notes, memories, chats and rooms of yours could still count as text from outside; the first start puts that right.
- **A new version that fails** three times in a row brings the one before back by itself, also when it can't be loaded at all, hangs, or fails far apart, and also where GoodVibes doesn't run as a background service. One that is busy with a large database may take any time, and a start you end yourself, a power cut or a full disk don't count.
- **On a busy Mac**, a second GoodVibes with the same data no longer ends the programs of the first one when it starts, and the program of a chat is no longer closed while a development server it has started still runs.
- **What a start waits for**: While the computer was asleep, the keychain of macOS is locked or a sandbox program doesn't answer, a start is not counted as failed. It goes on by itself, and `goodvibes service status` and both apps say what it waits for.
- **When the key to your saved passwords is gone or damaged**, for example because its entry was deleted from the keychain, GoodVibes waits, says so, and goes on as soon as the key is back. If it is lost for good, `goodvibes secrets reset` or a button in the desktop app starts without the saved passwords and keys. They are put aside, not deleted. Before, GoodVibes ended with a technical error at every start.
- **An earlier version on data that a newer one has used** ends at once with a plain sentence. `goodvibes db check` says whether a version can read the data, and `goodvibes db restore` puts it back as it was before the update. When several versions are installed, the desktop app starts the newest, and one that hangs doesn't keep it from starting. Programs that GoodVibes starts from the AppImage get your own environment instead of the one of the AppImage.
- **The AppImage** starts on Ubuntu 24.04, Debian 13, Fedora 40 and newer systems. The one of 4.4.0 ended at once on many of them. It plays sound and video now; before, reading aloud or a player in the preview ended the page. For that it brings files of Ubuntu that are under the GPL (FFmpeg with x264 and x265), while GoodVibes itself stays under the MIT license.
- **Going back with the `.deb`**: When a new version fails three times, both apps, the terminal and `goodvibes service status` say that GoodVibes waits for your password to bring the one before back. When you refuse, it goes on with the version that is there and asks again if that fails again.
- **Closing the terminal window** ends a service you started there with `goodvibes-daemon` in order, with everything stored. Started with `nohup`, it goes on without the window, and so do commands such as `goodvibes run` and `goodvibes backup`. Before, they ended with it.
- **Without a connection**, a name that can't be looked up is given up after a moment and no longer keeps the processor busy for half a minute, also when one name server says nothing and another one refuses. **Stop** ends the waiting at once. After a change of network, the name servers of the new one are asked without starting GoodVibes again.
- **How an update ended** is told until you have seen it, also when it took long. A start of GoodVibes and the installer no longer get in each other's way.
- **An installation from source** no longer waits for ever when the Git server or the server with the packages stops answering while it updates.
- **Going back**: When a new version does not run, the one before comes back with your keys, accounts, decisions, usage history and everything you did since, also after a power cut in the middle. It needs less space on the disk for that, and when the disk is full all the same, what you did since is kept for the next version that works.
- **After GoodVibes was ended by force**, the next start clears away what was left. Before, a command could then take the old address and key for the new ones. Files that this version or a later one was still writing in a project when it was ended, or when the power went, are cleared away afterwards and do not get into your checkpoints. The desktop app does the same for a file it was saving to your downloads folder.
- **After a crash**, the service comes back by itself within seconds, also when a program it had started hangs. Before, Linux could spend more than a minute writing its crash file first. When you stop, restart or update it, commands, terminals and MCP servers that are still working get the time to finish, such as a database that is writing its data. Both apps and `goodvibes service status` say at once that GoodVibes is ending and what it waits for, and stopping it a second time ends it right away. A chat service that doesn't answer no longer holds up the end for a minute.
- **The background service on Linux** is installed where your systemd looks for it, also with an own `XDG_CONFIG_HOME`. An entry that an earlier version wrote to the wrong folder is moved. Before, `goodvibes service install` said it was done, and the service did not start.
- **`goodvibes service`** works also when a command or the desktop app has started GoodVibes already: `install` and `start` wait until the running replies are finished, and then the background service takes over. Before, `start` reported success while the service failed again and again. `stop` and `restart` reach whichever GoodVibes runs, `status` says which one that is, and what you wrote into the entry yourself stays there. When a GoodVibes already uses the data, a command says so and names the one that ends it.
- **When the memory runs out**, Linux ends the command that needs too much and not GoodVibes, and the agent is told why its command ended. A reply of Codex, OpenCode or another program that ended that way says so too. Before, one such command could end the whole service with every running reply.
- **Backups** can be of any size, also while GoodVibes runs and from one computer to another, and a large one is made much faster. They now also hold the pictures and PDFs the agent opened, what is attached to conversations, every file of your plugins and skills, the files you opened from mails, changes in worktrees that are not committed, and the sign-ins of the agent's browser. They hold the files GoodVibes was saving when it ended too, and name what they leave out, with the reason. When there is too little space on the disk, you are told how much is missing before anything is written. A backup that a slow computer takes over the network is read only as fast as it can take it, and no longer fills the memory of the service. When the certificate of the other computer can't be accepted, you are told why. An import checks the whole backup before it changes anything, takes seconds instead of minutes for a large one, and shows how far it is all the way. A backup that was cut off never takes the place of a good one, and one can be made again when only the index for searches is damaged. After an import of an older backup, nothing that was done since is done once more: no message is answered again, no schedule or workflow repeats, and no purchase is made twice.
- **Archiving old events** works when it is turned on. Before, old events were deleted without an archive. While the disk is busy, neither this nor deleting chats holds up everything else.
- **A large database** no longer keeps GoodVibes from starting, also right after you imported a backup of several GB. Before, that start could take half an hour. It is checked while you work, and both apps wait for the service as long as it gets ready. The service also ends at once when you stop it during that check. A command you give while the service starts or ends waits for it and says what it is doing, instead of starting a second one.
- **The copy from before an update** is made at once where the disk can keep a file twice, and otherwise several times faster than before. The apps and the terminal say "Keeping a copy of your data before the update…" meanwhile. When there is too little space for it, the version before comes back, and you are told how much is missing. Before, the update went on without a copy and could not be undone.
- **Installing Claude Code and Antigravity** takes as long as your line needs. The download of Antigravity goes on where a connection broke off. The settings, the terminal and the command line show what the installer writes, how long it has been running and how much has arrived, and you can stop it.
- **Installer**: It keeps the version before, says when the download does not fit on the disk, waits until running replies are finished and restarts the service. When a file of the release is being replaced at that moment, it installs nothing and says when to try again.
- **Uninstalling** ends the background service and a GoodVibes that still runs before anything is deleted, says what it waits for, and removes programs you installed in another folder. A release has a command for it now, too. Your data stays, and a GoodVibes of another installation goes on running. Before, the service stayed behind and tried to start a program that was gone.
- **`goodvibes doctor`** names the sandbox that commands really run in, and when it is not Bubblewrap, why not and what helps.
- **On macOS**, `goodvibes service` says what really happened, a restart waits for the old service to end, and macOS no longer slows the service down in the background. The agent's commands find the programs of Homebrew and of your own folders also when the service was started by the system or the desktop app, on Linux too. Closing a terminal ends the jobs it left in the background, and no longer holds up all chats while it does.
- **Logs** hide passwords and keys on command lines, in SQL statements, in `.netrc` files, inside sentences, over several lines and beside their names, and leave ordinary sentences whole. A very long line is written without holding up the service.
- **When GoodVibes can't start**, it says why and what to do: a port in use, an address that isn't of this computer, a folder it may not write in, or damaged data.
- **Damaged data**: `goodvibes db check` notices it, and `goodvibes db salvage` says what is left to do when a file can't be repaired.
- **The uninstaller with `--purge-state`** says so when it finds no data to remove, for example while the disk that holds it is not connected.
- **An error while the database is updated to a new version** is noticed instead of passed over.
- **The guides** name every command and option, with those for backups and the database and the exit codes of `goodvibes workflows run`. They give the agent's tools their right names and say when your own Git hooks and Git sign-in are used.
- **Licenses**: Every download has the licenses of everything built in, with a list of the parts and their sources.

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
