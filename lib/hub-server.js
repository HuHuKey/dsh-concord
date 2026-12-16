import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { openConcordStore } from "./store.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const DEFAULT_MAX_BODY_BYTES = 262_144;
const SSE_HEARTBEAT_MS = 25_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host) {
	if (typeof host !== "string") return false;
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function constantTimeTokenMatch(provided, expected) {
	if (typeof provided !== "string" || typeof expected !== "string") return false;
	const a = createHash("sha256").update(provided).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

function extractBearerToken(req) {
	const header = req.headers?.authorization;
	if (typeof header !== "string") return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1]?.trim() || null;
}

function workspaceDbPath(dataDir, workspaceKey) {
	const slug = workspaceKey
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
		.slice(0, 48);
	const hash = createHash("sha256").update(workspaceKey).digest("hex").slice(0, 12);
	return join(dataDir, `${slug || "workspace"}-${hash}.sqlite`);
}

function sendJson(res, status, payload) {
	if (res.writableEnded) return;
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(body, "utf8"),
		"Cache-Control": "no-store"
	});
	res.end(body);
}

async function readJsonBody(req, maxBytes) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > maxBytes) {
			const err = new Error(`Request body exceeds limit (${maxBytes} bytes)`);
			err.statusCode = 413;
			throw err;
		}
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (!text) return {};
	try {
		return JSON.parse(text);
	} catch {
		const err = new Error("Invalid JSON request body");
		err.statusCode = 400;
		throw err;
	}
}

function writeSseEvent(res, event, data) {
	if (res.writableEnded || res.destroyed) return false;
	try {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Start an authenticated Concord HTTP + SSE Hub server (zero external dependencies).
 *
 * Security:
 * - Refuses to bind a non-loopback interface without an `authToken`.
 * - Enforces constant-time Bearer token authentication on all `/v1/*` routes whenever `authToken` is set
 *   (or unless `allowUnauthenticatedLoopback: true` is explicitly passed for local loopback dev/tests).
 */
export async function startConcordHubServer(options = {}) {
	const host =
		typeof options.host === "string" && options.host.trim() !== ""
			? options.host.trim()
			: DEFAULT_HOST;
	const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : DEFAULT_PORT;
	const dataDir =
		typeof options.dataDir === "string" && options.dataDir.trim() !== ""
			? options.dataDir.trim()
			: join(homedir(), ".dsh-concord", "hub");
	const authToken =
		typeof options.authToken === "string" && options.authToken.trim() !== ""
			? options.authToken.trim()
			: null;
	const allowUnauthenticatedLoopback = options.allowUnauthenticatedLoopback === true;
	const maxBodyBytes =
		Number.isSafeInteger(options.maxBodyBytes) && options.maxBodyBytes > 0
			? options.maxBodyBytes
			: DEFAULT_MAX_BODY_BYTES;
	const onMessageRecorded =
		typeof options.onMessageRecorded === "function" ? options.onMessageRecorded : null;

	if (!authToken && (!isLoopbackHost(host) || !allowUnauthenticatedLoopback)) {
		throw new Error(
			"dsh-concord hub requires an authToken (set server.authToken or DSH_CONCORD_SERVER_TOKEN). " +
				"Unauthenticated mode is only allowed on loopback when allowUnauthenticatedLoopback is explicitly true."
		);
	}

	const stores = new Map();
	/** @type {Map<string, Set<import("node:http").ServerResponse>>} */
	const subscribers = new Map();

	async function getWorkspaceStore(workspaceKey) {
		const key = typeof workspaceKey === "string" ? workspaceKey.trim() : "";
		if (!key) {
			const err = new Error("workspace is required");
			err.statusCode = 400;
			throw err;
		}
		let store = stores.get(key);
		if (!store) {
			store = await openConcordStore(workspaceDbPath(dataDir, key));
			stores.set(key, store);
		}
		return { workspaceKey: key, store };
	}

	function subscriberKey(workspaceKey, sessionId) {
		return `${workspaceKey}\0${sessionId}`;
	}

	function broadcastMessage(workspaceKey, messagePayload) {
		const key = subscriberKey(workspaceKey, messagePayload.toSessionId);
		const set = subscribers.get(key);
		if (!set || set.size === 0) return 0;
		let count = 0;
		for (const res of [...set]) {
			if (writeSseEvent(res, "message", messagePayload)) {
				count += 1;
			} else {
				set.delete(res);
			}
		}
		if (set.size === 0) subscribers.delete(key);
		return count;
	}

	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
			const method = (req.method || "GET").toUpperCase();

			if (method === "GET" && url.pathname === "/healthz") {
				return sendJson(res, 200, {
					ok: true,
					service: "dsh-concord-hub",
					version: "0.2.0"
				});
			}

			if (!url.pathname.startsWith("/v1/")) {
				return sendJson(res, 404, { error: "Not found" });
			}

			if (authToken) {
				const token = extractBearerToken(req);
				if (!token || !constantTimeTokenMatch(token, authToken)) {
					return sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
				}
			}

			// GET /v1/inspect
			if (method === "GET" && url.pathname === "/v1/inspect") {
				const workspace = url.searchParams.get("workspace") || "";
				const sessionId = url.searchParams.get("session_id") || "";
				const rawLimit = Number.parseInt(url.searchParams.get("limit") || "50", 10);
				const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
				const taskId = url.searchParams.get("task_id") || "";

				const { workspaceKey, store } = await getWorkspaceStore(workspace);
				const agents = store.listAgents();
				const tasks = store.listTasks(limit);
				const messages = sessionId ? store.listMessagesFor(sessionId, limit) : [];
				const updates = taskId ? store.listTaskUpdates(taskId, 20) : [];
				return sendJson(res, 200, {
					workspaceKey,
					backend: `remote(${store.backend})`,
					agents,
					tasks,
					updates,
					messages
				});
			}

			// GET /v1/events (SSE stream for real-time cross-machine wake delivery)
			if (method === "GET" && url.pathname === "/v1/events") {
				const workspace = (url.searchParams.get("workspace") || "").trim();
				const sessionId = (url.searchParams.get("session_id") || "").trim();
				if (!workspace || !sessionId) {
					return sendJson(res, 400, { error: "workspace and session_id query params are required" });
				}
				const { workspaceKey, store } = await getWorkspaceStore(workspace);

				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive"
				});
				res.flushHeaders?.();
				writeSseEvent(res, "ready", { workspaceKey, sessionId });

				// Deliver any undelivered messages already queued for this session.
				const pending = store
					.listMessagesFor(sessionId, 50)
					.filter((m) => m.toSessionId === sessionId && !m.delivered)
					.reverse();
				const agents = store.listAgents();
				for (const msg of pending) {
					const sender = agents.find((a) => a.sessionId === msg.fromSessionId);
					writeSseEvent(res, "message", {
						workspaceKey,
						...msg,
						senderAlias: sender?.alias || null
					});
				}

				const subKey = subscriberKey(workspaceKey, sessionId);
				let set = subscribers.get(subKey);
				if (!set) {
					set = new Set();
					subscribers.set(subKey, set);
				}
				set.add(res);

				const heartbeat = setInterval(() => {
					if (res.writableEnded || res.destroyed) {
						clearInterval(heartbeat);
						return;
					}
					try {
						res.write(": ping\n\n");
					} catch {
						clearInterval(heartbeat);
					}
				}, SSE_HEARTBEAT_MS);
				heartbeat.unref?.();

				const cleanup = () => {
					clearInterval(heartbeat);
					const current = subscribers.get(subKey);
					if (current) {
						current.delete(res);
						if (current.size === 0) subscribers.delete(subKey);
					}
				};
				req.on("close", cleanup);
				res.on("close", cleanup);
				return;
			}

			// POST /v1/agents/register
			if (method === "POST" && url.pathname === "/v1/agents/register") {
				const body = await readJsonBody(req, maxBodyBytes);
				const { workspaceKey, store } = await getWorkspaceStore(body.workspace);
				if (typeof body.sessionId !== "string" || body.sessionId.trim() === "") {
					return sendJson(res, 400, { error: "sessionId is required" });
				}
				const agent = store.registerAgent({
					sessionId: body.sessionId.trim(),
					alias: typeof body.alias === "string" ? body.alias.trim() : undefined,
					role: typeof body.role === "string" ? body.role.trim() : undefined,
					workspacePath: typeof body.workspacePath === "string" ? body.workspacePath : undefined,
					status: typeof body.status === "string" ? body.status : "active"
				});
				return sendJson(res, 200, { workspaceKey, agent });
			}

			// POST /v1/tasks/upsert
			if (method === "POST" && url.pathname === "/v1/tasks/upsert") {
				const body = await readJsonBody(req, maxBodyBytes);
				const { workspaceKey, store } = await getWorkspaceStore(body.workspace);
				if (body.authorSessionId) {
					store.registerAgent({
						sessionId: body.authorSessionId,
						workspacePath: typeof body.workspacePath === "string" ? body.workspacePath : undefined
					});
				}
				try {
					const result = store.upsertTask({
						taskId: body.taskId,
						expectedVersion: body.expectedVersion,
						title: body.title,
						description: body.description,
						status: body.status,
						ownerSessionId: body.ownerSessionId,
						branch: body.branch,
						files: body.files,
						updateBody: body.updateBody,
						updateKind: body.updateKind,
						authorSessionId: body.authorSessionId
					});
					return sendJson(res, 200, { workspaceKey, ...result });
				} catch (err) {
					const status = err?.code === "VERSION_CONFLICT" ? 409 : 400;
					return sendJson(res, status, {
						error: err?.message || "Task upsert failed",
						...(err?.code ? { code: err.code } : {})
					});
				}
			}

			// POST /v1/overlaps/check
			if (method === "POST" && url.pathname === "/v1/overlaps/check") {
				const body = await readJsonBody(req, maxBodyBytes);
				const { workspaceKey, store } = await getWorkspaceStore(body.workspace);
				const overlaps = store.checkOverlaps(body.files || [], body.excludeSessionId);
				return sendJson(res, 200, { workspaceKey, overlaps });
			}

			// POST /v1/messages/send
			if (method === "POST" && url.pathname === "/v1/messages/send") {
				const body = await readJsonBody(req, maxBodyBytes);
				const { workspaceKey, store } = await getWorkspaceStore(body.workspace);
				if (typeof body.fromSessionId !== "string" || !body.fromSessionId.trim()) {
					return sendJson(res, 400, { error: "fromSessionId is required" });
				}
				if (typeof body.toSessionId !== "string" || !body.toSessionId.trim()) {
					return sendJson(res, 400, { error: "toSessionId is required" });
				}
				if (typeof body.body !== "string" || !body.body.trim()) {
					return sendJson(res, 400, { error: "body is required" });
				}
				const delivery = body.delivery === "queue" ? "queue" : "steer";
				const saved = store.recordMessage({
					fromSessionId: body.fromSessionId.trim(),
					toSessionId: body.toSessionId.trim(),
					taskId: body.taskId ?? null,
					delivery,
					body: body.body,
					delivered: false
				});
				const sender = store.listAgents().find((a) => a.sessionId === saved.fromSessionId);
				const eventPayload = {
					workspaceKey,
					...saved,
					senderAlias: sender?.alias || null
				};

				let wokeLocally = false;
				let targetState = "offline";
				if (onMessageRecorded) {
					try {
						const localResult = await onMessageRecorded(eventPayload);
						if (localResult?.wokeSession) {
							wokeLocally = true;
							targetState = localResult.targetState || "active";
							store.markMessageDelivered(saved.id);
						}
					} catch {
						// Local delivery is best-effort; remote SSE still runs if not delivered locally.
					}
				}

				const notifiedSubscribers = wokeLocally ? 0 : broadcastMessage(workspaceKey, eventPayload);
				if (!wokeLocally && notifiedSubscribers > 0) {
					targetState = "remote-subscribed";
				}

				return sendJson(res, 200, {
					workspaceKey,
					message: saved,
					wokeLocally,
					notifiedSubscribers,
					targetState
				});
			}

			// POST /v1/messages/:id/ack
			const ackMatch = /^\/v1\/messages\/([^/]+)\/ack$/.exec(url.pathname);
			if (method === "POST" && ackMatch) {
				const body = await readJsonBody(req, maxBodyBytes);
				const { workspaceKey, store } = await getWorkspaceStore(body.workspace);
				const messageId = decodeURIComponent(ackMatch[1]);
				store.markMessageDelivered(messageId);
				return sendJson(res, 200, { workspaceKey, messageId, delivered: true });
			}

			return sendJson(res, 404, { error: "Not found" });
		} catch (err) {
			const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
			return sendJson(res, status, { error: err?.message || "Internal server error" });
		}
	});

	await new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, host, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const addr = server.address();
	const actualPort = typeof addr === "object" && addr ? addr.port : port;
	const baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;

	return {
		host,
		port: actualPort,
		baseUrl,
		server,
		async close() {
			for (const set of subscribers.values()) {
				for (const res of set) {
					try {
						res.end();
					} catch {}
				}
			}
			subscribers.clear();
			for (const store of stores.values()) {
				store.close();
			}
			stores.clear();
			await new Promise((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	};
}
