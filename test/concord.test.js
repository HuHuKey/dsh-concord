import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	apply,
	FINISH_WORK_TOOL,
	INSPECT_TOOL,
	MCP_CALL_TOOL,
	normalizeConfig,
	START_WORK_TOOL,
	STEER_TOOL,
	UPDATE_WORK_TOOL
} from "../lib/index.js";
import { resolveSafeMcpUrl } from "../lib/mcp-http.js";
import { isProfileDir, resolvePrimaryRepoRoot } from "../lib/worktree.js";

function createMockDshContext(agentsById) {
	const tools = new Map();
	const disposers = [];
	const ctx = {
		tools: {
			register(def) {
				tools.set(def.name, def);
			}
		},
		agents: {
			withoutInitiator(fn) {
				return fn();
			}
		},
		sessions: {
			get(id) {
				return agentsById.get(id)?.session;
			},
			async flush() {}
		},
		sessionController: {
			async resolveAgent(id) {
				const agent = agentsById.get(id);
				if (!agent) return { error: "not_found" };
				return { agent };
			}
		},
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
		}
	};
	return {
		ctx,
		tools,
		dispose() {
			for (const d of disposers) d();
		}
	};
}

function makeMockAgent(id, cwd) {
	const steered = [];
	const queued = [];
	return {
		id,
		running: true,
		steered,
		queued,
		session: { id, header: { id, cwd }, projections: { values: { workingDirectory: cwd } } },
		steer(msg) {
			steered.push(msg);
		},
		followup(msg) {
			queued.push(msg);
		}
	};
}

test("linked git worktree resolves to primary repository root and guards profile dirs", () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-concord-wt-"));
	try {
		const primary = join(root, "repo");
		const wt = join(root, "repo-wt-1");
		const gitCommon = join(primary, ".git");
		const wtGitDir = join(gitCommon, "worktrees", "repo-wt-1");
		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(join(wt, "src"), { recursive: true });

		writeFileSync(join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");

		assert.equal(resolvePrimaryRepoRoot(join(wt, "src"), root), primary);
		assert.equal(resolvePrimaryRepoRoot(primary, root), primary);

		const profileDir = join(root, ".dsh", "profiles", "default");
		mkdirSync(profileDir, { recursive: true });
		assert.equal(isProfileDir(profileDir, root), true);
		assert.equal(resolvePrimaryRepoRoot(profileDir, root), null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveSafeMcpUrl enforces HTTPS on non-loopback and normalizes /mcp path", () => {
	assert.throws(() => resolveSafeMcpUrl("http://concord.example.com", false), /insecure/i);
	assert.equal(resolveSafeMcpUrl("https://concord.example.com", false), "https://concord.example.com/mcp");
	assert.equal(resolveSafeMcpUrl("https://concord.example.com/custom/mcp", false), "https://concord.example.com/custom/mcp");
	assert.equal(resolveSafeMcpUrl("http://127.0.0.1:8787", false), "http://127.0.0.1:8787/mcp");
	assert.equal(resolveSafeMcpUrl("http://100.64.0.5:8787", true), "http://100.64.0.5:8787/mcp");

	const autoRemote = normalizeConfig({}, { DSH_CONCORD_REMOTE_URL: "https://hub.example.com" });
	assert.equal(autoRemote.mode, "remote");
	const autoLocal = normalizeConfig({}, {});
	assert.equal(autoLocal.mode, "local");
	assert.equal(autoLocal.command, "concord-mcp");
	assert.deepEqual(autoLocal.args, []);
});

test("local stdio mode connects to concord-mcp, injects CONCORD_AGENT_KIND=dsh, uses update_work(prompt) for steer, and triggers DSH in-process wake", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-concord-stdio-"));
	const primary = join(root, "app");
	const worktree = join(root, "app-wt");
	const gitCommon = join(primary, ".git");
	const wtGitDir = join(gitCommon, "worktrees", "app-wt");
	mkdirSync(wtGitDir, { recursive: true });
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);
	writeFileSync(join(wtGitDir, "commondir"), "../..\n");

	const mockServerPath = join(root, "mock-concord-stdio.mjs");
	writeFileSync(
		mockServerPath,
		`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-concord", version: "0.1.0" } }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "inspect_work", description: "Inspect workspace" },
          { name: "start_work", description: "Start work" },
          { name: "update_work", description: "Update work or prompt peer" },
          { name: "finish_work", description: "Finish work" }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ tool: name, args, cwd: process.cwd(), agentId: process.env.CONCORD_AGENT_ID, agentKind: process.env.CONCORD_AGENT_KIND }) }],
        structuredContent: { tool: name, args, cwd: process.cwd(), agentId: process.env.CONCORD_AGENT_ID, agentKind: process.env.CONCORD_AGENT_KIND }
      }
    }) + "\\n");
  }
});
`
	);

	const manager = makeMockAgent("sess-mgr", primary);
	const worker = makeMockAgent("sess-wrk", worktree);
	const { ctx, tools, dispose } = createMockDshContext(
		new Map([
			[manager.id, manager],
			[worker.id, worker]
		])
	);

	apply(ctx, {
		mode: "local",
		command: process.execPath,
		args: [mockServerPath]
	});

	try {
		const inspected = await tools.get(INSPECT_TOOL).execute({}, { agent: worker });
		assert.equal(inspected.mode, "local");
		assert.equal(inspected.mcpTool, "inspect_work");
		assert.equal(inspected.structuredContent.cwd, primary);
		assert.equal(inspected.structuredContent.agentId, "sess-wrk");
		assert.equal(inspected.structuredContent.agentKind, "dsh");

		const started = await tools
			.get(START_WORK_TOOL)
			.execute({ task_id: "t-1", title: "Implement feature", files: ["src/a.ts"] }, { agent: worker });
		assert.equal(started.mcpTool, "start_work");
		assert.equal(started.structuredContent.args.kind, "dsh");
		assert.equal(started.structuredContent.args.agent_id, "sess-wrk");
		assert.deepEqual(started.structuredContent.args.files, ["src/a.ts"]);

		const steered = await tools.get(STEER_TOOL).execute(
			{ to_agent_id: worker.id, content: "Add regression tests", mode: "steer" },
			{ agent: manager }
		);
		assert.equal(steered.mcpTool, "update_work");
		assert.equal(steered.structuredContent.args.operation, "prompt");
		assert.equal(steered.structuredContent.args.delivery_mode, "steer");
		assert.ok(steered.structuredContent.args.idempotency_key);
		assert.equal(steered.wokeLocalSession, true);
		assert.equal(worker.steered.length, 1);
		assert.match(worker.steered[0].content[0].text, /Add regression tests/);

		const listed = await tools.get(MCP_CALL_TOOL).execute({ action: "list" }, { agent: manager });
		assert.equal(listed.tools.length, 4);
		const updated = await tools
			.get(UPDATE_WORK_TOOL)
			.execute({ task_id: "t-1", kind: "progress", content: "Tests added" }, { agent: worker });
		assert.equal(updated.mcpTool, "update_work");
		assert.equal(updated.structuredContent.args.agent_id, "sess-wrk");
	} finally {
		dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("remote Streamable HTTP mode connects to concord-mcp /mcp with Bearer auth and handles JSON + SSE responses", async () => {
	const expectedToken = "oauth-access-token-123";
	const receivedCalls = [];

	const server = createServer(async (req, res) => {
		if (req.url !== "/mcp" || req.method !== "POST") {
			res.writeHead(404).end();
			return;
		}
		if (req.headers.authorization !== `Bearer ${expectedToken}`) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));

		if (rpc.method === "initialize") {
			res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-remote-1" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpc.id,
					result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "concord-mcp-cloud-gateway", version: "0.7.0" } }
				})
			);
			return;
		}
		if (rpc.method === "notifications/initialized") {
			res.writeHead(202).end();
			return;
		}
		if (rpc.method === "tools/list") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpc.id,
					result: {
						tools: [
							{ name: "get_task_progress", description: "Read-only progress" },
							{ name: "inspect_work", description: "Inspect work" },
							{ name: "steer_agent", description: "Steer target agent" },
							{ name: "finish_work", description: "Finish work" }
						]
					}
				})
			);
			return;
		}
		if (rpc.method === "tools/call") {
			receivedCalls.push(rpc.params);
			if (rpc.params.name === "steer_agent") {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				const payload = {
					jsonrpc: "2.0",
					id: rpc.id,
					result: {
						content: [{ type: "text", text: JSON.stringify({ delivered: true, to: rpc.params.arguments.to_agent_id }) }],
						structuredContent: { delivered: true, to: rpc.params.arguments.to_agent_id }
					}
				};
				res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: rpc.id,
					result: {
						content: [{ type: "text", text: JSON.stringify({ ok: true, tool: rpc.params.name, args: rpc.params.arguments }) }],
						structuredContent: { ok: true, tool: rpc.params.name, args: rpc.params.arguments }
					}
				})
			);
			return;
		}
		res.writeHead(400).end();
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const remoteUrl = `http://127.0.0.1:${port}`;

	const agent = makeMockAgent("local-dsh-mgr", tmpdir());
	const badHost = createMockDshContext(new Map([[agent.id, agent]]));
	apply(badHost.ctx, { mode: "remote", remoteUrl, authToken: "wrong-token" });

	const goodHost = createMockDshContext(new Map([[agent.id, agent]]));
	apply(goodHost.ctx, { mode: "remote", remoteUrl, authToken: expectedToken, workspaceId: "ws-linux-1" });

	try {
		await assert.rejects(
			() => badHost.tools.get(INSPECT_TOOL).execute({}, { agent }),
			/HTTP 401/
		);

		const progress = await goodHost.tools
			.get(INSPECT_TOOL)
			.execute({ task_id: "task-42" }, { agent });
		assert.equal(progress.mode, "remote");
		assert.equal(progress.mcpTool, "get_task_progress");
		assert.equal(progress.structuredContent.args.workspace_id, "ws-linux-1");

		const steered = await goodHost.tools.get(STEER_TOOL).execute(
			{ to_agent_id: "codex-linux-1", content: "Run pytest now", mode: "queue" },
			{ agent }
		);
		assert.equal(steered.mcpTool, "steer_agent");
		assert.equal(steered.structuredContent.delivered, true);
		assert.equal(steered.wokeLocalSession, false);

		const finished = await goodHost.tools.get(FINISH_WORK_TOOL).execute(
			{ task_id: "task-42", expected_version: 2, what_changed: "Completed tests", outcome: "complete" },
			{ agent }
		);
		assert.equal(finished.mcpTool, "finish_work");
		assert.equal(finished.structuredContent.args.agent_id, "local-dsh-mgr");
		assert.equal(receivedCalls.length, 3);
	} finally {
		badHost.dispose();
		goodHost.dispose();
		await new Promise((resolve) => server.close(resolve));
	}
});
