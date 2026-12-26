# MemoryHarness v1 Design Specification

**Date:** 2026-12-22  
**Status:** Approved for v1 implementation  
**Runtime:** TypeScript (ESM), Bun 1.4+ primary runtime, Node 26+ compatible (`node:` stdlib APIs across `src/`)  
**CLI Name:** `mh`

---

## 1. Overview & Scope

`MemoryHarness` is a local coding agent harness built from scratch in TypeScript. It targets four concrete problems identified in 2025–2026 harness engineering literature and production coding agents:

1. **Context Rot:** Linear histories accumulate dead-end searches, failing stack traces, and redundant file reads, diluting attention across active instructions and triggering self-conditioning loops.
2. **KV-Cache Prefix Invalidation & Double-Tax Compaction:** Prefix caching requires exact byte-for-byte matches from token index 0. Editing, summarizing, or pruning earlier turns destroys downstream KV-Cache entries while also paying summarization compute.
3. **Oversized Tool Output Bloat:** Unbounded command logs, grep dumps, and large JSON payloads rapidly saturate the context window. Editing them retroactively busts KV-Cache; truncating them destructively loses root-cause errors (such as mid-log failures).
4. **Multi-Model Switch Penalties:** KV-Cache is physically isolated per model and provider. Switching models mid-session (same-provider or cross-provider) typically triggers a raw 100k+ token transcript dump, and borrowing a stronger model temporarily corrupts or expires the primary model's warm cache.

Sections 1 to 10 are the original v1 design. What was added on top of it, including some items marked as deferred below, is in [section 11](#11-session-features).

### In Scope (v1) vs Deferred (v2+)

| Area | In Scope (v1) | Deferred (v2+) |
| :--- | :--- | :--- |
| Context structure | Append-only immutable node tree (`ApiLane`), API-valid `tool_use`/`tool_result` divergence, single-level branches | Nested branches (branch inside branch) |
| Branch exits | `fold`, `inline` (small successful folds only), `discard` (with required `reason`), `auto_folded` (budget/fallback) | RL-trained folding policies (`FoldGRPO`) |
| Workspace side effects | Git side-index snapshot + exact disclosure + patch artifact; non-git per-snapshot original-file backup + `sha256` | Interactive `/restore <branchId>` rollback; git worktrees |
| Oversized tool outputs | Single-budget pre-history interceptor, spill-to-disk, unified artifact view (`text` \| `json_pretty`), signal-aware preview stored verbatim, 32 KB turn cap with min pointer reservation, 10 MB stream cap | SQLite FTS5 (`unicode61` + `trigram`) search index; command-specific log filters (`rtk`/`tokf` style); Code Mode sandbox |
| Recall | Unified `unfold` tool backed by session ledger, literal substring search, bounded 8 KB line/UTF-16-char windows | Semantic/embedding search; regex engine (ripgrep binding) |
| Direct API backends | Anthropic Direct API, Gemini Direct API (`generateContent`), OpenAI-compatible Chat Completions API (Ollama/OpenRouter), Offline `CacheSimAdapter` | Cache keep-alive pings; OpenAI Responses API encrypted reasoning; server-side compaction adapters |
| Official CLI backends | `ClaudeCliLane` (`claude` via `PATH`) and `AgyCliLane` (`agy` via `PATH`) using `-p --output-format stream-json --resume --model --settings` | CLI `--fork-session` exposed in shared `Lane` interface |
| Multi-model handoff | Deterministic `CapsuleCompiler` + `compileDelta(sinceSeq)` + optional model-written enrichment; `LaneManager` with `warmth(now)` TTL-aware return & Switch Cost Guard | Cross-model latent KV transfer (requires GPU tensor access) |
| Permissions & safety | Interactive `PermissionPolicy` (workspace reads allowed; edits & shell require approval with per-session allow); realpath workspace confinement; env key stripping, timeout & process-group kill; pairing validator, prefix-diff conformance tests, JSONL crash recovery tests, 4-arm eval suite (`S1–S6`) | Independent read-only MEA auditor; formal verification (`vHarness`); automated Meta-Harness optimization; cross-session stale `AGENTS.md` decay |
| Interface | Interactive REPL CLI (`mh`) with slash commands and `mh bench` | Split-pane TUI (Ink/React) |

---

## 2. Architecture & Module Layout

The shared core owns persistence, artifacts, snapshots, deterministic summarization, capsules, lane switching, and telemetry. The **append-only node tree, output interceptor, and mid-turn branching live strictly inside `src/api-lane/`**, keeping `src/cli-lane/` free of leaky assumptions about vendor-managed transcripts. Production code never imports from `src/eval/`, and all modules in `src/` use `node:` standard library APIs for Bun 1.4+ and Node 26+ compatibility.

```text
                       ┌──────────────────────────────────────────┐
                       │         src/cli/ (REPL: `mh`)            │
                       │ /model /borrow /branch /fold /discard    │
                       │ /tree /unfold /stats /bench /help /exit  │
                       └────────────────────┬─────────────────────┘
                                            ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                 src/core/ (Shared Backend-Agnostic Core)                     │
│  types.ts (Frozen Contracts) • Lane interface • LaneManager (warmth(now))    │
│  Summarizer • CapsuleCompiler (capsule + delta) • PermissionPolicy           │
│  SessionStore (JSONL + lock) • ArtifactStore • unfold() • WorkspaceSnapshot  │
│  Telemetry + pricing.json                                                    │
└──────────────────┬──────────────────────────────────────┬────────────────────┘
                   │                                      │
                   ▼                                      ▼
┌────────────────────────────────────┐   ┌─────────────────────────────────────┐
│        src/api-lane/               │   │         src/cli-lane/               │
│ • ApiLane (composes BranchCtrl)    │   │ • ClaudeCliLane (`claude` via PATH) │
│ • NodeTree (verbatim native blks)  │   │ • AgyCliLane (`agy` via PATH)       │
│ • OutputInterceptor (pre-history)  │   │ • Optional hook/MCP bridge docs     │
│ • AgentLoop + static 9 tools       │   │ • Subprocess stream-json driver     │
│ • Adapters: anthropic, gemini,     │   │   (emits turn_event; never edits    │
│   openai-compat, cache-sim (+ eng) │   │    vendor private transcripts)      │
└──────────────────┬─────────────────┘   └─────────────────────────────────────┘
                   │
                   ▼
┌────────────────────────────────────┐
│        src/eval/ (`mh bench`)      │
│ • 4 Arms: A, B1, B2, B3            │
│ • Scenarios: S1–S6 + Conformance   │
└────────────────────────────────────┘
```

### Source Layout

| Path | Contents |
| --- | --- |
| `src/core/` | Shared contracts and services: `session-store`, `artifact-store`, `unfold`, `snapshot`, `summarizer`, `capsule`, `lane-manager`, `permissions`, `telemetry` |
| `src/api-lane/` | `ApiLane`: `node-tree`, `branch-controller`, `output-interceptor`, `tools`, `agent-loop`, `factory` |
| `src/api-lane/adapters/` | `anthropic`, `gemini`, `openai-compat`, and the offline cache simulator |
| `src/cli-lane/` | `claude` and `agy` sessions as adapters for `ApiLane`, the local MCP tool server, and the older one-process-per-turn lanes |
| `src/eval/` | Scenarios, conformance checks and the runner |
| `src/runtime/` | What a session adds to a lane: the system prompt, agents, background commands, Code Mode, and questions |
| `src/customize/` | Skills, custom commands, and agent files |
| `src/mcp/` | MCP client: stdio and HTTP transports, OAuth, and the server hub |
| `src/web/` | `websearch` and `webfetch` |
| `src/plugins/`, `src/sdk.ts` | Plugin host and `createHarness` |
| `src/cli/` | `index.ts` parses arguments; `repl.ts` runs interactive and headless sessions; the rest covers input, configuration, lane detection and reports |
| `src/cli/ui/` | Terminal output: the trunk, menus, Markdown, diffs and stats |
| `scripts/build.mjs` | Compiles `src/` to `dist/` |
| `src/index.ts` | Public library entrypoint |

### Core Directory Map

```text
src/
  core/
    types.ts              # Frozen contracts: JSONL record unions, Canonical IR views, shared interfaces
    session-store.ts      # Append-only session.jsonl reader/writer, session.lock, active-head recovery
    artifact-store.ts     # Ledger-indexed outputs/out_N.txt, outputs/cap_N.txt, branches/br_N.txt + view formatting
    unfold.ts             # Unified literal-search & line/UTF-16-char window reader over artifact views
    snapshot.ts           # Git side-index tree snapshots (rev-parse --git-path) + per-snapshot non-git fallback
    summarizer.ts         # Shared deterministic summarizer for auto_folded, epoch_compact, and capsules (Phase 1)
    permissions.ts        # Default PermissionPolicy, realpath workspace check, safe shell env stripping
    conversation.ts       # Full conversation file for handoffs, with the line range of each turn
    capsule.ts            # Deterministic CapsuleCompiler + compileDelta(sinceSeq) + optional model enrichment
    lane-manager.ts       # Model-pinned lanes, warmth(now) TTL-aware return policy, Switch Cost Guard
    telemetry.ts          # Per-request usage, effective USD cost, avoidable-miss detector
    pricing.json          # Dated per-provider token pricing & cache multiplier table
  api-lane/
    node-tree.ts          # Append-only Map<nodeId, ContextNode> with verbatim provider blocks
    branch-controller.ts  # Fork/fold/inline/discard/auto_folded state machine & pairing invariants
    output-interceptor.ts # Single-budget pre-history spill, unified view, signal-aware preview generator
    tools.ts              # 5 coding tools + 4 static context tools (declared from Turn 1)
    agent-loop.ts         # Hand-rolled async loop with transient retries, budgets, epoch trigger & pause hooks
    adapters/
      anthropic.ts        # Anthropic Messages API + 4 cache_control breakpoints + thinking replay
      gemini.ts           # Gemini generateContent API + verbatim thought signatures
      openai-compat.ts    # Chat Completions API (OpenAI / OpenRouter / Ollama) + developer message
      cache-sim-engine.ts # Exact serialized block prefix-hashing engine + provider quirk profiles
      cache-sim.ts        # ProviderAdapter wrapping cache-sim-engine.ts for offline deterministic runs
  cli-lane/
    claude-cli-lane.ts    # Official `claude` CLI subprocess wrapper (resolved via PATH)
    agy-cli-lane.ts       # Official `agy` CLI subprocess wrapper (resolved via PATH)
    hooks-mcp.md          # Integration guide for optional CLI offload hooks & unfold MCP server
  eval/
    conformance.ts        # Parent-chain prefix-diff, tool-pairing fuzzer, crash recovery, replay hash checks
    scenarios/
      s1-breakeven.ts
      s2-discard-side-effects.ts
      s3-mid-log-error.ts
      s4-post-fold-recall.ts
      s5-real-repo.ts
      s6-cache-adversaries.ts
    runner.ts             # 4-arm A/B runner (offline deterministic + conditional live)
  cli/
    index.ts              # `mh` interactive REPL & `mh bench` entrypoint
```

### Frozen Contracts (`src/core/types.ts`)

Before parallel implementation workers start, one scaffolding commit freezes `src/core/types.ts` with these shared types/interfaces so workers integrate cleanly without drift:

1. `SessionRecord`: discriminated union of all `session.jsonl` record kinds (see Section 3).
2. `SessionStore`: `{ sessionId, sessionDir, projectRoot, append, getRecords, getLastSeq, getRecordsSince, close }`.
3. `ProviderAdapter`: wire adapter (`provider`, `profile`, `formatRequest`, `send(request, signal)`, `parseResponse`, `estimateTokens`) used by `ApiLane` (may hold simulator prefix state; owns no conversation tree).
4. `NormalizedUsage`: `{ inputUncached, cacheWrite, cacheRead, outputTokens, ttftMs?, raw? }` plus `totalInputTokens(u) = inputUncached + cacheWrite + cacheRead`.
5. `Lane`, `LaneTurnInput`, `Warmth`, and `LaneEvent`: streamed events emitted by `Lane.runTurn` (`text`, `tool_call`, `tool_result`, `branch_event`, `usage`, `turn_end`, `error`).
6. `ToolDefinition`: `{ name, description, inputSchema }` serialized in deterministic key order.
7. `ToolResult`: `{ toolUseId, content, isError, artifactRefs?, exitCode?, bytes?, lines? }`.
8. `ArtifactStore`: `writeArtifact`, `registerExisting`, `get`, `list`, `readViewText`, `resolveSafePath`.
9. `UnfoldArgs` & `UnfoldResult`: `{ ref, view, totalLines, totalChars, matched, outline?, content, nextStartLine?, nextCharOffset? }`.
10. `SnapshotService`: `capture(label)`, `diff(entrySnapshotId, exitSnapshotId)`, `listChangedFiles(sinceSnapshotId)`.
11. `BranchState`: `{ branchId, laneId, forkNodeId, forkToolUseId, goal, entrySnapshotId, inputTokensAtFork, lastRequestTokens, stepsUsed, budget, paused }`.
12. `Capsule`: `{ ref: "cap_N", compiledAtSeq, text, cliRenderedText?, constraints, objective, foldSummaries, negativeMemory, changedFiles, diffRef?, recentCommands, recallRefs, modelSection? }`.
13. `DeltaPayload`: `{ sinceSeq, toSeq, text, cliRenderedText?, changedFiles, diffRef?, turnEventsCount, branchCloses, recallRefs }`.
14. `PermissionRequest` & `PermissionPolicy`: `{ check(req: PermissionRequest): Promise<"allow" | "allow_session" | "deny"> }`.
15. `Clock`: injectable `{ now(): number }` used for deterministic TTL tests.

---

## 3. Session Storage & Persistence

All session state lives outside the target repository (so raw command logs and secrets are never committed) and outside `/tmp` (so session resume and `unfold` survive reboots).

### On-Disk Layout

```text
~/.memoryharness/projects/<project-sha256-16>/<session-id>/
  session.jsonl          # Append-only source of truth (schemaVersion: 1), mode 0600
  session.lock           # Single-writer advisory lock file holding PID + timestamp
  outputs/
    out_1.txt            # Raw captured tool output or saved branch diff patch, mode 0600
    cap_1.txt            # Persisted Handoff Capsule artifact, mode 0600
  branches/
    br_1.txt             # Derived deterministic render written once at branch close (rendererVersion: 1)
    ep_1.txt             # Derived deterministic render written on epoch compaction (rendererVersion: 1)
  git-objects/           # Separate GIT_OBJECT_DIRECTORY for side-index snapshots (0700)
  side-index             # Temporary copied GIT_INDEX_FILE used during snapshot capture
  nongit-originals/
    <snapshotId>/
      <sha256-path>.orig # Original content captured before first edit_file in that snapshot window
```

Directories are created with mode `0700`; files are created with mode `0600`.

### `session.jsonl` Record Schema (`schemaVersion: 1`)

Every line is a self-contained JSON object terminated by `\n`, carrying `{ schemaVersion: 1, seq: number, ts: string, kind: ... }`. `seq` is strictly monotonic (starting at 1).

| `kind` | Purpose | Key Fields |
| :--- | :--- | :--- |
| `session_init` | Fixed session configuration | `sessionId`, `projectRoot`, `isGitRepo`, `rendererVersion: 1` |
| `lane_create` | Restorable lane config (full bytes, never hashes alone) | `laneId`, `kind: "api" \| "cli"`, `provider`, `modelId`, `effort`, `systemPrompt`, `toolsJson`, `ttlMs`, `contextBudgetTokens` |
| `lane_update` | Persisted lane progress (written only after turn acceptance) | `laneId`, `vendorSessionId?`, `lastSeenSeq`, `lastActiveAt`, `estimatedTokens` |
| `turn_event` | Backend-agnostic conversation event written by **both** `ApiLane` and `CliLane` | `laneId`, `turnId`, `type: "user" \| "assistant_text" \| "tool_call" \| "tool_result" \| "turn_end"`, `text?`, `toolName?`, `toolCallId?`, `toolArgs?`, `toolResult?`, `isError?`, `artifactRefs?` |
| `node_append` | Immutable `ApiLane` tree node | `nodeId`, `parentId`, `laneId`, `epoch`, `role`, `irView`, `rawProviderBlocks`, `provider`, `modelId`, `toolCallIds`, `linkedBranchId?`, `artifactRefs?` |
| `head_move` | Explicit pointer update (never inferred from last line) | `laneId`, `target: "trunk" \| "active"`, `nodeId`, `reason` |
| `branch_open` | Opens a single-level branch | `branchId`, `laneId`, `forkNodeId`, `forkToolUseId`, `goal`, `entrySnapshotId`, `inputTokensAtFork`, `budget: { maxSteps, maxTokens }` |
| `branch_close` | Closes a branch (strict **commit point**) | `branchId`, `laneId`, `exit: "fold" \| "inline" \| "discard" \| "auto_folded"`, `exitSnapshotId`, `diffArtifactRef?`, `renderedRef: "br_N"`, `rendererVersion: 1`, `summary`, `reason?`, `trunkResultNodeId` |
| `lane_switch` | Lane creation, switch, or borrow transition | `fromLaneId?`, `toLaneId`, `mode: "switch" \| "borrow" \| "return" \| "fresh_after_switch"`, `returnStrategy?: "resume_delta" \| "fresh_capsule"`, `capsuleRef?`, `lastSeenSeq`, `snapshotId` |
| `snapshot_record` | Workspace state checkpoint | `snapshotId`, `isGitRepo`, `treeSha?`, `changedFiles?`, `nonGitBackups?: Array<{ relPath, status: "present" \| "absent", backupRelPath?, postSha256? }>` |
| `artifact_register` | Registers `out_N`, `br_N`, `cap_N`, or `ep_N` in ledger | `ref`, `kind: "output" \| "branch" \| "patch" \| "capsule" \| "epoch"`, `view: "text" \| "json_pretty"`, `relPath`, `sha256`, `bytes`, `lines`, `tool?`, `command?`, `exitCode?`, `previewSent?` |
| `usage_record` | Actual API or simulator token telemetry | `laneId`, `requestId`, `provider`, `modelId`, `inputUncached`, `cacheWrite`, `cacheRead`, `outputTokens`, `ttftMs`, `costUsd`, `avoidableMissTokens` |
| `epoch_compact` | Explicit trunk overflow compaction boundary | `laneId`, `newEpoch`, `previousHeadNodeId`, `newRootNodeId`, `epochArtifactRef: "ep_N"`, `summary` |

### Durability, Write Order & Derived Files

- **Write-before-reference:** Raw output files (`outputs/out_N.txt`), capsules (`outputs/cap_N.txt`), and derived branch renders (`branches/br_N.txt`) are written via temp file + atomic `rename()` **before** appending the referencing `artifact_register` or `branch_close` record.
- **Strict branch close ordering:**
  1. Write artifacts (`out_N` diff patch if any, `br_N.txt` derived render) and append `artifact_register`
  2. Append `snapshot_record`
  3. Append `node_append` (trunk `tool_result` node)
  4. Append `branch_close` (**commit point**)
  5. Append two `head_move` records (one for `target: "trunk"`, one for `target: "active"`)
- **fsync policy:** Call `fsync()` after `lane_create`, `lane_update`, `head_move`, `branch_close`, `lane_switch`, and `epoch_compact` records.
- **Single-writer lock:** Acquire `session.lock` exclusively (`O_CREAT | O_EXCL`) on open; stale locks are detected by checking PID liveness before refusing or clearing with an explicit message.
- **Derived branch files:** `session.jsonl` is the sole source of truth. `br_N.txt` is written once when a branch closes, stamped with `rendererVersion: 1`, renders spilled outputs as `out_N` references (not duplicated raw blobs), and excludes all thinking blocks and provider signatures. It is never re-rendered with a newer format so line numbers cited by the model stay stable.

---

## 4. Context Tree, Branch/Fold & KV-Cache Invariants (`ApiLane`)

### Valid `tool_use` / `tool_result` Fork Divergence

Every major LLM API requires every `tool_use` block to be matched by exactly one `tool_result` block with the same `tool_use_id` first in the following user turn. Therefore, branching diverges **at the `tool_result` block**, never by dropping the `tool_use` turn:

Let assistant turn `A` be the turn containing `tool_use(name="branch", id="call_15", input={ goal })`:

- **Inside the branch:** `[..., A(branch, call_15), user(tool_result(call_15, "Entered branch br_1: <goal>")), B1, B2, ...]`
- **On trunk after close (`fold`, `discard`, `auto_folded`):** `[..., A(branch, call_15), user(tool_result(call_15, <structured result F1>))]`

Both sequences are byte-identical through assistant turn `A`. When branching executes:
- For `fold`, `discard`, and `auto_folded`, the branch stops at the close call and that inner call ID never appears in trunk.
- For `inline`, the trunk advances onto the branch head and includes a synthetic `tool_result` answering the `fold` call (never leaving it dangling).
- Branch thinking blocks and signatures remain on branch nodes only and are never copied into trunk or `br_N.txt`.

### Solo-Call & Static-Tool Invariants

- **Static tool array from Turn 1:** All 9 tools (`read_file`, `edit_file`, `grep`, `glob`, `run_shell`, `branch`, `fold`, `discard`, `unfold`) are declared in a fixed, deterministic order from Turn 1. Tools are never hidden or swapped per lane, and `tool_choice` is never toggled mid-session (Claude Opus/Sonnet 5.5+ reject forced `tool_choice` and toggling it busts message caching).
- **Fixed session parameters:** `modelId`, `effort`/thinking configuration, `systemPrompt` (stored verbatim in `lane_create`; zero timestamps, zero dynamic `git status`, zero interpolated volatile paths), and `toolsJson` are locked for the lifetime of an `ApiLane`.
- **Runtime enforcement:**
  - If `branch` arrives with sibling tool calls in the same assistant turn, execute the sibling calls normally and return `is_error: true` for `branch` explaining it must be called alone.
  - If `fold` or `discard` arrives with sibling tool calls in the same assistant turn, execute the sibling calls normally and return `is_error: true` for the close call explaining it must be called alone.
  - Invalid arguments to `branch`, `fold`, or `discard` (such as an empty `discard.reason`) return `is_error: true`.
  - Reject nested `branch` calls inside an active branch with `is_error: true`.
  - Reject `fold` or `discard` called on trunk (outside a branch) with `is_error: true`.

### Four Explicit Branch Exit Outcomes & Size Calculation

Branch token size is defined explicitly as:

```text
branchTokens = (totalInputTokens(lastBranchRequest) + lastBranchRequest.outputTokens) - branch.inputTokensAtFork
// where totalInputTokens(u) = u.inputUncached + u.cacheWrite + u.cacheRead
```

Before falling back to `auto_folded` on an API failure, transient errors (HTTP `429`, `5xx`, or transient network resets) are retried up to `3` bounded attempts with exponential backoff.

Every closed branch records its outcome explicitly as `exit: "fold" | "inline" | "discard" | "auto_folded"`:

| Outcome | Trigger | `trunkHeadId` Move | Result Placed in Trunk |
| :--- | :--- | :--- | :--- |
| `fold` | Model calls `fold({ findings, rejected, evidence, openQuestions })` and `branchTokens >= foldThresholdTokens` (default `5,000`, configurable per model) | Moves to new `tool_result(call_15, F1)` node whose `parentId` is `A` | Structured summary `F1`, `branchRef: "br_N"`, harness-computed `filesChanged` + optional `diffArtifactRef` |
| `inline` | Model calls `fold(...)` **successfully** and `branchTokens < foldThresholdTokens` | Moves to the new `tool_result` node **answering the `fold` call** (`trunkResultNodeId` points to that node; never leaves `fold` dangling) | `"Branch kept inline (<N> tokens < threshold) — now continuing on trunk."` + harness-computed `filesChanged` |
| `discard` | Model calls `discard({ reason })` OR user triggers `/discard <reason>` after Ctrl-C pause (`reason` must be non-empty) | Moves to new `tool_result(call_15, D1)` node whose `parentId` is `A` | Negative memory (`reason`), explicit `"Context discarded. Files were NOT reverted"` + `filesChanged` + patch ref `out_N` |
| `auto_folded` | Branch hits step/token budget (default `15` steps or `40,000` tokens), user triggers `/fold` after Ctrl-C pause, OR branch ends on plain `end_turn` / `max_tokens` / refusal / non-retryable API error | Moves to new `tool_result(call_15, F_auto)` node whose `parentId` is `A` | Deterministic summary from `src/core/summarizer.ts` (commands run, exit codes, files changed, last assistant text, `branchRef: "br_N"`) |

`inline` is **never** permitted for `discard` (failed paths must be removed to prevent self-conditioning) or `auto_folded`.

### Verbatim Native Provider Blocks

- Each `node_append` stores `rawProviderBlocks` verbatim as received from the provider API (preserving Claude thinking block signatures and Gemini `thoughtSignature` parts).
- `irView` (Canonical Event IR) is a **read-only projection** used for `br_N.txt` rendering, `CapsuleCompiler`, telemetry, and cross-provider handoff. Same-provider replay **never** re-serializes native blocks from `irView`.
- String slicing operates on UTF-16 code-point / UTF-8 boundaries (never splitting surrogate pairs). Object keys in serialized tool schemas use deterministic insertion order.

### Provider Caching Profiles (`ApiLane` Adapters)

| Provider | Wire API | Minimum Prefix | Breakpoint / Layout Strategy | Read / Write Multipliers | Known Quirks |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Anthropic** (`claude-sonnet-5-6`, etc.) | Messages API | 512 tokens | Explicit `cache_control` (max 4): (1) end of static `system`+`tools`, (2) fork point `A` when inside a branch, (3) previous turn, (4) current tail. (20-block lookback limit.) | 0.05× read; 1.25× (5m TTL) / 2.0× (1h TTL) write | Parallel tool calls count as 1 lookback position. Empty thinking text may occur on 5.5 (5.6 checked when live key is supplied). |
| **Gemini 4** | `generateContent` API | 4,096 tokens | Implicit caching only (no explicit breakpoints). Store `functionCall` + `thoughtSignature` parts verbatim. | 0.05× read; 1.0× write (1.25× effective 2027-01-12) | Trailing ≥2,050 tokens always billed at full rate. |
| **OpenAI-compatible** (OpenAI / OpenRouter / Ollama) | Chat Completions API | 1,024 tokens | System prompt placed in a `developer` message (never top-level `instructions`). | 0.1× read (0.05× on select tiers); 1.25× write on GPT-5.6+ | Cached token count rounded down to multiples of 128; 30m default TTL. Responses-API `encrypted_content` is out of scope for v1. |

### Trunk Overflow Path (Epoch Compaction)

Epoch compaction triggers when the lane's active input tokens exceed **`lane.contextBudgetTokens`** (configurable per lane; e.g., `120,000` tokens — never 85% of a 1M window, which is too late to prevent context rot). It may run at **any point with no pending `tool_use`**: if a branch is currently open, the harness auto-folds that branch first. It renders the closing epoch's trunk nodes with the branch renderer and registers them as `ep_N` (`kind: "epoch"`, `branches/ep_N.txt`), appends an `epoch_compact` record carrying a deterministic + structured summary from `src/core/summarizer.ts` (referencing `ep_N`), and starts a new root node in `newEpoch = epoch + 1`. All previous epoch nodes remain immutable in `session.jsonl` and retrievable via `unfold({ ref: "ep_N", ... })`.

---

## 5. Oversized Tool Output Interception & Unified `unfold`

### Single-Budget Pre-History Interceptor

`output-interceptor.ts` intercepts **every** tool output (both success and failure) **before** creating a `node_append` record. One shared budget function governs both truncation and spill-to-disk, eliminating trigger mismatch bugs.

- **Inline threshold:** `<= 16 KB` (~4,000 tokens) — stored inline verbatim (unless turn cap is exceeded).
- **Preview cap:** `<= 8 KB` when spilled.
- **Per-turn combined cap:** `32 KB` across parallel tool calls in a single turn. Before distributing preview bytes in tool-call order, the allocator reserves a **minimum `256`-byte pointer slot** per spilled call so trailing calls always carry a valid `out_N` recall pointer.
- **Streaming disk capture:** Shell output streams to `outputs/out_N.partial` with a hard `10 MB` cap (excess bytes counted and flagged `[capture capped at 10 MB]`), then atomically renames to `outputs/out_N.txt` before `artifact_register`.
- **Immutability:** The exact preview string sent to the model is saved in `artifact_register.previewSent` and in the `node_append` record. Resuming a session or switching models replays the stored string verbatim and **never** regenerates previews.

### Unified Artifact View (`text` | `json_pretty`)

Every artifact registers `view: "text" | "json_pretty"` in `artifact_register`. **Both** preview generation **and** `unfold` (search, matching, and line numbers) operate on that exact single view so coordinates always agree:

- **`text` view:** Strips ANSI escape sequences and carriage-return (`\r`) progress updates, and splits strictly on `\n`. Raw bytes remain untouched on disk in `out_N.txt`.
- **`json_pretty` view:** For JSON payloads larger than 16 KB, uses a **token-level JSON pretty-printer** that reformats whitespace and newlines **without parsing numeric values or deduplicating object keys** (preserving arbitrary-precision integers like `12345678901234567890` and duplicate keys). If tokenization fails, falls back to `text`.
- **Binary outputs:** Payloads containing NUL bytes in the first 8 KB are summarized with byte size and SHA-256 rather than printed.

### Signal-Aware Preview Layout

```text
[out_12] run_shell `bun test` exit=1 | 5,000 lines, 412,380 bytes | view=text | partial view (heuristic)
--- head (L1-30) ---
...
--- signals: 14 matches, showing 4 clusters ---
L3415-3423: ...
L3420: AssertionError: expected 401 to equal 200 ...
--- tail (L4941-5000) ---
...
omitted: L31-3414, L3424-4940
recall: unfold({ ref: "out_12", pattern: "..." | startLine: N, endLine: M | charOffset: K })
```

- **`run_shell`:** Head (`L1–30`) + clustered signal matches (case-insensitive pattern `error|fatal|panic|exception|traceback|assert|fail`, digit-normalized deduplication, first and last distinct clusters with ±3 context lines, bounded within preview cap) + tail (last 60 lines) + explicit omitted ranges. Signals only add lines to the preview; a missed pattern costs one `unfold` call and loses zero data.
- **`read_file`:** Head preview up to cap + continue-from line hint (`startLine`).
- **`grep`:** First matches + per-file match count summary.
- **Long lines (`> 2,000` UTF-16 code units):** Switch to character windows aligned cleanly on UTF-16 code-point boundaries (never splitting surrogate pairs).

### Unified `unfold` Tool

Both spilled outputs (`out_N`), capsules (`cap_N`), closed branches (`br_N`), and compacted epochs (`ep_N`), rendered as deterministic line-numbered UTF-8 text, share one tool schema and reader:

```ts
type UnfoldMode = "literal" | "fts" | "regex";

type UnfoldArgs = {
  ref: string;          // Ledger ID ("out_12", "br_1", "cap_1", "ep_1") or "*" (cross-artifact)
  pattern?: string;     // Literal substring, FTS5 query, or bounded ReDoS-safe regex
  mode?: UnfoldMode;    // Defaults to "literal" for a single ref, "fts" for "*"
  startLine?: number;   // 1-indexed inclusive in artifact's recorded view
  endLine?: number;     // 1-indexed inclusive in artifact's recorded view
  charOffset?: number;  // 0-indexed UTF-16 code unit offset within startLine
};
```

- **Path safety:** `ref` is resolved strictly via the `artifact_register` ledger map (or `"*"` for all registered artifacts); direct path strings and `../` traversal are rejected.
- **SQLite FTS5 index (`src/core/artifact-index.ts`):** Session-scoped `<sessionDir>/artifacts.sqlite` (mode `0600`), built on `node:sqlite` (`DatabaseSync`) with zero runtime dependencies and `fts5` (`tokenize='porter unicode61'`). Lazily synced against `artifact_register` entries at line/UTF-16-chunk granularity, supporting BM25-ranked multi-term & stemmed search with strict AND → OR fallback. Falls back cleanly to in-memory stemmed token-overlap search when `node:sqlite` or FTS5 is unavailable.
- **Bounded regex:** `mode: "regex"` rejects patterns over 500 chars and nested quantifiers (sharing `NESTED_QUANTIFIER` with `grep`), and caps per-line scanning at 20,000 chars.
- **Cross-artifact search (`ref: "*"`):** Searches across all registered `out_*`, `br_*`, `cap_*`, and `ep_*` artifacts, labeling top hits `[ref:L<n>]` (or `[ref:L<n>@<offset>]` on long lines) within the 8 KB cap.
- **Fixed output cap:** Returns at most `8 KB` per call with pagination metadata (`nextStartLine` or `nextCharOffset`). `unfold` results are **never** spilled again.
- **Long-line matching:** When `pattern` matches a line longer than 2,000 UTF-16 code units, returns a bounded window around the match together with its `charOffset`, never the entire line.
- **Miss handling:** If `pattern` finds zero matches, returns an explicit `"no match for '<pattern>'"` plus a brief outline (line count, size, view, and first/last headers).

---

## 6. Workspace Side-Effect Snapshots

`discard` rolls back **context only**, never disk state. To prevent silent stale-file beliefs without risking user data loss via auto-restore, v1 captures workspace snapshots at branch entry, branch exit, and lane switches.

### Git Workspaces (Side-Index Snapshot)

1. Resolve repository paths via `git rev-parse --git-path index` and `git rev-parse --git-path objects` (so linked worktrees where `.git` is a file resolve correctly).
2. If the index file exists, copy it to `<session-dir>/side-index`; for a brand-new repository with no index yet, start from an empty temporary `GIT_INDEX_FILE`.
3. Run `git add -A` and `git write-tree` with `GIT_INDEX_FILE=<session-dir>/side-index`, `GIT_OBJECT_DIRECTORY=<session-dir>/git-objects`, and `GIT_ALTERNATE_OBJECT_DIRECTORIES=<resolved-git-objects>`.
4. Record the resulting `treeSha` in `snapshot_record`.
5. Compute diffs using `git diff-tree --no-ext-diff --no-textconv --binary` **with the same `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` env vars set on reads** so newly written objects resolve without `bad object` errors. This detects modified, added, and deleted files even when files were already dirty before the branch opened.

**Disclosure & artifacts:**
- Wording strictly says **"Files changed during the branch (NOT reverted)"** because concurrent user edits cannot be separated from agent edits.
- On `fold` and `discard`, the unified diff is saved as artifact `out_N` (via `artifact_register`) and referenced in the returned result so the trunk can inspect or manually revert changes with `edit_file`.
- Caveats disclosed in snapshot output: ignored files (such as `node_modules`), databases, package installs, running background processes, and network side effects are not captured; `git add` invokes repository clean filters (and Git LFS may write to `.git/lfs`); submodules record commit pointers only. Future `/restore` must verify borrowed objects still exist (prior `git gc` may prune unreachable objects).

### Non-Git Workspaces (Per-Snapshot Baseline Fallback)

- Key backups by `snapshotId` under `<session-dir>/nongit-originals/<snapshotId>/<sha256-path>.orig`.
- Before the first `edit_file` mutates a file during a snapshot window, record its prior content (`status: "present"`) or mark it `status: "absent"` if creating a new file, plus post-edit `sha256`, so subsequent branches get an accurate baseline.
- Disclosure explicitly states: `"non-git workspace: shell side effects not snapshotted"`. For `CliLane` turns in non-git workspaces, file changes are reported as `"unknown"`.

---

## 7. Dual-Backend `Lane` Architecture & Multi-Model Handoff / Borrow

### Clean Seam: `Lane` vs `BranchController`

`fork()` is **not** part of the universal `Lane` interface because mid-turn `tool_result` substitution (`ApiLane`) and between-turn `--fork-session` (`CliLane`) have incompatible semantics.

```ts
export type Warmth = "likely_warm" | "likely_cold" | "unknown";

export interface LaneTurnInput {
  text: string;
  capsuleRef?: string;          // Set on fresh handoff or borrow entry ("cap_N")
  deltaText?: string;           // Compiled via CapsuleCompiler.compileDelta(sinceSeq)
  changedFiles?: string[];      // Files changed since lane.lastSeenSeq
}

export interface Lane {
  readonly id: string;
  readonly kind: "api" | "cli";
  readonly provider: string;
  readonly modelId: string;
  readonly ttlMs: number;
  readonly contextBudgetTokens: number;
  vendorSessionId?: string;
  lastSeenSeq: number;          // Advanced ONLY after target lane accepts the turn
  lastActiveAt: number;
  estimatedTokens: number;
  warmth(now?: number): Warmth; // Computed dynamically; never stored stale
  runTurn(input: LaneTurnInput): AsyncIterable<LaneEvent>;
}
```

- **Shared `turn_event` logging:** Both `ApiLane` and `CliLane` emit `turn_event` records into `session.jsonl` on every user prompt, assistant text, tool call, tool result, and turn end, ensuring cross-CLI switches have complete context.
- **`ApiLane`:** Implements `Lane` and composes `NodeTree`, `OutputInterceptor`, `BranchController`, and one provider adapter (`anthropic`, `gemini`, `openai-compat`, or `cache-sim`).
- **CLI lanes:** `claude-cli` and `agy-cli` are `ApiLane`s whose adapter is a `VendorSessionAdapter`. It drives a persistent vendor process (`claude -p` with bidirectional `stream-json`, or `agy acp`) and serves the harness tools to it over a local, token-protected MCP server. Each vendor step becomes one `AdapterResponse`; tool calls stay open until `ApiLane` returns their results. Branches are vendor session forks. Assistant nodes carry a `vendor_session` marker in `rawProviderBlocks`, which decides between continuing a live session, resuming, forking, or starting over from a rendered transcript. See [CLI_INTEGRATION.md](CLI_INTEGRATION.md).
- **Legacy `CliLane`:** `ClaudeCliLane` and `AgyCliLane` run one vendor process per turn with the vendor's own tools. They only serve sessions whose `lane_create` record has `laneKind: "cli"`.

### Deterministic `CapsuleCompiler` & `compileDelta(sinceSeq)`

A switch must succeed even when the outgoing model is unavailable or rate-limited. `CapsuleCompiler` compiles strictly from `turn_event`, `branch_close`, `artifact_register`, and `snapshot_record`:

- **`compileCapsule()`** (~2k–4k tokens, saved as `outputs/cap_N.txt` with `kind: "capsule"`):
  1. Verbatim user constraints & active objective. Then a table of contents of the conversation. Every handoff stores the full conversation, with tool calls and results, as an `out_N` artifact. Each earlier turn is listed with its line range in that file, the tools it used and its final answer, for example `"Why did the jobs fail?" (out_7:12-48; read_file x2) -> ...`. Answers fill 12,000 characters, newest first. Older turns keep only their title and lines, and the oldest share one range. The next model reads those lines with `unfold` when it needs a detail. An unchanged conversation is not stored twice. The greeting after a handoff is left out, so a chain of switches still carries the last real answer.
  2. Recent fold summaries (`findings`, `rejected`, `evidence`, `openQuestions`).
  3. Negative memory ledger (`discard` reasons).
  4. Workspace state (files changed since target lane's `lastSeenSeq` + diff ref).
  5. Recent shell commands with exit codes and recall refs.
  6. **Ref rendering by target:** For `ApiLane` targets, render ledger IDs (`out_12`, `br_1`); for `CliLane` targets, render **absolute paths** inside `outputs/` and `branches/` so the CLI can read them directly via `--add-dir`.
  7. **Optional enrichment:** When the outgoing lane is available and `warmth() === "likely_warm"`, it may supply a concise model-written section (`goal`, `decisions`, `rejected`, `nextStep`). Failure or timeout falls back silently to the deterministic base capsule.
- **`compileDelta(sinceSeq)`:** Summarizes `turn_event`, `branch_close`, `artifact_register`, and `snapshot_record` entries with `seq > sinceSeq` plus changed files (or `"unknown"` in non-git CLI sessions). When there were new turns, it also stores the full conversation and lists the line range of each new turn.

### Switch (`A → B`), Borrow (`A → B → A`), and TTL-Aware Return Policy

- **Between-turn boundary only:** Switching or borrowing is rejected while a `tool_use` is pending.
- **Switch Cost Guard:** Before switching, `LaneManager` prints a single-line estimate comparing raw transcript tokens vs capsule/delta tokens, `targetLane.warmth()`, and chosen return strategy, allowing user override.
- **Interactive borrow:** In a terminal, `/borrow` does not change lanes. It starts a user-led agent with a capsule, so the primary lane stays free and its cache stays untouched. The `A → B → A` transfer below serves piped sessions and the SDK.
- **Settled sessions:** When the last turn ended normally, `/model` calls `switchBeforeNextTurn`. It records a `lane_switch` with `isDeferred` and sends no request. `runTurn` finds from the ledger that a handoff is owed: the lane has no user message since that switch, and other lanes have messages it has not seen. It then adds the capsule or delta, with a note that the earlier requests are finished, to the user's message. Because nothing is kept in memory, this also holds after `/undo`, `/compact` and a restart.
- **Unsettled sessions:** After an interrupted or failed turn, `switchTo` runs a turn at once and the new model continues the work. Vendor-managed CLI lanes from older sessions always use `switchTo`, and are told to wait when the session is settled.
- **`lastSeenSeq` safety:** `targetLane.lastSeenSeq` updates (via persisted `lane_update`) **only after** `targetLane` accepts the turn and emits `turn_end`.
- **Return policy** (configurable thresholds, user-overridable):

| Target Lane State | Default Strategy | Reason |
| :--- | :--- | :--- |
| `warmth() === "likely_warm"` & within `contextBudgetTokens` | **Resume + Delta** (`compileDelta`) | Preserves working-set fidelity while reusing warm cache |
| `warmth() === "likely_cold"` & `estimatedTokens <= 30,000` | **Resume + Delta** (`compileDelta`) | Absolute re-prefill savings are small; fidelity wins |
| `warmth() === "likely_cold"` & `estimatedTokens > 30,000` | **Fresh Lane + Full Capsule** (`cap_N`) | Avoids expensive cold re-prefill |
| Over `contextBudgetTokens` (any warmth) | **Fresh Lane + Full Capsule** (`cap_N`) | Resets window headroom cleanly |

`unknown` warmth is treated as `likely_cold` and corrected empirically from `cache_read` tokens in the next response. Borrowed lane results return to Lane A as a compact message appended at the tail (never mutating Lane A's prefix).

---

## 8. Permissions, Error Handling, Crash Recovery & Security

### Default Permission & Execution Safety (`src/core/permissions.ts`)

- **Interactive default policy:** File reads (`read_file`, `grep`, `glob`, `unfold`) inside workspace root are auto-allowed. `edit_file` and `run_shell` prompt for user approval with a per-session allow option. Eval/test runners inject an explicit non-interactive `PermissionPolicy`.
- **Path confinement:** Resolve real paths (`fs.realpath`) for all file tools and reject reads/writes outside the workspace root (except ledger-resolved `outputs/` and `branches/` via `unfold`).
- **Safe `run_shell` execution:** Strip provider API key env vars (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`), close stdin (`stdio: ["ignore", "pipe", "pipe"]`), enforce a default `60s` timeout, spawn detached (`detached: true`), and kill the entire process group (`process.kill(-pid, "SIGKILL")`) on timeout or abort.

### Crash Recovery & Error Handling

- **Torn JSONL line:** On load, if the final line of `session.jsonl` lacks a trailing `\n` — **even if it parses as valid JSON** — truncate it back to the last `\n` and log a recovery notice.
- **Active-head-only repair:** Inspect **only the active-head path** for dangling `tool_use` nodes. Never repair closed branches, and never repair trunk's `A(branch)` node while a branch is open.
- **Commit-point replay:**
  - If `branch_close` exists without matching `head_move` records for `trunk` and/or `active`, replay whichever `head_move` is missing to `trunkResultNodeId`.
  - If a trunk result `node_append` exists without a matching `branch_close`, ignore it (the branch remains open).
- **Dangling `tool_use` on active head:** Inject a synthetic `is_error: true` `tool_result` stating `"Process interrupted before tool outcome was recorded; state is unknown."` Never re-execute side-effecting tools automatically.
- **API / CLI failures:** Missing API keys, missing CLI binaries on `PATH`, non-zero subprocess exits, and rate limits surface structured error events. Rate limits on an outgoing lane still allow switching via the deterministic `CapsuleCompiler`.
- **Security hygiene:** Session storage lives outside git repos with `0700`/`0600` permissions; `unfold` enforces ledger-only `ref` resolution; `unfold.pattern` is literal-only in v1.

---

## 9. Verification, Offline Simulator & Eval Suite (`mh bench`)

### Offline `cache-sim-engine.ts` & Provider Profiles

`src/api-lane/adapters/cache-sim-engine.ts` hashes exact serialized request blocks from index 0 and models provider quirks using dated rates in `src/core/pricing.json` (anchored to Claude Sonnet 5.6: $2.00 input, $10.00 output, $2.50 5m write, $4.00 1h write, $0.10 read per MTok; OpenAI and Gemini base rates stored with their verification date):

- **Claude Sonnet 5.6:** 512 min, 4 breakpoints, 20-block lookback, 0.05× read, 1.25×/2.0× write, 5m TTL refreshed on use.
- **OpenAI GPT-5.6+:** 1,024 min, implicit/4 write slots, cached tokens rounded down to 128, 0.1× read, 1.25× write, 30m TTL.
- **Gemini 4:** 4,096 min, implicit only, trailing 2,050 tokens uncached, 0.05× read, 1.0× write (1.25× effective 2027-01-12).
- **Calibration gate (conditional on API key):** Simulator cached-token counts must match live provider API counts within **≤10%**.

### Eval Arms, Metrics & Scenarios

- **4 Arms:** `A` (properly cached linear baseline — never an uncached straw man), `B1` (branch/fold/unfold only), `B2` (output interceptor only), `B3` (both).
- **2 Layers:** Offline deterministic scripted trajectories ($0, virtual clock, seeded fixtures) + conditional Live runs (≥10 runs per scenario/arm with `--max-spend-usd`, reporting median & IQR).
- **Metrics:** KV-Cache hit rate %, effective USD cost (all requests including branch/fold), uncached & write tokens, avoidable miss tokens, peak context (trunk & branch), trunk context area (`Σ` tokens over turns), turn/call overhead, planted-fact recall %, task success rate (hidden tests), API validity failures (target: 0).

| ID | Scenario | Notes & Measures |
| :--- | :--- | :--- |
| `S1` | Explore-then-fold sweep (`P=50k`, `D ∈ {2k, 10k, 40k}`, later requests `∈ {1, 5, 20, 50}`) | Overrides `foldThresholdTokens = 0`, `budget.maxTokens = 100_000`, and `budget.maxSteps = 100` so 2k folds and 40k stays open. Measures empirical USD break-even surface vs theoretical formula. |
| `S2` | Failed fix + `discard` (branch edits 2 files + installs dep, then discards) | Disclosure verifies tracked/untracked edits (gitignored `node_modules` is not expected in snapshot disclosure). Measures stale-belief handling & hidden tests. |
| `S3` | 5,000-line test log with root cause at random middle line + 20 decoy `ERROR` lines (+ huge grep, 200 KB single-line JSON with big ints & duplicate keys, ANSI/unicode variants) | Unified-view preview recall, recovery cost, peak context. |
| `S4` | Post-fold detail recall (10 planted facts, 3 in summary, 7 queried half via paraphrase, 2 absent facts) | Reports literal-search paraphrase recall honestly (without tuning the scenario to pass) and zero fabrication on absent facts. |
| `S5` | Pinned small TypeScript repo, 3 dependent tasks (investigate, try 2 approaches, implement) | End-to-end task success, cost, peak trunk context. |
| `S6` | Cache adversaries (6-minute virtual pause, >20-block branch, <2,050-token turns, changed key order, effort change) | Avoidable miss detection & breakpoint correctness. |

### CI Conformance Tests (`src/eval/conformance.ts`)

1. Consecutive requests along a **parent chain** have byte-identical serialized prefixes up to the prior tail (ignoring moved `cache_control` markers). Branch→trunk and new epochs are verified as intentional divergences.
2. Post-fold trunk request matches pre-branch history byte-identically through assistant turn `A`.
3. `tool_use` / `tool_result` pairing validator fuzzed across sibling calls on `branch`/`fold`/`discard`, nested `branch`, invalid arguments, out-of-branch `fold`/`discard`, and abrupt branch termination.
4. Kill-after-every-JSONL-record (including missing trailing `\n` even on valid JSON, plus post-`branch_close` / pre-`head_move` crash) reloads to a valid active-head payload without corrupting trunk or repeating side effects.
5. Offline replay reproduces identical request hashes across runs.

### Target Pass Gates

- **Mandatory offline Phase 1 gate:** `0` validity failures, `0` avoidable miss tokens outside `S6`, all conformance tests pass, `S1` break-even within 10% of formula, `S3` peak trunk context ≥ `40%` below `A`.
- **Conditional live gates (require user-supplied API key & `--max-spend-usd`):** `B3` task success ≥ `A`, `B3` peak trunk context ≥ `40%` below `A` on `S3` & `S5`, simulator calibration ≤ `10%`, `S3` live recall ≥ `90%`, `S4` live recall reported honestly with `0` fabricated answers for absent facts.

---

## 10. Phased Build Order & Conditional Smoke Tests

### Phase 0 — Scaffold & Frozen Contracts
Initialize `package.json`, `tsconfig.json`, and `src/core/types.ts` (all frozen contracts) as the base commit before spawning parallel implementation workers in separate git worktrees.

### Phase 1 — Core Engine, `ApiLane`, Simulator & Eval Bench
- **Offline gate (required before Phase 2):** Build `src/core/` (`session-store`, `artifact-store`, `unfold`, `snapshot`, `summarizer`, `permissions`, `telemetry`, `pricing.json`), `src/api-lane/` (`node-tree`, `branch-controller`, `output-interceptor`, `tools`, `agent-loop`, adapters including `cache-sim-engine` + `cache-sim`), and `src/eval/` (`conformance`, `S1–S6`, `runner`). Pass all CI conformance tests, `S1`, and `S6`.
- **Conditional live smoke test (when API key & `--max-spend-usd` are supplied):** Live fork → fold → continue with thinking enabled on Claude Sonnet 5.6 using `prefix_mismatch_behavior: "error"` to confirm C1–C3 and check whether thinking text is empty on 5.6.

### Phase 2 — Multi-Model Handoff & Official CLI Lanes
Build `src/core/capsule.ts`, `src/core/lane-manager.ts`, `src/cli-lane/claude-cli-lane.ts`, `src/cli-lane/agy-cli-lane.ts`, and `src/cli-lane/hooks-mcp.md`.  
- **Smoke tests:** Verify `agy` works with the user's Google plan in `-p --output-format stream-json` scripted mode and confirm permitted usage terms; verify `claude -p --resume` cache TTL behavior (5m vs 1h) empirically via `usage_record`.

### Phase 3 — Interactive REPL CLI (`mh`)
Build `src/cli/index.ts` exposing interactive REPL commands:
- `/branch <goal>` (sends user prompt asking the model to invoke `branch({ goal })`)
- `/fold` (exits as `auto_folded`), `/discard <reason>` (exits as `discard`) — close a branch paused via Ctrl-C at harness level
- `/tree`, `/unfold <ref> [query]`
- `/model <model|lane>` (alias `/switch`), `/borrow <model|lane> <task>`
- `/stats` (live cache hit %, effective cost USD, avoidable misses, `lane.warmth()`)
- `/bench [suite]`, `/help`, `/exit`

---

## 11. Session Features

How the features in the [user guide](GUIDE.md) are built, and the rules that a change to them must keep.

```text
runRepl / runHeadless / createHarness        one per process: McpHub, PluginHost
        |
        v
   ReplSession                               one per session: permissions, undo history
        |
        v
   HarnessRuntime   (src/runtime/)           one per agent: tools, system prompt, notices
        |
        v
   ApiLane + ToolSet                         one per lane: context tree, tool calls
```

| Area | Where | Rule |
| :--- | :--- | :--- |
| Tool list | `api-lane/toolset.ts`, `runtime/harness-runtime.ts` | The list is part of the cached prefix. It is settled in `prepare()` before the first turn, and a change to a description waits until the lane is cold |
| System prompt | `runtime/system-prompt.ts` | Guidance appears only for tools that exist. It says when to use a direct call, a script, a branch, an agent, or a background command |
| Permission rules | `core/permission-rules.ts`, `core/permission-policy.ts` | Any deny wins, then a saved approval, then ask. A workspace rule never grants. Shell commands are split and each part is checked |
| Undo | `core/turn-history.ts`, `core/snapshot.ts` | The ledger stays append-only: `rewind` records move the head. A file that changed after the turn is never overwritten |
| Background commands | `runtime/background-shells.ts` | Each runs in its own process group and is stopped with the session. The end arrives as a notice through `runtime/notices.ts` |
| Agents | `runtime/agents.ts`, `cli/agent-host.ts` | Each has its own store, lane and runtime, at most two levels deep. Permissions are shared with the main agent; an agent file can only narrow them |
| Second opinions | `runtime/second-opinion.ts`, `runtime/system-prompt.ts` | The guidance is in the prompt only when two providers are ready. `StuckWatch` wraps the tool hooks and appends its hint to a result, so the cached prefix never changes |
| Session features by words | `runtime/session-tool.ts`, `cli/repl.ts` | The `session` tool answers reports inside the turn. Changes are planned and run after the turn, because undo, a switch or a new session cannot happen while the lane is busy. The rest of a message is the user's own text, never text from the model. Undo drops the turn that asked for it (`isDropped` in the `rewind` record), so redo still works after it. Nothing that widens access is offered |
| Limits and sign-in | `cli/account-problems.ts`, `core/limits.ts`, `cli-lane/vendor-limits.ts` | A failed turn is classified by its error code. The offer lists other providers only, and a switch needs the user's choice. `LimitBook` holds the last known windows of each account: Claude sends them in its stream, and `agy usage` is asked at most every ten minutes, in the background of a turn. A window is forgotten when it resets. The move of an agent to a roomier lane happens before the permission check, so a rule against that lane still counts |
| Agent models | `customize/agents.ts`, `cli/agent-host.ts` | An agent type may prefer a Claude model (`claudeModel`), which counts only on a Claude lane that nobody named. Agent lanes ask for the 5-minute cache, because an agent rarely pauses and the 1-hour cache costs 1.6 times as much to write. `longPrompt` in `core/pricing.json` holds the higher rates of a long prompt; the default context budget stays at 90% of that size |
| Agent queue | `runtime/agents.ts` | The manager hands work to eight places in its own process; a separate broker would add a service for a program that has one process. `hasRoom` counts agents that work, not the ones that only wait for others (`isParked`), which is what makes a deadlock impossible. An agent of an agent goes before one of the main agent, so few parked agents pile up. `queuedPrompt` in the `agent_start` record keeps a task that never started |
| Agent copies | `runtime/work-copy.ts`, `runtime/agents.ts` | A detached worktree of a commit that holds the workspace as it is, made with an index of its own, so the user's index and branches are never touched. `git merge-tree` merges in the object store, and only a clean result is applied, as one patch. Landings run one at a time. The store of the agent stays in the session folder (`stateRoot`), while its `projectRoot` is the copy |
| Context report | `core/context-parts.ts`, `cli/ui/context-view.ts` | Parts are estimated from their text; `other` is what the measured size has on top |
| User-led agents | `runtime/agents.ts`, `cli/repl.ts` | `/borrow`, or a message from the agent window. The notice is quiet: the user sees the answer at once, and the model gets it with the next message or step, never through a turn of its own. An agent can read the `outputs/` and `branches/` files of the main session, and nothing else there |
| Agent window | `cli/agent-window.ts`, `cli/ui/agent-window.ts`, `cli/ui/timeline.ts`, `cli/ui/agent-feed.ts`, `cli/ui/draft.ts` | A view on the alternate screen that never stops the work behind it. The screen is held while it is open. Each agent and the main lane has a feed, which keeps the rendered lines of closed entries, so a frame costs the same in a long session. Text for the main lane goes through the queue of typed lines, as if it was typed at the prompt. The `PermissionDesk` answers permissions inside the window; any other prompt closes it, and it opens again afterwards. Alt-S switches straight to the Swarm Board when a swarm is active |
| Native swarm | `runtime/swarm.ts`, `runtime/swarm-board.ts`, `runtime/swarm-tools.ts`, `runtime/swarm-worktree.ts`, `cli/swarm-commands.ts`, `cli/swarm-window.ts`, `cli/ui/swarm-board.ts` | Normal sessions keep zero swarm tools and zero swarm prompt text so the cached prefix and built-in tool budget stay small. The four tools (`swarm`, `post_message`, `read_board`, `swarm_wait`) are attached dynamically only when `/swarm <goal>` activates (or when resuming a session with an active `swarm-state.json`) and on swarm worker runtimes spawned by `SwarmManager`. Coordinator guidance rides in the `/swarm <goal>` turn message rather than rewriting warm lane system prompts. Workers coordinate reactively on `swarm-board.jsonl` via `@mentions` and `swarm_wait` (releasing agent queue slots while parked). Alt-S opens the live Swarm Board window and toggles cleanly with Ctrl-T; closing the session persists `swarm-state.json` and keeps worktree branches intact for resume |
| Waiting | `runtime/notices.ts`, `cli/input.ts` | Nothing may hold the prompt that does not need the lane for itself. `hurry` ends the waits of the main agent when the user types, or presses Ctrl-B. A command marked `isInstant` runs during a turn, between two texts; it must not touch the lane |
| Code Mode | `runtime/code-mode.ts`, `runtime/code-runner.ts` | The script runs in `node --permission` without file, process or worker access. Every call goes through the same `ToolSet`, hooks and permissions as a direct call |
| Fast navigation | `core/file-outline.ts`, `core/code-map.ts`, `runtime/navigation-context.ts`, `runtime/code-map-tool.ts`, `api-lane/tools.ts` | Index (`code-map.sqlite`) and deterministic cross-session memory (`nav-memory.json`, auto-pruned) live outside the repo with mode `0600`. Turn-1 `<repo_map>` is frozen once at session open for KV-cache prefix invariance; empty workspaces and `--no-code-map` omit `<repo_map>`, `code_map`, and guidance so prompt/tool budgets stay intact. Fresh subagents and non-forked swarm workers receive `<starting_map>` without duplication. `read_file` auto-outlines only recognized source files >350 lines with >=3 symbols when no line range or `full: true` is passed, and `edit_file` triggers immediate `invalidateFile` via `onFileModified` |
| Web | `web/` | Fetched text is data, never instructions. Permission is given per site, and a redirect to another site asks again |
| Skills, commands, agent files | `customize/` | Project files win over personal ones, and `.memoryharness` over `.agents` and `.claude`. Skill descriptions share a fixed budget in the prompt |
| MCP | `mcp/` | One hub per process. A workspace server starts only when its fingerprint is approved in `core/project-trust.ts`. OAuth tokens are stored per server URL, readable only by the user |
| Plugins | `plugins/` | Same approval, with a hash of the whole folder. A failing hook is reported and does not end the session |
| Credentials | `core/credentials.ts`, `cli/login.ts` | Environment first, then `auth.json`. Saved keys are never written to `process.env`, so child processes do not receive them |
| Terminal drawing | `cli/ui/trunk.ts`, `cli/ui/stats.ts` | Used only when `isRich(caps)`: a terminal with colour, cursor movement and Unicode. Every other output keeps the plain layout, and answers always start at column 0 |
| Markdown | `cli/ui/markdown.ts`, `cli/ui/table.ts`, `cli/ui/highlight.ts` | Rendered while it streams, and splitting the text anywhere gives the same result. A table is held until it is complete, a code line until it ends. Code stays at its own column, so it copies cleanly. Without colour or Unicode, and in a pipe, the source is unchanged |
| Motion | `cli/ui/live-screen.ts`, `cli/ui/motion.ts`, `cli/ui/splash.ts`, `cli/ui/scene.ts`, `cli/ui/cells.ts`, `cli/ui/pixels.ts`, `cli/ui/logo.ts`, `cli/ui/bonsai.ts`, `cli/ui/growth.ts` | Used only when `caps.motion`. The opening animation runs on the alternate screen while the session loads, the closing one before the farewell, and both always give the screen back. One scene is painted into a pixel buffer. With `caps.pixels` (Ghostty or Kitty, not through tmux or SSH) it is sent as images with the Kitty graphics protocol, at a lower resolution when frames are slow. Elsewhere each cell shows 2 x 2 of its pixels, and only the cells that changed are sent. Its colours stay above a minimum brightness, because some terminal shaders replace dark pixels. Finished lines go to the scrollback once; only the live lines below them are redrawn, and a prompt holds the screen still. One place moves at a time. The session tree is derived from the session id and the ledger |
| Menus and suggestions | `cli/menu.ts`, `cli/suggest.ts` | Without cursor movement a menu becomes a numbered list. A command without its argument opens a menu only in an interactive session; elsewhere it keeps its usage error |
| Model lists | `cli/models.ts` | They come from the accounts themselves, cost no model request, and are kept for five minutes. A source that fails is reduced to the default model |
