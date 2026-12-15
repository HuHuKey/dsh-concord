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
	return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.startsWith(`${prefix}\\`));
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
 *    parallel worktree agents (e.g. spawned by dsh-assign) share one coordination store.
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
