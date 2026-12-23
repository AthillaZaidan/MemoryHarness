# Evaluation guide

The evaluation suite answers two questions:

1. Do branching and output offloading save context and money without losing information the agent needs later?
2. Does the harness keep the provider's prompt cache intact?

The offline suite makes no network calls and costs nothing. Replies are scripted, time is virtual, and caching is simulated, so every run gives the same numbers. The rest of the stack is real: session store, artifact store, workspace snapshots, tools, git, output interceptor and agent loop.

## Run it

```sh
bun run bench
```

This is the same as `mh bench`. With Node 26 or later, you can also run `node src/cli/index.ts bench`. It gives the same numbers but takes about twice as long: 19 seconds against 10 under Bun on a busy Apple M5.

The suite does not force its temporary session files to disk, because nothing needs them after the run. Real sessions still do. The suite needs `git` on your `PATH`, and works in temporary directories that it deletes afterwards. `bun test` runs the same scenarios as tests.

To run part of the suite, or change the output, add options:

```sh
bun run bench --scenarios S3,S5 --arms A,B3 --no-conformance --json
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--scenarios <list>` | all six | Scenarios to run, separated by commas |
| `--arms <list>` | `A,B1,B2,B3` | Arms to compare, separated by commas |
| `--no-conformance` | off | Skip the conformance checks |
| `--json` | off | Print the full report as JSON instead of Markdown |

| Exit code | Meaning |
| --- | --- |
| `0` | Every offline gate that ran passed |
| `1` | A gate failed, or the run stopped with an error |
| `2` | An option was not valid |
| `130` | Interrupted with Ctrl-C |

Inside an `mh` session, `/bench` runs the full suite and `/bench S1,S2` runs part of it; Ctrl-C cancels it. From code, call `runEvalSuite({ scenarios, arms, includeConformance, signal })` from `src/eval/runner.ts`.

Gates that compare arms need both arms. If you leave out `A`, the 40% context gates are skipped. If you leave out `A` or `B1`, the S1 break-even gates are skipped. A skipped gate appears as `SKIPPED` with the arms it needs, and the first line counts them: `Overall: **PASS** (3 gates skipped)`. It does not fail the run, but it was not checked either. In JSON it has `"skipped": true` and `"passed": false`. `S6` does not use arms.

## The four arms

Each scenario runs the same task four times, with different features switched on.

| Arm | Branch and fold | Output offloading |
| --- | --- | --- |
| `A` | off | off |
| `B1` | on | off |
| `B2` | off | on |
| `B3` | on | on |

`A` is a fair baseline: one linear conversation with correct cache breakpoints. Any saving is measured against a well-cached agent, not an uncached one.

## What the report shows

| Column | Meaning |
| --- | --- |
| Hit Rate % | Share of input tokens read from cache |
| Cost USD | Cost of every request, including requests inside branches |
| Uncached Tokens | Input tokens neither read from nor written to cache |
| Cache Write Tokens | Input tokens written to cache |
| Avoidable Misses | Tokens sent before that should have been cached but were not |
| Peak Trunk Context | Largest request on the main conversation |
| Context Area | Sum of main-conversation request sizes over all turns |
| Recall % | Share of planted facts the agent could still answer |
| Task | Result of a hidden check that the scripted agent does not see |
| Validity Failures | Malformed requests, such as a tool call with no result, plus agent loop errors |
| Pass Gates | Result of the whole scenario, repeated on each of its rows |

Token counts are estimates of four characters per token. Costs use the Claude Sonnet 5.6 prices in `src/core/pricing.json`.

Hit rate alone can mislead. In `S5`, `B1` has a much lower hit rate than `A` and still costs less, because it sends far fewer tokens. Compare cost and context first.

## Simulated providers

The simulator hashes the exact bytes of each request and applies each provider's caching rules.

| Profile | Minimum prefix | Breakpoints | Lifetime | Read price | Write price | Other rules |
| --- | --- | --- | --- | --- | --- | --- |
| `claude-sonnet-5-6` | 512 tokens | up to 4, explicit | 5 minutes, renewed on use | 0.05× | 1.25× | Looks back 20 blocks from a breakpoint |
| `gpt-5-6` | 1,024 tokens | implicit | 30 minutes | 0.1× | 1.25× | Rounds cached tokens down to a multiple of 128 |
| `gemini-4` | 4,096 tokens | implicit | 5 minutes | 0.05× | 1× | Never caches the last 2,050 tokens |

`S1` to `S5` use the Claude profile. `S6` also uses the Gemini profile. The suite does not exercise the OpenAI profile.

## Scenarios

### S1: when does a branch pay for itself?

The agent holds a 50,000-token conversation, explores 2,000, 10,000 or 40,000 tokens of files, then keeps working. A branch costs extra up front and saves a little on each later request. The scenario finds the number of later requests at which `B1` becomes cheaper than `A` and compares it with this formula:

```text
N = (2 · P · read + C · output + (C + S) · write) / ((D − S) · read)
```

| Symbol | Meaning |
| --- | --- |
| `N` | Later requests needed to break even |
| `P` | Tokens in the conversation before the branch |
| `D` | Tokens explored |
| `C` | Tokens in the `branch` call |
| `S` | Tokens in the fold summary |
| `read`, `write`, `output` | Price per token |

The `2` counts the two extra requests a branch adds: one to open it and one to fold it. The formula is a simplified model, so the gate allows a 10% difference.

| Explored | Measured break-even | Formula |
| --- | --- | --- |
| 2,000 tokens | 52.7 requests | 50.3 |
| 10,000 tokens | 10.8 requests | 10.5 |
| 40,000 tokens | 2.7 requests | 2.6 |

Small explorations are not worth a branch: 2,000 tokens do not pay back within 50 later requests. The comparison table shows the 40,000-token case after 60 later requests.

### S2: discarding a branch that changed files

The agent tries a fix that edits two tracked files and adds an ignored `node_modules` file, then discards the branch. Discarding drops the conversation, not the file changes. The scenario checks that:

- the discard message names exactly the two tracked files and links a patch with both edits
- ignored files are not listed
- the agent then reads the files as they are on disk and repairs them without a failed edit

### S3: an error in the middle of a large output

Five large outputs hide one fact each:

- a 5,000-line test log with the real error on line 3,420 and 20 similar decoy errors
- the same log with 20 different decoy errors
- the same log with colour codes and Unicode text
- a search with 1,000 matches
- a 200 KB single-line JSON file with an integer too large for JavaScript numbers and duplicate keys

The report shows whether each fact was already visible in the shortened output or needed an `unfold` call. With offloading, only the first log shows its error directly. The other four take one `unfold` each.

### S4: recalling details after a fold

The agent reads notes with ten facts and folds them into a summary that keeps three. It is then asked about the other seven: four in the notes' own words and three in different words. It is also asked two questions the notes cannot answer.

The scripted agent searches with the words in the question, and it recognises a fact whenever the text is in front of it. The scenario therefore measures whether the harness can bring the fact back, not how well a model reads.

| Arm | Same words | Different words | Invented answers |
| --- | --- | --- | --- |
| `A`, `B2` | 100% | 100% | 0 |
| `B1`, `B3` | 100% | 0% | 0 |

This is a real limit of `unfold`. It matches literal text, so it cannot find "retried 6 times" from "how many attempts". `A` and `B2` do better because the full notes are still in the conversation. A real model may do better than 0% by guessing synonyms or reading the stored output page by page. Put anything you will need later in the fold findings.

Recall for different words is reported but has no gate. Branching also costs more than `A` here, because every question triggers searches.

### S5: three dependent tasks in a small repository

The agent works in a temporary TypeScript repository with a duration-parsing bug. It finds the cause, tries two approaches, then implements the one that worked. The first approach is discarded but its edit stays on disk, so the last task must undo it. A hidden check decides whether the task passed.

`B3` uses the default 5,000-token fold threshold. Offloading makes two of its branches small enough to stay inline instead of folding.

### S6: deliberate cache bugs

Each case runs twice: once with a bug that must be reported and once with a control that must stay clean.

| Bug | Control |
| --- | --- |
| 6-minute pause | 4-minute pause |
| 24-block branch without a breakpoint at the fork | The same branch with the breakpoint |
| 400-token turns on Gemini | The same turns on Claude |
| Different JSON key order in an earlier message | Different key order in a tool schema, which the harness sorts |
| Changed effort setting | Unchanged effort setting |

These misses are intended, so `S6` stays out of the comparison table.

## Conformance checks

`src/eval/conformance.ts` tests the request protocol itself. These checks are suitable for CI.

| Check | What it proves |
| --- | --- |
| Prefix identity | Each request in a chain starts with the exact bytes of the one before |
| Return to trunk | After a fold, the conversation up to the branch is unchanged |
| Tool pairing | Every tool call has exactly one result, across randomised valid and invalid calls |
| Crash recovery | Cutting the session log after any record, even without its final newline, still reloads to a session that can continue |
| Replay | The same script produces identical requests |

## Pass gates

### Offline gates

These run every time and must all pass:

- 0 validity failures
- 0 avoidable miss tokens in `S1` to `S5`
- every conformance check passes
- `S1` break-even is within 10% of the formula
- `B2` and `B3` peak trunk context is at least 40% below `A` in `S3` and `S5`
- every planted fact is recalled in `S3`, and every same-words question is answered in `S4`
- 0 invented answers in `S4`
- the hidden checks pass in `S2` and `S5`
- `S6` reports every bug and no control

### Live gates

Offline results show that the harness works as designed. They do not show how a real model behaves: when it chooses to branch, how good its summaries are, or whether it searches well. Those questions need live runs.

The live runner is not implemented yet. `mh bench` runs offline only, and it rejects `--max-spend-usd` as an unknown option. When the live runner exists, it must have an API key and an explicit spending limit, `--max-spend-usd`, before it sends anything. Its planned gates are:

- `B3` task success is at least equal to `A`
- `B3` peak trunk context is at least 40% below `A` in `S3` and `S5`
- simulated cached-token counts are within 10% of the provider's own counts
- `S3` recall is at least 90%
- `S4` recall is reported as measured, with 0 invented answers

Live results vary, so each scenario and arm will need at least 10 runs, reported as a median and interquartile range.
