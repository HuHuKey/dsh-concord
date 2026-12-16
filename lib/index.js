/**
 * Native DeepSeek Harness (DSH) Cordis plugin integrating real `concord-mcp`.
 *
 * `dsh-concord` is a pure DSH integration bridge — Concord (`concord-mcp`) remains the single
 * source of truth so DSH, Codex, Claude Code, and Concord Dashboard all share one workspace.
 *
 * Supported connection modes (zero external npm dependencies):
 * - Local mode (`mode: "local"`): connects to local `concord-mcp` over MCP stdio, resolving
 *   linked Git worktrees via `commondir`, injecting `CONCORD_AGENT_ID` + `CONCORD_AGENT_KIND=dsh`,
 *   and performing in-process DSH `steer`/`followup` wakes when the target session is in the same host.
 * - Remote mode (`mode: "remote"`): connects to a remote Linux server's `concord-mcp`
 *   Streamable HTTP / OAuth 2.1 MCP gateway (`/mcp`) with Bearer authentication.
 */
import { randomUUID } from "node:crypto";
import { McpHttpClient } from "./mcp-http.js";
import { McpStdioClient } from "./mcp-stdio.js";
import { resolvePrimaryRepoRoot } from "./worktree.js";

export const name = "concord";
export const inject = ["agents", "sessions", "sessionController", "tools"];

export const INSPECT_TOOL = "concord_inspect";
export const START_WORK_TOOL = "concord_start_work";
export const UPDATE_WORK_TOOL = "concord_update_work";
export const FINISH_WORK_TOOL = "concord_finish_work";
export const STEER_TOOL = "concord_steer";
export const MCP_CALL_TOOL = "concord_mcp_call";

export const TOOL_NAMES = [
	INSPECT_TOOL,
	START_WORK_TOOL,
	UPDATE_WORK_TOOL,
	FINISH_WORK_TOOL,
	STEER_TOOL,
	MCP_CALL_TOOL
];

const REMOTE_TOOLS_CACHE_TTL_MS = 60_000;

function readStringOption(direct, envName, env) {
	if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
	if (envName && typeof env?.[envName] === "string" && env[envName].trim() !== "") {
		return env[envName].trim();
	}
	return null;
}

export function normalizeConfig(raw, env = process.env) {
	const cfg = raw ?? {};
	const remoteUrl = readStringOption(cfg.remoteUrl, "DSH_CONCORD_REMOTE_URL", env);
	const authTokenEnv =
		typeof cfg.authTokenEnv === "string" && cfg.authTokenEnv.trim() !== ""
			? cfg.authTokenEnv.trim()
			: "DSH_CONCORD_AUTH_TOKEN";
	const authToken = readStringOption(cfg.authToken, authTokenEnv, env);
	const workspaceId = readStringOption(cfg.workspaceId, "DSH_CONCORD_WORKSPACE_ID", env);

	const rawMode =
		typeof cfg.mode === "string" && cfg.mode.trim() !== ""
			? cfg.mode.trim().toLowerCase()
			: readStringOption(null, "DSH_CONCORD_MODE", env)?.toLowerCase() || "auto";
	const mode =
		rawMode === "remote" || rawMode === "local"
			? rawMode
			: remoteUrl
				? "remote"
				: "local";

	const command =
		readStringOption(cfg.command, "DSH_CONCORD_COMMAND", env) || "concord-mcp";
	const args = Array.isArray(cfg.args)
		? cfg.args.map((a) => String(a))
		: typeof env?.DSH_CONCORD_ARGS === "string" && env.DSH_CONCORD_ARGS.trim() !== ""
			? env.DSH_CONCORD_ARGS.trim().split(/\s+/)
			: [];

	return {
		mode,
		command,
		args,
		remoteUrl,
		authToken,
		allowInsecureHttp:
			cfg.allowInsecureHttp === true || env?.DSH_CONCORD_ALLOW_INSECURE_HTTP === "1",
		workspaceId,
		autoWake: cfg.autoWake !== false,
		defaultDelivery: cfg.defaultDelivery === "queue" ? "queue" : "steer",
		timeoutMs:
			Number.isSafeInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : 20_000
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

function extractMcpText(mcpResult) {
	if (!mcpResult) return "";
	if (Array.isArray(mcpResult.content)) {
		const texts = mcpResult.content
			.filter((c) => c && c.type === "text" && typeof c.text === "string")
			.map((c) => c.text);
		if (texts.length > 0) return texts.join("\n");
	}
	if (mcpResult.structuredContent !== undefined) {
		return JSON.stringify(mcpResult.structuredContent, null, 2);
	}
	return JSON.stringify(mcpResult, null, 2);
}

function makeRelayMessage(senderSessionId, taskId, text) {
	const taskTag = taskId ? ` [task ${taskId}]` : "";
	const body = `[Concord message from ${senderSessionId}${taskTag}]\n\n${text}`;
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

function withDefaults(args, defaults) {
	const out = { ...(args || {}) };
	for (const [k, v] of Object.entries(defaults)) {
		if (v !== undefined && v !== null && out[k] === undefined) {
			out[k] = v;
		}
	}
	return out;
}

export function apply(ctx, rawConfig) {
	const config = normalizeConfig(rawConfig);

	if (config.mode === "remote" && !config.remoteUrl) {
		throw new Error(
			'dsh-concord is configured with mode: "remote" but no remoteUrl (or DSH_CONCORD_REMOTE_URL) was provided.'
		);
	}

	/** @type {Map<string, McpStdioClient>} */
	const stdioClients = new Map();
	let cachedRemoteClient = null;
	/** @type {{ names: Set<string>, expiresAt: number } | null} */
	let cachedRemoteTools = null;

	function getRemoteClient() {
		if (!cachedRemoteClient) {
			cachedRemoteClient = new McpHttpClient({
				remoteUrl: config.remoteUrl,
				authToken: config.authToken,
				allowInsecureHttp: config.allowInsecureHttp,
				timeoutMs: config.timeoutMs
			});
		}
		return cachedRemoteClient;
	}

	function getClientForCaller(caller) {
		if (config.mode === "remote") {
			return {
				mode: "remote",
				repoRoot: resolvePrimaryRepoRoot(caller.cwd) || caller.cwd || null,
				client: getRemoteClient()
			};
		}

		const repoRoot = resolvePrimaryRepoRoot(caller.cwd);
		if (!repoRoot) {
			throw new Error("this session has no valid project workspace (profile dirs are excluded)");
		}
		const cacheKey = `${repoRoot}\0${caller.sessionId}`;
		let client = stdioClients.get(cacheKey);
		if (!client) {
			client = new McpStdioClient({
				command: config.command,
				args: config.args,
				cwd: repoRoot,
				timeoutMs: config.timeoutMs,
				env: {
					CONCORD_AGENT_KIND: "dsh",
					CONCORD_AGENT_ID: caller.sessionId,
					DSH_SESSION_ID: caller.sessionId
				}
			});
			stdioClients.set(cacheKey, client);
		}
		return { mode: "local", repoRoot, client };
	}

	async function getAvailableToolNames(mode, client, forceRefresh = false) {
		if (mode === "remote" && !forceRefresh && cachedRemoteTools && Date.now() < cachedRemoteTools.expiresAt) {
			return cachedRemoteTools.names;
		}
		const tools = await client.listTools();
		const names = new Set(tools.map((t) => t.name));
		if (mode === "remote") {
			cachedRemoteTools = { names, expiresAt: Date.now() + REMOTE_TOOLS_CACHE_TTL_MS };
		}
		return names;
	}

	async function callWorkflowTool(mode, client, toolName, mcpArgs) {
		try {
			return await client.callTool(toolName, mcpArgs);
		} catch (err) {
			if (mode === "remote" && /not found|unknown tool/i.test(err?.message || "")) {
				cachedRemoteTools = null;
				throw new Error(
					`Remote concord-mcp gateway does not expose "${toolName}". Ensure the server token has the "workflow:write" OAuth scope enabled. (${err.message})`
				);
			}
			throw err;
		}
	}

	async function deliverLocally({ fromSessionId, toSessionId, taskId, delivery, body }) {
		if (!config.autoWake || !ctx.sessionController?.resolveAgent || !ctx.agents?.withoutInitiator) {
			return { wokeSession: false, targetState: "not_local" };
		}
		const wasAttached = ctx.sessions?.get?.(toSessionId) !== undefined;
		const resolved = await ctx.agents.withoutInitiator(() =>
			ctx.sessionController.resolveAgent(toSessionId)
		);
		if (resolved && !("error" in resolved) && resolved.agent) {
			const target = resolved.agent;
			const targetState = !wasAttached ? "stored" : target.running ? "running" : "idle";
			const relayMsg = makeRelayMessage(fromSessionId, taskId, body);
			ctx.agents.withoutInitiator(() =>
				delivery === "queue" ? target.followup(relayMsg) : target.steer(relayMsg)
			);
			try {
				await ctx.sessions?.flush?.(target.session);
			} catch {}
			return { wokeSession: true, targetState };
		}
		return { wokeSession: false, targetState: "not_local" };
	}

	if (typeof ctx.effect === "function") {
		ctx.effect(() => () => {
			for (const client of stdioClients.values()) {
				client.close();
			}
			stdioClients.clear();
			if (cachedRemoteClient) {
				cachedRemoteClient.close();
				cachedRemoteClient = null;
			}
			cachedRemoteTools = null;
		}, "dsh-concord: close Concord MCP clients on dispose");
	}

	// 1. concord_inspect -> inspect_work / get_task_progress
	ctx.tools.register({
		name: INSPECT_TOOL,
		description:
			"Inspect the real Concord workspace (local concord-mcp via stdio or remote Linux concord-mcp via Streamable HTTP): lists active tasks, progress timeline, agents, file claims, and messages.",
		parameters: {
			type: "object",
			additionalProperties: true,
			properties: {
				view: {
					type: "string",
					enum: ["auto", "inspect", "progress"],
					description: "Query mode: auto (default), inspect (inspect_work), or progress (get_task_progress)."
				},
				task_id: { type: "string", description: "Optional task ID to inspect in detail." },
				agent_id: { type: "string", description: "Optional agent ID for inbox/receipts; defaults to calling DSH session." },
				channel_id: { type: "string", description: "Optional channel ID filter." },
				include_completed: { type: "boolean", description: "Include completed tasks when using progress view." },
				workspace_id: { type: "string", description: "Optional Concord workspace ID override." }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: value.text }]
		},
		isConcurrencySafe: () => true,
		presentCall: () => ({
			card: "generic",
			kind: "search",
			title: "Inspect Concord workspace"
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { mode, repoRoot, client } = getClientForCaller(caller);
			const available = await getAvailableToolNames(mode, client);

			const view = args?.view || "auto";
			let toolName;
			if (view === "progress") {
				toolName = available.has("get_task_progress") ? "get_task_progress" : "inspect_work";
			} else if (view === "inspect") {
				toolName = available.has("inspect_work") ? "inspect_work" : "get_task_progress";
			} else if (args?.task_id && available.has("get_task_progress")) {
				toolName = "get_task_progress";
			} else if (available.has("inspect_work")) {
				toolName = "inspect_work";
			} else if (available.has("get_task_progress")) {
				toolName = "get_task_progress";
			} else {
				throw new Error("Connected concord-mcp server exposes neither inspect_work nor get_task_progress");
			}

			const forwardArgs = { ...(args || {}) };
			delete forwardArgs.view;
			const mcpArgs = withDefaults(forwardArgs, {
				workspace_id: config.workspaceId,
				...(toolName === "inspect_work" ? { agent_id: caller.sessionId } : {})
			});
			const result = await client.callTool(toolName, mcpArgs);

			return {
				mode,
				repoRoot,
				mcpTool: toolName,
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});

	// 2. concord_start_work -> start_work
	ctx.tools.register({
		name: START_WORK_TOOL,
		description:
			"Start or claim a task on the connected Concord workspace via concord-mcp `start_work` (requires local mode or a remote gateway granted `workflow:write`). Automatically populates `kind: \"dsh\"` and `agent_id` when omitted.",
		parameters: {
			type: "object",
			additionalProperties: true,
			required: ["task_id", "title"],
			properties: {
				task_id: { type: "string", description: "Unique task ID to create or claim." },
				title: { type: "string", description: "Short readable task title." },
				kind: { type: "string", description: "Agent kind/platform; defaults to 'dsh'." },
				agent_id: { type: "string", description: "Agent ID; defaults to calling DSH session ID." },
				alias: { type: "string", description: "Optional human-readable role alias." },
				summary: { type: "string", description: "One-line summary of the work." },
				branch: { type: "string", description: "Git branch name, if known." },
				worktree: { type: "string", description: "Git worktree path, if used." },
				cwd: { type: "string", description: "Working directory; defaults to session cwd." },
				files: {
					type: "array",
					items: { type: "string" },
					description: "Repo-relative files or paths to claim."
				},
				workspace_id: { type: "string", description: "Optional Concord workspace ID override." }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: value.text }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Concord start_work: ${args?.title || args?.task_id || ""}`.trim()
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { mode, repoRoot, client } = getClientForCaller(caller);
			const mcpArgs = withDefaults(args, {
				kind: "dsh",
				agent_id: caller.sessionId,
				cwd: caller.cwd || undefined,
				workspace_id: config.workspaceId
			});
			const result = await callWorkflowTool(mode, client, "start_work", mcpArgs);
			return {
				mode,
				repoRoot,
				mcpTool: "start_work",
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});

	// 3. concord_update_work -> update_work
	ctx.tools.register({
		name: UPDATE_WORK_TOOL,
		description:
			"Post a structured progress/decision/blocker record or inter-agent prompt/reply via concord-mcp `update_work`.",
		parameters: {
			type: "object",
			additionalProperties: true,
			required: ["content"],
			properties: {
				operation: {
					type: "string",
					enum: ["record", "prompt", "reply"],
					description: "Defaults to 'record'; use 'prompt' or 'reply' for inter-agent messages."
				},
				task_id: { type: "string", description: "Task ID (required for 'record')." },
				kind: {
					type: "string",
					enum: ["intent", "progress", "assumption", "decision", "question", "answer", "blocker", "finding"]
				},
				content: { type: "string", description: "Concise update or message content." },
				agent_id: { type: "string", description: "Agent ID; defaults to calling DSH session ID." },
				to_agent_id: { type: "string", description: "Target agent ID (for 'prompt')." },
				reply_to_message_id: { type: "string", description: "Message ID being answered (for 'reply')." },
				delivery_mode: { type: "string", enum: ["steer", "queue"] },
				idempotency_key: { type: "string", description: "Optional idempotency key (auto-generated for prompt/reply)." },
				channel_id: { type: "string" },
				workspace_id: { type: "string", description: "Optional Concord workspace ID override." }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: value.text }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Concord update_work${args?.task_id ? ` (${args.task_id})` : ""}`
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { mode, repoRoot, client } = getClientForCaller(caller);
			const op = args?.operation || "record";
			const mcpArgs = withDefaults(args, {
				agent_id: caller.sessionId,
				workspace_id: config.workspaceId,
				...(op === "prompt" || op === "reply" ? { idempotency_key: randomUUID() } : {})
			});
			const result = await callWorkflowTool(mode, client, "update_work", mcpArgs);
			return {
				mode,
				repoRoot,
				mcpTool: "update_work",
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});

	// 4. concord_finish_work -> finish_work
	ctx.tools.register({
		name: FINISH_WORK_TOOL,
		description:
			"Mark Concord work complete/review_ready/handoff/closed and release file claims via concord-mcp `finish_work`.",
		parameters: {
			type: "object",
			additionalProperties: true,
			required: ["task_id", "expected_version", "what_changed"],
			properties: {
				task_id: { type: "string", description: "Task ID to finish." },
				agent_id: { type: "string", description: "Agent ID; defaults to calling DSH session ID." },
				expected_version: { type: "integer", description: "Optimistic concurrency version from inspect_work/start_work." },
				outcome: {
					type: "string",
					enum: ["complete", "review_ready", "handoff", "closed"],
					description: "Final task state (default: 'complete')."
				},
				what_changed: { type: "string", description: "Concise summary of changes and handoff evidence." },
				changed_files: { type: "array", items: { type: "string" } },
				tests_run: { type: "array", items: { type: "string" } },
				known_risks: { type: "array", items: { type: "string" } },
				next_steps: { type: "array", items: { type: "string" } },
				workspace_id: { type: "string", description: "Optional Concord workspace ID override." }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: value.text }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Concord finish_work (${args?.task_id ?? ""})`.trim()
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { mode, repoRoot, client } = getClientForCaller(caller);
			const mcpArgs = withDefaults(args, {
				agent_id: caller.sessionId,
				outcome: "complete",
				workspace_id: config.workspaceId
			});
			const result = await callWorkflowTool(mode, client, "finish_work", mcpArgs);
			return {
				mode,
				repoRoot,
				mcpTool: "finish_work",
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});

	// 5. concord_steer -> steer_agent (remote OAuth gateway) / update_work(operation="prompt") (local stdio) + DSH in-process wake
	ctx.tools.register({
		name: STEER_TOOL,
		description:
			"Send a steer or queued directive to another Concord agent (remote Linux Codex/Claude/DSH via concord-mcp `steer_agent` or `update_work` prompt, plus direct in-process DSH wake if the target session is local).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["to_agent_id", "content"],
			properties: {
				to_agent_id: { type: "string", description: "Target Concord agent_id or DSH session id." },
				content: { type: "string", description: "Directive or message content." },
				task_id: { type: "string", description: "Optional related task ID." },
				channel_id: { type: "string", description: "Optional channel ID." },
				mode: {
					type: "string",
					enum: ["steer", "queue"],
					description: "Delivery mode: steer (immediate) or queue (after current turn)."
				},
				expects_reply: { type: "boolean", description: "Whether a reply is expected." },
				idempotency_key: { type: "string", description: "Optional idempotency key." }
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [
				{
					type: "text",
					text: value.wokeLocalSession
						? `${value.text}\n[DSH native in-process wake delivered to ${value.toAgentId} via ${value.delivery} (${value.targetState})]`
						: value.text
				}
			]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: "other",
			title: `Concord steer -> ${args?.to_agent_id ?? ""}`.trim(),
			...(typeof args?.content === "string" ? { rawInput: args.content } : {})
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const toAgentId = typeof args?.to_agent_id === "string" ? args.to_agent_id.trim() : "";
			const content = typeof args?.content === "string" ? args.content : "";
			if (!toAgentId) throw new Error("to_agent_id is required");
			if (!content.trim()) throw new Error("content must be non-empty");
			const delivery = args?.mode === "queue" || args?.mode === "steer" ? args.mode : config.defaultDelivery;
			const idempotencyKey =
				typeof args?.idempotency_key === "string" && args.idempotency_key.trim() !== ""
					? args.idempotency_key.trim()
					: randomUUID();

			const { mode, repoRoot, client } = getClientForCaller(caller);
			const available = await getAvailableToolNames(mode, client);

			let mcpTool = null;
			let result = null;
			if (available.has("steer_agent")) {
				mcpTool = "steer_agent";
				result = await client.callTool("steer_agent", {
					to_agent_id: toAgentId,
					content,
					...(args?.task_id ? { task_id: args.task_id } : {}),
					...(args?.channel_id ? { channel_id: args.channel_id } : {}),
					...(typeof args?.expects_reply === "boolean" ? { expects_reply: args.expects_reply } : {}),
					mode: delivery,
					idempotency_key: idempotencyKey
				});
			} else if (available.has("update_work")) {
				mcpTool = "update_work";
				result = await client.callTool("update_work", {
					operation: "prompt",
					agent_id: caller.sessionId,
					to_agent_id: toAgentId,
					content,
					delivery_mode: delivery,
					idempotency_key: idempotencyKey,
					...(args?.task_id ? { task_id: args.task_id } : {}),
					...(args?.channel_id ? { channel_id: args.channel_id } : {}),
					...(typeof args?.expects_reply === "boolean" ? { expects_reply: args.expects_reply } : {}),
					...(config.workspaceId ? { workspace_id: config.workspaceId } : {})
				});
			} else {
				throw new Error("Connected concord-mcp server exposes neither steer_agent nor update_work");
			}

			const localWake = await deliverLocally({
				fromSessionId: caller.sessionId,
				toSessionId: toAgentId,
				taskId: args?.task_id || null,
				delivery,
				body: content
			});

			return {
				mode,
				repoRoot,
				mcpTool,
				toAgentId,
				delivery,
				wokeLocalSession: localWake.wokeSession,
				targetState: localWake.targetState,
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});

	// 6. concord_mcp_call -> dynamic list/call pass-through for any concord-mcp tool
	ctx.tools.register({
		name: MCP_CALL_TOOL,
		description:
			"List or directly invoke any tool exposed by the connected concord-mcp server (e.g. transfer_work, collaborate_work, set_alias, join_channel, leave_channel, archive_channel, leave_concord).",
		parameters: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: { type: "string", enum: ["list", "call"] },
				tool_name: { type: "string", description: "Exact concord-mcp tool name (required when action is 'call')." },
				arguments: {
					type: "object",
					additionalProperties: true,
					description: "JSON arguments to pass to the concord-mcp tool."
				}
			}
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: value.text }]
		},
		presentCall: (args) => ({
			card: "generic",
			kind: args?.action === "list" ? "search" : "other",
			title:
				args?.action === "list"
					? "List Concord MCP tools"
					: `Concord MCP: ${args?.tool_name ?? "call"}`
		}),
		execute: async (args, exec) => {
			const caller = callerInfo(exec);
			const { mode, repoRoot, client } = getClientForCaller(caller);

			if (args?.action === "list") {
				const tools = await client.listTools();
				if (mode === "remote") {
					cachedRemoteTools = {
						names: new Set(tools.map((t) => t.name)),
						expiresAt: Date.now() + REMOTE_TOOLS_CACHE_TTL_MS
					};
				}
				const text = tools
					.map((t) => `- ${t.name}${t.description ? `: ${t.description}` : ""}`)
					.join("\n");
				return { mode, repoRoot, tools, text: text || "(no tools exposed)" };
			}

			const toolName = typeof args?.tool_name === "string" ? args.tool_name.trim() : "";
			if (!toolName) throw new Error("tool_name is required when action is 'call'");
			const mcpArgs = withDefaults(args?.arguments || {}, { workspace_id: config.workspaceId });
			const result = await callWorkflowTool(mode, client, toolName, mcpArgs);
			return {
				mode,
				repoRoot,
				mcpTool: toolName,
				isError: result?.isError === true,
				text: extractMcpText(result),
				structuredContent: result?.structuredContent ?? null
			};
		}
	});
}
