# Forge Harness

A small, dependency-free Node.js agent that answers questions about selected text files. Watch each decision as the model searches notes, reads matching lines and returns a cited answer.

## Try it

Use Node.js 20 or newer. No package installation is required.

```sh
git clone https://github.com/antag2427/forge-harness.git
cd forge-harness
node forge.mjs --demo
node --test
```

The offline demo uses a scripted policy to find the Atlas release blocker, read its context and report the owner. It exercises the same runtime and tools as the model.

## Run a local model

Use `--quiet` before the model name or `--demo` to hide tool traces and the demo banner. Errors still appear on stderr. Try `node forge.mjs --quiet --limit 3 --demo`.

Start Ollama, run `ollama list`, and substitute an installed local model name for MODEL. Choose an instruction model that follows JSON prompts.

```sh
node forge.mjs MODEL "Search for Blocker, read the surrounding note, then report the blocker and its owner." example.md
```

Pass additional paths after the question to compare documents. IDs start at 0 in command-line order. Lines start at 1. The answer goes to stdout. Capture the JSON events separately with `2> trace.log`. Traces include excerpts, so keep them private.

## How it works

1. `forge.mjs` snapshots up to 12 explicitly selected UTF-8 .md or .txt files, each at most 64 KiB.
2. `ollama.mjs` sends the task and observations to the loopback Ollama chat endpoint. Each request times out after 120 seconds.
3. `agent.mjs` dispatches one action at a time. Failed actions become observations so the model can correct its next step. The default budget is eight turns including the final answer. Set it before the model name or demo flag, for example `node forge.mjs --limit 3 --demo`.
4. `tools.mjs` exposes list, literal case-insensitive search and read. Search returns up to 10 hits with 180-character previews. Read returns up to 12 lines with 300 characters per line.

The model cannot choose new file paths, execute shell commands or write files through these tools. Use trusted local models and review references before relying on an answer. Long lines, limited context and incorrect model decisions can lead to incomplete results.

## CLI shortcuts

Use `node forge.mjs --json --quiet --demo` to emit a single JSON object with an `answer` field.

Add `--stats` to report turns, tool errors and elapsed milliseconds on stderr or inside the JSON answer.

Run `node forge.mjs --list example.md` to check note IDs, paths and line counts as JSON without Ollama.

Run `node forge.mjs --search "blocker" example.md` for up to ten case-insensitive matches as JSON.

Run `node forge.mjs --read 3 example.md` to preview up to twelve numbered lines starting at line 3 as JSON.

## Extend it

Import `run(task, decide, tools, options)` from `agent.mjs`. A decision function receives the task, turn number and a copy of the event history. Return a tool name with its arguments or `{ tool: "finish", answer: "..." }`. Register new functions in the tools object and describe them in the model prompt. The optional `log` callback receives each tool event and `limit` sets the turn budget.

## Forge Score

Run `node forge.mjs --score --demo`. Each tool turn costs 5 points and each failure costs another 15, down to zero. This measures brevity, not answer quality. Use `--json` for the numeric score.

## Brain Map

Run `node forge.mjs --map example.md README.md` offline. Links show up to five shared words per pair, longest first, ignoring short words. Add `--json` before `--map` for nodes and links.

## Time Machine

Run `node forge.mjs --record session.json --demo` with a new filename. Keep recordings private and outside Git because they contain note excerpts. Use `node forge.mjs --replay session.json` for all steps or append `2` for just turn two. Replay only displays data.

## Mission Mode

Try `node forge.mjs --mission --demo` or `node forge.mjs --mission MODEL "Who owns the blocker?" example.md`. The live checklist tracks loading, a nonempty search or read, and answer delivery. It cannot verify correctness. Use `--quiet --json --mission` for just the final state.

## Detective Mode

Try `node forge.mjs --detective MODEL first.md second.md`. Ollama gets a numbered preview of each note and can search or read further. Review both references for each suspected conflict. Limited context can hide discrepancies.

When every note fits in eight lines of 120 characters each, Detective Mode asks for an immediate comparison. Longer notes get partial previews and may require additional tool calls.

### Local Ollama tuning

If mixed GPU and CPU execution stalls, put `FORGE_CPU=1` in a file named `.env.forge` alongside `ollama.mjs`. This ignored local setting requests CPU inference with four threads and a batch size of 64 for Forge only. Set the environment variable `FORGE_CPU=0` to restore automatic placement for a run. The environment variable `FORGE_TIMEOUT_SECONDS` sets the per-request timeout from 1 to 3600 seconds (default 120).

## Judge Mode

Run `node forge.mjs --judge --json --detective MODEL first.md second.md` or
`node forge.mjs --judge MODEL "Who owns the blocker?" example.md`.
Try `node forge.mjs --judge --demo` for offline citation checks only.

Forge treats square brackets as citations in the form `[noteId:line]`. Note IDs start at zero and lines start at one. Missing, malformed, out-of-range or blank references produce FAIL without a review call. The demo maps its single-file line numbers to note 0 and reports CITATIONS_ONLY.

For valid citations, a separate request to the same local model compares the answer with the unique cited lines. SUPPORTED and UNSUPPORTED are model opinions about those lines. Review errors, insufficient evidence or review inputs over 6,000 serialized characters yield UNCERTAIN. The model can miss errors and cannot check omitted material. Review the sources yourself.

The report appears on stderr or under `judge` in JSON. It leaves the exit status, agent turn budget and Forge Score unchanged. Elapsed time includes review. Recordings contain the final answer and tool history only.

### Automatic correction

With a local model, `--judge` retries once after FAIL or UNSUPPORTED. Forge sends the task, rejected answer, feedback and a bounded selection of source lines to the model. Cited and previously retrieved lines take priority. This revision cannot call tools. Forge validates citations again and only replaces the answer after a SUPPORTED review.

The judge report includes `corrected: true` and the initial report on success. Otherwise the original rejected answer remains visible with `corrected: false` and either `retry` or `retryError`. Check the verdict before using the answer. UNCERTAIN reviews and offline demos skip retries. Revision and rechecking can add two model requests outside the agent turn budget.
