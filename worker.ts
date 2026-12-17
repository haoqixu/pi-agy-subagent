import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
	buildAgyPrintArgs,
	eventsPath,
	formatDeniedActions,
	getAgyBin,
	inboxDir,
	readMetadata,
	transcriptPath,
	updateMetadata,
	writeLastResult,
	type DeniedAction,
	type InboxMessage,
	type LastResult,
	type RunMetadata,
	type UsageStats,
} from "./shared.ts";

interface AgyInitEvent {
	event: "init";
	conversation_id?: string;
	init?: {
		model?: string;
		cwd?: string;
		permission_mode?: string;
	};
}

interface AgyStepUpdateEvent {
	event: "step_update";
	step_update?: {
		conversation_id?: string;
		step_index?: number;
		state?: string;
		step_type?: string;
		tool_name?: string;
		text_delta?: string;
		duration_seconds?: number;
		tool_info?: {
			name?: string;
			parameters?: Record<string, unknown>;
			output?: string;
		};
		usage?: UsageStats;
	};
}

interface AgyResultEvent {
	event: "result";
	result?: {
		conversation_id?: string;
		status?: string;
		response?: string;
		structured_output?: unknown;
		denied_actions?: DeniedAction[] | null;
		error?: string;
		duration_seconds?: number;
		num_turns?: number;
		usage?: UsageStats;
		finished_reason?: string;
	};
}

const runDir = process.argv[2] || process.env.PI_AGY_SUBAGENT_RUN_DIR;
if (!runDir) {
	process.stderr.write("worker.ts requires a runDir argument\n");
	process.exit(1);
}

let shuttingDown = false;
let activeChild: ChildProcess | undefined;
let steering = false;
let steerKillTimer: ReturnType<typeof setTimeout> | undefined;

function appendTranscript(text: string): void {
	try {
		appendFileSync(transcriptPath(runDir), text, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Run directory may have been removed by stop.
	}
}

function appendEvent(line: string): void {
	try {
		appendFileSync(eventsPath(runDir), `${line}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Run directory may have been removed by stop.
	}
}

function isInboxMessage(value: unknown): value is InboxMessage {
	if (typeof value !== "object" || value === null) return false;
	const msg = value as Record<string, unknown>;
	return typeof msg.message === "string" && (msg.delivery === "auto" || msg.delivery === "followUp");
}

interface QueuedEntry {
	file: string;
	path: string;
	payload: InboxMessage;
}

function readInboxEntries(): QueuedEntry[] {
	const dir = inboxDir(runDir);
	if (!existsSync(dir)) return [];
	const entries: QueuedEntry[] = [];
	for (const file of readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.sort()) {
		const path = join(dir, file);
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!isInboxMessage(parsed)) {
				unlinkSync(path);
				continue;
			}
			entries.push({ file, path, payload: parsed });
		} catch {
			// Skip unreadable or partially written files (atomic rename prevents partial writes).
		}
	}
	return entries;
}

function compactParams(params: Record<string, unknown> | undefined): string {
	if (!params) return "";
	const parts: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		const raw = typeof value === "string" ? value : JSON.stringify(value);
		const clipped = raw.length > 80 ? `${raw.slice(0, 77)}...` : raw;
		parts.push(`${key}=${clipped}`);
		if (parts.length >= 3) break;
	}
	return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function stopChild(child: ChildProcess | undefined): void {
	if (!child || child.exitCode !== null || child.killed) return;
	try {
		child.kill("SIGTERM");
	} catch {
		return;
	}
	if (steerKillTimer) clearTimeout(steerKillTimer);
	steerKillTimer = setTimeout(() => {
		if (child.exitCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
	}, 4000);
	steerKillTimer.unref();
}

function handleShutdownSignal(): void {
	if (shuttingDown) return;
	shuttingDown = true;
	appendTranscript(`\n[worker] received shutdown signal\n`);
	stopChild(activeChild);
}

process.on("SIGTERM", handleShutdownSignal);
process.on("SIGINT", handleShutdownSignal);

async function runTurn(metadata: RunMetadata, message: string): Promise<void> {
	const args = buildAgyPrintArgs(metadata, message);
	const timestamp = new Date().toISOString();
	appendTranscript(`\n=== Turn (${timestamp}) ===\n> ${message.replace(/\n/g, "\n> ")}\n`);

	const child = spawn(getAgyBin(), args, {
		cwd: metadata.cwd,
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			PI_AGY_SUBAGENT_RUN_DIR: runDir,
		},
	});
	activeChild = child;
	steering = false;

	let conversationId = metadata.conversationId;
	let stdoutBuffer = "";
	let stderrBuffer = "";
	const stderrTail: string[] = [];
	let streamedText = "";
	let responseStarted = false;
	let parsedResult: AgyResultEvent["result"] | undefined;
	let spawnError: string | undefined;

	const processStdoutLine = (line: string): void => {
		const trimmed = line.trim();
		if (!trimmed) return;
		appendEvent(trimmed);

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			appendTranscript(`${trimmed}\n`);
			return;
		}
		if (typeof parsed !== "object" || parsed === null) return;
		const eventType = (parsed as { event?: unknown }).event;

		if (eventType === "init") {
			const initEv = parsed as AgyInitEvent;
			if (typeof initEv.conversation_id === "string" && initEv.conversation_id) {
				conversationId = initEv.conversation_id;
				updateMetadata(runDir, { conversationId, activity: "thinking" });
			}
			appendTranscript(
				`[init] conversation=${conversationId ?? "?"} model=${initEv.init?.model ?? metadata.model} permission=${initEv.init?.permission_mode ?? "?"}\n`,
			);
			return;
		}

		if (eventType === "step_update") {
			const step = (parsed as AgyStepUpdateEvent).step_update;
			if (!step) return;
			if (typeof step.conversation_id === "string" && step.conversation_id && !conversationId) {
				conversationId = step.conversation_id;
				updateMetadata(runDir, { conversationId });
			}
			if (step.step_type === "tool") {
				const toolName = step.tool_name || step.tool_info?.name || "tool";
				if (step.state === "ACTIVE") {
					if (responseStarted) {
						appendTranscript("\n");
						responseStarted = false;
					}
					updateMetadata(runDir, { activity: `tool:${toolName}` });
					appendTranscript(`[tool] ${toolName}${compactParams(step.tool_info?.parameters)}\n`);
				} else if (step.state === "DONE") {
					const dur =
						typeof step.duration_seconds === "number" ? ` (${step.duration_seconds.toFixed(2)}s)` : "";
					appendTranscript(`[tool:done] ${toolName}${dur}\n`);
					updateMetadata(runDir, { activity: "thinking" });
				}
				return;
			}
			if (step.step_type === "agent_response") {
				if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
					if (!responseStarted) {
						updateMetadata(runDir, { activity: "responding" });
						responseStarted = true;
					}
					streamedText += step.text_delta;
					appendTranscript(step.text_delta);
				}
				if (step.state === "DONE" && responseStarted) {
					if (!streamedText.endsWith("\n")) appendTranscript("\n");
					responseStarted = false;
				}
			}
			return;
		}

		if (eventType === "result") {
			const resultEv = parsed as AgyResultEvent;
			if (resultEv.result) {
				parsedResult = resultEv.result;
				if (typeof resultEv.result.conversation_id === "string" && resultEv.result.conversation_id) {
					conversationId = resultEv.result.conversation_id;
				}
			}
		}
	};

	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		stdoutBuffer += chunk;
		let newlineIndex = stdoutBuffer.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = stdoutBuffer.slice(0, newlineIndex);
			stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
			processStdoutLine(line);
			newlineIndex = stdoutBuffer.indexOf("\n");
		}
	});

	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderrBuffer += chunk;
		let newlineIndex = stderrBuffer.indexOf("\n");
		while (newlineIndex !== -1) {
			const line = stderrBuffer.slice(0, newlineIndex).trim();
			stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
			if (line) {
				stderrTail.push(line);
				if (stderrTail.length > 20) stderrTail.shift();
				appendTranscript(`[stderr] ${line}\n`);
			}
			newlineIndex = stderrBuffer.indexOf("\n");
		}
	});

	// While busy, watch inbox for steer messages (delivery === "auto").
	const steerWatcher = setInterval(() => {
		if (shuttingDown || steering || !conversationId) return;
		const entries = readInboxEntries();
		if (entries.some((entry) => entry.payload.delivery === "auto")) {
			steering = true;
			appendTranscript(`\n[steer] interrupting active turn to redirect conversation ${conversationId}\n`);
			updateMetadata(runDir, { activity: "steering" });
			stopChild(child);
		}
	}, 250);
	steerWatcher.unref();

	const exitCode = await new Promise<number | null>((resolveExit) => {
		child.on("error", (err) => {
			spawnError = err.message;
			resolveExit(null);
		});
		child.on("close", (code) => resolveExit(code));
	});

	clearInterval(steerWatcher);
	if (steerKillTimer) {
		clearTimeout(steerKillTimer);
		steerKillTimer = undefined;
	}
	activeChild = undefined;

	if (stdoutBuffer.trim()) processStdoutLine(stdoutBuffer);
	if (stderrBuffer.trim()) {
		stderrTail.push(stderrBuffer.trim());
		appendTranscript(`[stderr] ${stderrBuffer.trim()}\n`);
	}

	if (shuttingDown) return;
	if (steering) {
		steering = false;
		return;
	}

	const deniedActions = Array.isArray(parsedResult?.denied_actions)
		? parsedResult.denied_actions.filter((a): a is DeniedAction => typeof a === "object" && a !== null)
		: [];
	const responseText =
		typeof parsedResult?.response === "string" && parsedResult.response.length > 0
			? parsedResult.response
			: streamedText;
	const structuredOutput = parsedResult?.structured_output;
	const hasContent = responseText.trim().length > 0 || (structuredOutput !== undefined && structuredOutput !== null);
	const status = parsedResult?.status ?? (exitCode === 0 && !spawnError ? "SUCCESS" : "ERROR");

	let errorMessage: string | undefined;
	if (spawnError) {
		errorMessage = `Failed to run ${getAgyBin()}: ${spawnError}`;
	} else if (status !== "SUCCESS") {
		errorMessage = parsedResult?.error || stderrTail.at(-1) || `agy exited with status ${status} (code ${exitCode})`;
	} else if (exitCode !== 0) {
		errorMessage = parsedResult?.error || stderrTail.at(-1) || `agy exited with code ${exitCode}`;
	} else if (deniedActions.length > 0 && !hasContent) {
		errorMessage = `Auto-denied actions prevented completion: ${formatDeniedActions(deniedActions)}`;
	}

	const lastResult: LastResult = {
		conversationId,
		status: errorMessage ? "ERROR" : status,
		response: responseText,
		structuredOutput,
		deniedActions: deniedActions.length > 0 ? deniedActions : undefined,
		error: errorMessage,
		durationSeconds: parsedResult?.duration_seconds,
		numTurns: parsedResult?.num_turns,
		usage: parsedResult?.usage,
		exitCode,
		finishedAt: new Date().toISOString(),
	};
	writeLastResult(runDir, lastResult);

	const nextTurns = typeof parsedResult?.num_turns === "number" ? parsedResult.num_turns : metadata.numTurns + 1;
	if (errorMessage) {
		appendTranscript(`[error] ${errorMessage}\n`);
		updateMetadata(runDir, {
			conversationId,
			state: "error",
			activity: undefined,
			numTurns: nextTurns,
			usage: parsedResult?.usage ?? metadata.usage,
			durationSeconds: parsedResult?.duration_seconds ?? metadata.durationSeconds,
			lastDeniedActions: deniedActions.length > 0 ? deniedActions : undefined,
			error: errorMessage,
		});
	} else {
		if (deniedActions.length > 0) {
			appendTranscript(`[warn] denied_actions: ${formatDeniedActions(deniedActions)}\n`);
		}
		appendTranscript(
			`[done] turns=${nextTurns} duration=${typeof parsedResult?.duration_seconds === "number" ? `${parsedResult.duration_seconds.toFixed(1)}s` : "?"}\n`,
		);
		updateMetadata(runDir, {
			conversationId,
			state: "idle",
			activity: undefined,
			numTurns: nextTurns,
			usage: parsedResult?.usage ?? metadata.usage,
			durationSeconds: parsedResult?.duration_seconds ?? metadata.durationSeconds,
			lastDeniedActions: deniedActions.length > 0 ? deniedActions : undefined,
			error: undefined,
		});
	}
}

async function main(): Promise<void> {
	const initial = readMetadata(runDir);
	if (!initial) process.exit(1);

	updateMetadata(runDir, {
		workerPid: process.pid,
		suspended: undefined,
		state: initial.hasStarted ? "idle" : "starting",
		activity: undefined,
		error: undefined,
	});

	while (!shuttingDown) {
		const metadata = readMetadata(runDir);
		if (!metadata) break;

		const entries = readInboxEntries();
		if (entries.length === 0) {
			if (metadata.state === "starting") {
				updateMetadata(runDir, { state: "idle", activity: undefined });
			}
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 200));
			continue;
		}

		// Prioritize auto (steer) messages if multiple piled up, otherwise FIFO.
		const nextEntry = entries.find((entry) => entry.payload.delivery === "auto") ?? entries[0];

		// Mark busy BEFORE deleting the inbox file so `wait` never sees (idle && !pending) prematurely.
		const updated = updateMetadata(runDir, {
			state: "busy",
			hasStarted: true,
			activity: "starting",
			error: undefined,
		});
		try {
			unlinkSync(nextEntry.path);
		} catch {
			// Already removed.
		}
		if (!updated) break;
		await runTurn(updated, nextEntry.payload.message);
	}

	const finalMetadata = readMetadata(runDir);
	if (finalMetadata && !finalMetadata.suspended) {
		updateMetadata(runDir, { state: "exited", activity: undefined });
	}
}

main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	appendTranscript(`[worker:fatal] ${message}\n`);
	updateMetadata(runDir, { state: "error", activity: undefined, error: message });
	process.exitCode = 1;
});
