import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Resolve a path to its canonical realpath when it exists, or absolute path otherwise.
 */
export function canonicalDir(dir) {
	const abs = resolve(dir);
	try {
		return existsSync(abs) ? realpathSync(abs) : abs;
	} catch {
		return abs;
	}
}

/**
 * Return true if `dir` is inside a DSH profile directory (~/.dsh/profiles or $DSH_HOME/profiles).
 * Profile directories must never be treated as a project repository root.
 */
export function isProfileDir(dir, home = homedir(), env = process.env) {
	if (!dir) return true;
	const normalized = canonicalDir(dir);
	const prefixes = [canonicalDir(join(home, ".dsh", "profiles"))];
	const dshHome = typeof env?.DSH_HOME === "string" ? env.DSH_HOME.trim() : "";
	if (dshHome) {
		const expanded =
			dshHome === "~"
				? resolve(home)
				: dshHome.startsWith("~/") || dshHome.startsWith("~\\")
					? resolve(home, dshHome.slice(2))
					: resolve(dshHome);
		prefixes.push(canonicalDir(join(expanded, "profiles")));
	}
	return prefixes.some(
		(prefix) =>
			normalized === prefix ||
			normalized.startsWith(`${prefix}/`) ||
			normalized.startsWith(`${prefix}\\`)
	);
}

/**
 * Given a git checkout root whose `.git` entry is a linked-worktree file,
 * follow `gitdir` -> `commondir` back to the primary repository root.
 */
export function linkedWorktreePrimaryRoot(checkoutRoot) {
	const gitEntry = join(checkoutRoot, ".git");
	try {
		if (!existsSync(gitEntry) || !statSync(gitEntry).isFile()) return null;
		const pointer = /^gitdir:\s*(.+)$/im.exec(readFileSync(gitEntry, "utf8").trim());
		const gitDirValue = pointer?.[1]?.trim();
		if (!gitDirValue) return null;
		const gitDir = resolve(checkoutRoot, gitDirValue);
		const commonDirFile = join(gitDir, "commondir");
		if (!existsSync(commonDirFile)) return null;
		const commonDirValue = readFileSync(commonDirFile, "utf8").trim();
		if (!commonDirValue) return null;
		const commonDir = resolve(gitDir, commonDirValue);
		if (basename(commonDir) === ".git") {
			return canonicalDir(dirname(commonDir));
		}
	} catch {
		// Ignore malformed worktree metadata.
	}
	return null;
}

/**
 * Resolve the shared primary repository root for `startDir`:
 * 1. Walk up from `startDir` until a `.git` directory or linked-worktree `.git` file is found.
 * 2. If it is a linked git worktree, follow `commondir` to the primary repo root so all
 *    parallel worktree agents share one coordination store.
 * 3. If not inside a git repo, fall back to `canonicalDir(startDir)`.
 */
export function resolvePrimaryRepoRoot(startDir, home = homedir(), env = process.env) {
	if (!startDir || isProfileDir(startDir, home, env)) return null;
	const normalizedHome = canonicalDir(home);
	let dir = canonicalDir(startDir);
	const fallback = dir;

	for (;;) {
		if (isProfileDir(dir, home, env) || dir === normalizedHome) break;
		const gitPath = join(dir, ".git");
		if (existsSync(gitPath)) {
			const primary = linkedWorktreePrimaryRoot(dir);
			if (primary && !isProfileDir(primary, home, env)) {
				return primary;
			}
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir || parent === normalizedHome) break;
		dir = parent;
	}

	return fallback;
}

/**
 * Normalize a Git remote URL (SSH, HTTPS, or ssh://) into a canonical host/owner/repo key
 * so clones of the same repository on different machines share one remote Concord board.
 */
export function normalizeGitRemoteUrl(rawUrl) {
	if (typeof rawUrl !== "string") return null;
	const trimmed = rawUrl.trim();
	if (!trimmed) return null;

	// SCP-like syntax: git@github.com:owner/repo.git
	const scpMatch = /^(?:[^@\s]+@)?([a-zA-Z0-9.-]+):(.+)$/.exec(trimmed);
	if (scpMatch && !trimmed.includes("://")) {
		const host = scpMatch[1].toLowerCase();
		const path = scpMatch[2]
			.replace(/^\/+/, "")
			.replace(/\.git$/i, "")
			.replace(/\/+$/, "")
			.toLowerCase();
		return path ? `${host}/${path}` : null;
	}

	try {
		const parsed = new URL(trimmed);
		const host = parsed.hostname.toLowerCase();
		const path = parsed.pathname
			.replace(/^\/+/, "")
			.replace(/\.git$/i, "")
			.replace(/\/+$/, "")
			.toLowerCase();
		return host && path ? `${host}/${path}` : null;
	} catch {
		return null;
	}
}

/**
 * Read `[remote "origin"]` URL directly from `<repoRoot>/.git/config` without spawning git.
 */
export function readOriginRemoteUrl(repoRoot) {
	if (!repoRoot) return null;
	const configPath = join(repoRoot, ".git", "config");
	try {
		if (!existsSync(configPath) || !statSync(configPath).isFile()) return null;
		const lines = readFileSync(configPath, "utf8").split(/\r?\n/);
		let inOrigin = false;
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#") || line.startsWith(";")) continue;
			if (line.startsWith("[")) {
				inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
				continue;
			}
			if (inOrigin) {
				const m = /^url\s*=\s*(.+)$/i.exec(line);
				if (m && m[1]?.trim()) {
					return m[1].trim();
				}
			}
		}
	} catch {
		// Ignore unreadable git config.
	}
	return null;
}

/**
 * Derive a stable cross-machine workspace key for remote mode:
 * 1. Explicit `workspaceId` if provided.
 * 2. Canonicalized Git `origin` remote (e.g. `github.com/owner/repo`).
 * 3. Deterministic fallback `local/<basename>-<short-hash>` for repos without an origin remote.
 */
export function resolveWorkspaceKey(repoRoot, explicitWorkspaceId) {
	if (typeof explicitWorkspaceId === "string" && explicitWorkspaceId.trim() !== "") {
		return explicitWorkspaceId.trim();
	}
	const origin = readOriginRemoteUrl(repoRoot);
	const normalizedOrigin = normalizeGitRemoteUrl(origin);
	if (normalizedOrigin) return normalizedOrigin;

	const dirName = basename(repoRoot || "workspace")
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
		.slice(0, 40);
	const hash = createHash("sha256")
		.update(canonicalDir(repoRoot || "workspace"))
		.digest("hex")
		.slice(0, 8);
	return `local/${dirName || "repo"}-${hash}`;
}
