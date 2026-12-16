import { isLoopbackHost } from "./hub-server.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 15_000;

/**
 * Enforce HTTPS for remote URLs unless pointing to loopback or `allowInsecureHttp` is explicitly enabled
 * (e.g. for Tailscale / private LAN deployments).
 */
export function assertSafeRemoteUrl(remoteUrl, allowInsecureHttp = false) {
	let parsed;
	try {
		parsed = new URL(remoteUrl);
	} catch {
		throw new Error(`Invalid remoteUrl: ${remoteUrl}`);
	}
	if (parsed.protocol === "https:") return parsed;
	if (parsed.protocol === "http:" && (isLoopbackHost(parsed.hostname) || allowInsecureHttp)) {
		return parsed;
	}
	throw new Error(
		`Refusing insecure remoteUrl (${remoteUrl}). Use https://, localhost/127.0.0.1, or set allowInsecureHttp: true for private LAN/Tailscale.`
	);
}

/**
 * Remote HTTP + SSE client for connecting a DSH instance to a Concord Hub server.
 * Zero external npm dependencies (uses Node built-in `fetch` and `AbortController`).
 */
export class ConcordRemoteClient {
	constructor({ remoteUrl, authToken = null, allowInsecureHttp = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
		const parsed = assertSafeRemoteUrl(remoteUrl, allowInsecureHttp);
		this.baseUrl = parsed.href.replace(/\/+$/, "");
		this.authToken = typeof authToken === "string" && authToken.trim() !== "" ? authToken.trim() : null;
		this.timeoutMs = timeoutMs;
		/** @type {Map<string, { controller: AbortController, closed: boolean }>} */
		this.subscriptions = new Map();
		this.closed = false;
	}

	headers(extra = {}) {
		return {
			...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
			...extra
		};
	}

	async request(method, path, body) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		timer.unref?.();
		try {
			const res = await fetch(`${this.baseUrl}${path}`, {
				method,
				headers: this.headers(body !== undefined ? { "Content-Type": "application/json" } : {}),
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: controller.signal
			});
			const text = await res.text();
			let data = {};
			if (text) {
				try {
					data = JSON.parse(text);
				} catch {
					data = { error: text };
				}
			}
			if (!res.ok) {
				const err = new Error(data?.error || `Remote hub responded with HTTP ${res.status}`);
				if (data?.code) err.code = data.code;
				err.statusCode = res.status;
				throw err;
			}
			return data;
		} finally {
			clearTimeout(timer);
		}
	}

	async inspect({ workspaceKey, sessionId, limit, taskId }) {
		const params = new URLSearchParams({ workspace: workspaceKey });
		if (sessionId) params.set("session_id", sessionId);
		if (limit) params.set("limit", String(limit));
		if (taskId) params.set("task_id", taskId);
		return this.request("GET", `/v1/inspect?${params.toString()}`);
	}

	async registerAgent({ workspaceKey, sessionId, alias, role, workspacePath, status }) {
		return this.request("POST", "/v1/agents/register", {
			workspace: workspaceKey,
			sessionId,
			alias,
			role,
			workspacePath,
			status
		});
	}

	async upsertTask({ workspaceKey, workspacePath, ...params }) {
		return this.request("POST", "/v1/tasks/upsert", {
			workspace: workspaceKey,
			workspacePath,
			...params
		});
	}

	async checkOverlaps({ workspaceKey, files, excludeSessionId }) {
		return this.request("POST", "/v1/overlaps/check", {
			workspace: workspaceKey,
			files,
			excludeSessionId
		});
	}

	async sendMessage({ workspaceKey, fromSessionId, toSessionId, taskId, delivery, body }) {
		return this.request("POST", "/v1/messages/send", {
			workspace: workspaceKey,
			fromSessionId,
			toSessionId,
			taskId,
			delivery,
			body
		});
	}

	async ackMessage({ workspaceKey, messageId }) {
		return this.request("POST", `/v1/messages/${encodeURIComponent(messageId)}/ack`, {
			workspace: workspaceKey
		});
	}

	/**
	 * Maintain a background SSE subscription for `(workspaceKey, sessionId)` so messages sent
	 * from other machines wake this local DSH session in-process.
	 */
	ensureSubscribed({ workspaceKey, sessionId, onMessage }) {
		if (this.closed) return;
		const key = `${workspaceKey}\0${sessionId}`;
		if (this.subscriptions.has(key)) return;

		const state = { controller: new AbortController(), closed: false };
		this.subscriptions.set(key, state);

		const loop = async () => {
			let backoff = INITIAL_RECONNECT_MS;
			while (!this.closed && !state.closed) {
				state.controller = new AbortController();
				try {
					const params = new URLSearchParams({
						workspace: workspaceKey,
						session_id: sessionId
					});
					const res = await fetch(`${this.baseUrl}/v1/events?${params.toString()}`, {
						method: "GET",
						headers: this.headers({ Accept: "text/event-stream" }),
						signal: state.controller.signal
					});
					if (!res.ok || !res.body) {
						throw new Error(`SSE stream failed with HTTP ${res.status}`);
					}
					backoff = INITIAL_RECONNECT_MS;
					const reader = res.body.getReader();
					const decoder = new TextDecoder();
					let buffer = "";

					while (!this.closed && !state.closed) {
						const { value, done } = await reader.read();
						if (done) break;
						buffer += decoder.decode(value, { stream: true });

						let sepIdx;
						while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
							const frame = buffer.slice(0, sepIdx);
							buffer = buffer.slice(sepIdx + 2);
							await this.#handleSseFrame(frame, workspaceKey, onMessage);
						}
					}
				} catch {
					// Reconnect with exponential backoff unless closed.
				}

				if (this.closed || state.closed) break;
				await new Promise((r) => {
					const t = setTimeout(r, backoff);
					t.unref?.();
				});
				backoff = Math.min(backoff * 2, MAX_RECONNECT_MS);
			}
		};

		void loop();
	}

	async #handleSseFrame(frame, workspaceKey, onMessage) {
		let eventName = "message";
		const dataLines = [];
		for (const rawLine of frame.split(/\r?\n/)) {
			if (!rawLine || rawLine.startsWith(":")) continue;
			if (rawLine.startsWith("event:")) {
				eventName = rawLine.slice(6).trim();
			} else if (rawLine.startsWith("data:")) {
				dataLines.push(rawLine.slice(5).trim());
			}
		}
		if (eventName !== "message" || dataLines.length === 0) return;
		let payload;
		try {
			payload = JSON.parse(dataLines.join("\n"));
		} catch {
			return;
		}
		const delivered = await onMessage(payload);
		if (delivered && payload?.id) {
			try {
				await this.ackMessage({ workspaceKey, messageId: payload.id });
			} catch {
				// Best-effort ack.
			}
		}
	}

	close() {
		this.closed = true;
		for (const state of this.subscriptions.values()) {
			state.closed = true;
			try {
				state.controller.abort();
			} catch {}
		}
		this.subscriptions.clear();
	}
}
