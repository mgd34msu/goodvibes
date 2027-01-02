# Design Choices and Their Reasons

Some things in GoodVibes look unusual at first and are meant that way. This page names them, says why they are so, and what you can set when you want it otherwise.

---

## How Much the Agent Does by Itself

### Without a decision model `medium` asks you, and `high` acts like `max`

At these two levels the decision model is what decides. While none is set, or the one you set doesn't answer, `medium` asks you about everything but reading. At `high` the agent's actions run without a card. The `never-run` list and your own deny rules refuse at both.

- **Why**: `medium` is the level you begin with, and it promises that what is unsure is put to you. Without a model everything is unsure. Whoever picks `high` has said that the agent is to decide alone, and asking about everything would be the opposite of that.
- **How you notice**: The level below the message box of the web app and in the bottom line of the terminal app says so, and so does each card. When a model you have set fails, a red line in the chat says why.
- **What you can set**: A decision model, in the web app under **Settings → Permissions → Decision model**, in the terminal app under **Decision Model** in `/settings`. Without one, `high` or `max` lets the agent work without asking. See [Without a decision model](autonomy-and-permissions.md#without-a-decision-model).

### One level for all chats

The autonomy level you pick in a chat counts for every chat that has none of its own, and for the agents those chats start.

- **Why**: The level says how far you trust the agent on this installation. With one level per chat you would have to remember which chat has which, and a new chat or an agent could do more or less than you expect.
- **What you can set**: A chat started with `--autonomy` or `--mode` keeps its own level, and what you pick in it counts for that chat only. See [6-Stop Autonomy Slider](autonomy-and-permissions.md#6-stop-autonomy-slider).

### One key answers a card

In the terminal app, `y` approves once and `n` denies, without `Enter`.

- **Why**: The agent waits for the answer, and your hands are on the keyboard. An answer you give many times a day should take one key.
- **What keeps it from happening by accident**: The keys count only while the message box is empty, and only once the card has been on the screen for 0.6 seconds. What allows more than this one action (`a`, `w`, `A`) needs a second press. `Enter` alone never approves. A message that begins with `y` or `n` does count as an answer while a card is open and the box is empty, so answer the card first.

### `Enter` trusts a folder you open

The question "Do you trust the folder …?" has Yes as its answer when you press `Enter`.

- **Why**: You opened the folder yourself, and nearly always it is your own project. Before you answer, GoodVibes runs nothing that lies in the folder and takes no settings from its `bunfig.toml`, `.env`, `tsconfig.json` or `package.json`.
- **What it does**: In a folder you trust, GoodVibes' own agent follows its `AGENTS.md` or `CLAUDE.md`, its skills are on, and its Git hooks run when you commit.
- **What you can set**: Answer `n` in a folder you don't know. You are asked once for each folder, and the answer counts in all your windows, browsers and devices. In the web app you can change it in the side panel, under **Chat**, **Folders**. `goodvibes untrust <folder>` takes the trust back at any time.

---

## What the Model Gets

### Passwords in files and command output stay readable

The agent reads a password, key or card number in a file, a page or the output of a command as it is. Only logs, telemetry and support bundles are cleaned.

- **Why**: A password that is replaced by `[REDACTED]` can't be used for what you asked, and a file the agent writes back would hold the replacement instead of the password.
- **What to know**: The chat and its exports hold the same text, so treat an export as you treat the chat itself. The keys you store in GoodVibes are never handed to the agent. See [Passwords & Keys](security.md#passwords--keys-readable-in-your-work-hidden-in-logs-goodvibesredaction).

### The agent has 33 tools, and not every model gets all of them at once

GoodVibes' own agent has 33 tools after the installation and about 100 with every optional module switched on. [Here is the list](providers-and-models.md#the-tools-of-the-agent). How much of it stands in a request depends on the model:

| Model | What it reads with each request |
| --- | --- |
| Claude from 4.5 and GPT from 5.4 on, at Anthropic, OpenAI, Google Vertex AI and Amazon Bedrock | The tools nearly every task needs, and one line about each of the others. It loads those when it needs them. |
| Models that take in little at once, such as most on your own computer | All of them, most in a short form: a sentence and what the tool takes, without explanations. When not even that fits, it gets the names of the rest and looks one up before it uses it. |
| Every other model | All tools that are on. |

- **Why all tools are there**: An agent can only do what it has a tool for. Nobody has to choose tools before a chat, and no task fails because one was left out.
- **Why some models get all of them at once**: Only the providers of the first row can add a tool in the middle of a chat without reading all of it anew at the full price.
- **Why that costs little**: The list stands at the very beginning of each request and stays the same for the whole chat. Providers with a cache recognize it and charge a small part of the normal price for it. A tool that comes later is added at the end of the list, so that what stands before it is still recognized.
- **What you can set**: Switch off the modules you don't use, and their tools are no longer in the request. `/context` shows how many tokens each part takes.

### GoodVibes sends requests while you pause

While you read or do something else, GoodVibes' own agent has Anthropic, OpenAI or Google read the chat once more every few minutes. These requests count as usage, and no answer is written.

- **Why**: The providers forget a chat after some minutes, and then your next message pays the full price for all of it. Reading it once more costs a tenth of that or less.
- **When it ends**: As soon as going on would cost more than your next message saves. See [A chat stays ready while you pause](providers-and-models.md#keeping-a-chat-ready).
- **What you can set**: Switch it off under **Settings → Programs → Chats Kept at the Provider** in the web app, or under **Models** in `/settings` of the terminal app.

---

## Where Things Run

### GoodVibes' own agent runs inside the service

All chats with GoodVibes' own agent share one process, the service. Its commands run in processes of their own, in the sandbox.

- **Why**: A chat starts at once and takes little memory, and it reads your memories, skills and history directly. See [Single-Daemon In-Process Execution Model](architecture.md#single-daemon-in-process-execution-model).

### Commands also run where there is no sandbox

On a computer without bubblewrap, Landlock or Seatbelt, the agent's commands run without a sandbox.

- **Why**: GoodVibes is to be of use on every computer, also one on which you can't install anything.
- **How you notice**: The output of each such command begins with a warning that says so.
- **What you can set**: A [managed policy](autonomy-and-permissions.md#managed-policy--remembered-permission-rules) can require the sandbox. Then a command that can't have one is refused. What may only run without network access is always refused there.

### Claude Code, Codex and the others run without GoodVibes' sandbox

- **Why**: They are to work in GoodVibes exactly as they do in your terminal: with your settings, your sign-in, and their own sandbox and questions. A second sandbox around them would break what works there.
- **What you can set**: A managed policy that requires containment puts them into GoodVibes' sandbox. See [OS Process Containment](security.md#os-process-containment-goodvibessandbox).

### A signed plugin catalog can be signed by anybody until you name publishers

- **Why**: There is no office that knows all publishers of plugins. The signature proves that nobody changed the catalog after it was signed, and GoodVibes shows the fingerprint of the key, so that you can compare it with the one the publisher names.
- **What you can set**: Enter the fingerprints you trust in the field **Fingerprints of the keys you trust** before you load a catalog in the web app, or keep them in the setting `plugins.catalog.trustedPublisherFingerprints`, which goes for the command line too. Every other publisher is refused then, and so is a catalog without a signature.

---

## The Screens

### What is switched off is not shown

Mail, the calendar, memory, skills, schedules and 33 other parts of GoodVibes are off after the installation. What is off has no page, no row in a menu, no search result and no command. The page comes as soon as you switch the part on. You see all 38 parts, and switch them on and off, in the web app under **Settings** → **Modules** and in the terminal app with `/modules`.

- **Why they are off**: What you don't use runs nothing and adds no tools to the requests.
- **Why they are not shown**: A page for something that is off only leads to a dead end. What you see is what works.
- **What is left**: Your assistant is offered until you set it up for the first time, because setting it up is what switches it on. A command that you type although its part is off tells you where you switch it on. In a shell, one that makes something, such as `goodvibes memory save`, switches its part on and says so.
