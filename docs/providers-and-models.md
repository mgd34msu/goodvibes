# Providers, Models & Subscriptions

GoodVibes v4.7.2 supports **54 built-in native providers**, custom user-defined providers (`~/.goodvibes/v4/providers.json`), live model catalog discovery, local loopback runtimes, **same-tier multi-provider synthetic failover pools**, native subscription OAuth, and **6 additional drivers** behind one unified `AgentDriver` interface (7 drivers total).

---

## Live Model Catalog & Provider-First `/model` Picker

`ModelCatalogService` (`packages/driver-native/src/model-catalog-service.ts`) keeps the catalog current automatically:

1. **`models.dev` live sync**: Fetches `https://models.dev/api.json` with a 24-hour TTL, `ETag` / `304 Not Modified` revalidation, and an atomic disk cache at `~/.goodvibes/v4/cache/model-catalog.json`.
2. **Parallel live `/models` discovery**: Queries configured providers (OpenAI-compatible `/models`, Anthropic `/v1/models`, Gemini `/v1beta/models`, OpenAI Codex `/codex/models`, AWS Bedrock, Google Vertex AI) and caches per-provider results under `~/.goodvibes/v4/cache/provider-models/`.
   Subscriptions (`openai-codex`, `github-copilot`, `qwen-token-plan`, `xiaomi-token-plan`, `zai-coding`, `kimi-code`, `opencode-go`) show only the models the service lists for your account. When the list cannot be read, you see your account's last list, or the reason and a way to sign in or ask again.
3. **Local loopback runtime probing**: Discovers running local models on **Ollama** (`127.0.0.1:11434`), **LM Studio** (`127.0.0.1:1234`), **llama.cpp** (`127.0.0.1:8080`), **vLLM** (`127.0.0.1:8000`), and **SGLang** (`127.0.0.1:30000`) (`free` / local tier — never misclassified as paid subscriptions).
4. **On-demand refresh**: Press `Ctrl+R` inside `/model` or `/providers`, or click **Refresh** in the model picker of WebUI / Desktop.

A list is read whole, however long it takes, as long as something still comes; the lists of the other providers are there meanwhile. Where one could not be read, the picker shows its last list, or the models GoodVibes knows of, and says why. The same goes for prices and sizes when `models.dev` could not be read.

### Keys

A provider has one key or one sign-in; a new one takes its place. Keys are typed in under **Settings → Providers** or in `/providers`, with `/login` and the ID of the provider, such as `/login openai`, or with `goodvibes auth set openai` in the shell, and stored encrypted. A model server on this computer, such as vLLM, can have one as well. When a provider refuses its key or allows no more requests for now, the lists there say `refused` or `rate limited until …` beside it, and so does `goodvibes providers`. After a short rate limit GoodVibes waits and asks again by itself.

A key can also be in the environment GoodVibes was started with, as `OPENAI_API_KEY` for example. For models, GitHub and web search it comes before a stored one of the same name: the stored one counts once GoodVibes is started without the variable. The apps say so where you enter such a key and after you saved it, and the row of a provider names the variable or says that its key is stored in GoodVibes.

The address of a provider can be set where GoodVibes is started, as `ANTHROPIC_BASE_URL` for example. Its key is used there, whether it is stored or in the environment.

Amazon Bedrock and Anthropic on Google Vertex need more than a key: a region, and Google Vertex also the ID of your Google Cloud project. Both are entered in the same place, under **Set it up** in the web app and with `Enter` in `/providers`. Under each field stands what is used now. What you enter there comes before the variables that other programs read as well (`AWS_REGION`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_PROJECT` and so on). Without either, the region is `us-east-1` or `global`, and the project is the one of the Google Cloud sign-in on this computer, if you use that and not a token. While the project is missing, or what was entered can't be a project or a region, the provider isn't ready, and its row and a failed reply say why. **Connection Settings** under the reply leads there, in the terminal app **Open the connection's settings**.

### Connections to Your Own Proxies and Model Servers

A proxy (LiteLLM and others) or a model server of your own is a connection. In the web app connections are under **Settings → Providers → Connections**, in the terminal app at the top of `/providers`. **Add a connection** needs an address on this computer, in your network or on the internet, and a key if the server wants one:

- The address may be written short (`localhost:4000`) or copied from an example request. GoodVibes finds out the format (OpenAI, Anthropic or Gemini) and adds `/v1` where it is needed.
- A connection is saved at once, also when its server is off. GoodVibes then reads the list of models of the address. Until that is done the connection says that it is being checked, afterwards how many models it has, or why they could not be read. A server that was off is asked again when GoodVibes starts, when its models are read for the model picker, and with **Test**. Type in the names of the models if there is no list.
- Its models are in the model picker at once, as `<id>/<model>`. The id is made from the name when you add the connection and stays when you change the name.
- **Test** asks the server whether it answers and takes the key. **Stop** ends a test that takes too long. **Edit** and **Remove** are beside it. Removing one deletes its key. Conversations with its models stay. When you open the settings from such a conversation, they say that its connection is not set up here and offer to add it.
- The key is stored encrypted, not in the file. It stays when you change the address.

The agent lists connections with `connections_list`, and adds, changes and removes them with `connections_change`. The second one counts as a network action at your autonomy level.

### The File of the Connections (`~/.goodvibes/v4/providers.json`)

Connections are kept in `~/.goodvibes/v4/providers.json` (JSON array or `{ "providers": [...] }`). You can also write them there yourself. They then show up in the settings, and fields GoodVibes does not know stay as they are:

```json
{
  "providers": [
    {
      "id": "my-gateway",
      "displayName": "Internal Model Gateway",
      "protocol": "openai",
      "baseUrl": "https://models.example.internal/v1",
      "apiKeyEnv": "MY_GATEWAY_API_KEY",
      "defaultModels": ["my-gateway/coder-large"]
    }
  ]
}
```

- Supported `protocol` values: `"openai"` (default), `"anthropic"`, or `"gemini"`.
- `apiKeyEnv` names an environment variable or a stored key. Leave it out if the server needs no key. When you type a key in the settings, the name of that stored key takes its place. It begins with `provider.connection.<id>`.
- An id must not be that of a built-in provider or `multi`, and must not contain `/`, `:`, or whitespace. An entry that can't be used is shown in the settings with the reason.
- The address must be `http` or `https`. Addresses that give out the credentials of a cloud machine are refused.

### Finding a Model

The models you pinned stand first, then those you chose last for a chat. The service keeps both, so they are the same in the terminal, the web app and the desktop app, and on every machine of a [group](web-desktop-and-remote.md#multi-machine-cluster-mesh--power-management). In the web app, the pin beside a model pins it and takes that back; in the terminal, `→` or a click on **pin** does.

Below them, `/model` shows the providers: the ones that are ready (with a key or a sign-in), then the others. **Several Providers** holds the models that more than one of them has.

- Press `Enter` on a provider to see its models (`Esc` or `←` goes back to the providers).
- Start typing at any time to search in all of them. What is found stands in three groups:
  1. **`✦ providers`**: found by the ID and name of the provider, so `open` lists `openai`, `openai-codex`, `opencode-go`, `opencode-zen` and `openrouter`.
  2. **`✦ several providers`**: models that more than one provider has (`multi/<name>`).
  3. **`✦ models`**: found by the name of the model alone, not by that of its provider.

---

## The Same Model at Several Providers (`multi/<name>`)

When **two or more of your providers** have the same model and bill it the same way (`free`, `paid`, or `subscription`), GoodVibes offers it once more as `multi/<name>`, for example `multi/gpt-oss-120b-paid`. The last word says how it is billed. You can leave it out when your providers all bill the model the same way. When the provider that answers is overloaded (`429`) or fails (`5xx`), the next one goes on.

- A free one is never followed by a paid one, and a subscription only by another subscription.
- Of the providers that are ready, the one that lets the model read the most at once is asked first, and among equals the cheapest.
- `/model` shows how many of the providers are ready, in which order they are asked, and what the first one takes.

---

## Subscription OAuth Sign-In

Run `/login` or `/providers` (or open **Settings → Providers** in WebUI/Desktop) to connect subscription accounts directly:

| Subscription Provider | Auth Flow | Storage |
| --- | --- | --- |
| **OpenAI ChatGPT / Codex (`openai-codex`)** | OAuth 2.0 PKCE S256 with automatic dual-stack (`127.0.0.1:1455` + `[::1]:1455`) browser callback at `http://localhost:1455/auth/callback` plus inline callback URL/code paste fallback | Encrypted `OPENAI_CODEX_ACCESS_TOKEN` & `OPENAI_CODEX_REFRESH_TOKEN` with silent refresh |
| **GitHub Copilot (`github-copilot`)** | OAuth Device Code flow with live background polling and multi-domain session exchange (`github.com` and GitHub Enterprise) | Encrypted `GITHUB_COPILOT_TOKEN` |
| **Claude Code (`claude-code`)** | Claude Code's own sign-in, started from GoodVibes: Claude subscription, Anthropic Console or single sign-on | Kept by Claude Code; GoodVibes does not read it |
| **Google Antigravity (`antigravity`)** | Antigravity's own Google sign-in, or a stored Gemini API key | Kept by Antigravity; a stored key stays in the GoodVibes vault |
| **Codex CLI (`codex`)** | Codex's own sign-in, started from GoodVibes: ChatGPT in the browser, ChatGPT with a code from another device, or an API key | Kept by Codex; GoodVibes hands an API key on and does not keep it |
| **ACP agents** | The ways the agent offers: its own sign-in page, a sign-in in a terminal, or values it needs, such as an API key | Kept by the agent; the values you type stay in the GoodVibes vault and go to that agent only |

`openai-codex` and `codex` are two things: the first gives your ChatGPT account to GoodVibes' own agent, the second signs in the Codex program.

A program's sign-in page opens in the browser of the device you sign in from, never on the machine GoodVibes runs on. In a browser on that same machine the page usually finishes the sign-in by itself; otherwise it shows a code, which you paste into GoodVibes. Antigravity's page for a Google account always shows a code. For a Google account for work (Gemini Enterprise) the browser ends on an address that begins with `http://127.0.0.1`: from another device, paste that address. For Codex it is the other way round: on another device GoodVibes shows a code, and you type it into the page. If your account refuses that, turn on device code sign-in for Codex in ChatGPT's security settings, or use an API key.

When an ACP agent asks to open a page, you see its address and decide. A sign-in in a terminal shows what the agent prints with a line for your answer; the terminal app hands your own terminal to the agent instead, until it is done or you press `Ctrl+\`. ACP itself has no question for whether an agent is signed in, so GoodVibes opens a session to see whether a sign-in worked, and says "not known" as long as it has not seen it. Signing out from GoodVibes is possible when the agent offers it. Signing out, or signing in another way, deletes the values you typed for the agent.

`/login codex` in the terminal app starts at once, and so does any other program's name. Over SSH you get what a sign-in from another device needs, such as the code for Codex. With `--inline` or `--accessible` it prints the page to open and asks line by line for what the sign-in needs: which of several ways you want, the code or address from the page, the fields of a form, or whether to open an agent's page. Secret values are not shown while you type them, and `Ctrl+C` cancels. Only an agent's sign-in in a terminal needs the full-screen terminal app or the web app. `/login openai-codex` and `/login github-copilot` work the same way there.

The sign-in ends by itself after five minutes, and you can start it again. Only one runs at a time for each program. Your other devices show that it runs, and each of them can cancel it: with **Cancel the sign-in** in the web app, or with `Enter` at its row in the terminal app. Its link, its code and its questions stay on the device it was started from. Signing in to or out of a program first stops its running conversations; they go on with your next message. When a conversation meets a missing sign-in, it ends with a message and a button to sign in. OpenCode and Muse are signed in to in a terminal.

Use `Ctrl+Y` during an active OAuth flow in the TUI to copy the sign-in URL or device code, and `Ctrl+X` to sign out and delete stored tokens.

---

## Default Model & Driver Persistence

Selecting a model or driver in **any** surface — TUI `/model`, `/driver`, `Model Workspace`, `Drivers & Harnesses`, `Settings`, `Onboarding`, inline CLI pickers, WebUI `ModelPicker`, or `goodvibes providers use <model>` — updates the active session **and** is kept in SQLite:

- The driver is kept as `drivers.default`. New sessions (`/new`, fresh `goodvibes` launch, WebUI New Chat, `goodvibes run`) start with it.
- The model and the thinking level belong to the program that answers the session. GoodVibes' own agent keeps them as `model.default` and `model.reasoningEffort`. While its level is `auto`, each model thinks as much as it does by itself. A chat that was started with `--effort`, or brought its own level along from another computer, shows and uses that one until you pick another level in it, which then counts for all chats. Every other program, and every ACP agent, keeps its own, for example `drivers.codex.model`, together with the other [options of its models](#working-with-another-agent-program). When you switch the program, you get the model and the options you last picked for it.
- GoodVibes' own agent asks an OpenAI model for the thinking level you chose. A model that does not have it gets the nearest one it has, by what `models.dev` says; one that has none, or whose provider refuses the level, answers without. The chat says so once.
- <a id="the-model-of-new-chats-and-agents"></a>To set what new chats and agents begin with, without opening a chat, choose the program and its model under **Settings → Programs → New chats and agents** in the web app, or the model under **Model for New Chats and Agents** in `/settings` of the terminal app. A chat or an agent that has begun keeps its model, whatever you change there. An agent that works on another of your computers begins with the default model of that one. For agents you can also choose [models of their own](#models-for-agents). The chat of an agent shows the model it has.
- Explicit `--model <id>` or `--driver <id>` CLI flags override a single invocation without overwriting your saved defaults.
- `goodvibes providers use <model>` sets the model for the program that new chats begin with. When that program can't use the model, new chats begin with GoodVibes' own agent from then on, and the command says so.
- `/model <name>` takes the model with that name, in the web app and in the terminal app, and keeps it like one you pick. A name that is in no list is taken too, and you are told that GoodVibes doesn't know it. `/model default` gives the chat the model that new chats with its program begin with, and leaves that one as it is.

### Models for Agents

Agents can have other models than the chat that starts them, of other providers and other programs too. So your main chat can run on Claude while its agents run on Gemini and on Codex.

- **Your list**: Add the models under **Settings → Programs → Models for agents** in the web app, or under **Models for Agents** in `/settings` of the terminal app. Beside each you can write what it's good for, such as "design" or "long code".
- **Who chooses**: The model of your main chat reads the list with your notes and gives each agent it starts the model that suits the task. When you name one in the chat, such as "have GPT write the tests", the agent gets that one, whether it is on the list or not.
- **Changing the list from a chat**: Say it there, for example "use Gemini for design work from now on".
- **When none is named**, an agent gets the first model of the list that can be used on the computer it works on. When none of them can, it gets the default model. While the list is empty, agents begin like new chats.
- **An agent you start yourself**: The form under **Fleet** begins with the first model of your list. You can choose any other there.
- **Which one an agent has** stands at its row under **Fleet**, at the step that started it, and in its chat.
- **Chats with Claude Code, Codex and other programs** start agents of GoodVibes in the same way, with every model you have, and not only their own.
- **On all your computers**: In a group the list is the same everywhere. A model that a computer has no key or no program for says so there.

### Backup Models and Models by Difficulty

Besides the model of a chat, GoodVibes' own agent can use others. You choose them under **Settings → Programs** in the web app, or under **Models** in `/settings` of the terminal app. In a group they are the same on every computer, and one that a computer can't use is left out there.

- **Backup models**: When the model of a chat gives no answer, because its provider is down, has reached a limit or refuses the key, the agent goes on with the first of these that does, in the order you give them. With a [decision model](autonomy-and-permissions.md#without-a-decision-model), it also takes one when that is sure that the chat's model is not up to a message.
- **Models by difficulty**: You choose a model for easy, ordinary and hard messages, or for some of them only. The decision model judges each message before the agent begins with it, and the model you chose for that answers, also in a chat with another model. For a kind without one, the chat's model answers. When the chosen model gives no answer, the chat's model and then the backup models do.
- **Without a decision model** no message is judged, so the chat's model answers all of them. While the one you set doesn't answer, no message counts as easy or hard, and the chat and the settings say so.

In a script, `goodvibes config set model.fallbackChain '["<model>", "<model>"]'` sets the backup models, and `goodvibes config set routing.tierModels '{"fast": "<model>", "standard": "<model>", "deep": "<model>"}'` those for easy, ordinary and hard messages. `null` clears either of them.

---

## What Keeps Long Chats Cheap

A model reads the whole chat anew with every request: its tools, its instructions and everything said and done so far. Three things keep that cheap with GoodVibes' own agent. They need no setup.

- **What the provider has read already costs a fraction.** GoodVibes sends everything up to the newest message as it was before, until the chat is shortened. So the provider recognizes it, and only what is new costs the full price. `/context` shows what takes how much of the chat, and [Usage History](#usage-history) how much came from the provider's cache.
- <a id="tools-on-demand"></a>**Tools are loaded when they are needed.** Claude from 4.5 and GPT from 5.4 on begin with the tools that nearly every task needs: files, commands, search, the web, the plan and agents. Of each other tool they get one line, and load it with `find_tools` before they first call it. That makes the text about tools about 40 percent shorter after the installation, and two thirds shorter with every optional module switched on. It works with a key from Anthropic or OpenAI and with a ChatGPT subscription, and for Claude also at Google Vertex AI and Amazon Bedrock. Other providers, older models and the connections to your own proxies get all tools with each request, and so does a provider that refuses this.
- <a id="keeping-a-chat-ready"></a>**A chat stays ready while you pause.** Providers forget a chat some minutes after the last request, and your next message would then cost the full price for all of it. So GoodVibes has them read it once more in time, without an answer. That costs a fraction of the price and counts as usage.

| Provider | Models | How often |
| --- | --- | --- |
| Anthropic | Claude | Every 4 minutes |
| OpenAI, with a key or a ChatGPT subscription | GPT-5.6 and later | Every 25 minutes |
| Google | Gemini 4 and later, from January 12, 2027 on, when Google begins to keep a chat longer each time it is read | Every 4 minutes |

GoodVibes stops as soon as going on would cost more than your next message saves. A chat you don't return to costs no more than reading it once more at the full price. Providers that keep a chat for hours by themselves, such as DeepSeek, those that don't say how long they keep it, and models on your own computer get no such requests.

To switch this off, use **Keep chats ready at the provider while you pause** under **Settings → Programs → Chats Kept at the Provider** in the web app, or under **Models** in `/settings` of the terminal app. Two more switches stand there, for Claude. **Have Claude keep what it has read of a chat** is on: each step then pays about a tenth of the price for what Claude has read before. **Have Claude keep the instructions and tools for an hour** is off: switched on, they are still there after a pause of up to an hour, and storing them costs twice their price instead of a quarter more than it. `goodvibes config set` changes the rest: `promptCache.warming.intervalMinutes` has it done more often, `promptCache.warming.maxIdleWindowMinutes` ends it that many minutes after the agent last asked the model, and `promptCache.warming.budgetAlertUsd` ends it once the chat has cost that many dollars.

---

## The Tools of the Agent

GoodVibes' own agent has these 33 after the installation:

| For | Tools |
| --- | --- |
| Files | `read`, `write`, `edit`, `multi_edit`, `undo_edit`, `glob`, `grep`, `repo_map`, `artifacts` |
| Commands and code | `exec`, `bg_exec`, `repl`, `codemode`, `python_ptc` |
| The web | `fetch`, `web_search` |
| The plan of a task | `todo` |
| Agents | `delegate`, `delegate_wait`, `delegate_manage`, `delegate_bring`, `agent_models`, `agent_models_change` |
| Searching the code by meaning | `codebase_build`, `codebase_search`, `codebase_status`, `codebase_keep_current` |
| Pull requests and issues | `pull_request_open`, `issue_open` |
| Pictures and sorting | `codemode_generate_images`, `codemode_classify` |
| Connections and keys | `connections_list`, `connections_change`, `request_user_secret` |

Each module you switch on adds its own, for mail, the calendar, a browser or the board for example, and so does each MCP server. With every module there are about 100.

How many of them stand in a request depends on the model:

- **Claude from 4.5 and GPT from 5.4 on** [load most of them when they need them](#tools-on-demand).
- <a id="tools-that-fit"></a>**A model that takes in little at once** gets most of them in a short form. All 33 take 6,000 to 9,000 tokens, depending on the model. That is nothing for a model with room for 200,000, but half of what many models on your own computer have, and reading them can take such a computer a minute or more. So the tools get a fifth to a quarter of what the model takes in. Those that read, write and edit files and run commands always come in full. The others come as one sentence with what they take, and when the model calls one wrongly, it gets the explanations with the error. A model with room for 16,000 tokens has all 33 that way, and one with 32,000 has them in full. With less room, or with many modules switched on, search and the web come first, then what you have used most. Of the rest the model knows the names, looks one up with `describe_tools` and uses it with `call_tool`. The chat shows the tool that ran, and the same questions and rules hold for it. This stays as it is until the chat is shortened, so that the model doesn't have to read everything anew.
- **Every other model** gets all of them.

### A Model for Searching by Meaning

GoodVibes searches code, memories and notes by their words. With an embedding model it also finds what says the same in other words. The texts that are searched then go to the server of that model. You set it with `goodvibes config set <name> <value>`:

| Name | Value |
| --- | --- |
| `embeddings.provider` | `openai`, `gemini`, `mistral` or `ollama`, and `openai-compatible` for every other server |
| `embeddings.model` | The model, by the name it has there |
| `embeddings.baseUrl` | The address of the server. Only `openai-compatible` needs it, and an Ollama on another computer |
| `embeddings.dimensions` | How many numbers stand for a text, from 1 to 16,384. Without it, there are 384. OpenAI and Gemini are asked for that many, and those of other models are combined into that many. It finds best with as many as the model gives by itself, and the index then takes more space |

GoodVibes uses the key you have stored for OpenAI, Gemini or Mistral. For another server, or to use another key for this, store it with `goodvibes secrets set EMBEDDINGS_API_KEY`. After a change, let the agent build the index of the code again. Until then it searches the code by its words.

---

## Models on Your Own Computer

A model server sets memory aside for what a model takes in at once when it loads the model. That is often much less than the model could take. GoodVibes asks the server for it with each message, shortens a chat in time, and [chooses the tools](#tools-that-fit) to fit. That also holds for a server you have added by its address, on this computer or on another one in your network.

| Server | What holds |
| --- | --- |
| Ollama | It gives a model about 4,000 tokens on a computer with less than 24 GB of graphics memory, and then leaves out the beginning of a longer chat without a word. So GoodVibes has it use 32,768, or as many as the model takes when that is less, and tells you in the chat. A size that stands in the model itself (`num_ctx`) or a higher one of your Ollama holds instead. |
| LM Studio, llama.cpp | The size the model was loaded with. When that is less than 16,000 tokens, GoodVibes says in the chat that it is little for an agent, and how to load the model with more. |
| vLLM, SGLang | The size the server names in its list of models. |

More context takes more memory. Set another size under **Context window of a model** in the settings of the web app, or with **Context Size of This Model** under **Context** in `/settings` of the terminal app. Ollama then loads the model with it; for the other servers it says how much GoodVibes may send.

Ollama frees the memory of a model by itself when it has not been used for five minutes, or for the time you have set there (`OLLAMA_KEEP_ALIVE`). GoodVibes leaves that as it is. The next message then takes longer, as the model is loaded and reads the chat again.

---

## Pictures and PDFs

GoodVibes' own agent gives a model every file in the fullest form it reads, whether you attached it, the agent opened it or a tool returned it. Files are read and converted on your machine.

- **Pictures**: PNG and JPEG go as they are. Other formats, such as HEIC, AVIF, TIFF, BMP, GIF and WebP, become a PNG or JPEG when the provider does not take them, with a picture for each page of a TIFF. A photo that says how it is to be turned goes to the model upright. The web app shows all of them in the chat, too, a TIFF page by page. When one page of a TIFF can't be read, the others are still there: its place says why, and the model is told too. A raw photo of a camera that is built like a TIFF, such as a DNG, NEF, CR2 or ARW, is one picture: the finished one that the camera put into the file, or, when that is missing or smaller, one made from what the sensor saw, as far as its format is open. A model that reads only text gets the names of pictures. The chat says so, and when a chat goes on with such a model, it names the earlier pictures the model does not see.
- **PDFs**: A model that reads PDFs gets the file itself. A model that reads pictures gets every page as a picture together with its text. A model that reads only text gets the text page by page, and the chat says which pages are only scans, also of earlier PDFs when a chat goes on with such a model.
- **PDFs in the web app**: The preview of a PDF in a chat or a mail shows its pages as they look on paper, below each other. Every page, also a large plan, can be enlarged to several times its size on paper. The text can be selected, copied and found with the browser's search.
- **Long PDFs**: When not all pages fit into the model, the chat says up to which page it went. The agent can read the rest with its `read` tool, which takes a range of pages.
- **Files of any size**: In the web app you can attach files of any size, in the terminal app paste pictures of any size. What is larger than 8 MB goes to GoodVibes before the message, piece by piece. You see how far it is and can stop it; sent again, it goes on where it was. The model gets a long text up to where it fits, at most a little over half of what the model takes, and a large picture in a smaller size. The agent reads the rest with its `read` tool. Commands and programs work on a copy in `~/.cache/goodvibes/files`, so what you attached stays as it was; the copy is removed with the conversation. **Files of this chat** in the web app shows every file of a chat and saves it as it was. **Copy** there copies a picture as a picture, and a PDF or Office file as its text. When a chat goes to another machine, GoodVibes names the files that were too large to go along.
- **What a model reads**: This comes from `models.dev`, from the provider's own list and, for Ollama and LM Studio, from the server. When none of them says it, a picture is tried and a PDF goes as text; once such a model has taken a picture, it also gets the pages of PDFs as pictures.
- **What the agent opened**: Pictures and PDF pages stay with the conversation as the model saw them, also after a restart and when the file has changed or is gone. They are removed with the conversation.
- **When a provider refuses a file**: The message goes out again with the next simpler form. If none is left, the model and you are told what is missing and why.
- **Pictures the agent makes**: Ask for a picture, and the agent has a provider you have connected make it: OpenAI, Google Gemini, OpenRouter, xAI, another provider with models for pictures, or your sign-in with ChatGPT. The provider of the chat's model comes first, and when it makes none, another connected one does; you can also name a provider or a model. The picture stands in the chat and is kept with it, and the agent can copy it into the project. In the usage it is listed under its model with `images` behind the name. It has no price there unless the provider says what it cost, as OpenRouter does, or you set one.

---

## Streaming Resilience Across All 4 Native Wire Protocols

All four native streaming adapters (`openai`, `openai-responses`, `anthropic`, `google`) use `classifyResponseStream` to inspect `Content-Type` case-insensitively and peek leading bytes without full-body buffering. Backends or proxies that return SSE frames (`event:` / `data:`) with missing or mismatched `Content-Type` headers (including `chatgpt.com/backend-api/codex/responses`) stream live without JSON parse failures.

OpenAI itself is asked at `/responses`, where all its models work with tools. GitHub Copilot is asked at the address its list names for each model. Every other server in OpenAI's format, also your own proxy in front of OpenAI, is asked at `/chat/completions`, and at `/responses` when it answers that a model is only there.

---

## Unified `AgentDriver` Harnesses & Concurrent Routing

GoodVibes supports **7 drivers** behind one `AgentDriver` contract:

| Driver ID | Role |
| --- | --- |
| `native` | GoodVibes Native engine (default for all unmapped providers; supports all 54 built-in + custom providers) |
| `claude-code` | Claude Code CLI harness |
| `codex` | OpenAI Codex CLI harness |
| `opencode` | OpenCode CLI harness |
| `muse` | Muse CLI harness |
| `acp` | Bidirectional ACP (Agent Client Protocol) JSON-RPC 2.0 driver |
| `antigravity` | Google Antigravity (`agy`), with its own sign-in |

Antigravity gets your rules, skills and MCP servers from `~/.gemini`; its sign-in is separate from your own. Sign in under Providers (`/login antigravity`), with a Google account in your browser or with a stored Gemini API key. For a **Google account for work (Gemini Enterprise)** and for **Agent Platform (Google Cloud)**, choose the sign-in method in the [settings of the account](#accounts-and-settings-of-a-program) and enter the Google Cloud project and its location there, for Agent Platform a key if you like that better. A project or location left empty is taken from `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, if the GoodVibes service was started with them. GoodVibes needs Antigravity 1.5.1 or newer; older ones serve only Google's own list of editors.

Per-provider routing (`drivers.providers` / `drivers.setProvider`) lets you route e.g. `anthropic` to `claude-code` and `openai` to `codex` concurrently while strictly blocking cross-vendor account-ban routing (such as sending Anthropic models through a Codex harness).

### Working With Another Agent Program

Claude Code, Codex, OpenCode, Muse, Antigravity and ACP agents run on your computer with your own files, environment, settings and sign-in, as in your terminal. GoodVibes does not read or copy their sign-in. The one exception is Antigravity's, which GoodVibes keeps in a folder of its own: to show the limits, `agy usage` gets a private copy, which is deleted right after. In the sandbox, commands can neither read nor change that folder. The OpenAI-compatible address of GoodVibes always answers with its own agent, never through one of these programs. Which requests are shown to you is described under [Other agent programs](autonomy-and-permissions.md#other-agent-programs).

- **Models**: The model list shows what the program itself lists for the account it is signed in to, with its names and options, and nothing else. The last list appears at once and is read again when it is older than 15 minutes, after a sign-in or an update, or when you ask for it. OpenCode's list is grouped by provider. Antigravity's is read when you sign in, from each conversation, and when you ask for it. When a program gives no list, you see why. You can always leave the choice to the program or type a model name. When you leave it to Antigravity, a new conversation begins on the default model of your account. `goodvibes drivers models <program>` prints the list.
- **Options of a model**: The button beside the model name in the web app shows how the next message runs, for example **High, 1M**, with a small lightning sign for the fast speed. It opens everything the program offers for that model, and a long list there can be searched. On a phone, tap the model name and then **All options**; in the terminal it is **Model options…** in `/model`. `Alt+↑` and `Alt+↓` in the web app step the thinking level.
  - **What there is**: Every program has thinking levels where the model has them. Claude Code also has the context window, thinking on or off, fast mode and Ultracode. Codex has the speed, and its cyber access when your account was admitted to more than the standard one. OpenCode 1 has the agent that answers. An ACP agent has whatever it offers itself; the options of a model you have not used with it yet are known after the first message.
  - **What is kept**: Your choice belongs to the conversation, on all your devices. A new conversation starts with what you chose last for that program and model. A queued message runs with what was chosen when you wrote it.
  - **Another model**: What the new model has too goes along, and what you had chosen for it before comes first. When something you chose does not exist there, or the program refuses it, your message still goes out and one line says what no longer counts.
  - **Above the limit**: A level higher than your settings of Claude Code allow says at which one it runs.
  - **For one message**: The word "ultrathink" in a message to Claude Code asks for the hardest thinking for that message only.
  - **Fast mode that did not run**: When Claude Code answers at normal speed although fast mode is on, one line says why.
  - **The autonomy level comes first**: At Off, OpenCode always answers with its plan agent. A mode of an ACP agent that allows more than your autonomy level cannot be picked.
- **Messages while it works**: What you send while a reply runs goes into it, and the answer stands below your message. So you can talk with the agent all through its work.
  - **GoodVibes' own agent** answers at once. A command, an agent it waits for, or a step that needs your approval goes on beside the conversation, and the agent goes on with the result as soon as it is there. While it thinks or writes a file, it answers you at the same time. When the model gives no answer to a message in between, or one that breaks off in the middle, the reason stands below it, what runs goes on, and the model is asked again with its next step, your next message or the next result. The agent looks at what runs beside and stops it when you ask for that, on every autonomy level and without a card. **Stop** ends the reply with everything that runs in it. An agent the chat waited for goes on, and its answer is in its own chat.
  - **Other programs** read your message as soon as they can. Claude Code and OpenCode 2 move commands and helpers they are waiting for to the background, so they read it at once. A program that can't take a message in the middle of its work gets it when the reply has ended. When you press **Stop** or the reply breaks off before a program has read a message, the program is told it again with your next one.
  - **Going back to such a message**: When the files go back as well, only what was made after that message is undone. What the reply had made before it stays.
  - **After the reply**: **Send After** or `Ctrl+Enter` in the web app keeps a message until the reply has ended, and so does **Write a Message** in the window **Waiting to Be Sent** of the terminal app.
- **Agents at work**: The agent of a chat sees what each agent it has started is doing. When you say something about their work, it passes that on in the middle of it, and it stops an agent when you ask for that.
- **Pictures and files**: Attachments go to every program, also while it works. Pictures are sent as pictures, other files by their path, and short texts also in full. With a Word, Excel or PowerPoint file (`.docx`, `.xlsx`, `.pptx`) goes a text file with everything it says, because most programs cannot open these themselves. A picture in HEIC, AVIF, TIFF, BMP or ICO goes as a PNG or JPEG, with a picture for each page of a TIFF, and one over 8 MB in a smaller size; the original stays beside it. Claude Code also gets PDFs as documents, until the pictures and PDFs of a conversation come to about 20 MB, or its PDFs to 100 pages; after that by their path, as always when a PDF is encrypted or damaged. A PDF that an MCP server returns through GoodVibes comes as the text and the pictures of its pages, with the path of the file for the pages that do not fit. Antigravity also gets sound up to 20 MB, text files up to 1 MB and PDFs, and refuses a picture larger than 10 MB. The files it asks GoodVibes for must be in the session's folders or attached.
- **Model, program and options**: You can change them at any time. A running reply ends as it began; the change applies from the next message. Only Codex takes another speed for a message you put into the running reply. For another autonomy level, folder or list of MCP servers, and in some programs for another model or option, the program has to start again. When that, or a switch to another program, would end work it still does in the background, your next message is held back, and you see what would be lost. Once the work is done or you have stopped it, the message goes along with the one after it. A server it has started holds nothing back, because it is never done: it ends when the program starts again, and the chat says so. Changed instructions and additional folders wait for the end of the work by themselves. An ACP agent gets the additional folders of a session when it says that it takes them.
- **Importing conversations**: **Import conversations** lists what you have begun in Claude Code, Codex, OpenCode, Muse and ACP agents outside GoodVibes, newest first. In the web app it is beside a project, in a new conversation and in the settings of the program; in the terminal app press `Ctrl+O` in `/sessions` or `o` in `/drivers`; `goodvibes sessions import` does the same from the command line. The list shows the project's folder, or all folders. Pick one to import and open it, or several at once. You get what you and the program said, its thinking and its tool calls, with their times where the program keeps them, and your next message goes on in the same conversation of the program. A folder that is no project yet becomes one. The original is not changed, and each conversation is in GoodVibes only once. A very long conversation comes over with its newest part, and a line at its beginning says how much is missing. A picture or file you had sent that can't be shown any more stands in the message with its name and the reason. Nothing is read before you open the list, and a program your organization does not allow is not asked. Claude Code's conversations are read from its files through Anthropic's Agent SDK, without starting it; the other programs start to give their list. An older version of Muse gives none, nor does an ACP agent that does not offer it. Some ACP agents can go on in a conversation without telling what was said in it; the row says that before you import. When a conversation of an ACP agent works in other folders as well, its row names them, and they are attached to the imported conversation. Where an ACP agent can delete its conversations, you can do that in the list too.
- **Going on in the program's own app**: You can go on with a conversation of GoodVibes in Claude Code, Codex, OpenCode or Muse itself. What you write there stands in GoodVibes as your message, with the files and the answer. GoodVibes looks for it when you open the conversation, before your next message goes out and after each reply. Rewinding takes it back like everything else. Codex and Muse let only one program into a conversation at a time. When a reply in GoodVibes has ended and nothing runs in the background, Codex lets you in after a minute and Muse after two. With Codex it can take 8 minutes: when you have allowed something for the whole session, when you have hooks for the beginning or the end of a session, and when one of its scripts keeps values for later.
- **Task list**: The list a program keeps of its steps is shown as the plan.
- **Its own commands**: Type `/` to see them after the program has run once in the folder. A command goes to the program alone, as the next message. `/compact` lets the program shorten its own conversation. An ACP agent that has no such command starts again from a shortened transcript.
- **Long conversations**: Each program shortens its conversation by itself before the model's memory is full. Codex from 0.164 and OpenCode from 2.3.1 write the summary while they go on working, so that you do not wait for it. Codex does this only with OpenAI's own models. GoodVibes turns it on there, unless your settings of Codex say something about `features.async_compaction`. In OpenCode it is on unless your settings turn `compaction.background` off.
- **Rewind**: Claude Code, Codex and OpenCode go back inside their own conversation. If the part you take back has a message in it that you wrote in OpenCode's own app and that GoodVibes does not show, that conversation stays as it is and the chat goes on in a copy of it. What Claude Code wrote into its memory in the part you take back is undone too, unless it was changed since. Muse, Antigravity and ACP agents start again with the messages that are left.
- **Stop**: A program can take some seconds to stop. Until then the button in the web app reads **Stopping…**, and the terminal says the same above the message box. Press it or `Esc` again to end the program at once; its conversation goes on with your next message. OpenCode and Codex have 10 seconds to end a reply; after that GoodVibes ends the program. With a reply of Codex or Claude Code, the commands and helpers it has started end too. What earlier replies left running goes on. When Claude Code itself has to be ended, as when you press it again, that ends as well, and the chat says what it was.
- **Work that goes on after a reply**: A line above the message box says what a program still does in the background, such as commands, helpers or a server. **Stop** beside it, or `Esc` in the terminal, ends that work. Claude Code learns with your next message what is gone. GoodVibes does not take the work up again by itself. An ACP agent can finish its reply without saying how a step ended. The step then says so, and shows how it ended if the agent tells it later.
- **Replies nobody asked for**: When a helper or a command in the background has ended, a monitor has something to say or a wake-up is due, a program goes on without a message from you. That is a reply of its own in the conversation, with its text, tools, requests, time and cost. Where your message would stand, one line says what it was and how it ended, for example **Helper finished: Look through the tests**. In the web app a long command opens under the line, and a button leads to the helper. A reply about a helper joins the reply that started it.
  - **While it runs**: You can answer it, stop it and rewind to before it like any other reply. A message you send first goes first. Stop also drops such replies that still wait.
  - **Which programs**: Claude Code, OpenCode, Muse, Antigravity, Hermes, GitHub Copilot and ACP agents that speak version 2 of the protocol. Codex does not go on by itself, so GoodVibes sends it what has ended and how, which is one more request on your plan; its goals (`/goal`) go on in one reply. It is not told about a command that you or Codex have stopped. Of any other ACP agent you see the text, without its tools, after 2 minutes of silence.
  - **When something is missing**: When GoodVibes cannot keep such a reply, or is closed while one still waits to be shown, a line in the conversation says so.
  - **On your phone**: The notification that a reply has finished waits until the program's helpers are done and it has said what came of them. Commands and servers that merely keep running do not hold it back. Requests come at once.
- **What a program has started**: It ends with the program, servers and browsers included, also when the program crashes or GoodVibes ends. A server that is to go on running is better started in a terminal of your own.
- **Closing and reopening**: A program is closed after 2 minutes without work and its conversation goes on with your next message, also after a restart of GoodVibes. Claude Code and Codex stay for 8 minutes while the conversation is open on a screen. Antigravity, and programs that cannot reopen a conversation, stay for 30 minutes. A program that waits for your answer, still has work in the background or has started a server that still runs is not closed. Antigravity keeps the folder a conversation was begun in, so in another folder it starts again with the messages so far.
- **MCP servers of Codex and Claude Code that need a sign-in**: When a server from the program's own settings needs one, a line in the reply names it. **Sign in** opens the server's page. On another device the browser ends on an address that does not load there: copy that address and paste it into GoodVibes. Claude Code does this in the running conversation, so when it has been closed, send it a message first. **Do not use this server in GoodVibes** leaves the server out from the next start of the program on, without changing the program's own settings; the line and the program's row under **Settings → Providers** bring it back. It is missing when the program cannot leave out a server with that name. **Do not tell me again** only stops the line. In the terminal app, select the line and press `Enter`.
- **MCP servers of Antigravity**: Its first message waits until the MCP servers of `~/.gemini` have started, for 10 seconds at most. Stop ends the wait, and the message is not sent.
- **Work that goes on after Antigravity's answer**: The reply stays open while a helper works or a command it started still runs, and what Antigravity says about the result belongs to it. Your messages reach it during that time. After 30 minutes of nothing but a running command the reply ends, and the command goes on by itself. A server it started does not keep the reply open. Stop ends the reply and that work: Antigravity has 15 seconds to end the reply, and after that GoodVibes ends the program.
- **After an update, a crash or a restart**: A reply that was cut off goes on by itself: GoodVibes asks the program, or its own agent, to continue where it left off, and a line in the chat says so. It does not when you had stopped the reply or its work in the background, when it was waiting for your answer and you had not written to it meanwhile, when the session belongs to an agent started on the same machine or got a chat message from outside, or after the fourth crash in a row. When a reply does not go on by itself, the session says why, and what was asked when it was waiting for your answer. Your next message lets it go on. Claude Code is told which background work ended with it, and goes on by itself when it was waiting for a helper's result. When it does not, the session says that too. A chat, or the session on another of your machines, is told when what it waits for does not go on. To turn this off, open **Settings → Programs** in the web app or `/settings` in the terminal and switch off **Go on after a restart**.
- **Suggested next message**: Switched off at first, in the same place. After a reply to something you typed, Claude Code then predicts what you may want to say next, and the empty message box shows it. Tab or the right arrow takes it over, on a phone the **Use** button, and Escape puts it aside. Each suggestion is one more request on your plan. An ACP agent that can suggest something does so too; one that already runs starts with it in the next session.
- **Failed requests and limits**: A row in the reply says when a program tries a failed request again, and why. When Claude Code, Codex or Muse reaches a usage limit, you see which one and when it resets, in the time zone of the computer GoodVibes runs on. Antigravity tells its caller nothing when a request to the model fails, so GoodVibes looks into the conversation's log and says why: the limit is used up and when it resets, Google wants to verify your account, the connection was lost, or the disk is full. When the model no longer accepts a conversation, the next message begins a new one with the history. **Settings → Programs** in the web app shows how much of each limit is used. For Antigravity this needs version 1.5.22 or newer and a Google sign-in; Gemini's models and those of other providers have their own limits.
- **A program starts slowly**: After 3 seconds a row in the reply says **Starting** and the program's name. GoodVibes waits as long as the program runs, and **Stop** ends it. When a program needs long to give the list of its conversations, the list says so and fills in by itself.
- **A program goes silent**: A reply of Antigravity that has sent nothing for 15 minutes ends with an error. So does one of Claude Code when a request to its service has had no answer for 10 minutes. A reply of Codex, Muse or OpenCode has no time limit: GoodVibes asks the program whether it still works on the reply. When it is done and never said so, GoodVibes reads what is missing and ends the reply. When OpenCode answers nothing at all any more, its reply ends with an error. Time in which a tool runs or a request waits for you does not count.
- **Installing and updating**: **Settings → Programs** in the web app, `/drivers` in the terminal and `goodvibes drivers install|update <program>` install and update Claude Code and Antigravity. Installing runs the model provider's own installer, which you see before you start it. Updating runs the program's own updater or the package manager you installed it with. When that needs a password, you get the command for your terminal instead. A version you pinned yourself is left alone, and the newest version shown is the one your package manager would install, so one that its settings hold back is not offered. An update closes the program's idle conversations and does not begin while one is at work; a message you send meanwhile waits for it. None of this has a time limit. You see how long it has been running and, on Linux and macOS, how much it has downloaded. **Cancel**, or Ctrl+C on the command line, ends an installation. When Google's installer does not work on your machine, GoodVibes downloads a copy of Antigravity for itself, checks that it is the file Google names and that it starts, and uses it as long as you have no usable one of your own; you can remove it there. That download goes on where it was when the connection breaks off, and also with the next **Install** or **Update** when it could not be finished. To stop GoodVibes from asking for new versions, switch off **Look for new versions** in the same place.
- **How Claude Code is started**: GoodVibes runs the `claude` program you have installed through Anthropic's Agent SDK. The copy of Claude Code that comes with the SDK is neither used nor part of GoodVibes' downloads. Its conversation has the name of your session, and gets the new one at once when you rename the session. A conversation of Codex gets the new name too.
- **Why Claude Code and Antigravity run this way**: For these two in particular, GoodVibes takes the same approach as [T3 Code](https://github.com/pingdotgg/t3code): it works through the model providers' own harnesses and their own sign-in, in a similar way. As far as we know, nobody has been banned for using T3 Code like this, while other tools that do it differently have had problems. We do the same out of an abundance of caution. It is no guarantee: the terms of Anthropic and Google apply to your account.

### Accounts and Settings of a Program

Each program is used with one account, and you can set how it is started. In the web app, also on a phone, the programs are under **Settings → Providers**; in the terminal app under **Accounts of Other Programs** in `/settings`, or with `a` in `/drivers`. They run on the computer GoodVibes runs on, whose name is shown there.

- **Adding an ACP agent**: **Add an ACP agent** offers the public list of ACP agents, or takes the command of any other. The sign-in follows. An agent the list only offers as a download has to be installed first and added by its command. **Remove** takes an agent you have added away again, with its settings and stored keys: on its page in the terminal app, in the web app in its row under **ACP agents**. A conversation whose agent was removed says so above the message box, and the settings opened from it offer to add the agent again.
- **Another account**: Sign in again with it, and it takes the place of the one before.
- **Settings**: Name, sign-in, limits, path of the program, launch arguments and environment variables, and what else the program has:
  - **Claude Code**: its folder (`CLAUDE_CONFIG_DIR`), and at how many tokens it shortens a conversation. Empty leaves that to Claude Code's own settings.
  - **Codex**: its folder (`CODEX_HOME`).
  - **OpenCode**: the address and password of a server that runs already, when GoodVibes is not to start one. What you write in OpenCode's own app into a conversation that is open in GoodVibes stands there as your message, with the answer.
  - **Antigravity**: the sign-in method, and the API key or the Google Cloud project and location it needs.
  - **ACP agents**: the command, its arguments, and the way to sign in that is tried first.
- **When a change counts**: From the next message. A reply that is running is finished as it began.
- **Models**: You can hide models, put them in another order, mark favorites, which come first in the list, and add a model the program does not list.
- **Secret values**: Keys, passwords and the variables you mark as secret are stored encrypted. No screen shows them again; you can replace or delete them. With the 1Password module you can type a reference such as `op://vault/item/field` instead. It is read when the program starts. While 1Password has not given it yet, the program's row and its conversations say so, and they go on by themselves once you unlock it. When 1Password can't give it, they say why, and **Read again** in the program's row tries once more.
- **On and off**: A program that is off answers no conversation. You can also leave it out of a single project. When the program of a conversation is off or cannot start, your message is not sent, and you see why.
- **Going on in another folder or program**: When you give Claude Code or Codex another folder, or switch a conversation to another program, a new conversation of the program begins, and the newest messages go along as text. **Settings → Programs** sets how much, 16,000 tokens at first. The files you attached to these messages are named in them, so the program can open them; thinking and tool results are not in it. A conversation you hand to another machine goes on there with the account of that machine.
- **Reset to defaults**: The name, settings, models and stored values go. The sign-in and the conversations stay.
- **Several accounts from version 4.4 or earlier**: The first account of each program stays with its settings. The program is on wherever one of its accounts was on. What was set for the others is deleted; their conversations stay and go on with the account that is left, and what they used stays in the usage history. The folders with their sign-ins are left on the computer.

### Usage History

**Work → Usage** in the web app and on the phone, and `/usage` in the terminal, show what every program and GoodVibes' own agent used: cost or tokens of the past 24 hours by the hour, or of the past 7, 30 or 90 days by the day, in the time zone of the device you look at. The same figures are divided by program, model, project and conversation, and by kind (new input, input read from and written to the cache, output) and speed. What a conversation used since it began stands beside its context display.

- **Where the figures come from**: For Claude Code, Codex, OpenCode, Muse and Antigravity, GoodVibes reads the records these programs keep on your disk, so what you did with them outside GoodVibes counts too. What was used stays in the history when a program gets another account or folder. GoodVibes opens the records read only, starts no program for it and never opens a sign-in file. Its own agent and ACP agents are counted from GoodVibes' own notes of their replies. Use that is in neither can be added by hand, for every program: **Settings → Diagnostics → Measurements and decisions** in the web app, **Measurements** in the terminal app. **Where the figures come from** on the page, or **Sources** in the terminal, lists every folder and says from which day on the figures are complete.
- **When it reads**: Each time you open the page, and once a day in the background, so nothing is lost when a program deletes old conversations. Only what is new is read, and what was counted is kept in `~/.goodvibes/v4/usage.db`. The page shows what is known at once and says while it is being refreshed.
- **What it cannot read**: When a program's records cannot be opened, or have a form GoodVibes does not know, the page says so and counts nothing for that program. Antigravity's records have no published form, so an update of it can bring this about.
- **Switching a program off**: **Settings → Programs** in the web app or `/settings` in the terminal has a switch for each program under **Usage History**.
- **Prices**: A cost is an estimate at the prices of the providers' APIs. Your own price comes first, then the cost the program wrote down itself, then the `models.dev` list with the price that held at the time. Where none of them knows a price, the page says **No price** and how many of the tokens that concerns; it never counts them as free. Where a subscription paid, as far as that is known, you see what the use is worth.
- **The cost of a reply**: Claude Code says what a reply cost only at its end, and sometimes not at all. Until then, or when it was ended first, the chat shows the cost worked out from the tokens and the price of the model, as `~$0.0123`. In `$0.0123+` a part is missing, because nobody knows the price of one of the models. A reply you take back still counts for the conversation and in the usage history.
- **Your own prices**: Open a model to give it a price for a million tokens, to say that it costs the same as another model (for a name that only your gateway knows), or to leave it out of all figures. This applies to the whole history.
- **Several machines**: The figures of all machines the app is connected to are added, and you can leave some out. For each you see whether it is being read, up to date, without a connection or too old for this. Machines that read the same records are counted once.

<a id="your-profile"></a>**Your profile** shows the same records from the first day on. It is behind your name at the bottom left of the web app, under **Profile**, and in the terminal app under **Profile** in the menu (`Ctrl+K`). At its top are your name, your picture, a few words about you and links to your pages elsewhere. Only you see it: nothing of it is published, and the agent is told none of it.

- **Token activity**: A calendar of the past year, in which a day is darker the more tokens it took. It goes by days, by weeks, or by everything up to a day.
- **Figures**: All tokens so far, the day with the most, your longest reply, and the days in a row on which you used any of the programs. Today only breaks a row of days once it is over.
- **Insights and plugins**: The share of requests in fast mode, the thinking level used most, the skills your agents took in, and the plugins and MCP servers whose tools they called most. These come from replies in GoodVibes, whichever program gave them, except for fast mode, which counts what you did outside too. The thinking level is counted from the first reply after the update that brought the profile.
