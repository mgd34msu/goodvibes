# Opt-In Modules, MCP & Sandboxed Plugins

GoodVibes v4.4.0 keeps its core spine small and fast by packaging **37 opt-in modules** under `modules/`, registered lazily via `defineModule(...)` on the canonical `ModuleContext` ABI and toggleable live (`modules.setEnabled`, `/modules`, or `goodvibes modules`), alongside full MCP client/server/gateway support and a capability-controlled plugin system.

When a module that is switched on does not start, GoodVibes runs without it, and the web and terminal apps show which module it is and why. The list of modules has the reason too. Switch the module off there, or off and on again to try once more.

---

## All 37 Opt-In Modules

### Coding, Forges, Trackers & Operations (11)

| Module | Package | Capabilities |
| --- | --- | --- |
| `forge-gitlab` | `@goodvibes/forge-gitlab` | GitLab projects, issues, merge requests, pipelines |
| `forge-forgejo` | `@goodvibes/forge-forgejo` | Forgejo / Gitea repositories, issues, pull requests |
| `forge-azure-devops` | `@goodvibes/forge-azure-devops` | Azure DevOps repositories, work items, pull requests, pipelines |
| `forge-bitbucket` | `@goodvibes/forge-bitbucket` | Bitbucket pull requests, checks of a branch, and issues, at bitbucket.org or on a Bitbucket Data Center, which has no issues |
| `tracker-linear` | `@goodvibes/tracker-linear` | Linear teams and issues: a list of them, new ones for a team you choose, state updates |
| `tracker-jira` | `@goodvibes/tracker-jira` | Jira projects, JQL search, issue transitions |
| `mod-ci-watch` | `@goodvibes/mod-ci-watch` | Continuous CI workflow & check monitoring |
| `mod-contracts` | `@goodvibes/mod-contracts` | Verifiable task contracts & acceptance checks |
| `mod-hooks` | `@goodvibes/mod-hooks` | Lifecycle hooks (`pre-session`, pre/post tool, custom actions) |
| `mod-observe` | `@goodvibes/mod-observe` | Telemetry, spans and metrics (tier-3 redacted). The [usage history](providers-and-models.md#usage-history) works without it |
| `mod-ssh` | `@goodvibes/mod-ssh` | Remote SSH hosts, remote tool execution, and `--ssh` workspaces |

GitHub needs no module. It can also be a GitHub Enterprise Server or a company's own address at `ghe.com`: enter the address as it stands in the browser, together with an access token made there. The token goes only to that address. Lists, checks, new pull requests, reviews and the watch on what you push then are of that server.

### Memory, Knowledge & Reuse (6)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-memory` | `@goodvibes/mod-memory` | Persistent cross-session memories with provenance & a label on what came from outside |
| `mod-knowledge` | `@goodvibes/mod-knowledge` | Structured knowledge graphs, wiki notes, and semantic retrieval |
| `mod-skills` | `@goodvibes/mod-skills` | Workspace & user `SKILL.md` discovery and invocation |
| `mod-templates` | `@goodvibes/mod-templates` | Reusable parameterized prompt templates (global and per-project) |
| `mod-bookmarks` | `@goodvibes/mod-bookmarks` | Saved web links with notes and tags; agents see the links without sign-in data |
| `mod-owner-profile` | `@goodvibes/mod-owner-profile` | Owner preferences & profile context (stripped on `export` redaction) |

### Automation, Browser & Scheduling (5)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-schedules` | `@goodvibes/mod-schedules` | Work that starts by itself: once at a date and time, every so many minutes, hours or days, or by a cron line. Cron times, and one-time runs without an offset, are in the time zone of your profile, without one in that of the computer, unless a schedule names its own. One that is turned on again goes on with its next time: what came while it was off is left out |
| `mod-workflows` | `@goodvibes/mod-workflows` | Workflows of several steps, one after another or at the same time, in which the agent works, a tool runs or you decide how it goes on |
| `mod-watchers` | `@goodvibes/mod-watchers` | Filesystem and state watchers |
| `mod-triggers` | `@goodvibes/mod-triggers` | Event-driven automation triggers |
| `mod-browser` | `@goodvibes/mod-browser` | Sandboxed headless/CDP browser automation with SSRF & exposure guards |

### Personal, Channels & Smart Home (8)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-calendar` | `@goodvibes/mod-calendar` | Your own events, and those of the Google, Outlook and CalDAV calendars and calendar feeds you connect. These are kept up to date by themselves: GoodVibes asks each one every 15 minutes whether something has changed, and right after you connect it. That changes nothing there. The calendar is under Personal in the web app and under Settings, Workspace in the terminal. In both you see your events month by month, add, change and delete them (of one that repeats only the date you chose, or the whole series), answer invitations, and import or save calendar files. An event that came from a connected calendar can only be changed there |
| `mod-email` | `@goodvibes/mod-email` | Email of your IMAP, Gmail and Outlook accounts: reading, drafting and sending (marks sessions externally exposed). Mail is under Personal in the web app and under Settings, Workspace in the terminal. Where your mail server uses another port than 993 for IMAP or 587 for SMTP, write it after the server's name, as in `smtp.example.com:465`. The newest mails are fetched by themselves, and older ones come from the mail server as you scroll down to them: all folders of a Gmail account, and the inbox of an IMAP or Outlook account. The search looks through every mail of a folder, the texts and the names of the files too, also those that are still only on the mail server, and so can the agent. A reply, yours or the agent's, stays in the conversation of the mail it answers and goes to where that mail wants its answers. Both apps write new mails and answers, and keep what isn't finished under Drafts, where you go on with it, send or delete it; the files of a draft from Gmail go along. **Add Files** in the web app, where you can also drop or paste them, and **Add a file…** in the terminal add files to a mail, as large as your mail service takes them. They stay with its draft, and one that you neither send nor save with a draft is deleted after 30 days. The agent can send files of the project and of the conversation, and pass on those of other mails. What you type into a mail in the web app stays in that browser until you send or discard it, or sign out, and in the terminal until you send or discard it, or close the terminal app. A mail is shown with all its texts, and its pictures and files stand between them where they were put. Attached files stay in the mail account until you or the agent open or save one. A file you open from a mail in the terminal is kept with what you change in it, and opening it again shows your version; saving it puts the file as it was sent into your downloads, under a name that is still free. Under **Mail You Wait For**, below the accounts (in the terminal under **Mailboxes**), you name a mail that should come, by its sender or words in its subject; when it arrives, it says so there and your devices with notifications switched on are told. The pictures of a mail you open in the web app are fetched with it, HEIC, AVIF and TIFF ones too. A file that is only linked from OneDrive or SharePoint is a link |
| `mod-channels` | `@goodvibes/mod-channels` | External messaging channel connectors & routing profiles (Telegram, Slack, Discord, Signal, WhatsApp, Matrix) |
| `mod-checkins` | `@goodvibes/mod-checkins` | Scheduled proactive check-ins governed by PolicyGate |
| `mod-occasions` | `@goodvibes/mod-occasions` | Birthdays, anniversaries, holidays and other dates that come every year, which GoodVibes brings up some days before, with the gifts you noted for them, and your plans. They are under Personal in the web app and under Settings, Workspace in the terminal, where you add, change and delete them |
| `mod-voice` | `@goodvibes/mod-voice` | Speech-to-text / text-to-speech voice pipelines. The microphone and the wake word take the language of your browser, or the one you pick under **Language You Speak** in the settings (web and terminal). A dictation lasts until you click the microphone again, however long that is. When its page was closed or the speech service failed, GoodVibes keeps the recording: it stands above the message box until you put it into a message or discard it. Without a voice name in the settings, each text is read with a voice for its language, and in the language you speak when the text doesn't tell. When the service you chose has no voice for a language, another one that you have set up reads the text, or the voice of your browser; when none of them has one, the chat says so. When a service fails, the chat shows its reason and the browser's voice reads on |
| `mod-homeassistant` | `@goodvibes/mod-homeassistant` | The devices Home Assistant knows, by their rooms, with a switch at each that is only on or off, and every other action of Home Assistant by its name. They are under Personal in the web app and under Settings, Workspace in the terminal; the agent sees them and runs actions too. Connect it with its address and an access token you make there; only one of an administrator can tell the rooms |
| `mod-payments` | `@goodvibes/mod-payments` | Payment cards with their CVV, stored encrypted, and [purchases](autonomy-and-permissions.md#purchases) by the agent within the limit you set per card |

#### Signing In to Google and Microsoft

A mailbox or calendar at Google or Microsoft takes a refresh token, the client ID it was made for, and the client secret if that client has one. With them GoodVibes keeps itself signed in. An access token alone runs out after about an hour. When a sign-in has ended, both apps say so at the account, and **Sign In Again** takes the new values without losing the mails and events that are there.

- **Google**: Make an OAuth client of the type "Web application" in the [Google Cloud console](https://console.cloud.google.com/apis/credentials) and give it `https://developers.google.com/oauthplayground` as an authorized redirect URI. That gives you the client ID and the client secret. The refresh token comes from Google's [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/): enter both values behind its gear ("Use your own OAuth credentials"), choose the scopes `https://www.googleapis.com/auth/gmail.modify` for mail and `https://www.googleapis.com/auth/calendar` for the calendar, and exchange the code for tokens. While the client's consent screen has the publishing status "Testing", Google ends its refresh tokens after 7 days, so set it to "In production". A token also ends when it wasn't used for six months.
- **Microsoft**: Register an app in the [Entra admin center](https://entra.microsoft.com/) under **App registrations**. Its overview page shows the client ID, and the tenant ID, which you only need when the app is for one organization. The refresh token comes from a sign-in with that app that asks for `offline_access`, together with `Mail.ReadWrite` and `Mail.Send` for mail and `Calendars.ReadWrite` for the calendar, for example with Microsoft's [device code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-device-code). It lasts 90 days without use, and every use brings a new one.

#### Your Account on Chat Channels

A message you send from a chat channel runs at your level, as if you typed it in the terminal. The answer comes back to that chat, and so does what the agent says there later by itself, for example when work in the background has ended or GoodVibes was restarted. What you write in the app in the same session is answered in the app.

- **Slack, Discord, and WhatsApp set to accept any number (`*`)**: Only accounts you have added can write to GoodVibes. Until you add yours, nobody can, and the channel says so. When you set up the channel you get a code. Send it once in the channel from your own account. GoodVibes remembers that account as yours. The code works once, only for that channel, and the agent does not see it. You can also enter your account ID yourself (on WhatsApp, your phone number).
- **Telegram**: The private chat you set up can write. In a group, only the sender IDs on the list can. With the review on, messages from other senders wait in **Places** → **Channels**, and on the channel's page in the terminal app, until you approve or reject them. One you approve is treated as text from outside, and its session is held to reading.
- **ntfy, Home Assistant, and WhatsApp with your own number**: What arrives is you. There is nothing more to set up. With Home Assistant, that goes for typing and speaking.

What you write while GoodVibes is off is answered when it starts again, each message once:

- **Slack and Discord**: However long it was off. GoodVibes reads what was written since it last listened. Replies in older threads of a Slack channel can come a little later: Slack lists them with the message they answer, so GoodVibes looks through the whole channel for them, which takes about a minute for 40,000 messages. After an interruption of less than 5 minutes it does that once a day. For this the Slack app needs the permission `channels:history` (`groups:history` for a private channel, `im:history` for a direct message), and the Discord bot needs **Read Message History**. Without it, the channel says so in **Places** → **Channels**. A Slack app that only gets the messages that mention it is also only answered for those.
- **WhatsApp**: Meta sends a message again for up to 7 days.
- **Telegram**: Telegram keeps messages for 24 hours.
- **ntfy**: As long as the ntfy server still has it (12 hours on ntfy.sh).

After you restore a backup, the same goes for what was written since the backup was made. But if GoodVibes went on after the backup and wrote in a Slack, Discord, or ntfy channel, your messages from before that are left out, because they may have been carried out already. The session of the channel says how many there were and from when to when. While the channel has no session yet, the channel says it in **Places** → **Channels**.

A message that had arrived and had no answer yet when the backup was made is not answered by itself. It waits in **Places** → **Channels**, and on the channel's page in the terminal app, until you have it answered or remove it. A reply that was still to be sent is there too, among the messages that did not arrive.

What GoodVibes sends can have any length. A text that is too long for one message of the service arrives as several, one after the other. What can't be delivered waits among the messages that did not arrive, with the reason, from the place on where it broke off. You can send it again there. When the connection breaks before the service has answered, GoodVibes looks in Slack, Discord, Matrix, Mattermost, and ntfy whether the message is there, so that it comes once. For Slack, Discord, and ntfy that takes the same permission to read as above. The other services can't be asked. Then the message waits in the same list, and it says there and in the chat that it may have arrived.

A Slack, Discord, or Telegram channel listens as soon as it is on and its tokens are saved, in whichever order you do that. While a token is missing, the channel says which one. When you replace a token, the channel goes on with the new one, and when you delete it, the channel stops listening. An ntfy channel listens once you press **Start**. A channel you stopped stays stopped until you start it again.

A token for Matrix, Microsoft Teams, Mattermost, or ntfy, and the password for IRC, go only to the server you saved them with. When you enter another server without a new token, nothing is sent, and the channel names both servers until you enter the token for the new one or change the server back.

A channel works in the project you choose for it, and with **Auto** in the one you used last. You can change it any time. When there is no project for a message, GoodVibes says so in the chat, and what to do.

You can set up the same channel on several of your linked machines: only one of them answers, and another takes over when that one goes off. While one of them can't be reached, the others can't know whether it still runs, so the first to take a message shows it in the chat service: with an 👀 reaction in Slack and Discord (in Discord after a short message that disappears again, and in both with a short message that stays if the bot is not allowed to react), and with a note in a separate topic on ntfy. Telegram has no such mark, so the first message after one of them went off can wait for up to a minute there.

In the web app, the project, the code and the account ID field of a channel are under **Places** → **Channels**. In the terminal app, open `/channels` and press `Enter` on the channel. There you choose its project, make a code, enter your account IDs, start and stop listening, turn it on and off, and send a message. A new code replaces the old one.

A message that a channel did not take is kept, with the reason. Both apps list these messages in the same place, and you can send each one again. When the channel has another address by then, GoodVibes asks before it sends the message there.

### Networking, Remote, Cluster, Power & Secrets (7)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-remote-access` | `@goodvibes/mod-remote-access` | Zero-knowledge E2EE Noise-NK remote relay, QR pairing, and WebAuthn step-up |
| `mod-cloudflare` | `@goodvibes/mod-cloudflare` | Cloudflare Zero Trust Access & `cloudflared` tunnel control plane |
| `mod-tailscale` | `@goodvibes/mod-tailscale` | Tailscale status, peer discovery, and Serve integration |
| `mod-peer-links` | `@goodvibes/mod-peer-links` | Links between your machines, each with an upper permission level for the sessions started or handed over through it |
| `mod-cluster` | `@goodvibes/mod-cluster` | Multi-machine daemon mesh, group crypto, leader election, CRDT authority replication, and capability job dispatch |
| `mod-power` | `@goodvibes/mod-power` | OS sleep inhibition and battery/AC awareness |
| `secrets-1password` | `@goodvibes/secrets-1password` | 1Password CLI (`op`) external secret reference resolver (`op://`) |

---

## Model Context Protocol (MCP)

GoodVibes acts as both an **MCP client** (consuming external tool servers) and an **MCP server** (exposing GoodVibes tools over stdio).

### Consuming External MCP Servers

Manage servers interactively in `/mcp` or via the CLI (`goodvibes mcp list|import|add|change|remove|repin|oauth`):

- **Transports**: Out-of-process `stdio` (wrapped through `wrapContainedCommand` OS sandboxing), `http` (Streamable HTTP), and `sse`. What a `stdio` server writes to your home folder is kept there; keys, sign-ins and programs stay closed to it, as to the agent's commands.
- **Adding a Server**: A server is saved first and then started, wherever you add it. Its row says "starting…" for as long as that takes, also when `npx -y` has to download it first, and its tools are there as soon as it is up, also in conversations that are open. When it fails, the row says why, and GoodVibes tries again a few times by itself. You can start it at once with **Try again** (`Enter` in `/mcp`, `goodvibes mcp reconnect <id>`) or remove it with **Remove** (`Ctrl+D` in `/mcp`, `goodvibes mcp remove <id>`). `goodvibes mcp add` waits until it knows what came of it; when you stop the command, the server goes on starting.
- **OAuth 2.1**: Full RFC 9728 Protected Resource Metadata (PRM) discovery, first at the address a server names when it refuses and then at the usual ones, RFC 8414 / OIDC Authorization Server discovery, CIMD validation, PKCE S256, RFC 7591 Dynamic Client Registration (DCR), RFC 8707/9207 token exchange, and single-flight file-locked rotating refresh-token renewal (`goodvibes mcp oauth <server>`). A server on this computer (`localhost`, `::1` or any address that begins with `127.`) can be signed in to over plain HTTP with `--allow-http`, and one on a private address with `--allow-private-host` (and `--allow-http` too when it has no HTTPS); its sign-in is renewed the same way, and that of no other server. Everywhere else a sign-in is renewed over HTTPS only. All OAuth endpoints enforce canonical SSRF checks and store tokens under scoped daemon vault keys (`GOODVIBES_MCP_OAUTH_<NAME>`).
- **Signing In**: A server that asks for a sign-in is saved and says "sign-in needed". Choose **Sign in** in its row under **Places** → **MCP Plugins** in the web app, or press `Enter` at it in `/mcp`. The page opens in the browser of the device you sit at, and the server connects by itself once you have signed in. From another device, paste the address the browser ends on, or the code in it. If it fails, the reason stands at the server. Some sign-in services don't let apps register by themselves. Then the sign-in asks for a client ID, and a client secret if there is one: create an OAuth app in the developer settings of that service, with the return address that stands there, and enter what it gives you. Both are stored encrypted with the sign-in and go only to that service. On the command line it is `goodvibes mcp oauth <id> --client-id <ID> --client-secret`, which asks for the secret. **Sign out** (`Ctrl+X` in `/mcp`) deletes the sign-in. A server on this computer or on a private address needs no option here.
- **Keys**: A server at an address can get a key, sent as `Authorization: Bearer …` or in a header you name. One that refuses because the key is missing or wrong is saved, says "Needs a key" or "The key was refused", and is not tried again until you give it one or press **Try again**. The field for the key is in the form that adds a server and in the server's row, behind **Change** when the server works; in `/mcp` press `Enter` at the server, or `Ctrl+E`. You can change and remove the key there later. When a server does not say whether it wants a sign-in or a key, both are offered. A key takes the place of a sign-in, and a sign-in that of a key in `Authorization`.
- **Variables**: A local program can get environment variables, each a secret or not. They are in the same places: behind **Change** in the server's row, and below the command in `/mcp`, where a new one is typed as `NAME=value` and `←`/`→` makes it a secret or shows it.
- **On the Command Line**: `goodvibes mcp add tickets https://mcp.example.com/mcp --key` asks for the key without showing it, and `goodvibes mcp add db --secret DB_PASSWORD --env DB_NAME=shop npx -y some-mcp-server` does the same for a variable. `goodvibes mcp change <id>` changes a server that is there; `goodvibes mcp --help` lists the options.
- **Another Address or Command**: You change it behind **Change** in the server's row, with `Ctrl+E` in `/mcp`, or with `goodvibes mcp change <id>`. A key and a sign-in are only ever sent to the server they were made for: when the new address is another server's, they are removed, and GoodVibes says so.
- **How They Are Kept**: Keys and secret variables are stored encrypted and never shown again. Each is saved with the address or the command it is for and goes to no other. If the two ever don't match, the server says that the key has to be entered again. A reference such as `op://…` works in their place.
- **For One Project or All**: Each server is for one project or for all of them. Only the sessions of its project get its tools, helpers, schedules and workflows included. You choose it when you add a server, and change it with `Ctrl+E` in `/mcp` or in its row under **Places** → **MCP Plugins** in the web app.
- **Changes While a Tool Runs**: When you change a server, its key or its sign-in, or press **Reconnect**, calls that run at it come to their end first. Its row says that the change applies then, and new calls wait for the new connection. When the server takes long to start with the change, **Stop** ends the try, and it runs on as before. When you **Remove** a server, its key, variables and sign-in are deleted, and no new call goes there. The running ones come to their end too, and until then its row says that it goes after them.
- **A Program That Does Not End**: A program that hangs in the system, for example on a network folder that doesn't answer, can be killed but stays until the system clears it away. The row of its server says so for as long as that takes. You can change, start or remove the server meanwhile.
- **After a Start**: GoodVibes doesn't wait for its servers. All are connected at the same time, and the ones that take longer are shown as "starting…". A message you send meanwhile waits for the servers of its project, 15 seconds at most, and the chat says for which. A server that connects later is there from your next message on.
- **`.mcp.json` Import**: Press `Ctrl+O` in `/mcp` or run `goodvibes mcp import` to load project `.mcp.json` definitions. The servers are for that project only. When you corrected the file after a server in it did not start, load it again: the server gets what the file says now.
- **SHA-256 Tool Schema Digest Pinning (`McpToolPinStore`)**: Pins discovered tool definitions by SHA-256 digest to detect silent rug-pull schema mutations on reconnect. Explicitly review and re-approve changed schemas with `goodvibes mcp repin <server>`.
- **MCP Elicitation (`elicitation/create`)**: Enforces strict JSON-Schema validation over requested fields (`string`, `number`, `integer`, `boolean`, `array` with bounded formats) and resolves prompts through a 3-tier autonomous/owner/decline policy gate (`mcp-elicitation:<server>`), isolated from remote `mcp:<server>:<tool>` rules.
- **Pages of Tools (MCP Apps)**: When a tool of a server has a page of its own, **Show the page** stands at the call in the web app. The page gets what the tool was called with and what it answered, and follows the size and the theme of the web app. It runs in a frame of its own without access to the web app. When it wants to use a tool of its server, that goes through the same autonomy level and rules as a call of the agent. The pages of all connected servers can also be opened from the **Plugins** tab of the panel on the right.
- **Long Tool Calls**: A call has no time limit. It ends with the server's answer, when the server's process has ended or the connection to it is lost, or when you stop the reply; then the server is told. What a server reports about its progress is shown at the call. When it answers nothing any more, not even whether it is still there, the call says since when, and you decide whether to go on waiting.
- **Tool Names**: A tool is called `mcp:<server>:<tool>` everywhere in GoodVibes, also in rules and hooks, whatever letters the names have. Providers take fewer names, so a model gets the same tool as `mcp__<server>__<tool>`, or under a shortened name with a checksum when that is too long, has other letters or could mean two tools.
- **In Other Agent Programs**: Claude Code, Codex, OpenCode, Muse and ACP agents get these servers as well, in your conversations with them in GoodVibes. An OpenCode server that you run yourself has one list of MCP servers for all conversations in a folder. While a conversation of GoodVibes is open there, its servers are in that list under names such as `gv1_tickets`, where your own conversations in OpenCode see them too. Those can call them as well, and then OpenCode's own rules decide, not your autonomy level in GoodVibes. They go when the conversation closes, and your OpenCode settings stay as they are; OpenCode 1 keeps them in its list, switched off, until it ends. An OpenCode server on another computer or in a container gets them over the connection that GoodVibes opens to it. A terminal named "GoodVibes" is open there for that as long as such a conversation is. An OpenCode that can't open one, as on Windows, has to be 2.1.4 or newer. It waits for a call for 10 minutes at a time; the call runs on, and the agent asks for its result again. When its reply ends without that, the call ends as well. A proxy in front of the server has to pass WebSockets on; if they can't be brought there, the chat says why.
- **PolicyGate Enforcement**: Every MCP tool call passes through the same Autonomy Slider, System One / Jev decision gate, and exposure taint tracking as built-in tools.

### Running GoodVibes as an MCP Server

```sh
goodvibes mcp serve [--mode <mode> | --autonomy <level>] [--cwd <dir>]
```

---

## Skills, Hooks & Sandboxed Plugins

- **Skills (`SKILL.md`)**: Place reusable instructions in a project's `.goodvibes/skills` or `.agents/skills`, for that project only, or in `~/.goodvibes/v4/skills` for all projects, and discover/read them via `/skills` or `goodvibes skills`. A project's own skill takes the place of one with the same name for all projects. A skill whose file is gone is not offered and leaves the list. The `triggers` in a skill's header bring it up when your message contains one, however long the message is. `/pattern/i` is a regular expression of up to 256 characters without lookarounds. The list of skills names one that can't be used.
- **Hooks**: Configure lifecycle hooks (`pre-session`, pre/post tool execution) in **Work** → **Automation & Forges** → **Hooks**, or in `/hooks` in the terminal app; `goodvibes hooks` lists and removes them. The text of a hook that warns stands in the chat. A command or HTTP hook warns with `{"decision":"warn","reason":"…"}`.
  - **Input**: A command gets what it was called for as JSON on its standard input, always all of it: `stage`, `toolName`, `sessionId`, `summary`, `input` (what the tool is called with, or your message), and after an error `error`. An HTTP hook gets the same as the body of the request. The variable `GV_HOOK_INPUT` holds `input` too, but only up to 32 KB. For a longer one it is not set, so read the standard input.
  - **Time**: A hook runs to its end, however long that takes. The chat shows that it runs, and stopping the reply ends it. The list of hooks shows every one that runs, also those of plugins, and can stop it. If a hook may only take so long, set the seconds in its form or later in the list, or with `--timeout` in `/hooks add`. Before a tool or a reply, one of your own hooks that was ended, that you have stopped or that fails refuses it. For the hooks of plugins, see **Commands of Hooks** below.
  - **Other machines**: For an agent or a workflow step on another of your machines, the `pre-session` hooks of both machines run: those here before it is sent, those there before it begins.
- **Plugins & Capability Bundles (`@goodvibes/plugin-sdk`, `packages/tools-core/src/plugins/`)**:
  - **Deny-by-Default Capabilities & Content-Bound Trust Tiers**: Plugins declare capabilities across safe (`register.panel`, `filesystem.read`), limited (`register.command`, `register.tool`, `register.provider`, `register.hook`, `register.gateway`, `register.channel`), and high-risk (`filesystem.write`, `network.outbound`, `shell.exec`, `events:read`) sets. Trust grants (`untrusted`, `limited`, `trusted`) are bound to plugin content digests in `plugin-trust.json` so modifying code invalidates prior elevation. Set the tier in the settings' Plugins tab, with `Ctrl+T` in the terminal app's `/plugins`, or with `goodvibes plugin trust`.
  - **Worker-Isolated QuickJS-WASM Sandbox & Triple-Parser Macro Blocking**: Sandboxed plugins execute inside dedicated Bun Worker threads (`worker-proxy.ts` / `plugin-worker-entry.ts`) backed by QuickJS-WASM and a `SharedArrayBuffer` Atomics interrupt channel, keeping the main daemon event loop responsive even if a plugin spins synchronously. Plugins receive the virtual `@goodvibes/plugin-sdk`, **zero host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require` globals** (there are the JavaScript language itself, `console`, `atob` and `btoa`, but no `setTimeout` and nothing of a browser page), triple-parser import-macro blocking (`TypeScript` AST + `Bun.Transpiler.scanImports` + `@ast-grep/napi`), transitive relative-only import validation confined strictly inside the plugin directory, confined `goodvibes plugin build`, a **64 MiB** heap cap, **256 KiB** stack cap, **10 s** per-invocation interrupt deadline, and rate-limited host bridges. A whole number above 2^53 in a tool's arguments arrives as a BigInt, with all its digits; a tool can return one the same way.
  - **Plugin-Scoped Persistent SQLite KV Storage (`api.storage`)**: Every active plugin gets a namespace-isolated persistent key-value API (`api.storage.{get,set,delete,list}`) backed by the daemon's `plugin_kv_storage` SQLite table with per-plugin quotas (max 500 keys, 64 KiB per value, 2 MiB total per plugin) and automatic cleanup on bundle uninstall.
  - **Home Folder**: The commands a plugin or hook pack runs have a home folder of their own. What they write there is kept until you uninstall the plugin. A backup (`goodvibes backup`) holds it too, without cache folders such as `.cache`. The project and your programs are found in it under the same names as in yours; writing anywhere else is an error.
  - **Commands of Hooks**: The command of a plugin's or a hook pack's hook gets what it was called for as JSON on its standard input, always all of it. The variable `GOODVIBES_HOOK_PAYLOAD` holds the same up to 32 KB and is not set for more. The command runs to its end, unless the hook sets `timeoutMs`. You see it run and can stop it as any other hook. Before a tool or a reply, the hook refuses it when the command ends with 2, answers `{"decision":"deny","reason":"…"}` or writes more than 16 MB, and when you stop it. When the command fails in another way, runs out of its `timeoutMs` or can't start, a hook with `action: 'deny'` refuses it, and with any other hook the tool or reply goes on. These commands only run cut off from the network. Without a sandbox that can do that they don't run, and the lists of plugins and of hooks say so with the reason.
  - **Conditions of Hooks**: With `match`, a plugin's or a hook pack's hook runs only for what fits it, for example `"match": { "regex": "…" }`. A pattern looks through the whole text, however long it is. It is a regular expression of up to 256 characters without lookarounds. When one can't be used, the plugin's page and the notice after you switch it on name the hook and the reason.
  - **Signed & SHA-256 Pinned Bundles**: Package plugins, skills, hook packs, or policy packs as USTAR bundles with mandatory `--sha256` pinning (`MAX_BUNDLE_BYTES = 64 MiB`, symlink/path-traversal refusal) and Ed25519 manifest + code-digest signing and verification:
    ```sh
    goodvibes plugin init --id my-plugin --kind plugin
    goodvibes plugin build ./my-plugin --out ./my-plugin-dist [--bundle-npm]
    goodvibes plugin validate ./my-plugin-dist
    goodvibes plugin sign --dir ./my-plugin-dist --key ./ed25519.pem
    goodvibes plugin verify --dir ./my-plugin-dist --pubkey ./ed25519.pub.pem --require-code-digests
    goodvibes plugin bundles install <ref> --sha256 <sha256-hex> [--yes]
    goodvibes plugin trust my-plugin limited --dir ./my-plugin-dist
    ```
    A running service takes up an install, a removal or a change of trust at once.
  - **Stop and Load**: **Stop** in the row of a plugin, in the settings' Plugins tab, ends it. It stays stopped, also when you install or trust another one, until you press **Load** or **Load All Again**, or start the service again. **Load** also tries one again that did not start. In the terminal app `Ctrl+D` in `/plugins` does the same for the selected plugin; on the command line it is `goodvibes plugin unload <id>` and `goodvibes plugin reload <id>`. The row says why a plugin does not run.
  - **Live Reload, Opt-In Dev Hot Reload & Panels**: Reload plugins on the fly with `goodvibes plugin reload` or `/reload`, opt into debounced file-watch hot reload for local `limited` dev plugins via setting `plugins.devHotReload = true` (ignores `.git/`, `node_modules/`, swap files, and symlinks; never escalates `untrusted` or silently rebinds `trusted`; broadcasts `plugin.changed` so WebUI/TUI refresh live), and inspect or trigger plugin UI panels with `goodvibes plugin panel [<panelId> [actionId]]` or `/panels`. Several plugins can have a panel of the same name; then `<panelId>` is written with the plugin in front, `<plugin>:<panel>`. A panel shows all of what the plugin returns for it, up to 100,000 values and 4 million characters; a long table brings its next rows while you scroll.
  - **Log**: What a plugin writes with `api.log(level, message)` stands under "Log" in its row of the settings' Plugins tab, and in the terminal app beside the selected plugin in `/plugins`; Enter opens all of it. The view stays current while it is open. The last 200 lines of each plugin are kept, fewer of very long ones, and are still there after the service has restarted or crashed. They go when you uninstall the plugin.

### Building Plugins & Opt-In npm Bundling (`--bundle-npm`)

By default, `goodvibes plugin build <dir> [--out <outDir>]` bundles only local relative TypeScript/JavaScript modules inside `<dir>`, keeps `@goodvibes/plugin-sdk` external (injected as an immutable virtual module by QuickJS-WASM), produces a self-contained output directory with **zero `node_modules/` and zero symlinks**, and **rejects all bare npm specifiers fail-closed**. In an output directory that already exists, only files of an earlier build are replaced; anything else stays, and the build stops with the names if one of those files is in the way.

Style sheets the plugin imports (`import './panel.css'`, or `import styles from './panel.module.css'` for class names of its own) become one `index.css`, with the pictures and fonts of the plugin's own folder that they use written into it (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`, `.ico`, `.cur`, `.woff2`, `.woff`, `.ttf` and `.otf`). It is loaded with the plugin and applies to the pages its panels draw (`uiHtml`). Such a page may have 2 MB, and the style sheet does not count towards that. The limit is there because a panel makes its page while GoodVibes runs, and GoodVibes reads all of it before showing it: one without an end would hold up the service and the app. The scripts in such a page run, in the web app and in the desktop app, but it cannot reach the app around it. It loads nothing from outside: an address on the web is left out of the sheet, and the build says which one. For a plugin that was installed without a build, its log says so.

To bundle pure-JavaScript third-party packages installed locally inside the plugin directory, opt in explicitly with `--bundle-npm`:

```sh
# 1. Always disable install lifecycle scripts when installing third-party dependencies
cd ./my-plugin
npm install --ignore-scripts   # or: bun install --ignore-scripts

# 2. Bundle strictly from ./my-plugin/node_modules/ into a clean dist directory
goodvibes plugin build ./my-plugin --out ./my-plugin-dist --bundle-npm
```

**Confinement & Security Guarantees for `--bundle-npm`:**

- **Strict `<pluginDir>/node_modules/` Confinement (Zero Upward Walk)**: Bare npm specifiers (including scoped `@scope/pkg` and `@scope/pkg/subpath` plus `package.json` conditional `exports`, `browser`, `module`, `main`, and `index.*` fallbacks) resolve **exclusively** inside canonical `<pluginDir>/node_modules/`. GoodVibes never walks up into parent, workspace, or global `node_modules/`.
- **Symlink Escape Rejection**: Every package directory and resolved dependency file is canonicalized via `realpath` and verified to remain strictly inside `<pluginDir>/node_modules/` (and inside its package directory for `package.json` entry fields). Any symlink escaping `<pluginDir>/node_modules/` is rejected fail-closed.
- **Node/Bun Built-Ins & Native Addons Blocked**: `node:*`, `bun:*`, `bun`, bare Node built-in module names (`fs`, `path`, `child_process`, `crypto`, `http`, `https`, `net`, `os`, `vm`, `worker_threads`, `module`, `process`, etc.), and native/WASM addons (`.node`, `.wasm`) are refused fail-closed across direct and transitive dependencies.
- **Triple-Parser Import-Macro Guard on Every Transitive Dependency**: Every resolved file inside `node_modules/` passes `assertNoPluginImportMacros` (`TypeScript` AST + `Bun.Transpiler.scanImports` + `@ast-grep/napi`) **before** transpilation or bundling so a malicious dependency using `with { type: "macro" }` can never execute code on the host during `plugin build`.
- **One Size Limit, for the Plugin Itself**: All files of a finished plugin together may have up to **64 MB**, the same in the builder, `plugin validate`, the installer and at the start. Only what your code uses gets into it, so neither the number of files in a library nor its own size matters. The code and all it works with have to fit into the sandbox's **64 MiB** of memory as well; the builder tells you when the code alone is too much for it. A library that wants something the sandbox doesn't have can be built, and the plugin's row says what is missing when it doesn't start.
- **Supply-Chain Safety & Capability Inheritance**:
  - Always pass `--ignore-scripts` (`npm install --ignore-scripts` / `bun install --ignore-scripts`) when installing dependencies so third-party `preinstall`/`postinstall` hooks cannot run on the host.
  - Bundled npm code executes inside the plugin's QuickJS-WASM sandbox and **inherits all capabilities declared by the plugin manifest** once trusted/granted (for example, `filesystem.read`, `register.tool`, or `network.outbound` at `trusted` tier). Audit every bundled dependency accordingly.
