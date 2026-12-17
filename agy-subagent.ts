#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	DEFAULT_AGY_MODEL,
	VALID_EFFORTS,
	VALID_MODES,
	effectiveRunState,
	formatDeniedActions,
	getRunsDir,
	hasPendingInbox,
	inboxDir,
	isProcessAlive,
	isValidRunName,
	launchWorker,
	listRuns,
	readLastResult,
	readMetadata,
	readTranscriptTail,
	removeRunDir,
	runDisplayName,
	signalWorker,
	updateMetadata,
	waitForWorkerExit,
	writeMetadata,
	type InboxMessage,
	type RunMetadata,
} from "./shared.ts";

function fail(message: string): never {
	throw new Error(message);
}

function usage(): never {
	fail(`Usage:
  agy-subagent spawn [--name <name>] [--model <model>] [--mode <auto|accept-edits|plan>]
    [--effort <none|low|medium|high|xhigh|max>] [--cwd <dir>] [--add-dir <dir>]...
    [--agent <name>] [--sandbox] [--require-permissions] [--json-schema <json|path>]
    [--turn-timeout <duration>] (--prompt <text> | --file <path>)...
  agy-subagent status <handle>
  agy-subagent rename <handle> <name>
  agy-subagent send <handle> [--follow-up] <message>
  agy-subagent wait <handle> [--timeout <seconds>]
  agy-subagent log <handle> [--lines <count>]
  agy-subagent stop <handle>
  agy-subagent list`);
}

function valueAfter(args: string[], index: number, option: string): string {
	const value = args[index + 1];
	if (!value || value.startsWith("--")) fail(`${option} requires a value`);
	return value;
}

function normalizeRunName(value: string): string {
	const name = value.trim();
	if (!isValidRunName(name)) fail("Subagent name must be a single line of 1 to 64 characters");
	return name;
}

function runDirForHandle(handle: string): string {
	if (!/^[a-z0-9]+$/.test(handle)) fail(`Invalid subagent handle: ${handle}`);
	return join(getRunsDir(), handle);
}

function getRun(handle: string): RunMetadata {
	const metadata = readMetadata(runDirForHandle(handle));
	if (!metadata) fail(`Unknown agy subagent: ${handle}`);
	return metadata;
}

function generateHandle(): string {
	mkdirSync(getRunsDir(), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 100; attempt++) {
		const handle = randomBytes(3).toString("hex");
		if (!existsSync(runDirForHandle(handle))) return handle;
	}
	fail("Could not allocate a unique subagent handle");
}

function enqueueMessage(runDir: string, payload: InboxMessage, prefix?: string): void {
	const queueDir = inboxDir(runDir);
	mkdirSync(queueDir, { recursive: true, mode: 0o700 });
	const id = prefix ?? `${String(Date.now()).padStart(15, "0")}-${randomBytes(4).toString("hex")}`;
	const target = join(queueDir, `${id}.json`);
	const temporary = `${target}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

function buildInitialPrompt(files: string[], prompts: string[]): string {
	const sections: string[] = [];
	if (files.length > 0) {
		sections.push(`Reference files (read these before answering):\n${files.map((f) => `- ${f}`).join("\n")}`);
	}
	if (prompts.length > 0) {
		sections.push(`Task:\n${prompts.join("\n\n")}`);
	}
	return sections.join("\n\n");
}

function spawnSubagent(args: string[]): void {
	if (process.env.PI_AGY_SUBAGENT_RUN_DIR) fail("Nested agy subagents are disabled");

	let name: string | undefined;
	let model = process.env.PI_AGY_MODEL || DEFAULT_AGY_MODEL;
	let mode: string | undefined;
	let effort: string | undefined;
	let cwd = process.cwd();
	let sandbox = false;
	let skipPermissions = true;
	let agent: string | undefined;
	let jsonSchema: string | undefined;
	let turnTimeout: string | undefined;
	const addDirs: string[] = [];
	const prompts: string[] = [];
	const files: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		switch (arg) {
			case "--name":
				name = normalizeRunName(valueAfter(args, i, arg));
				i++;
				break;
			case "--model":
				model = valueAfter(args, i, arg);
				i++;
				break;
			case "--mode":
				mode = valueAfter(args, i, arg);
				i++;
				break;
			case "--effort":
				effort = valueAfter(args, i, arg);
				i++;
				break;
			case "--cwd":
				cwd = resolve(valueAfter(args, i, arg));
				i++;
				break;
			case "--add-dir": {
				const dir = resolve(valueAfter(args, i, arg));
				if (!existsSync(dir)) fail(`Additional directory not found: ${dir}`);
				addDirs.push(dir);
				i++;
				break;
			}
			case "--agent":
				agent = valueAfter(args, i, arg);
				i++;
				break;
			case "--sandbox":
				sandbox = true;
				break;
			case "--require-permissions":
				skipPermissions = false;
				break;
			case "--json-schema": {
				const raw = valueAfter(args, i, arg);
				const resolvedPath = resolve(raw);
				jsonSchema = existsSync(resolvedPath) ? resolvedPath : raw;
				i++;
				break;
			}
			case "--turn-timeout":
				turnTimeout = valueAfter(args, i, arg);
				i++;
				break;
			case "--prompt":
				prompts.push(valueAfter(args, i, arg));
				i++;
				break;
			case "--file": {
				const file = resolve(valueAfter(args, i, arg));
				if (!existsSync(file)) fail(`File not found: ${file}`);
				files.push(file);
				i++;
				break;
			}
			default:
				fail(`Unknown spawn argument: ${arg}`);
		}
	}

	if (mode !== undefined && !VALID_MODES.has(mode)) {
		fail(`Invalid --mode: ${mode} (expected one of: ${[...VALID_MODES].join(", ")})`);
	}
	if (effort !== undefined && !VALID_EFFORTS.has(effort)) {
		fail(`Invalid --effort: ${effort} (expected one of: ${[...VALID_EFFORTS].join(", ")})`);
	}
	if (prompts.length === 0 && files.length === 0) fail("spawn requires at least one --prompt or --file");
	if (!existsSync(cwd)) fail(`Working directory not found: ${cwd}`);

	const handle = generateHandle();
	const runDir = runDirForHandle(handle);
	mkdirSync(inboxDir(runDir), { recursive: true, mode: 0o700 });

	const now = new Date().toISOString();
	const metadata: RunMetadata = {
		version: 1,
		handle,
		name,
		parentSessionId: process.env.PI_SESSION_ID || undefined,
		parentSessionFile: process.env.PI_SESSION_FILE || undefined,
		runDir,
		cwd,
		model,
		mode,
		effort,
		sandbox: sandbox || undefined,
		skipPermissions,
		addDirs: addDirs.length > 0 ? addDirs : undefined,
		agent,
		jsonSchema,
		turnTimeout,
		state: "starting",
		hasStarted: false,
		numTurns: 0,
		createdAt: now,
		updatedAt: now,
	};
	writeMetadata(metadata);

	const initialPrompt = buildInitialPrompt(files, prompts);
	enqueueMessage(runDir, { message: initialPrompt, delivery: "followUp" }, "000000000000000-init");

	try {
		launchWorker(metadata);
	} catch (error) {
		removeRunDir(runDir);
		throw error;
	}

	const modeSummary = [
		model,
		mode ? `mode=${mode}` : undefined,
		effort ? `effort=${effort}` : undefined,
		skipPermissions ? "auto-approve" : "require-permissions",
		sandbox ? "sandbox" : undefined,
	]
		.filter(Boolean)
		.join(", ");

	process.stdout.write(
		`Spawned ${runDisplayName(metadata)}\nHandle: ${handle}\nConfig: ${modeSummary}\nState: busy\n`,
	);
}

function statusSubagent(args: string[]): void {
	if (args.length !== 1) usage();
	const metadata = getRun(args[0]);
	const state = effectiveRunState(metadata);
	const details: string[] = [metadata.model];
	if (metadata.mode) details.push(`mode=${metadata.mode}`);
	if (metadata.effort) details.push(`effort=${metadata.effort}`);
	details.push(`turns=${metadata.numTurns}`);
	if (metadata.activity && state === "busy") details.push(`activity=${metadata.activity}`);

	const lines = [`${runDisplayName(metadata)}: ${state} (${details.join(", ")})`];
	if (metadata.conversationId) {
		lines.push(`Conversation: ${metadata.conversationId}`);
		lines.push(`Attach: agy -r ${metadata.conversationId}`);
	}
	if (metadata.error) lines.push(`Error: ${metadata.error}`);
	if (metadata.lastDeniedActions && metadata.lastDeniedActions.length > 0) {
		lines.push(`Denied actions: ${formatDeniedActions(metadata.lastDeniedActions)}`);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

function renameSubagent(args: string[]): void {
	if (args.length !== 2) usage();
	const metadata = getRun(args[0]);
	const name = normalizeRunName(args[1]);
	const updated = updateMetadata(metadata.runDir, { name });
	if (!updated) fail(`Could not rename agy subagent: ${metadata.handle}`);
	process.stdout.write(`Renamed ${runDisplayName(updated)}\n`);
}

function sendSubagent(args: string[]): void {
	const handle = args.shift();
	if (!handle) usage();
	let followUp = false;
	const messageParts: string[] = [];
	for (const arg of args) {
		if (arg === "--follow-up") followUp = true;
		else if (arg.startsWith("--")) fail(`Unknown send argument: ${arg}`);
		else messageParts.push(arg);
	}
	const message = messageParts.join(" ").trim();
	if (!message) fail("send requires a message");

	const metadata = getRun(handle);
	if (!isProcessAlive(metadata.workerPid)) fail(`${handle} is not running`);

	const state = effectiveRunState(metadata);
	enqueueMessage(metadata.runDir, { message, delivery: followUp ? "followUp" : "auto" });

	const verb =
		followUp && state === "busy" ? "Queued follow-up for" : state === "busy" ? "Steered" : "Prompted";
	process.stdout.write(`${verb} ${runDisplayName(metadata)}\n`);
}

function parseTimeout(args: string[]): number {
	if (args.length === 0) return 1800;
	if (args.length !== 2 || args[0] !== "--timeout") usage();
	const timeout = Number(args[1]);
	if (!Number.isInteger(timeout) || timeout <= 0) fail("--timeout must be a positive integer");
	return timeout;
}

async function waitSubagent(args: string[]): Promise<void> {
	const handle = args.shift();
	if (!handle) usage();
	const timeoutSeconds = parseTimeout(args);
	const deadline = Date.now() + timeoutSeconds * 1000;

	while (Date.now() < deadline) {
		const metadata = getRun(handle);
		const pending = hasPendingInbox(metadata.runDir);
		const state = effectiveRunState(metadata);
		if (state === "error" && !pending) {
			const last = readLastResult(metadata.runDir);
			const detail = metadata.error || last?.error || `${handle} failed`;
			fail(detail);
		}
		if (state === "exited") fail(`${handle} exited before finishing`);
		if (metadata.hasStarted && state === "idle" && !pending) {
			const last = readLastResult(metadata.runDir);
			if (!last) fail(`${handle} finished without a recorded result`);
			const metaParts: string[] = [metadata.model];
			if (typeof last.numTurns === "number") metaParts.push(`turns=${last.numTurns}`);
			if (typeof last.durationSeconds === "number") metaParts.push(`${last.durationSeconds.toFixed(1)}s`);
			if (last.conversationId) metaParts.push(`conversation=${last.conversationId}`);

			const header = `${handle} finished (${metaParts.join(", ")})`;
			const warning =
				last.deniedActions && last.deniedActions.length > 0
					? `\nWarning: denied_actions detected: ${formatDeniedActions(last.deniedActions)}`
					: "";
			const body =
				last.structuredOutput !== undefined && last.structuredOutput !== null
					? JSON.stringify(last.structuredOutput, null, 2)
					: last.response.trim() || "(no response text)";

			process.stdout.write(`${header}${warning}\n\n${body}\n`);
			return;
		}
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 400));
	}
	fail(`Timed out after ${timeoutSeconds}s waiting for ${handle}`);
}

function logSubagent(args: string[]): void {
	const handle = args.shift();
	if (!handle) usage();
	let lines = 80;
	if (args.length === 2 && args[0] === "--lines") {
		lines = Number(args[1]);
		if (!Number.isInteger(lines) || lines <= 0) fail("--lines must be a positive integer");
	} else if (args.length !== 0) {
		usage();
	}
	const metadata = getRun(handle);
	const tail = readTranscriptTail(metadata.runDir, lines);
	if (tail.length === 0) {
		process.stdout.write("(no transcript output yet)\n");
		return;
	}
	process.stdout.write(`${tail.join("\n")}\n`);
}

async function stopSubagent(args: string[]): Promise<void> {
	if (args.length !== 1) usage();
	const metadata = getRun(args[0]);
	const wasRunning = isProcessAlive(metadata.workerPid);
	if (wasRunning) {
		signalWorker(metadata.workerPid, "SIGTERM");
		await waitForWorkerExit(metadata.runDir);
	}
	removeRunDir(metadata.runDir);
	process.stdout.write(`Stopped ${runDisplayName(metadata)}\n`);
}

function listSubagents(args: string[]): void {
	if (args.length !== 0) usage();
	const runs = listRuns(process.env.PI_SESSION_ID || undefined);
	if (runs.length === 0) {
		process.stdout.write("No agy subagents\n");
		return;
	}
	for (const metadata of runs) {
		const state = effectiveRunState(metadata);
		const stateCol =
			state === "busy" && metadata.activity ? `busy(${metadata.activity})` : state;
		const extras = [
			metadata.model,
			metadata.mode ? `mode=${metadata.mode}` : undefined,
			`turns=${metadata.numTurns}`,
		]
			.filter(Boolean)
			.join("  ");
		process.stdout.write(`${runDisplayName(metadata)}  ${stateCol.padEnd(20)}  ${extras}\n`);
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const command = args.shift();
	switch (command) {
		case "spawn":
			spawnSubagent(args);
			break;
		case "status":
			statusSubagent(args);
			break;
		case "rename":
			renameSubagent(args);
			break;
		case "send":
			sendSubagent(args);
			break;
		case "wait":
			await waitSubagent(args);
			break;
		case "log":
			logSubagent(args);
			break;
		case "stop":
			await stopSubagent(args);
			break;
		case "list":
			listSubagents(args);
			break;
		default:
			usage();
	}
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
