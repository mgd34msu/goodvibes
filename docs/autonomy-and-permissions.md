# Autonomy Slider, Permissions & System One / Jev

GoodVibes v4.7.2 governs every tool call, shell command, file edit, network request, browser action, MCP tool/elicitation call, payment action, and memory promotion of its own agent through a unified policy evaluator backed by a 6-stop **Autonomy Slider**, a bounded **Shell AST Walker & `ProductReachProbe`**, and a model-agnostic **System One / Jev** decision engine. Other agent programs (Claude Code, Codex, OpenCode, Muse, ACP agents, Antigravity) decide themselves what to ask, and their requests are shown to you.

---

## 6-Stop Autonomy Slider

Cycle autonomy live in the TUI with `Shift+Tab`, adjust it in `/autonomy` or `/settings`, or pass `--autonomy <level>` on the CLI:

| Autonomy Stop | Mapped Permission Mode | Behavior |
| --- | --- | --- |
| `off` | `plan` | Read-only planning & exploration; writes and mutating execution are blocked |
| `low` | `ask` | Prompts the owner before writes, shell execution, network egress, and admin actions |
| `medium` | `jev-decides` | The decision model runs what it is sure about and asks you about the rest. The fixed rules (deletions, key files, GoodVibes' own files and the like) ask you too. A command that it is sure needs no network runs without it in the sandbox, unless a saved rule allows that command. For commands that can do anything, such as `curl` or `sh`, only a rule for every use of `exec` counts. When it asks you about such a command, **Approve Online**, or `o` in the terminal app, gives it the network for that run |
| `high` | `jev-decides` | The decision model decides alone. You get a card only for extremely serious damage that can't be undone, such as destroying production data or overwriting the shared history of a main branch |
| `max` | `just-vibes` | Runs everything without a card, except purchases, and without a decision model. Only the `never-run` list, your own deny rules and those of policy packs refuse something |
| `yolo` | `yolo` | Like `max`, and it also skips your saved deny rules and those of policy packs (requires explicit opt-in confirmation in UI). A tool turned off for the session, as `--disallowed-tools` does, stays off |

At every stop, `yolo` included, the built-in and your own `never-run` rules, OS sandboxing (unless you switch off **Sandbox for Commands** under **Settings → Permissions**, or in `/settings` of the terminal app), SSRF guards, and payment-card containment stay in force. You are asked about every purchase at every stop, see [Purchases](#purchases). What opens or unlocks something in your home through [Home Assistant](modules-and-mcp.md#personal-channels--smart-home-9) runs only when you approved exactly that on its card, so the agent can't do it where no card comes.

You can change the stop while a reply runs. The reply goes on, and the new stop counts from the agent's next action, also for the agents it has started. A card that is already open stays open until you answer it.

The stop counts for every chat that has none of its own. A chat has its own when it was started with `--autonomy` or `--mode`, or came from another computer with a lower one. The level below the message box of the web app, which opens the slider, and the bottom line of the terminal app then show that one, and a stop you pick there counts for this chat only. The settings show and change the one of the other chats.

### How `high` decides

- The decision model sees the action, what you wrote in this conversation, and what the fixed rules noticed about the action. Passwords, keys and card numbers are masked first. So a push or pull request you asked for simply runs.
- When it isn't sure, or thinks the action goes against what you asked, there is no card: the agent is told why and looks for another way.
- What a fixed rule notices is information for the model, not a question for you.

### What a card says, and your answer

A card says why you are asked. You can deny it with a reason, in the web app with **Deny Because…**, in the terminal app with `N`. The agent reads what you write and goes by it, so "Use the staging server" spares you the next message. GoodVibes' own agent, Claude Code and OpenCode get it together with the refusal. Codex, Muse, Antigravity and ACP agents only know allowed and denied, so it is sent to them as your next message.

When the agent wants to change a file, the card shows the lines that go and those that come, in the web app and in the terminal app. Claude Code, Codex and the other programs show theirs as far as the program tells what it is about to change. An edit that can't work, because the text it is to replace isn't in the file for example, gets no card: the agent is told at once.

You can answer the card of another chat from the chat you are in. In the terminal app `Alt+D` opens it, or a click on its row. The longer answers are for the chat that asks, and for its project.

### Without a decision model

With no decision model set, `medium` asks you about everything but reading, as `low` does, and `high` acts like `max`. The apps show which of the two holds. The card of such a question says that it is asked because no decision model is set up, and in the web app it has a button that leads to where you set one up.

The same goes for one that is set but doesn't answer: GoodVibes waits for it once, 30 seconds at most, tells you, and goes on without it everywhere. Meanwhile it tests in the background whether the model answers, and goes back to it as soon as it does. The red line in the chat then changes to one that says the failure is past. If a managed policy allows no level as high as `max`, `high` asks you as well.

### Runs nobody is watching

A level means the same in a run started by a schedule, a trigger, a watcher or a failed CI check as in a session you work in. Only the cards are different: nobody can answer one there, so an action that would get a card is not run. The agent is told so, and the run shows it. Once you write in the chat of such a run, you get the cards there as in any other chat, also those of agents it has started. At `max` and `yolo`, and at `high` without a decision model, there are no cards, so nothing is held back for that reason. At `high` with one, only extremely serious damage is. At `medium` without a decision model such a run can only read, so set one up, or choose a higher level. The one card that waits for you there too is the one about a [purchase](#purchases).

### Purchases

With `mod-payments` and a stored card, the agent buys in the browser by itself, from the checkout to the order. Before each purchase you get one card with the shop, what is bought, the total and the last four digits of the payment card. That card covers filling in the payment card and sending the order. The decision model has no say in whether something is bought.

| Autonomy Stop | Purchase |
| --- | --- |
| `off` | None |
| `low`, `medium`, `high` | Only what you confirm is bought, every time. Without an answer nothing is bought |
| `max`, `yolo` | Confirmed: bought at once. Declined: not bought. No answer in time: the agent buys it by itself |

- With a private Telegram chat set up as a channel, the request comes there too, and you answer it with "confirm" or "decline". What you asked for in one of your chats is asked about in that chat. In a group it is not asked about, and an answer there does not count. A machine without such a chat asks in the ones of the machines it is linked with, and what you answer there counts for its purchase. When several purchases wait, also on different machines, you answer in the app.
- `max` and `yolo` wait 10 minutes for your answer. You change that under **Personal → Payments**, or with the setting `payments.waitMinutes`. The card says at what time it is bought.
- The spending limit of the payment card counts at every stop, per purchase and per day, together with other open purchases. Above it nothing is bought. A day begins at midnight in the time zone of your profile, or in that of the computer when the profile has none.
- The limits are in US dollars. A total in another currency counts at the reference rates of the European Central Bank, and the request shows it in dollars too. GoodVibes gets these rates from `www.ecb.europa.eu` once a day when something costs another currency, and sends nothing about the purchase. When the bank has no rate for a currency, or none from the last seven days, or the rates could not be read, the limits don't count the purchase. The request says which of these it is, and it is then only bought when you confirm it, also at `max` and `yolo`. Rates that could not be read are asked for once more before the order is sent. When they come in time, the limits count the purchase after all.
- A limit for a shop, such as up to $50 at `shop.example.com`, limits what `max` and `yolo` buy there without an answer. Above the amount only what you confirm is bought. At the other stops you confirm every purchase, whatever the limits say. A limit for `example.com` counts with and without `www.`, and at the addresses below it, such as `pay.example.com`, unless a lower one is set there. `*.example.com` stands for all addresses of a shop, and a limit of its own for one of them counts there instead, also a higher one. Add, change and delete these limits below your purchases. A change counts at once, also for a purchase that waits for your answer.
- The stop that is set when the time is up decides. After an answer that neither confirms nor declines, only a clear one counts.
- Many shops take the card in a frame of a payment service, or send you on to a page or a window of one. The card goes to the shop itself and to Stripe, Shopify, Braintree, Adyen, Square, PayPal, Checkout.com, Mollie, Recurly, Cybersource, Paddle, Spreedly, Chargebee, Authorize.net and Worldpay. The request then names who gets it, such as "The card goes to stripe.com, which takes the payments for this shop." When the shop offers two of them, it names both. Your list of purchases says who got it, also when the shop showed its card fields only after you had confirmed. Nothing is filled in for anybody else, and the agent tells you to buy there yourself.
- A page of a payment service counts only when the shop led to it. A payment link, such as one at `buy.stripe.com`, is the shop's own page, and the request names its address.
- When the order button is in the frame with the card, the agent presses it there. The total is compared on the shop's page and in that frame; if one of them shows another one than you confirmed, nothing is ordered.
- For a purchase you confirmed the agent also presses a button such as "Pay with PayPal", before any card is filled in and after comparing the total. When the button only opens the payment service or leads on to the card fields, that isn't an order yet, and the agent goes on there.
- When the shop asks for more in the end than you were asked about, or another payment service than the one named gets the card, you are asked again.
- The agent goes on once you have answered or the time is up, also when GoodVibes was restarted in between. A restart starts the time anew.
- Runs nobody is watching ask you in the same way and wait.
- When your bank checks the payment, you are told in the chat, by a notification and in your Telegram chat, with the shop and the address the bank asks at. Confirm it in your banking app, or write what the bank asks for in the chat, such as the code it sent you, a password or a date. The agent types only what you wrote there after the bank asked, only on the bank's page, and never the card's number, expiry date or CVV. It presses buttons there such as "Continue" and picks how to confirm by itself. A code the bank doesn't take isn't typed again; you are told what the bank says. The bank's page stays open for as long as the bank waits. When GoodVibes is restarted meanwhile, the page is gone, and the order counts as one of which it isn't known whether the shop took it.
- When an order was sent and it isn't known whether the shop took it, for example because GoodVibes ended before the shop answered, you are told in the chat, and the order counts toward the limit. The agent looks in the shop before it does anything else about it: an order the shop has is recorded as bought, and one it doesn't have no longer counts.
- The web app lists all purchases under **Personal → Payments**, the terminal app under **Purchases** in the menu (`Ctrl+K`). You confirm, decline or cancel a purchase there, and say yourself whether an open order was placed. The addresses the agent has things sent to are there too: add, change and delete them. So are your cards: add one, store its number and its CVV, and delete it. The number and the CVV are taken only on the computer GoodVibes runs on, not from a paired device.

### Deletions name the actual path

At every level a deletion has to name the files and folders it deletes. A wildcard, a `{…}` pattern, a variable, a `$(...)` or a loop value in the path is not run, and neither is a command that doesn't show the path at all (`find -delete`, `find -exec rm`, `xargs rm`, `git clean -fd`, or a relative path in a folder that isn't known, as after `cd "$DIR"` or `git -C "$DIR"`). There is no card for it: the agent is told to look up what it would delete and to name those paths. `rm -rf dist`, `rm ~/notes.txt` and `git clean -fd dist` are fine. What `trap … EXIT` cleans up is run even when it isn't known in which folder the command ends; the card then leaves that path out. Cards show the full path of what would be deleted. A card for more than 50 paths says how many there are and names the first 50; all of them are under it on the web page, and behind `d` in the terminal. A longer answer to it holds only for exactly these paths.

This covers `rm`, `rmdir`, `unlink`, `shred`, `git rm`, `git clean`, the tools that delete files, and Python, JavaScript, Perl, Ruby and PHP code in the command itself: after `-c` or `-e`, in a here-document or through a pipe. In code the path has to stand in the call, as in `os.remove('old.log')`. A script or build command that deletes something itself, such as `bun run clean`, is not affected.

### Other agent programs

The table above is for GoodVibes' own agent. Another program gets its own mode for your level:

| Level | Claude Code | Codex | OpenCode | Muse | Antigravity | ACP agents |
| --- | --- | --- | --- | --- | --- | --- |
| `off` | Plan | Plan, read-only | Plan agent | Asks | Plan, if it has it | Plan or architect mode, if it has one |
| `low` | Default | Asks before anything untrusted, read-only | Asks for commands, edits, web and outside folders | Asks | Asks | Asks |
| `medium` | Accept edits | Edits the project, asks for the rest | As Low, edits without asking | As Low | Edits the session's folders, asks for the rest | As Antigravity |
| `high` | Auto | Codex reviews its own requests | As Low | Auto review | Auto, if your account has it; else as Low | Allows what it asks |
| `max`, `yolo` | Bypass permissions | Full access | Allow all | Allow all, unrestricted | Allows what it asks | Allows what it asks |

- The `never-run` list, GoodVibes' rules and System One / Jev do not stand in front of these programs. What they do without asking, they do.
- Questions are always shown to you, and so are Codex requests for network access and whatever Claude Code still asks at `max` and `yolo`, with one exception: a delete that Claude Code itself finds dangerous is not run there and you are not asked. Claude goes on and tells you what is left to delete.
- When a question of an MCP server offers an answer for the session, Claude Code does not ask it again in this conversation until the program is closed or you use `/clear`.
- OpenCode 2 follows your own OpenCode rules for web access and the tools of MCP servers, except at `max` and `yolo`, which allow all; OpenCode 1 asks.
- Antigravity and ACP agents may read and search without a card at every level.
- At `off` these programs keep your MCP servers and may ask to use them.
- When one of them works as your assistant, it also has GoodVibes' own tools, such as those for mail, the calendar, schedules and purchases. For these the first table holds, as for GoodVibes' own agent, and you get at most one card for a call.
- A new level applies from the next message. A reply that is running keeps the level it started with.
- What you write from a chat channel runs at your level. Read-only stay a Telegram message from an account you have not added that you let through from the review, and messages of a plugin's channel.
- When Claude Code cannot have the mode for your level, the turn says so.

---

## System One / Jev Decision Engine (`@goodvibes/judgment` & `@goodvibes/policy`)

GoodVibes does not lock governance to a single vendor. You can point System One at hosted Jev or any self-hosted OpenAI-compatible decision model (`decision.baseUrl`, `decision.model`, `decision.lowStakesBaseUrl`, `decision.fallbacks`). You set its address, model, format and key, and the same for each fallback, under **Settings → Permissions → Decision model** in the web app and under **Decision Model** in `/settings` of the terminal app. The format says how the server is asked: as a decision model, as Laya, or as a chat model in the OpenAI format whose server says how sure it is of each word. **Test** asks it once and says what came of it, in the web app also before you save.

What the decision model decided is kept on this computer for 30 days, and what you allowed or refused yourself for good. How well it decides is shown under **Settings → Diagnostics → Measurements and decisions** in the web app and under **How well it decides…** on the page of the decision model in the terminal app. There you also set from how many decisions on you want to be told.

The other computers of your group take over the decision model, its fallbacks and [their keys](web-desktop-and-remote.md#what-the-machines-of-a-group-share). A server that is on one computer alone, such as `localhost`, stays set on that computer only.

### What the decision model is asked

GoodVibes asks it the same fixed questions each time, never in words of the moment:

- **About an action of the agent**: What it is for, what it changes, whether that reaches outside your computer or can't be undone, whether it touches passwords, keys or the details of a payment card, what access it needs, and whether it fits what you asked for. For a step on a web page it reads what the button or field is called, what is done with it and the address of the page. When the agent only reads a web page, the one question is whether the address is a real one or only looks like it.
- **About texts from outside**: Whether a message that isn't from you, the log of a failed check, the name of a changed file, or a pull request or an issue put on the board holds something private. What surely does is kept from the agents. What an agent sends is not compared with what it read on a web page or in a mail, and what you export is not put to the model.
- **About replies, chats and files**: Whether a reply is finished, what has to stay when a long chat is shortened, which place in a file or in the code is meant, which model is enough for a request, whether your model is up to a message when it has a backup, and what the error of a model's provider means.
- **In the modules**: What a field on a web page is for and why the browser didn't start, what a shop's page says after an order and what you answered about a purchase, whether an attempt fulfills a contract, which memories and entries belong together, what your notes say about people and dates, and whether your assistant looks at something new at once, in the next briefing or not at all.

### Unsure Answers & Backup Models

- A confident no **denies**.
- An unsure answer **asks you** at `medium`. At `high` the agent is told why and finds another way.
- When the main model fails or hangs, the models in `decision.fallbacks` answer in its place, in order. A model hangs when it doesn't answer for 30 seconds. `goodvibes config set decision.timeoutMs 60000` gives each model another time, from 2,000 to 120,000 milliseconds. One that hangs is left out for a while. When none answers, `medium` asks you and `high` acts like `max`, as described above.
- How often a local decision model is right can be measured. That needs a [Git checkout of GoodVibes](installation.md#option-2-install-from-a-git-checkout): there, `bun scripts/calibrate.ts --endpoint <address> --model <name> --save` asks the model the questions about actions, in cases whose answers are known, and with `--all` every other question too. The result is shown beside its last decisions in the settings. In the kinds of questions in which it was wrong too often, GoodVibes goes by it only when it is very sure. Without `--save`, the result is only printed.

---

## Bounded Shell AST Walker, `ProductReachProbe` & Hard Safety Rails

### Bounded Shell AST Walker (`packages/policy/src/shell-ast/`)

Before any shell command is evaluated or executed, `walkShellCommand` parses it with a bounded AST tokenizer and walker:

- Unwraps nested wrappers and inline execution chains (`sudo`, `env`, `sh -c`, `bash -c`, `zsh -c`, `eval`, `xargs`, `find -exec`, `parallel`, `nohup`, `nice`, `time`, `command`, `exec`, `systemd-run`, `strace`).
- Tracks shell variable assignments, arithmetic/parameter expansions, `$(...)` / backtick substitutions, unquoted heredocs, redirections, `cd`/`pushd` working directory transitions, and bounded local shell script reads.
- Reads `$TMPDIR`, `$TEMP` and `$TMP` as the folder that GoodVibes gives the command for temporary files, unless the command changes them itself.
- Marks opaque control flow or unreadable scripts conservatively so policy evaluation fails safe rather than bypassing checks.

### `ProductReachProbe` (`packages/policy/src/product-reach.ts`)

`ProductReachProbe` inspects parsed commands, file paths, container bind mounts, `tar`/`rsync`/`socat`/remote-shell arguments, inline interpreters (`python`, `node`, `bun`, `perl`, `ruby`, `awk`, `sed`), and environment mutations to detect attempts to reach or tamper with GoodVibes state directories (`~/.goodvibes/`), vault files, daemon credentials, or policy configuration.

### Owner & Built-In `never-run` Rail

Catastrophic command patterns (`rm -rf /`, `rm -rf ~`, fork bombs, `mkfs`, raw block-device `dd`/redirection, `chmod -R 777 /`) and custom owner patterns registered via `/permissions` (`permissions.neverRun.add`) are **unconditionally denied across every autonomy level — including `yolo`**. The built-in patterns are also looked for in what a command comes to: when the name or the text stands in a variable, comes from `read`, `printf -v`, a function or printed text, goes to another shell, a container or a computer over SSH, is started by code that stands in the command (`subprocess.run(["rm", "-rf", "/"])`), or stands in front of a line that can't be read. A text that is only shown, counted, searched for, compared, sent, or written to a file that the command doesn't run is no such command. What only becomes known while the command runs can't be recognized. A pattern of your own counts as soon as a command, a script or code names it, also in what is sent or written to a file, but not in a comment or in a text that is only shown, searched for or kept as a message of Git. While you have a pattern of your own, a command with a part that can't be read before it runs, such as `eval "$CMD"` or `curl … | bash`, isn't run. Code that the command itself holds, as in `python3 - <<'EOF'`, can be read.

### Managed Policy & Remembered Permission Rules

- **Managed Policy**: Whoever manages the computer can set limits that nothing in GoodVibes can change. They are in `/etc/goodvibes/policy.json` on Linux, and on macOS in `/Library/Managed Preferences/com.goodvibes.app.plist` or `/Library/Application Support/GoodVibes/policy.json`. The file has to belong to root. It holds `schemaVersion` (1), `organization` (a name), and, if wanted:
  - `supportUrl`: a web address for questions about it.
  - `limits`: `maxAutonomyLevel` and `maxPermissionMode` (the highest stop), `allowedDrivers` and `allowedAcpAgents` (the agents that can be used), `requireOsContainment` (commands of the agent and external agent programs run in the sandbox or not at all), and `allowRemoteAccess`, `allowLocalBrowser` and `allowThirdPartyPlugins`, each of which can be `false`.
  - `lockedSettings`: `plugins.allowed` (the IDs of the plugins that can be used), `plugins.catalog.requireSigned` (only signed plugin catalogs), and `plugins.catalog.trustedPublisherFingerprints` (the only publishers whose catalogs count).

  GoodVibes doesn't start with a file that it can't read or that has another entry, and says what is wrong with it. Another setting under `lockedSettings` has no effect, and Diagnostics in the web app and the terminal app names it.
- **Remembered Rules**: Allowing something once (`y`) counts for that one time. Allowing it for this chat (`a`), this project (`w`) or always (`A`) means the same thing is not asked again there, whichever rule or model answer would cause the card. What you allow or refuse for a chat counts for the agents it starts as well. The card says what the longer answers cover: commands that start with the same two words, exactly this command, a website, a file, or a tool with its target. When the path of a file goes through a symbolic link, the card names the file it leads to as well, and the answer is for that file: once the link leads somewhere else, the card comes again. An answer about a command on one of your SSH hosts is for that host, which the card names: the card comes again for another host, and for this one once it has another address, port or user. For a command that a tool of a plugin or MCP server sends somewhere, the answer is for the command alone, wherever a call sends it, and the card says so. For an action of Home Assistant that only runs once you have approved it, such as a script or a sentence, the answer is for exactly that action with every word in it, and another sentence gets a card of its own. A rule for a whole tool, from `/rules add allow <tool>`, the settings or `--allowed-tools`, covers everything that tool does. You can also save a rule for what is checked by itself every time, such as commands that start with `rm -rf` or `bash -c`, or a folder with keys in it: when you save it and in the list of rules it says that it never counts, or only at High, and why. It says so as well when GoodVibes' agent has no tool with the name of the rule, which then counts once there is one. Your `never-run` rules, your deny rules, `off`, and the rule about naming the path of a deletion still win. A deny rule for a command refuses it in a chain, a script and code as well. A command with a part that can't be read, such as `eval "$CMD"`, runs, unless the words of the rule are in it: then it is refused, and the reason says that it can't be told whether it is the command you ruled out. A deny rule for a folder also refuses what deletes, moves or copies a folder around it, unless that leaves yours out, as `rsync --exclude` does. It counts for code in Python, JavaScript, Perl, Ruby and PHP as well, as far as the path is written out there. A path that the code only puts together while it runs isn't known before. Rules are kept in SQLite (`permission_rules`); see or revoke them anytime in `/permissions` or `/rules`. They apply to GoodVibes' own agent. A card of another agent program offers the answers that program takes, and the program keeps them itself.
- **Policy Diagnostics**: Run `goodvibes doctor explain "<tool or command>"` to inspect how `PolicyGate` classifies a specific call.

---

## Persistent Exposure & Taint Boundaries

What you write yourself runs at your level wherever you write it: in the terminal or web app, from your phone, in a [chat channel](./modules-and-mcp.md#your-account-on-chat-channels) or through Home Assistant.

Ingesting untrusted external content (web fetch, browser pages, email, MCP tool outputs) records a durable `session_exposure` entry in SQLite (`ExposureTracker` and `UntrustedContentLedger`) that:

- Survives daemon restarts.
- Automatically propagates (`exposure.inherit`) to forked sessions and spawned child subagents.
- Labels what comes from outside, such as memories and skill proposals saved in that session.
- Has no limit on the number of sources, and never locks the session, asks or refuses by itself. Each action is decided by your autonomy level as in a session that has read nothing.

Clear it with `/exposure clear` or `/permissions` → **Exposure** (`exposure.clear`).
