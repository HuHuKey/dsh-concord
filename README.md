# dsh-concord

Native [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) Cordis plugin for Concord-style multi-agent collaboration — shared SQLite tasks, optimistic concurrency, parallel file-overlap warnings, and in-process session messaging with **zero local Concord CLI/MCP deployment** and **zero runtime npm dependencies**.

## Why

Instead of deploying `concord` / `concord-mcp` locally, running stdio MCP subprocesses, and maintaining detached `concord_wake.py` PID watchers, `dsh-concord` runs natively inside the DSH Host process:

- **Zero native build scripts**: uses Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) on Node 22.19+/24+ (with a JSON fallback on older Node), avoiding `ERR_PNPM_IGNORED_BUILDS` during `dsh plugin add`.
- **Git worktree aware**: resolves linked `.git` worktrees via `commondir` back to the primary repository root so parallel agents (e.g. from `dsh-assign` or `git worktree add`) automatically share one `.concord/dsh-concord.sqlite` board.
- **In-process session wakes**: `concord_send_message` persists messages and directly delivers them via `ctx.sessionController.resolveAgent` (`steer` or `queue`).

## Install

```sh
dsh plugin --profile web add github:HuHuKey/dsh-concord
```

Restart DSH (or reload the profile) after installing.

## Registered Tools (5)

| Tool | Read-only | Description |
| :--- | :---: | :--- |
| `concord_inspect` | Yes | Read active agents, tasks (with version, owner, branch, files), recent updates, and messages for the shared repo board. |
| `concord_register` | No | Register or update the current session's `alias`, `role`, and `status`. |
| `concord_task_upsert` | No | Create or atomically update a task with optional `expected_version` optimistic locking, claimed `files`, and `progress` / `blocker` / `review` / `test_evidence` updates; automatically flags parallel file overlaps. |
| `concord_check_overlaps` | Yes | Check whether a list of repo-relative file paths overlaps with any active task owned by another session. |
| `concord_send_message` | No | Persist a message to another session and wake it in-process (`steer` or `queue`). |

## Configuration (`cordis.patch.yml`)

```yaml
- insert:
    - id: concord
      name: dsh-concord
      config:
        dbRelativePath: .concord/dsh-concord.sqlite
        autoWake: true
        defaultDelivery: steer
        maxMessageBytes: 65536
        maxListLimit: 50
```

## Development & Tests

```sh
npm test
```

## License

MIT
