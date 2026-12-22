# CLI Integration: `claude` and `agy`

MemoryHarness can run a lane on an official vendor CLI, so you can use an existing subscription instead of an API key. Each turn starts one subprocess, reads its `stream-json` output, and records the conversation in `session.jsonl`. MemoryHarness never reads or edits the vendor's own transcript files.

| | Claude lane | Antigravity lane |
| :--- | :--- | :--- |
| Class | `ClaudeCliLane` | `AgyCliLane` |
| Binary | `claude` | `agy` |
| Default permission mode | `--permission-mode acceptEdits` | `--mode accept-edits` |
| Prompt delivery | stdin | `-p=<prompt>` |
| Vendor session id | `session_id` | `conversation_id` |

Checked against Claude Code 2.1.353 and Antigravity CLI 1.6.1 (help output and argument parsing; no model calls).

## Setup

1. Install the CLI and sign in once interactively: run `claude` or `agy`.
2. Confirm it is on your `PATH`: `command -v claude agy`.

The binary is looked up on `PATH` for every turn. No install location is hardcoded. To use a specific build, pass `binaryPath` in the lane options. A missing binary produces an `error` event with code `cli_not_found`.

The subprocess inherits your environment. If `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` is set, the CLI may bill that key instead of your subscription. Pass `env` in the lane options to control this.

### Why `agy` instead of `gemini`

On June 18, 2026, Gemini CLI stopped serving Google AI Pro, Ultra, and free-tier accounts. Google moved those accounts to Antigravity CLI (`agy`). See [Google's announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/).

## What gets run

```text
claude -p --verbose --output-format stream-json --model <model> --permission-mode acceptEdits \
  --add-dir <session>/outputs --add-dir <session>/branches [--resume <id>] [--settings <json>]

agy -p=<prompt> --output-format stream-json --model <model> --mode accept-edits \
  --add-dir <session>/outputs --add-dir <session>/branches [--resume <id>] [--settings <json>]
```

- `agy` treats the argument after `-p` as the prompt, so the prompt must be attached with `=`. This makes it visible to other local users through `ps`, and the operating system limits its length. Claude prompts use stdin and have neither problem.
- `--resume` appears from the second accepted turn onward.
- A turn counts as accepted only when the CLI exits with code 0 and reports success. Otherwise the turn is logged, but no `lane_update` is written and the next turn resumes from the last accepted session.
- `warmth()` compares the last accepted turn with `ttlMs` (default one hour). It is an estimate; the vendor controls the real cache.

## Permission modes

Both lanes default to auto-approving file edits only. In print mode nobody is there to answer a prompt, so other actions, such as many shell commands, may be denied.

- Allow specific commands through the CLI's own permission rules, using `settings`.
- Override the mode with `permissionMode` (`claude`) or `mode` (`agy`).
- Neither lane passes `--dangerously-skip-permissions`.

## Access to saved artifacts

`--add-dir` exposes exactly two session folders:

| Folder | Contents |
| :--- | :--- |
| `outputs/` | Tool outputs and patches (`out_N`), handoff capsules (`cap_N`) |
| `branches/` | Closed branches (`br_N`), compacted epochs (`ep_N`) |

`session.jsonl`, `git-objects/`, and the session root are never passed.

`--add-dir` is not read-only. In an edit-accepting mode the CLI can change these files, so MemoryHarness checks every registered artifact against its recorded `sha256` after each turn. A mismatch or missing file produces an `error` event with code `artifact_integrity`, and `unfold` refuses to read an altered artifact. The check detects changes; it does not restore the original.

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
