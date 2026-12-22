# MemoryHarness

MemoryHarness is a local coding agent harness, written from scratch in TypeScript. It keeps long sessions small and cheap by controlling what enters the model's context and never rewriting what is already there. It has no runtime dependencies.

`mh` is its interactive command line. It drives models through their APIs (Anthropic, Gemini, OpenAI-compatible) or through the official `claude` and `agy` CLIs, and can move a session between them.

## The four problems it solves

| Problem | What goes wrong | What MemoryHarness does |
| --- | --- | --- |
| Context rot | Dead ends, stack traces and repeated reads pile up and distract the model | The model explores in a **branch**. Only a summary (`fold`) or the reason it failed (`discard`) returns to the main conversation, called the trunk |
| KV-cache invalidation | Editing or compacting earlier turns makes the provider process them again at full price | History is an append-only tree. A branch splits off at a tool result, so everything before it stays byte-identical and cached |
| Oversized tool output | One large log fills the context, and cutting it can hide the real error | Outputs over 16 KB go to disk **before** they enter history. The model sees a preview of up to 8 KB and searches the rest with `unfold` |
| Switching or borrowing models | Another model needs the whole transcript, and the first model's cache can expire meanwhile | A compact handoff **capsule** or delta replaces the transcript. `/switch` and `/borrow` show the estimated cost first |

Discarding a branch drops it from context only. It never reverts files; the model is told which files changed.

If a conversation still grows past its budget (120,000 tokens by default), an API lane stores the full history as an artifact and starts a new context from a summary.

## Quickstart

You need [Bun](https://bun.sh) 1.4 or later and `git`.

```sh
bun install
bun run typecheck
bun test
bun run bench    # offline evaluation: no network, no API key, no cost
bun run start    # interactive session on the offline simulator
```

`bun run start` opens the `sim` lane, which gives canned replies so you can try the commands safely. To use a real model, choose a lane:

```sh
ANTHROPIC_API_KEY=... bun run start --lane anthropic
bun run start --lane claude-cli --dir ~/code/my-project
bun run start --session <id>    # resume a session in the same workspace
```

| Lane | Needs | Default model |
| --- | --- | --- |
| `sim` | nothing | `claude-sonnet-5-6` (simulated) |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-5-6` |
| `gemini` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-4` |
| `openai` | `OPENAI_API_KEY` | `gpt-5-6` |
| `claude-cli` | `claude`, signed in | `claude-sonnet-5-6` |
| `agy-cli` | `agy`, signed in | `gemini-4-neon-high` |

Change the model with `--model <id>`. For OpenRouter, Ollama or another compatible server, set `OPENAI_BASE_URL`; OpenRouter reads `OPENROUTER_API_KEY`.

### Node 26

The command line also runs directly on Node 26 or later, with no build step:

```sh
node src/cli/index.ts --help
node src/cli/index.ts bench
```

The benchmark gives the same numbers on Node but takes longer: about 70 seconds instead of 7 on the machine used for the results below. The tests need Bun.

## Commands in `mh`

| Command | What it does |
| --- | --- |
| `/branch <goal>` | Ask the model to explore a goal in a branch (API lanes only) |
| `/fold` | Close a paused branch with an automatic summary |
| `/discard <reason>` | Drop a paused branch and record why; files stay as they are |
| `/tree` | Show each lane's trunk, branches, outcomes and recall refs |
| `/unfold <ref> [query]` | Read or search a stored artifact: `out_N`, `br_N`, `cap_N` or `ep_N` |
| `/switch <lane\|model> [--fresh\|--resume]` | Hand the session to another lane, after showing the estimated cost |
| `/borrow <lane\|model> <task>` | Get one answer from another lane, then return |
| `/stats` | Show cache hit rate, cost, tokens, peak context and lane warmth |
| `/bench [S1,S2...]` | Run the offline evaluation suite |
| `/help` | List the commands |
| `/exit` | Close the session |

- To pick a lane and a model together, write `<lane>:<model>`, for example `/switch anthropic:claude-opus-5-6`.
- Ctrl-C stops the current turn. Inside a branch it pauses the branch, and you can continue, `/fold` or `/discard` it.
- On API lanes, `mh` asks before every file edit and shell command. CLI lanes use the vendor's own permission mode, which accepts file edits by default.

## Benchmark

These are the results of `bun run bench` in this repository on 2026-12-22. All offline gates passed. Replies are scripted and caching is simulated, so the numbers show how the harness behaves, not how well a real model uses it. Costs are simulated at Claude Sonnet 5.6 prices.

`A` is a normal linear agent with correct caching. `B1` adds branches, `B2` adds output offloading, and `B3` has both.

| Scenario | Arm | Hit rate | Cost (USD) | Cache write tokens | Peak trunk context | Recall | Task |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| S1 | A | 98.4% | $0.8119 | 92,297 | 92,297 | n/a | n/a |
| S1 | B1 | 97.4% | $0.5790 | 92,480 | 51,643 | n/a | n/a |
| S1 | B2 | 98.4% | $0.5146 | 57,929 | 57,929 | n/a | n/a |
| S1 | B3 | 98.3% | $0.4879 | 58,112 | 51,643 | n/a | n/a |
| S2 | A | 86.5% | $0.0098 | 2,041 | 2,041 | n/a | PASS |
| S2 | B1 | 87.4% | $0.0113 | 2,282 | 1,960 | n/a | PASS |
| S2 | B2 | 86.4% | $0.0100 | 2,092 | 2,092 | n/a | PASS |
| S2 | B3 | 87.2% | $0.0114 | 2,334 | 1,992 | n/a | PASS |
| S3 | A | 80.0% | $0.7393 | 254,155 | 254,155 | 100.0% | n/a |
| S3 | B1 | 11.7% | $0.6467 | 255,138 | 2,306 | 100.0% | n/a |
| S3 | B2 | 89.8% | $0.0278 | 7,248 | 7,248 | 100.0% | n/a |
| S3 | B3 | 84.7% | $0.0316 | 8,231 | 2,306 | 100.0% | n/a |
| S4 | A | 90.8% | $0.0274 | 7,198 | 7,198 | 100.0% | n/a |
| S4 | B1 | 84.9% | $0.0452 | 11,100 | 5,630 | 57.1% | n/a |
| S4 | B2 | 92.7% | $0.0413 | 9,665 | 9,665 | 100.0% | n/a |
| S4 | B3 | 86.1% | $0.0721 | 16,555 | 9,287 | 57.1% | n/a |
| S5 | A | 88.6% | $0.4588 | 137,867 | 137,867 | n/a | PASS |
| S5 | B1 | 41.9% | $0.3659 | 138,638 | 33,187 | n/a | PASS |
| S5 | B2 | 90.1% | $0.0390 | 9,404 | 9,404 | n/a | PASS |
| S5 | B3 | 91.2% | $0.0455 | 10,219 | 8,657 | n/a | PASS |

`S6` tests cache-bug detection and is not part of the comparison: all 5 deliberate bugs were reported, with no false alarms. Every arm in the table had 0 avoidable cache misses and 0 malformed requests.

What the numbers say:

- **Large outputs gain most.** In `S3`, `B3` cuts peak trunk context by 99.1% and cost by 96%. In `S5`, a small repository task, it cuts them by 93.7% and 90%.
- **Branches cost more on small work.** In `S2`, `B1` and `B3` cost more than `A`. Exploring 40,000 tokens pays back after about 3 later requests, 10,000 after about 11, and 2,000 only after about 53.
- **A fold can lose detail.** In `S4`, `B1` and `B3` recall 57.1%. They answer every question that uses the notes' own words and none that are paraphrased, because `unfold` matches literal text. They also cost more than `A`.
- **Hit rate alone misleads.** In `S5`, `B1` has less than half of `A`'s hit rate and still costs less.

Live runs against real models are not implemented yet. See the [evaluation guide](docs/EVALUATION.md) for methods, gates and limits.

## Architecture

```text
                    src/cli   mh REPL and mh bench
                                  |
                                  v
  src/core   sessions, artifacts, unfold, snapshots, capsules,
             lane manager, permissions, telemetry
                 |                               |
                 v                               v
  src/api-lane                      src/cli-lane
  context tree, branches,           claude and agy subprocesses
  output interceptor, tools,        (the vendor keeps the transcript)
  agent loop, provider adapters
                 ^
                 |  runs scripted sessions on
  src/eval   scenarios S1-S6, conformance checks, 4-arm runner
```

| Path | Contents |
| --- | --- |
| `src/core/` | Shared contracts and services: `session-store`, `artifact-store`, `unfold`, `snapshot`, `summarizer`, `capsule`, `lane-manager`, `permissions`, `telemetry` |
| `src/api-lane/` | `ApiLane`: `node-tree`, `branch-controller`, `output-interceptor`, `tools`, `agent-loop`, `factory` |
| `src/api-lane/adapters/` | `anthropic`, `gemini`, `openai-compat`, and the offline cache simulator |
| `src/cli-lane/` | `ClaudeCliLane` and `AgyCliLane` |
| `src/eval/` | Scenarios, conformance checks and the runner |
| `src/cli/` | `index.ts` parses arguments; `repl.ts` runs the session |
| `src/index.ts` | Public library entrypoint |

Sessions are stored in `~/.memoryharness/projects/`, outside your repository. Each one is an append-only `session.jsonl` file plus its artifacts, readable only by your user. An interrupted session recovers when you reopen it.

- [Architecture](docs/ARCHITECTURE.md): contracts, storage format, branch rules and cache behaviour
- [CLI integration](docs/CLI_INTEGRATION.md): how the `claude` and `agy` lanes work
- [Evaluation guide](docs/EVALUATION.md): scenarios, metrics and pass gates

## Use it as a library

`src/index.ts` exports the stores, lanes, adapters, lane manager and evaluation runner. Run this from the repository root with Bun:

```ts
import { AllowAllPermissionPolicy, CacheSimAdapter, createWiredApiLane } from "./src/index.js";

const { lane, store } = createWiredApiLane({
  projectRoot: process.cwd(),
  adapter: new CacheSimAdapter(),
  permissions: new AllowAllPermissionPolicy(),
});
for await (const event of lane.runTurn({ text: "Hello" })) console.log(event);
await store.close();
```

`AllowAllPermissionPolicy` approves every edit and shell command. With a real model, use `InteractivePermissionPolicy` instead.
