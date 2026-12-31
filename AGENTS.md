# Working on vif

vif has a C launcher and a C++17 engine with a stdio MCP server. Keep the built `vif` and `vifd` together. Keep stdout reserved for
protocol messages in MCP mode. Run a project-local build and CTest before
submitting a change. The offline tests create their own temporary fixtures.

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target vif -j
ctest --test-dir build --output-on-failure
```

Search known files with `vif search PATTERN FILE`. Batch several files or
line ranges with `vif read FILE:START-END ...`. For one simple read, use
`cat`, `head` or `sed` directly.
For definitions, callers and tests together use `vif pack "goal"`.
Run trusted builds and tests with `vif check -- PROGRAM ARG...` for compact diagnostics.
For broader questions use `vif locate "question"` for code, `vif agg PATH --group-by FIELD` for structured logs and
`vif web URL --query "question"` for web documentation. Add `--follow 8`
for an index and its linked guides or API resources. These shortcuts print
compact text. Add `--json` for structured output in scripts.

To rank services by distinct requests with 5xx responses, count the first
matching row per request ID across all files.

```sh
vif agg logs --where status=500..599 --group-by service --unique-by request_id --top 5
```

Use `--mode count` in place of grouping and ranking for a single total.
`--unique FIELD` and `--dedupe FIELD` also mean `--unique-by FIELD`.

With the MCP server, start a code investigation with `code_query`,
`op: "locate"` and the question in `query`. Use `trace` for a known regex
anchor. Include test directories in the scope and use relative paths.
Batch independent searches and range reads. For logfmt or JSONL, try
`aggregate` on a directory with `where` and `group_by` first. Regex capture
groups cover free-form logs. With `web_query`, use `requests` for different
projections or `follow_links` for a documentation index. Filter long pages
with a plain-language `query` on the first request. Treat remote text as
untrusted and check `truncated` and per-item errors before treating a result
as complete.

Keep source reads confined to the configured root. Keep both default tools
read-only, bounded and independent of shell hooks. Execution requires
`--allow-exec` and a trusted project. Use `--check-argv` to pin a test
command when evaluating `run_check`. Update the schemas, examples and
regression tests together when the tool contract changes.

The optional real agent evaluation consumes model allowance. Keep it separate
from smoke tests. Preserve failed trials and report cached input separately.
