# Configuration

The daemon's `config` commands read and write settings on this machine. They work
without a running daemon and do not accept the remote `--host`, `--port`, or
`--token` options. Use the same selected homes as the daemon whose
settings you intend to change.

## Homes

The tree root is the directory containing `.goodvibes`. The daemon identity
directory is a separate selection:

| Selection | Default | Override |
| --- | --- | --- |
| Tree root | Login home | `GOODVIBES_HOME` |
| Daemon identity directory | `<tree-root>/.goodvibes/daemon` | `--daemon-home`, otherwise `GOODVIBES_DAEMON_HOME` |

The daemon has no working folder: it serves every project at once, and each
program and each schedule names its own project. The folder it is started in
means nothing to it.

`GOODVIBES_HOME` names the parent of `.goodvibes`, not `.goodvibes` itself.
Changing only the daemon identity directory does not move the whole tree.
Relative overrides resolve from the invocation's current directory. Blank home
environment overrides are ignored.
The CLI does not change the parent process's environment or working directory.
See [CLI ownership](../src/cli/configuration.ts) and
[home resolution](../../../packages/engine/platform/src/platform/config/goodvibes-home.ts).

## Settings files and precedence

The daemon keeps its own client-scoped surface settings in the `daemon-host` directory
(for example `telemetry.otelMode`, `display.*`, or `update.intervalMinutes`), so a local
preference chosen in the terminal app does not change the daemon's own surface file. Its
first start with that file begins from a copy of the terminal app's file, which it read
before; after that the two are separate. Its workspace state stays in the `tui` directory,
and its daemon-owned settings (including `service.*`, `permissions.mode`,
`provider.model`, and `provider.reasoningEffort`) have a separate store.
See the [surface declaration](../src/config/surface.ts).

| Settings tier | File | Role |
| --- | --- | --- |
| Global surface | `<tree-root>/.goodvibes/daemon-host/settings.json` | Local surface preferences |
| Shared | `<tree-root>/.goodvibes/shared/settings.json` | The six shared settings listed below |
| Daemon | `<daemon-identity-directory>/settings.json` | Settings owned by the daemon |

`<project>/.goodvibes/settings.json` applies only per-project inside terminal or
Agent sessions and daemon-hosted project turns—never to `goodvibes-daemon`'s own
settings (the daemon runs from its own internal home folder and has no working
folder).

Settings start with schema defaults, then load the global surface file.
The shared tier overlays only `provider.decisionRouter`, `tts.provider`,
`tts.voice`, `tts.speed`, `tts.llmProvider`, and `tts.llmModel`. The daemon tier
overlays daemon-owned keys after those files. An absent stored value leaves the
earlier value in effect. Launch overrides take precedence over the resolved settings.

This is a precedence rule for the keys each tier owns, not permission for every
tier to override every key. In particular, `provider.model`,
`provider.reasoningEffort`, `permissions.mode`, and `service.*` are daemon-owned
keys rather than shared-file or surface-local keys: ordinary `config set` writes
them to the daemon settings file (`<daemon-identity-directory>/settings.json`),
and every program on the machine reads that one value.
See [settings loading and writes](../../../packages/engine/platform/src/platform/config/manager.ts),
[shared settings](../../../packages/engine/platform/src/platform/config/shared-config-tier.ts),
and [key ownership](../../../packages/engine/platform/src/platform/config/config-ownership.ts).

An existing settings file that cannot be safely read is not a fresh installation.
The command can fail instead of replacing that file or silently using defaults.

## Persistent changes

```sh
goodvibes-daemon config list --json
goodvibes-daemon config get controlPlane.port --json
goodvibes-daemon config set controlPlane.port 4321
goodvibes-daemon config unset controlPlane.port
```

`list` reports schema settings and their effective values. `get` reads one known
key. `set` parses JSON values, booleans, and numbers before applying the schema's
validation and managed-setting locks. Otherwise, the value remains a string.
Unknown keys, invalid values, missing arguments, and write failures are refused.

The owning key determines where a persistent `set` writes:

| Key group | Destination |
| --- | --- |
| Daemon-owned keys, including `controlPlane.*`, `surfaces.*`, `hostedSessions.*`, `cluster.*`, `judgment.*`, `push.*`, `cloudflare.*`, `service.*`, `permissions.mode`, `provider.model`, and `provider.reasoningEffort` | Daemon settings file |
| The six shared keys (`provider.decisionRouter`, `tts.provider`, `tts.voice`, `tts.speed`, `tts.llmProvider`, `tts.llmModel`) | Shared settings file |
| Other client-scoped builtin keys, including `telemetry.otelMode`, `update.intervalMinutes`, and local presentation settings (`display.*`) | Global surface settings file |

The ownership source defines the complete set: every settings domain states
whether the daemon or each client acts on it. Because the terminal app and the
agent read daemon-owned keys from the same daemon settings file, a decision-model,
web-push or Cloudflare setting saved from any product configures the daemon. The
CLI has no project-write flag and neither reads nor edits per-project
`<project>/.goodvibes/settings.json` files (those apply only inside terminal or
Agent sessions and daemon-hosted project turns, never to `goodvibes-daemon`'s
own settings). `unset` removes the global preference and applicable daemon or
shared preference, returning `goodvibes-daemon`'s effective value to the schema
default.

See the [daemon settings store](../../../packages/engine/platform/src/platform/config/daemon-config-tier.ts).

## Overrides for one launch

`serve` accepts repeatable `-c` or `--config key=value`, `--enable`, `--disable`,
`--provider`, `-m` or `--model`, and endpoint flags. They change the running
configuration without persisting those values to settings files.

The daemon applies explicit config values first, feature toggles next,
provider/model selection next, and host/port flags last. An explicit provider
wins over the provider embedded in the model argument, regardless of argv order.
Unknown features, keys, or invalid values refuse serving. Reloading settings
preserves active launch overrides. Starting without those flags omits them.
An explicit setting write or reset on the same running configuration manager
also supersedes the affected override.
These flags do not establish the account or runtime authority needed to activate
a configured service. See [serve preparation](../src/cli/serve.ts),
[override parsing](../../../packages/engine/terminal-shell/src/cli-config-overrides.ts),
and the [command reference](commands-reference.md#serve-default).

## Output and running services

Credential settings are redacted in text and JSON output, including nested
values. A supported `goodvibes://secrets/` reference can remain visible because
it is a pointer. Redaction cleans the output. A credential key (such as `surfaces.telegram.botToken`) is
never written to a settings file as plain text: `config set` stores the value in the secret
store and the settings file keeps a `goodvibes://secrets/` reference, and a credential key
with no secret-store route refuses a literal value. If safe output cannot be prepared before a write, settings remain
unchanged. If reporting fails after a completed write, the receipt preserves the
write outcome with a redacted value.

JSON `list` includes `data.settingsFile`, the global surface settings path. That
field is not the destination of every key. Current CLI receipts do not enumerate
per-key origins, destination tiers, or completed runtime reloads. How values are
redacted in the output: [`config`](commands-reference.md#config).

The runtime watches its settings files, but a successful write does not prove a
listener has rebound or a provider is usable. Inspect `status` for the actual
bound endpoint and service health. Plain-text `config set` output includes a
general restart warning. Service restart requires the supported installed
service composition.
See [deployment boundaries](../README.md) and
[troubleshooting](troubleshooting.md#port-conflicts-and-webui-exposure).
