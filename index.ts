import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DynamicBorder, type ExtensionAPI, type ExtensionContext, keyHint } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Key,
	type SelectItem,
	SelectList,
	Text,
	type TUI,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	buildAgyAttachArgs,
	effectiveRunState,
	getAgyBin,
	isProcessAlive,
	launchWorker,
	listRuns,
	readMetadata,
	readTranscriptTail,
	removeRunDir,
	runDisplayName,
	signalWorker,
	updateMetadata,
	waitForWorkerExit,
	type RunMetadata,
} from "./shared.ts";

const packageDir = dirname(fileURLToPath(import.meta.url));

function displayState(metadata: RunMetadata): string {
	const state = effectiveRunState(metadata);
	const label = state === "busy" && metadata.activity ? `busy(${metadata.activity})` : state;
	return label.padEnd(18);
}

type InspectorAction = { type: "close" } | { type: "attach" } | { type: "stop" };

async function openInspector(
	ctx: ExtensionContext,
	initialRun: RunMetadata,
): Promise<{ action: InspectorAction; tui: TUI | undefined }> {
	let tui: TUI | undefined;
	const action = await ctx.ui.custom<InspectorAction>((customTui, theme, _keybindings, done) => {
		tui = customTui;
		let scrollOffset = 0; // lines from bottom
		const maxVisibleLines = 18;
		let disposed = false;

		const finish = (result: InspectorAction): void => {
			if (disposed) return;
			disposed = true;
			clearInterval(refreshTimer);
			done(result);
		};

		const refreshTimer = setInterval(() => {
			if (!disposed) customTui.requestRender();
		}, 500);
		refreshTimer.unref();

		return {
			render: (width) => {
				const run = readMetadata(initialRun.runDir) ?? initialRun;
				const state = effectiveRunState(run);
				const stateColor =
					state === "busy" ? "warning" : state === "idle" ? "success" : state === "error" ? "error" : "muted";
				const borderLine = new DynamicBorder((text: string) => theme.fg("accent", text)).render(width);
				const innerWidth = Math.max(20, width - 2);

				const headerParts = [
					theme.fg("accent", theme.bold(runDisplayName(run))),
					theme.fg(stateColor, state === "busy" && run.activity ? `busy(${run.activity})` : state),
					theme.fg("muted", run.model),
					run.mode ? theme.fg("muted", `mode=${run.mode}`) : undefined,
					theme.fg("dim", `turns=${run.numTurns}`),
				].filter(Boolean);

				const subHeader = run.conversationId
					? theme.fg("dim", `conversation: ${run.conversationId}`)
					: theme.fg("dim", "conversation: (initializing...)");

				const allLines = readTranscriptTail(run.runDir, 400);
				const maxScroll = Math.max(0, allLines.length - maxVisibleLines);
				if (scrollOffset > maxScroll) scrollOffset = maxScroll;
				const endIdx = Math.max(0, allLines.length - scrollOffset);
				const startIdx = Math.max(0, endIdx - maxVisibleLines);
				const visibleLines = allLines.slice(startIdx, endIdx);

				const bodyLines: string[] = [];
				if (visibleLines.length === 0) {
					bodyLines.push(` ${theme.fg("dim", "(no output yet)")}`);
				} else {
					for (const line of visibleLines) {
						bodyLines.push(` ${truncateToWidth(line, innerWidth)}`);
					}
				}
				while (bodyLines.length < Math.min(maxVisibleLines, 8)) {
					bodyLines.push("");
				}

				const scrollHint =
					allLines.length > maxVisibleLines
						? theme.fg("dim", `  [${startIdx + 1}-${endIdx}/${allLines.length}]`)
						: "";
				const attachHint = run.conversationId
					? `${theme.fg("accent", "a")}${theme.fg("dim", "/Enter attach agy -r")}`
					: theme.fg("dim", "attach pending init");
				const footer = ` ${attachHint}  ${theme.fg("dim", "↑/↓ scroll")}  ${theme.fg("error", "x")}${theme.fg("dim", " stop")}  ${theme.fg("dim", "Esc/q close")}${scrollHint}`;

				return [
					...borderLine,
					` ${truncateToWidth(headerParts.join("  "), innerWidth)}`,
					` ${truncateToWidth(subHeader, innerWidth)}`,
					"",
					...bodyLines,
					"",
					truncateToWidth(footer, width),
					...borderLine,
				];
			},
			invalidate: () => {},
			handleInput: (data) => {
				if (matchesKey(data, Key.escape) || data === "q") {
					finish({ type: "close" });
					return;
				}
				if (data === "a" || matchesKey(data, Key.enter)) {
					finish({ type: "attach" });
					return;
				}
				if (data === "x") {
					finish({ type: "stop" });
					return;
				}
				if (matchesKey(data, Key.up) || data === "k") {
					scrollOffset += 1;
					customTui.requestRender();
					return;
				}
				if (matchesKey(data, Key.down) || data === "j") {
					scrollOffset = Math.max(0, scrollOffset - 1);
					customTui.requestRender();
					return;
				}
				if (matchesKey(data, Key.pageUp)) {
					scrollOffset += maxVisibleLines;
					customTui.requestRender();
					return;
				}
				if (matchesKey(data, Key.pageDown)) {
					scrollOffset = Math.max(0, scrollOffset - maxVisibleLines);
					customTui.requestRender();
					return;
				}
				if (data === "G") {
					scrollOffset = 0;
					customTui.requestRender();
				}
			},
			dispose: () => {
				if (!disposed) {
					disposed = true;
					clearInterval(refreshTimer);
				}
			},
		};
	});

	return { action, tui };
}

async function attachInteractiveAgy(ctx: ExtensionContext, run: RunMetadata, tui: TUI): Promise<void> {
	const fresh = readMetadata(run.runDir) ?? run;
	if (!fresh.conversationId) {
		ctx.ui.notify(`Subagent ${runDisplayName(fresh)} has not initialized a conversation yet`, "warning");
		return;
	}

	// Pause worker while the human interacts with the same agy conversation.
	const hadWorker = isProcessAlive(fresh.workerPid);
	if (hadWorker) {
		updateMetadata(fresh.runDir, { suspended: true });
		signalWorker(fresh.workerPid, "SIGTERM");
		await waitForWorkerExit(fresh.runDir);
	}

	const args = buildAgyAttachArgs(fresh);
	tui.stop();
	try {
		const exitCode = await new Promise<number | null>((resolveExit) => {
			const child = spawn(getAgyBin(), args, {
				cwd: fresh.cwd,
				stdio: "inherit",
				env: {
					...process.env,
					PI_AGY_SUBAGENT_RUN_DIR: fresh.runDir,
				},
			});
			child.on("error", () => resolveExit(null));
			child.on("close", resolveExit);
		});
		if (exitCode !== 0 && exitCode !== null) {
			process.stderr.write(`agy exited with code ${exitCode}\n`);
		}
	} finally {
		tui.start();
		tui.requestRender(true);
	}

	// Relaunch worker idle so parent Pi can continue sending follow-ups.
	const after = readMetadata(fresh.runDir);
	if (after && !isProcessAlive(after.workerPid)) {
		updateMetadata(after.runDir, { state: "idle", suspended: undefined, activity: undefined, error: undefined });
		try {
			launchWorker(after);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			updateMetadata(after.runDir, { state: "error", error: message });
			ctx.ui.notify(`Could not restart worker for ${runDisplayName(after)}: ${message}`, "error");
		}
	}
}

export default function agySubagentExtension(pi: ExtensionAPI) {
	if (process.env.PI_AGY_SUBAGENT_RUN_DIR) return;

	pi.on("resources_discover", () => ({ skillPaths: [join(packageDir, "skills")] }));

	pi.registerCommand("agy-subagent", {
		description: "Inspect live output or attach interactively (agy -r) to an agy subagent",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const runs = listRuns(ctx.sessionManager.getSessionId()).filter(
				(run) => effectiveRunState(run) !== "exited",
			);
			if (runs.length === 0) {
				ctx.ui.notify("No active agy subagents spawned by this session", "info");
				return;
			}

			const trimmedArg = args.trim();
			let selectedRun: RunMetadata | undefined;
			if (trimmedArg) {
				selectedRun = runs.find((r) => r.handle === trimmedArg || r.name === trimmedArg);
				if (!selectedRun) {
					ctx.ui.notify(`No active agy subagent matching "${trimmedArg}"`, "warning");
					return;
				}
			} else {
				const items: SelectItem[] = runs.map((run) => ({
					value: run.handle,
					label: `${runDisplayName(run)}  ${displayState(run)}  ${run.model}  turns=${run.numTurns}`,
				}));
				const selectedHandle = await ctx.ui.custom<string | undefined>((customTui, theme, _keybindings, done) => {
					const list = new SelectList(items, Math.min(items.length, 10), {
						selectedPrefix: (text) => theme.fg("accent", text),
						selectedText: (text) => theme.fg("accent", text),
						description: (text) => theme.fg("muted", text),
						scrollInfo: (text) => theme.fg("dim", text),
						noMatch: (text) => theme.fg("warning", text),
					});
					list.onSelect = (item) => done(item.value);
					list.onCancel = () => done(undefined);

					const container = new Container();
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
					container.addChild(new Text(theme.fg("accent", theme.bold("Antigravity (agy) subagents")), 1, 0));
					container.addChild(list);
					container.addChild(
						new Text(
							theme.fg(
								"dim",
								`${keyHint("tui.select.confirm", "inspect / attach")}  ${keyHint("tui.select.cancel", "cancel")}`,
							),
							1,
							0,
						),
					);
					container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

					return {
						render: (width) => container.render(width),
						invalidate: () => container.invalidate(),
						handleInput: (data) => {
							list.handleInput(data);
							customTui.requestRender();
						},
					};
				});
				if (!selectedHandle) return;
				selectedRun = runs.find((r) => r.handle === selectedHandle);
			}

			if (!selectedRun) return;
			const { action, tui } = await openInspector(ctx, selectedRun);
			if (action.type === "attach" && tui) {
				await attachInteractiveAgy(ctx, selectedRun, tui);
			} else if (action.type === "stop") {
				const fresh = readMetadata(selectedRun.runDir) ?? selectedRun;
				if (isProcessAlive(fresh.workerPid)) {
					signalWorker(fresh.workerPid, "SIGTERM");
					await waitForWorkerExit(fresh.runDir);
				}
				removeRunDir(fresh.runDir);
				ctx.ui.notify(`Stopped ${runDisplayName(fresh)}`, "info");
			}
		},
	});

	let widgetTimer: ReturnType<typeof setInterval> | undefined;
	let widgetContext: ExtensionContext | undefined;

	const refreshWidget = (): void => {
		if (!widgetContext) return;
		const activeRuns = listRuns(widgetContext.sessionManager.getSessionId())
			.map((run) => ({ run, state: effectiveRunState(run) }))
			.filter(({ state }) => state !== "exited");
		if (activeRuns.length === 0) {
			widgetContext.ui.setWidget("agy-subagents", undefined);
			return;
		}

		const visible = activeRuns.slice(0, 5).map(({ run, state }) => {
			const color =
				state === "busy" ? "warning" : state === "idle" ? "success" : state === "error" ? "error" : "muted";
			const label =
				state === "busy" && run.activity
					? `${run.name ?? run.handle}:busy(${run.activity})`
					: `${run.name ?? run.handle}:${state}`;
			return widgetContext!.ui.theme.fg(color, label);
		});
		if (activeRuns.length > visible.length) {
			visible.push(widgetContext.ui.theme.fg("muted", `+${activeRuns.length - visible.length}`));
		}
		widgetContext.ui.setWidget(
			"agy-subagents",
			[widgetContext.ui.theme.fg("dim", "agy: ") + visible.join(widgetContext.ui.theme.fg("dim", " | "))],
			{ placement: "belowEditor" },
		);
	};

	pi.on("session_start", (_event, ctx) => {
		// Relaunch workers suspended when this parent Pi session was quit or switched away from.
		for (const run of listRuns(ctx.sessionManager.getSessionId())) {
			if (!run.suspended || isProcessAlive(run.workerPid)) continue;
			const next = updateMetadata(run.runDir, {
				state: run.hasStarted ? "idle" : "starting",
				suspended: undefined,
				activity: undefined,
				error: undefined,
			});
			if (!next) continue;
			try {
				launchWorker(next);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateMetadata(run.runDir, { state: "error", error: message });
				if (ctx.hasUI) ctx.ui.notify(`Could not resume agy subagent ${runDisplayName(run)}: ${message}`, "error");
			}
		}

		if (!ctx.hasUI) return;
		widgetContext = ctx;
		refreshWidget();
		widgetTimer = setInterval(refreshWidget, 1000);
		widgetTimer.unref();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (widgetTimer) clearInterval(widgetTimer);
		widgetTimer = undefined;
		if (widgetContext) {
			widgetContext.ui.setWidget("agy-subagents", undefined);
			widgetContext = undefined;
		} else if (ctx.hasUI) {
			ctx.ui.setWidget("agy-subagents", undefined);
		}
		if (event.reason === "reload") return;

		for (const run of listRuns(ctx.sessionManager.getSessionId())) {
			if (!isProcessAlive(run.workerPid)) {
				if (!run.suspended) removeRunDir(run.runDir);
				continue;
			}
			updateMetadata(run.runDir, { suspended: true });
			signalWorker(run.workerPid, "SIGTERM");
			await waitForWorkerExit(run.runDir);
		}
	});
}
