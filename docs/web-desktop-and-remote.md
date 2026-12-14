# WebUI, Desktop App, Remote Access & Cluster Mesh

GoodVibes v4 shares **one React WebUI** (`apps/web`) and **one WebSocket client runtime** (`packages/client-runtime`) across the browser, mobile PWA, and the thin Tauri v2 Desktop shell (`apps/desktop`).

---

## React WebUI & Tauri Desktop Shell

Launch the built-in web server directly from the daemon:

```sh
bun run build:web
goodvibes web --port 4878
```

Or run the live Vite dev server alongside the daemon:

```sh
bun run dev:daemon
bun run dev:web
```

### Workspaces & 100% Web/Desktop Parity

- **Chat**: Streaming markdown, syntax highlighting, attachments, queued follow-ups, mid-turn steering (`Ctrl+Enter`), approval cards, Provider-first `ModelPicker` (with persisted defaults & reasoning effort), and branch compare drawer.
- **Developer Cockpit**: Active-only **Fleet** orchestration DAG, multi-file **Diff Multibuffer** with hunk staging/reversion, **Multi-tab xterm VT100 PTY**, and **Embedded Live Preview** with dev-server port scanning.
- **Work**: Projects, Git worktrees, tasks, CI Watch, and GitHub/GitLab/Forgejo/Linear/Jira integrations.
- **Library**: Persistent Memory, Knowledge Wiki/Graphs, Skills, Hooks, Prompt Templates, and Bookmarks.
- **Personal**: Calendar, Email, Occasions, Check-ins, Voice, Home Assistant, and tokenized Payments.
- **Places**: Remote Access, Paired Devices, Peer Links, Cloudflare Tunnel, Tailscale, SSH Hosts, and Cluster Mesh nodes.
- **Settings & `Ctrl+K` Command Palette**: Providers & OAuth subscriptions, Autonomy Slider, Modules, Permissions, Migration, and Support Bundle export.

The Tauri v2 Desktop shell (`apps/desktop/src-tauri`) wraps `apps/web` with strict loopback discovery, hardened CSP (`tauri.conf.json`), validated `goodvibes://` deep links, and zero duplicated UI logic.

---

## Device Pairing & Authentication

- **Local Owner Auth**: Daemon writes a `0600` bearer token to `~/.goodvibes/next/daemon.json` and verifies tokens in constant time.
- **Scoped QR Device Pairing**: Generate short-lived, single-use, rate-limited pairing codes (`goodvibes pair` or WebUI **Settings → Remote / Devices**) and scan with the built-in mobile QR scanner (`PairingQrScanner`).
- **Step-Up Authentication & Origin Validation**: Sensitive admin RPCs enforce step-up verification, and WebSocket upgrades / cookie logouts validate `Origin` strictly against allowed loopback and configured remote origins.

---

## Remote Access & Tunnels

Enable only the remote transport modules you need via `/modules` or **Settings → Modules**:

- **E2EE Remote Relay (`mod-remote-access`)**: End-to-end encrypted relay channel for reaching your local daemon from phones or laptops without exposing plaintext traffic to relay infrastructure.
- **Cloudflare Tunnel Control Plane (`mod-cloudflare`)**: Manage `cloudflared` named/quick tunnels, custom hostnames, and reachability health directly from GoodVibes.
- **Tailscale (`mod-tailscale`)**: Tailnet status, peer discovery, and Tailscale Serve/Funnel integration.
- **Peer Links (`mod-peer-links`)**: Scoped cross-owner/peer daemon links with monotonic permission ceilings (`session.tightenCeiling`) and restricted worktree controls.

---

## Multi-Machine Cluster Mesh & Power Management

- **Cluster Mesh (`mod-cluster`)**: Discover, authenticate, and coordinate tasks across multiple GoodVibes daemons over an authenticated mesh transport with heartbeat health, capability routing, and remote job dispatch.
- **Power Management (`mod-power`)**: Prevent sleep during long-running autonomous turns/fleet runs (`systemd-inhibit` / `caffeinate`) and monitor battery/AC status.
