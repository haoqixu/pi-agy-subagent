---
name: agy-subagent
description: Spawn and manage observable, persistent Antigravity (agy) CLI subagents for independent reviews, second opinions, investigations, and delegated implementation work.
---

# Antigravity Subagent (`agy-subagent`)

Use the `agy-subagent` CLI to delegate work to Google's unmodified `agy` CLI running in the background with its own persistent conversation thread and real-time progress tracking.

Managed `agy` subagents cannot spawn nested `agy-subagent` runs.

## Spawn

Give each child a short, descriptive name. The name appears in the parent Pi status widget, while the generated handle remains its stable identifier:

```sh
agy-subagent spawn --name review --prompt "Review the current git diff for bugs and edge cases"
```

### Models

By default, `agy-subagent` uses `gemini-4-neon-low` (or `$PI_AGY_MODEL` if set). Override with `--model` when needed (run `agy models` to see exact IDs available on this account):

- `gemini-4-hydrogen-low` — fast file lookups, quick checks (~7s)
- `gemini-4-neon-low` — everyday reviews, second opinions, general tasks (default)
- `gemini-4-neon-medium` — deeper reviews and implementation tasks
- `gemini-4-neon-high` / `gemini-4-neon-xhigh` — hard architectural or debugging problems (slower; use longer `wait` timeout)
- `claude-opus-5-5-medium` / `claude-sonnet-5-5-medium` — alternative model family via Antigravity

### Permissions and Modes

By default, `agy-subagent` runs `agy` with `--dangerously-skip-permissions` (no interactive tool approval prompts, matching Pi's execution model) so the child can read files, run commands, run tests, and edit files autonomously.

Use optional flags to shape execution:

- `--mode plan` — keep the run in planning / read-only guidance mode (useful for code reviews and design analysis)
- `--mode accept-edits` / `--mode auto` — explicit Antigravity execution modes
- `--sandbox` — run `agy` with terminal sandbox restrictions enabled
- `--require-permissions` — omit `--dangerously-skip-permissions` (note: headless runs auto-deny unapproved actions)
- `--effort <none|low|medium|high|xhigh|max>` — set reasoning effort
- `--cwd <dir>` — working directory (defaults to current directory; use separate git worktrees if running multiple parallel writable subagents)
- `--add-dir <dir>` — add extra workspace directories (repeatable)
- `--file <path>` — reference files to read before answering (repeatable)
- `--json-schema <json|path>` — enforce structured JSON output returned by `wait`
- `--turn-timeout <duration>` — per-turn `agy --print-timeout` (e.g. `300s`; default waits until turn completion)

Example read-only review with structured JSON:

```sh
agy-subagent spawn \
  --name review \
  --model gemini-4-neon-medium \
  --mode plan \
  --file src/foo.ts \
  --prompt "Review this file for bugs and edge cases."
```

Example delegated implementation:

```sh
agy-subagent spawn \
  --name impl \
  --model gemini-4-neon-medium \
  --prompt "Implement the feature described in spec.md and run the test suite."
```

Run `agy-subagent spawn` directly without piping or redirecting its concise output. Keep the returned handle for subsequent commands.

## Inspect and Wait

```sh
agy-subagent status <handle>
agy-subagent list
agy-subagent log <handle> [--lines 80]
agy-subagent wait <handle> [--timeout 600]
```

- `wait` blocks on durable state and prints the final assistant response (or validated JSON when `--json-schema` is set). Run `wait` directly so the bash tool returns the response; do not redirect it unless an artifact file was requested. Set the bash tool timeout above `wait`'s `--timeout`.
- `log` prints recent transcript and tool activity while a run is still busy.
- Subagents stay idle after finishing a turn and persist across `/reload`, keeping their `agy` `conversation_id` for follow-ups.

## Communicate

```sh
# Change the name shown in the parent Pi UI.
agy-subagent rename <handle> "new name"

# Idle: starts a new turn on the same agy conversation (-r <id>).
# Busy: interrupts the current turn and redirects the conversation.
agy-subagent send <handle> "Focus on error handling instead"

# Busy: waits until the current turn finishes, then runs another turn.
agy-subagent send <handle> --follow-up "Now summarize the findings concisely"
```

## Stop

```sh
agy-subagent stop <handle>
```

Explicitly stop every subagent when it is no longer needed; do not leave completed subagents sitting idle indefinitely. Keep an idle subagent alive only when concrete follow-up turns are expected, then stop it afterward.

The interactive `/agy-subagent` command in Pi lists active `agy` subagents, lets the user inspect live transcripts, and supports pressing `a` / `Enter` to suspend Pi and attach directly to the native interactive `agy -r <conversation_id>` TUI.
