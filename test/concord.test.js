import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startConcordHubServer } from "../lib/hub-server.js";
import {
	apply,
	CHECK_OVERLAPS_TOOL,
	INSPECT_TOOL,
	normalizeConfig,
	REGISTER_TOOL,
	SEND_MESSAGE_TOOL,
	UPSERT_TASK_TOOL
} from "../lib/index.js";
import { assertSafeRemoteUrl } from "../lib/remote-client.js";
import {
	isProfileDir,
	normalizeGitRemoteUrl,
	resolvePrimaryRepoRoot,
	resolveWorkspaceKey
} from "../lib/worktree.js";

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

function createFakeRepo(dir, originUrl) {
	mkdirSync(join(dir, ".git"), { recursive: true });
	if (originUrl) {
		writeFileSync(
			join(dir, ".git", "config"),
			`[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${originUrl}\n`
		);
	}
}

async function waitFor(predicate, timeoutMs = 3000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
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

test("normalizeGitRemoteUrl and resolveWorkspaceKey align SSH and HTTPS clones", () => {
	assert.equal(
		normalizeGitRemoteUrl("git@github.com:HuHuKey/dsh-concord.git"),
		"github.com/huhukey/dsh-concord"
	);
	assert.equal(
		normalizeGitRemoteUrl("https://github.com/HuHuKey/dsh-concord.git"),
		"github.com/huhukey/dsh-concord"
	);
	assert.equal(
		normalizeGitRemoteUrl("ssh://git@gitlab.com/team/sub/proj.git"),
		"gitlab.com/team/sub/proj"
	);

	const root = mkdtempSync(join(tmpdir(), "dsh-concord-ws-"));
	try {
		const cloneA = join(root, "machine-a", "proj");
		const cloneB = join(root, "machine-b", "proj-copy");
		createFakeRepo(cloneA, "git@github.com:HuHuKey/my-app.git");
		createFakeRepo(cloneB, "https://github.com/HuHuKey/my-app.git");

		assert.equal(resolveWorkspaceKey(cloneA), "github.com/huhukey/my-app");
		assert.equal(resolveWorkspaceKey(cloneB), "github.com/huhukey/my-app");
		assert.equal(resolveWorkspaceKey(cloneA, "custom-board"), "custom-board");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("local mode: tasks, optimistic concurrency, overlap detection, and in-process wakes", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-concord-local-"));
	const primary = join(root, "app");
	const worktree = join(root, "app-wt-a");
	const gitCommon = join(primary, ".git");
	const wtGitDir = join(gitCommon, "worktrees", "app-wt-a");
	mkdirSync(wtGitDir, { recursive: true });
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);
	writeFileSync(join(wtGitDir, "commondir"), "../..\n");

	const manager = makeMockAgent("sess-mgr", primary);
	const worker = makeMockAgent("sess-wrk", worktree);
	const agentsById = new Map([
		[manager.id, manager],
		[worker.id, worker]
	]);
	const { ctx, tools, dispose } = createMockDshContext(agentsById);
	apply(ctx, { mode: "local" });

	try {
		await tools.get(REGISTER_TOOL).execute({ alias: "Lead", role: "manager" }, { agent: manager });
		await tools.get(REGISTER_TOOL).execute({ alias: "WorkerA", role: "worker" }, { agent: worker });

		const created = await tools.get(UPSERT_TASK_TOOL).execute(
			{
				title: "Refactor auth",
				status: "in_progress",
				owner_session_id: worker.id,
				branch: "feat/auth",
				files: ["src/auth.ts", "src/token.ts"]
			},
			{ agent: manager }
		);
		assert.equal(created.created, true);
		assert.equal(created.task.version, 1);

		const updated = await tools.get(UPSERT_TASK_TOOL).execute(
			{
				task_id: created.task.id,
				expected_version: 1,
				status: "review",
				update_body: "Unit tests passing (12/12)",
				update_kind: "test_evidence"
			},
			{ agent: worker }
		);
		assert.equal(updated.task.version, 2);

		await assert.rejects(
			() =>
				tools.get(UPSERT_TASK_TOOL).execute(
					{ task_id: created.task.id, expected_version: 1, status: "done" },
					{ agent: manager }
				),
			(err) => err?.code === "VERSION_CONFLICT"
		);

		const overlapRes = await tools
			.get(CHECK_OVERLAPS_TOOL)
			.execute({ files: ["src/auth.ts", "src/other.ts"] }, { agent: manager });
		assert.equal(overlapRes.overlaps.length, 1);
		assert.deepEqual(overlapRes.overlaps[0].files, ["src/auth.ts"]);

		const sent = await tools.get(SEND_MESSAGE_TOOL).execute(
			{
				to_session_id: worker.id,
				task_id: created.task.id,
				message: "Please rebase onto main.",
				delivery: "steer"
			},
			{ agent: manager }
		);
		assert.equal(sent.wokeSession, true);
		assert.equal(worker.steered.length, 1);
		assert.match(worker.steered[0].content[0].text, /Please rebase onto main/);

		const board = await tools
			.get(INSPECT_TOOL)
			.execute({ task_id: created.task.id }, { agent: worker });
		assert.equal(board.mode, "local");
		assert.equal(board.agents.length, 2);
		assert.equal(board.tasks.length, 1);
		assert.equal(board.updates.length, 1);
		assert.equal(board.messages.length, 1);
	} finally {
		dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

test("security guards: hub refuses unauthenticated non-loopback & client refuses insecure remote http", async () => {
	await assert.rejects(
		() => startConcordHubServer({ host: "0.0.0.0", port: 0 }),
		/requires an authToken/i
	);

	assert.throws(() => assertSafeRemoteUrl("http://concord.example.com", false), /insecure/i);
	assert.doesNotThrow(() => assertSafeRemoteUrl("https://concord.example.com", false));
	assert.doesNotThrow(() => assertSafeRemoteUrl("http://127.0.0.1:8787", false));
	assert.doesNotThrow(() => assertSafeRemoteUrl("http://100.64.0.5:8787", true));

	const autoRemote = normalizeConfig({}, { DSH_CONCORD_REMOTE_URL: "https://hub.example.com" });
	assert.equal(autoRemote.mode, "remote");
	assert.equal(autoRemote.remoteUrl, "https://hub.example.com");

	const autoLocal = normalizeConfig({}, {});
	assert.equal(autoLocal.mode, "local");
});

test("remote mode: cross-machine task sync, Bearer auth, optimistic lock 409, and real-time SSE wake", async () => {
	const root = mkdtempSync(join(tmpdir(), "dsh-concord-remote-"));
	const hubDataDir = join(root, "hub-data");
	const repoA = join(root, "machine-a", "demo");
	const repoB = join(root, "machine-b", "demo");
	createFakeRepo(repoA, "git@github.com:HuHuKey/demo-repo.git");
	createFakeRepo(repoB, "https://github.com/HuHuKey/demo-repo.git");

	const token = "super-secret-concord-token";
	const hub = await startConcordHubServer({
		host: "127.0.0.1",
		port: 0,
		dataDir: hubDataDir,
		authToken: token
	});

	// Verify unauthorized request is rejected with 401.
	const unauthRes = await fetch(`${hub.baseUrl}/v1/inspect?workspace=test`);
	assert.equal(unauthRes.status, 401);

	const agentA = makeMockAgent("sess-machine-a", repoA);
	const agentB = makeMockAgent("sess-machine-b", repoB);

	// Machine A and Machine B have completely separate DSH hosts (neither knows the other's local session).
	const hostA = createMockDshContext(new Map([[agentA.id, agentA]]));
	const hostB = createMockDshContext(new Map([[agentB.id, agentB]]));

	apply(hostA.ctx, {
		mode: "remote",
		remoteUrl: hub.baseUrl,
		authToken: token,
		remoteWakeStream: true
	});
	apply(hostB.ctx, {
		mode: "remote",
		remoteUrl: hub.baseUrl,
		authToken: token,
		remoteWakeStream: true
	});

	try {
		await hostA.tools.get(REGISTER_TOOL).execute({ alias: "MacBook", role: "manager" }, { agent: agentA });
		await hostB.tools.get(REGISTER_TOOL).execute({ alias: "LinuxGPU", role: "worker" }, { agent: agentB });

		// Give Machine B's SSE subscription a moment to attach.
		await new Promise((r) => setTimeout(r, 120));

		// Machine A creates a task; Machine B sees it via normalized Git origin workspaceKey.
		const created = await hostA.tools.get(UPSERT_TASK_TOOL).execute(
			{
				title: "Train GRPO checkpoint",
				status: "in_progress",
				owner_session_id: agentB.id,
				files: ["train/grpo.py"]
			},
			{ agent: agentA }
		);
		assert.equal(created.mode, "remote");
		assert.equal(created.workspaceKey, "github.com/huhukey/demo-repo");

		const boardB = await hostB.tools.get(INSPECT_TOOL).execute({}, { agent: agentB });
		assert.equal(boardB.mode, "remote");
		assert.equal(boardB.agents.length, 2);
		assert.equal(boardB.tasks.length, 1);
		assert.equal(boardB.tasks[0].title, "Train GRPO checkpoint");

		// Optimistic locking propagates VERSION_CONFLICT over HTTP 409.
		await hostB.tools.get(UPSERT_TASK_TOOL).execute(
			{ task_id: created.task.id, expected_version: 1, status: "review" },
			{ agent: agentB }
		);
		await assert.rejects(
			() =>
				hostA.tools.get(UPSERT_TASK_TOOL).execute(
					{ task_id: created.task.id, expected_version: 1, status: "done" },
					{ agent: agentA }
				),
			(err) => err?.code === "VERSION_CONFLICT"
		);

		// Machine A sends a message to Machine B; Machine B is woken in-process via SSE!
		const sent = await hostA.tools.get(SEND_MESSAGE_TOOL).execute(
			{
				to_session_id: agentB.id,
				task_id: created.task.id,
				message: "Switch learning rate to 1e-6 and re-run eval.",
				delivery: "steer"
			},
			{ agent: agentA }
		);
		assert.equal(sent.notifiedSubscribers, 1);

		const delivered = await waitFor(() => agentB.steered.length === 1, 3000);
		assert.equal(delivered, true, "Machine B should receive SSE wake in-process");
		assert.match(agentB.steered[0].content[0].text, /Switch learning rate to 1e-6/);
	} finally {
		hostA.dispose();
		hostB.dispose();
		await hub.close();
		rmSync(root, { recursive: true, force: true });
	}
});
