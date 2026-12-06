# Native work ledger foundation

This engine seam does not wire a runner, create another executor or replace the
planning UX. It is persisted, live, in the project's knowledge store: the
`work_ledgers` and `work_ledger_events` tables, through the KnowledgeStore adapter
(`knowledge/store-work-ledger.ts`, opened by `KnowledgeStore` for each project),
never a second database. Import the supported
narrow `@goodvibes/engine/platform/platform/workflow/work-ledger` subpath. The platform
root and broad workflow barrel deliberately do not re-export this authority seam.

## Trusted composition and consumers

`createWorkLedger({ projectId, storage, clock })` returns `{ service, authority }`.
Keep `authority` in the trusted host. It mints opaque instance-local actor handles
from authenticated `{actorId, projectId, role}` and can revoke them. Structural
copies, persisted handles, and handles from other instances fail authentication.
Restarting restores records, never identities or approval grants. This guarantee
is local to the authority owner's event loop; distributed hosts need routing to
that owner or durable authorization epochs at publication.

The consumer surface is:

- `readSnapshot(actor): Promise<WorkLedgerSnapshot>`
- `history(afterSequence, actor): Promise<readonly WorkLedgerEvent[]>`
- `lookupSubmission(requestId, actor): Promise<WorkLedgerSubmission | null>`
- `subscribe(actor, listener): () => void`
- `execute(command, actor, {signal}?): Promise<WorkLedgerResult>`
- `close(): Promise<void>`

`readSnapshot`/`history` reject `WorkLedgerAccessError` with codes `closed`,
`forbidden`, `invalid_cursor` (history only), `invalid_state`, or `storage_error`.
Subscribe admission can throw `closed`/`forbidden`; storage subscription errors
propagate. A callback must be short and nonblocking. Promise-returning observers
are never awaited, and thrown/rejected observers cannot change write receipts or
strand `close`. Notifications are best-effort detached snapshots, not a reliable
transport. Subscribe first, then read snapshot and catch up with history(cursor);
ignore cursors already seen. On reconnect, catch up again from durable history.
Unsubscribe is idempotent; revocation and close detach owned subscriptions.

Admission ownership is reserved before entering adapters, command getters or
other host hooks. A synchronous reentrant `close()` cannot miss the operation
that invoked it. Subscription cleanup ownership is also installed before the
adapter runs; failed admission silences queued notifications and late-returned
cleanup executes exactly once. The close promise is published before cleanup
hooks, so reentrant and repeated closes share one drain.

`close` stops new admissions and notifications, then drains all already admitted
reads and commands. Already admitted writes can commit. Reads still in flight
reject `closed` after their underlying read finishes. Hosts must bound storage
I/O themselves; this module does not pretend a stuck store has drained.

## Explicit source submissions

The trusted `submit_native` command captures exact goal/ordered criteria,
versioned source provenance, work, its first claimed attempt and its replay
receipt in one transaction. Source IDs and session come from the host; the
wire accepts only stable request/input identity, expected revision and explicit
requirements. This creates no execution or verification receipt. Source-bearing
work cannot be changed through legacy `revise`; historical source-less work
retains its existing record editing behavior. Actor-scoped `lookupSubmission`
returns the immutable original event after an acknowledgement is lost.

Ledger format 2 was introduced in KnowledgeStore schema 5. Migration validates old command
replay/history before adding absent-source markers; it never synthesizes source
authority for old records. Native execution and intent records are preserved.
See [native work ledger](../../../../../../../products/tui/docs/native-work-ledger.md)
for the authenticated host/client and explicit execution boundary.

## Revision and receipt semantics

Every command has `requestId` and `expectedRevision`. The latter is the global
project-ledger revision (including create and record_evidence), not the work's
revision. Each accepted non-replay advances it once. Rejected commands do not
consume request IDs or advance state. Exact replay is scoped by authenticated
actor ID + request ID + canonical schema-normalized command + role and returns
the original event, even after the expected revision is old or an abort follows.
Changed request content returns `request_conflict`. Authenticate before replay.
New IDs come from the trusted host, never prose. Ownership transfers create new
attempt IDs linked to predecessors. Claims and reports cannot take over another
owner's attempt. Coordinator transitions are explicit.

Execute returns one of:

- `accepted`: `{replayed, event}`. The event is a durable receipt.
- `rejected`: `{code, reason, revision}`. No state change. Codes include conflict,
  stale_evidence, forbidden, cancelled, invalid_command, invalid_transition,
  not_found, request_conflict, closed, invalid_state and host_error.
- `indeterminate`: `{requestId, actorId, reason}`. Store I/O did not establish a
  durable outcome. Reconcile using an exact retry with the same request ID and
  command. Do not invent a new request ID or tell the caller it was cancelled.

The storage adapter owns one serialized transaction across **all** writers. It
loads fresh state under its lock, calls the synchronous decision once, rejects
async decisions, and accepts publication without any intervening await or hook.
Keep the lock through persistence. The callback is an admission/commit decision,
not by itself a durability claim. Resolve only after persistence succeeds;
postcommit cache, observer, cleanup and notification errors must not change the
receipt. If persistence is uncertain, throw so the service returns indeterminate.
Read/rename alone and a stale sql.js image do not implement this contract.

Actor revocation, AbortSignal, state revision and evidence currentness are checked
inside the transaction; the final actor/abort guard follows clock/ID hooks and
next-state validation. Abort/revoke after publication acceptance does not undo
that transaction. Only its durable/indeterminate result describes the outcome.
No cancellation command is allowed to bypass the host runner's cancellation or
approval boundaries. Ledger actions are record edits, never grants to execute.

## Reported state and verification

A complete report remains **unverified** until a trusted verifier records current
evidence. Evidence targets `{workId, workRevision, criteriaRevision, attemptId,
attemptRevision}`. Edits invalidate previous verdicts; stale async targets cannot
apply. Evidence acceptance advances the ledger revision only, avoiding instantly
invalidating itself. The verification states are unverified, verified, failed,
unavailable and stale. There is no fallback promotion when evidence is absent.

`record_evidence` additionally takes `outcome`, `reason`, `references`, `source`
(`host_check` or `judgment`), and `criteriaResults`. Each result has
`criterionIndex`, `status` (satisfied/unsatisfied/unknown), and reference strings
that match unique supplied reference `ref`s. A verified verdict requires
host_check, exactly every criterion satisfied, and content-identified references
(with digests) for every criterion. Judgment-only, incomplete or URI-only claims
cannot become verified. Failed/unavailable evidence can carry partial checks.

The core validates the shape and revision binding of an attestation; it cannot
prove a tool ran or that a digest is true. The authenticated verifier adapter
must obtain genuine runner/check results and validate content identities before
issuing that attestation. Never expose the verifier handle or authority to model
payloads as an approval bypass. Host integration and end-to-end execution proof
are still pending, rather than implied by these focused tests.

The store must preserve history and receipts atomically. Reads fail closed on
invalid state/receipt/event relationships; they never reset corrupt state. This
foundation does not silently prune history, receipts, evidence or live work.
A production retention/migration policy is separate integration work.


## Production persistence and shutdown

The regular KnowledgeStore owns the only database. Trusted composition calls
`await knowledgeStore.openWorkLedgerStorage(projectId)` then supplies that
storage to `createWorkLedger`. The daemon runtime composes one native authority
owner and exposes only its service. Independent processes may coordinate file
writes, but authentication and revocation remain routed through the authority
owner; this does not implement distributed revocation epochs.

Each project has one `work_ledgers(project_id, format_version, revision,
state_json)` row holding its current works, attempts and evidence, and one
`work_ledger_events` row per history event with that event's request receipt
(actor, request id, signature). A command appends its events and replaces the
project row in one transaction, so a write does not grow with the history. A
row written by an earlier build (format 2: the whole ledger in one row) is read
as before and stored in the new form on its next write. Legacy source metadata remains
unchanged and is never converted into authority or verification. Old binaries
refuse schema v2. The work plan's task rows are not copied into the ledger and no
duplicate editable mirror is created.

All KnowledgeStore initialization, ordinary saves, batches and ledger writes
share the canonical database `.knowledge-lock`. The existing pending save queue
runs in admission order. A ledger transaction blocked by unsaved local changes
or an active batch fails admission before invoking its decision callback; dirty
local edits are never discarded. Stale ordinary saves fail instead of replacing
newer ledger state. Coordination is for cooperating processes on one local host
and PID namespace, not rogue writers or distributed filesystems. Hardlinked
file aliases and malformed/live strict lock ownership are refused.

Publication writes a same-directory temporary file, fsyncs it, renames it, then
fsyncs the complete canonical directory ancestry through the root. Acquisition
also reestablishes the full ancestry even when directories already exist: they
may be remnants of a failed mkdir/fsync attempt. Symlink aliases additionally
establish the canonical target ancestry. Existence is never a durability receipt.
Failure before rename leaves the old file; failure after rename and before
parent sync is indeterminate and never restores old bytes. Exact no-op retries
read authoritative disk and synchronize both the observed file and its full ancestry
before returning a durable receipt. Cleanup and observer failures after durable
publication cannot turn success into rollback; failed mirror refresh fences
ordinary cache operations. Corrupt or truncated existing images and missing
current-version ledger tables are refused before schema repair or ordinary saves.
An owner that has observed its database also refuses subsequent disappearance.
A newly constructed owner cannot tell from the database file alone that it was
deleted before process startup. After every durable commit the store therefore
records the project's revision in a sibling file, `<database>.work-ledger-revisions.json`
(the highest revision per project, never lowered). An owner that opens a database
holding a lower revision than that record refuses to read or write the ledger and
says why: the file was deleted, replaced by an older copy or restored from a
backup. Restore the database that held the recorded revision, or delete the
marker file to accept the ledger as it stands. A missing or unreadable marker is
treated as no record, and a failed marker write never fails a commit, so deleting
the database and the marker together is still indistinguishable from first creation.

Notifications use local wakeups and an owned, unreferenced polling fallback for
cross-process changes. They may coalesce; snapshots and history cursors are the
catch-up authority, not notification counts. Storage close removes observers and
drains admitted work. Backing-store close also drains active ordinary batches
and their deferred saves. Native runtime close immediately fences service admission,
then awaits ledger/storage shutdown before its backing KnowledgeStore closes.

This slice does not launch agents, grant cancellation/execution approval, or
execute verifiers. Future runtime/source projection needs an atomic outbox and
downstream deduplication; a postcommit observer is not an outbox. Process-kill
checks establish old-or-new whole-file recovery only, not power-loss durability.

## Service graph versus process host

The durable adapter and daemon service-graph composition use the native ledger
core. Their drain contract is exercised through `RuntimeServices.close()` and
the existing acquisition/disposal scopes. A process host must await that close
before process teardown. Ledger drainage alone does not establish shutdown of
listeners, signal handlers, or the facade restart fence; those process-host
behaviors require their own integration evidence.


Remote reads are available through the separate supported
`@goodvibes/engine/platform/platform/workflow/work-ledger/operator-read-client`
subpath. It exports `createOperatorWorkLedgerReadClient` and
`OperatorWorkLedgerReadOptions`, and consumes an existing authenticated operator
client. Its return type is the same `WorkLedgerReadClient` used by local bindings.
The local ledger barrel does not import this transport. The platform's existing
operator-client dependency remains one-way; no operator-client-to-platform reference or
copied reader authority/type contract is introduced.

## Bounded legacy import

As described in
[`legacy-ledger-migration.md`](../../../../../../../products/agent/docs/legacy-ledger-migration.md),
the legacy planning interview and manual legacy-import operator RPC/HTTP
endpoints are retired (no gateway method imports legacy planning records).
Starting in v3.6.0, the daemon host automatically carries a project's old
planning records into Work once on startup via `carryOldWorkRecords`
(`carry-old-records.ts`), wired from the daemon service graph.

At startup, `carryOldWorkRecords` checks the announce-once completion mark
(`work-records-carried:<projectId>`) and exits early when carry-forward has
already finished for the project. Otherwise it waits for the knowledge store,
lists the project's legacy planning sources (`oldPlanningSourceIds`, matching
connector `goodvibes-project-planning` with `metadata.projectPlanning === true`
and the project ID), reads each persisted source image and generation through
`getLegacyImportRecord`, and issues a short-lived host `coordinator` actor
(revoked in `finally`). For each batch it reads the current ledger snapshot,
prepares a canonical manifest with `prepareLegacyWorkLedgerMigration`
(`legacy-import.ts`, bound to the daemon's `hostId`, `projectId`,
`expectedLedgerRevision`, persisted sources, and `occupiedWorkIds`), and
executes the internal `{type:'import_legacy', requestId, expectedRevision,
manifest}` command through `WorkLedgerService.execute`.

If a whole-project batch exceeds the 256 KiB serialized command bound
(`LEGACY_IMPORT_MAX_BYTES`, without truncation) or hits a conflict because some
records are already in Work, `carryOldWorkRecords` falls back to carrying one
source at a time so nothing is dropped; sources whose projected work IDs already
exist are left untouched. When every record succeeds or is already present, the
host writes the announce-once completion mark and emits one summary notice to
the owner. If any record cannot be read or carried, no completion mark is
written, a one-line notice is emitted, and the daemon retries on the next start.

The internal `import_legacy` transaction remains storage-only and
non-destructive: it never starts an attempt, grants runner permission, or turns
legacy `executionApproved`/`verified`/`reported` flags into current execution or
verification authority. No attempts, ownership claims, or evidence are created,
and the original knowledge source rows are only read (never modified or
deleted), so returning to an earlier version still reads them.

One import is one atomic event and receipt under the existing durable SQLite
transaction. Admission requires a `coordinator` actor and checks the host and
project binding, aggregate revision, every full persisted source image and
generation (`assertLegacyWorkLedgerSourcesCurrent`), target and entity identity
uniqueness, and bounded transport limits (256 KiB command, 512 KiB history
event, and 1,000,000-byte snapshot). The dedicated event is
`{type:'import_legacy', sequence, actorId, requestId, at, manifest, works}`;
readers discriminate its type before inspecting ordinary single-work fields.
Exact same-principal replay checks the durable receipt first, while a changed
command with the same `requestId` fails.

Read history uses `WorkLedgerReadEvent`. Without current `read:knowledge`, an
import keeps its sequence and native work projection but returns `manifest:null`
and `provenance:'requires_read_knowledge'`. No raw source, fragment, command or
receipt is returned. Authorized knowledge readers recover the complete manifest.
Local read bindings likewise require explicit `allowLegacyProvenance:true` from
trusted host composition. Products show protected provenance honestly while
keeping ordinary work and history cursor continuity available.

Snapshots and history pages also carry current `provenance` visibility. A scope
change is observable even when no ledger revision changes. Remote readers notify
subscribers on projection changes, apply every newly observed restriction, and
fence already-launched permissive responses until a new authorized read succeeds.
Agent and TUI immediately discard protected cached manifests, keep native work and
history continuity, and refetch provenance after a new grant. TUI rotates its view
identity at this permission boundary so interaction-frozen rows cannot retain raw
source text. These are projection signals, never execution grants.
