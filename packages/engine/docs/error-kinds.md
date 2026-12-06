# platform error kinds

> Consumer reference. For handling patterns see [Error Handling](./error-handling.md).

Every error thrown by the platform's public surface is an instance of `GoodVibesError`. The `kind` field is the primary discriminant. Use it in `switch` statements or `if` chains instead of parsing `message` strings or using `instanceof` on subclasses.

## Quick reference

| `kind` | Description | Retryable |
|--------|-------------|----------|
| `auth` | Credential or permission failure | No |
| `config` | Local platform misconfiguration | No |
| `contract` | Method/route contract violation | No |
| `network` | Transport or connectivity failure | Yes |
| `not-found` | Remote resource does not exist | No |
| `rate-limit` | Upstream rate limit exceeded | Yes |
| `protocol` | Wire-format or protocol failure | Sometimes |
| `service` | Upstream service or HTTP 5xx failure | Sometimes |
| `internal` | Daemon/internal platform failure | No |
| `tool` | Tool execution failure | Sometimes |
| `validation` | Input failed schema or value checks | No |
| `unknown` | Unclassified error | No |

## Kinds in detail

### `auth`

**When it fires:** The request was rejected due to authentication or authorization failure. Covers HTTP 401 (missing/invalid credentials), 402 (billing), and 403 (insufficient scopes).

**Remediation:**
- On 401: refresh the auth token or redirect to login.
- On 403: check the required scopes in `err.hint`; the user may need elevated permissions.

**Retryable:** No. Fix the credential situation first.

**Example `category` values:** `authentication`, `authorization`, `billing`, `permission`

---

### `config`

**When it fires:** The platform was called with a missing or invalid configuration value. For example, the HTTP transport's base-URL normalization throws this when `baseUrl` is empty (`ENGINE_TRANSPORT_BASE_URL_REQUIRED`) or is not a parseable absolute URL (`ENGINE_TRANSPORT_BASE_URL_INVALID`).

**Remediation:** Inspect `err.message` and `err.code` to identify the missing field, then fix the platform initialization options before retrying.

**Retryable:** No.

**Example `code` values:** `ENGINE_CONFIGURATION_ERROR`, `ENGINE_TRANSPORT_BASE_URL_REQUIRED`, `ENGINE_TRANSPORT_BASE_URL_INVALID`

---

### `contract`

**When it fires:** A method was invoked that has no registered HTTP binding, or a route ID was requested that does not exist in the contract manifest. These represent usage errors. The caller is invoking something the contract does not define.

**Remediation:** Verify the method ID or route ID against the operator contract manifest. This is typically a programming error caught at development time.

**Retryable:** No.

**Example `code` values:** `ENGINE_CONTRACT_ERROR`

---

### `network`

**When it fires:** The HTTP fetch failed before a response was received (DNS failure, connection refused, SSE stream error, transport timeout).

**Remediation:** Check connectivity and retry with exponential backoff. Retrying is off by default (`DEFAULT_HTTP_RETRY_POLICY.maxAttempts` is `1`); once you raise it, safe methods (`GET`, `HEAD`, `OPTIONS`) are retried and mutations are not unless you opt them in (see [Retries and reconnect](./retries-and-reconnect.md)).

**Retryable:** Yes. `err.recoverable` will be `true`.

**Example `category` values:** `network`, `timeout`

---

### `not-found`

**When it fires:** The remote server returned HTTP 404.

**Remediation:** The resource does not exist at the server. Verify identifiers and do not retry.

**Retryable:** No.

---

### `rate-limit`

**When it fires:** The remote server returned HTTP 429.

**Remediation:** Wait for `err.retryAfterMs` milliseconds (if present) or use exponential backoff, then retry. With retrying enabled (it is off by default) the platform waits at least `Retry-After` before a safe method is tried again, except when the reply says `recoverable: false` or category `billing`, which is never retried.

**Retryable:** Yes. `err.recoverable` will be `true`.

---

### `protocol`

**When it fires:** The daemon or transport detected a wire-format, stream, contract framing, or protocol-level failure after a request reached the target.

**Remediation:** Check server/client version alignment and transport logs. Retry only when the operation is idempotent and `err.recoverable` is true.

**Retryable:** Sometimes. Check `err.recoverable`.

---

### `service`

**When it fires:** The remote service returned HTTP 5xx, or a daemon error body surfaced category `service`.

**Remediation:** Log `err.requestId` for debugging. Retry with backoff for 500/502/503/504/529, these are typically transient. Do not retry on 501.

**Retryable:** Sometimes. Check `err.recoverable`. Unless the error states it, the platform sets it from the same decision its own retries use (status, Retry-After, connection code, category). HTTP 500/502/503/504/529 are retryable by default.

---

### `internal`

**When it fires:** The daemon or platform surfaced a bug or invariant violation from inside GoodVibes rather than from user input, transport, or an upstream provider.

**Remediation:** Log the full structured error and report the bug. Do not rely on retry unless `err.recoverable` is explicitly true.

**Retryable:** No by default.

---

### `tool`

**When it fires:** Tool execution failed after dispatch, including tool runtime errors and tool-specific rejected operations.

**Remediation:** Inspect `err.category`, `err.message`, and the tool-specific trace. Retry only when the tool operation is idempotent and marked recoverable.

**Retryable:** Sometimes. Check `err.recoverable`.

---

### `validation`

**When it fires:** Input passed to a daemon route handler failed a required-field check or schema validation. For example, a schedule definition with an invalid or missing field.

**Remediation:** Fix the input payload. `err.message` describes which field or constraint failed.

**Retryable:** No.

**Example `category` values:** `bad_request`

---

### `unknown`

**When it fires:** The error could not be mapped to a specific kind. This is a catch-all for unexpected conditions that do not expose structured category metadata.

**Remediation:** Log the full error including `err.message`, `err.category`, and `err.requestId` for investigation.

**Retryable:** No (conservative default).

---

## Route-level error codes

Daemon HTTP routes return structured error bodies with a `code` string that is separate from the platform-layer `kind` discriminant. These codes appear in route-specific error responses and are not `GoodVibesError` instances. They are HTTP error body fields returned by the daemon before the platform maps them to a `GoodVibesError`.

Route-level codes are not standardized across the daemon, except a missing or invalid credential: every route and listener, the WebSocket upgrade and the remote-peer routes included, answers it with the same 401 body, code `AUTH_REQUIRED`, category `authentication` and guidance (the guidance names the credential that route takes), and a refused control-plane WebSocket `auth` frame carries the same `code` and `category`. A channel webhook whose provider signature does not verify is refused by that channel's adapter, not with this body. Treat the table as a sample of codes actually in use, not an exhaustive or normalized catalog:

| Code | HTTP Status | Meaning |
|------|-------------|----------|
| `INVALID_KIND` | 400 | The `kind` field in a shared-session message body is not `task`, `message`, or `followup`. |
| `INVALID_REQUEST` | 400 | The request body failed a required-field or schema check. |
| `PROVIDER_NOT_CONFIGURED` | 409 | The requested media (voice/TTS) provider is not registered with the daemon's provider registry. |
| `AUTH_REQUIRED` | 401 | No valid bearer token or session cookie was present, or the credential is no longer valid. Every route returns this code for it. |
| `MISSING_SCOPE` | 403 | The caller's principal authenticated but lacks the scope the route requires. |
| `NOT_FOUND` | 404 | The resource (session, artifact, job, etc.) does not exist. |
| `RATE_LIMITED` | 429 | The request was rejected by an upstream rate-limit policy. |
| `INTERNAL_ERROR` | 500 | The daemon encountered an unhandled internal error. |

The platform maps these HTTP error responses to `GoodVibesError` instances using the `kind` mapping above. To inspect the raw route-level code, read `err.code` on the thrown `GoodVibesError`. To cross-reference route-specific codes, check the route documentation for that namespace (e.g., [Companion Message Routing](./companion-message-routing.md) for `INVALID_KIND`).

> **Three overlapping `code` value-spaces:** `err.code` is a single `string` field, but the value you read may come from any of three overlapping spaces:
>
> 1. **Canonical `EngineErrorCode`.** Codes the platform assigns to `GoodVibesError` (e.g. `RATE_LIMITED`, `AUTH_REQUIRED`, `PROTOCOL_ERROR`, `INTERNAL_ERROR`); see [Canonical platform error codes](#canonical-platform-error-codes).
> 2. **Daemon route-body codes.** Raw `code` strings in daemon HTTP error bodies (e.g. `INVALID_KIND`, `PROVIDER_NOT_CONFIGURED`, `RATE_LIMITED`, `INTERNAL_ERROR`, enumerated above) before the platform normalises them.
> 3. **`AppError`-subclass codes.** Literal codes declared by `AppError` subclasses (e.g. `CONFIG_ERROR`, `PROVIDER_ERROR`, `TOOL_ERROR`, `ACP_ERROR`, `PERMISSION_DENIED`, `RENDER_ERROR`); see [Config errors and the AppError hierarchy](#config-errors-and-the-apperror-hierarchy).
>
> There is **no suffix rule** distinguishing these spaces: `INTERNAL_ERROR` appears as both a route-body code and a canonical code, and subclass codes exist both with (`CONFIG_ERROR`) and without (`PERMISSION_DENIED`) the `_ERROR` suffix. Always switch on `err.kind` (the `EngineErrorKind` discriminant) first, then read `err.code` only to disambiguate further.

---

## Canonical platform error codes

Beyond the `kind` discriminant, every `GoodVibesError` carries a `code`. platform-produced errors set one of the canonical values in the `EngineErrorCode` union; caller-supplied codes may be any string, since `code` is typed `EngineErrorCode | (string & {})`.

Prefer the `EngineErrorCodes` const and the runtime guards over bare string literals:

- `isErrorCode(err, EngineErrorCodes.RATE_LIMITED)` returns `true` and narrows `err.code` to the given literal. It works on any object with an optional `code` field.
- `isKnownErrorCode(value)` returns `true` when an arbitrary string is one of the canonical codes, useful for values received over the wire.

```ts
import { isErrorCode, EngineErrorCodes, GoodVibesError } from '@goodvibes/engine/errors';

try {
  await platformClient.operator.accounts.snapshot();
} catch (err) {
  if (err instanceof GoodVibesError && isErrorCode(err, EngineErrorCodes.RATE_LIMITED)) {
    await delay(err.retryAfterMs ?? 1000);
  }
}
```

The full set of canonical codes, available as `EngineErrorCodes.*`, is thirty
values grouped by the failure family they name. A credential that is
missing, expired or revoked is answered `AUTH_REQUIRED`: get a new one and retry.

| Code | What it signals |
| --- | --- |
| `AUTH_REQUIRED` | The call needs authentication that was not presented |
| `PERMISSION_DENIED` | The authenticated principal lacks the required scope or permission |
| `PAYMENT_REQUIRED` | The account's billing state blocks the call |
| `RATE_LIMITED` | Too many requests; honor `retryAfterMs` before retrying |
| `NETWORK_UNREACHABLE` | The transport could not reach the daemon at all |
| `TIMEOUT` | The call started but did not finish in time |
| `CANCELLED` | The caller or runtime cancelled the call |
| `NOT_FOUND` | The addressed resource does not exist |
| `CONFLICT` | The mutation conflicts with current resource state |
| `SESSION_CLOSED` | The target session has already been closed |
| `TARGET_CHANGED` | What a preview or confirmation showed is no longer what the call would act on; nothing was done |
| `CREDENTIAL_NOT_FOR_TARGET` | A credential was about to go to a daemon it was not issued for; nothing was sent |
| `CREDENTIAL_DESTINATION_UNBOUND` | A write would move where a configured credential is sent without stating that credential; nothing was saved |
| `NOT_INVOKABLE` | The gateway method exists but cannot be invoked over this path |
| `METHOD_NOT_FOUND` | No gateway method with that id exists |
| `INVALID_ARGUMENT` | The request's input is wrong: a missing, malformed or out-of-range argument, or input that does not match the method's schema; nothing was changed |
| `STEP_UP_REQUIRED` | A state-changing call over the relay needs a passkey confirmation; the credential itself was accepted (category `permission`) |
| `RELAY_DISABLED` | The call arrived over the relay and relay access is turned off on this daemon |
| `RELAY_CODE_REVOKED` | The call arrived over the relay with a relay code this daemon did not issue or has revoked; pair the device for the relay again |
| `AGENT_TIMEOUT` | A spawned agent exceeded its time budget |
| `AGENT_FAILED` | A spawned agent ended in failure |
| `TOOL_EXEC_FAILED` | A tool execution errored |
| `SERVICE_UNAVAILABLE` | A dependent service is down or refusing work |
| `CONTRACT_MISMATCH` | Client and daemon disagree about the contract shape |
| `PROTOCOL_ERROR` | The wire exchange itself violated the protocol |
| `INTERNAL_ERROR` | An unexpected internal failure with no more specific code |
| `ENGINE_CONFIGURATION_ERROR` | The platform was constructed or configured incorrectly |
| `ENGINE_CONTRACT_ERROR` | The platform detected a contract violation on its own side |
| `ENGINE_HTTP_STATUS_ERROR` | An HTTP status error carried no more specific mapping |
| `UNKNOWN` | Nothing more specific could be inferred |

### Kind → representative code

The platform infers a representative canonical code for each `kind` (via `inferKind` and `inferCodeFromCategory`). The mapping is representative, not exhaustive. One `kind` may surface several codes (for example, `auth` covers `AUTH_REQUIRED`, `PERMISSION_DENIED`, and `PAYMENT_REQUIRED`).

| `kind` | Representative `code` |
|--------|-----------------------|
| `auth` | `AUTH_REQUIRED` |
| `config` | `ENGINE_CONFIGURATION_ERROR` |
| `contract` | `CONTRACT_MISMATCH` |
| `network` | `NETWORK_UNREACHABLE` |
| `not-found` | `NOT_FOUND` |
| `protocol` | `PROTOCOL_ERROR` |
| `rate-limit` | `RATE_LIMITED` |
| `service` | `SERVICE_UNAVAILABLE` |
| `internal` | `INTERNAL_ERROR` |
| `tool` | `TOOL_EXEC_FAILED` |
| `validation` | `INVALID_ARGUMENT` |
| `unknown` | `UNKNOWN` |

---

## Contract failure kinds and unmet criteria

> These are not `GoodVibesError` error kinds. They describe how a contract run by the contract runner ended or what its checks read, and can be confused for error kinds.

A contract that fails emits `CONTRACT_FAILED` on the `contracts` event domain with a `failureKind`, also stored as `Contract.failureKind` (`CONTRACT_FAILURE_KINDS`, `packages/engine/platform/src/events/contract.ts`):

| `failureKind` | Meaning |
|---|---|
| `transport` | A unit agent failed on a transient error (5xx, 408, 429, a connection error its transport could not make again) and the unit was not run again (the owner's answer, asked in every permission mode, or its third failure) |
| `max_turns` | Declared on the wire with `turnLimit` and `turnLimitSource`. The runner does not end a contract with it: a unit agent that spends its turn budget is checked and woken with a nudge (the `agent-failed` check trigger) |
| `planning` | The planner agent failed: spawn error, cancel, bound exceeded, or a plan still unparseable after its repairs |
| `budget` | Declared on the wire. The runner does not end a contract with it: a unit held back by the contract's budget ceiling waits in `blocked` with the engine's reason |
| `owner-rejected` | The owner stopped the contract in reply to an escalation; recorded on the contract, which ends `cancelled` (`CONTRACT_CANCELLED`, reason "stopped by the owner") rather than failed |
| `judgment-unavailable` | Jev could not be asked or could not answer: no judgment port was installed, or the endpoint returned an error |
| `zombie` | At startup the contract's workstream snapshot or worktree was gone |
| `other` | Anything else; `reason` carries the message |

The contract's owner agent record fails with the same reason, so `AGENT_FAILED` for the owner carries it too.

Unmet acceptance criteria are not failures at all. A check that finds a criterion unmet emits `CONTRACT_CHECKED` with that criterion's `verdict: 'unmet'` and nudges the unit's agent (`CONTRACT_NUDGED`); the work continues until the criterion reads met or the owner decides. None of this is thrown or reaches the error handler or `PlatformObserver.onError`. See [Contract criteria](./contract-criteria.md).

---

## Typed error codes

Concrete `AppError` subclasses declare a **literal `code`** via `declare readonly code: '<LITERAL>'`, so narrowing to a specific subclass instance gives you that exact literal:

```ts
export class ConfigError extends AppError {
  declare readonly code: 'CONFIG_ERROR';
  // ...
}

export class ProviderError extends AppError {
  declare readonly code: 'PROVIDER_ERROR';
  // ...
}
```

> **`err.code` is not compiler-exhaustive.** A `switch (err.code)` with a `const _exhaustive: never = err.code` default does **not** type-check on a `GoodVibesError` or `AppError` value. `GoodVibesError.code` is typed `EngineErrorCode | (string & {})` and `AppError.code` is plain `string`. Both are wide string types, so the `never` assignment is a type error. The trick only compiles after you narrow to a finite, hand-built union of concrete subclasses, where each branch contributes its literal `code`:

```ts
// Compiles only because `err` is narrowed to a finite subclass union first.
function handle(err: ConfigError | ProviderError): void {
  switch (err.code) {
    case 'CONFIG_ERROR':    /* ... */ break;
    case 'PROVIDER_ERROR':  /* ... */ break;
    default: {
      const _exhaustive: never = err.code;
      throw new Error('unhandled error code: ' + String(_exhaustive));
    }
  }
}
```

Prefer `err.kind` for coarse handling (retry / auth / validation), and `err.code` when you need to disambiguate *which* concrete subclass a given `kind` came from.

## Config errors and the AppError hierarchy

Two distinct error types relate to configuration; do not confuse them:

| Type | Code | Import subpath |
|------|------|----------------|
| `ConfigurationError` | `ENGINE_CONFIGURATION_ERROR` | `@goodvibes/engine/platform/errors` |
| `ConfigError` | `CONFIG_ERROR` | `@goodvibes/engine/platform/platform/types` |

`ConfigurationError` extends `GoodVibesError` directly and is thrown for invalid platform setup (category and kind `config`). `ConfigError` is an `AppError` subclass used by the platform/runtime layer.

`AppError` extends `GoodVibesError` and adds `statusCode`, `guidance`, `detail`, and `rawMessage`; its `code` is widened to plain `string`. The concrete subclasses ship under `@goodvibes/engine/platform/platform/types`:

| Subclass | `code` | Recoverable |
|----------|--------|-------------|
| `ConfigError` | `CONFIG_ERROR` | No |
| `ProviderError` | `PROVIDER_ERROR` | When `statusCode` is in `RETRYABLE_STATUS_CODES` |
| `ToolError` | `TOOL_ERROR` | Yes |
| `AcpError` | `ACP_ERROR` | Yes |
| `PermissionError` | `PERMISSION_DENIED` | No |
| `RenderError` | `RENDER_ERROR` | Yes |

Subclass codes do **not** share one naming convention. `PERMISSION_DENIED` has no `_ERROR` suffix, while the others do.

## Useful fields on every `GoodVibesError`

The class exposes 20 structured fields; `toJSON()` serializes them with `undefined` values omitted.

| Field | Type | Description |
|-------|------|-------------|
| `kind` | `EngineErrorKind` | Primary discriminant for switch/if handling. |
| `code` | `EngineErrorCode \| (string & {})` | Typed error code; canonical for platform errors, any string for caller-supplied codes. |
| `category` | `ErrorCategory` | Fine-grained classification (e.g. `authentication`, `rate_limit`). |
| `source` | `ErrorSource` | Where the error originated (`transport`, `contract`, `config`, etc.). |
| `recoverable` | `boolean` | Whether a retry is expected to succeed: the value the error was given, or else the engine's own retry decision for its fields. |
| `status` | `number \| undefined` | HTTP status code if from a transport response. |
| `url` | `string \| undefined` | Request URL for transport failures. |
| `method` | `string \| undefined` | HTTP method for transport failures. |
| `body` | `unknown` | Parsed response body, when available. |
| `hint` | `string \| undefined` | Human-readable remediation hint from the server; defaults to `next[0]`. |
| `state` | `string \| undefined` | For a refusal: what is true now, in product terms. |
| `next` | `readonly string[] \| undefined` | For a refusal: steps that would get past it, most useful first. |
| `provider` | `string \| undefined` | Provider name if the error originated in a provider call. |
| `operation` | `string \| undefined` | Operation/method name in progress when the error occurred. |
| `phase` | `string \| undefined` | Lifecycle phase in which the failure happened. |
| `requestId` | `string \| undefined` | Opaque ID for log correlation with the daemon. |
| `providerCode` | `string \| undefined` | Provider-specific error code. |
| `providerType` | `string \| undefined` | Provider type/family identifier. |
| `retryAfterMs` | `number \| undefined` | Milliseconds to wait before retrying (rate-limit). |
| `cause` | `unknown` | Original underlying error, preserved without loss. |
