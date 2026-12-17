import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type RunState = "starting" | "busy" | "idle" | "exited" | "error";

export interface UsageStats {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
}

export interface DeniedAction {
	action?: string;
	display_name?: string;
	[key: string]: unknown;
}

export interface LastResult {
	conversationId?: string;
	status: string;
	response: string;
	structuredOutput?: unknown;
	deniedActions?: DeniedAction[];
	error?: string;
	durationSeconds?: number;
	numTurns?: number;
	usage?: UsageStats;
	exitCode?: number | null;
	finishedAt: string;
}

export interface RunMetadata {
	version: 1;
	handle: string;
	name?: string;
	parentSessionId?: string;
	parentSessionFile?: string;
	conversationId?: string;
	workerPid?: number;
	runDir: string;
	cwd: string;
	model: string;
	mode?: string;
	effort?: string;
	sandbox?: boolean;
	skipPermissions: boolean;
	addDirs?: string[];
	agent?: string;
	jsonSchema?: string;
	turnTimeout?: string;
	/** Set by parent when stopping worker on quit/session switch or interactive attach. */
	suspended?: boolean;
	state: RunState;
	activity?: string;
	hasStarted: boolean;
	numTurns: number;
	usage?: UsageStats;
	durationSeconds?: number;
	lastDeniedActions?: DeniedAction[];
	createdAt: string;
	updatedAt: string;
	error?: string;
}

export interface InboxMessage {
	message: string;
	delivery: "auto" | "followUp";
}

export const DEFAULT_AGY_MODEL = "gemini-4-neon-low";
export const VALID_MODES = new Set(["auto", "accept-edits", "plan"]);
export const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

const packageDir = dirname(fileURLToPath(import.meta.url));

export function getAgyBin(): string {
	return process.env.PI_AGY_BIN || "agy";
}

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function getRunsDir(): string {
	return join(getAgentDir(), "agy-subagents");
}

export function metadataPath(runDir: string): string {
	return join(runDir, "metadata.json");
}

export function inboxDir(runDir: string): string {
	return join(runDir, "inbox");
}

export function eventsPath(runDir: string): string {
	return join(runDir, "events.jsonl");
}

export function transcriptPath(runDir: string): string {
	return join(runDir, "transcript.log");
}

export function lastResultPath(runDir: string): string {
	return join(runDir, "last-result.json");
}

export function isValidRunName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		value.trim() === value &&
		!/[\u0000-\u001f\u007f]/.test(value)
	);
}

export function runDisplayName(metadata: RunMetadata): string {
	return metadata.name ? `${metadata.name} (${metadata.handle})` : metadata.handle;
}

export function isProcessAlive(pid: number | undefined): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

export function readMetadata(runDir: string): RunMetadata | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metadataPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		const metadata = value as Partial<RunMetadata>;
		if (
			metadata.version !== 1 ||
			typeof metadata.handle !== "string" ||
			(metadata.name !== undefined && !isValidRunName(metadata.name)) ||
			typeof metadata.runDir !== "string" ||
			typeof metadata.cwd !== "string" ||
			typeof metadata.model !== "string"
		) {
			return undefined;
		}
		return metadata as RunMetadata;
	} catch {
		return undefined;
	}
}

export function writeMetadata(metadata: RunMetadata): void {
	mkdirSync(dirname(metadataPath(metadata.runDir)), { recursive: true, mode: 0o700 });
	const target = metadataPath(metadata.runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function updateMetadata(runDir: string, patch: Partial<RunMetadata>): RunMetadata | undefined {
	const current = readMetadata(runDir);
	if (!current) return undefined;
	const next: RunMetadata = {
		...current,
		...patch,
		version: 1,
		handle: current.handle,
		runDir: current.runDir,
		updatedAt: new Date().toISOString(),
	};
	writeMetadata(next);
	return next;
}

export function readLastResult(runDir: string): LastResult | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(lastResultPath(runDir), "utf8"));
		if (typeof value !== "object" || value === null) return undefined;
		return value as LastResult;
	} catch {
		return undefined;
	}
}

export function writeLastResult(runDir: string, result: LastResult): void {
	const target = lastResultPath(runDir);
	const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, target);
}

export function hasPendingInbox(runDir: string): boolean {
	const dir = inboxDir(runDir);
	if (!existsSync(dir)) return false;
	return readdirSync(dir).some((entry) => entry.endsWith(".json"));
}

export function effectiveRunState(metadata: RunMetadata): RunState {
	if (
		(metadata.state === "starting" || metadata.state === "busy" || metadata.state === "idle") &&
		!isProcessAlive(metadata.workerPid)
	) {
		return "exited";
	}
	return metadata.state;
}

export function listRuns(parentSessionId?: string): RunMetadata[] {
	const root = getRunsDir();
	if (!existsSync(root)) return [];
	const runs: RunMetadata[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const metadata = readMetadata(join(root, entry.name));
		if (!metadata) continue;
		if (parentSessionId && metadata.parentSessionId !== parentSessionId) continue;
		runs.push(metadata);
	}
	return runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function removeRunDir(runDir: string): void {
	rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

export function launchWorker(metadata: RunMetadata): number {
	const workerScript = join(packageDir, "worker.ts");
	const child = spawn(process.execPath, [workerScript, metadata.runDir], {
		cwd: metadata.cwd,
		detached: true,
		stdio: "ignore",
		env: {
			...process.env,
			PI_AGY_SUBAGENT_RUN_DIR: metadata.runDir,
		},
	});
	if (!child.pid) throw new Error("Failed to launch agy subagent worker");
	child.unref();
	updateMetadata(metadata.runDir, { workerPid: child.pid });
	return child.pid;
}

export function signalWorker(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): boolean {
	if (!pid || !isProcessAlive(pid)) return false;
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

export async function waitForWorkerExit(runDir: string, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const metadata = readMetadata(runDir);
		if (!metadata || !isProcessAlive(metadata.workerPid)) return;
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
	}
	const metadata = readMetadata(runDir);
	if (metadata && isProcessAlive(metadata.workerPid)) {
		signalWorker(metadata.workerPid, "SIGKILL");
	}
}

export function buildAgyCommonArgs(metadata: RunMetadata): string[] {
	const args: string[] = ["--model", metadata.model];
	if (metadata.skipPermissions) args.push("--dangerously-skip-permissions");
	if (metadata.mode) args.push("--mode", metadata.mode);
	if (metadata.effort) args.push("--effort", metadata.effort);
	if (metadata.sandbox) args.push("--sandbox");
	if (metadata.agent) args.push("--agent", metadata.agent);
	for (const dir of metadata.addDirs ?? []) {
		args.push("--add-dir", dir);
	}
	return args;
}

export function buildAgyPrintArgs(metadata: RunMetadata, prompt: string): string[] {
	const args: string[] = [
		...buildAgyCommonArgs(metadata),
		"--output-format",
		"stream-json",
	];
	if (metadata.conversationId) {
		args.push("-r", metadata.conversationId);
	}
	if (metadata.jsonSchema) {
		args.push("--json-schema", metadata.jsonSchema);
	}
	if (metadata.turnTimeout) {
		args.push("--print-timeout", metadata.turnTimeout);
	}
	// Pass -p=<prompt> so prompts starting with '-' or special tokens are never misparsed as flags.
	args.push(`-p=${prompt}`);
	return args;
}

export function buildAgyAttachArgs(metadata: RunMetadata): string[] {
	if (!metadata.conversationId) {
		throw new Error(`${metadata.handle} has no conversation_id yet`);
	}
	return ["-r", metadata.conversationId, ...buildAgyCommonArgs(metadata)];
}

export function formatDeniedActions(actions: DeniedAction[] | undefined): string {
	if (!actions || actions.length === 0) return "";
	return actions
		.map((a) => {
			const name = typeof a.display_name === "string" ? a.display_name : typeof a.action === "string" ? a.action : JSON.stringify(a);
			return name;
		})
		.join(", ");
}

export function readTranscriptTail(runDir: string, maxLines = 120): string[] {
	try {
		const content = readFileSync(transcriptPath(runDir), "utf8");
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		if (lines.at(-1) === "") lines.pop();
		if (lines.length <= maxLines) return lines;
		return lines.slice(-maxLines);
	} catch {
		return [];
	}
}
