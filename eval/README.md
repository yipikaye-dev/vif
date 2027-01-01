# Evaluate Vif

Run commands from the repository root with Node.js 22.12 or newer (see `.node-version`). The offline checks require a local build with both binaries in the same directory. They use generated fixtures and loopback servers. No account or API key is required.

## Offline checks

```sh
export VIF_BIN="$PWD/build/vif"
node eval/run.mjs --binary "$VIF_BIN" --smoke --suite agent
node --test eval/test.mjs eval/*.test.mjs
node eval/proxy_bench.mjs
VIF_BENCH_TOOLS=1 node eval/proxy_delta_bench.mjs
```

The smoke suite checks eight tasks covering code, logs, documentation and a failing test. The proxy benchmark compares first and repeated requests. The delta benchmark compares appended histories against full rewrites and checks every frozen prefix. On an idle release build, set `VIF_DELTA_MAX_MS=1` to enforce a one-millisecond median target.

### Gate an offline run

[The reference](baseline.json) records eight smoke tasks on macOS arm64
with Vif 0.6.7 build `fc9caea4ad28`. Before any edits, save
`pre_loop_sha=$(git rev-parse HEAD)` outside the checkout. Use a fresh
report filename each time.

```sh
node eval/run.mjs --binary build/vif --smoke --suite agent --no-journal --out eval/runs/candidate.json
node eval/gate.mjs --binary build/vif --base "$pre_loop_sha" eval/runs/candidate.json
```

Use `--binary` to verify the reported launcher and companion engine against
the files on disk. Rebuilds may change both hashes. The only way to omit
`--binary` is `--same-binary`, which requires both hashes to match the
reference. Combine the flags to check all three pairs.

The fixture revision hashes `eval/fixtures.mjs`, `eval/run.mjs`, `eval/report.mjs`
and `eval/agent.mjs` in order with SHA-256. Each file contributes its
repository-relative path, NUL, decimal byte length, NUL and raw bytes.
The revision, suite, platform, model and task set must match. Every task
must pass without increasing its query count or MCP response bytes. Offline
checks use no model allowance. Paid comparisons check each arm, mode and
round separately.

The gate checks the working tree, index and committed changes from the
specified ancestor through the current commit. Without `--base`, it requires
a local `origin/main` ref that is an ancestor. Only use
`--allow-protected-changes` for approved edits. Source archives require
`--allow-no-git` without a base. Use `--no-journal` for read-only runs.

Use `--write-baseline --baseline FILE` on a full run to generate a separate
reference. Only omit `--baseline FILE` to replace the approved offline
reference after review. Never edit measurements by hand.

### Debug evidence probe

Run `node eval/v04_bench.mjs --probe-debug` to test which incident facts survive a local proxy round trip. The [proxy comparison](proxy-063.md) explains how to interpret the separate eight-call replay and tool schema measurements. The replay measured selected facts and token counts, not provider billing.

### Other local benchmarks

- `node eval/retrieval.mjs` measures MCP responses and latency. The optional `--tokens` flag requires a locally installed `js-tiktoken`.
- `node eval/log-throughput.mjs` checks log aggregation on generated JSONL and logfmt records.
- `node eval/zero_fork.mjs --samples 60` compares a persistent zsh session and SDKs with new processes. This benchmark uses synthetic files, zsh, ripgrep and Python 3.

## Compare your own Codex prompts

```sh
node eval/live_ab.mjs --ui --open
```

The viewer binds to [127.0.0.1:4173](http://127.0.0.1:4173) and reads local usage and comparison logs. It makes no model calls. **Saved benchmarks** includes two earlier studies with different tasks and baselines. The [CLI data](benchmarks/cli.json) contains 20 pairs and the [MCP data](benchmarks/mcp.json) contains 32. These are projections of recorded runs for the viewer. They retain times, token counts, outcomes and call summaries. They exclude prompts, answers and machine details. Use them as examples, not performance predictions for your system.

**The following modes make paid model calls.** Use trusted repositories and an authenticated Codex CLI. Close the viewer before starting a watcher on the same port.

```sh
node eval/live_ab.mjs --prompt "Where is the default PDF setting?" --mode cli --cwd .
node eval/live_ab.mjs --watch --ui --open
```

Watch mode starts at the end of local Codex session files. Use `--backfill N` only if you want to process earlier turns. The watcher sends eligible prompts for another model run and may repeat public GET requests. It records readable prompt previews and command summaries on disk. Avoid sessions containing sensitive data. Eligible edits run in disposable local workspaces with network access disabled for tools. See [security guidance](../SECURITY.md).

Step comparisons time the two sides locally in alternating order. The default VIF1 path can reuse a resident socket. Use `--step-transport cli` to measure a new Vif process per command. A step speedup measures command latency. Full-turn timings also include model responses, tool selection and retries. The dashboard labels estimated payload savings at four bytes per token separately from provider usage.

## Run a paid benchmark

Use a new output path per run. Preserve failed attempts, compare the same inputs and keep provider-reported cached tokens separate from total input. These examples use the Codex account configured on this machine.

```sh
node eval/run.mjs --binary "$VIF_BIN" --run --suite agent --mode both --rounds 2 --out eval/runs/agent.json
node eval/report.mjs eval/runs/agent.json --details
node eval/transports.mjs --run --binary "$VIF_BIN" --rounds 2 --out eval/runs/transports.json
node eval/transport_report.mjs eval/runs/transports.json
```

Use `--model MODEL` for an available model. The transport benchmark compares standard shell tools, Vif CLI and Vif MCP. Use `--cli-only` for a two-arm run pinned to this checkout’s CMake file. To compare two agent ledgers, run `node eval/compare.mjs FIRST.json SECOND.json`.

The optional [three-arm runner](v04_bench.mjs) starts 30 paid Codex sessions across five tasks using an OpenRouter account. The [proxy-only runner](proxy_live.mjs) compares a direct connection with a local proxy. Both require `OPENROUTER_KEY_FILE` pointing to a private credential file, `VIF_EVAL_CATALOG` pointing to a local model catalog and `VIF_EVAL_MODEL` naming a model in it. Review the [tasks and scoring](v04_tasks.mjs) first. Run either benchmark with `--live NEW_REPORT.json`. Generate tables offline with `node eval/v04_report.mjs NEW_REPORT.json` or `node eval/proxy_report.mjs NEW_REPORT.json`, respectively.
