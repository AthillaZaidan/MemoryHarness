<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/wordmark-dark.svg">
    <img src="assets/logo/wordmark-light.svg" alt="MemoryHarness" width="420">
  </picture>
</p>

<p align="center">
  A coding agent for your terminal that keeps long sessions small and cheap.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#choose-a-model">Models</a> ·
  <a href="#everyday-use">Everyday use</a> ·
  <a href="#permissions">Permissions</a> ·
  <a href="docs/GUIDE.md">User guide</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<p align="center">
  <img src="assets/demo.gif" alt="mh finds a bug, a borrowed model writes a test beside it, and both are followed and messaged in the agent window until the bug is fixed" width="860">
</p>

MemoryHarness controls what enters the model's context and never rewrites what is already there. Its command is `mh`. It works with your Claude or Google subscription through the official `claude` and `agy` commands, with API keys for Anthropic, Gemini and OpenAI-compatible servers, and with local models in Ollama. You can move a session from one to another.

It is written from scratch in TypeScript and has no runtime dependencies.

## Architecture

![MemoryHarness Architecture](assets/architecture.svg)

## Why

| Problem | What goes wrong | What MemoryHarness does |
| --- | --- | --- |
| Context rot | Dead ends, stack traces and repeated reads pile up and distract the model | The model explores in a **branch**. Only a summary (`fold`) or the reason it failed (`discard`) returns to the main conversation, called the trunk |
| Lost prompt cache | Editing or compacting earlier turns makes the provider process them again at full price | History is an append-only tree. A branch splits off at a tool result, so everything before it stays byte-identical and cached |
| Oversized tool output | One large log fills the context, and cutting it can hide the real error | Outputs over 16 KB go to disk **before** they enter history. The model sees a preview of up to 8 KB and searches the rest with `unfold` |
| Switching models | Another model needs the whole transcript, and the first model's cache can expire meanwhile | A compact **capsule** replaces the transcript, and the full conversation stays in a file that the new model can search. `mh` shows the estimated cost first |

A small branch is merged whole, because a summary would save nothing. Discarding a branch drops it from context only. It never reverts files; the model is told which files changed.

If a conversation still grows past its budget (each model's default context window unless you set `contextBudgetTokens`), `mh` stores the full history on disk and starts a new context from a summary.

## Install

You need:

- [Node.js](https://nodejs.org) 26 or later
- [Bun](https://bun.sh) 1.4 or later, for the build tools and tests only
- `git`

```sh
git clone https://github.com/AthillaZaidan/MemoryHarness.git
cd MemoryHarness
bun install
bun run build
npm install -g .
```

The last command links `mh` into your `PATH`, so keep the folder. To install a copy instead, run `npm pack` and then `npm install -g ./memory-harness-0.1.0.tgz`.

Then sign in and start it in a project:

```sh
mh login     # Claude, Google, or an API key
mh doctor    # checks the runtime, configuration and model access
cd ~/code/my-project
mh
```

**Update:** `git pull && bun install && bun run build`.

**Uninstall:** `npm uninstall -g memory-harness`. Your sessions, settings and saved keys stay in `~/.memoryharness` until you delete that folder.

## Choose a model

A lane is a way to reach a model. Pick one with `--lane`, `--model` or `/model`.

| Lane | Needs | Default model |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-5-6` |
| `gemini` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` | `gemini-4` |
| `openai` | `OPENAI_API_KEY` or `OPENAI_BASE_URL` | `gpt-5-6` |
| `claude-cli` | the `claude` command, signed in | `claude-sonnet-5-6` |
| `agy-cli` | the `agy` command, signed in | `gemini-4-neon-high` |
| `ollama` | a running Ollama server with a chat model | the first installed chat model |
| `sim` | nothing; it gives canned replies, so you can try the commands safely | `claude-sonnet-5-6` (simulated) |

```sh
mh --lane claude-cli
mh --lane anthropic --model claude-opus-5-6
mh --lane ollama --model <installed model>
```

Without a choice, `mh` uses the lane in your [configuration](#configuration), then the first one in the table that is ready. If none is ready, a terminal session opens `sim`. A key can come from an environment variable or from `mh login`.

- **Ollama:** `mh` looks on `127.0.0.1:11434`; set `OLLAMA_HOST` for another address. The context budget is 32,768 tokens by default. It does not change the context size of the Ollama server, so set that to match.
- **Other OpenAI-compatible servers:** set `OPENAI_BASE_URL` and use the `openai` lane. OpenRouter reads `OPENROUTER_API_KEY`.
- **Cache lifetime:** `--cache-retention 5m` or `1h` sets how long the Claude prompt cache lives. Writing the 1-hour cache costs more. By default, `anthropic` uses 5 minutes, `claude-cli` uses an hour with a subscription, and agents use 5 minutes on both.
- **Haiku 5.5:** a prompt above 100,000 tokens costs five times as much per token, so the context budget is 90,000 tokens there unless you set another.

## Everyday use

Type a request and press Enter. Type `/` to search commands, `@` to attach a file, and `!` to run a shell command yourself. You can keep typing while the model works; your message reaches it after the current step.

| Command | What it does |
| --- | --- |
| `/branch [goal]` | Explore a goal in a branch |
| `/model [lane\|model]` | Move the session to another model. It changes at once, and your next message brings the summary along |
| `/effort [level]` | Show or change the model's reasoning effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `/borrow [lane\|model] [task]` | Give another model one task while you keep working |
| `/tasks` | Show agents and background commands, or stop them |
| `/swarm [goal\|board\|status\|...]` | Coordinate a native agent swarm on a shared reactive board (Alt-S opens the board) |
| `/undo`, `/redo` | Take back the last turn and its file changes, or bring it back |
| `/tree` | Show the trunk, its branches and how each one ended |
| `/stats` | Show cache hit rate, cost, tokens and what is left of your subscription limits |
| `/context` | Show what fills the context |
| `/sessions [words]` | Open an earlier session, also by words that appear in it |
| `/help` | List [all commands](docs/GUIDE.md#commands) |

Ctrl-C stops the current turn. Inside a branch it pauses the branch, and you can continue, `/fold` or `/discard` it. Press it twice when idle to quit.

To return later, use `mh --continue` for the latest session of the project, or `mh sessions [words]` and `mh --resume <id>` for another one.

### Work in parallel

Long work does not hold the prompt.

- **Get a second opinion without a command.** Write "ask Gemini if this plan is sound", and your model asks it. With two providers signed in, it can also do this by itself: before a decision that is costly to reverse, when its fixes keep failing, or before it finishes a risky change. More in the guide: [when it asks another model](docs/GUIDE.md#when-it-asks-another-model).
- **Skip the commands.** Write "take that back", "switch to Gemini and finish the tests" or "what did this cost?", and the model [runs the right feature](docs/GUIDE.md#say-it-in-plain-words).
- **Keep going when a limit is reached.** `mh` warns before a subscription limit runs out, starts new agents on a provider with more room, and offers to continue the unfinished work there when the limit is reached.
- **Let agents change the same files.** Each one can work in [its own copy of the repository](docs/GUIDE.md#agents-with-their-own-copy). When it finishes, its changes are merged into your workspace.
- **Borrow a second model.** `/borrow gemini check the plan for gaps` starts that model with a summary of the conversation, and you keep the prompt. The answer appears when it is ready, and your main model reads it too.
- **See and talk to everyone in one window.** Ctrl-T opens the [agent window](docs/GUIDE.md#the-agent-window): a timeline of the main model and every agent, with the conversation of the one you select. You can send any of them a message, answer its permission questions or stop it, and the work goes on behind it.
- **Coordinate a native swarm.** `/swarm <goal>` starts a persistent message board where a coordinator and workers collaborate via `@mentions` and reactive waits (`swarm_wait`). Press Alt-S to open the live [Swarm Board](docs/GUIDE.md#agent-swarms-swarm), and toggle between it and Ctrl-T anytime.
- **Let go of a slow command.** Ctrl-B moves the running shell command to the background, or lets the model go on without waiting for an agent.
- **Look things up during a turn.** `/stats`, `/context`, `/tree`, `/tasks`, `/borrow` and other commands that only read or start something run at once.

You start a borrowed model yourself, and it can be on any lane. The model starts its own agents when a task has parts that can run side by side. Both get their own line in the window. More in the guide: [borrow a model](docs/GUIDE.md#borrow-a-model), [the agent window](docs/GUIDE.md#the-agent-window), [background commands](docs/GUIDE.md#background-commands).

### What you see

The session is one trunk line, and a branch forks off it and rejoins. The colour of the trunk is the temperature of the prompt cache: coral means warm, so the next turn is cheap, and dusk blue means cold. While the model thinks, the line moves like a wave, with its latest thought beside it when the provider shares one. The footer shows how full the context is, how long the cache stays warm, the cost on API lanes and the time.

`mh` opens with a short full-screen animation while the session loads, and closes with a sunset when you leave. Ghostty and Kitty show both in real pixels; other terminals draw them with characters. Any key skips them, and what you type during the opening goes to the prompt. When you resume or leave a session you see its own tree: a gold leaf is a turn, a plum one a folded branch, and `○` a discarded one.

To keep everything still, use `--no-motion`, `"motion": false` in the configuration, or `MH_NO_MOTION=1`. `--plain`, `--no-color`, pipes and terminals without Unicode get a simpler layout.

## Features

| Feature | More |
| --- | --- |
| Attach files, line ranges, images and PDFs | [`@path`, `@path:10-20`](docs/GUIDE.md#files-images-and-commands-in-a-prompt) |
| Take back a turn with its file changes | [`/undo`, `/redo`](docs/GUIDE.md#undo-and-redo) |
| Permission rules by pattern, and approvals saved for a project | [Permission rules](docs/GUIDE.md#permission-rules) |
| Servers and long jobs in the background, with a notice when they end; Ctrl-B moves a running one there | [Background commands](docs/GUIDE.md#background-commands) |
| Agents with their own context, on any lane, that can message each other | [Agents](docs/GUIDE.md#agents), [the window for all of them](docs/GUIDE.md#the-agent-window) |
| Web search and page reading | [Web](docs/GUIDE.md#web-search-and-pages) |
| Questions with choices from the model | [Questions](docs/GUIDE.md#questions-from-the-model) |
| Many tool calls in one script | [Code Mode](docs/GUIDE.md#code-mode) |
| Fast cold-start navigation (`<repo_map>`, `code_map`, smart `read_file` auto-outline) | [Fast navigation](docs/GUIDE.md#fast-navigation) |
| Skills and custom slash commands, also from `.claude/` | [Skills](docs/GUIDE.md#skills), [commands](docs/GUIDE.md#custom-commands) |
| Local and remote MCP servers, with OAuth | [MCP servers](docs/GUIDE.md#mcp-servers) |
| Plugins with tools, commands and hooks | [Plugins](docs/GUIDE.md#plugins) |
| Formulas drawn in the terminal | [Formulas](docs/GUIDE.md#formulas) |

## Permissions

`mh` starts in `yolo`: it edits files and runs commands without asking. To be asked first, start it with `--permission ask`, use `/permissions mode ask` in a session, or put `"permission": "ask"` in `~/.memoryharness/config.json`.

| Mode | File edits | Shell commands |
| --- | --- | --- |
| `yolo` (default) | allow | allow |
| `allow-session` | allow | ask |
| `ask` | ask | ask |
| `auto-read` | deny | deny |

A prompt shows the diff or command first. Answer `y` for once, `s` for the rest of the session, `p` for always in this project, or `n`. [Permission rules](docs/GUIDE.md#permission-rules) allow, ask or deny by pattern, for example `git push *`. They count in every mode, also in `yolo`.

The modes work the same on every lane. On `claude-cli` and `agy-cli`, `mh` runs the tools and asks for approval. See [CLI integration](docs/CLI_INTEGRATION.md).

### Security and privacy

- **Permissions are not a sandbox.** By default, a command runs with your full access and nothing asks you first. Pass `--sandbox` to restrict `run_shell` writes to the workspace and temp directories (or `--sandbox strict` to disable outbound network too), using macOS `sandbox-exec` or Linux `bwrap`. Use a container or a separate user for full isolation of untrusted code.
- **Your prompts go to the provider you choose**, with the files and outputs the model reads. `mh` itself sends no telemetry.
- **Web searches go to Exa by default.** You can [choose another service](docs/GUIDE.md#web-search-and-pages).
- **Sessions stay on your computer**, in `~/.memoryharness/projects/`, readable only by your user. They hold everything the model saw, secrets included.
- **Saved API keys are plain text** in `~/.memoryharness/auth.json`, also readable only by your user. A key in an environment variable is used first and is not saved.
- **A repository cannot grant itself access.** Its MCP servers and plugins do not run until you approve them, and its permission rules can only ask or deny.

## Scripts and pipes

`-p` runs one prompt and prints only the final answer. Notes and errors go to stderr.

```sh
mh -p "Explain the failing test" < test.log
git diff | mh -p "Review this change" --permission auto-read
mh -p "Fix the lint errors" --json
mh -p "Now add a test" --continue
```

- The default mode edits files and runs commands here too. Add `--permission auto-read` when the input comes from someone you do not trust.
- Nobody can answer a permission question here, so whatever would ask is denied.
- Piped input can be up to 1 MiB. `mh` waits for the pipe to close, so if your script leaves stdin open, add `< /dev/null`.
- `-p` never falls back to `sim`. If no lane is ready, it fails.
- With `--json`, every line is one JSON object with `"v": 1` and a `type`. The first is normally `session` and the last is `result`. If `mh` rejects the command line, it prints only an error on stderr.

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | The turn failed, or no lane is ready |
| `2` | An option was not valid, the session does not exist, or the input was too large |
| `130` | Interrupted with Ctrl-C |

To run the agent from your own program, use `createHarness` from the [SDK](docs/GUIDE.md#sdk).

## Configuration

Defaults come from `~/.memoryharness/config.json`, then `.memoryharness.json` in the workspace, then the command line. Later ones win.

```json
{
  "lane": "anthropic",
  "model": "claude-sonnet-5-6",
  "effort": "medium",
  "contextBudgetTokens": 1000000,
  "theme": "auto",
  "motion": true,
  "codeMap": true
}
```

Both files also take `permissionRules` and `mcpServers`. Only the user file may set `permission`, `sandbox`, `pricing`, `search` and `plugins`. Do not put API keys here; `mh` ignores them.

### Project instructions

`mh` adds these files to the system prompt, up to 32 KB together:

- `~/.memoryharness/AGENTS.md`
- `AGENTS.md`, or `CLAUDE.md` if there is none, in each directory from the git root to the workspace
- `MEMORY.md` in the same directories

If they are longer, the most general ones are cut first. A session keeps the instructions it started with, because changing them would invalidate the cache. After you edit a file, use `/clear` or start a new session.

## Benchmark

`bun run bench` compares a normal linear agent that caches correctly with the same agent using branches and output offloading. Replies are scripted, caching is simulated and costs use Claude Sonnet 5.6 prices, so the numbers show how the harness behaves, not how well a real model uses it.

| Scenario | Peak trunk context | Cost |
| --- | ---: | ---: |
| 40,000 tokens explored, then 60 more requests | −44% | −40% |
| Five very large outputs | −99% | −96% |
| Three dependent tasks in a small repository | −92% | −89% |
| A small fix that is discarded | −6% | **+16%** |
| Questions about folded notes | **+8%** | **+146%** |

The last two rows are the price of the design. Branches cost more on small work, and `unfold` matches literal text, so a paraphrased question about folded details can miss them: recall there drops from 100% to 57%. The [evaluation guide](docs/EVALUATION.md#results) has every result, the method and the pass gates.

## Status and limits

Version 0.1.0, not published to npm. Options, file formats and the library interface can still change.

- It is developed on macOS. [CI](.github/workflows/ci.yml) runs the full suite and standalone binary smoke test on Linux, optional macOS runs, and typecheck/build/core tests on Windows.
- The benchmark is offline. `mh behavior` checks [which tools a real model picks](docs/EVALUATION.md#behavior-of-a-real-model), but there are no published results on cost or quality with real models.
- The `claude-cli` and `agy-cli` lanes depend on the vendor commands, and an update of those can break them. See [their limits](docs/CLI_INTEGRATION.md#limits).

If something does not work, start with `mh doctor`.

## Development

```sh
bun install
bun run start        # runs the source without a build
bun run typecheck
bun test
bun run bench        # offline: no network, no API key, no cost
bun run build        # compiles src/ to dist/
bun run build:binary # compiles standalone mh binary to dist/bin/mh (or .exe on Windows)
```

| Document | Contents |
| --- | --- |
| [User guide](docs/GUIDE.md) | Every feature with examples, and all commands |
| [Architecture](docs/ARCHITECTURE.md) | Source layout, contracts, storage format, branch rules and cache behaviour |
| [CLI integration](docs/CLI_INTEGRATION.md) | How the `claude` and `agy` lanes work |
| [Evaluation guide](docs/EVALUATION.md) | Results, scenarios, metrics and pass gates |

## License

[MIT](LICENSE)
