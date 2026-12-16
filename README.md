# dsh-concord

Native [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) Cordis plugin that integrates real **[Concord (`concord-mcp`)](https://github.com/HuHuKey/concord-mcp)** into DSH — with **zero external npm dependencies**.

> `dsh-concord` is an integration bridge, not a separate database. Concord (`concord-mcp`) remains the single source of truth so DSH, Codex, Claude Code, and Concord Dashboard all share the exact same workspace.

## Features

- **Local mode (`mode: "local"`, default when `remoteUrl` is unset)**:
  - Connects directly to your locally installed `concord-mcp` over standard **MCP stdio (JSON-RPC 2.0)**.
  - Automatically resolves linked Git worktrees via `commondir` to the primary repository root (while guarding `~/.dsh/profiles`).
  - Automatically injects DSH session identity (`CONCORD_AGENT_KIND=dsh`, `CONCORD_AGENT_ID`, `DSH_SESSION_ID`).
  - Performs **DSH-native in-process wakes** (`steer` / `followup`) when targeting another session in the same DSH Host.
- **Remote mode (`mode: "remote"`, or `mode: "auto"` with `remoteUrl` set)**:
  - Connects directly to a remote Linux server's `concord-mcp` **Streamable HTTP / OAuth 2.1 MCP** endpoint (`/mcp`) with Bearer token authentication.
  - Works out of the box with `concord-mcp`'s existing OAuth gateway (`get_task_progress`, `inspect_work`, `steer_agent`) and automatically unlocks full workflow tools (`start_work`, `update_work`, `finish_work`, `transfer_work`, `collaborate_work`) when the remote server grants `workflow:write`.
- **Zero native npm dependencies**: Uses only Node.js built-ins (`node:child_process`, `fetch`, `node:fs`), so `dsh plugin add` never fails on pnpm 11 native builds.

## Registered DSH Tools

| Tool | Underlying `concord-mcp` Tool(s) | Description |
| --- | --- | --- |
| `concord_inspect` | `inspect_work` / `get_task_progress` | Inspect active tasks, progress timeline, agents, file claims, and messages. |
| `concord_start_work` | `start_work` | Claim or start a task (`task_id`, `title`; auto-fills `kind: "dsh"` and `agent_id`). |
| `concord_update_work` | `update_work` | Post progress/decision/blocker records or `prompt`/`reply` inter-agent messages. |
| `concord_finish_work` | `finish_work` | Finish work (`task_id`, `expected_version`, `what_changed`, `outcome`) and release file claims. |
| `concord_steer` | `steer_agent` / `update_work(operation="prompt")` + DSH wake | Steer or queue a directive to a local or remote agent (DSH, Codex, Claude Code). |
| `concord_mcp_call` | `tools/list` & `tools/call` | Dynamically list or invoke any tool exposed by the connected `concord-mcp` server. |

## Install

```bash
dsh plugin add github:HuHuKey/dsh-concord
```

Requires DSH `>=0.2.0-rc.1 <0.3.0-0` and Node.js `>=22.19.0`.

## Usage

### 1. Local Concord (`concord-mcp` installed locally)

Ensure `concord-mcp` is on your `PATH` (or configure `command` / `args` in `cordis.patch.yml`, e.g. `command: npx`, `args: ["-y", "@concord-ai/concord-mcp"]`). No extra configuration is needed.

### 2. Remote Linux Server Concord (`concord-mcp` Streamable HTTP / OAuth MCP)

Point DSH to your remote Linux server's `concord-mcp` `/mcp` endpoint (via HTTPS, SSH tunnel `ssh -N -L 8787:127.0.0.1:8787 user@server`, or Tailscale):

```bash
export DSH_CONCORD_REMOTE_URL="https://concord.example.com/mcp"
export DSH_CONCORD_AUTH_TOKEN="your-oauth-or-bearer-token"
# For private LAN / Tailscale http:// endpoints only:
# export DSH_CONCORD_ALLOW_INSECURE_HTTP=1
```

## Configuration Reference

| Key | Default | Description |
| --- | --- | --- |
| `mode` | `"auto"` | `"auto"`, `"local"`, or `"remote"`. |
| `command` | `"concord-mcp"` | Executable spawned in local stdio mode (`$DSH_CONCORD_COMMAND`). |
| `args` | `[]` | Arguments passed to `command` (`$DSH_CONCORD_ARGS`). |
| `remoteUrl` | `null` | Remote `concord-mcp` URL (`$DSH_CONCORD_REMOTE_URL`); bare origins auto-resolve to `/mcp`. |
| `authTokenEnv` | `"DSH_CONCORD_AUTH_TOKEN"` | Env var name holding the Bearer / OAuth access token. |
| `allowInsecureHttp` | `false` | Allow non-loopback `http://` (private LAN / Tailscale only). |
| `workspaceId` | `null` | Optional `workspace_id` override (`$DSH_CONCORD_WORKSPACE_ID`). |
| `autoWake` | `true` | Trigger DSH-native in-process `steer`/`followup` when steering a local DSH session. |
| `defaultDelivery` | `"steer"` | Default delivery mode (`"steer"` or `"queue"`). |

## Tests

```bash
npm test
```

## License

MIT
