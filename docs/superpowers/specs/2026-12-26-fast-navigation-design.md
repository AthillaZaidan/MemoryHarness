# Cold-Start Fast Navigation & Anti-Over-Reading Design (Opsi A + B)

**Date:** 2026-12-26  
**Branch:** `feat/fast-navigation`  
**Status:** Approved for implementation  
**Constraints:** Zero runtime dependencies (`node:` stdlib + built-in `node:sqlite`), Node 26+ & Bun 1.4+ compatible, KV-cache prefix byte-identity, zero accuracy degradation, built-in tools `< 11,300` bytes on empty/default workspaces.

---

## 1. Problem Statement

On cold-start new sessions and freshly spawned subagents/swarm workers — especially on Gemini / `agy-cli` — agents lack an immediate structural map of the codebase and exhibit a strong parallel full-file-reading bias (issuing 10–30+ whole-file reads before making the first edit). This wastes latency, burns cache-write tokens, and crowds the context window.

Goals:
1. Match or beat Claude Code's cold-start navigation speed on **both new sessions and fresh subagents/swarm workers**, across API lanes, `claude-cli`, and `agy-cli`.
2. Store all index and navigation memory **100% automatically outside the repository** (`~/.memoryharness/projects/<project-hash>/`, mode `0600`/`0700`) with zero git clutter and `< 50ms` incremental refresh.
3. **Never sacrifice accuracy:** exact `startLine`–`endLine` coordinates, real-time invalidation on edits, explicit anti-hallucination framing on outlines, and mandatory sandbox benchmark proving accuracy >= baseline / raw `agy`.

---

## 2. Architecture & Module Boundaries

```text
~/.memoryharness/projects/<project-sha256-16>/
  code-map.sqlite       # Incremental polyglot symbol index, import graph, git co-change, FTS5
  nav-memory.json       # Deterministic cross-session task -> edited files memory (auto-pruned)
```

### Module 1: `src/core/file-outline.ts` — State-Machine Polyglot Symbol Scanner
- Zero runtime dependencies (`node:path` only).
- Supported languages: TypeScript/JavaScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), Python (`.py`), Go (`.go`), Rust (`.rs`), Java/Kotlin/C#/C/C++ (`.java`, `.kt`, `.cs`, `.c`, `.cc`, `.cpp`, `.h`, `.hpp`), Markdown (`.md` headings).
- State-machine line scanner tracks single/double/template/raw strings, `//` and `/* ... */` and `#` comments, plus brace depth (`{}`) or indentation depth (Python) so fake declarations inside strings/comments are never indexed and both `startLine` and `endLine` are exact.
- Exports:
  - `FileSymbol`: `{ kind, name, exported, startLine, endLine, signature, parent? }`
  - `FileOutline`: `{ lang, totalLines, imports: string[], reExports: string[], symbols: FileSymbol[] }`
  - `detectOutlineLanguage(relPath): OutlineLanguage | undefined`
  - `extractFileOutline(relPath, content): FileOutline | undefined`
  - `formatFileOutline({ relPath, content, outline, mode: "auto" | "explicit", headLines? }): string`
- Auto-outline accuracy header:
  ```text
  [OUTLINE ONLY — implementation bodies omitted | <relPath> (<N> lines)]
  Read exact lines with read_file({ path, startLine, endLine }) before editing or claiming behavior, or pass full: true.
  ```
  Includes imports/re-exports, full symbol table with `L<start>-L<end>`, and the first 30 lines verbatim.

### Module 2: `src/core/code-map.ts` — Incremental SQLite FTS5 + Graph Index
- Zero runtime dependencies (`node:sqlite` `DatabaseSync` loaded via dynamic import with clean in-memory fallback if unavailable).
- Persisted at `<projectDir>/code-map.sqlite` (`0600`, parent dir `0700`).
- Tables:
  - `meta(key PRIMARY KEY, value)` — `schema_version`, `git_head`, `updated_at`
  - `files(rel_path PRIMARY KEY, mtime_ms, size, lines, lang, imports_json, reexports_json, exports_count, score)`
  - `symbols(id INTEGER PRIMARY KEY, rel_path, kind, name, exported, start_line, end_line, signature, parent)`
  - `co_changes(file_a, file_b, count)` — mined from `git log -n 100 --name-only --pretty=format:---` and cached by `git HEAD` SHA
  - `symbols_fts USING fts5(rel_path, name, signature, kind, tokenize='porter unicode61')`
- Incremental `sync()`:
  - Lists workspace files via `git ls-files -coz --exclude-standard` (fallback directory walk skipping `.git`, `node_modules`, `dist`, `build`, `.next`, `target`, `.venv`, `.memoryharness`).
  - Parallel `lstat` batches; re-parses **only** files whose `(mtimeMs, size)` changed; deletes removed files; recomputes import in-degree centrality + git recency/co-change ranking.
- Real-time `invalidateFile(relPath)`: re-parses a single modified file immediately after `edit_file` succeeds so live queries and subagent spawns never see stale line numbers.
- Queries:
  - `query({ query?, path?, kind?, limit? })`: FTS5 ranked search (strict AND with OR fallback) + optional path prefix / symbol kind filter, enriched with 1-hop `imports`, `importers`, and `coChanges`.
  - `renderRepoMap({ maxBytes = 2600 })`: compact deterministic Turn-1 summary of top-ranked files, key exported symbols with `L<start>-L<end>`, and top co-change clusters.
  - `renderScopedMap({ brief, paths?, maxBytes = 2000 })`: extracts file paths and CamelCase/snake_case/word tokens from a subagent or swarm worker brief, runs FTS5 + direct path match + 1-hop import/co-change expansion, and emits a focused Starting Map with exact line ranges.

### Module 3: `src/runtime/navigation-context.ts` & `src/runtime/code-map-tool.ts`
- **Deterministic Cross-Session Nav Memory (`nav-memory.json`, `0600`):**
  - Records `{ ts, summary, files: string[] }` (max 30 entries) at session close from user prompts + edited files (**zero LLM calls**).
  - Auto-prunes deleted files on load so memory never drifts stale.
- **Frozen Turn-1 Repo Map:**
  - Built once when a session opens and appended via `extraSections` (frozen for the entire session lifetime — **KV-cache prefix stays byte-identical**).
  - Skipped cleanly on empty workspaces (0 indexed source files) or when disabled via `--no-code-map` / `"codeMap": false`.
  - Delivered to **API lanes, `claude-cli`, and `agy-cli`** alike.
- **Pre-Scoped Worker Starting Map:**
  - Injected into fresh subagent prompts (`AgentManager.start`) and non-forked `/swarm` worker briefs (`SwarmManager.addWorker`) as `<starting_map>...</starting_map>` (<= 2 KB) so workers see target symbols and line ranges on Turn 0.
- **Smart `read_file` Auto-Outline Guard (`src/api-lane/tools.ts`):**
  - Adds optional `outline?: boolean` and `full?: boolean` to `read_file`.
  - Triggers Auto-Outline **only** when: `codeMapEnabled` (default `true`), `startLine === undefined && endLine === undefined && !full`, recognized source file, `totalLines > 350`, and `outline.symbols.length >= 3`.
  - Small/medium files (<= 350 lines), non-code files (`.log`, `.json`, `.txt`), explicit `startLine`/`endLine`, and `full: true` always return verbatim text — keeping `S1–S6` benchmarks 100% lossless and untouched.
  - Fires `onFileModified(relPath)` after `edit_file` succeeds to invalidate `CodeMapIndex` immediately.
- **On-Demand `code_map` Tool (`src/runtime/code-map-tool.ts`):**
  - Read-only (`isConcurrencySafe: true`) tool `{ query?, path?, kind? }` backed by `CodeMapIndex.query()` (output capped at 8 KB).
  - Attached in `HarnessRuntime` only when `codeMapEnabled` AND the workspace has `>= 1` indexed source file (preserves `< 11,300` byte built-in tools test on empty workspaces).

### Module 4: `src/eval/nav-bench.ts` — Offline & Live Head-to-Head Sandbox Benchmark
- Generates a realistic self-contained TypeScript sandbox repository in a temp dir (~35 source files, including multiple 500–800 line files, realistic multi-hop imports, git history with co-change commits, and hidden verification tests) with 4 concrete tasks (deep bug fix in large file, 3-file co-change feature, cross-module symbol bug, subagent-style scoped task).
- **Offline mode** (runs in `bun test` / CI, $0, < 2s):
  - Verifies cold/warm index latency, 100% exact symbol `startLine`/`endLine` accuracy, Starting Map top-5 target recall, and Auto-Outline token/byte savings vs raw full-file read.
- **Live mode** (`mh bench-nav --live --arms agy-raw,mh-baseline,mh-fast-nav [--model <id>] [--json]`):
  - Runs identical sandbox tasks on real `agy` CLI (`agy-raw`), `mh --lane agy-cli --no-code-map` (`mh-baseline`), and `mh --lane agy-cli` (`mh-fast-nav`), checking hidden tests for **Accuracy %**, plus **Read Calls**, **Bytes/Tokens Read**, **Time-to-First-Edit**, and **Total Latency**.

---

## 3. Testing & Verification Plan

- `tests/file-outline.test.ts` — polyglot scanner accuracy (strings/comments traps, exact `startLine`/`endLine`, TS/JS/Python/Go/Rust/Markdown, auto-outline formatting)
- `tests/code-map.test.ts` — incremental SQLite FTS5 sync, `(mtimeMs, size)` cache hit speed, real-time `invalidateFile`, import centrality + git co-change ranking, `renderRepoMap`, `renderScopedMap`, in-memory fallback
- `tests/fast-navigation.test.ts` — Smart `read_file` Auto-Outline (>350L vs <=350L vs `full:true` vs `outline:true` vs `.log`/`.json`), `code_map` tool, Turn-1 frozen map & KV-cache prefix stability, `nav-memory.json` auto-pruning, subagent/swarm Starting Map injection, `--no-code-map` flag, and `tests/customize.test.ts` budget check
- `tests/nav-bench.test.ts` — offline sandbox benchmark gates + CLI flag validation
- **Live Sandbox Benchmark Run** on this machine comparing `agy-raw` vs `mh-baseline` (`--no-code-map`) vs `mh-fast-nav`!
