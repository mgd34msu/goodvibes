# Telegram integration

Telegram support is a platform-owned daemon surface. A Telegram bot becomes a way to
send the daemon work from a phone and get replies back, without exposing the
daemon to the internet.

The adapter stays inactive until its surface settings enable and configure it:

```json
{
  "surfaces": {
    "telegram": {
      "enabled": true,
      "mode": "polling",
      "botToken": "goodvibes://secrets/goodvibes/GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN"
    }
  }
}
```

References:

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [getUpdates](https://core.telegram.org/bots/api#getupdates)
- [setWebhook](https://core.telegram.org/bots/api#setwebhook)
- [BotFather](https://core.telegram.org/bots/features#botfather)

## Two ingress modes, and which one you want

Telegram never pushes messages to a bot uninvited. The daemon has to establish
inbound delivery in one of exactly two ways, chosen by
`surfaces.telegram.mode`:

| Mode | How updates arrive | Needs a public URL? | Use when |
|---|---|---|---|
| `polling` | The daemon long-polls `getUpdates` | No | The daemon runs on a laptop, a home server, or anything behind NAT, the common case |
| `webhook` | Telegram POSTs to `/webhook/telegram` | Yes, public HTTPS | The daemon is already published at a public HTTPS address |

**The two modes are mutually exclusive.** Telegram answers `getUpdates` with
`409 Conflict` while a webhook is registered. The daemon enforces this rather
than assuming it: polling mode deletes any registered webhook before its first
poll, and webhook mode never starts a poll loop. Whichever mode is active is
logged at startup with the reason.

If you are not sure, use `polling`. It works everywhere, needs no inbound
firewall rule, no tunnel, and no certificate.

> **Note on the default.** `surfaces.telegram.mode` currently defaults to
> `webhook`. On a machine with no public HTTPS address that default cannot
> start, and the daemon will log an inactive-with-reason warning at startup
> pointing you here. Set `mode` to `polling` explicitly for a local daemon.

## Step 1: create a bot and get a token

1. Open Telegram and start a chat with [@BotFather](https://t.me/BotFather).
2. Send `/newbot`.
3. Give it a display name (anything) and then a username, which must end in
   `bot`: for example `my_goodvibes_bot`.
4. BotFather replies with a token that looks like
   `123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`.

The digits before the colon are the bot id and are not sensitive. Everything
after the colon is. Anyone holding the whole token controls the bot.

While you are in BotFather, two optional settings make the bot nicer to use:

- `/setprivacy` → **Disable** if you want the bot to see all group messages
  rather than only ones addressed to it. Leave it enabled (the default) for the
  safer behaviour, where the bot only sees `/commands` and replies aimed at it.
- `/setcommands` → paste the following so Telegram's UI offers them:

  ```
  start - Connect and show how to use this bot
  help - Show how to talk to the bot
  stop - Stop the current task
  ```

## Step 2: store the token

Store the token as a secret rather than pasting it into a settings file.
Settings writes to `surfaces.telegram.botToken` require a
`goodvibes://secrets/...` reference (resolved at use time); literal tokens
written directly through settings/config APIs are refused with
`CONFIG_SECRET_LITERAL` (or `SECRET_CONFIG_KEY` on HTTP `config.set`). Store a
literal token through `credentials.set`, the settings UI, or
`goodvibes-daemon config set`, which saves it to `SecretsManager` and writes the
reference:

```json
{
  "surfaces": {
    "telegram": {
      "botToken": "goodvibes://secrets/goodvibes/GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN"
    }
  }
}
```

The `TELEGRAM_BOT_TOKEN` environment variable is also honoured, and a
`telegram` entry in the service registry takes precedence over both.

Resolution order for the bot token:

1. Service registry: `telegram` or `primary`
2. `surfaces.telegram.botToken` (`goodvibes://secrets/...` reference)
3. `TELEGRAM_BOT_TOKEN`

### Which config file actually gets read

Every `surfaces.*` key, including all of `surfaces.telegram.*`, is daemon-owned
config. It does not matter which host's UI you set it from, `goodvibes-daemon`,
`goodvibes-agent`, or a TUI, the value is written to one shared file, the daemon
tier, and that is the only file the running daemon reads it from:

| What | Where it lives |
|---|---|
| Daemon-owned config (`surfaces.*`, including `surfaces.telegram.*`) | `~/.goodvibes/daemon/settings.json` |
| Secrets a daemon-owned key points at (a `goodvibes://secrets/...` reference such as the bot token or webhook secret) | `~/.goodvibes/daemon/secrets.enc` |

This used to be a real trap. A Telegram bot token set from `goodvibes-agent`
landed in the agent's own settings file, the daemon never read it, and the
setting reported success while changing nothing. That failure mode is closed.
Config ownership routes every `surfaces.*` key, and every secret one of those
keys names, to the daemon tier regardless of which client captured it, the
same rule that fixed the equivalent problem for Slack tokens, Google Chat
verification tokens, and payment card fields.

The one thing that still has to line up is the **home directory**. The daemon
tier is derived from `GOODVIBES_HOME` (or an explicit `GOODVIBES_DAEMON_HOME`
override), defaulting to the login home. If the process you use to set the
token and the process running the daemon resolve to different home
directories, different machines, different OS users, or one of them has
`GOODVIBES_HOME`/`GOODVIBES_DAEMON_HOME` overridden, they read and write
different daemon-tier files and the setting genuinely will not reach the
daemon. When that happens, set the token directly in the daemon's own
environment with `TELEGRAM_BOT_TOKEN`, or run the setting command against the
same home the daemon uses.

## Step 3: enable the surface

### Polling mode (no public URL)

```json
{
  "surfaces": {
    "telegram": {
      "enabled": true,
      "mode": "polling",
      "botToken": "goodvibes://secrets/goodvibes/GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN",
      "botUsername": "my_goodvibes_bot"
    }
  }
}
```

That is the whole setup. On start the daemon deletes any stale webhook, begins
long-polling, and logs:

```
Telegram ingress active  mode=polling  reason=long-polling Telegram getUpdates for bot 123456789 (no public URL required)
```

Polling holds one HTTP request open against Telegram for up to 25 seconds at a
time, so it is close to idle when nothing is happening. It is not a busy loop.

### Webhook mode (public HTTPS required)

Webhook mode needs an address **Telegram's servers** can reach. That means:

- `https://`: Telegram will not deliver to plain HTTP.
- A publicly resolvable hostname. `localhost`, `127.0.0.1`, `192.168.x.x`,
  `10.x.x.x`, `172.16–31.x.x`, and `*.local` are all rejected up front, because
  registering a webhook Telegram can never deliver to produces a surface that
  looks configured and silently receives nothing.
- A valid certificate.

Configure it with the daemon's public base URL and bot token:

```json
{
  "web": { "publicBaseUrl": "https://daemon.example.com" },
  "surfaces": {
    "telegram": {
      "enabled": true,
      "mode": "webhook",
      "botToken": "goodvibes://secrets/goodvibes/GOODVIBES_SURFACES_TELEGRAM_BOT_TOKEN"
    }
  }
}
```

On start the native daemon calls `setWebhook` with
`{publicBaseUrl}/webhook/telegram` and a fresh private registration credential.
Telegram returns it in the `x-telegram-bot-api-secret-token` header. Registration
must be acknowledged before the credential is accepted; stopping or replacing
the original session retires it. It is not stored in product settings or logs.
Payment replies additionally verify the original bot through `getMe` and match
the actual notification receipt; the header alone does not establish its account.
See the [Bot API webhook contract](https://core.telegram.org/bots/api#setwebhook).

Embedders without the native account owner, and external credential resolvers
without a local currentness fence, retain configured-secret ingress. For those
set `surfaces.telegram.webhookSecret` to a secret reference (or use
`TELEGRAM_WEBHOOK_SECRET`). An unresolved or absent credential refuses requests.
This compatibility path supports ordinary channel traffic; it does not establish
native payment account proof. Use paired Payments controls to answer purchases.

If you need webhook mode but have no public address, put a tunnel in front of the
daemon (Cloudflare Tunnel, Tailscale Funnel, ngrok, or a reverse proxy on a VPS)
and set `web.publicBaseUrl` to the tunnel's public HTTPS URL. Or just use
`polling`, which is what the tunnel is working around.

## Config keys

| Key | Default | Purpose |
|---|---:|---|
| `surfaces.telegram.enabled` | `false` | Enables the Telegram surface. Nothing runs until this is true. |
| `surfaces.telegram.mode` | `"webhook"` | Ingress mode: `polling` or `webhook`. See the note above about the default. |
| `surfaces.telegram.botToken` | `""` | `goodvibes://secrets/...` reference to the BotFather token (literal tokens in direct settings writes are refused with `CONFIG_SECRET_LITERAL`; store via `credentials.set`, the settings UI, or `goodvibes-daemon config set`). |
| `surfaces.telegram.webhookSecret` | `""` | Configured-secret ingress for embedders/external resolvers. Native registration manages its own credential. Webhook mode only. |
| `surfaces.telegram.botUsername` | `""` | The bot's `@name`, used for mention matching and `/command@bot` handling in groups. |
| `surfaces.telegram.defaultChatId` | `""` | Chat, group, or channel id used for outbound delivery when no route binding applies. |
| `web.publicBaseUrl` | `""` | The daemon's public base URL. Webhook mode builds the delivery URL from it and needs it set to an HTTPS address Telegram can reach. |

Environment fallbacks: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`.

## Talking to the bot

In a **direct chat**, every message you send is a task. Just type it.

In a **group**, the bot only acts on messages addressed to it:

- `/goodvibes check the build`: the `/goodvibes` prefix is stripped, and
  `check the build` becomes the task.
- `@my_goodvibes_bot check the build`

Standard Telegram commands are handled as onboarding and never dispatched as
work:

| Command | Behaviour |
|---|---|
| `/start` | Binds the chat as a route and replies with usage. This is what Telegram sends when a user taps **Start**. |
| `/help` | Replies with the same usage summary. |
| `/stop` | Explains how to cancel a running task and how to disconnect the surface. |

While a task is running:

- `status <id>`: progress
- `cancel <id>`: stop it
- `retry <id>`: run it again after a failure

## Verifying it works

1. **Check the startup log.** The daemon logs exactly one of:

   - `Telegram ingress active  mode=polling …`
   - `Telegram ingress active  mode=webhook …`
   - `Telegram ingress is not receiving messages  reason=…`

   The third one names what to fix. A configured surface never fails silently.

2. **Send `/start` to your bot.** You should get the usage reply back within a
   couple of seconds. This exercises the full inbound path, Telegram to daemon,
   route binding, and the outbound reply, without spawning an agent.

3. **Send a real task**, for example `what is the current git branch`. You
   should see the agent spawn in the daemon log and a reply in the chat.

4. **Webhook mode only.** Ask Telegram what it thinks is registered:

   ```bash
   curl -s "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
   ```

   `url` should be your `{publicBaseUrl}/webhook/telegram`, `pending_update_count`
   should be near zero, and `last_error_message` should be absent. A populated
   `last_error_message` is Telegram telling you exactly why delivery failed,
   usually a certificate or DNS problem.

5. **Polling mode only.** `getWebhookInfo` should show an empty `url`. If it
   does not, something re-registered a webhook and polling will report a
   conflict.

## Troubleshooting

**Nothing happens when I message the bot.**
Check the startup log first. If it says the ingress is inactive, the reason names
the setting to change. The most common cause is `mode=webhook` on a machine with
no public URL. If the token was set from a different host than the one running
the daemon, and the two do not resolve to the same home directory (see "Which
config file actually gets read" above), the daemon never saw it either.

**`409 Conflict: can't use getUpdates method while webhook is active`.**
A webhook is registered for this bot, so polling cannot run. The daemon clears it
automatically and retries. If it cannot clear it after several attempts, the
channel status turns `degraded` with a reason that says so, and polling keeps
retrying so it resumes by itself once the webhook is gone. That usually means a
second process (another daemon, or an old deployment) is re-registering the
webhook against the same bot token. One bot token supports exactly one ingress.

**Status says `degraded` while polling is running.**
Polling is alive but nothing is arriving: the last three polls failed (network,
Telegram errors, or another process polling the same token), or polling is
blocked by a conflict. The reason names which. One poll that succeeds returns
the status to `healthy`. The ingress status also carries a `kind` that says what
it is doing about receiving: `receiving`, `blocked`, `retrying`, `stopped` (stopped
on this node, on purpose) or `inactive` (cannot receive until a setting changes;
the reason says which).

Receiving stops for good only when Telegram rejects the bot token. Any other
failure (a payment receive record that cannot be saved, a payment reply that
cannot be archived, a malformed answer from Telegram or an intermediary) shows
`retrying` with the reason and when it resumes, and polling resumes from the
last processed update on a growing delay of up to a minute. The `start` account
action (`telegram_account_action start`) restarts receiving at once.

**Webhook registration failed.**
Registration is retried with a growing delay, up to a minute apart, for as long
as the surface is enabled in webhook mode, and the status says `retrying` with
the reason; the tunnel or public address coming up later is enough. A rejected
token is not retried; fix the setting it names. Any settings change restarts
registration at once.

**Webhook registered, but messages do not arrive.**
Once a minute the daemon asks Telegram (`getWebhookInfo`) whether its
deliveries reach the daemon. A new delivery error, a growing queue of waiting
updates, or a different registered address turns the status `blocked` and the
channel `degraded` with Telegram's own reason, which raises the dead-channel
alert on another channel. The next clean reading clears it.

**`401 Unauthorized`.**
The token is wrong, revoked, or has stray whitespace. The daemon stops polling
immediately instead of retrying, because retrying cannot fix it. Get a fresh
token from BotFather with `/token`. Saving the corrected token, in settings or
in the secret store, restarts ingress; no daemon restart is needed. When the new
token belongs to a different bot, the daemon looks up that bot's username and
replaces the old one in `surfaces.telegram.botUsername`.

**The bot ignores me in a group.**
Either address it explicitly (`/goodvibes …` or `@yourbot …`), or turn off
privacy mode in BotFather with `/setprivacy`. With privacy mode on, the default,
Telegram does not even deliver ordinary group messages to the bot.

**Messages sent while the daemon was down.**
Telegram retains undelivered updates for at most 24 hours, and polling picks up
that backlog on the next start. The read cursor is persisted at
`.goodvibes/goodvibes/channels/telegram-offset.json`, so a restart resumes
from each bot's own saved offset. Switching bots does not reuse or overwrite the
other bot's cursor. The account ID partitions the queue; it does not authorize
an incoming message or payment answer.

The cursor is saved after each processed update. Telegram itself forgets an
update once the next poll confirms it, so the saved offset only keeps a restart
from processing the last updates again. An unreadable or damaged cursor file is
moved aside (with a `.why` note beside it) and polling starts without an offset:
Telegram then sends everything it has not had confirmed, so nothing is lost and
at most the last batch is processed twice. A cursor save that fails is logged and
polling continues; the next save writes the newer offset. A second program
polling the same bot is reported by Telegram itself (409) and handled as
described under conflicts above.

A cursor saved by an earlier version (version 1) names no bot. At start the
daemon binds it to the bot recorded in `surfaces.telegram.discoveredBotTokenId`,
which is the bot that version last polled for, keeping the saved offset. Only
when no bot was ever recorded does polling wait (status `blocked`) for your
review: in WebUI, open **Settings → Channels & Mail** (Telegram cursor recovery) and
choose **Review saved Telegram cursor**; TUI and Agent provide the same
confirmation at **Telegram's reading position** (`c` on the Channels tab of Mail,
calendar and channels). With polling enabled and a
locally stored bot credential, the daemon verifies the selected bot through
Telegram. Confirm only if that saved position belongs to the displayed bot:
choosing the wrong bot can skip its waiting messages. Confirmation preserves the
saved offset and restarts polling. The preview expires after five minutes, and a
confirmation is refused when the saved file changed since the preview.

Native installs publish the new reader requirement before
writing account-bound cursors, so an incompatible binary cannot be restored.

A cursor alone is not a message archive or proof that replies survived an
outage. Native payment recovery links its original pre-notice polling span to
its encrypted reply archive and drains through the same account's held cursor.
Archive publication precedes provider confirmation. Recovery keeps covered
original deadlines and re-notifies only uncovered actual recipients.

This relies on exclusive native custody of that bot's receiving token. Telegram
cannot retrospectively disclose an unrelated consumer that drained updates
while the daemon was down. Observed conflicts, webhook transitions, scoped
gaps, a cursor file that could not be read, clock regression or retention loss invalidate the
span. Webhook identity and a `backfillable` flag do not provide absence evidence.
See [payment restart behavior](payments.md#861-a-window-interrupted-by-downtime-is-keyed-on-delivery-not-on-uptime).
The corresponding runtime regression checks have been authored and remain
pending execution during release qualification.

**Switching from webhook to polling (or back).**
Just change `surfaces.telegram.mode` and restart. The daemon reconciles the
Telegram-side registration for you, and does not drop pending updates when it
removes a webhook.


## Explicit owner review of delegated messages

A selected delegated route holds each external message for the owner's
explicit review decision (the owner configures it from an app on the daemon's
own machine or from a paired device). The owner chooses the original message's memory
lifetime and the metadata record's retention period. Approving review does not
start work. Closing the review, changing the configured owner or route, expiry,
or leaving the workspace releases access to the retained original.

Review metadata records the owner identity and granted scopes without storing
a bearer token or the original message. A restart can display that metadata but
cannot recover the original message or its approval capability. Older saved
review records remain readable by their matching owner.

### Using it

From the terminal app or the Agent: Waiting for you (the menu, Ctrl+G then m),
its Telegram tab, which lists what waits for you and the review queue and reads
again by itself when one changes. The owner acts there; the model may only
list and look up:

| Key | What it does |
| --- | --- |
| `h` | Hold a chat's messages for you: a form for the chat id (chatId/threadId for one topic), the bot, how long each message waits and how long the chat is held |
| `y` on a waiting message | Accept it for review |
| `n` on a waiting message | Refuse it; its original is released |
| `o` on a message in the queue | Show its original (and mark the review read) |
| `c` on a message in the queue | Close the review (asks first: it cannot be undone) |
| `x` on a message in the queue | Capture no new messages under its configuration; the chat stays held |
| `b` on a message in the queue | Return the chat to normal handling |
| `i` | Where a message stands |

Holding a chat takes how long a waiting message stays in memory (default 1h)
and how long the configuration lasts (default 7d); accepting takes how long the
original stays readable (default 1h, and it must end before the configuration
does) and how long the review row is kept (default 7d). Times are written
`90s`, `30m`, `2h` or `7d`. The same acts are the capabilities
`telegram.configure`, `telegram.approve` (`message`, `keep`, `record`),
`telegram.deny`, `telegram.read`, `telegram.cancel`, `telegram.revoke`
(`configuration`), `telegram.release` (`chat`, a chat id or a configuration id),
`telegram.status` and `telegram.list`, for a script or an outside agent;
a message is named by the short id `telegram.list` prints.

In the web UI the same actions are under Settings, Channels & Mail,
"Telegram delegated intake".

Reading an original marks its review as read, so the queue shows which
messages are still unread. A selected chat is not answered normally until it is
released, even after its configuration ended or the daemon restarted: release
it from Waiting for you's Telegram tab (`b`, or `telegram.release` with its
chat id; the web UI's "Release this chat").
Agents and scripts use the same `inbound.telegram.*` methods
(`configure`, `decide`, `list`, `status`, `read`, `cancel`, `revoke`,
`release`); a refused command answers `outcome: "held"` with a `reason`, a
`message` and a `nextStep`.

Native installations declare support for the explicit-owner receipt format
before saving it. Updating or rolling back to a binary that cannot read that
format is refused; choose a compatible build instead.
