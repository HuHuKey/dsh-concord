import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 client for connecting DSH directly to a
 * locally installed `concord` / `concord-mcp` process.
 */
export class McpStdioClient {
	constructor({ command = "concord", args = ["mcp"], cwd, env = {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
		this.command = command;
		this.args = Array.isArray(args) ? args : [];
		this.cwd = cwd;
		this.env = env;
		this.timeoutMs = timeoutMs;
		this.proc = null;
		this.buffer = "";
		this.nextId = 1;
		/** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
		this.pending = new Map();
		this.initialized = false;
		this.initializingPromise = null;
		this.stderrTail = "";
		this.closed = false;
	}

	async ensureConnected() {
		if (this.closed) throw new Error("MCP stdio client is closed");
		if (this.initialized && this.proc && this.proc.exitCode === null) return;
		if (this.initializingPromise) return this.initializingPromise;

		this.initializingPromise = (async () => {
			this.#spawnProcess();
			await this.#sendRequest("initialize", {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: "dsh-concord", version: "0.3.0" }
			});
			this.#sendNotification("notifications/initialized", {});
			this.initialized = true;
		})();

		try {
			await this.initializingPromise;
		} finally {
			this.initializingPromise = null;
		}
	}

	#spawnProcess() {
		if (this.proc && this.proc.exitCode === null) return;
		this.buffer = "";
		this.stderrTail = "";
		this.initialized = false;

		const child = spawn(this.command, this.args, {
			cwd: this.cwd,
			env: { ...process.env, ...this.env },
			stdio: ["pipe", "pipe", "pipe"]
		});

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => this.#onStdout(chunk));

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-2000);
		});

		child.on("error", (err) => {
			this.#rejectAll(new Error(`Failed to start "${this.command}": ${err.message}`));
		});

		child.on("exit", (code, signal) => {
			this.initialized = false;
			if (this.proc === child) this.proc = null;
			const detail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(0, 240)})` : "";
			this.#rejectAll(
				new Error(`concord-mcp stdio process exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail}`)
			);
		});

		this.proc = child;
	}

	#onStdout(chunk) {
		this.buffer += chunk;
		let newlineIdx;
		while ((newlineIdx = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, newlineIdx).trim();
			this.buffer = this.buffer.slice(newlineIdx + 1);
			if (!line) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (msg && Object.prototype.hasOwnProperty.call(msg, "id") && this.pending.has(msg.id)) {
				const entry = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				clearTimeout(entry.timer);
				if (msg.error) {
					const err = new Error(msg.error.message || "MCP JSON-RPC error");
					err.code = msg.error.code;
					err.data = msg.error.data;
					entry.reject(err);
				} else {
					entry.resolve(msg.result);
				}
			}
		}
	}

	#sendNotification(method, params) {
		if (!this.proc?.stdin?.writable) return;
		this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
	}

	#sendRequest(method, params) {
		if (!this.proc?.stdin?.writable) {
			return Promise.reject(new Error("concord-mcp stdio process is not writable"));
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`MCP stdio request "${method}" timed out after ${this.timeoutMs}ms`));
			}, this.timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve, reject, timer });
			this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	}

	#rejectAll(err) {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.pending.clear();
	}

	async listTools() {
		await this.ensureConnected();
		const result = await this.#sendRequest("tools/list", {});
		return Array.isArray(result?.tools) ? result.tools : [];
	}

	async callTool(name, args = {}) {
		await this.ensureConnected();
		return this.#sendRequest("tools/call", { name, arguments: args });
	}

	close() {
		this.closed = true;
		this.initialized = false;
		this.#rejectAll(new Error("MCP stdio client closed"));
		if (this.proc) {
			try {
				this.proc.kill("SIGTERM");
			} catch {}
			this.proc = null;
		}
	}
}
