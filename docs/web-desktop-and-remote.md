# WebUI, Desktop App, Remote Access & Cluster Mesh

GoodVibes v4.4.0 shares **one React WebUI** (`apps/web`) and **one WebSocket client runtime** (`@goodvibes/client-runtime`) across the browser, installable mobile PWA (which updates itself, notifies the phone, and lets the agent ask it for a photo or its location when you allow that), and the thin Tauri v2 Desktop shell (`apps/desktop`).

---

## React WebUI, Seamless Local Auto-Connect & Tauri Desktop Shell

Launch the built-in web server directly from the daemon:

```sh
bun run build:web
goodvibes web --port 4878 --open
```

Or run the live Vite dev server alongside the daemon during development:

```sh
bun run dev:daemon
bun run dev:web
```

### Seamless Local Loopback Browser Auto-Connect

Opening **`http://localhost:4878/`** from a browser on the same machine connects automatically without manually copying bearer tokens (`http://127.0.0.1:4878/` works too, but browsers have no passkeys there):

- The daemon injects a per-process bootstrap token into the served local HTML (`<meta name="gv-local-bootstrap">`).
- The WebUI exchanges it via same-origin `POST /api/local-session` with the `x-goodvibes-local-bootstrap` header, `Sec-Fetch-Site: same-origin`, and strict loopback `Host` / `Origin` matching.
- Before the daemon mints an `HttpOnly; SameSite=Strict` session cookie, it looks up which program holds the other end of the connection. It has to be one of your own account that you started, also from a terminal in GoodVibes. Commands, programs and extensions that GoodVibes has started get no sign-in, and neither does a browser that comes in through an SSH tunnel ([more](security.md#per-principal-daemon-isolation--remote-access-appsdaemon-goodvibesrelay-protocol-mod-remote-access-mod-cloudflare)).
- When the page isn't let in by itself, run `goodvibes pair` in a terminal and enter the code it shows, or open the address it shows.

### Workspaces & 100% Web/Desktop Parity

- **Chat**: Answers as they are written, code in color, and files you attach. After an `@` you find every file of the project by any part of its path. Your message shows which of them went along with their text, and why one didn't. Pictures, PDFs and Office files go along as if you had attached them. The output of commands you typed with `!` in the terminal app opens below the message it went with. While the agent answers, `Enter` keeps your message for after the reply and `Ctrl+Enter` sends it into the reply; **Send Now** does that with one that waits. Approvals and requests for a secret stand in the chat that asks, and the list marks a waiting chat. You choose the model with how long it thinks, see the files of the chat, compare branches and the answers of several attempts, and put back what was shortened. A reply that failed has buttons to try again, take another model, sign in, or open the settings it has to do with.
- **Beside a Chat (`Ctrl+J`, then Chat)**: Shorten what the model reads and undo it, leave a message out for the model or give it another text in its place (**Take it back** undoes that), branches, [moving the chat to another computer or saving it as a file](#moving-and-saving-a-chat), rooms, and links that open the chat without a sign-in. A link begins with the address shown there: for other devices, enter the one they reach this computer at.
- **Side Panel (`Ctrl+J`)**: The agents at work under **Fleet**, the changes of all files, where you stage a file or a part of it, take it back, tell the agent something about it, and commit (with your [Git hooks](security.md#git-execution-hardening-goodvibesvcs-git) in a folder you trust) and the project's worktrees (removing one first shows which files, commits and submodule work are only in it), the pull requests, issues and checks of the project's repository on GitHub, GitLab, Forgejo, Gitea or Bitbucket, and the pull requests and work items on Azure DevOps, which load by themselves (another repository can be typed there, a new pull request begins with its title, and **Sign-in** takes the token and the address of a server of your own), terminals (what you start in one with `nohup` or take off its list with `disown` goes on when you close it, and when GoodVibes ends), and a preview of the dev servers that run here, which it finds by itself, [also when you look from another device](#previews-from-another-device).
- **Work & Automation**: Multi-repo workspaces, Git worktrees, tasks, the [usage history](providers-and-models.md#usage-history) of every program and machine, the checks of GitHub commits and pull requests it watches for you, GitLab, Forgejo, Bitbucket, Azure DevOps, Linear and Jira (your open issues first; look for others with words, a key or JQL), each with its sign-in on its own page, work contracts (**Change contract** rewords, drops and adds criteria and gives the contract new rounds; the agent can do it too, except for a contract it is working on. **Show Whole Failure** opens all of what a failed attempt ended with, and the next attempt is told the same. Each attempt shows the tokens and the cost of its conversation), the **Board** beside them (cards that you and your agents add, reword, move and delete; you can also take one and give it back. The agent reads the board and keeps track of its tasks there; it leaves cards that are taken or held back as they are. The board follows every change by itself, and a pull request or an issue can be put on it, held back when its text looks like instructions to an agent), plus **Automation** (schedules, workflows, watched files, triggers, hooks). Under the workflows stand all their runs, with why a step failed and what waits for your answer; the agent can look them up too. Before a workflow is deleted you see which schedules, triggers, hooks and other workflows still name it. Its history goes with it; a run that is not over goes on. A schedule runs once at a date and time, on days of the week, every so often, or by a cron line. **History** under a schedule or a trigger lists its runs and says why one failed. Under a trigger stand its commands that run now, each with **Stop**. A folder is watched with everything in it, however much that is, except `.git`, `node_modules` and `.goodvibes`. Under it stands how many files that are, and what can't be watched, with the reason. **Let schedules and watchers start** under **Schedules** and **Watchers** turns all of them off and on, on every machine of a group. What comes up while it is off is left out; afterwards each schedule goes on with its next time.
- **Library**: Memory (what GoodVibes remembers in every chat; an answer shows which memories it used, and **Run Consolidation** finds those that say the same: with very many, each run goes on where the one before stopped and says how many are left), Knowledge (**Read** opens an entry with its whole text, its other names, its links and when it was changed; so does a click on it in the map, which draws 60 entries and then 60 more at a time), Skills (with the **Proposed Skills** that GoodVibes drew up from your conversations, to take or turn down), Prompt Templates, and Bookmarks.
- **Personal**: Calendar (month by month, as far back and ahead as you like, each event with its place and notes), Mail, Dates (birthdays and other dates GoodVibes reminds you of, with the gifts you noted, and your plans), Check-ins, Payments (cards and purchases), Home Assistant, and what GoodVibes knows about you.
- **Places**: MCP Servers, Keys and Passwords (with a token for a service that can run on a server of your own, you enter the address of that server, and the token goes only there), Schedules, Channels, Remote Access (your devices, passkeys, the relay), Phone (what the agent can ask this device for), Keep Awake, and Machines: your group, Linked Computers, Tailscale, Cloudflare, Browser, Voice, 1Password, and SSH Hosts (a command there runs until it is done or you stop it, with its output as it comes, also while no app is open; a host whose key isn't known yet, or has changed, shows its fingerprint, and nothing runs there until you trust it. The keys stand in `~/.ssh/known_hosts`, as for `ssh`).
- **Settings**: Programs, providers with your keys and subscriptions, permissions, voice, modules and plugins, how the app looks, diagnostics (with sending the measurements to a program of yours that takes OpenTelemetry; a key you enter for it goes only to the server at that address), and the import from version 3.
- **Search and Actions (`Ctrl+K`)**: Finds every page and action of the app. It also finds chats by their title and by what was written in them, says how many messages match in each, and gets the rest with **Show more**.
- **Changes From Elsewhere**: What the agent, another device or the command line adds, changes or removes shows by itself in the page that is open, as does what a watched folder has found. The open list of the terminal app does the same.
- **Work That Takes Long**: Nothing you start ends after a fixed time. After some seconds a notice says what GoodVibes still works on and for how long, with **Stop**. Where the work can't be stopped, it says **Stop waiting**, and the work goes on. When the connection breaks meanwhile, the answer comes over the next one. If nobody can tell any more how it ended, that is what it says.
- **What Is Refused**: An entry GoodVibes refuses stays in its form. When you have typed something else there by then, or have left the page, it is shown with the reason and **Copy**. Keys and passwords have to be typed again.

The Tauri v2 Desktop shell (`apps/desktop/src-tauri`) wraps `apps/web` with strict loopback discovery, hardened CSP (`tauri.conf.json`), validated `goodvibes://` deep links, and zero duplicated UI logic.

### Packaged Desktop Install Images

GitHub Releases ship signed-checksum packaged Tauri v2 desktop install images alongside the CLI/daemon `.tar.gz` archives:

| Platform | Release Asset(s) |
| --- | --- |
| Linux (`x64`) | `goodvibes-desktop-v4-linux-x64.AppImage`, `goodvibes-desktop-v4-linux-x64.deb` |
| macOS (`arm64`) | `goodvibes-desktop-v4-darwin-arm64.dmg` |

On Linux both need version 2.39 of the C library (glibc) or a newer one, as in Ubuntu 24.04, Debian 13 and Fedora 40.

On a Mac, put GoodVibes from the disk image into the Applications folder. macOS doesn't open it the first time, because GoodVibes has no Apple developer account and Apple can't check it. When that has happened, open System Settings, then Privacy & Security, scroll down, click **Open Anyway**, and then **Open**.

Nothing else has to be installed: the app comes with its own GoodVibes service. You update both together [in the app](installation.md#updating). For sound and video, the AppImage brings files of Ubuntu that are under the GPL (FFmpeg with x264 and x265), while GoodVibes itself stays under the MIT license. With the `.deb`, `sudo apt install ./goodvibes-desktop-v4-linux-x64.deb` installs what they need as well.

Every desktop installer is hashed in the unified `SHA256SUMS.txt` release manifest and embeds the prebuilt `apps/web/dist` bundle with hardened CSP, native app icons, and scoped Tauri v2 IPC capabilities (`bun run desktop:bundle-check`). To build installers locally from a checkout after `bun run build:web`, run `bun run --cwd apps/desktop build:bundle`.

---

## Other Computers (Hosts)

**Hosts** in the menu of the terminal app (`Ctrl+K`, or `/hosts`) lists GoodVibes on your other computers. Choose one to go on there.

- **Add one**: `Ctrl+N` takes its address, such as `https://my-server.tailnet.ts.net`, and a pairing code, which `goodvibes pair` shows on the other computer. From one computer to another, GoodVibes uses only addresses that begin with `https://` or `wss://`, also in the network at home. [Tailscale Serve or a tunnel](#remote-access-e2ee-noise-nk-relay--tunnels) gives a computer one. `goodvibes pair --origin <address>` there shows a link with that address, which works in place of both address and code; with a Cloudflare tunnel, `goodvibes pair` does so by itself. When the computer can only be reached over a relay, paste the text that begins with `gvrelay1.` as well.
- **What it signs in with** is kept encrypted and goes only to the address it was given for. When the address changes, or the pairing was taken back on the other computer, choosing the host says so and asks for a new code. For a host with `tokenRef` `env:<NAME>` in `~/.goodvibes/v4/hosts.json` the key comes from that variable.
- **Default**: `goodvibes` opens on that host. It works in the same folder when the host has it too, and goes on with the last chat there when it hasn't. While the host can't be reached, the app opens on this computer and says why. It moves over as soon as the host answers, unless you have typed, sent, opened or chosen something by then; in that case it says that the host can be reached now. `--ssh`, `--standalone`, `goodvibes run` and the other commands stay on this computer.
- **Remove one**: `Ctrl+D`. That also takes back the pairing on the other computer if it can be reached.

The **desktop app** has a list of its own under **Hosts** in its settings, where **New Host** takes the same address and code. The list at the top of a window, the **Hosts** menu and the icon in the system tray bring the window in front to a host; the others stay where they are. The title of each window and the dot in the menus name the computer that the window is on, and say so when it isn't connected. New windows open on the default host by the same rule as the terminal app, and a window that is loaded again stays on its host. A window opened from another one opens on the same computer.

### Moving and Saving a Chat

**Beside a Chat (`Ctrl+J`, then Chat), Move** moves the open chat to a [linked computer](#remote-access-e2ee-noise-nk-relay--tunnels) or to one whose address and token you enter. The chat goes on there, and here it can only be read. In the terminal app, **Move or Save a Chat** in the menu (`Ctrl+K`) or at the top of the list of chats does the same, for the open chat or another one you choose.

- **What goes along**: all branches of the chat with their notes, the agents it has started and theirs, attached files of any size, what the model was given, messages that wait, and what you left out for the model. **With its branch and the changed files** also takes the commits and changes of its folders and its checkpoints. They come into a new worktree there, so that nothing in the project's own folder changes. The project has to be open there; if it isn't, you are told before anything is sent.
- **While it moves**: it begins as soon as nothing runs in the chat. The large part goes while you can go on working in the chat, and only what changed since then holds it up at the end. You see how much has gone. **Keep it here** stops it at any time.
- **A lost connection** costs only the piece that was on its way: the move goes on by itself when the computer can be reached again. After a stop or a restart, move the chat once more; what is there already isn't sent again for seven days. Of a repository that both have, only the commits go that are missing there.
- **What can't go along**, for example a file that was deleted here, is named in the chat on both computers.
- **When one of the two has GoodVibes 4.4.0 or older**, a chat goes in one piece of at most 64 MB, and without attached files of more than 16 MB. What stays behind is named.
- **Save this chat as a file** writes all of this into one file of any size, also of a chat that is running or closed: to keep it, or to take it to a computer that has no connection. **With the files and the Git history of its folders** makes it as large as the repositories; without it, the chat goes on with the files that are where it is taken in. Your home folder, user name and profile are left out of what was written, attached files and Git history are as they are, and passwords stay readable.
- **Take in a chat from a file** takes such a file with the version it was saved with or a later one, and a chat that was exported as JSON, which holds only its messages. The chat that is taken in is a new one, so that a file can be taken in as often as you like. **Stop** ends that, and the same file goes on from there.

---

## Multi-Host Connection Pool (`@goodvibes/client-runtime`)

`MultiEnvironmentConnectionPool` (`packages/client-runtime/src/pool.ts`) lets the WebUI, Desktop app, and CLI (`/hosts`) stay connected to multiple named GoodVibes daemons simultaneously:

- Maintains a **6-tier route selector** per host (`MultiRouteSelector`) dynamically updated from cluster membership and reachability probes across direct loopback, LAN, Tailscale, Cloudflare Zero Trust, SSH, and E2EE relay endpoints.
- Tracks host power states (`online`, `sleeping`, `offline`, `unknown`) and automatically skips sleeping or offline machines during connect and wake/resume cycles.
- Binds credentials strictly to each host's canonical endpoint identities so tokens and relay keys are never leaked across environments.
- Calls a computer that is reached over a relay by its own name, unless you saved it under another one.

---

## Pairing Devices, the Phone & Passkeys

- **On This Computer**: GoodVibes writes a key to `~/.goodvibes/v4/daemon.json` that only your account can read.
- **Pairing a Device**: **Places → Remote Access** in the app, **Remote Access** in the menu of the terminal app, or `goodvibes pair` shows a picture and a code that work once and for a short time. Scan the picture with the device, or enter the code there. Choose what the device can do: chat, answer approvals, and change settings. A device that may only use the chats shows the chats, their files and changes, and leaves out what it can't use; an approval is answered on this computer or on a device with full rights. The same page lists all paired devices, with a new name, notifications and **Remove** for each.
- **Every Sign-In Is You**: A message, steer or edit from a paired phone, a share link, SSO or a linked machine is your own. The session keeps its autonomy level, and your words do not count as untrusted content.
- **What the Agent Can Ask a Device For**: Under **Places → Phone**, opened on the device, you lend it to GoodVibes' own agent under a name, and decide what the agent gets: a picture from the camera or of the screen, the location, what was copied last, or that a notification is shown. Each is set to **Ask each time**, **Allow** or **Never**.
  - When a chat needs it, the agent asks the device by that name (`ask_device`, a tool it only has while a device is lent). "Ask each time" brings up the question on the device, with **Allow** and **Don't allow**.
  - It waits until the device is there and has answered, also when GoodVibes is restarted meanwhile. Stopping the reply ends the question on the device too.
  - Where an answer needs your passkey, the device shows what would be sent, with **Send** and **Don't send**.
  - **Stop it** takes a device back: there, under **Places → Phone** on another device, or in the terminal app under **Remote Access**. Removing a paired device does the same.
- **Passkeys**: **Places → Remote Access** makes and removes them, and says when GoodVibes asks for one before something is changed from another device (setting `remote.stepUpScope`):
  - `off`: never.
  - `relay`: when the device is connected through the relay.
  - `all-remote`: from every other device, however it is connected.
  - The last two can be chosen once there is a passkey, so that you don't lock yourself out.
  - What you change for several machines at once, such as a model's price, asks for the passkey of each machine that needs one. The question names the machine when it isn't the open one.
  - Only something you press or send brings up the question for your passkey. A list that needs it says so when its page opens, and a button there loads it. **Show more** at the end of a long one brings the next entries.
  - One change asks for it once, and the page then shows what has become of it without another question.
  - Importing a calendar file, and opening or saving a file of a mail, asks for the passkey once, however large the file is. While a PDF or a mail with pictures is open, its other pages and pictures follow without another question.
- **Per-Principal Isolation & Origin Validation**: Owner, paired device, restricted device, peer-link, and session-scoped principals are strictly isolated across HTTP, WebSocket, SSE, and RPC streams, with strict `Origin` checks on WebSocket upgrades and cookie logouts.

---

## Remote Access, E2EE Noise-NK Relay & Tunnels

Enable only the remote transport modules you need via `/modules` or **Settings → Modules**:

- **Zero-Knowledge E2EE Noise-NK Relay (`@goodvibes/relay-protocol`, `mod-remote-access`)**:
  - Connects remote browsers, phones, and laptops to a local daemon through an untrusted relay without exposing plaintext traffic.
  - Uses a Noise-NK-shaped handshake supporting both **P-256** and **X25519** key agreements, **`aes-256-gcm`** and **`chacha20-poly1305`** AEAD cipher suites, transcript- and counter-bound AAD on every frame for replay protection, and a deterministic **SAS verification code** (`channel.verificationCode`) to verify peer identity out of band.
  - A browser paired over the relay stays paired when the page is loaded again or closed, and opens with the connection used last. It keeps the pairing encrypted, with a key that cannot be read out of the browser. Signing out in the browser or removing the device in GoodVibes ends the pairing.
  - A device that you remove says so at once, in the web app, the desktop app and the terminal app. Nothing of that computer's chats stays on its screen, and what was typed for them there is deleted. A device that isn't connected at that moment learns it when it connects the next time.
  - A browser that signed in to another computer by its address stays signed in the same way. It keeps the token encrypted once that computer has let it in. A page opened over plain HTTP can't keep one, because browsers offer no encryption there, and says so.
  - Signing out also ends the pairing of a browser that was paired without a relay, and of every computer in its list of connections. Devices paired with a code from that browser stay paired. If a computer can't be reached at that moment, the browser tells it later: while the page is open, or when it is opened again.
  - Switch it on under **Places → Remote Access → Through a relay**: enter the address of the relay, then **Show the code for it** pairs a new device or lets a paired one connect that way. The same card says whether the relay answers, and ends a code. In the terminal app it stands under **Remote Access** in the menu.
  - A page that was opened over HTTPS, such as with Tailscale Serve, keeps all its parts in the browser. Away from that network it still opens whole and reaches the computer over the relay.
  - Self-host your own relay anywhere with:
    ```sh
    goodvibes relay serve --hostname 0.0.0.0 --port 4880
    ```
- **Cloudflare (`mod-cloudflare`)**:
  - **Places → Machines → Cloudflare** makes GoodVibes reachable under a name of your own domain. You give it an API token of your Cloudflare account; GoodVibes makes a key for itself with it that may do less, and doesn't keep yours. Then enter the name, and the email addresses that get in. GoodVibes makes the tunnel, the DNS record and the sign-in page at Cloudflare, and opens the tunnel with `cloudflared`, which has to be installed on its computer. **Switch off** closes the tunnel; what was made at Cloudflare can stay there or be deleted. [Previews of dev servers](#previews-over-cloudflare) get names of their own beside this one.
  - Below that are the tunnels of the account and where their names lead, the DNS records of the domain, the names Cloudflare asks for a sign-in at with who gets in there, and the Workers. All of them are listed, and all but the Workers can be added, changed and deleted. A new DNS record stands beside the others of its name; only a CNAME is changed, because a name can have just one. MX, SRV and CAA are written as in a zone file, such as `10 mail.example.com`. Records of other types, such as HTTPS or PTR, can be deleted, but not changed.
  - Supports **Cloudflare Access** Zero Trust policies with `RS256`/`ES256` Access JWT verification, coalesced JWKS caching, and redirect-safe `CF-Access-Client-Id` / `CF-Access-Client-Secret` service-token forwarding (preventing credential leaks across cross-origin or HTTP-downgrade redirects).
- **Tailscale (`mod-tailscale`)**: **Places → Machines → Tailscale** opens GoodVibes on your Tailscale devices with `tailscale serve`, lists everything on this computer that is open to them, closes one address without touching the others, also one under a former name of this computer, and lists those devices.
- **An address with a path**: The web app also opens below a path, such as `https://example.com/garden`, where another service already has the rest of the address. A proxy in front of GoodVibes takes the path off again before it hands a request on, as `tailscale serve --set-path=/garden` does. For single sign-on, the redirect address contains the path too.
- <a id="previews-from-another-device"></a>**Previews from another device**: When the page of GoodVibes comes from the computer the dev server runs on, and in the desktop app, the preview works there as it does on that computer: scripts, storage, a sign-in of the page's own, forms, streams, WebSockets and live updates.
  - In the desktop app it comes over the app's own connection to the other computer, over a relay too, so nothing has to be let through for it there. The app opens a port for it on the computer you sit at while the preview is shown. It has the number the dev server has at home if that is free here, or else the next free one, and keeps it. Only the app gets in there, not another browser.
  - In a browser, each dev server gets an address of its own, at a port of its own beside the one of GoodVibes (the next free one, such as `4879`), and keeps it, so that what its page has stored is there the next time. The port is opened when the preview is first asked for from another device, and lets in only a browser that GoodVibes has signed in and that may use its terminals. If the preview can't reach the port, it names it: a firewall has to let it through for your own network.
  - Over the https address of Tailscale nothing has to be let through: GoodVibes has Tailscale take the preview over https too, at a port of its own, and lists it under **Places → Machines → Tailscale**.
  - <a id="previews-over-cloudflare"></a>Over the name at Cloudflare that was set up in GoodVibes, each preview gets a name beside it, such as `gv-preview-1.example.com` beside `gv.example.com`, behind the same sign-in. GoodVibes adds one when all it has are taken, but only for a device that may change what is set up at Cloudflare. It says which one, and lists them under **Places → Machines → Cloudflare**, in what it made there. A dev server keeps its name; one that wasn't opened for a day gives it up when another needs one, and what its page had stored in the browser is then deleted. If the browser doesn't let Cloudflare sign you in inside the preview, the preview offers a tab of its own for that and opens afterwards.
  - The dev server sees a browser at `localhost`, as it expects. A second server that a page calls by its full address, such as `http://localhost:3000`, is looked for on the device you look from. Let the page call it by a path instead, with a proxy in the dev server.
- **Linked Computers (`mod-peer-links`)**: **Places → Machines → Linked Computers**, or **Linked Computers** in the menu of the terminal app, links this computer with another one that runs GoodVibes, so that chats can move there with the changes in their files. Each of the two gets a token that you enter on the other. The level you pick for a link is the upper limit for sessions started or handed over through it; sessions already on the machine keep their own level. A session you hand over goes on at the other machine's level. A lower level you set on the session goes with it, and so does the record of the websites and other sources it had read.

---

## Multi-Machine Cluster Mesh & Power Management

- **Cluster Mesh (`mod-cluster`)**: Connects multiple GoodVibes daemons into an authenticated multi-machine mesh featuring:
  - **Places → Machines** in the app, or **Your Machines** in the menu of the terminal app, makes a group, brings other machines into it and shows how each of them is linked. Making it shows the join key once; you need it for every machine that comes in. When the app is connected with both machines, one press brings the new one in. Otherwise the new machine shows a request that you paste on a machine of the group, and that one shows an answer that you paste on the new one.
  - Cryptographic group membership, sealed envelopes, key-epoch rotation, and revocation handling.
  - Leader election with fencing monotonicity and CRDT-based authority and configuration replication. A machine that joins brings its own `never-run` rules along; from then on the rules of all of them hold on every machine.
  - Every machine of the group takes work from the others by itself, from the moment it joins. **Takes work from the others** at a machine turns that off for all of them, until you turn it on again.
  - Live heartbeat health, capability-based job routing (`/cluster route <capability...>`), and remote dispatch. In the web app you choose the machine of a new agent or of a workflow step by its name, in the terminal app `/delegate --node <machine>` names the one of a new agent. With **Runs here if no such machine is free**, or `--fallback-local`, it runs on this machine when that one is not connected, is off or asleep or takes no new work, and you see why. An agent or a workflow step you send to another machine runs at the lower of the two machines' autonomy levels. When it or a workflow step waits for your answer there, you see that here, with the name of the machine. What an agent writes there arrives here while it writes, and it takes a message from the fleet like an agent on this machine. You stop, pause and resume it from here; a machine that can't be reached is told as soon as it is back. What had begun on another machine is never run a second time on this one. When GoodVibes is restarted there, an agent goes on where it left off and its session here says so, or says why it can't go on. When its machine can't be reached for long, the agent that started it goes on without it, and gets the result as a message when it arrives after all. A workflow step goes on there too, as it does after a restart on one machine, and the workflow waits for it as long as that machine is away. When you turn the link off, it goes on there: its session says so, and the answer arrives in it when the link is on again. An agent or a workflow step goes only to a machine that has the project open, which is recognized by its Git repository, wherever its folder lies there. A project without Git is the same when it has no Git there either and its folder is in the same place in the home folder, or has the same path outside of it. When you name a machine that doesn't have it, nothing starts, and you see which project to open there and which machines have it.
  - Schedules of every machine run once each, on the machine that leads the group when it has the project, otherwise on the machine you made them on. The history says when it was the leading one. The machine you made a schedule on has to be on when it is due.
  - A file watcher starts its work on the machine where the file changed. A failed CI check is repaired like a schedule runs: once, on the machine that leads the group when it has the project, otherwise on the machine that watches the branch. When several machines watch the same branch, one of them takes the failure, and it counts as an attempt on all of them. A repair you pause goes on when you resume it, and one you stop does not count as an attempt. When the branch fails again while the agent is still at work, the next attempt begins once it has ended, unless a newer run has passed by then.
  - A message from a chat channel, and the notice of a mail you wait for, is answered on a machine that has that channel or mail account set up. When several have the same one, a single machine answers: the one that leads the group if it is one of them, otherwise one of the others. When it goes off, the next one takes over within about 20 seconds, with the messages that came in meanwhile. Two machines that are not linked with each other settle this through a third one that is linked with both. A session stays on the machine it was begun on, so after a change the chat goes on in another session, which begins with what was said in the chat so far. When a machine goes off while it is at work on a reply, the chat is told that the reply goes on as soon as it is back; until then the other machine answers. While you update your machines one after the other, still only one of them answers. GoodVibes then takes some seconds longer to end on an updated machine, until the one with the earlier version has taken over, and says so. To end it at once, press Ctrl+C again or run `goodvibes service stop` a second time; what came in and has no answer yet is answered after the next start.
  - Links between all machines of the group that open by themselves and come back after a restart, a sleep, a lost connection or a change of address. It is enough that one of two machines can be reached by the other. A machine you disconnect stays disconnected until you connect it again. When something else than GoodVibes has its address by then, GoodVibes says so and stops trying there. Each machine tells the others where it listens, over a third one too, and an address is only used for the machine that signed it.
  - A machine that leaves the group, or is removed from it, is gone from all the others at once. One that was off hears of it when it is back, from any of them, whichever of the two can reach the other. Until then it still shows the group as it was, with the others as not connected.
- **Power Management (`mod-power`)**: Prevents OS sleep during long-running autonomous turns and fleet runs (`systemd-inhibit` / `caffeinate`) and reports battery/AC power state to the cluster and connection pool.
