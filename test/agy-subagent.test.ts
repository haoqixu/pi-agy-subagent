import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoDir = dirname(dirname(fileURLToPath(import.meta.url)));
const cliPath = join(repoDir, "agy-subagent.ts");

function createMockAgy(dir: string): { binPath: string; logPath: string } {
	const binPath = join(dir, "mock-agy.mjs");
	const logPath = join(dir, "mock-agy-invocations.jsonl");

	const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logPath)};
appendFileSync(logFile, JSON.stringify({ args, cwd: process.cwd(), envRunDir: process.env.PI_AGY_SUBAGENT_RUN_DIR }) + "\\n");

let prompt = "";
let resumeId = "";
let model = "gemini-4-neon-low";
let skipPermissions = false;
let hasSchema = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith("-p=")) prompt = a.slice(3);
  else if (a === "-r") resumeId = args[++i];
  else if (a === "--model") model = args[++i];
  else if (a === "--dangerously-skip-permissions") skipPermissions = true;
  else if (a === "--json-schema") { hasSchema = true; i++; }
}

const convId = resumeId || "conv-" + Math.random().toString(16).slice(2, 10);
const turnNum = resumeId ? 2 : 1;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

emit({
  event: "init",
  conversation_id: convId,
  init: { model, cwd: process.cwd(), permission_mode: skipPermissions ? "always-proceed" : "request-review" },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (prompt.includes("SLOW_TURN")) {
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "sleep 1" } },
    },
  });
  await sleep(1200);
  emit({
    event: "step_update",
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "run_command",
      duration_seconds: 1.2,
    },
  });
}

if (prompt.includes("DENIED_EMPTY")) {
  emit({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: "",
      structured_output: null,
      denied_actions: [{ action: "command", display_name: "Bash" }],
      duration_seconds: 0.2,
      num_turns: turnNum,
    },
  });
  process.exit(0);
}

if (prompt.includes("DENIED_WARN")) {
  emit({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: "Partial review completed",
      denied_actions: [{ action: "command", display_name: "Bash" }],
      duration_seconds: 0.2,
      num_turns: turnNum,
    },
  });
  process.exit(0);
}

if (hasSchema) {
  emit({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: "",
      structured_output: { verdict: "approve", findings: [] },
      duration_seconds: 0.3,
      num_turns: turnNum,
    },
  });
  process.exit(0);
}

const reply = resumeId
  ? "FOLLOWUP:" + resumeId + ":" + prompt.trim()
  : "REPLY:" + (skipPermissions ? "SKIP_PERM" : "REQ_PERM") + ":" + prompt.trim();

emit({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_index: 2,
    state: "ACTIVE",
    step_type: "agent_response",
    text_delta: reply,
  },
});
emit({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_index: 2,
    state: "DONE",
    step_type: "agent_response",
    duration_seconds: 0.2,
  },
});
emit({
  event: "result",
  result: {
    conversation_id: convId,
    status: "SUCCESS",
    response: reply + "\\n",
    duration_seconds: 0.25,
    num_turns: turnNum,
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
  },
});
`;
	writeFileSync(binPath, script, { encoding: "utf8", mode: 0o755 });
	chmodSync(binPath, 0o755);
	return { binPath, logPath };
}

describe("agy-subagent CLI", () => {
	let tempRoot: string;
	let agentDir: string;
	let mockBin: string;
	let mockLog: string;
	const baseEnv: Record<string, string> = {};

	before(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-agy-subagent-test-"));
		agentDir = join(tempRoot, "agent");
		const mock = createMockAgy(tempRoot);
		mockBin = mock.binPath;
		mockLog = mock.logPath;
		Object.assign(baseEnv, process.env, {
			PI_CODING_AGENT_DIR: agentDir,
			PI_AGY_BIN: mockBin,
			PI_SESSION_ID: "test-session-1",
		});
		delete baseEnv.PI_AGY_SUBAGENT_RUN_DIR;
	});

	after(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function runCli(args: string[], extraEnv?: Record<string, string>) {
		return spawnSync(process.execPath, [cliPath, ...args], {
			cwd: tempRoot,
			encoding: "utf8",
			env: { ...baseEnv, ...extraEnv },
		});
	}

	function parseHandle(stdout: string): string {
		const match = stdout.match(/^Handle:\s+([a-z0-9]+)$/m);
		assert.ok(match, `Expected handle in stdout, got:\n${stdout}`);
		return match[1];
	}

	it("spawns with auto-approve by default, waits, sends follow-up (-r), renames, logs, and stops", () => {
		const spawnRes = runCli(["spawn", "--name", "review", "--prompt", "hello world"]);
		assert.equal(spawnRes.status, 0, spawnRes.stderr);
		const handle = parseHandle(spawnRes.stdout);

		const wait1 = runCli(["wait", handle, "--timeout", "15"]);
		assert.equal(wait1.status, 0, wait1.stderr);
		assert.match(wait1.stdout, /REPLY:SKIP_PERM:Task:\nhello world/);

		const statusRes = runCli(["status", handle]);
		assert.equal(statusRes.status, 0, statusRes.stderr);
		assert.match(statusRes.stdout, /review \(.*\): idle/);
		assert.match(statusRes.stdout, /Attach: agy -r conv-/);

		const renameRes = runCli(["rename", handle, "renamed task"]);
		assert.equal(renameRes.status, 0, renameRes.stderr);
		assert.match(renameRes.stdout, /Renamed renamed task/);

		const sendRes = runCli(["send", handle, "second turn"]);
		assert.equal(sendRes.status, 0, sendRes.stderr);
		assert.match(sendRes.stdout, /Prompted renamed task/);

		const wait2 = runCli(["wait", handle, "--timeout", "15"]);
		assert.equal(wait2.status, 0, wait2.stderr);
		assert.match(wait2.stdout, /FOLLOWUP:conv-[a-f0-9]+:second turn/);

		const logRes = runCli(["log", handle, "--lines", "50"]);
		assert.equal(logRes.status, 0, logRes.stderr);
		assert.match(logRes.stdout, /hello world/);
		assert.match(logRes.stdout, /second turn/);

		const listRes = runCli(["list"]);
		assert.equal(listRes.status, 0, listRes.stderr);
		assert.match(listRes.stdout, /renamed task/);

		const stopRes = runCli(["stop", handle]);
		assert.equal(stopRes.status, 0, stopRes.stderr);
		assert.match(stopRes.stdout, /Stopped renamed task/);

		const listAfter = runCli(["list"]);
		assert.equal(listAfter.status, 0);
		assert.match(listAfter.stdout, /No agy subagents/);
	});

	it("supports --require-permissions and --json-schema", () => {
		const spawn1 = runCli(["spawn", "--require-permissions", "--prompt", "strict check"]);
		assert.equal(spawn1.status, 0, spawn1.stderr);
		const h1 = parseHandle(spawn1.stdout);
		const wait1 = runCli(["wait", h1, "--timeout", "15"]);
		assert.equal(wait1.status, 0, wait1.stderr);
		assert.match(wait1.stdout, /REPLY:REQ_PERM:/);
		runCli(["stop", h1]);

		const schema = JSON.stringify({ type: "object", properties: { verdict: { type: "string" } } });
		const spawn2 = runCli(["spawn", "--json-schema", schema, "--prompt", "schema check"]);
		assert.equal(spawn2.status, 0, spawn2.stderr);
		const h2 = parseHandle(spawn2.stdout);
		const wait2 = runCli(["wait", h2, "--timeout", "15"]);
		assert.equal(wait2.status, 0, wait2.stderr);
		assert.match(wait2.stdout, /"verdict": "approve"/);
		runCli(["stop", h2]);
	});

	it("surfaces denied_actions as error when empty and warning when partial", () => {
		const spawnErr = runCli(["spawn", "--prompt", "DENIED_EMPTY"]);
		assert.equal(spawnErr.status, 0, spawnErr.stderr);
		const hErr = parseHandle(spawnErr.stdout);
		const waitErr = runCli(["wait", hErr, "--timeout", "15"]);
		assert.notEqual(waitErr.status, 0);
		assert.match(waitErr.stderr, /Auto-denied actions prevented completion: Bash/);
		runCli(["stop", hErr]);

		const spawnWarn = runCli(["spawn", "--prompt", "DENIED_WARN"]);
		assert.equal(spawnWarn.status, 0, spawnWarn.stderr);
		const hWarn = parseHandle(spawnWarn.stdout);
		const waitWarn = runCli(["wait", hWarn, "--timeout", "15"]);
		assert.equal(waitWarn.status, 0, waitWarn.stderr);
		assert.match(waitWarn.stdout, /Warning: denied_actions detected: Bash/);
		assert.match(waitWarn.stdout, /Partial review completed/);
		runCli(["stop", hWarn]);
	});

	it("queues --follow-up while busy and steers with default send while busy", () => {
		// 1. Follow-up while busy
		const spawnFollow = runCli(["spawn", "--name", "slow-follow", "--prompt", "SLOW_TURN"]);
		assert.equal(spawnFollow.status, 0, spawnFollow.stderr);
		const hFollow = parseHandle(spawnFollow.stdout);

		const followRes = runCli(["send", hFollow, "--follow-up", "after slow"]);
		assert.equal(followRes.status, 0, followRes.stderr);

		const waitFollow = runCli(["wait", hFollow, "--timeout", "15"]);
		assert.equal(waitFollow.status, 0, waitFollow.stderr);
		assert.match(waitFollow.stdout, /FOLLOWUP:conv-[a-f0-9]+:after slow/);
		runCli(["stop", hFollow]);

		// 2. Steer while busy (interrupts SLOW_TURN and runs redirect on same conversation)
		const spawnSteer = runCli(["spawn", "--name", "slow-steer", "--prompt", "SLOW_TURN"]);
		assert.equal(spawnSteer.status, 0, spawnSteer.stderr);
		const hSteer = parseHandle(spawnSteer.stdout);

		// Brief pause so init event arrives and worker is mid-SLOW_TURN
		execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 250)"]);
		const steerRes = runCli(["send", hSteer, "redirect now"]);
		assert.equal(steerRes.status, 0, steerRes.stderr);
		assert.match(steerRes.stdout, /Steered slow-steer/);

		const waitSteer = runCli(["wait", hSteer, "--timeout", "15"]);
		assert.equal(waitSteer.status, 0, waitSteer.stderr);
		assert.match(waitSteer.stdout, /FOLLOWUP:conv-[a-f0-9]+:redirect now/);

		const steerLog = runCli(["log", hSteer, "--lines", "100"]);
		assert.match(steerLog.stdout, /\[steer\] interrupting active turn/);
		runCli(["stop", hSteer]);
	});

	it("blocks nested spawns when PI_AGY_SUBAGENT_RUN_DIR is set", () => {
		const res = runCli(["spawn", "--prompt", "nested"], { PI_AGY_SUBAGENT_RUN_DIR: "/tmp/fake" });
		assert.notEqual(res.status, 0);
		assert.match(res.stderr, /Nested agy subagents are disabled/);
	});

	it("passes PI_AGY_SUBAGENT_RUN_DIR to the child agy process", () => {
		const lines = readFileSync(mockLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.ok(lines.length > 0);
		for (const entry of lines) {
			assert.ok(typeof entry.envRunDir === "string" && entry.envRunDir.includes("agy-subagents"));
		}
	});
});
