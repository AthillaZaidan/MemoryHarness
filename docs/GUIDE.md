# User guide

How to use the features of `mh` beyond the [README](../README.md). Everything here works the same on API lanes and on the `claude-cli` and `agy-cli` lanes, except where noted.

- [Commands](#commands)
- [Sign in](#sign-in)
- [Files, images and commands in a prompt](#files-images-and-commands-in-a-prompt)
- [Undo and redo](#undo-and-redo)
- [Permission rules](#permission-rules)
- [Background commands](#background-commands)
- [Agents](#agents)
- [Web search and pages](#web-search-and-pages)
- [Questions from the model](#questions-from-the-model)
- [Code Mode](#code-mode)
- [Skills](#skills)
- [Custom commands](#custom-commands)
- [MCP servers](#mcp-servers)
- [Plugins](#plugins)
- [Hooks and notifications](#hooks-and-notifications)
- [SDK](#sdk)
- [Formulas](#formulas)

## Commands

Type `/` to search commands and skills, or `@` to find a file: the arrows move, Tab completes, Enter chooses and Esc closes the list. A command that needs a choice opens a menu when you leave the choice out, and typing narrows it.

| Command | What it does |
| --- | --- |
| `/branch [goal]` | Ask the model to explore a goal in a branch |
| `/fold` | Close a paused branch with an automatic summary |
| `/discard [reason]` | Drop a paused branch and record why; files stay as they are |
| `/tree` | Show each lane's trunk, branches, outcomes and recall refs |
| `/unfold [ref\|*] [--fts\|--regex\|--literal] [query]` | Read or search a stored artifact (`out_N`, `br_N`, `cap_N`, `ep_N`), or use `*` for ranked cross-artifact search |
| `/diff [branchId]` | Show the workspace diff of a branch |
| `/restore [branchId] [--force]` | Revert workspace file changes made during a branch |
| `/model [lane\|model] [--fresh\|--resume]` | Hand the session to another model; without a name it opens a menu of the models your accounts can use. `/switch` does the same |
| `/effort [level]` | Show or change the model's reasoning effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); without a level it opens a menu |
| `/borrow [lane\|model] [task]` | Give another model one task while you keep working; [more](#borrow-a-model) |
| `/review [base] [--staged] [--lanes <a,b>]` | Run parallel adversarial read-only code review across two models (or two lenses on one model) and synthesize consensus findings |
| `/undo`, `/redo` | Take back the last turn and its file changes, or bring it back |
| `/compact [focus]` | Summarise the conversation and start a new context from it |
| `/remember [--kind decision\|rule\|fact\|pitfall] [--tag <t>] <text>` | Save a structured project memory outside the repo (`memories.json`, mode `0600`) |
| `/memory [list \| search <words> \| remove <id> \| audit \| clear]` | List, search, remove, clear, or audit project memories and `AGENTS.md`/`CLAUDE.md`/`MEMORY.md` references |
| `/stats` | Show cache hit rate, cost, tokens, lane warmth and [what is left of your limits](#when-a-limit-is-reached); `/cost` does the same |
| `/analytics [--all] [--days <n>]` | Show cross-session cost, estimated cache reuse savings, output offloading savings, branch exits, model/tool breakdowns and recent daily activity |
| `/context` | Show what fills the context: instructions, tools, skills, messages, answers and tool results, with the largest results |
| `/permissions` | Show or change the mode and this project's saved approvals |
| `/tasks [<id> \| stop <id\|all>]` | Show agents and background commands, or stop them |
| `/swarm [<goal> \| board \| status \| post \| channel \| kill \| monitor]` | Coordinate a native agent swarm on a shared reactive board; Alt-S opens the live Swarm Board |
| `/login [account]`, `/logout [account]` | Sign in or out, or save or remove an API key |
| `/mcp` | Show the MCP servers; approve, sign in to or restart them |
| `/plugins [trust]` | Show the plugins, or approve the ones in this repository |
| `/hooks [trust]` | Show shell hooks, or approve the ones in this repository |
| `/skills` | Choose a skill to start |
| `/clear` | Close this session and start a new one on the same lane |
| `/fork [name]` | Fork this session into an independent copy (preserving artifacts, snapshots, and history) and switch to it |
| `/plan [on\|off\|status\|<goal>]` | Toggle or control read-only plan mode (saves and restores your permission mode); pass a goal to plan immediately |
| `/sessions [id or words]` | List this project's sessions, open one, or find those whose messages, answers, agent reports or edited files contain the words; `/resume` does the same |
| `/export [path]` | Save the transcript as Markdown |
| `/doctor` | Check the runtime, configuration and model access |
| `/bench [S1,S2...]` | Run the offline evaluation suite in the background |
| `/help` | List the commands |
| `/exit` | Close the session |

- To pick a lane and a model together, write `<lane>:<model>`, for example `/model anthropic:claude-opus-5-6`. `mh` shows the estimated cost and asks first when a switch would send more than 10,000 tokens.
- `/model` changes the model at once and sends nothing. Your next message carries the summary, or for a model that was here before, what changed since. If the new model does not answer, `mh` names the command that goes back. After an interrupted or failed turn, `/model` starts the new model right away so that it can continue the work.
- Tab completes commands, lanes, models, session ids, branch ids and refs. The up arrow recalls earlier prompts.
- A multi-line paste stays one prompt.
- You can type while the model works. What you type is shown under the running step, and a message reaches the model after that step. If the model only waits for an agent, it stops waiting. `/borrow`, `/tasks`, `/swarm board`, `/swarm status`, `/permissions`, `/stats`, `/analytics`, `/context`, `/tree`, `/unfold`, `/diff`, `/memory`, `/memory list`, `/memory search`, `/memory audit`, `/skills`, `/export`, `/doctor`, `/bench` and `/help` run at once; other commands wait for the end of the turn.
- Ctrl-T opens the [agent window](#the-agent-window). Alt-S opens the live Swarm Board when a swarm is active, and Ctrl-T / Alt-S toggle seamlessly between both windows. Ctrl-B moves the running shell command to the background, or lets the model go on without waiting for an agent.
- Ctrl-C stops the current turn. Inside a branch it pauses the branch, and you can continue, `/fold` or `/discard` it. Press it twice when idle to quit.

From a shell, `mh analytics [--all] [--days <n>] [--json] [--dir <workspace>]` prints the same cross-session report (or JSON) without starting a session. Use `--all` to aggregate across all project folders under `~/.memoryharness/projects/` and `--days <n>` to limit to sessions active in the last `n` days. Cache dollar savings and offloaded token counts are labeled as estimates.

### Say it in plain words

You do not have to know the commands. In an interactive session the model runs these when you ask in your own words, in any language:

| You write | What happens |
| :--- | :--- |
| "Take that back" | `/undo`, also for several turns. The message that asked for it leaves no trace |
| "Bring it back after all" | `/redo` |
| "Switch to Gemini and finish the tests" | `/model gemini`, then Gemini does the rest of your message |
| "What did this cost?", "How much of my limit is left?" | The model reads `/stats` and answers |
| "What fills your context?" | It reads `/context` and answers |
| "Open the session about the login bug" | It searches your sessions for the words and opens the one that fits |
| "Start over", "save this conversation", "make the context smaller" | `/clear`, `/export`, `/compact` |
| "Fork this session", "let's plan this first" | `/fork`, `/plan on` (the model can enter plan mode, never exit it) |
| "What is wrong with my setup?", "What can you do?" | It reads `/doctor` or `/help` and answers |

A change runs when the turn ends, and the command appears at the prompt, so you see what ran. If you stop the turn with Ctrl-C, nothing runs. Undo, redo and export touch files, so they follow the same [permissions](#permission-rules) as an edit; the tool is named `session`. The model cannot change the permission mode, sign in or out, or approve MCP servers and plugins. Those stay with you.

### When a limit is reached

If your plan or credit runs out, or an account is signed out, `mh` asks what to do instead of only showing the error. You can continue with another provider that is ready, sign in, or leave it. The other model gets a summary and goes on with the unfinished work. `mh` never moves the conversation to another provider without asking.

You see it coming. Claude reports its limits with every answer, and `mh` asks `agy` for the Gemini ones (version 1.5.22 or later):

- `/stats` shows what is left of each window and when it starts again.
- The footer shows a limit once 25% or less is left. At 20% and at 5%, `mh` prints a warning, and the last one names the provider that can take over.
- When 10% or less is left, an agent that the model starts without naming a provider runs on another one that has at least 30% left. The model is told why. A provider that you named, or that an agent file sets, is not changed, and lanes with an API key are never picked this way.

The last numbers are kept in `~/.memoryharness/limits.json`.

## Sign in

`/login` in a session, or `mh login` in a shell, shows every account with its status and lets you pick one. Give a name to skip the menu.

| Account | What happens |
| --- | --- |
| `claude`, `agy` | Runs the sign-in of the official command in your terminal. `mh` never sees your password or token |
| `anthropic`, `gemini`, `openai` | Asks for an API key without showing it, checks it with the provider, and saves it |
| `exa`, `brave`, `tavily` | Saves an API key for web search. It is not checked |

```sh
mh login claude
mh login openai < key.txt   # from a script
mh logout openai
```

- Keys are saved as plain text in `~/.memoryharness/auth.json`, readable only by your user.
- An environment variable is used before a saved key.
- Saved keys are never put into the environment of `claude`, `agy`, or a shell command, so a saved Anthropic key does not change how `claude` bills you.
- `/logout claude` and `/logout agy` sign the command out everywhere on your computer, so `mh` asks first.
- If a session started on the offline `sim` lane, `/login` moves it to the new provider.

## Files, images and commands in a prompt

| You type | What it does |
| --- | --- |
| `@src/app.ts` | Attaches the file |
| `@src/app.ts:10-40` | Attaches lines 10 to 40 |
| `@"my notes.md"` | Attaches a path that has spaces |
| `@src/` | Attaches a listing of the folder |
| `@diagram.png`, `@paper.pdf` | Attaches an image or a PDF |
| `!npm test` | Runs the command yourself; the model sees the output with your next message |

One file adds at most 48 KB of text and one message at most 192 KB. Longer files are cut, and the model is told so.

The model opens images and PDFs with `read_file` too. A PDF goes to the model as it is when the lane supports that and the file has at most 100 pages and 20 MB; otherwise `mh` extracts its text.

## Undo and redo

`/undo` takes back your last message, the reply, and the file changes that the turn made. `/redo` brings them back. You can repeat both.

- Only files that the turn changed are touched. A file that changed again afterwards is left alone and listed.
- Effects outside the workspace, such as a `git push` or a database write, cannot be undone.
- Switching lanes starts a new undo history.

## Permission rules

Rules decide for each tool and pattern whether to allow, ask, or deny. They come on top of the [permission mode](../README.md#permissions).

```json
{
  "permissionRules": {
    "run_shell": {
      "git *": "allow",
      "git push *": "ask",
      "rm *": "deny"
    },
    "edit_file": { "*.lock": "deny" },
    "websearch": "allow"
  }
}
```

- `*` matches any text and `?` one character. `git push *` also matches `git push` alone.
- When several patterns match, the last one wins, so write general patterns first.
- A command such as `cd app && git push` is checked part by part, and the strictest answer counts. A command that writes to a file with `>` or contains something `mh` cannot analyse is never allowed by a pattern alone.
- Your own rules go in `~/.memoryharness/config.json`. A repository can add rules in `.memoryharness.json`, but they can only ask or deny: its `allow` grants nothing.

At a permission prompt, `p` approves a pattern **always in this project**. For commands that can do harm, such as `rm`, it approves only that exact command: `rm *.log` does not cover `rm -rf src debug.log`. Those approvals are kept outside the repository. `/permissions` lists them, `/permissions remove <n>` removes one, and `/permissions mode <mode>` changes the mode.

Patterns match command text and prevent mistakes. To restrict `run_shell` writes at the OS level (macOS `sandbox-exec` / Linux `bwrap`), pass `--sandbox` (writes limited to the workspace and temp directories), `--sandbox strict` (also disables outbound network), or set `"sandbox": "workspace"` / `"strict"` in `~/.memoryharness/config.json`. Repositories cannot disable or weaken `sandbox` in `.memoryharness.json`. If a requested sandbox backend is unavailable, `run_shell` fails closed instead of running unsandboxed. Use `--no-sandbox` to turn it off for a session.

## Background commands

The model can start a server, a watcher, or a long job in the background, wait until its output shows that it is ready, and read it later. When the command ends, the model is told, also while you are idle, and it reacts in a new turn.

You can do the same. While your own `!command` or a shell command of the model runs, Ctrl-B moves it to the background. `!command &` starts there directly.

`/tasks` lists what is running, `/tasks <id>` shows one, and `/tasks stop <id|all>` stops it. Everything is stopped when the session closes. At most 16 commands run at once.

## Agents

The model can hand a task to another agent with its own context. Only the agent's report comes back. Agents run in the background, up to 8 at once, and can send messages to each other and to the main agent.

Each agent can run on a different provider, so Claude and Gemini can work together:

```text
Ask an agent on agy-cli to review this diff, and one on claude-cli to write the tests.
```

Any [lane](../README.md#choose-a-model) works, for example `agy-cli`, `claude-cli:claude-opus-5-6`, or `ollama`. Agents follow the same permission rules as the main agent, and their prompts name the agent that asks. `/tasks` lists them.

### More agents than can run

Up to eight agents work at the same time. The model can start more, up to 64 beyond those: they wait in a queue and start by themselves when one of the eight finishes.

- What you started yourself with `/borrow` goes first, then the agents of other agents, then the rest in the order they were started.
- An agent that only waits for its own agents gives up its place, so a chain of agents cannot block itself.
- You can already write to a queued agent, or stop it. It reads your message when it starts.
- The footer and the agent window show how many are queued. The dotted part of a line in the timeline is the time an agent waited.

The queue belongs to the session. When you close it, the queued agents are stopped but keep their task: a message to one of them later starts it.

### Agents with their own copy

Agents share your workspace by default, so two of them should not change the same file. In a git repository the model can give an agent a copy of its own, a [git worktree](https://git-scm.com/docs/git-worktree), when their work overlaps. You can also ask for it: "try both approaches, each in its own copy".

- The copy starts from your workspace as it is, with your uncommitted changes. Files that git ignores, such as `.env` and build output, are not in it. `node_modules`, `.venv` and `venv` are linked, not copied. A new file over 5 MB is left out.
- **Merged back.** When the agent finishes, `mh` merges its changes into your files. Your own edits in the meantime stay, also in the same file, and your staged changes are not touched. If both sides changed the same lines, nothing is applied, and the main model gets the patch and the names of the files.
- **Kept apart.** To compare attempts, the changes can stay in the copy. The model gets a patch for each and applies the one you choose.
- An agent that fails or is stopped does not change your files. Its patch stays.

The copies are in the session folder under `~/.memoryharness/`. `mh` removes them when the session closes, and keeps the patches that were not merged. If the process is killed, a copy can stay behind; `git worktree list` shows it.

### When it asks another model

You do not need a command for this. Name the model in your own words, in any language:

```text
Ask Gemini whether it agrees with this schema.
```

When two providers are ready, such as Claude and Gemini, the model can also ask the other one by itself:

- before it settles something that is costly to reverse, such as a stored format, a public API or security;
- when a problem survives two fixes;
- before it finishes a large or risky change.

It puts an open question to one agent, decides itself, and tells you whom it asked. Whether it does so is up to the model: large models follow this well, and small ones such as Haiku often decide alone. For one case `mh` does not rely on the model. When the same check fails three times with an edit before each new try, `mh` adds a hint to the output that names the other provider.

The question, and the files that the agent reads for it, go to that provider. To forbid it, add a [permission rule](#permission-rules) to `~/.memoryharness/config.json`:

```json
{ "permissionRules": { "agent": { "agy-cli*": "deny" } } }
```

### The agent window

While agents run, a line for each one is shown above the prompt. Ctrl-T opens a full-screen window with everyone in it, also when no agent runs yet. The session behind it goes on.

The top is a timeline. The main model is the first line, and each agent forks off the line of the one that started it:

| Sign | Meaning |
| --- | --- |
| `●` | A step, in the colour of its tool. The one at the end of a line pulses while the model works |
| `◆` | A message from you |
| A wave | The model thinks |
| `✓` and a line back | The agent is done, and its answer is on its way to the one that started it |
| `✗`, `■` | The agent failed, or was stopped |
| `?` | It waits for your permission |
| `•` | It has an answer that you have not opened yet |

Below it is the conversation of the selected model, and a prompt that writes to that model. A message to an agent that is done starts it again, and `@file` works too. Commands and `!` shell lines always go to the main session, so `/borrow` starts another agent from any line.

| Key | What it does |
| --- | --- |
| ↑ ↓, Tab or a click | Select a model |
| Text, then Enter | Send it a message. Alt-Enter starts a new line |
| Page Up, Page Down or the mouse wheel | Scroll the conversation |
| The mouse wheel on the timeline | Scroll the list of agents |
| Shift-← Shift-→ | Go back and forward in time |
| Shift-↑ Shift-↓ | Zoom in and out |
| Ctrl-X | Stop the selected model |
| Ctrl-B | Move its running command to the background |
| Alt-S | Switch to the live Swarm Board when a swarm is active |
| Esc | Return to the session. A half-written message is kept |

A permission question appears inside the window. It accepts a key only after you stop typing for a moment, so a letter of your message never answers it. If you close the window first, the question moves to the prompt. A terminal below 72 columns or 18 rows shows tabs in place of the timeline.

### Borrow a model

`/borrow gemini Is this design sound?` gives another model one task. Plain names work: `gemini`, `claude`, `opus`, `sonnet`, `haiku` and `gpt` pick the lane that is ready. It runs as an agent in the background, and you can go on at once. It differs from an agent that the model starts:

| | `/borrow` | Agent |
| --- | --- | --- |
| Who starts it | You, on the model you name | The model, when it decides to |
| What it knows | A summary of this conversation, and the full conversation as a file | Only the brief that the model writes |
| Who gets the answer | You, directly. The model reads it with your next message, so it costs no extra request | The model, which then reacts in a new turn |

In a pipe, `/borrow` waits for the answer and hands it to the model before it returns.

There are two built-in types: `general`, and `explore`, which can only read. Add your own as Markdown files in `agents/` under `.memoryharness/` or `.claude/`, in the project or in your home directory:

```md
---
name: reviewer
description: Reviews a change for bugs and missing tests
tools: read_file, grep, glob, run_shell(git diff *)
lane: agy-cli
---
Review the change that you are given. Report only real problems, worst first.
```

### Which model an agent uses

An agent runs on the model of the agent that starts it, with one exception: when you use Claude, `explore` runs on Haiku 5.5 with low effort. Searching reads a lot and needs little thought, so it is where a small model saves the most. In one test, the same search of this repository cost $0.02 at API prices instead of $2.17 on Sonnet, and took one minute instead of five. The Sonnet report was more precise, so name a stronger model when details matter:

- **Once:** ask for it, for example "explore this with an agent on `claude-cli:claude-sonnet-5-6`".
- **Always:** add your own `explore.md` with a `lane`. It replaces the built-in type.

In an agent file, `lane` names a provider and optionally a model. `model: haiku`, `sonnet` or `opus` picks that model when the agent runs on Claude, and `model: inherit` keeps the model of the agent that starts it.

### Agent swarms (`/swarm`)

`/swarm <goal>` turns the current session into a native multi-agent swarm coordinated on a shared, persistent message board (`swarm-board.jsonl` + `swarm-state.json`). In normal sessions, swarm tools and guidance are not attached, so there is zero prompt or tool-schema overhead until you run `/swarm <goal>`.

- `/swarm <goal>`: activates swarm mode, attaches the four swarm tools (`swarm`, `post_message`, `read_board`, `swarm_wait`) to the coordinator and spawned workers, and starts the coordinator turn.
- `/swarm` or `/swarm board [channel|limit]`: opens the interactive full-screen Swarm Board in a rich terminal, or prints an inline snapshot in plain/piped mode (or when a limit is given). Runs even during an active turn.
- `/swarm status`: prints the roster, channel summary, and stall monitor state (runs even during an active turn).
- `/swarm post [#channel] <message>`: posts as `user` to `#channel` (default `#main`), waking `@mentioned` workers or `@coordinator`.
- `/swarm channel <list | create <name> [topic] | subscribe <ch> <member> | unsubscribe <ch> <member> | archive <ch>>`: manages topic channels.
- `/swarm kill <name|all> [--delete-branch]`: stops a worker, group prefix, or all live workers. Worktree branches are preserved by default unless `--delete-branch` is passed.
- `/swarm monitor <on|off|status>`: controls the built-in stall monitor.

Press **Alt-S** at the prompt (or inside the **Ctrl-T** agent window) to open the live Swarm Board:

| Key | What it does |
| --- | --- |
| Tab / Shift-Tab | Cycle channels (`*all`, `#main`, `#...`) |
| ↑ / ↓, Page Up / Down, mouse wheel | Scroll the message feed |
| Text, then Enter | Post as `user` to the active channel (`#main` when viewing `*all`) |
| Ctrl-T | Toggle directly to the agent window |
| Alt-S, Esc, Ctrl-D | Return to the REPL prompt |

When a session with an active `swarm-state.json` is resumed, MemoryHarness automatically restores the swarm board, channels, roster, and coordinator tools.

## Web search and pages

`webfetch` reads a page as Markdown. `websearch` uses Exa without a key by default, so your queries go to Exa. With a key from `mh login`, it uses that service: Exa, then Brave, then Tavily. To choose one, set `search` in your user configuration:

```json
{ "search": { "provider": "searxng", "url": "http://127.0.0.1:8888" } }
```

The providers are `exa`, `brave`, `tavily`, `searxng` and `claude-cli`.

## Questions from the model

When a request can mean two things, the model can ask you with numbered options. Pick a number or type your own answer. In a `-p` run nobody can answer, so the model has to decide.

## Code Mode

With the `execute` tool the model writes a short JavaScript program that calls its other tools, many at once, and gets back only the result it asked for. Reading 30 files to add up one number then costs one small answer instead of 30 files of context.

The script runs in a separate `node` process without access to files or programs of its own. It reaches the outside only through tools, and every call follows your permission rules. This needs Node on your `PATH`.

## Fast navigation

On workspaces with source files, `mh` builds an incremental polyglot code map outside the repository (`~/.memoryharness/projects/<hash>/code-map.sqlite` and `nav-memory.json`, mode `0600`):

- **Turn-1 `<repo_map>`:** A compact summary of key files, exported symbols with `L<start>-L<end>` ranges, git co-change clusters, and up to 4 recent session entries. It is built once at session open and frozen for KV-cache prefix stability.
- **Worker `<starting_map>`:** Fresh subagents and non-forked `/swarm` workers automatically receive a brief-scoped map of relevant symbols and 1-hop import/co-change neighbors.
- **`code_map` tool:** Read-only search (`query`, `path`, `kind`, `limit`) backed by SQLite FTS5 with live invalidation after every `edit_file`.
- **Smart `read_file`:** Recognized source files over 350 lines (with 3+ symbols) automatically return an `OUTLINE ONLY` view plus the first 30 lines verbatim. Pass `startLine`/`endLine` or `full: true` to read bodies verbatim, or `outline: true` to request an outline of any supported file.

Disable it for a run with `--no-code-map`, or set `"codeMap": false` in `.memoryharness.json` or `~/.memoryharness/config.json`.

### Project memory and stale-docs audit

Store durable, structured project notes outside the repository (`~/.memoryharness/projects/<hash>/memories.json`, mode `0600`, max 200 entries) and verify that docs and memories have not drifted from the codebase:

- `/remember [--kind decision|rule|fact|pitfall] [--tag <t>] <text>` saves an entry with an assigned `mem_N` ID and automatically extracts explicit workspace file paths from `<text>`.
- `/memory` (or `/memory list`), `/memory search <words>`, `/memory remove <id>`, and `/memory clear` inspect and manage saved entries.
- `/memory audit` scans `AGENTS.md`, `CLAUDE.md`, and `MEMORY.md` (walking from the git root to the workspace) plus saved memories for missing file paths and, with the code map enabled, stale `path:Symbol` or backticked symbol references. URLs, glob wildcards, and placeholders such as `<path>` or `foo/...` are ignored.
- When at least one memory exists, a compact frozen `<project_memory>` block (at most 1,200 UTF-8 bytes) is included at session start for KV-cache stability. When no memories are saved, zero bytes are added to the prompt.

## Skills

A skill is a folder with a `SKILL.md` that explains how to do one kind of task. `mh` reads them from `skills/` under `.memoryharness/`, `.agents/` and `.claude/`, in the project and in your home directory, so skills from other tools work unchanged.

The model sees each skill's name and description and loads the rest when a task matches. You can start one yourself with `/<name>`. `/skills` lists them. Set `disable-model-invocation: true` in the front matter to keep a skill for yourself.

## Custom commands

A Markdown file in `commands/` under `.memoryharness/` or `.claude/` becomes a slash command. `commands/git/review.md` is `/git:review`.

```md
---
description: Review the staged change
argument-hint: <focus>
---
Review this change, with a focus on $ARGUMENTS:

!`git diff --staged`
```

`$ARGUMENTS` is everything after the command, and `$1` to `$9` are single words. A `` !`command` `` is replaced by the command's output, under your permission rules.

## MCP servers

```sh
mh mcp add docs https://example.com/mcp
mh mcp add files -- npx -y @modelcontextprotocol/server-filesystem ~/notes
mh mcp login docs
mh mcp list
```

`--scope project` writes the server to `.mcp.json` for your team. You can also list servers under `mcpServers` in `~/.memoryharness/config.json`.

- Local servers use stdio. Remote servers use streamable HTTP, or SSE with `--sse`, with headers or an OAuth sign-in in your browser.
- A server that comes with a repository does not start until you approve it with `/mcp trust <name>`. If its settings change, `mh` asks again.
- Tools are named `<server>_<tool>`, prompts are commands named `/<server>:<prompt>`, and the model reads resources with `mcp_resource`.
- `/mcp` shows the status of each server and signs in, signs out, or restarts it.

## Plugins

A plugin is a JavaScript or TypeScript file that adds tools, commands and hooks:

```ts
import { definePlugin, defineTool } from "memory-harness";

export default definePlugin({
  name: "tickets",
  setup: ({ workspace, options, log }) => ({
    tools: [
      defineTool({
        name: "ticket",
        description: "Look up a ticket by its id",
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        isReadOnly: true,
        execute: async ({ id }) => `Ticket ${id}: ...`,
      }),
    ],
    beforeTool: ({ toolName, args }) => {
      if (toolName === "edit_file" && String(args.path).startsWith("generated/")) {
        return { block: "generated/ is written by a script" };
      }
    },
  }),
});
```

| Part | What it does |
| --- | --- |
| `tools` | Tools for the model. Without `isReadOnly`, calls ask for permission |
| `commands` | Slash commands. Return text to show, or `{ prompt }` to send to the model |
| `systemPrompt` | Text for the system prompt |
| `beforeTool` | Changes the arguments of a tool call, or blocks it |
| `afterTool` | Changes the result of a tool call |
| `onEvent` | Sees every event of every agent |
| `dispose` | Runs when `mh` closes |

`mh` loads plugins from `~/.memoryharness/plugins/`, from the project's `.memoryharness/plugins/`, and from `plugins` in your user configuration, which takes paths and package names:

```json
{ "plugins": ["~/code/my-plugin", ["mh-plugin-tickets", { "team": "core" }]] }
```

Install packages with `npm install --prefix ~/.memoryharness <package>`.

**Plugins run with your full access.** Plugins in a repository do not run until you read and approve them with `/plugins trust`, and again after any change.

## Hooks and notifications

You can run shell commands on harness events by adding a `hooks` object to `~/.memoryharness/config.json` or `.memoryharness.json`:

```json
{
  "hooks": {
    "afterEdit": [{ "command": "npx prettier --write \"$MH_PATH\"", "match": "*.ts", "timeoutMs": 15000 }],
    "beforeTool": [{ "command": "./scripts/guard.sh", "tool": "run_shell", "timeoutMs": 5000 }],
    "afterTool": [{ "command": "echo finished $MH_TOOL", "tool": "edit_file" }],
    "onTurnEnd": "echo done",
    "onPermissionNeeded": [{ "command": "./scripts/ping.sh" }],
    "onAgentDone": [{ "command": "./scripts/agent-done.sh" }]
  }
}
```

- Supported events are `afterEdit`, `beforeTool`, `afterTool`, `onTurnEnd`, `onPermissionNeeded`, and `onAgentDone`. Each event takes a command string or an array of command strings / `{ command, match?, tool?, timeoutMs? }` objects.
- Hooks run with API key variables stripped and receive `MH_EVENT`, `MH_WORKSPACE`, `MH_TOOL`, `MH_PATH`, `MH_AGENT_ID`, and `MH_STATUS` where applicable.
- Default timeout is 10s (up to 60s). Failing hooks log a warning without crashing the session. For `beforeTool`, exit code `2` or JSON stdout `{ "block": "reason" }` blocks the tool call and shows the reason to the model. Output surfaced from `afterEdit` and `afterTool` is capped at 2 KB.
- **Workspace hooks do not run until you approve them** with `/hooks trust`. Any change to workspace hooks in `.memoryharness.json` requires approval again.

Configure terminal or OS notifications in `~/.memoryharness/config.json`:

```json
{
  "notifications": {
    "enabled": true,
    "minTurnSeconds": 15,
    "onPermission": true,
    "onAgentDone": true,
    "method": "auto"
  }
}
```

Set `notifications` to `false` to disable all notifications. With `method: "auto"`, `mh` picks OSC 777 (Ghostty, Kitty, WezTerm), OSC 9 (iTerm2, Windows Terminal), or BEL (`\x07`). Set `method: "os"` to use `osascript` on macOS or `notify-send` on Linux. Notifications are automatically disabled in pipes, `--plain`, and non-TTY sessions.

## SDK

```ts
import { createHarness } from "memory-harness";

const harness = await createHarness({
  workspace: process.cwd(),
  lane: "claude-cli",
  onPermission: ({ toolName, target }) => (toolName === "run_shell" ? "deny" : "allow"),
});
try {
  const { text, usage } = await harness.run("Explain the build script");
  console.log(text, usage);
} finally {
  await harness.close();
}
```

`run` returns the answer, and `stream` yields the events as they happen. Both continue the same conversation. Without `onPermission`, everything that would ask is denied. Other options add `tools`, `plugins`, `mcpServers`, `instructions` and `onQuestion`. With `loadsFiles: false`, the harness ignores the user's and the project's configuration files; set `lane` or `model` then.

## Formulas

Formulas between `$…$` and `$$…$$` are drawn with Unicode characters: fractions, roots, sums, matrices, Greek letters, and so on. With `--plain`, without a terminal, or without a UTF-8 locale you see the LaTeX source.
