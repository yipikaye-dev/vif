# Contributing to Vif

Use a C++17 compiler and the [build dependencies](README.md#build-from-source). For the full offline test suite, install Node.js 22, Python 3, zsh, ripgrep and the OpenSSL command-line tools. CMake fetches pinned source dependencies on the first configuration.

## Build and test

Run from a source checkout.

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON
cmake --build build --target vif --parallel 4
ctest --test-dir build --output-on-failure --no-tests=error
```

Keep `build/vif` beside `build/vifd`. Check that CTest includes `vif-integration` and `vif-fixtures`. They need Node on PATH at configuration time. The integration suite includes the CLI, MCP, proxy, SDK and dashboard tests. To iterate on specific cases with synthetic data, run

```sh
VIF_LOG= VIF_BIN="$PWD/build/vif" node --test tests/diagnostics.test.mjs tests/proxy.test.mjs eval/v04_retrieval.test.mjs
```

Use a separate build directory with `-DVIF_ENABLE_PDF=ON` and poppler-cpp for PDF coverage. [Standalone packages](packaging/README.md) keep PDF off.

## Add a CLI Filter in 5 Minutes (Zero C++ Required)

Start with a folder called `queue-list/`. Save the following as `queue-list/filter.toml`. This example removes progress noise, folds repeated worker messages and keeps warnings even if they match the progress rule.

```toml
name = "queue-list"
match = ["queue", "list"]
read_only = true
on_error = "keep"
strip_ansi = true
dedup = true

keep_head = 1
keep_tail = 1
max_bytes = 2048
strip = ['^progress ']
keep = ['(?i)warning|error', 'https?://']
replace = [
  { pattern = '^worker [0-9]+ ', with = 'worker ' },
]
```

Add two tiny files alongside it. Include the final newline in each.

```sh
printf '%s\n' QUEUE 'progress 30%' 'worker 1 ready' 'worker 2 ready' 'progress warning: stalled' '2 workers' > queue-list/raw.txt
printf '%s\n' QUEUE 'worker ready x2' 'progress warning: stalled' '2 workers' > queue-list/expected.txt
vif filter --test queue-list
```

The test reads the files locally. It never launches `queue`. To model a failed command, add `meta.json` containing `{"exit_code":1,"min_reduction_pct":20}` and set the expected bytes accordingly.

To contribute the rule, move `filter.toml` to `filters/queue-list.toml` and place the remaining files in `tests/fixtures/filters/queue-list/`. Rebuild once and run `build/vif filter --test tests/fixtures/filters`. CMake embeds the rule in `vifd` and CTest checks the fixtures. Use synthetic output with no secrets or private paths. See [rule syntax and trust settings](docs/queries.md#add-a-cli-filter-in-5-minutes-zero-c-required).

## Native boundary and concurrency checks

Use a separate dynamic build for each sanitizer configuration. Repeat with `-DVIF_SANITIZERS=thread` in another build directory. Instrumented binaries require their runtime libraries.

```sh
cmake -S . -B build-asan -DVIF_SANITIZERS=address,undefined -DBUILD_TESTING=ON
cmake --build build-asan --target vif --parallel 4
LC_ALL=C ctest --test-dir build-asan --output-on-failure
LC_ALL=en_US.UTF-8 ctest --test-dir build-asan --output-on-failure
```

The default suite runs a seeded property test and concurrent daemon and loopback proxy clients. With a Clang toolchain that provides libFuzzer, configure a separate build with `-DVIF_LIBFUZZER=ON`, build `--target vif_fuzz`, then run `./vif_fuzz -runs=10000 -max_len=2048` inside that build directory. Use only generated inputs.

## Measure changes

```sh
VIF_LOG= VIF_BIN="$PWD/build/vif" node eval/proxy_delta_bench.mjs
node eval/run.mjs --binary "$PWD/build/vif" --smoke --suite agent
```

The first command compares appended histories with full rewrites, including a byte equality check. The second runs scored offline fixtures. Report the host, build ID, sample count, latency and correctness. [Live agent experiments](eval/README.md) use model allowance and run separately.

Add a regression test for the failure you are fixing. Keep the C launcher free of C++ dependencies, preserve MCP stdout framing and document changes to user-visible behavior. Use generated fixtures and keep local logs, provider credentials and release binaries out of commits.
