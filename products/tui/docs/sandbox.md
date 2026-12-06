# Sandbox

## Per-command exec sandbox

On Linux with bubblewrap (`bwrap`) and on macOS with Seatbelt (`sandbox-exec`), with `sandbox.enabled` true (the default where the host probe passes), shell commands the `exec` tool runs execute inside an OS sandbox boundary. The workspace stays writable, the rest of the filesystem is read-only (with `$HOME` masked), `/tmp` is isolated, and direct network access is off by default. Where neither backend is present (for example, Linux without bubblewrap or native Windows), the exec path is unchanged and the sandbox reports itself unavailable rather than claiming a boundary it cannot deliver.

A command runs without asking you as contained only when you would otherwise be asked about nothing but where it could reach (in `ask-me`, for example, a command that might send secrets out): the boundary answers that, and the decision records that the sandbox settled it, not you. A call that goes to you for any other reason (it deletes something that cannot be brought back, loosens a security setting, or is on the list only you decide) is always asked, or held for you in `just-vibes`, contained or not.

Whether the host can provide the boundary is checked once when the program starts, and the `exec` tool and the approval decision both use that one reading, so a command is never auto-approved as contained and then run on the host; installing bubblewrap takes effect after a restart. Whether the sandbox is wired at all is decided when a session starts, so turning `sandbox.enabled` on mid-session applies to the next session. Once it is wired, `sandbox.enabled`, `sandbox.workspaceWritable` and `sandbox.egressAllowlist` are read for every command, so a change applies to the next command; turning `sandbox.enabled` off mid-session makes later commands run on the host, and the approval decision follows, asking you instead of auto-approving. A `cmd_base64` command is judged by the text it decodes to, exactly as `exec` runs it. An `exec` request that carries `file_ops`, a command entry `exec` would refuse (`cmd_base64` that is not base64, or `cmd` and `cmd_base64` that disagree), or a working directory other than the session's is always shown to you, never auto-approved by the sandbox.

Four list settings adjust the boundary:

| Key | Holds | Notes |
| --- | --- | --- |
| `sandbox.workspaceWritable` | Absolute paths | Extra paths the sandboxed command may write. A relative path is refused when you set it. |
| `sandbox.egressAllowlist` | Command names | A command line gets direct network access back, as a named, visible escalation, when every command in it is listed and the active decision model reads a network need (`["*"]` counts every command as listed when the decision model reads a need). In intentional Classic mode (no decision model configured), the sandbox falls back to explicitly named commands on `sandbox.egressAllowlist` (never bare `'*'`); everything else runs fully offline. You are asked about that network once, when the command runs, and the answer applies to that run only. A `working_dir` outside the session's project root is refused for a sandboxed command. |
| `sandbox.egressDomains` | Domain patterns (`exact` or `*.domain`) | Specific domains reachable from sandboxed commands through the host-side egress proxy while keeping direct network access off. Rejects bare `*`, IP literals, localhost, and private/SSRF targets. Applies from the next command. |
| `sandbox.secretInjections` | `"domain\|Header-Name\|secretKey"` or `"domain\|Header-Name\|prefix\|secretKey"` rules | Secret headers resolved strictly on the host from the secret store and injected only into matching egress-proxy requests, so sandboxed processes never see raw credentials. Applies from the next command. |

`sandbox.judgment` (`off`, `annotate`, `auto-approve`) controls whether a model-judgment reading annotates, or with explicit opt-in settles, the ask raised when a sandboxed command needs host access. It never auto-denies.

Review the current state on the Sandbox setting tab of Permissions and safety (the menu, `Ctrl+G` then `m`) and the live sessions on its Sandbox sessions tab.

## REPL and MCP isolation

The `repl` tool is registered only where the exec sandbox is available, and each evaluation is one fresh command through the exec path (`bun -e` for JavaScript, TypeScript and SQL, `python3 -I -c` for Python), so it runs inside the same boundary as any command. A GraphQL evaluation only parses and validates, in process; nothing is executed.

`sandbox.mcpIsolation` decides how stdio MCP servers start. `auto` (the default) automatically runs each stdio server inside its own OS sandbox boundary (bubblewrap on Linux, Seatbelt `sandbox-exec` on macOS: the workspace and `sandbox.workspaceWritable` paths writable, system files, safe OS toolchain/cache paths, and the server's own install read-only, `$HOME` secrets hidden and `/tmp` private, and the host network shared since most servers call out), falling back to host processes where no OS sandbox exists. `contained` enforces strict fail-closed containment and refuses to start a server when no OS sandbox backend is available (and `/mcp` shows why). `disabled` runs all stdio MCP servers as host processes. Individual servers can override via their `sandbox` field in `mcp.json` (`sandbox: true`, `sandbox: false`, or an options object; project-local `mcp.json` can only tighten containment, never widen it). `sandbox.mcpIsolation` is one value for every program on this machine, kept in the daemon's settings: the Sandbox setting tab controls it, and each program restarts its running stdio servers when it changes (at once when idle, and a server in the middle of a call as soon as that call ends).

"Start a sandbox session" on the Sandbox sessions tab opens a session (the form opens on Contained commands, network off) whose commands ("Run a command in a sandbox session") start inside the same boundary.

On native Windows there is no boundary; run GoodVibes inside WSL 2 with bubblewrap installed to contain commands and MCP servers.

The QEMU backend was retired, and with it the settings that chose a VM: on load, `sandbox.qemu*`, `sandbox.vmBackend`, `sandbox.replIsolation` and `sandbox.windowsMode` are removed from a settings file, and a VM `sandbox.mcpIsolation` mode (`shared-vm`, `hybrid`, `per-server-vm`) becomes `contained`, with one receipt. Nothing in Permissions and safety offers it.
