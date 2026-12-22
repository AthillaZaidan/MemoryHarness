# CLI Integration: `claude` and `agy`

MemoryHarness can run a lane on an official vendor CLI, so you can use an existing subscription instead of an API key. Each turn starts one subprocess, reads its `stream-json` output, and records the conversation in `session.jsonl`. MemoryHarness never reads or edits the vendor's own transcript files.

| | Claude lane | Antigravity lane |
| :--- | :--- | :--- |
| Class | `ClaudeCliLane` | `AgyCliLane` |
| Binary | `claude` | `agy` |
| Default permission mode | `ask`: `--permission-mode manual --permission-prompts none` | `ask`: `--mode plan` |
| Prompt delivery | plain text on stdin | one `stream-json` user message on stdin |
| Vendor session id | `session_id` | `conversation_id` |

Checked against Claude Code 2.1.353 and Antigravity CLI 1.6.1 (help output, argument parsing, and missing-session errors; no model calls).

## Setup

1. Install the CLI and sign in once interactively: run `claude` or `agy`.
2. Confirm it is on your `PATH`: `command -v claude agy`.

The binary is looked up on `PATH` for every turn. No install location is hardcoded. To use a specific build, pass `binaryPath` in the lane options. A missing binary produces an `error` event with code `cli_not_found`.

The subprocess inherits your environment. If `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` is set, the CLI may bill that key instead of your subscription. Pass `env` in the lane options to control this.

### Why `agy` instead of `gemini`

On June 18, 2026, Gemini CLI stopped serving Google AI Pro, Ultra, and free-tier accounts. Google moved those accounts to Antigravity CLI (`agy`). See [Google's announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/).

## What gets run

```text
claude -p --verbose --include-partial-messages --output-format stream-json --model <model> \
  <permission flags> --add-dir <session>/outputs --add-dir <session>/branches \
  [--resume <id>] [--settings <json>]

agy --input-format stream-json --output-format stream-json --model <model> \
  <permission flags> --add-dir <session>/outputs --add-dir <session>/branches \
  [--resume <id>] [--settings <json>]
```

Prompts never appear in the arguments, so they are not visible through `ps` and are not limited by the operating system's argument length. `agy` receives one line, after which stdin is closed:

```json
{"event":"user","message":{"content":"<prompt>"}}
```

### Sessions and failures

- A turn counts as accepted only when the CLI exits with code 0 and reports success. A failed or aborted turn is logged but never advances `lastSeenSeq`.
- The vendor session id is saved even when a turn fails, so the next turn can resume it with `--resume`.
- If the CLI reports that the saved session no longer exists, the lane clears the id and retries once without `--resume`. The retry includes a fresh handoff capsule, because the vendor's history is gone.
- Error messages include the vendor's own cause (`errors[]`, `startup_failure_reason`) and the end of stderr.
- `cli_auth_required` is reported when the CLI prints "Authentication required" and then either exits with a non-zero code or stays silent, with no JSON output, for 20 seconds (`authSilenceMs`). The same text from an MCP server does not stop a working turn. If the CLI reports a different cause itself, that cause is reported as `cli_error`.
- `warmth()` compares the last accepted turn with `ttlMs` (default one hour). It is an estimate; the vendor controls the real cache.

### Events

Lanes emit `status`, `text_delta`, `thinking_delta`, `tool_start`, and `tool_end` while the CLI works. The final `text` event is authoritative and is the only text written to `session.jsonl`. Deltas carry the same `messageId` as their final `text`. A `message_reset` means the deltas for that id should be discarded.

Images in tool results are replaced with a placeholder such as `[image omitted: image/png 30000 bytes]`. Text results over 16 KB are stored as an `out_N` artifact, and the log keeps a short preview with the reference. This affects only the MemoryHarness log; the vendor's context still holds the full output.

### Cost

Claude's `total_cost_usd` is cumulative for the whole vendor session. Each `usage_record` stores only the increase since the previous turn in `costUsd`, and keeps the cumulative total in `raw` so the calculation continues after a restart. A total lower than the previous one is treated as a new session.

`agy` reports tokens but no cost, so its cost comes from the pricing table. Pass `pricingTable` in the lane options to use your own prices. A model with no entry is recorded as 0.

## Permission modes

Set `permissionMode` in the lane options. The default is `ask`.

| Mode | `claude` | `agy` |
| :--- | :--- | :--- |
| `ask` | `--permission-mode manual --permission-prompts none` | `--mode plan` |
| `auto-read` | `--permission-mode plan` | `--mode plan` |
| `allow-session` | `--permission-mode acceptEdits` | `--mode accept-edits` |
| `yolo` | rejected | rejected |

Nobody can answer a prompt while a CLI lane runs, so in `ask` mode Claude denies every action that would need approval. Use `allow-session` when the lane should edit files. To allow specific commands, use the CLI's own permission rules through `settings`.

**No bypass.** CLI lanes never pass `--dangerously-skip-permissions` or `bypassPermissions`. Creating a lane with `yolo` throws an error. `settings` is passed to the CLI unchanged, so permission rules you put there still apply.

## Access to saved artifacts

`--add-dir` exposes exactly two session folders:

| Folder | Contents |
| :--- | :--- |
| `outputs/` | Tool outputs and patches (`out_N`), handoff capsules (`cap_N`) |
| `branches/` | Closed branches (`br_N`), compacted epochs (`ep_N`) |

`session.jsonl`, `git-objects/`, and the session root are never passed.

`--add-dir` is not read-only. In an edit-accepting mode the CLI can change these files, so MemoryHarness checks every registered artifact against its recorded `sha256` after each turn. Files whose size, timestamps, and inode have not changed are not hashed again. A mismatch or missing file produces an `error` event with code `artifact_integrity`, once per change, and `unfold` refuses to read an altered artifact. The check detects changes; it does not restore the original.

## Optional: offload large outputs with a hook

CLI lanes do not pass through the MemoryHarness output interceptor. Large tool outputs stay in the vendor's context unless you add a hook. MemoryHarness does not ship these hooks. Files that a hook saves are also outside the artifact ledger, so read them by path rather than with `unfold`.

**Claude Code** (`PostToolUse`, supplied through `settings`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "/abs/path/offload-claude" }] }
    ]
  }
}
```

The script receives the call as JSON on stdin. Print the replacement in the tool's own output shape, or Claude may see the original:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "updatedToolOutput": {
      "stdout": "<preview and saved file path>",
      "stderr": "",
      "interrupted": false,
      "isImage": false
    }
  }
}
```

**Antigravity CLI** (`.agents/hooks.json` in the workspace, or `~/.gemini/config/hooks.json`; `settings.json` hooks are not loaded):

```json
{
  "offload": {
    "PostToolUse": [
      { "matcher": "run_command", "hooks": [{ "type": "command", "command": "/abs/path/offload-agy" }] }
    ]
  }
}
```

The script reads `result` from stdin and prints `{ "overwriteResult": "<preview and saved file path>" }`, or `{}` to keep the output. This needs `agy` 1.5.22 or later, which is when `result` was added to the hook input.

References: [Claude Code hooks](https://code.claude.com/docs/en/hooks), [Antigravity hooks](https://antigravity.google/docs/hooks/).

## Optional: an `unfold` MCP server

An MCP server can give a CLI the same bounded, literal search that API lanes have. MemoryHarness does not ship one yet. If you write one:

- Expose one tool named `unfold` with `ref`, `pattern`, `startLine`, `endLine`, and `charOffset`, and answer it with `executeUnfold`.
- Accept ledger ids only, never file paths.
- Read `session.jsonl` without opening a `FileSessionStore`. The store takes a single-writer lock that the running session already holds.

Register it with either CLI:

```bash
claude mcp add unfold -- node /abs/path/unfold-server.js
agy mcp add unfold node /abs/path/unfold-server.js
```

Without a server, the CLIs can still read artifacts directly from the two shared folders.
