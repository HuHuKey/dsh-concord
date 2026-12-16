const PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 20_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host) {
	if (typeof host !== "string") return false;
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Enforce HTTPS for remote MCP endpoints unless pointing to loopback or `allowInsecureHttp: true`
 * (e.g. Tailscale / private LAN). Automatically normalizes bare origins to `/mcp`.
 */
export function resolveSafeMcpUrl(remoteUrl, allowInsecureHttp = false) {
	let parsed;
	try {
		parsed = new URL(remoteUrl);
	} catch {
		throw new Error(`Invalid remoteUrl: ${remoteUrl}`);
	}
	if (parsed.protocol !== "https:") {
		if (!(parsed.protocol === "http:" && (isLoopbackHost(parsed.hostname) || allowInsecureHttp))) {
			throw new Error(
				`Refusing insecure remoteUrl (${remoteUrl}). Use https://, localhost/127.0.0.1, or set allowInsecureHttp: true for private LAN/Tailscale.`
			);
		}
	}
	if (!parsed.pathname || parsed.pathname === "/") {
		parsed.pathname = "/mcp";
	}
	return parsed.href;
}

function parseSseJsonRpc(text, targetId) {
	let lastMessage = null;
	for (const frame of text.split(/\r?\n\r?\n/)) {
		const dataLines = [];
		for (const line of frame.split(/\r?\n/)) {
			if (line.startsWith("data:")) {
				dataLines.push(line.slice(5).trim());
			}
		}
		if (dataLines.length === 0) continue;
		try {
			const parsed = JSON.parse(dataLines.join("\n"));
			lastMessage = parsed;
			if (targetId !== undefined && parsed?.id === targetId) {
				return parsed;
			}
		} catch {
			// Ignore non-JSON SSE frames.
		}
	}
	return lastMessage;
}

/**
 * Zero-dependency MCP Streamable HTTP JSON-RPC 2.0 client for connecting DSH
 * to a remote `concord-mcp` HTTP / OAuth 2.1 gateway.
 */
export class McpHttpClient {
	constructor({
		remoteUrl,
		authToken = null,
		allowInsecureHttp = false,
		timeoutMs = DEFAULT_TIMEOUT_MS,
		extraHeaders = {}
	}) {
		this.endpoint = resolveSafeMcpUrl(remoteUrl, allowInsecureHttp);
		this.authToken = typeof authToken === "string" && authToken.trim() !== "" ? authToken.trim() : null;
		this.timeoutMs = timeoutMs;
		this.extraHeaders = extraHeaders;
		this.sessionId = null;
		this.nextId = 1;
		this.initialized = false;
	}

	#headers() {
		return {
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			"MCP-Protocol-Version": PROTOCOL_VERSION,
			...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
			...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
			...this.extraHeaders
		};
	}

	async #post(payload, expectResponse = true) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		timer.unref?.();

		try {
			const res = await fetch(this.endpoint, {
				method: "POST",
				headers: this.#headers(),
				body: JSON.stringify(payload),
				signal: controller.signal
			});

			const returnedSession = res.headers.get("mcp-session-id");
			if (returnedSession) {
				this.sessionId = returnedSession;
			}

			if (!expectResponse && (res.status === 202 || res.status === 204)) {
				return null;
			}

			const contentType = (res.headers.get("content-type") || "").toLowerCase();
			const text = await res.text();

			if (!res.ok) {
				let detail = text.replace(/\s+/g, " ").trim().slice(0, 240);
				try {
					const parsedErr = JSON.parse(text);
					detail = parsedErr?.error?.message || parsedErr?.error_description || parsedErr?.error || detail;
				} catch {}
				const err = new Error(`Remote concord-mcp HTTP ${res.status}: ${detail || res.statusText}`);
				err.statusCode = res.status;
				throw err;
			}

			if (!expectResponse || !text.trim()) return null;

			const rpc = contentType.includes("text/event-stream")
				? parseSseJsonRpc(text, payload.id)
				: JSON.parse(text);

			if (!rpc) {
				throw new Error("Remote concord-mcp returned an empty MCP response");
			}
			if (rpc.error) {
				const err = new Error(rpc.error.message || "Remote MCP JSON-RPC error");
				err.code = rpc.error.code;
				err.data = rpc.error.data;
				throw err;
			}
			return rpc.result;
		} finally {
			clearTimeout(timer);
		}
	}

	async ensureInitialized() {
		if (this.initialized) return;
		await this.#post({
			jsonrpc: "2.0",
			id: this.nextId++,
			method: "initialize",
			params: {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "dsh-concord", version: "0.3.0" }
			}
		});
		try {
			await this.#post({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, false);
		} catch {
			// Stateless Streamable HTTP servers may ignore or reject notification-only posts.
		}
		this.initialized = true;
	}

	async listTools() {
		await this.ensureInitialized();
		const result = await this.#post({
			jsonrpc: "2.0",
			id: this.nextId++,
			method: "tools/list",
			params: {}
		});
		return Array.isArray(result?.tools) ? result.tools : [];
	}

	async callTool(name, args = {}) {
		await this.ensureInitialized();
		return this.#post({
			jsonrpc: "2.0",
			id: this.nextId++,
			method: "tools/call",
			params: { name, arguments: args }
		});
	}

	close() {
		this.initialized = false;
		this.sessionId = null;
	}
}
