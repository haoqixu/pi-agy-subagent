# Pi Agy Subagent

Observable, persistent Antigravity (`agy` CLI) subagents for Pi — modeled after [`badlogic/pi-subagent`](https://github.com/badlogic/pi-subagent).

Each subagent runs through Google's unmodified `agy -p --output-format stream-json` managed by a lightweight background worker with a persistent `agy` conversation ID (`-r <conversation_id>`). By default, subagents run with `--dangerously-skip-permissions` (matching Pi's non-interactive tool trust model), stream live tool activity to Pi's status widget, support follow-ups and steering, survive `/reload`, and let you attach interactively via `agy -r <conversation_id>` at any time.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`)
- Node.js 22.19 or newer
- `agy` CLI installed and signed in (`agy login`)

## Install

Option 1 — install as a local Pi package and expose the CLI on Pi's `PATH`:

```sh
pi install /path/to/pi-agy-subagent
mkdir -p ~/.pi/agent/bin
ln -sf /path/to/pi-agy-subagent/agy-subagent.ts ~/.pi/agent/bin/agy-subagent
```

Option 2 — clone directly into Pi's global extension directory:

```sh
git clone <repo-url> ~/.pi/agent/extensions/agy-subagent
mkdir -p ~/.pi/agent/bin
ln -sf ../extensions/agy-subagent/agy-subagent.ts ~/.pi/agent/bin/agy-subagent
```

Run `/reload` in an existing Pi session. The extension automatically discovers its bundled `agy-subagent` skill.

## Usage

Spawn a subagent with a descriptive name (defaults to `gemini-4-neon-low` and `--dangerously-skip-permissions`):

```sh
agy-subagent spawn --name review --prompt "Review the current diff independently"
```

Override model, mode, effort, or workspace:

```sh
agy-subagent spawn \
  --name arch-review \
  --model gemini-4-neon-high \
  --mode plan \
  --file src/index.ts \
  --prompt "Identify race conditions and edge cases"
```

Enforce structured JSON output:

```sh
agy-subagent spawn \
  --name check \
  --model gemini-4-neon-medium \
  --mode plan \
  --json-schema '{"type":"object","properties":{"verdict":{"type":"string"}},"required":["verdict"]}' \
  --prompt "Review README.md and return verdict"
```

Manage runs by handle:

```sh
agy-subagent status <handle>
agy-subagent log <handle> --lines 100
agy-subagent rename <handle> "error handling review"
agy-subagent send <handle> "Focus on error handling"
agy-subagent send <handle> --follow-up "Then summarize in 3 bullets"
agy-subagent wait <handle> --timeout 300
agy-subagent stop <handle>
agy-subagent list
```

### Interactive UI in Pi

- A `belowEditor` status widget displays active `agy` subagents, their state, and live tool activity (e.g. `agy: review:busy(tool:view_file) | impl:idle`).
- Run `/agy-subagent` in Pi to inspect live streaming transcripts, stop a run, or press `a` / `Enter` to suspend Pi's TUI and attach directly to the native interactive `agy -r <conversation_id>` session.

## Lifecycle & Design

- **Unmodified `agy` CLI**: Always spawns the official `agy` binary directly and lets Antigravity run its own agent loop.
- **No `tmux` required**: Background workers are detached Node processes tracking NDJSON events (`events.jsonl`), readable transcripts (`transcript.log`), and durable metadata (`~/.pi/agent/agy-subagents/<handle>/metadata.json`).
- **Reload & Resume**: Workers survive `/reload`. When the parent Pi session quits or switches away, active workers are suspended cleanly while preserving `conversation_id` and transcripts; resuming that parent session relaunches them idle. `agy-subagent stop` permanently stops and deletes a run.
- **No silent permission failures**: Even if `--require-permissions` is used, `denied_actions` in `agy`'s JSON output are explicitly surfaced as warnings or errors rather than hidden behind `status: "SUCCESS"`.

## Development & Tests

```sh
npm test
```
