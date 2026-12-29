# Forge Harness

Forge is a local Node.js CLI for investigating documents and repairing failing JavaScript tests. **Research Mode** follows leads across a folder and cites the lines behind each finding. **Workbench** proposes small code changes, runs tests in Docker, and shows you the diff before writing anything to your project.

[Quick start](#quick-start) · [Research Mode](#research-mode) · [Workbench](#workbench) · [Command reference](#command-reference) · [Testing](#testing)

| What you want to do | Command | Requirements |
| --- | --- | --- |
| Try the agent, inspect notes, or replay a run | `--demo`, `--search`, `--map`, `--replay` | Node.js 20+ |
| Ask about specific files or compare two accounts | `MODEL "question" FILE...`, `--detective` | Node.js and Ollama |
| Investigate a directory and save a report | `--research MODEL "question" DIRECTORY` | Node.js and Ollama |
| Diagnose failing tests and review a patch | `--work MODEL "task" DIRECTORY` | Node.js, Ollama, and local Docker |

## Quick start

No npm install is required. The offline demo uses a scripted policy and the same search and read tools as the standard agent.

```sh
git clone https://github.com/antag2427/forge-harness.git
cd forge-harness
node forge.mjs --quiet --demo
```

You should see three lines from [example.md](example.md).

```text
[3] Blocker: importing large CSV files freezes the preview.
[4] Owner: Priya
[5] Next step: stream the first 100 rows and retest.
```

For model-driven commands, start [Ollama](https://ollama.com/) and run `ollama list`. Replace `MODEL` below with the exact name of an installed local instruction model that supports structured JSON output. Forge uses `http://127.0.0.1:11434/api/chat`.

```sh
node forge.mjs --judge MODEL "Who owns the blocker? Cite the source line." example.md
```

Put options **before** the model name or mode. The answer goes to stdout. Progress and diagnostics go to stderr.

## Research Mode

The [Atlas example](examples/atlas) contains a blocker, an owner, and two different launch dates. Run this from the repository root.

```sh
node forge.mjs --report atlas.md --record atlas.json --research MODEL "What blocks the Atlas launch, who owns the CSV fix and do the launch dates agree?" ./examples/atlas
node forge.mjs --replay atlas.json
```

A good report preserves the disagreement. Open the references below to check the evidence yourself.

| Report section | Example result | Evidence |
| --- | --- | --- |
| Findings | CSV imports freeze the preview. Priya owns the fix. | [issue.md, lines 1–2](examples/atlas/issue.md#L1-L2) |
| Conflicting evidence | The plan says May 17. The roadmap says May 10. | [plan.txt, line 1](examples/atlas/plan.txt#L1) and [roadmap.md, line 1](examples/atlas/roadmap.md#L1) |
| Open questions | Which launch date is current? | Neither note establishes that it supersedes the other. |

**How the report is built**

1. Forge snapshots eligible notes and asks the model for up to four search objectives. It ranks keyword matches, looks at related files, and keeps nearby lines.
2. The model can request follow-up searches for missing facts or conflicting evidence. The default budget is eight searches. Planning, synthesis, and review calls are separate.
3. Judge Mode checks each proposed finding against retrieved lines. A rejected claim gets one correction attempt. Only supported claims reach the findings, and conflicts need two distinct references.
4. The Markdown report includes source paths, line numbers, coverage, and the number of withheld claims. Use `--quiet --json` for the evidence and individual decisions in `research.reviews`. Check `accepted` before using a draft.

**Scope.** Research indexes up to 100 UTF-8 `.md` or `.txt` files of up to 64 KiB each, with at most 10,000 directory entries and 30,000 nonempty lines. It skips links, dot-prefixed entries, and common dependency and build directories. Working memory holds up to 24 excerpts of 350 characters each for one run. A report can miss relevant material. Check the originals before acting on it.

Choose new paths for `--report` and `--record` outside the input directory. Forge refuses to overwrite either file. Omit both options to print the report without saving it.

## Workbench

Workbench targets small, dependency-free JavaScript projects with failing [Node.js test runner](https://nodejs.org/api/test.html) cases. Start a local Docker engine running Linux containers and pull the test image once. Workbench uses the local image and does not pull during a repair.

```sh
docker pull node:22-alpine
```

<details>
<summary><strong>Try a reproducible bug in a disposable cart project</strong></summary>

Create a folder named `cart` alongside the Forge repository, so its deliberately failing tests stay outside Forge’s own suite. Save these two files inside it.

**`../cart/cart.mjs`**

```js
export function totalCents(unitCents, quantity, discountCents = 0) {
  const subtotal = unitCents * quantity
  return Math.max(0, subtotal + discountCents)
}
```

**`../cart/cart.test.mjs`**

```js
import test from 'node:test'
import assert from 'node:assert/strict'
import { totalCents } from './cart.mjs'

test('multiple items without discount', () => assert.equal(totalCents(125, 3), 375))
test('subtracts a flat discount once per order', () => assert.equal(totalCents(125, 3, 25), 350))
test('total never drops below zero', () => assert.equal(totalCents(100, 2, 250), 0))
```

One test should pass initially. The correct fix subtracts the discount while keeping the zero floor.

</details>

From the Forge directory, use the sample above or replace `../cart` with your project path.

```sh
node forge.mjs --work MODEL "Fix the order discount calculation so all cart tests pass." ../cart
```

For the sample, look for this change in the proposed patch.

```diff
-  return Math.max(0, subtotal + discountCents)
+  return Math.max(0, subtotal - discountCents)
```

**Review the diff before typing `APPLY`.** Press Enter to reject it. For a preview that never prompts or applies changes, use `--json` or `--quiet`.

```sh
node forge.mjs --quiet --json --limit 2 --work MODEL "Fix failing totals" ../cart
```

Inspect `workbench.status`, `workbench.attempts`, and `workbench.patch`. An already passing baseline needs no edit. If Forge exhausts its attempts without a verified patch, the CLI exits with code 1 and discards the candidate.

### What happens before approval

- **Baseline.** Forge runs the original tests and follows imports and stack frames to select up to three relevant source excerpts.
- **Repair.** The model proposes one exact text replacement per attempt. Forge rejects ambiguous matches and edits to recognized tests or `package.json`. A checkpoint must reduce failures without losing previously passing tests or changing the test inventory.
- **Verification.** A complete fix must pass again in a fresh container. The same model then reviews the old and new code in a separate request. Forge checks the project snapshot again before writing approved edits.

Each run streams a snapshot into a non-root container without a host project mount or external network. The container has a read-only root filesystem, temporary storage, one CPU, 384 MiB of RAM, and a 30-second host timeout. Node permissions restrict writes and subprocesses. Use trusted projects and images. A passing suite and a model review can still miss defects.

**Project limits.** Forge includes `.js`, `.mjs`, `.cjs`, and `package.json` files. Use simple ASCII paths and distinct named tests such as `cart.test.mjs`. Skipped and todo cases are unsupported. The snapshot allows up to 100 files, 64 KiB per file, and 1 MiB total. Projects that need installed packages, build steps, or external services are outside this workflow.

## Command reference

Use `node forge.mjs --help` for the full invocation list. The following commands work offline.

```sh
node forge.mjs --list example.md
node forge.mjs --search "blocker" example.md
node forge.mjs --read 3 example.md
node forge.mjs --map example.md examples/atlas/issue.md
node forge.mjs --mission --score --stats --demo
node forge.mjs --record demo.json --demo
node forge.mjs --replay demo.json 2
```

**Brain Map** (`--map`) shows up to five shared keywords per pair of files. **Time Machine** (`--replay`) displays the saved steps or a single turn without executing tools or contacting the model.

For **Detective Mode**, give at least two files. The model receives numbered previews and can investigate further when a note exceeds eight lines or a line exceeds 120 characters.

```sh
node forge.mjs --judge --detective MODEL examples/atlas/plan.txt examples/atlas/roadmap.md
```

You can select up to 12 UTF-8 `.md` or `.txt` files of up to 64 KiB each. A citation like `[0:3]` means line 3 of the first file. Search returns up to ten literal matches. Read returns up to twelve lines.

| Option | Behavior |
| --- | --- |
| `--limit N` | Standard agent and Detective Mode default to 8 turns including the answer. Research defaults to 8 searches. Workbench defaults to 3 attempts and accepts 1–5. |
| `-q`, `--quiet` | Hide progress. Workbench runs in preview mode. |
| `--json` | Emit structured output on stdout. Workbench runs in preview mode. |
| `--mission` | Show the agent checklist or the final Research Mode checklist. |
| `--stats` | Report turns, recorded errors, and elapsed milliseconds. |
| `--score` | Forge Score starts at 100, deducts 5 per recorded step and 15 per recorded tool error, and stops at zero. The score rewards shorter runs. |
| `--record FILE` | Save the event history and final answer to a new file. |
| `--report FILE` | Save a Research Mode Markdown report to a new file. |
| `--judge` | Check the standard or Detective Mode answer. Research already checks individual claims. The offline demo checks citation structure only. |

### Reading a Judge Mode verdict

Missing, malformed, blank, and out-of-range citations produce `FAIL`. With valid references, the local model compares the answer with the cited lines and returns `SUPPORTED`, `UNSUPPORTED`, or `UNCERTAIN`. Failed review requests and review inputs over 6,000 serialized characters yield `UNCERTAIN`.

After `FAIL` or `UNSUPPORTED`, the standard agent can revise once without calling tools. A revision replaces the original only after a `SUPPORTED` review. Otherwise the original stays visible. Inspect `judge.verdict` and `judge.corrected` in JSON. Review does not change the standard agent’s exit code. Offline demos return `CITATIONS_ONLY` for valid references.

### Local settings and privacy

- **Model connection.** If Forge cannot reach Ollama, check `ollama list` and start the local service. If inference stalls, set `FORGE_CPU=1` in an ignored `.env.forge` beside [ollama.mjs](ollama.mjs). This requests four CPU threads and a batch size of 64. Set the environment variable `FORGE_CPU=0` to restore automatic placement.
- **Timeouts.** The `FORGE_TIMEOUT_SECONDS` environment variable accepts 1–3600 seconds per model request. The default is 120 seconds. A run can include several requests.
- **Data handling.** Model requests can include selected text, code, and test failures. Keep reports, recordings, JSON output, and traces private. They can contain source excerpts and rejected drafts. Replay reads the recording locally.

## Testing

The default suite uses scripted model responses and requires only Node.js.

```sh
node --test
```

To include the Docker integration test, start Docker, pull `node:22-alpine`, and run the command for your shell.

```sh
# Bash or zsh
FORGE_TEST_DOCKER=1 node --test
```

```powershell
# PowerShell
$env:FORGE_TEST_DOCKER = '1'
node --test
```

The integration test exercises a disposable project, including file-write and subprocess restrictions, repair, approval, and a fresh test run. To check a real model, try the Atlas and cart examples above.

## Extending Forge

Start with [agent.mjs](agent.mjs) for `run(task, decide, tools, options)`. A decision function receives the task, turn number, and a copy of the history. Return a tool action or `{ tool: "finish", answer: "..." }`. Register tools in [tools.mjs](tools.mjs) and describe them in the model prompt. The `log` callback receives tool events.

[research.mjs](research.mjs) coordinates retrieval and claim checks. [workbench.mjs](workbench.mjs) manages repair attempts, [workbench-project.mjs](workbench-project.mjs) handles edits, and [workbench-sandbox.mjs](workbench-sandbox.mjs) runs tests.
