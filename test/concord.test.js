import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePrimaryRepoRoot, isProfileDir } from "../lib/worktree.js";
import { openConcordStore } from "../lib/store.js";
import {
	apply,
	TOOL_NAMES,
	INSPECT_TOOL,
	REGISTER_TOOL,
	UPSERT_TASK_TOOL,
	SEND_MESSAGE_TOOL,
	CHECK_OVERLAPS_TOOL
} from "../lib/index.js";

function withTempDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), "dsh-concord-test-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("resolvePrimaryRepoRoot maps linked git worktrees back to primary repo", async () => {
	await withTempDir((root) => {
		const primary = join(root, "my-repo");
		const worktree = join(root, "my-repo-wt1");
		const wtGitDir = join(primary, ".git", "worktrees", "wt1");

		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(join(worktree, "src"), { recursive: true });
		writeFileSync(join(wtGitDir, "commondir"), "../..\n", "utf8");
		writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

		assert.equal(resolvePrimaryRepoRoot(join(worktree, "src"), root), resolvePrimaryRepoRoot(primary, root));
		assert.equal(isProfileDir(join(root, ".dsh", "profiles", "web"), root), true);
	});
});

test("store enforces optimistic concurrency and flags parallel file overlaps", async () => {
	await withTempDir(async (root) => {
		const store = await openConcordStore(join(root, ".concord", "dsh-concord.sqlite"));
		try {
			const first = store.upsertTask({
				title: "Implement feature A",
				ownerSessionId: "sess-a",
				status: "in_progress",
				files: ["src/core.ts", "./src/utils.ts"]
			});
			assert.equal(first.created, true);
			assert.equal(first.task.version, 1);
			assert.deepEqual(first.task.files, ["src/core.ts", "src/utils.ts"]);

			const second = store.upsertTask({
				title: "Implement feature B",
				ownerSessionId: "sess-b",
				status: "in_progress",
				files: ["src/core.ts"]
			});
			assert.equal(second.fileOverlaps.length, 1);
			assert.equal(second.fileOverlaps[0].taskId, first.task.id);
			assert.deepEqual(second.fileOverlaps[0].files, ["src/core.ts"]);

			assert.throws(
				() =>
					store.upsertTask({
						taskId: first.task.id,
						expectedVersion: 99,
						status: "done"
					}),
				/VERSION_CONFLICT/
			);

			const updated = store.upsertTask({
				taskId: first.task.id,
				expectedVersion: 1,
				status: "review",
				updateBody: "All unit tests pass",
				updateKind: "test_evidence",
				authorSessionId: "sess-a"
			});
			assert.equal(updated.task.version, 2);
			assert.equal(store.listTaskUpdates(first.task.id).length, 1);
		} finally {
			store.close();
		}
	});
});

test("apply registers all 5 tools and delivers in-process wake messages", async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "demo-repo");
		mkdirSync(join(repo, ".git"), { recursive: true });

		const registered = new Map();
		const delivered = [];
		const fakeTargetAgent = {
			id: "sess-worker",
			running: false,
			session: { header: { id: "sess-worker", cwd: repo } },
			steer: (msg) => delivered.push({ mode: "steer", msg }),
			followup: (msg) => delivered.push({ mode: "queue", msg })
		};

		const disposers = [];
		const ctx = {
			tools: {
				register: (def) => registered.set(def.name, def)
			},
			agents: {
				withoutInitiator: (fn) => fn()
			},
			sessions: {
				get: (id) => (id === "sess-worker" ? fakeTargetAgent.session : undefined),
				flush: async () => {}
			},
			sessionController: {
				resolveAgent: async (id) => (id === "sess-worker" ? { agent: fakeTargetAgent } : { error: "not found" })
			},
			effect: (fn) => disposers.push(fn())
		};

		apply(ctx, {});
		assert.deepEqual([...registered.keys()].sort(), [...TOOL_NAMES].sort());

		const managerExec = {
			agent: {
				id: "sess-manager",
				session: { header: { id: "sess-manager", cwd: repo } }
			}
		};

		const reg = await registered.get(REGISTER_TOOL).execute({ alias: "Lead", role: "manager" }, managerExec);
		assert.equal(reg.agent.alias, "Lead");

		const created = await registered
			.get(UPSERT_TASK_TOOL)
			.execute({ title: "Wire DSH plugin", status: "in_progress", files: ["lib/index.js"] }, managerExec);
		assert.equal(created.created, true);

		const sent = await registered
			.get(SEND_MESSAGE_TOOL)
			.execute(
				{ to_session_id: "sess-worker", task_id: created.task.id, message: "Please take this task", delivery: "queue" },
				managerExec
			);
		assert.equal(sent.wokeSession, true);
		assert.equal(sent.delivery, "queue");
		assert.equal(delivered.length, 1);
		assert.equal(delivered[0].mode, "queue");
		assert.match(delivered[0].msg.content[0].text, /Lead \(sess-manager\)/);

		const overlaps = await registered
			.get(CHECK_OVERLAPS_TOOL)
			.execute({ files: ["lib/index.js"] }, { agent: fakeTargetAgent });
		assert.equal(overlaps.overlaps.length, 1);

		const board = await registered.get(INSPECT_TOOL).execute({ task_id: created.task.id }, managerExec);
		assert.equal(board.tasks.length, 1);
		assert.equal(board.messages.length, 1);

		for (const dispose of disposers) dispose();
	});
});
