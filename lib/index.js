/**
 * Native DeepSeek Harness (DSH) Cordis plugin for Concord multi-agent collaboration.
 *
 * Replaces external `concord` / `concord-mcp` CLI + `dsh-concord-hooks` + `concord_wake.py`
 * with five native DSH Host tools backed by a shared SQLite database resolved via Git
 * `commondir` (so linked worktrees share one board) and in-process session wake delivery.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openConcordStore, VALID_TASK_STATUSES, VALID_UPDATE_KINDS } from "./store.js";
import { resolvePrimaryRepoRoot } from "./worktree.js";

export const name = "concord";
export const inject = ["agents", "sessions", "sessionController", "tools"];

export const INSPECT_TOOL = "concord_inspect";
export const REGISTER_TOOL = "concord_register";
export const UPSERT_TASK_TOOL = "concord_task_upsert";
export const SEND_MESSAGE_TOOL = "concord_send_message";
export const CHECK_OVERLAPS_TOOL = "concord_check_overlaps";

export const TOOL_NAMES = [
	INSPECT_TOOL,
	REGISTER_TOOL,
	UPSERT_TASK_TOOL,
	SEND_MESSAGE_TOOL,
	CHECK_OVERLAPS_TOOL
];

const DEFAULT_DB_RELATIVE_PATH = ".concord/dsh-concord.sqlite";
const DEFAULT_MAX_MESSAGE_BYTES = 65_536;
const DEFAULT_MAX_LIST_LIMIT = 50;

export function normalizeConfig(raw) {
	const cfg = raw ?? {};
	return {
		dbRelativePath:
			typeof cfg.dbRelativePath === "string" && cfg.dbRelativePath.trim() !== ""
				? cfg.dbRelativePath.trim()
				: DEFAULT_DB_RELATIVE_PATH,
		autoWake: cfg.autoWake !== false,
		defaultDelivery: cfg.defaultDelivery === "queue" ? "queue" : "steer",
		maxMessageBytes:
			Number.isSafeInteger(cfg.maxMessageBytes) && cfg.maxMessageBytes > 0
				? cfg.maxMessageBytes
				: DEFAULT_MAX_MESSAGE_BYTES,
		maxListLimit:
			Number.isSafeInteger(cfg.maxListLimit) && cfg.maxListLimit > 0
				? Math.min(cfg.maxListLimit, 200)
				: DEFAULT_MAX_LIST_LIMIT
	};
}

function callerInfo(exec) {
	const agent = exec?.agent;
	const session = agent?.session;
	if (!agent || !session) {
		throw new Error("concord tools require an active calling DSH session");
	}
	const cwd =
		session.projections?.values?.workingDirectory ||
		session.header?.cwd ||
		session.meta?.cwd ||
		session.cwd ||
		agent.cwd ||
		"";
	const sessionId = agent.id || session.header?.id || session.id;
	if (!sessionId) {
		throw new Error("unable to determine calling session id");
	}
	return { agent, session, sessionId, cwd: typeof cwd === "string" ? cwd.trim() : "" };
}

function makeRelayMessage(senderSessionId, senderAlias, taskId, text) {
	const label = senderAlias ? `${senderAlias} (${senderSessionId})` : senderSessionId;
	const taskTag = taskId ? ` [task ${taskId}]` : "";
	const body = `[Concord message from ${label}${taskTag}]\n\n${text}`;
	return {
		id: randomUUID(),
		role: "user",
		content: [{ type: "text", text: body }],
		source: {
			kind: "agent-message",
			form: "relay",
			senderSessionId
		}
	};
}

function renderInspect(value) {
	const lines = [
		`Concord board (${value.repoRoot} | backend: ${value.backend})`,
		`Agents (${value.agents.length}):`
	];
	for (const a of value.agents) {
		const alias = a.alias ? ` (${a.alias})` : "";
		const role = a.role ? ` [${a.role}]` : "";
		lines.push(`- ${a.sessionId}${alias}${role} | ${a.status}`);
	}
	lines.push(`Tasks (${value.tasks.length}):`);
	for (const t of value.tasks) {
		const owner = t.ownerSessionId ? ` owner=${t.ownerSessionId}` : " unassigned";
		const branch = t.branch ? ` branch=${t.branch}` : "";
		lines.push(`- ${t.id} [${t.status}] v${t.version} ${t.title}${owner}${branch}`);
	}
	if (value.messages.length > 0) {
		lines.push(`Recent messages (${value.messages.length}):`);
		for (const m of value.messages.slice(0, 10)) {
			lines.push(`- ${m.id} ${m.fromSessionId} -> ${m.toSessionId}: ${m.body.slice(0, 120)}`);
		}
	}
	return lines.join("\n");
}

function renderTaskUpsert(value) {
	const verb = value.created ? "Created" : "Updated";
	const t = value.task;
	const parts = [`${verb} task ${t.id} [${t.status}] v${t.version}: ${t.title}`];
	if (value.fileOverlaps.length > 0) {
		parts.push(
			`WARNING: parallel file overlap detected with ${value.fileOverlaps
				.map((o) => `${o.taskId} (${o.files.join(", ")})`)
				.join("; ")}`
		);
	}
	return parts.join("\n");
}

function renderSendMessage(value) {
	const wakeNote = value.wokeSession
		? `Delivered in-process to session ${value.toSessionId} via ${value.delivery} (${value.targetState}).`
		: `Recorded in shared board for ${value.toSessionId} (in-process wake skipped or unavailable).`;
	return `Message ${value.messageId} saved. ${wakeNote}`;
}

export function apply(ctx, rawConfig) {
	const config = normalizeConfig(rawConfig);
	const stores = new Map();

	async function getStoreForCwd(cwd) {
		const repoRoot = resolvePrimaryRepoRoot(cwd);
		if (!repoRoot) {
			throw new Error("this session has no valid project workspace (profile dirs are excluded)");
		}
		let store = stores.get(repoRoot);
		if (!store) {
			const dbPath = join(repoRoot, config.dbRelativePath);
			store = await openConcordStore(dbPath);
			stores.set(repoRoot, store);
		}
		return { repoRoot, store };
	}

	if (typeof ctx.effect === "function") {
		ctx.effect(() => () => {
			for (const store of stores.values()) {
				store.close();
			}
			stores.clear();
		}, "dsh-concord: close SQLite stores on dispose");
	}

	ctx.tools.register({
		name: INSPECT_TOOL,
		description:
			"Inspect the shared Concord coordination board for the current Git repository (shared across linked worktrees): lists registered agent sessions, tasks with versions and claimed files, and recent messages.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				limit: {
					type: "integer",
					description: `Maximum tasks/messages to return (1-${config.maxListLimit}).`
				},
				task_id: {
					type: "string",
					description: "Optional task id to include recent progress updates for."
				}
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: renderInspect(value) }]
		},
		isConcurrencySafe: () => true,
		presentCall: () => ({
			card: "generic",
			kind: "search",
			title: "Inspect Concord board"
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { repoRoot, store } = await getStoreForCwd(caller.cwd);
			const limit =
				Number.isSafeInteger(args?.limit) && args.limit > 0
					? Math.min(args.limit, config.maxListLimit)
					: config.maxListLimit;
			const agents = store.listAgents();
			const tasks = store.listTasks(limit);
			const messages = store.listMessagesFor(caller.sessionId, limit);
			const updates =
				typeof args?.task_id === "string" && args.task_id.trim() !== ""
					? store.listTaskUpdates(args.task_id.trim(), 20)
					: [];
			return {
				repoRoot,
				backend: store.backend,
				callerSessionId: caller.sessionId,
				agents,
				tasks,
				updates,
				messages
			};
		}
	});

	ctx.tools.register({
		name: REGISTER_TOOL,
		description:
			"Register or update the current DSH session on the shared Concord board with an alias and role (e.g. manager, worker, reviewer).",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				alias: { type: "string", description: "Human-readable name for this agent session." },
				role: { type: "string", description: "Role label such as manager, worker, or reviewer." },
				status: { type: "string", enum: ["active", "idle", "done"] }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [
				{
					type: "text",
					text: `Registered session ${value.agent.sessionId}${value.agent.alias ? ` (${value.agent.alias})` : ""} in ${value.repoRoot}.`
				}
			]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Register Concord agent${args?.alias ? ` (${args.alias})` : ""}`
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { repoRoot, store } = await getStoreForCwd(caller.cwd);
			const agent = store.registerAgent({
				sessionId: caller.sessionId,
				alias: typeof args?.alias === "string" ? args.alias.trim() : undefined,
				role: typeof args?.role === "string" ? args.role.trim() : undefined,
				workspacePath: caller.cwd,
				status: args?.status || "active"
			});
			return { repoRoot, agent };
		}
	});

	ctx.tools.register({
		name: UPSERT_TASK_TOOL,
		description:
			"Create or atomically update a shared Concord task with optional optimistic concurrency (expected_version), claimed files, and progress/test_evidence notes. Automatically flags file overlaps with other active tasks.",
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				task_id: { type: "string", description: "Existing task id to update; omit to create a new task." },
				expected_version: {
					type: "integer",
					description: "Optimistic lock version; rejects with VERSION_CONFLICT if the task changed."
				},
				title: { type: "string", description: "Short task title (required when creating)." },
				description: { type: "string", description: "Task specification or acceptance criteria." },
				status: { type: "string", enum: VALID_TASK_STATUSES },
				owner_session_id: { type: "string", description: "Assigned DSH session id; defaults to caller." },
				branch: { type: "string", description: "Git branch or worktree branch name." },
				files: {
					type: "array",
					items: { type: "string" },
					description: "Repo-relative file paths this task is editing."
				},
				update_body: { type: "string", description: "Optional progress, blocker, review, or test evidence note." },
				update_kind: { type: "string", enum: VALID_UPDATE_KINDS }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: renderTaskUpsert(value) }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: args?.task_id ? `Update Concord task ${args.task_id}` : `Create Concord task ${args?.title ?? ""}`.trim()
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { repoRoot, store } = await getStoreForCwd(caller.cwd);
			store.registerAgent({ sessionId: caller.sessionId, workspacePath: caller.cwd });
			const result = store.upsertTask({
				taskId: typeof args?.task_id === "string" && args.task_id.trim() !== "" ? args.task_id.trim() : undefined,
				expectedVersion: Number.isSafeInteger(args?.expected_version) ? args.expected_version : undefined,
				title: typeof args?.title === "string" ? args.title.trim() : undefined,
				description: typeof args?.description === "string" ? args.description : undefined,
				status: args?.status,
				ownerSessionId:
					typeof args?.owner_session_id === "string" && args.owner_session_id.trim() !== ""
						? args.owner_session_id.trim()
						: args?.task_id
							? undefined
							: caller.sessionId,
				branch: typeof args?.branch === "string" ? args.branch.trim() : undefined,
				files: Array.isArray(args?.files) ? args.files : undefined,
				updateBody: typeof args?.update_body === "string" && args.update_body.trim() !== "" ? args.update_body : undefined,
				updateKind: args?.update_kind || "progress",
				authorSessionId: caller.sessionId
			});
			return { repoRoot, ...result };
		}
	});

	ctx.tools.register({
		name: CHECK_OVERLAPS_TOOL,
		description:
			"Check whether a list of repo-relative file paths overlaps with any active Concord task owned by another session.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["files"],
			properties: {
				files: {
					type: "array",
					items: { type: "string" },
					description: "Repo-relative file paths to check."
				}
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [
				{
					type: "text",
					text:
						value.overlaps.length === 0
							? "No active file overlaps with other sessions."
							: `Overlaps found:\n${value.overlaps
									.map((o) => `- ${o.taskId} (${o.ownerSessionId ?? "unassigned"}): ${o.files.join(", ")}`)
									.join("\n")}`
				}
			]
		},
		isConcurrencySafe: () => true,
		presentCall: () => ({
			card: "generic",
			kind: "search",
			title: "Check Concord file overlaps"
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { repoRoot, store } = await getStoreForCwd(caller.cwd);
			const overlaps = store.checkOverlaps(args?.files || [], caller.sessionId);
			return { repoRoot, overlaps };
		}
	});

	ctx.tools.register({
		name: SEND_MESSAGE_TOOL,
		description:
			"Send a coordinated message to another DSH session via the shared Concord board and wake it in-process (steer or queue) without external wake watchers.",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["to_session_id", "message"],
			properties: {
				to_session_id: { type: "string", description: "Target DSH session id (from concord_inspect)." },
				message: { type: "string", description: "Message body." },
				task_id: { type: "string", description: "Optional related Concord task id." },
				delivery: {
					type: "string",
					enum: ["steer", "queue"],
					description: "In-process delivery mode: steer (next step) or queue (after current turn)."
				}
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: renderSendMessage(value) }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Concord message -> ${args?.to_session_id ?? ""}`.trim(),
			...(typeof args?.message === "string" ? { rawInput: args.message } : {})
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const toSessionId = typeof args?.to_session_id === "string" ? args.to_session_id.trim() : "";
			if (!toSessionId) throw new Error("to_session_id is required");
			const text = typeof args?.message === "string" ? args.message : "";
			if (text.trim() === "") throw new Error("message must be non-empty");
			const bytes = Buffer.byteLength(text, "utf8");
			if (bytes > config.maxMessageBytes) {
				throw new Error(`message exceeds maxMessageBytes (${bytes} > ${config.maxMessageBytes})`);
			}

			const delivery = args?.delivery === "queue" || args?.delivery === "steer" ? args.delivery : config.defaultDelivery;
			const taskId = typeof args?.task_id === "string" && args.task_id.trim() !== "" ? args.task_id.trim() : null;
			const { repoRoot, store } = await getStoreForCwd(caller.cwd);
			const senderRecord = store.listAgents().find((a) => a.sessionId === caller.sessionId);

			const saved = store.recordMessage({
				fromSessionId: caller.sessionId,
				toSessionId,
				taskId,
				delivery,
				body: text,
				delivered: false
			});

			let wokeSession = false;
			let targetState = "offline";

			if (config.autoWake && ctx.sessionController?.resolveAgent && ctx.agents?.withoutInitiator) {
				const wasAttached = ctx.sessions?.get?.(toSessionId) !== undefined;
				const resolved = await ctx.agents.withoutInitiator(() => ctx.sessionController.resolveAgent(toSessionId));
				if (resolved && !("error" in resolved) && resolved.agent) {
					const target = resolved.agent;
					targetState = !wasAttached ? "stored" : target.running ? "running" : "idle";
					const relayMsg = makeRelayMessage(caller.sessionId, senderRecord?.alias, taskId, text);
					ctx.agents.withoutInitiator(() =>
						delivery === "queue" ? target.followup(relayMsg) : target.steer(relayMsg)
					);
					try {
						await ctx.sessions?.flush?.(target.session);
					} catch {}
					store.markMessageDelivered(saved.id);
					wokeSession = true;
				}
			}

			return {
				repoRoot,
				messageId: saved.id,
				toSessionId,
				delivery,
				wokeSession,
				targetState
			};
		}
	});
}
