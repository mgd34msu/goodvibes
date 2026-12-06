# @goodvibes/engine/peer-client

Public GoodVibes peer package for distributed-runtime peer APIs and work exchange flows.

Most workspace applications depend on `"@goodvibes/engine": "workspace:*"` from a release-tag checkout (npm publishing is opt-in via `PUBLISH_NPM=true`) and import `@goodvibes/engine/platform/peer`. These modules are subpath exports of the engine package.

```ts
import { createPeerApiClient } from '@goodvibes/engine/platform/peer';

const peer = createPeerApiClient({
  baseUrl: 'http://127.0.0.1:3421',
  authToken: process.env.GOODVIBES_TOKEN,
});

const work = await peer.work.pull();
```

Use this surface for pairing, heartbeat, work pull, and work completion flows without pulling in the broader main platform.

## Pairing, work, and lifecycle

```ts
// Request a pairing challenge for operator approval. `peerKind` is 'node' or
// 'device'; `label` is required.
const pairing = await peer.pairing.request({ peerKind: 'node', label: 'my-runner' });

// Pull a work item, then report its outcome by work id. `status` is one of
// 'completed', 'failed', or 'cancelled'.
const job = await peer.work.pull();
await peer.work.complete('work-123', { status: 'completed' });

// Release resources when finished (also exposed via Symbol.dispose).
peer.dispose();
```

Advanced consumers can also build directly from a preconfigured transport and contract:

```ts
import { getPeerContract } from '@goodvibes/engine/platform/contracts';
import { createPeerRemoteClient } from '@goodvibes/engine/platform/peer';
import { createHttpTransport } from '@goodvibes/engine/platform/transport-http';

const transport = createHttpTransport({
  baseUrl: 'http://127.0.0.1:3421',
  authToken: process.env.GOODVIBES_TOKEN,
});

const peer = createPeerRemoteClient(transport, getPeerContract());

// Peer identity comes from the bearer peer token, not the request body. The
// heartbeat input carries liveness metadata only (capabilities, commands,
// version, clientMode, metadata).
const heartbeat = await peer.peer.heartbeat({ capabilities: ['work'], version: '0.35.0' });
```

## See also

- Main platform: [`@goodvibes/engine/platform`](../platform/README.md)
- [Getting Started](../docs/getting-started.md)
