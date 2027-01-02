# @goodvibes/judgment

How GoodVibes asks a decision model such as Jev. Everything it decides with one goes through this package: the port that asks the models, the typed readings of their answers, named batteries of questions with labelled examples, the decision log, and calibration.

The package is used inside this repository, through Bun's workspaces (`"@goodvibes/judgment": "workspace:*"`).

## Entry points

- `@goodvibes/judgment`: everything below. It also loads under Node, except that `SqliteDecisionLog` opens its database with `bun:sqlite` and so needs Bun.
- `@goodvibes/judgment/testing`: a port and a server that answer as a test says, for tests that must not ask a model.

## A port and a battery

```ts
import {
  createSystemOnePort, decisionEndpoint, DEFAULT_MODEL, defineBattery, HOSTED_BASE_URL,
  SqliteDecisionLog, STAKES_BANDS, withDecisionLog, yesNo,
} from '@goodvibes/judgment';

const stop = new AbortController(); // Ends every call of this port.
using log = new SqliteDecisionLog('decisions.db');
const port = withDecisionLog(createSystemOnePort({
  signal: stop.signal,
  endpoint: decisionEndpoint(HOSTED_BASE_URL, process.env['TYPESAFE_API_KEY'] ?? '', undefined),
  model: DEFAULT_MODEL,
  timeoutMs: 30_000,
  retry: {},
}), log);

const replyCheck = defineBattery({
  name: 'example.reply',
  version: 1,
  description: 'Whether a reply answers the question it was asked.',
  accuracyFloor: 0.9,
  items: {
    answers: yesNo('Does this reply answer the question it was asked?', STAKES_BANDS.low.yesNo),
  },
  fixtures: [
    { name: 'answered', state: 'Question: What is 2 + 2?\nReply: 4.', expect: { answers: 'yes' } },
    { name: 'evaded', state: 'Question: What is 2 + 2?\nReply: I like numbers.', expect: { answers: 'no' } },
  ],
});

const run = await replyCheck.run(port, 'Question: ...\nReply: ...', { site: 'example.reply' });
const { verdict, outcome } = run.readings.answers;
run.recordAction(outcome === 'act' && verdict === 'yes' ? 'shown' : 'held back');
```

A battery asks yes/no questions (`yesNo`), choices between fixed options (`oneOf`) and scores on ordered levels (`rated`), and needs at least one labelled example (`fixtures`). Rules that all its questions share go into `context`, which is sent once per request. `composeBatteries` asks several batteries in one request. `defineRerank`, `defineSelector` and `defineFidelityChecker` are ready-made decisions: which candidates fit best, which one it is, and whether a text says the same as its source.

A reading has an `outcome`: `act`, `confirm` or `escalate`. It says how strong the answer is, measured against the band of its question. `STAKES_BANDS` has bands for low, medium, high and critical stakes. What follows from an outcome, and what happens without an answer, is up to the code that asks.

## Targets

`createSystemOnePort` takes one target and any number of `fallbacks`, each with its own address, key and model:

```ts
fallbacks: [{ endpoint: decisionEndpoint('http://127.0.0.1:8000', '', 'laya'), model: 'english' }],
```

The third argument says how the server is asked:

| Adapter | Servers |
| --- | --- |
| `system-one` | `POST /v1/systemone`: Jev, and local servers for Clef, Kev and DiffusionGemma Jev |
| `cloudflare-workers-ai` | Clef and Clef-flash on Cloudflare, at the whole `/ai/run/@cf/cloudflare/clef` or `clef-flash` address |
| `laya` | Laya. Its `LAYA_JEV_STRICT` has to be off, because with it the answers lack the confidence and say nothing about cut text |
| `openai-logprobs` | Chat models behind a server in the OpenAI format that says how likely each word is (llama.cpp, vLLM, Ollama, LM Studio) |

With `undefined`, a Cloudflare address is recognized, and every other server is asked as `system-one`. `DECISION_MODEL_PROFILES` lists the known models. Any other can be used too, under the name its server has for it: one line of text with 1 to 256 characters, such as the path of a file.

The settings of GoodVibes for this are `decision.baseUrl`, `decision.model`, `decision.adapter`, `decision.fallbacks` and `decision.timeoutMs`, and for decisions with low stakes `decision.lowStakesBaseUrl`, `decision.lowStakesModel` and `decision.lowStakesAdapter`. They are set under **Settings → Permissions → Decision model**, see [Autonomy Slider & Permissions](../../docs/autonomy-and-permissions.md).

## When a target gives no answer

- Each call needs an `AbortSignal`, on the request or on the port. `timeoutMs` is how long one target is waited for (30 seconds when it is 0). A limit for the whole call is a signal that ends with a `TimeoutError`: `AbortSignal.timeout(ms)`, or `withCallLimit`, which leaves every target time for its turn.
- When a target can't be reached, doesn't answer in time, refuses the key or the request, redirects, or answers with something that can't be read, the next one is asked. Any valid answer ends the call, an unsure one too. So does stopping it.
- The last target that can be asked is asked once more after a lost connection or HTTP 408, 429 or 5xx, when the wait is at most `backoffMaxMs`. One where nothing listens at the address is not.
- A target that didn't answer in time counts as silent. Nothing waits for it any more. A small question in the background tests it after 5 seconds and then every 30 seconds, until it answers.
- A target that asks for a pause with `Retry-After` is left out for that long, 5 minutes at most.
- When none has answered, the call fails with a `JudgmentError`. Its `kind` is `unavailable` when waiting may help. Otherwise it says what was wrong, such as `rejected` when the server refused the request. Its `reason` comes from the list `JUDGMENT_FAILURE_REASONS`, each with a sentence for the user. The text that a server sent is not in it. `lineage` says which targets were asked and what came of each.

## What is asked

The whole input is always judged. When a target takes fewer questions at once, they are split over several requests, each with the whole text. Nothing is cut: input that is too long for a target goes to the next one, and an answer whose server says that it read only a part is not used. Jev is asked in its mode for long texts when the input needs it. The limits are in `LIMITS`; `maxInputBytes` and `maxQuestions` of an endpoint set those of a server of your own.

Answers are checked before they are used: each has to fit its question, the probabilities have to add up to 1 within what the server rounds, and the chosen option has to be the most likely one. They are never corrected.

The model that answers has to be the one that was asked. `responseModels` of an endpoint names others that its server may answer with. For `jev-latest`, the log has both the name and the version that answered.

## The decision log

`withDecisionLog` records every call with its questions, its answers or its failure, and what it cost. The text that was judged is not recorded. An answer that can't be recorded is not used.

Later notes are added to the entry: `readings` is what the decision concluded, `action` what the code did then, and `truth` what would have been right. Calibration writes the `truth` notes, from the labelled examples. What the user answered when a decision led to a question is an `action` note (`OWNER_ANSWERS`). `readingsOf`, `actionOf` and `truthOf` return the latest note of their kind, `entry.notes` all of them.

`SqliteDecisionLog` is at schema 6 and brings files from schema 2 on forward when it opens them. An entry is on the disk before its answer is used. The newest notes can be missing after a power failure. IDs are UUIDv7; sort by `at`.

`forgetDecisions` deletes, in a thread of its own, what was recorded before a given time, except entries with a `truth` note and those the user answered. GoodVibes does that with everything older than 30 days, shortly after it starts and every hour.

## Calibration

`bun scripts/calibrate.ts`, in the root folder of the repository, asks a model the labelled examples of the decisions about actions, and with `--all` those of every decision. It shows how often the model was right in each, and ends with an error when one is below its `accuracyFloor`. `--endpoint`, `--model` and `--adapter` say which model, `--save` lets GoodVibes go by the result, and `--dry-run` only lists the decisions. Calibrated bands are put on a port with `withCalibratedBands`.

## License

MIT
