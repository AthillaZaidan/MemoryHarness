# CLI integration: `claude` and `agy`

A `claude-cli` or `agy-cli` lane uses the official vendor CLI as its model. You sign in to the CLI once and use your subscription instead of an API key. Everything else is the same as on an API lane: MemoryHarness (`mh`) runs the tools, asks for approval, stores large outputs, opens branches, compacts, and records the conversation in `session.jsonl`.

## Setup

1. Install `claude` or `agy`, and sign in with `mh login claude` or `mh login agy`.
2. Check it: `mh doctor`.
3. Start a session: `mh --lane claude-cli` or `mh --lane agy-cli`. Add `--model <id>` for another model.

The binary is looked up on `PATH`. If `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` is set, the vendor CLI may bill that key instead of your subscription. A key saved with `mh login` is not passed on to it.

## How it works

```text
        mh                                        vendor CLI
  ┌──────────────┐   prompt (stdin or ACP)   ┌────────────────┐
  │ ApiLane      │ ────────────────────────▶ │ model          │
  │  tools       │ ◀──── text, thinking ──── │                │
  │  branches    │                           │                │
  │  approvals   │ ◀── MCP tool call ─────── │ mcp server mh  │
  │  artifacts   │ ─── MCP tool result ────▶ │                │
  └──────────────┘                           └────────────────┘
```

`mh` starts a local MCP server on `127.0.0.1` with a random port and a bearer token that lasts for the process. The vendor CLI sees the `mh` tools through it. A tool call stays open until `mh` has run the tool, so approvals, output previews, and steering all work inside one vendor turn.

| | Claude | Antigravity |
| :--- | :--- | :--- |
| Process | one `claude -p` with `stream-json` in both directions | one `agy acp` server for all of the lane's sessions |
| Vendor's own tools | turned off with `--tools ""` | shell, edit and web tools are refused; see the limits below |
| Vendor settings, hooks and MCP servers | not loaded | user settings still load |
| Branch | `--resume <id> --fork-session` | `session/fork` |
| Resume after restart | `--resume <id>` | `session/resume` |
| How the model sees the tools | as its own tools | as its own tools from 1.5.26; before that through `call_mcp_tool`, with the schemas in the prompt |

Checked against Claude Code 2.1.353 and Antigravity CLI 1.6.1.

### Branches

`branch` forks the vendor session. The trunk session waits on its `branch` call while the fork explores. `fold` and `discard` answer that call with the summary, so the trunk never sees the exploration, and its cache stays valid.

### Resume and fallback

Every assistant message stores the vendor session id it came from. When the vendor session is missing or no longer matches the conversation, for example after `/compact` or `/undo`, `mh` starts a new vendor session and sends the conversation as text. Nothing is lost, but the next request reads no cache.

### Permissions

`mh` permission modes and rules apply to CLI lanes exactly as they do to API lanes, including `yolo`. The vendor CLI only gets permission to call the `mh` server. `mh` never passes `--dangerously-skip-permissions` or `bypassPermissions`.

### Cost

Tokens come from the vendor's own usage reports. Dollar amounts are estimates from the price table, shown with `~`; a subscription is not billed per token.

## Limits

- **`agy` keeps its own read tools.** Antigravity has no switch to turn off its built-in file viewing and search. They are read-only, but their output does not pass through `mh`, so it is not offloaded or logged.
- **`agy` stops waiting for a tool after 180 seconds.** After 150 seconds `mh` ends the vendor turn and sends the tool result as a new prompt when it is ready. Long commands and slow approvals work, with one extra request.
- **Vendor prompts remain.** Both CLIs add some of their own system text, so a session starts with more tokens than on an API lane.
- **Files the vendor writes.** Both CLIs keep their own session history. `agy` also writes tool schemas to `~/.gemini/antigravity-cli/mcp/mh`. `mh` does not edit or delete these files.

## Errors

| Code | Meaning |
| :--- | :--- |
| `cli_not_found` | The binary is not on `PATH` |
| `cli_auth_required` | Sign in again with `/login claude` or `/login agy` |
| `cli_usage_limit` | The subscription limit was reached; switch lanes with `/model` |
| `cli_unavailable` | The vendor service cannot be reached |
| `cli_exit` | The process ended early; the message includes the end of its stderr |

An open branch is paused, not lost, when one of the first four happens.

## Sessions from earlier versions

Sessions created before this design keep using the vendor's own tools, one process per turn. They can be resumed, switched, and borrowed from, but `/branch` and `/compact` need a new session.
