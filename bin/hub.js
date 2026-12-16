#!/usr/bin/env node
/**
 * Standalone headless Concord Hub server for multi-machine DSH collaboration.
 *
 * Usage:
 *   DSH_CONCORD_SERVER_TOKEN="your-secret" dsh-concord-hub --host 0.0.0.0 --port 8787
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { startConcordHubServer } from "../lib/hub-server.js";

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--host" && argv[i + 1]) {
			out.host = argv[++i];
		} else if (arg === "--port" && argv[i + 1]) {
			out.port = Number.parseInt(argv[++i], 10);
		} else if (arg === "--data-dir" && argv[i + 1]) {
			out.dataDir = argv[++i];
		} else if (arg === "--token" && argv[i + 1]) {
			out.authToken = argv[++i];
		} else if (arg === "--allow-no-auth-loopback") {
			out.allowUnauthenticatedLoopback = true;
		} else if (arg === "--help" || arg === "-h") {
			out.help = true;
		}
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
	console.log(`dsh-concord-hub — standalone Concord Hub for remote DSH plugins

Options:
  --host <addr>               Bind address (default: $DSH_CONCORD_HOST or 127.0.0.1)
  --port <num>                Listen port (default: $DSH_CONCORD_PORT or 8787)
  --data-dir <path>           SQLite data directory (default: ~/.dsh-concord/hub)
  --token <secret>            Bearer auth token (recommended: $DSH_CONCORD_SERVER_TOKEN)
  --allow-no-auth-loopback    Allow unauthenticated access on localhost only
`);
	process.exit(0);
}

const host = args.host || process.env.DSH_CONCORD_HOST || "127.0.0.1";
const port = Number.isInteger(args.port)
	? args.port
	: Number.parseInt(process.env.DSH_CONCORD_PORT || "8787", 10);
const dataDir = args.dataDir || process.env.DSH_CONCORD_DATA_DIR || join(homedir(), ".dsh-concord", "hub");
const authToken = args.authToken || process.env.DSH_CONCORD_SERVER_TOKEN || null;

const hub = await startConcordHubServer({
	host,
	port,
	dataDir,
	authToken,
	allowUnauthenticatedLoopback: args.allowUnauthenticatedLoopback === true
});

console.log(`[dsh-concord-hub] listening on ${hub.baseUrl} (dataDir: ${dataDir})`);

const shutdown = async () => {
	console.log("[dsh-concord-hub] shutting down...");
	await hub.close();
	process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
