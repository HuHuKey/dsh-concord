# dsh-concord

Native [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) Cordis plugin for **Concord-style multi-agent collaboration** — supporting **both zero-deploy local mode and authenticated remote Hub mode** with zero external npm dependencies.

## Features

- **Dual deployment modes (`auto` / `local` / `remote`)**:
  - **Local mode (default, zero deployment)**: Embedded `node:sqlite` (WAL mode) resolved via Git `commondir`, so all linked Git worktrees share one board and wake each other in-process (`steer` / `queue`).
  - **Remote mode**: Connect multiple machines to one shared Concord Hub over HTTPS (or private LAN/Tailscale HTTP) with Bearer token authentication, automatic Git-origin workspace alignment, and **real-time SSE cross-machine session wakes**.
  - **Self-hosted Hub (embedded or standalone CLI)**: Either enable `server.enabled: true` inside a local DSH Host or run `dsh-concord-hub` headless on any Linux server / VPS / Docker container.
- **Zero native npm dependencies**: Uses only Node.js built-ins (`node:sqlite`, `node:http`, `fetch`, `node:crypto`), so `dsh plugin add` never fails on pnpm 11 native build scripts.
- **Five native DSH tools** (identical interface in both local and remote modes):
  - `concord_inspect`: Inspect agents, tasks, progress updates, and messages.
  - `concord_register`: Register/update session alias, role, and status (and activate SSE wake stream in remote mode).
  - `concord_task_upsert`: Create or atomically update tasks with optimistic concurrency (`expected_version`) and automatic file-overlap warnings.
  - `concord_check_overlaps`: Check repo-relative file paths against active tasks owned by other sessions.
  - `concord_send_message`: Record a message and wake the target DSH session in-process (local) or via SSE push (remote).

## Install

```bash
dsh plugin add github:HuHuKey/dsh-concord
```

Requires DSH `>=0.2.0-rc.1 <0.3.0-0` and Node.js `>=22.19.0`.

## Deployment Topologies

### 1. Local Mode (Default — Zero Setup)

Just install the plugin. In `mode: auto` (default), when `remoteUrl` is not set, `dsh-concord` stores state in `<primary-repo-root>/.concord/dsh-concord.sqlite` (shared automatically across all linked Git worktrees of that repository) and wakes sibling sessions directly inside the DSH Host.

### 2. Standalone Remote Hub + Remote DSH Clients

Start the headless Hub on a server (VPS, LAN box, or Tailscale node):

```bash
export DSH_CONCORD_SERVER_TOKEN="replace-with-a-strong-random-token"
npx --package github:HuHuKey/dsh-concord dsh-concord-hub \
  --host 0.0.0.0 \
  --port 8787 \
  --data-dir ~/.dsh-concord/hub
```

> Put a reverse proxy (Caddy / Nginx / Cloudflare Tunnel) in front of port `8787` for HTTPS on public networks, or bind over Tailscale / WireGuard.

Then on each DSH client machine, set environment variables (or edit `cordis.patch.yml`):

```bash
export DSH_CONCORD_REMOTE_URL="https://concord.example.com"
export DSH_CONCORD_AUTH_TOKEN="replace-with-a-strong-random-token"
```

Clones of the same Git repository on different machines automatically share one workspace board via their normalized Git `origin` remote (e.g. `github.com/owner/repo`). You can also override it with `workspaceId` or `DSH_CONCORD_WORKSPACE_ID`.

### 3. Hybrid Mode (Local DSH Host Also Exposes Hub)

A local DSH Host can work locally while exposing its Hub to remote peers by enabling `server` in `cordis.patch.yml`:

```yaml
- insert:
    - id: concord
      name: dsh-concord
      config:
        mode: local
        server:
          enabled: true
          host: 0.0.0.0
          port: 8787
          authTokenEnv: DSH_CONCORD_SERVER_TOKEN
```

## Security

- **Authenticated by default**: The Hub refuses to bind any non-loopback address (`0.0.0.0`, LAN IP, etc.) without a Bearer token (`DSH_CONCORD_SERVER_TOKEN` / `server.authToken`), using constant-time SHA-256 comparison (`crypto.timingSafeEqual`).
- **HTTPS enforced by default**: Remote clients refuse plain `http://` URLs for non-loopback hosts unless `allowInsecureHttp: true` (or `DSH_CONCORD_ALLOW_INSECURE_HTTP=1`) is explicitly set for private LAN/Tailscale networks.
- **Profile directory guard**: DSH profile directories (`~/.dsh/profiles` / `$DSH_HOME/profiles`) are never treated as project workspaces.

## Configuration Reference

| Key | Default | Description |
| --- | --- | --- |
| `mode` | `"auto"` | `"auto"`, `"local"`, or `"remote"` (`auto` uses `remote` when `remoteUrl` is set). |
| `remoteUrl` | `null` | Remote Hub base URL (also reads `$DSH_CONCORD_REMOTE_URL`). |
| `authTokenEnv` | `"DSH_CONCORD_AUTH_TOKEN"` | Env var name holding the Bearer token for remote mode. |
| `allowInsecureHttp` | `false` | Allow non-loopback `http://` (for private LAN / Tailscale). |
| `remoteWakeStream` | `true` | Maintain SSE subscription for real-time cross-machine wakes. |
| `workspaceId` | `null` | Explicit workspace key override (defaults to normalized Git `origin`). |
| `dbRelativePath` | `".concord/dsh-concord.sqlite"` | Local SQLite path relative to primary Git repo root. |
| `autoWake` | `true` | Deliver messages directly to target DSH sessions via `steer`/`followup`. |
| `defaultDelivery` | `"steer"` | Default wake mode (`"steer"` or `"queue"`). |
| `server.enabled` | `false` | Expose embedded authenticated Hub HTTP+SSE server in local mode. |

## Development & Tests

```bash
npm test
```

## License

MIT
