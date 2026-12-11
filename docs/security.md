# GoodVibes v4 Security Model

- **Model-Agnostic Decisions System (`packages/judgment` + `packages/policy-jev`)**: Supports hosted Jev or any self-hosted System One-compatible decision model with ordered failover and 8 specialized decision batteries (tool exec, file write, sensitive path, external exposure, credential access, delegate spawn, network fetch, payment spend).
- **Taint & Exposure Boundaries**: Reading untrusted external content (web fetch, browser, email, external channels) marks the session externally exposed and propagates via `exposure.inherit` to spawned child subagents; explicit owner turns and Jev escalation guard privileged actions.
- **3-Tier Redaction (`packages/redaction`)**:
  - `local`: masks verified credentials, inline secrets, and Luhn-valid payment cards ONLY — never hiding `/home/<user>` or collapsing normal terminal/tool output to `[REDACTED]`.
  - `export`: `local` + owner-profile and home-path/username anonymization (used for session export and `support.bundle`).
  - `telemetry`: metadata and counters only.
- **OS Sandboxing (`packages/sandbox`)**: `bwrap` (Linux) and Seatbelt `sandbox-exec` (macOS) contained process execution with sanitized environments and workspace containment.
- **Encrypted Secrets (`packages/secrets`)**: AES-256-GCM at-rest secret storage (`0600` keyfile) enforcing `CredentialScopeRegistry` (`daemon-needed` vs `surface-local`).
- **SSRF & DNS Rebinding Protection**: Blocks loopback, RFC1918, CGNAT, multicast, Teredo/ISATAP/ULA/link-local IPv6, and cloud metadata IPs (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`) across literal hosts, DNS resolution, and every redirect hop.
- **Antigravity (`agy`) Safety Rule**: `packages/driver-antigravity` is built behind `AgentDriver` and unit-tested strictly against local stubs. No live or E2E testing is performed against Antigravity until Google clarifies its Terms of Service and Acceptable Use Policy.
