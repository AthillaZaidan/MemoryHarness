# MemoryHarness v1 Design Specification

**Date:** 2026-12-22  
**Status:** Draft for review (decisions locked; implementation pending approval)  
**Runtime:** TypeScript (ESM), Bun 1.4+ primary runtime, Node 26+ compatible  
**CLI Name:** `mh`

---

## 1. Overview & Scope

`MemoryHarness` is a local coding agent harness built from scratch in TypeScript. It targets four concrete problems identified in 2025–2026 harness engineering literature and production coding agents:

1. **Context Rot:** Linear histories accumulate dead-end searches, failing stack traces, and redundant file reads, diluting attention across active instructions and triggering self-conditioning loops.
2. **KV-Cache Prefix Invalidation & Double-Tax Compaction:** Prefix caching requires exact byte-for-byte matches from token index 0. Editing, summarizing, or pruning earlier turns destroys downstream KV-Cache entries while also paying summarization compute.
3. **Oversized Tool Output Bloat:** Unbounded command logs, grep dumps, and large JSON payloads rapidly saturate the context window. Editing them retroactively busts KV-Cache; truncating them destructively loses root-cause errors (such as mid-log failures).
4. **Multi-Model Switch Penalties:** KV-Cache is physically isolated per model and provider. Switching models mid-session (same-provider or cross-provider) typically triggers a raw 100k+ token transcript dump, and borrowing a stronger model temporarily corrupts or expires the primary model's warm cache.

### In Scope (v1) vs Deferred (v2+)

| Area | In Scope (v1) | Deferred (v2+) |
| :--- | :--- | :--- |
| Context structure | Append-only immutable node tree (`ApiLane`), API-valid `tool_use`/`tool_result` divergence, single-level branches | Nested branches (branch inside branch) |
| Branch exits | `fold`, `inline` (small successful folds only), `discard` (with required `reason`), `auto_folded` (budget/fallback) | RL-trained folding policies (`FoldGRPO`) |
| Workspace side effects | Git side-index snapshot + exact disclosure + patch artifact; non-git original-file backup + `sha256` | Interactive `/restore <branchId>` rollback; git worktrees |
| Oversized tool outputs | Single-budget pre-history interceptor, spill-to-disk, signal-aware preview stored verbatim, 32 KB turn cap, 10 MB stream cap | SQLite FTS5 (`unicode61` + `trigram`) search index; command-specific log filters (`rtk`/`tokf` style); Code Mode sandbox |
| Recall | Unified `unfold` tool backed by session ledger, literal substring search, bounded 8 KB line/char windows | Semantic/embedding search; regex engine (ripgrep binding) |
| Direct API backends | Anthropic Direct API, Gemini Direct API (`generateContent`), OpenAI-compatible API (Ollama/OpenRouter), Offline `CacheSimAdapter` | Cache keep-alive pings; server-side compaction adapters |
| Official CLI backends | `ClaudeCliLane` (`claude` v2.1.353) and `AgyCliLane` (`agy` v1.6.1) via `-p --output-format stream-json --resume` | CLI `--fork-session` exposed in shared `Lane` interface |
| Multi-model handoff | Deterministic `CapsuleCompiler` + optional model-written enrichment; `LaneManager` with TTL-aware return & Switch Cost Guard | Cross-model latent KV transfer (requires GPU tensor access) |
| Safety & verification | Pairing validator, prefix-diff conformance tests, JSONL crash recovery tests, 4-arm eval suite (`S1–S6`) | Independent read-only MEA auditor; formal verification (`vHarness`); automated Meta-Harness optimization; cross-session stale `AGENTS.md` decay |
| Interface | Interactive REPL CLI (`mh`) with slash commands and `mh bench` | Split-pane TUI (Ink/React) |

---

## 2. Architecture & Module Layout

The shared core owns persistence, artifacts, snapshots, capsules, lane switching, and telemetry. The **append-only node tree and mid-turn branching live strictly inside `src/api-lane/`**, keeping `src/cli-lane/` free of leaky assumptions about vendor-managed transcripts.

```text
                       ┌──────────────────────────────────────────┐
                       │         src/cli/ (REPL: `mh`)            │
                       │ /switch /borrow /branch /fold /discard   │
                       │ /tree /stats /bench /help /exit          │
                       └────────────────────┬─────────────────────┘
                                            ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│                 src/core/ (Shared Backend-Agnostic Core)                     │
│  Lane interface • LaneManager (TTL-aware return + Switch Cost Guard)         │
│  CapsuleCompiler • SessionStore (JSONL + lock) • ArtifactStore • unfold()    │
│  WorkspaceSnapshot (git side-index / non-git backup) • Telemetry + pricing   │
└──────────────────┬──────────────────────────────────────┬────────────────────┘
                   │                                      │
                   ▼                                      ▼
┌────────────────────────────────────┐   ┌─────────────────────────────────────┐
│        src/api-lane/               │   │         src/cli-lane/               │
│ • ApiLane (composes BranchCtrl)    │   │ • ClaudeCliLane (`claude` v2.1.353) │
│ • NodeTree (verbatim native blks)  │   │ • AgyCliLane (`agy` v1.6.1)         │
│ • OutputInterceptor (pre-history)  │   │ • Optional hook/MCP bridge docs     │
│ • AgentLoop + static 9 tools       │   │ • Subprocess stream-json driver     │
│ • Adapters: anthropic, gemini,     │   │   (never edits vendor transcripts)  │
│   openai-compat, cache-sim         │   └─────────────────────────────────────┘
└──────────────────┬─────────────────┘
                   │
                   ▼
┌────────────────────────────────────┐
│        src/eval/ (`mh bench`)      │
│ • CacheSimAdapter (exact hashing)  │
│ • 4 Arms: A, B1, B2, B3            │
│ • Scenarios: S1–S6 + Conformance   │
└────────────────────────────────────┘
```

### Directory Map

```text
src/
  core/
    types.ts              # JSONL record unions, Canonical IR views, Lane interface
    session-store.ts      # Append-only session.jsonl reader/writer, session.lock, crash recovery
    artifact-store.ts     # Ledger-indexed outputs/out_N.txt and branches/br_N.txt
    unfold.ts             # Unified literal-search & line/char-window reader
    snapshot.ts           # Git side-index tree snapshots + non-git original-file fallback
    capsule.ts            # Deterministic CapsuleCompiler + optional model-written summary
    lane-manager.ts       # Model-pinned lanes, TTL-aware return policy, Switch Cost Guard
    telemetry.ts          # Per-request usage, effective USD cost, avoidable-miss detector
    pricing.json          # Dated per-provider token pricing & cache multiplier table
  api-lane/
    node-tree.ts          # Append-only Map<nodeId, ContextNode> with verbatim provider blocks
    branch-controller.ts  # Fork/fold/inline/discard/auto_folded state machine & pairing invariants
    output-interceptor.ts # Single-budget pre-history spill & signal-aware preview generator
    tools.ts              # 5 coding tools + 4 static context tools (declared from Turn 1)
    agent-loop.ts         # Hand-rolled async loop with budgets and runtime call guards
    adapters/
      anthropic.ts        # Anthropic Messages API + 4 cache_control breakpoints + thinking replay
      gemini.ts           # Gemini generateContent API + verbatim thought signatures
      openai-compat.ts    # OpenAI / OpenRouter / Ollama + developer message + encrypted reasoning
      cache-sim.ts        # Deterministic KV-Cache Simulator adapter (exact serialized block hashing)
  cli-lane/
    claude-cli-lane.ts    # Official `claude` CLI subprocess wrapper
    agy-cli-lane.ts       # Official `agy` CLI subprocess wrapper
    hooks-mcp.md          # Integration guide for optional CLI offload hooks & unfold MCP server
  eval/
    simulator.ts          # Prefix-hash simulator engine + provider quirk profiles
    conformance.ts        # Prefix-diff, tool-pairing fuzzer, crash recovery, replay hash checks
    scenarios/
      s1-breakeven.ts
      s2-discard-side-effects.ts
      s3-mid-log-error.ts
      s4-post-fold-recall.ts
      s5-real-repo.ts
      s6-cache-adversaries.ts
    runner.ts             # 4-arm A/B runner (offline deterministic + live)
  cli/
    index.ts              # `mh` interactive REPL & `mh bench` entrypoint
```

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
  branches/
    br_1.txt             # Derived deterministic render written once at branch close (rendererVersion: 1)
  git-objects/           # Separate GIT_OBJECT_DIRECTORY for side-index snapshots (0700)
  side-index             # Temporary copied GIT_INDEX_FILE used during snapshot capture
  nongit-originals/      # Original contents saved prior to first edit_file in non-git workspaces
```

Directories are created with mode `0700`; files are created with mode `0600`.

### `session.jsonl` Record Schema (`schemaVersion: 1`)

Every line is a self-contained JSON object carrying `{ schemaVersion: 1, seq: number, ts: string, kind: ... }`. `seq` is strictly monotonic (starting at 1).

| `kind` | Purpose | Key Fields |
| :--- | :--- | :--- |
| `session_init` | Fixed session configuration | `sessionId`, `projectRoot`, `isGitRepo`, `systemPromptHash`, `toolsHash`, `rendererVersion: 1` |
| `node_append` | Immutable `ApiLane` tree node | `nodeId`, `parentId`, `laneId`, `epoch`, `role`, `irView`, `rawProviderBlocks`, `provider`, `modelId`, `toolCallIds`, `linkedBranchId?`, `artifactRefs?` |
| `head_move` | Explicit pointer update (never inferred from last line) | `laneId`, `target: "trunk" \| "active"`, `nodeId`, `reason` |
| `branch_open` | Opens a single-level branch | `branchId`, `laneId`, `forkNodeId`, `forkToolUseId`, `goal`, `entrySnapshotId`, `budget: { maxSteps, maxTokens }` |
| `branch_close` | Closes a branch with explicit exit outcome | `branchId`, `laneId`, `exit: "fold" \| "inline" \| "discard" \| "auto_folded"`, `exitSnapshotId`, `diffArtifactRef?`, `renderedRef: "br_N"`, `rendererVersion: 1`, `summary`, `reason?`, `trunkResultNodeId` |
| `lane_switch` | Lane creation, switch, or borrow transition | `fromLaneId?`, `toLaneId`, `mode: "switch" \| "borrow" \| "return" \| "fresh_after_switch"`, `returnStrategy?: "resume_delta" \| "fresh_capsule"`, `capsuleRef?`, `lastSeenSeq`, `snapshotId` |
| `snapshot_record` | Workspace state checkpoint | `snapshotId`, `isGitRepo`, `treeSha?`, `changedFiles?`, `nonGitBackups?` |
| `artifact_register` | Registers `out_N` or `br_N` in ledger | `ref`, `kind: "output" \| "branch" \| "patch"`, `relPath`, `sha256`, `bytes`, `lines`, `tool?`, `command?`, `exitCode?`, `previewSent?` |
| `usage_record` | Actual API or simulator token telemetry | `laneId`, `requestId`, `provider`, `modelId`, `inputUncached`, `cacheWrite`, `cacheRead`, `outputTokens`, `ttftMs`, `costUsd`, `avoidableMissTokens` |
| `epoch_compact` | Explicit trunk overflow compaction boundary | `laneId`, `newEpoch`, `previousHeadNodeId`, `newRootNodeId`, `summary` |

### Durability & Ordering Rules

- **Write-before-reference:** Raw output files (`outputs/out_N.txt`) and derived branch renders (`branches/br_N.txt`) are written via temp file + atomic `rename()` **before** appending the referencing `artifact_register` or `branch_close` record.
- **fsync policy:** Call `fsync()` after `head_move`, `branch_close`, `lane_switch`, and `epoch_compact` records.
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
- The `fold` / `discard` tool call inside the branch receives a synthetic result only in the `inline` outcome (see below); for `fold`, `discard`, and `auto_folded`, the branch stops at that call and its `call_id` never appears in trunk.
- Branch thinking blocks and signatures remain on branch nodes only and are never copied into trunk or `br_N.txt`.

### Solo-Call & Static-Tool Invariants

- **Static tool array from Turn 1:** All 9 tools (`read_file`, `edit_file`, `grep`, `glob`, `run_shell`, `branch`, `fold`, `discard`, `unfold`) are declared in a fixed, deterministic order from Turn 1. Tools are never hidden or swapped per lane, and `tool_choice` is never toggled mid-session (Claude Opus/Sonnet 5.5+ reject forced `tool_choice` and toggling it busts message caching).
- **Fixed session parameters:** `modelId`, `effort`/thinking configuration, system prompt (zero timestamps, zero dynamic `git status`, zero interpolated volatile paths), and tool schemas are locked for the lifetime of an `ApiLane`.
- **Runtime enforcement:**
  - If `branch` arrives with sibling tool calls in the same assistant turn, execute the sibling calls normally and return `is_error: true` for `branch` explaining it must be called alone.
  - Reject nested `branch` calls inside an active branch with `is_error: true`.
  - Reject `fold` or `discard` called on trunk (outside a branch) with `is_error: true`.

### Four Explicit Branch Exit Outcomes

Every closed branch records its outcome explicitly as `exit: "fold" | "inline" | "discard" | "auto_folded"`:

| Outcome | Trigger | `trunkHeadId` Move | Result Placed in Trunk |
| :--- | :--- | :--- | :--- |
| `fold` | Model calls `fold({ findings, rejected, evidence, openQuestions })` and branch size ≥ `foldThresholdTokens` (default `5,000`, configurable per model) | Moves to new `tool_result(call_15, F1)` node whose `parentId` is `A` | Structured summary `F1`, `branchRef: "br_N"`, harness-computed `filesChanged` + optional `diffArtifactRef` |
| `inline` | Model calls `fold(...)` **successfully** and branch size < `foldThresholdTokens` | Moves to the new `tool_result` node **answering the `fold` call** (never leaves `fold` dangling) | `"Branch kept inline (<N> tokens < threshold) — now continuing on trunk."` + harness-computed `filesChanged` |
| `discard` | Model calls `discard({ reason })` (`reason` must be non-empty) | Moves to new `tool_result(call_15, D1)` node whose `parentId` is `A` | Negative memory (`reason`), explicit `"Context discarded. Files were NOT reverted"` + `filesChanged` + patch ref `out_N` |
| `auto_folded` | Branch hits step/token budget (default `15` steps or `40,000` tokens), OR ends on plain `end_turn` / `max_tokens` / refusal / API error | Moves to new `tool_result(call_15, F_auto)` node whose `parentId` is `A` | Harness-generated deterministic summary (commands run, exit codes, files changed, last assistant text, `branchRef: "br_N"`) |

`inline` is **never** permitted for `discard` (failed paths must be removed to prevent self-conditioning) or `auto_folded`.

### Verbatim Native Provider Blocks

- Each `node_append` stores `rawProviderBlocks` verbatim as received from the provider API (preserving Claude thinking block signatures, Gemini `thoughtSignature` parts, and OpenAI `reasoning.encrypted_content` items).
- `irView` (Canonical Event IR) is a **read-only projection** used for `br_N.txt` rendering, `CapsuleCompiler`, telemetry, and cross-provider handoff. Same-provider replay **never** re-serializes native blocks from `irView`.
- String slicing operates on UTF-16 code-point / UTF-8 boundaries (never splitting surrogate pairs). Object keys in serialized tool schemas use deterministic insertion order.

### Provider Caching Profiles (`ApiLane` Adapters)

| Provider | Minimum Prefix | Breakpoint / Layout Strategy | Read / Write Multipliers | Known Quirks |
| :--- | :--- | :--- | :--- | :--- |
| **Anthropic** (`claude-sonnet-5-6`, etc.) | 512 tokens | Explicit `cache_control` (max 4): (1) end of static `system`+`tools`, (2) fork point `A` when inside a branch, (3) previous turn, (4) current tail. (20-block lookback limit.) | 0.05× read; 1.25× (5m TTL) / 2.0× (1h TTL) write | Parallel tool calls count as 1 lookback position. Empty thinking text may occur on 5.5 (5.6 behavior checked in Phase 1 smoke test). |
| **Gemini 4** (`generateContent` API) | 4,096 tokens | Implicit caching only (no explicit breakpoints). Store `functionCall` + `thoughtSignature` parts verbatim. | 0.05× read; 1.0× write (1.25× effective 2027-01-12) | Trailing ≥2,050 tokens always billed at full rate. |
| **OpenAI-compatible** (GPT-5.6+ / OpenRouter / Ollama) | 1,024 tokens | System prompt placed in a `developer` message (never top-level `instructions`, which GPT-6.2+ appends uncached). Replay `reasoning.encrypted_content` when stateless. | 0.1× read (0.05× on select tiers); 1.25× write on GPT-5.6+ | Cached token count rounded down to multiples of 128; 30m default TTL. |

### Trunk Overflow Path (Epoch Compaction)

If the trunk approaches its model context window limit (default trigger: 85% of window), the harness refuses to edit prior nodes. Instead, at a clean between-turn boundary (never mid-`tool_use`), it appends an `epoch_compact` record carrying a deterministic + structured summary (constraints, fold history, negative memory, workspace state, and `br_N`/`out_N` refs) and starts a new root node in `newEpoch = epoch + 1`. All previous epoch nodes remain immutable in `session.jsonl` and retrievable via `unfold`.

---

## 5. Oversized Tool Output Interception & Unified `unfold`

### Single-Budget Pre-History Interceptor

`output-interceptor.ts` intercepts **every** tool output (both success and failure) **before** creating a `node_append` record. One shared budget function governs both truncation and spill-to-disk, eliminating trigger mismatch bugs (such as truncating by line count while only saving past a byte threshold).

- **Inline threshold:** `<= 16 KB` (~4,000 tokens) — stored inline verbatim (unless turn cap is exceeded).
- **Preview cap:** `<= 8 KB` when spilled.
- **Per-turn combined cap:** `32 KB` across parallel tool calls in a single turn, allocated deterministically in tool-call order.
- **Streaming disk capture:** Shell output streams directly to `outputs/out_N.txt` with a hard `10 MB` cap (excess bytes counted and flagged `[capture capped at 10 MB]`).
- **Immutability:** The exact preview string sent to the model is saved in `artifact_register.previewSent` and in the `node_append` record. Resuming a session or switching models replays the stored string verbatim and **never** regenerates previews.

### Signal-Aware Preview Layout

ANSI escape codes and carriage-return (`\r`) progress updates are stripped **in the preview only**; raw bytes are preserved in `out_N.txt`. Binary outputs (NUL bytes detected in first 8 KB) are summarized with byte size and SHA-256 rather than printed.

```text
[out_12] run_shell `bun test` exit=1 | 5,000 lines, 412,380 bytes | partial view (heuristic)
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

- **`run_shell`:** Head (`L1–30`) + clustered signal matches (case-insensitive pattern `error|fatal|panic|exception|traceback|assert|fail`, digit-normalized deduplication so repeated noise collapses, keeping first and last distinct clusters with ±3 context lines, bounded within preview cap) + tail (last 60 lines) + explicit omitted ranges. Signals only add lines to the preview; a missed pattern costs one `unfold` call and loses zero data.
- **`read_file`:** Head preview up to cap + continue-from line hint (`startLine`).
- **`grep`:** First matches + per-file match count summary.
- **Long lines (`> 2,000` chars):** Switch to UTF-8-safe character windows anchored cleanly on code-point boundaries.
- **Valid JSON (`> 16 KB`):** Deterministic structural outline (top-level keys, types, array lengths, sample items). Raw bytes are kept in `out_N.txt`, and line-range recall targets a deterministic pretty-printed view derived on read.

### Unified `unfold` Tool

Both spilled outputs (`out_N`) and closed branches (`br_N`, rendered as deterministic line-numbered UTF-8 text) share one tool schema and reader:

```ts
type UnfoldArgs = {
  ref: string;          // Ledger ID only: "out_12" or "br_1"
  pattern?: string;     // Literal substring match (case-insensitive) in v1 (prevents ReDoS)
  startLine?: number;   // 1-indexed inclusive
  endLine?: number;     // 1-indexed inclusive
  charOffset?: number;  // 0-indexed char offset within startLine for single-line / minified blobs
};
```

- **Path safety:** `ref` is resolved strictly via the `artifact_register` ledger map; direct path strings and `../` traversal are rejected.
- **Fixed output cap:** Returns at most `8 KB` per call with pagination metadata (`nextStartLine` or `nextCharOffset`). `unfold` results are **never** spilled again.
- **Long-line matching:** When `pattern` matches a line longer than 2,000 chars, returns a bounded window around the match together with its `charOffset`, never the entire line.
- **Miss handling:** If `pattern` finds zero matches, returns an explicit `"no match for '<pattern>'"` plus a brief outline (line count, size, and first/last headers).

---

## 6. Workspace Side-Effect Snapshots

`discard` rolls back **context only**, never disk state. To prevent silent stale-file beliefs without risking user data loss via auto-restore, v1 captures workspace snapshots at branch entry, branch exit, and lane switches.

### Git Workspaces (Side-Index Snapshot)

1. Copy `.git/index` to `<session-dir>/side-index`.
2. Run `git add -A` and `git write-tree` with `GIT_INDEX_FILE=<session-dir>/side-index` and `GIT_OBJECT_DIRECTORY=<session-dir>/git-objects` (with `GIT_ALTERNATE_OBJECT_DIRECTORIES=<repo>/.git/objects`).
3. Record the resulting `treeSha` in `snapshot_record`.
4. Comparing entry and exit `treeSha` via `git diff-tree` detects modified, added, and deleted files **even when files were already dirty before the branch opened** (fixing `git status`'s blind spot).

**Disclosure & artifacts:**
- Wording strictly says **"Files changed during the branch (NOT reverted)"** because concurrent user edits cannot be separated from agent edits.
- On `fold` and `discard`, the unified diff is saved as artifact `out_N` (via `artifact_register`) and referenced in the returned result so the trunk can inspect or manually revert changes with `edit_file`.
- Known caveats disclosed in snapshot output: ignored files, databases, package installs, running background processes, and network side effects are not captured; `git add` invokes repository clean filters (and Git LFS may write to `.git/lfs`); submodules record commit pointers only. Note also that future `/restore` must verify borrowed objects still exist (prior `git gc` may prune unreachable objects).

### Non-Git Workspaces (Fallback)

- Before the first `edit_file` mutates a file during a session/branch, save its original content into `<session-dir>/nongit-originals/<sha256-path>.orig` and record the post-edit `sha256`.
- Disclosure explicitly states: `"non-git workspace: shell side effects not snapshotted"`.

---

## 7. Dual-Backend `Lane` Architecture & Multi-Model Handoff / Borrow

### Clean Seam: `Lane` vs `BranchController`

`fork()` is **not** part of the universal `Lane` interface because mid-turn `tool_result` substitution (`ApiLane`) and between-turn `--fork-session` (`CliLane`) have incompatible semantics.

```ts
export type Warmth = "likely_warm" | "likely_cold" | "unknown";

export interface LaneTurnInput {
  text: string;
  capsuleRef?: string;          // Set on fresh handoff or borrow entry
  changedFiles?: string[];      // Files changed since lane.lastSeenSeq
}

export interface Lane {
  readonly id: string;
  readonly kind: "api" | "cli";
  readonly provider: string;
  readonly modelId: string;
  sessionMeta: Record<string, unknown>;
  lastSeenSeq: number;          // Advanced ONLY after target lane accepts the turn
  lastActiveAt: number;
  warmth: Warmth;
  estimatedTokens: number;
  runTurn(input: LaneTurnInput): AsyncIterable<LaneEvent>;
}
```

- **`ApiLane`:** Implements `Lane` and composes `NodeTree`, `OutputInterceptor`, `BranchController`, and one provider adapter (`anthropic`, `gemini`, `openai-compat`, or `cache-sim`).
- **`CliLane`:** Implements `Lane` using official CLI subprocesses:
  - **`ClaudeCliLane`:** Invokes `/Users/athilla/.local/bin/claude` (`v2.1.353`) with `-p --output-format stream-json --resume <id> --model <model> --settings <json>`.
  - **`AgyCliLane`:** Invokes `/opt/homebrew/bin/agy` (`v1.6.1`) with `-p --output-format stream-json --resume <id> --model <model> --settings <json>`. (Google retired AI Pro/Ultra/free tiers from `gemini` CLI on June 18, 2026 in favor of `agy` CLI.)
  - Neither CLI lane parses or rewrites vendor private transcript files. Optional CLI-side output offloading (`PostToolUse.updatedToolOutput` on Claude Code, `overwriteResult` on Antigravity) and an `unfold` MCP server bridge are documented in `src/cli-lane/hooks-mcp.md`.

### Deterministic `CapsuleCompiler`

A switch must succeed even when the outgoing model is unavailable or rate-limited. `CapsuleCompiler` therefore compiles a self-contained ~2k–4k token **Handoff Capsule** deterministically from `session.jsonl`, `artifact_register`, and `snapshot_record`:

1. Verbatim user constraints & active objective.
2. Recent fold summaries (`findings`, `rejected`, `evidence`, `openQuestions`).
3. Negative memory ledger (`discard` reasons).
4. Workspace state (files changed since target lane's `lastSeenSeq` + diff ref `out_N`).
5. Recent shell commands with exit codes and `out_N` / `br_N` recall refs.
6. **Optional enrichment:** When the outgoing lane is available and `likely_warm`, it may supply a concise model-written section (`goal`, `decisions`, `rejected`, `nextStep`). Failure or timeout falls back silently to the deterministic base capsule.

### Switch (`A → B`), Borrow (`A → B → A`), and TTL-Aware Return Policy

- **Between-turn boundary only:** Switching or borrowing is rejected while a `tool_use` is pending.
- **Switch Cost Guard:** Before switching, `LaneManager` prints a single-line estimate comparing raw transcript tokens vs capsule tokens, current lane warmth, and chosen return strategy, allowing user override.
- **`lastSeenSeq` safety:** `targetLane.lastSeenSeq` advances **only after** `targetLane` accepts the turn and emits its completion event.
- **Delta file disclosure:** Every resumed delta automatically includes the list of files changed (via snapshot tree diff) since the target lane was last active.
- **Return policy** (configurable thresholds, user-overridable):

| Target Lane State | Default Strategy | Reason |
| :--- | :--- | :--- |
| `likely_warm` & within context budget | **Resume + Delta** | Preserves working-set fidelity while reusing warm cache |
| `likely_cold` & `estimatedTokens <= 30,000` | **Resume + Delta** | Absolute re-prefill savings are small; fidelity wins |
| `likely_cold` & `estimatedTokens > 30,000` | **Fresh Lane + Full Capsule** | Avoids expensive cold re-prefill |
| Over context budget (any warmth) | **Fresh Lane + Full Capsule** | Resets window headroom cleanly |

`unknown` warmth is treated as `likely_cold` and corrected empirically from `cache_read` tokens in the next response. Borrowed lane results return to Lane A as a compact message appended at the tail (never mutating Lane A's prefix).

---

## 8. Error Handling, Crash Recovery & Security

- **Torn JSONL line:** On load, if the final line of `session.jsonl` fails JSON parsing, truncate it back to the last valid newline and log a recovery notice.
- **Dangling `tool_use`:** If reload reveals a `tool_use` node without a matching `tool_result`, inject a synthetic `is_error: true` `tool_result` stating `"Process interrupted before tool outcome was recorded; state is unknown."` Never re-execute side-effecting tools automatically.
- **API / CLI failures:** Missing API keys, missing CLI binaries, non-zero subprocess exit codes, and rate limits surface structured error events with actionable remediation text. Rate limits on an outgoing lane still allow switching via the deterministic `CapsuleCompiler`.
- **Security hygiene:** Session storage lives outside git repos with `0700`/`0600` permissions (command logs and snapshots may contain secrets); `unfold` enforces ledger-only `ref` resolution; `unfold.pattern` is literal-only in v1 (no regex backtracking DoS).

---

## 9. Verification, Offline Simulator & Eval Suite (`mh bench`)

### Offline `CacheSimAdapter` & Provider Profiles

`CacheSimAdapter` hashes exact serialized request blocks from index 0 and models provider quirks using dated rates in `src/core/pricing.json` (currently anchored to Claude Sonnet 5.6: $2.00 input, $10.00 output, $2.50 5m write, $4.00 1h write, $0.10 read per MTok; OpenAI and Gemini base rates recorded in `pricing.json` with their verification date):

- **Claude Sonnet 5.6:** 512 min, 4 breakpoints, 20-block lookback, 0.05× read, 1.25×/2.0× write, 5m TTL refreshed on use.
- **OpenAI GPT-5.6+:** 1,024 min, implicit/4 write slots, cached tokens rounded down to 128, 0.1× read, 1.25× write, 30m TTL.
- **Gemini 4:** 4,096 min, implicit only, trailing 2,050 tokens uncached, 0.05× read, 1.0× write (1.25× effective 2027-01-12).
- **Calibration gate:** Simulator cached-token counts must match live provider API counts within **≤10%**.

### Eval Arms, Metrics & Scenarios

- **4 Arms:** `A` (properly cached linear baseline — never an uncached straw man), `B1` (branch/fold/unfold only), `B2` (output interceptor only), `B3` (both).
- **2 Layers:** Offline deterministic scripted trajectories ($0, virtual clock, seeded fixtures) + Live runs (≥10 runs per scenario/arm, reporting median & IQR).
- **Metrics:** KV-Cache hit rate %, effective USD cost (all requests including branch/fold), uncached & write tokens, avoidable miss tokens, peak context (trunk & branch), trunk context area (`Σ` tokens over turns), turn/call overhead, planted-fact recall %, task success rate (hidden tests), API validity failures (target: 0).

| ID | Scenario | Measures |
| :--- | :--- | :--- |
| `S1` | Explore-then-fold sweep (`P=50k`, `D ∈ {2k, 10k, 40k}`, later requests `∈ {1, 5, 20, 50}`) | Empirical USD break-even surface vs theoretical formula |
| `S2` | Failed fix + `discard` (branch edits 2 files + installs dep, then discards) | Disclosure accuracy, stale-belief detection, hidden tests |
| `S3` | 5,000-line test log with root cause at random middle line + 20 decoy `ERROR` lines (+ huge grep, 200 KB single-line JSON, ANSI/unicode variants) | Signal-aware preview recall, recovery cost, peak context |
| `S4` | Post-fold detail recall (10 planted facts, 3 in summary, 7 queried half via paraphrase, 2 absent facts) | `unfold` recall, zero fabrication on absent facts |
| `S5` | Pinned small TypeScript repo, 3 dependent tasks (investigate, try 2 approaches, implement) | End-to-end task success, cost, peak trunk context |
| `S6` | Cache adversaries (6-minute virtual pause, >20-block branch, <2,050-token turns, changed key order, effort change) | Avoidable miss detection & breakpoint correctness |

### CI Conformance Tests

1. Consecutive requests in a lane have byte-identical serialized prefixes up to the prior tail (ignoring moved `cache_control` markers).
2. Post-fold trunk request matches pre-branch history byte-identically through assistant turn `A`.
3. `tool_use` / `tool_result` pairing validator fuzzed across sibling calls, nested `branch`, out-of-branch `fold`/`discard`, and abrupt branch termination.
4. Kill-after-every-JSONL-record (including mid-line truncation) reloads to a valid payload without repeating side effects.
5. Offline replay reproduces identical request hashes across runs.

### Target Pass Gates

- `0` API validity failures and `0` avoidable miss tokens outside `S6`.
- `B3` task success rate ≥ `A`.
- `B3` peak trunk context ≥ `40%` below `A` on `S3` and `S5`.
- `S3` and `S4` recall ≥ `90%` live, with `0` fabricated answers for absent facts.
- Cost reported honestly alongside the break-even curve (higher cost on short runs is an expected, valid measurement).

---

## 10. Phased Build Order & Early Smoke Tests

### Phase 1 — Core Engine, `ApiLane`, Simulator & Eval Bench
Build `src/core/` (`types`, `session-store`, `artifact-store`, `unfold`, `snapshot`, `telemetry`, `pricing.json`), `src/api-lane/` (`node-tree`, `branch-controller`, `output-interceptor`, `tools`, `agent-loop`, adapters: `anthropic`, `gemini`, `openai-compat`, `cache-sim`), and `src/eval/` (`conformance`, `simulator`, `S1–S6`, `runner`).  
**Early smoke tests:**
- Verify live fork → fold → continue with thinking enabled on Claude Sonnet 5.6 (confirms C1–C3 and checks whether thinking text is empty on 5.6).
- Run `S1`, `S6`, and CI conformance tests before building Phase 2.

### Phase 2 — Multi-Model Handoff & Official CLI Lanes
Build `src/core/capsule.ts`, `src/core/lane-manager.ts`, `src/cli-lane/claude-cli-lane.ts`, `src/cli-lane/agy-cli-lane.ts`, and `src/cli-lane/hooks-mcp.md`.  
**Early smoke tests:**
- Verify `agy` v1.6.1 works with the user's Google plan in `-p --output-format stream-json` scripted mode and confirm permitted usage terms.
- Verify `claude -p --resume` cache TTL behavior (5m vs 1h) empirically via `usage_record`.

### Phase 3 — Interactive REPL CLI (`mh`)
Build `src/cli/index.ts` exposing interactive REPL commands:
- `/branch <goal>`, `/fold`, `/discard <reason>`, `/tree`, `/unfold <ref> [query]`
- `/switch <model|lane>`, `/borrow <model|lane> <task>`
- `/stats` (live cache hit %, effective cost USD, avoidable misses, lane warmth)
- `/bench [suite]`, `/help`, `/exit`
