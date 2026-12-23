# MemoryHarness

MemoryHarness is a local coding agent harness, written from scratch in TypeScript. It keeps long sessions small and cheap by controlling what enters the model's context and never rewriting what is already there. It has no runtime dependencies.

`mh` is its command line. Use it interactively in a terminal, or run one prompt from a script. It drives models through their APIs (Anthropic, Gemini, OpenAI-compatible), a local Ollama server, or the official `claude` and `agy` CLIs, and can move a session between them.

## The four problems it solves

| Problem | What goes wrong | What MemoryHarness does |
| --- | --- | --- |
| Context rot | Dead ends, stack traces and repeated reads pile up and distract the model | The model explores in a **branch**. Only a summary (`fold`) or the reason it failed (`discard`) returns to the main conversation, called the trunk |
| KV-cache invalidation | Editing or compacting earlier turns makes the provider process them again at full price | History is an append-only tree. A branch splits off at a tool result, so everything before it stays byte-identical and cached |
| Oversized tool output | One large log fills the context, and cutting it can hide the real error | Outputs over 16 KB go to disk **before** they enter history. The model sees a preview of up to 8 KB and searches the rest with `unfold` |
| Switching or borrowing models | Another model needs the whole transcript, and the first model's cache can expire meanwhile | A compact handoff **capsule** or delta replaces the transcript. `/model` and `/borrow` show the estimated cost first |

Discarding a branch drops it from context only. It never reverts files; the model is told which files changed.

If a conversation still grows past its budget (120,000 tokens by default), an API lane stores the full history as an artifact and starts a new context from a summary.

## Features

| Feature | How |
| --- | --- |
| Sign in from the terminal | [`/login`](docs/GUIDE.md#sign-in) |
| Attach files, line ranges, images and PDFs; run a command yourself | [`@path`, `@path:10-20`, `!command`](docs/GUIDE.md#files-images-and-commands-in-a-prompt) |
| Take back a turn with its file changes | [`/undo`, `/redo`](docs/GUIDE.md#undo-and-redo) |
| Permission rules by pattern, and approvals saved for a project | [`permissionRules`, `/permissions`](docs/GUIDE.md#permission-rules) |
| Servers and long jobs in the background, with a notice when they end | [`/tasks`](docs/GUIDE.md#background-commands) |
| Agents with their own context, on any provider, that can message each other | [Agents](docs/GUIDE.md#agents) |
| Web search and page reading | [Web](docs/GUIDE.md#web-search-and-pages) |
| Questions with choices from the model | [Questions](docs/GUIDE.md#questions-from-the-model) |
| Many tool calls in one script | [Code Mode](docs/GUIDE.md#code-mode) |
| Skills and custom slash commands, also from `.claude/` | [Skills](docs/GUIDE.md#skills), [commands](docs/GUIDE.md#custom-commands) |
| Local and remote MCP servers, with OAuth | [`mh mcp`](docs/GUIDE.md#mcp-servers) |
| Plugins with tools, commands and hooks | [Plugins](docs/GUIDE.md#plugins) |
| A library to run the agent from your own program | [SDK](docs/GUIDE.md#sdk) |
| Formulas drawn in the terminal | [Formulas](docs/GUIDE.md#formulas) |

## Quickstart

You need Node 26 or later, [Bun](https://bun.sh) 1.4 or later and `git`. Bun installs the development tools and runs the tests; the finished command does not need it.

```sh
bun install
bun run build    # compiles src/ to dist/
npm install -g . # links mh into your PATH
mh login         # signs in to Claude or Google, or saves an API key
mh doctor        # checks the runtime, configuration and model access
mh               # starts a session in the current directory
```

The compiled command has no runtime dependencies. Rebuild after you change the source. To install a copy instead of a link, run `npm pack` and then `npm install -g ./memory-harness-0.1.0.tgz`.

You can also run the source without building it:

```sh
bun run start                  # or: node src/cli/index.ts
bun run typecheck
bun test
bun run bench                  # offline evaluation: no network, no API key, no cost
```

## Choose a model

Without `--lane` or `--model`, `mh` uses the lane in your [configuration](#configuration). If there is none, it takes the first lane that is ready, in this order: `anthropic`, `gemini`, `openai`, `claude-cli`, `agy-cli`, `ollama`. A terminal session with none ready opens `sim`, which gives canned replies so you can try the commands safely.

A key can come from an environment variable or from `mh login`.

| Lane | Needs | Default model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-5-6` |
| `gemini` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-4` |
| `openai` | `OPENAI_API_KEY` or `OPENAI_BASE_URL` | `gpt-5-6` |
| `claude-cli` | `claude`, signed in | `claude-sonnet-5-6` |
| `agy-cli` | `agy`, signed in | `gemini-4-neon-high` |
| `ollama` | a running Ollama server with a chat model | the first installed chat model |
| `sim` | nothing | `claude-sonnet-5-6` (simulated) |

```sh
mh --lane anthropic
mh --lane ollama --model <installed model>
mh --lane claude-cli --dir ~/code/my-project
```

- **Ollama:** `mh` looks on `127.0.0.1:11434`. Set `OLLAMA_HOST` to use another address. The context budget is 32,768 tokens by default, and it does not change the context size of the Ollama server, so set that to match.
- **Other OpenAI-compatible servers:** set `OPENAI_BASE_URL` and use the `openai` lane. OpenRouter reads `OPENROUTER_API_KEY`.
- **Longer cache lifetime:** `--cache-retention 1h` keeps the Anthropic prompt cache for an hour instead of 5 minutes.

## Interactive sessions

The session is drawn as one trunk line. Each tool call is a short branch off it, and when the model explores in a context branch, the line forks and rejoins:

```text
◉ haiku 5.5 ❯ Which files in src export functions? Use a branch.
│
├─╮ br_1 Find which files in src export functions
│ ├─ find   src                                      2 lines
│ ├─ grep   src                                      2 lines
├─╯ br_1 folded into a summary
│
Both files in src export one function each.
│
╰─ ━╌╌╌╌╌╌╌╌╌ 12%  warm 59m  8.9s
```

The colour of the trunk is the temperature of the prompt cache: coral means warm, so the next turn is cheap, and dusk blue means cold. Plum marks a branch. The footer shows how full the context is, how long the cache stays warm, the cost on API lanes and the time. `/stats` has the rest.

The trunk moves while the model works: sap runs along the line that is busy, and new lines grow in. The `◉` in the prompt cools from coral to dusk blue as the cache runs out. Each session also has its own small tree, which appears when you start and leave. A gold leaf is a turn, a plum one a folded branch, and `○` a discarded one. To keep everything still, use `--no-motion`, `"motion": false` in the config or `MH_NO_MOTION=1`.

Answers are formatted Markdown and start at the first column, so they copy cleanly. Everything stays in your terminal's normal scrollback. `--plain`, `--no-color`, pipes and terminals without Unicode get a simpler layout, and menus there take a number.

Type `/` to search commands and skills, or `@` to find a file: the arrows move, Tab completes, Enter chooses and Esc closes the list. A command that needs a choice opens a menu when you leave the choice out, and typing narrows it.

| Command | What it does |
| --- | --- |
| `/branch [goal]` | Ask the model to explore a goal in a branch |
| `/fold` | Close a paused branch with an automatic summary |
| `/discard [reason]` | Drop a paused branch and record why; files stay as they are |
| `/tree` | Show each lane's trunk, branches, outcomes and recall refs |
| `/unfold [ref] [query]` | Read or search a stored artifact: `out_N`, `br_N`, `cap_N` or `ep_N` |
| `/model [lane\|model] [--fresh\|--resume]` | Hand the session to another model; without a name it opens a menu of the models your accounts can use. `/switch` does the same |
| `/borrow [lane\|model] [task]` | Get one answer from another lane, then return |
| `/undo`, `/redo` | Take back the last turn and its file changes, or bring it back |
| `/compact [focus]` | Summarise the conversation and start a new context from it |
| `/stats` | Show cache hit rate, cost, tokens and lane warmth; `/cost` does the same |
| `/permissions` | Show or change the mode and this project's saved approvals |
| `/tasks [<id> \| stop <id\|all>]` | Show agents and background commands, or stop them |
| `/login [account]`, `/logout [account]` | Sign in or out, or save or remove an API key |
| `/mcp` | Show the MCP servers; approve, sign in to or restart them |
| `/plugins [trust]` | Show the plugins, or approve the ones in this repository |
| `/skills` | Choose a skill to start |
| `/clear` | Close this session and start a new one on the same lane |
| `/sessions [id]` | List this project's sessions, or open one; `/resume` does the same |
| `/export [path]` | Save the transcript as Markdown |
| `/doctor` | Check the runtime, configuration and model access |
| `/bench [S1,S2...]` | Run the offline evaluation suite |
| `/help` | List the commands |
| `/exit` | Close the session |

- To pick a lane and a model together, write `<lane>:<model>`, for example `/model anthropic:claude-opus-5-6`. `mh` shows the estimated cost and asks first when a switch would send more than 10,000 tokens.
- Tab completes commands, lanes, models, session ids and refs. The up arrow recalls earlier prompts.
- A multi-line paste stays one prompt. You can also type while the model works; your message reaches it after the current step.
- Ctrl-C stops the current turn. Inside a branch it pauses the branch, and you can continue, `/fold` or `/discard` it. Press it twice when idle to quit.

### Sessions

```sh
mh sessions        # list this project's sessions
mh --continue      # reopen the latest one
mh --resume <id>   # reopen a specific one
```

## Scripts and pipes

`-p` runs one prompt and prints only the final answer. Notes and errors go to stderr.

```sh
mh -p "Explain the failing test" < test.log
git diff | mh -p "Review this change" --permission auto-read
mh -p "Fix the lint errors" --permission yolo --json
mh -p "Now add a test" --continue
```

- Piped input of up to 1 MiB is added to the prompt. Larger input is rejected. `mh` waits for the pipe to close, so if your script leaves stdin open, add `< /dev/null`.
- `-p` never falls back to `sim`. If no lane is ready, it fails.
- Nobody can answer a permission question here, so the default mode denies edits and shell commands.

With `--json`, every line is one JSON object with `"v": 1` and a `type`. The first is normally `session` and the last is `result`; the agent's events, such as `text` and `turn_end`, come between them. If `mh` rejects the command line, it prints only an error on stderr.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | The turn failed, or no lane is ready |
| `2` | An option was not valid, the session does not exist, or the input was too large |
| `130` | Interrupted with Ctrl-C |

## Permissions

Set the mode with `--permission` or in your user configuration.

| Mode | File edits | Shell commands |
| --- | --- | --- |
| `ask` (default) | ask | ask |
| `auto-read` | deny | deny |
| `allow-session` | allow | ask |
| `yolo` | allow | allow |

A prompt shows the diff or command first. Answer `y` for once, `s` for the rest of the session, `p` for always in this project, or `n`. [Permission rules](docs/GUIDE.md#permission-rules) allow, ask or deny by pattern, for example `git push *`.

The modes work the same on every lane. On `claude-cli` and `agy-cli`, `mh` runs the tools and asks for approval; the vendor CLI cannot act on its own. See [CLI integration](docs/CLI_INTEGRATION.md).

## Configuration

Defaults come from `~/.memoryharness/config.json`, then `.memoryharness.json` in the workspace, then the command line. Later ones win.

```json
{
  "lane": "anthropic",
  "model": "claude-sonnet-5-6",
  "effort": "medium",
  "contextBudgetTokens": 120000,
  "theme": "auto",
  "motion": true
}
```

Both files also take `permissionRules` and `mcpServers`. Only the user file may set `permission`, `pricing`, `search` and `plugins`, so a repository cannot grant itself access. Do not put API keys here; `mh` ignores them. Use `mh login` or environment variables.

### Project instructions

`mh` adds these files to the system prompt:

- `~/.memoryharness/AGENTS.md`
- `AGENTS.md`, or `CLAUDE.md` if there is none, in each directory from the git root to the workspace
- `MEMORY.md` in the same directories

Together they may use 32 KB. If they are longer, the most general ones are cut first. A session keeps the instructions it started with, because changing them would invalidate the cache. After you edit a file, use `/clear` or start a new session.

## Benchmark

These are the results of `bun run bench` in this repository on 2026-12-23. All offline gates passed. Replies are scripted and caching is simulated, so the numbers show how the harness behaves, not how well a real model uses it. Costs are simulated at Claude Sonnet 5.6 prices.

`A` is a normal linear agent with correct caching. `B1` adds branches, `B2` adds output offloading, and `B3` has both.

| Scenario | Arm | Hit rate | Cost (USD) | Cache write tokens | Peak trunk context | Recall | Task |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| S1 | A | 98.4% | $0.8119 | 92,295 | 92,295 | n/a | n/a |
| S1 | B1 | 97.4% | $0.5790 | 92,478 | 51,641 | n/a | n/a |
| S1 | B2 | 98.4% | $0.5148 | 57,947 | 57,947 | n/a | n/a |
| S1 | B3 | 98.3% | $0.4880 | 58,130 | 51,641 | n/a | n/a |
| S2 | A | 86.1% | $0.0103 | 2,215 | 2,215 | n/a | PASS |
| S2 | B1 | 86.7% | $0.0117 | 2,457 | 2,047 | n/a | PASS |
| S2 | B2 | 86.0% | $0.0105 | 2,268 | 2,268 | n/a | PASS |
| S2 | B3 | 86.6% | $0.0119 | 2,510 | 2,079 | n/a | PASS |
| S3 | A | 80.0% | $0.7393 | 254,153 | 254,153 | 100.0% | n/a |
| S3 | B1 | 11.7% | $0.6466 | 255,136 | 2,304 | 100.0% | n/a |
| S3 | B2 | 89.7% | $0.0291 | 7,663 | 7,663 | 100.0% | n/a |
| S3 | B3 | 84.2% | $0.0327 | 8,647 | 2,304 | 100.0% | n/a |
| S4 | A | 90.8% | $0.0274 | 7,196 | 7,196 | 100.0% | n/a |
| S4 | B1 | 85.0% | $0.0429 | 10,335 | 4,865 | 57.1% | n/a |
| S4 | B2 | 92.7% | $0.0410 | 9,563 | 9,563 | 100.0% | n/a |
| S4 | B3 | 86.3% | $0.0675 | 15,018 | 7,746 | 57.1% | n/a |
| S5 | A | 88.6% | $0.4600 | 138,281 | 138,281 | n/a | PASS |
| S5 | B1 | 42.0% | $0.3670 | 139,052 | 33,425 | n/a | PASS |
| S5 | B2 | 89.6% | $0.0465 | 11,763 | 11,763 | n/a | PASS |
| S5 | B3 | 90.5% | $0.0528 | 12,577 | 10,455 | n/a | PASS |

`S6` tests cache-bug detection and is not part of the comparison: all 5 deliberate bugs were reported, with no false alarms. Every arm in the table had 0 avoidable cache misses and 0 malformed requests.

What the numbers say:

- **Large outputs gain most.** In `S3`, `B3` cuts peak trunk context by 99.1% and cost by 96%. In `S5`, a small repository task, it cuts them by 92.4% and 88.5%.
- **Branches cost more on small work.** In `S2`, `B1` and `B3` cost more than `A`. Exploring 40,000 tokens pays back after about 3 later requests, 10,000 after about 11, and 2,000 only after about 53.
- **A fold can lose detail.** In `S4`, `B1` and `B3` recall 57.1%. They answer every question that uses the notes' own words and none that are paraphrased, because `unfold` matches literal text. They also cost more than `A`.
- **Hit rate alone misleads.** In `S5`, `B1` has less than half of `A`'s hit rate and still costs less.

The suite no longer forces its temporary files to disk, which mostly helps Node. These are median times for the full suite over four runs on an Apple M5 that was also doing other work, so treat them as approximate:

| Runtime | Before | Now |
| --- | ---: | ---: |
| Node 26.13 | 32 s | 19 s |
| Bun 1.4 | 10 s | 10 s |

Both runtimes print the same report. Live runs against real models are not implemented yet. See the [evaluation guide](docs/EVALUATION.md) for methods, gates and limits.

## Architecture

```text
                    src/cli   mh sessions, headless runs, mh bench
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

Sessions are stored in `~/.memoryharness/projects/`, outside your repository. Each one is an append-only `session.jsonl` file plus its artifacts, readable only by your user. An interrupted session recovers when you reopen it.

- [User guide](docs/GUIDE.md): every feature with examples
- [Architecture](docs/ARCHITECTURE.md): contracts, storage format, branch rules and cache behaviour
- [CLI integration](docs/CLI_INTEGRATION.md): how the `claude` and `agy` lanes work
- [Evaluation guide](docs/EVALUATION.md): scenarios, metrics and pass gates

## Use it as a library

`createHarness` runs the same agent from your own program:

```ts
import { createHarness } from "memory-harness";

const harness = await createHarness({ workspace: process.cwd(), lane: "claude-cli" });
try {
  console.log((await harness.run("Explain the build script")).text);
} finally {
  await harness.close();
}
```

See the [SDK guide](docs/GUIDE.md#sdk) for permissions, tools and plugins. `src/index.ts` also exports the parts below it: stores, lanes, adapters, the lane manager and the evaluation runner.
