import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";

const ACTIVE_TASK_STATUSES = new Set(["open", "in_progress", "review"]);

export const VALID_TASK_STATUSES = ["open", "in_progress", "review", "done", "blocked"];
export const VALID_UPDATE_KINDS = ["progress", "blocker", "review", "test_evidence"];

let sqliteModulePromise;
async function tryLoadNodeSqlite() {
	if (sqliteModulePromise === undefined) {
		sqliteModulePromise = import("node:sqlite").catch(() => null);
	}
	return sqliteModulePromise;
}

export function normalizeFileList(files) {
	if (!Array.isArray(files)) return [];
	const seen = new Set();
	for (const raw of files) {
		if (typeof raw !== "string") continue;
		const cleaned = posix.normalize(raw.trim().replaceAll("\\", "/")).replace(/^\.\//, "");
		if (cleaned && cleaned !== "." && !cleaned.startsWith("../")) {
			seen.add(cleaned);
		}
	}
	return [...seen].sort();
}

function nowIso() {
	return new Date().toISOString();
}

function computeOverlaps(tasks, targetFiles, excludeTaskId, excludeSessionId) {
	if (!targetFiles || targetFiles.length === 0) return [];
	const targetSet = new Set(targetFiles);
	const overlaps = [];
	for (const task of tasks) {
		if (!ACTIVE_TASK_STATUSES.has(task.status)) continue;
		if (excludeTaskId && task.id === excludeTaskId) continue;
		if (excludeSessionId && task.ownerSessionId === excludeSessionId) continue;
		const shared = (task.files || []).filter((f) => targetSet.has(f));
		if (shared.length > 0) {
			overlaps.push({
				taskId: task.id,
				title: task.title,
				ownerSessionId: task.ownerSessionId,
				status: task.status,
				files: shared
			});
		}
	}
	return overlaps;
}

/**
 * Node built-in `node:sqlite` (DatabaseSync) backend. Zero native npm dependencies.
 */
class SqliteConcordStore {
	constructor(DatabaseSync, dbPath) {
		mkdirSync(dirname(dbPath), { recursive: true });
		this.dbPath = dbPath;
		this.backend = "node:sqlite";
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS agents (
				session_id TEXT PRIMARY KEY,
				alias TEXT,
				role TEXT,
				workspace_path TEXT,
				status TEXT NOT NULL DEFAULT 'active',
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS tasks (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				description TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'open',
				owner_session_id TEXT,
				branch TEXT,
				files_json TEXT NOT NULL DEFAULT '[]',
				version INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS task_updates (
				id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				author_session_id TEXT NOT NULL,
				kind TEXT NOT NULL DEFAULT 'progress',
				body TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				from_session_id TEXT NOT NULL,
				to_session_id TEXT NOT NULL,
				task_id TEXT,
				delivery TEXT NOT NULL DEFAULT 'steer',
				body TEXT NOT NULL,
				delivered INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_task_updates_task ON task_updates(task_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_session_id, created_at);
		`);
	}

	close() {
		try {
			this.db.close();
		} catch {}
	}

	registerAgent({ sessionId, alias, role, workspacePath, status = "active" }) {
		const ts = nowIso();
		const existing = this.db.prepare("SELECT * FROM agents WHERE session_id = ?").get(sessionId);
		const nextAlias = alias !== undefined ? alias : (existing?.alias ?? null);
		const nextRole = role !== undefined ? role : (existing?.role ?? null);
		const nextWorkspace = workspacePath !== undefined ? workspacePath : (existing?.workspace_path ?? null);
		this.db
			.prepare(
				`INSERT INTO agents (session_id, alias, role, workspace_path, status, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(session_id) DO UPDATE SET
				   alias = excluded.alias,
				   role = excluded.role,
				   workspace_path = excluded.workspace_path,
				   status = excluded.status,
				   updated_at = excluded.updated_at`
			)
			.run(sessionId, nextAlias, nextRole, nextWorkspace, status, ts);
		return {
			sessionId,
			alias: nextAlias,
			role: nextRole,
			workspacePath: nextWorkspace,
			status,
			updatedAt: ts
		};
	}

	listAgents() {
		return this.db
			.prepare("SELECT * FROM agents ORDER BY updated_at DESC")
			.all()
			.map((row) => ({
				sessionId: row.session_id,
				alias: row.alias,
				role: row.role,
				workspacePath: row.workspace_path,
				status: row.status,
				updatedAt: row.updated_at
			}));
	}

	#mapTask(row) {
		if (!row) return null;
		let files = [];
		try {
			files = JSON.parse(row.files_json || "[]");
		} catch {}
		return {
			id: row.id,
			title: row.title,
			description: row.description,
			status: row.status,
			ownerSessionId: row.owner_session_id,
			branch: row.branch,
			files,
			version: row.version,
			createdAt: row.created_at,
			updatedAt: row.updated_at
		};
	}

	listTasks(limit = 50) {
		return this.db
			.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?")
			.all(limit)
			.map((r) => this.#mapTask(r));
	}

	getTask(taskId) {
		return this.#mapTask(this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId));
	}

	listTaskUpdates(taskId, limit = 10) {
		return this.db
			.prepare("SELECT * FROM task_updates WHERE task_id = ? ORDER BY created_at DESC LIMIT ?")
			.all(taskId, limit)
			.map((r) => ({
				id: r.id,
				taskId: r.task_id,
				authorSessionId: r.author_session_id,
				kind: r.kind,
				body: r.body,
				createdAt: r.created_at
			}));
	}

	upsertTask(input) {
		const ts = nowIso();
		const id = input.taskId || `T-${randomUUID().slice(0, 8)}`;
		const existing = this.getTask(id);

		if (existing) {
			if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
				const err = new Error(
					`VERSION_CONFLICT: task ${id} is at version ${existing.version}, expected ${input.expectedVersion}`
				);
				err.code = "VERSION_CONFLICT";
				throw err;
			}
			const nextTitle = input.title !== undefined ? input.title : existing.title;
			const nextDesc = input.description !== undefined ? input.description : existing.description;
			const nextStatus = input.status !== undefined ? input.status : existing.status;
			const nextOwner = input.ownerSessionId !== undefined ? input.ownerSessionId : existing.ownerSessionId;
			const nextBranch = input.branch !== undefined ? input.branch : existing.branch;
			const nextFiles = input.files !== undefined ? normalizeFileList(input.files) : existing.files;
			const nextVersion = existing.version + 1;

			const res = this.db
				.prepare(
					`UPDATE tasks
					 SET title = ?, description = ?, status = ?, owner_session_id = ?, branch = ?,
					     files_json = ?, version = ?, updated_at = ?
					 WHERE id = ? AND version = ?`
				)
				.run(
					nextTitle,
					nextDesc,
					nextStatus,
					nextOwner ?? null,
					nextBranch ?? null,
					JSON.stringify(nextFiles),
					nextVersion,
					ts,
					id,
					existing.version
				);
			if (res.changes === 0) {
				const err = new Error(`VERSION_CONFLICT: concurrent update detected on task ${id}`);
				err.code = "VERSION_CONFLICT";
				throw err;
			}
		} else {
			const files = normalizeFileList(input.files);
			this.db
				.prepare(
					`INSERT INTO tasks (id, title, description, status, owner_session_id, branch, files_json, version, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
				)
				.run(
					id,
					input.title || "Untitled task",
					input.description || "",
					input.status || "open",
					input.ownerSessionId ?? null,
					input.branch ?? null,
					JSON.stringify(files),
					ts,
					ts
				);
		}

		if (input.updateBody) {
			this.db
				.prepare(
					`INSERT INTO task_updates (id, task_id, author_session_id, kind, body, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)`
				)
				.run(
					`U-${randomUUID().slice(0, 8)}`,
					id,
					input.authorSessionId || input.ownerSessionId || "unknown",
					input.updateKind || "progress",
					input.updateBody,
					ts
				);
		}

		const task = this.getTask(id);
		const allTasks = this.listTasks(200);
		const fileOverlaps = computeOverlaps(allTasks, task.files, task.id, task.ownerSessionId);
		return { task, created: !existing, fileOverlaps };
	}

	checkOverlaps(files, excludeSessionId) {
		const normalized = normalizeFileList(files);
		const allTasks = this.listTasks(200);
		return computeOverlaps(allTasks, normalized, null, excludeSessionId);
	}

	recordMessage({ fromSessionId, toSessionId, taskId = null, delivery = "steer", body, delivered = false }) {
		const id = `M-${randomUUID().slice(0, 8)}`;
		const ts = nowIso();
		this.db
			.prepare(
				`INSERT INTO messages (id, from_session_id, to_session_id, task_id, delivery, body, delivered, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(id, fromSessionId, toSessionId, taskId, delivery, body, delivered ? 1 : 0, ts);
		return {
			id,
			fromSessionId,
			toSessionId,
			taskId,
			delivery,
			body,
			delivered: Boolean(delivered),
			createdAt: ts
		};
	}

	markMessageDelivered(messageId) {
		this.db.prepare("UPDATE messages SET delivered = 1 WHERE id = ?").run(messageId);
	}

	listMessagesFor(sessionId, limit = 20) {
		return this.db
			.prepare(
				`SELECT * FROM messages
				 WHERE to_session_id = ? OR from_session_id = ?
				 ORDER BY created_at DESC LIMIT ?`
			)
			.all(sessionId, sessionId, limit)
			.map((r) => ({
				id: r.id,
				fromSessionId: r.from_session_id,
				toSessionId: r.to_session_id,
				taskId: r.task_id,
				delivery: r.delivery,
				body: r.body,
				delivered: Boolean(r.delivered),
				createdAt: r.created_at
			}));
	}
}

/**
 * Fallback JSON-file store used only when `node:sqlite` is unavailable (Node < 22.5).
 */
class JsonFallbackConcordStore {
	constructor(dbPath) {
		this.dbPath = `${dbPath}.json`;
		this.backend = "json-fallback";
		mkdirSync(dirname(this.dbPath), { recursive: true });
		if (!existsSync(this.dbPath)) {
			this.#save({ agents: {}, tasks: {}, taskUpdates: [], messages: [] });
		}
	}

	close() {}

	#load() {
		try {
			return JSON.parse(readFileSync(this.dbPath, "utf8"));
		} catch {
			return { agents: {}, tasks: {}, taskUpdates: [], messages: [] };
		}
	}

	#save(state) {
		writeFileSync(this.dbPath, JSON.stringify(state, null, 2), "utf8");
	}

	registerAgent({ sessionId, alias, role, workspacePath, status = "active" }) {
		const state = this.#load();
		const existing = state.agents[sessionId] || {};
		const record = {
			sessionId,
			alias: alias !== undefined ? alias : (existing.alias ?? null),
			role: role !== undefined ? role : (existing.role ?? null),
			workspacePath: workspacePath !== undefined ? workspacePath : (existing.workspacePath ?? null),
			status,
			updatedAt: nowIso()
		};
		state.agents[sessionId] = record;
		this.#save(state);
		return record;
	}

	listAgents() {
		const state = this.#load();
		return Object.values(state.agents).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	}

	listTasks(limit = 50) {
		const state = this.#load();
		return Object.values(state.tasks)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.slice(0, limit);
	}

	getTask(taskId) {
		const state = this.#load();
		return state.tasks[taskId] || null;
	}

	listTaskUpdates(taskId, limit = 10) {
		const state = this.#load();
		return state.taskUpdates
			.filter((u) => u.taskId === taskId)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.slice(0, limit);
	}

	upsertTask(input) {
		const state = this.#load();
		const ts = nowIso();
		const id = input.taskId || `T-${randomUUID().slice(0, 8)}`;
		const existing = state.tasks[id];

		if (existing) {
			if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
				const err = new Error(
					`VERSION_CONFLICT: task ${id} is at version ${existing.version}, expected ${input.expectedVersion}`
				);
				err.code = "VERSION_CONFLICT";
				throw err;
			}
			state.tasks[id] = {
				...existing,
				title: input.title !== undefined ? input.title : existing.title,
				description: input.description !== undefined ? input.description : existing.description,
				status: input.status !== undefined ? input.status : existing.status,
				ownerSessionId: input.ownerSessionId !== undefined ? input.ownerSessionId : existing.ownerSessionId,
				branch: input.branch !== undefined ? input.branch : existing.branch,
				files: input.files !== undefined ? normalizeFileList(input.files) : existing.files,
				version: existing.version + 1,
				updatedAt: ts
			};
		} else {
			state.tasks[id] = {
				id,
				title: input.title || "Untitled task",
				description: input.description || "",
				status: input.status || "open",
				ownerSessionId: input.ownerSessionId ?? null,
				branch: input.branch ?? null,
				files: normalizeFileList(input.files),
				version: 1,
				createdAt: ts,
				updatedAt: ts
			};
		}

		if (input.updateBody) {
			state.taskUpdates.push({
				id: `U-${randomUUID().slice(0, 8)}`,
				taskId: id,
				authorSessionId: input.authorSessionId || input.ownerSessionId || "unknown",
				kind: input.updateKind || "progress",
				body: input.updateBody,
				createdAt: ts
			});
		}

		this.#save(state);
		const task = state.tasks[id];
		const fileOverlaps = computeOverlaps(Object.values(state.tasks), task.files, task.id, task.ownerSessionId);
		return { task, created: !existing, fileOverlaps };
	}

	checkOverlaps(files, excludeSessionId) {
		const state = this.#load();
		return computeOverlaps(Object.values(state.tasks), normalizeFileList(files), null, excludeSessionId);
	}

	recordMessage({ fromSessionId, toSessionId, taskId = null, delivery = "steer", body, delivered = false }) {
		const state = this.#load();
		const msg = {
			id: `M-${randomUUID().slice(0, 8)}`,
			fromSessionId,
			toSessionId,
			taskId,
			delivery,
			body,
			delivered: Boolean(delivered),
			createdAt: nowIso()
		};
		state.messages.push(msg);
		this.#save(state);
		return msg;
	}

	markMessageDelivered(messageId) {
		const state = this.#load();
		const msg = state.messages.find((m) => m.id === messageId);
		if (msg) {
			msg.delivered = true;
			this.#save(state);
		}
	}

	listMessagesFor(sessionId, limit = 20) {
		const state = this.#load();
		return state.messages
			.filter((m) => m.toSessionId === sessionId || m.fromSessionId === sessionId)
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.slice(0, limit);
	}
}

/**
 * Open a shared Concord store at `dbPath`, preferring Node's built-in `node:sqlite`.
 */
export async function openConcordStore(dbPath) {
	const sqlite = await tryLoadNodeSqlite();
	if (sqlite?.DatabaseSync) {
		return new SqliteConcordStore(sqlite.DatabaseSync, dbPath);
	}
	return new JsonFallbackConcordStore(dbPath);
}
