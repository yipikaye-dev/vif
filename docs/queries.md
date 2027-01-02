# vif v0.6.11 query guide

[Install and connect vif](../README.md) · [Source and logs](#from-source-to-logs) · [Web](#from-web-pages-to-fields) · [Builds and tests](#optional-build-and-test-checks) · [Usage statistics](#local-usage-statistics) · [Output limits](#output-limits)

The examples use a local build from the repository root. For an installed binary, substitute `"$HOME/.local/bin/vif"` for `./build/vif`. Check that `vif --version` prints `vif 0.6.11`. Use `vif schema` to inspect both read-only tool definitions.

## Manual updates

Use these commands for a standalone installation in a bin directory you own. For a package manager installation, update through the package manager.

~~~sh
vif update --check --json
vif update --dry-run
vif update
vif --version --build-id
~~~

The default manifest is `https://vif.yipikaye.dev/releases/latest.json`. A check fetches only metadata. A newer version or the same version with a different build ID qualifies. Vif skips older versions unless you explicitly pin one with `--version X.Y.Z`, which selects `/releases/vX.Y.Z/manifest.json`. Pins also accept `X.Y.Z-beta.N`. The `--manifest-url URL` flag overrides `VIF_UPDATE_URL` and the default feed. Only choose a release server you trust. A dry run downloads and runs the staged executables for verification.

Vif checks the archive size and SHA-256, validates its paths, then checks the architecture, macOS signatures and reported version and build ID of both binaries. Each file is replaced by rename. The old engine is restored if replacing the launcher fails. Settings and usage logs stay in place. The previous query daemon finishes active requests and retires. [Managed proxies](#background-proxy-service) switch builds when idle. Restart a foreground proxy yourself when convenient. See [update security](../SECURITY.md#software-updates).

## Automatic updates

Automatic updates default to off for source builds and manual installs. The hosted installer enables them unless you opt out. When enabled, eligible `vifd` activity can trigger a background check and install a verified release using the same checks and proxy handover as a manual update. Vif checks at most once per rolling 24 hours across processes. Commands handled entirely by the C launcher, `vif doctor` and `vif update` do not trigger a background check.

| Command | Action |
| --- | --- |
| `vif update --auto on [--manifest-url URL]` | Save the setting and optionally a trusted manifest URL. |
| `vif update --auto off` | Disable the saved setting. |
| `vif update --status [--json]` | Show the effective setting, reason, feed, current build and last check result without contacting the feed. |

`VIF_AUTO_UPDATE=1` overrides a disabled setting. Any of `DO_NOT_TRACK=1`, `VIF_NO_AUTO_UPDATE=1` or `VIF_AUTO_UPDATE=0` blocks background updates even when enabled. `VIF_UPDATE_URL` overrides the saved feed. Manual updates remain available.

Vif stores settings in `$XDG_CONFIG_HOME/vif/update.json` (default `~/.config/vif/update.json`, mode `0600`) and the last check in `$XDG_STATE_HOME/vif/update-state.json` (default `~/.local/state/vif/update-state.json`). A failed check leaves your command running normally. Inspect `last_result` with `vif update --status --json`.

## Agent setup

`vif init` defaults to `--codex --global`. Claude Code also defaults to global scope. Add `--project` to configure only the current directory. Cursor always uses project instructions.

Use `vif init --all --dry-run` to preview changes for detected agents. Vif checks for `.codex`, `.claude` and `.cursor` directories in the current directory and home, plus project `AGENTS.md` and `CLAUDE.md` files.

- `vif init --all` sets up detected Codex and Claude Code installations globally. It skips Cursor and falls back to Codex if neither global agent is detected.
- `vif init --all --project --with-hook` configures all detected agents in the current project. Cursor gets instructions only. If no agents are detected, choose one explicitly.
- `vif init --all --uninstall` removes Vif instructions and managed hooks in the selected scope. Add `--project` for project setups.

In a terminal, `vif init --interactive` suggests `all` for multiple eligible agents or the one detected agent. For Codex and Claude Code, Enter accepts global scope. At `Auto-route shell commands through Vif? [Y/n]`, press Enter to include the [Bash router](#optional-bash-router) or type `n` or `no` to skip it. Check the proposed changes, then type `y` to apply them. For a single agent, interactive removal keeps the hook unless you confirm its removal.

| Agent | Project | Global |
| --- | --- | --- |
| `--codex` | `AGENTS.md` | `~/.codex/AGENTS.md` |
| `--claude` | `CLAUDE.md` | `~/.claude/CLAUDE.md` |
| `--cursor` | `.cursor/rules/vif.mdc` | Project only |

To preview and install the Codex hook in one trusted project, run these commands from its root.

```sh
vif init --codex --project --with-hook --dry-run
vif init --codex --project --with-hook
```

`--dry-run` previews changes without writing files. Rerun setup to update only the four lines between `<!-- BEGIN vif -->` and `<!-- END vif -->`. New Cursor rules use `alwaysApply: true`.

To remove instructions, repeat the original agent and scope with `--uninstall`. Include `--project` for project setups created before 0.6.6. Single-agent scripts manage the hook only with `--with-hook`. For example, undo the project install above with `vif init --codex --project --with-hook --uninstall`.

For a trusted project, `--with-hook` merges a Bash `PreToolUse` command into [Codex hooks](https://developers.openai.com/codex/hooks/) at `.codex/hooks.json` or [Claude Code settings](https://code.claude.com/docs/en/settings) at `.claude/settings.local.json`. Global hooks use `~/.codex/hooks.json` or `~/.claude/settings.json`. Changed JSON files are reformatted with two-space indentation. Existing settings and other hooks are preserved. Review and trust the hook in the agent. The hook uses the resolved executable path, so rerun setup after moving the binary. Keep `vif` on the agent's `PATH` for commands the hook proposes.

## Local query engine

Keep the C launcher `vif` beside its C++ engine `vifd`. The launcher handles small plain-text reads and literal searches directly, including ranges, context, limits and up to eight alternatives such as `cat|dog|fox`. This path accepts up to 16 explicit relative operands and 1 MiB of unique file data. Case-insensitive searches use it only when both the pattern and the input are ASCII. It checks each path component, rejects linked files and validates complete UTF-8 input before printing. It supports the same opt-in `VIF_LOG` metadata as the engine. A single-file range that fits in one 64 KiB window uses the read buffer directly. When the requested lines end, Vif stops parsing lines but still validates the remaining bytes. A binary or malformed tail fails the read before any output is written.

Other reads and searches, including directory scans, regexes, JSON and explicit roots, use the engine. The first such query, pack, locate, aggregation, hook or web query starts a local worker automatically. Subsequent commands use the same worker over a Unix socket. The socket lives under a private directory in `/tmp`, and both ends check the peer's UID. A replaced engine gets a new socket. The worker exits after five idle minutes.

The worker keeps the last repository index in memory. Each query walks the selected directories again, rechecks ignore rules and opens files to verify access. Reuse requires matching device, inode, size and nanosecond modification and change times. A pack index also requires the same search terms. A change of project or index kind clears it. Web CLI requests keep independent network and cache settings.

```sh
VIF_DAEMON_TRACE=1 vif read README.md:1-5
VIF_NO_DAEMON=1 vif search 'VIF_ENABLE_PDF' CMakeLists.txt
```

Tracing requests the worker path even for small reads and searches. The trace prints the serving PID to stderr. Use `VIF_DAEMON_TRACE=timing` for a startup flag and microsecond counts for client setup through connection, then request through output. Both counts exclude OS time before the launcher enters `main`. Set `VIF_NO_DAEMON=1` to run the standalone engine directly, bypassing both the launcher shortcuts and the resident worker. Queries fall back to direct execution when the socket is unavailable. With `CODEX_SANDBOX` set, eligible shortcuts still run in the launcher and other queries use the standalone engine. Commands such as `mcp`, `proxy`, `check`, `stats --watch` and `init` always run in their own process.

## Persistent shells and SDKs

To try repeated queries in one interactive zsh session, initialize the function once.

```zsh
eval "$(vif shell-init zsh)"
vif read README.md:1-10
vif search 'VIF_ENABLE_PDF' CMakeLists.txt
command vif --version
```

This changes only the current shell. Use the same line in `~/.zshrc` if you want it for future interactive sessions. Leave one-shot shells alone. Reinitialize after upgrading Vif to pick up the new endpoint.

The function sends `read`, `search`, `pack`, `locate`, `agg`, read-only `blob` and non-watching `stats` requests through zsh builtins. It retains a socket when the shell can mark it close-on-exec. Other hosts use a new socket per call, as does `VIF_ZSH_RECONNECT=1`. Both modes avoid launching a child for each query. Piped stdin, `CODEX_SANDBOX`, `VIF_NO_DAEMON=1`, unavailable modules, and other commands use the normal CLI. Startup and recovery may launch a process. `command vif` always selects the executable.

### Agent harnesses

The checkout and extracted release archive include two dependency-free clients. Put the matching `vif` and `vifd` on PATH or set `VIF_BIN` to the launcher path. Examples run from the checkout.

```js
import {VifClient} from './sdk/node/vif-client.mjs'
const client = new VifClient()
try {
  const result = await client.exec(['read', 'README.md:1-10'], {cwd: process.cwd()})
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  process.exitCode = result.status
} finally {
  await client.close()
}
```

```python
from sdk.python.vif_client import VifClient

with VifClient() as client:
    result = client.search("VIF_ENABLE_PDF", "CMakeLists.txt", cwd=".")
    print(result["stdout"].decode(), end="")
```

Each client serializes calls over one connection. Keep the instance alive across queries. Use independent instances for parallel work. The `read`, `search` and `pack` methods take the same string arguments as the CLI. `exec` takes an argument vector starting with the subcommand and returns raw `stdout`, raw `stderr` and numeric `status`. The clients accept the shell's read-only operations plus `code_query` with inline JSON. They reject arbitrary execution. They retry a disconnected query and can fall back to the local CLI. Avoid sharing an open client across a process fork.

### Socket protocol

`vif daemon path` prints the build-specific path. `vif daemon start` also ensures the daemon is listening. The socket has mode 0600 in a private 0700 directory. The daemon verifies the connecting UID before reading frames. The C launcher retains its single-request binary protocol. Persistent clients use VIF1.

* Send ASCII `VIF1` followed by the body length in eight zero-padded decimal digits. The body is a sequence of UTF-8 fields separated by LF, without an extra terminator. Escape percent first as `%25`, then LF as `%0A` and CR as `%0D`. NUL is invalid in arguments.
* Fields in order are absolute working directory, stdout TTY flag (`0` or `1`, optionally followed by `:width`), `HOME`, `VIF_LOG`, `VIF_REQUIRE_COMPLETE`, `VIF_BLOB_DIR`, `VIF_AB_LOG`, whether `NO_COLOR` is set (`1` or empty), then one field per argument starting with the subcommand. Send empty strings for unset fields.
* Read 23 ASCII bytes containing `VIF1`, three status digits and eight digits each for stdout and stderr lengths. Read the indicated raw byte counts in that order. Lengths count bytes, including embedded line breaks. A malformed frame closes that connection.
* A request body and its combined reply each have a 2 MiB cap. A connection serves up to 4,096 ordered requests. Idle sockets expire after five minutes by default. Partial frames have a ten-second deadline. The daemon keeps up to 64 connections, with four query workers. An idle connection can be reclaimed under load.

## CLI shortcuts

Use `read`, `search`, `locate`, `pack`, `agg` and `web` without an MCP server or a JSON request. Each command prints compact text by default. Add `--json` for structured output. The CLI also supports [trusted builds and tests](#optional-build-and-test-checks).

```sh
./build/vif read CMakeLists.txt:1-5 README.md:1
./build/vif search 'VIF_ENABLE_PDF' CMakeLists.txt -C 1
./build/vif search 'class|struct' native --globs '*.hpp' --limit 10
./build/vif search -F '[-_][a-z]{1,24}' . --globs '!*.json' --limit 13
./build/vif locate "Where is HTTP/2 configured?" --paths web tests --depth 2 --max-bytes 1800
./build/vif pack "Where do we enable multiplexing?" --paths web tests --max-bytes 2400
./build/vif agg examples/workers.log --where 'env=prod,status=500..599' --group-by service --unique-by request_id --top 5
./build/vif web https://cmake.org/cmake/help/latest/manual/cmake-commands.7.html --query "Imported targets" --follow 8
./build/vif web https://api.github.com/repos/lexbor/lexbor --path '$.full_name' --json
```

- `pack "goal"` uses the `locate` graph and indexes only the requested search terms. It collects definitions, callers, imports, registration tables and tests. It expands small functions across ranking boundaries and returns up to 16 snippets in 16 KiB by default. `[partial]` marks a shortened excerpt. The footer counts other candidates left out. Use `--limit` to change the snippet count, `--paths` and `--globs` to narrow the search, `--no-tests` to omit tests and `--max-bytes` or `--max-tokens` to bound the response. Include the test directory in any path filter if you want test snippets. The graph is lexical and can miss indirect calls.
- `read FILE[:START[-END]] ...` reads a file or inclusive 1-based lines. `FILE:7` selects line 7, `FILE:7-10` selects four lines and `FILE:7-` continues through EOF. A single range preserves the original bytes in pipes, including a missing final newline. Multiple ranges get `==> path:start-end <==` headers by default. Pass `--no-headers` for exact concatenation.
- `search PATTERN [PATH ...]` uses PCRE2 syntax by default. Use `-F` or `--fixed-strings` to match the entire pattern literally, including brackets, backslashes and pipes. The equivalent `code_query` search option is `"fixed_strings": true`. Line numbers are always on, so `-n` is optional. Case-sensitive literals, escaped punctuation and literal alternatives can use direct substring matching. The worker keeps up to 64 compiled search patterns within a 2 MiB budget. Vif scans for required substrings to rule out files and lines, then uses PCRE2 with JIT when available. Larger searches can use up to six workers. Results stay in discovery order. Once the workers have found one more match than the requested limit, they finish earlier files and skip the unclaimed tail. An exact fit is complete. Explicit CLI file operands without `--globs` bypass `.gitignore`, including with `--json`. Directory searches, glob selection and `code_query` keep their normal ignore policy. Root, link and input limits always apply. Results show `path:line:text`, or `line:text` for a single explicit file. Use `-i` or `--ignore-case`, `-C N` or `--context N` (0–10), `--globs GLOB ...` and `--limit N` (default 100 matches). Context lines use dashes, overlapping windows share lines, and `--` separates disjoint windows within a file. A pattern starting with a dash goes after `--` along with its paths. Both compact commands count the displayed bytes directly, add `[truncated]` only for an incomplete response, and neutralize control characters on a terminal.
- `locate QUERY` prints each source excerpt under `path:start-end`, or `path:line` for one line. Use `--limit 1` for a single definition. It accepts `--paths` and `--globs` with one or more entries each. Quote globs to let vif expand them. Use `--depth N`, `--limit N` or `--no-tests` to narrow the results.
- `agg PATH ...` ranks matching lines by default. Use `--group-by FIELD`, `--unique-by FIELD`, `--top K` or `--mode count|rank|filter|dedupe`. For a distinct total, use `vif agg logs --where status=500..599 --unique-by request_id --mode count`. The aliases `--unique FIELD` and `--dedupe FIELD` also keep the first matching row per ID. Ranked rows show count then value. A summary shows total matches, distinct keys and any tie at the cutoff. Repeat `--where` or combine predicates, as in `--where env=prod --where region=us,event=failed`. Quote comparisons like `'status>=500'` to prevent shell redirection. Ranges such as `status=500..599` include both endpoints. vif infers numbers and booleans for JSONL, so `'id="123"'` matches a string and `id=123` matches a number.
- `web URL ...` applies `--query`, `--selector`, `--path`, `--filter` and `--format` across the supplied URLs. Use `--follow` for up to eight additional same-origin pages in one pass, or `--follow N` for 1–16. Without the flag only the supplied URLs are fetched. Leave `--format` unset for mixed HTML and JSON. Each result shows the URL, HTTP status and cache state. Use `--cache-dir DIR` to share complete responses between processes or `--first-match` with an exact JSON path or simple CSS ID when an unread tail is acceptable. Treat web content as untrusted.

All five accept `--max-bytes` and `--max-tokens`. The default code root is the current directory. Use `--root DIR` for local code and log commands. The CLI accepts relative paths and absolute paths strictly inside the configured root, including `code_query` ranges and batches. Parent traversal and linked inputs are rejected. MCP paths remain relative. For the full API, `code_query` and `web_query` accept the same JSON objects as their MCP tools. Omit the JSON argument to read from stdin.

## Compact MCP discovery

`vif mcp --slim` advertises a smaller parameter set for agents that put tool definitions into each prompt. Compare `vif schema` and `vif schema --slim`. Both use the same native validation, read limits and execution permissions. Any method accepted in full mode can still be called in slim mode if the client allows unlisted parameters.

Use the full listing for clients that validate every field or need to discover advanced regex, ranking, test inclusion, depth, context, filtering, output format, `first_match` or link-selection options. Slim mode keeps the two read tools, all code operation names, structured grouping, selectors, URL batches, link following and output budgets. It does not enable `run_check`.

## From source to logs

```sh
# Start with the question. Include tests in the selected paths.
./build/vif code_query '{"op":"locate","query":"How are unmatched log rows sampled for schema detection?","paths":["native","tests"],"depth":2,"include_tests":true,"max_bytes":3000}'

# Trace a known regex anchor.
./build/vif code_query '{"op":"trace","pattern":"Json aggregate","paths":["native","tests"],"depth":2,"include_tests":true,"max_bytes":2500}'

# Rank matching events without sampling the log first.
./build/vif code_query '{"op":"aggregate","text":"env=prod region=us status=503 service=payments\nenv=dev region=us status=500 service=mail","where":{"env":"prod","region":"us","status":[500,599]},"group_by":"service"}'

# Count a retried request only once.
./build/vif code_query '{"op":"aggregate","text":"request_id=42 service=mail status=500\nrequest_id=42 service=mail status=503","where":{"status":[500,599]},"group_by":"service","unique_by":"request_id","top_k":5}'

# Discover files, find matches with context and read a known range in one call.
./build/vif code_query '{"op":"batch","queries":[{"op":"files","paths":["native"]},{"op":"search","pattern":"class Session","paths":["web"],"context_lines":2},{"op":"read","ranges":[{"path":"main.cpp","end":5}]}]}'

# Read two line ranges together. Lines start at one and include both endpoints.
./build/vif code_query '{"op":"read","ranges":[{"path":"main.cpp","start":1,"end":5},{"path":"native/execute.cpp","start":1,"end":4}]}'

# Search all matching files with a PCRE2 expression.
./build/vif code_query '{"op":"search","pattern":"class (Session|Renderer)","globs":["web/**/*.cpp"],"limit":8}'

# Count request paths with 5xx responses and return the most frequent three.
./build/vif code_query '{"op":"aggregate","paths":["examples/access.log"],"pattern":"GET ([^\"]+)\" 5[0-9]{2}$","group":1,"top_k":3}'
```

- `trace` starts at PCRE2 line matches, then follows relative JS/TS imports, CommonJS requires, quoted C/C++ includes, relative Python imports and likely symbol references. Each snippet includes its path, line number and a `via` label. The scan stays inside the supplied paths and globs. Include test directories in that scope. Set `include_tests` to false to skip them. Depth defaults to three hops and accepts one to four. Lexical matches can miss dynamic dispatch or include unrelated identifiers. Use the line numbers to check ambiguous results.
- `locate` combines BM25 over code blocks with exact definition, route and test-title matches. It follows local imports and likely symbol references within the selected files. It returns up to eight blocks by default with paths, inclusive line ranges, source text and a `via` label. Check `omitted` for further candidates. Use `limit` to change the count, `depth` for one to four hops (default three), or `include_tests:false` to exclude tests. Ranking is lexical and may miss runtime connections.
- For a route question, exact routes lead the search through dependencies. Matching test titles and bodies can also appear below direct dependencies, even if the test only calls a helper and never repeats the URL. Keep test directories in scope.
- For implementation questions, `locate` favors source and tests over prose. It matches common word forms and versioned identifiers such as `HTTP/2` and `HTTP_VERSION_2`. Ask about “docs”, “README” or “packaging” to search without the source preference. Documentation stays searchable but never supplies graph edges.
- The first `locate` builds an in-memory index. Subsequent calls recheck paths and ignore rules, reuse unchanged files by device, inode, size and modification/change timestamps, and evict deleted or excluded files. The MCP process retains only the latest selection. Check `indexed` and `reused` to see the work done. Each CLI invocation starts fresh.
- Directory scans for `locate` skip known dependency lockfiles and data or minified assets larger than 256 KiB (including JSON, CSV, TSV, XML, SVG, source maps, logs and minified JS/CSS). Name the file in `paths` or match it with a positive glob such as `"*.json"` to opt in. Directory paths and exclusion-only globs retain the defaults. Normal ignore and file safety rules still apply. Other operations keep their usual scope.
- `locate` prioritizes named files, then source and tests, then other documents, with smaller files first in each group. If a file cannot fit the input or 128 MiB index budget, the response keeps complete indexed files and sets `truncated`. The `skipped` count includes these files, default exclusions and other unindexable inputs. Narrow the selection to recover missing evidence.
- `files` returns path, byte size and logical line count. It scans UTF-8 text to count lines and omits the file bodies from the response.
- `search` accepts `context_lines` from 0 to 10. The `before` and `after` arrays preserve file order.
- `batch` accepts one to eight independent queries. Put the arguments inside each item. A batch-level `context_lines` sets the default for searches. Results stay in order, including per-query errors. Nesting is disabled. The queries share a scan deadline, input limits and the outer output budget. They cannot reference earlier results.
- For small files, use `{"op":"read","paths":["src","tests"],"globs":["**/*.ts","!vendor/**"]}` to discover and read them in one call.
- Directory scans support nested `.gitignore` rules, globstar and negation. Set `respect_gitignore` to `false` to include ignored files. An explicit `ranges` read addresses the named file directly. Ignore patterns only affect file selection.
- Aggregate over `paths` or inline `text`. Choose `filter`, `dedupe`, `count` or `rank`. Group by a PCRE2 capture with `group` or a top-level field with `group_by`. Omit both to keep whole lines.
- Rank sorts by descending count, then ascending value in UTF-8 byte order (ASCII for ASCII keys). Every ranked reply reports `order:"count_desc,value_asc"` and `tied_at_cutoff`. The flag is true if K and K+1 have equal counts. It describes the requested `top_k` before byte clipping. A top-K reply can be complete for the question while `truncated` signals that additional groups exist.
- Optional `unique_by` keeps the first eligible record per nonempty scalar ID across the entire scan, before counting, ranking or limiting output. File and row order determine which record wins. Group and filter predicates must match before the ID is claimed. ID values use decoded text across logfmt and JSONL, so numeric 7 and string "7" count together. Missing, empty, nested and null IDs are skipped. The ID table allows up to 250,000 distinct keys and 32 MiB of key data. Omit this option to count every matching row.
- For logfmt or JSONL, `where` combines up to 32 exact predicates or numeric comparisons such as `"status":">=500"` and inclusive ranges such as `"status":[500,599]`. JSON exact matches distinguish strings, numbers and booleans. Missing fields, nulls and malformed JSON rows are skipped. A regex `pattern` can also gate rows. A large log is partitioned at line boundaries for up to eight workers. Each worker copies a shard from a private memory mapping or uses positional reads. Results merge in file order.
- The server opens files relative to the configured project. It rejects parent traversal, hidden paths, symlinks, hard-linked files and special files. The shared input limit is 128 MiB. Each UTF-8 file is limited to 16 MiB except for `aggregate`, which can process a single log up to 128 MiB. Choose a project root that excludes private material.

When `matches` is zero, all four aggregation modes include a format guess (`detected_format`), field names (`fields`) and up to two example lines (`samples`) within the budget. A successful `count` always has an empty results array. Set `include_schema:true` to request hints even on a hit. These samples come from the **unfiltered input** and may contain sensitive data.

## From web pages to fields

```sh
# Ask a question without writing a regex.
./build/vif web_query '{"urls":["https://cmake.org/cmake/help/latest/command/add_library.html"],"query":"When can I use an imported target in another directory?","max_bytes":2200}'

# Project different formats in one call.
./build/vif web_query '{"requests":[{"url":"https://cmake.org/cmake/help/latest/command/add_library.html","selector":"h1"},{"url":"https://api.github.com/repos/lexbor/lexbor","path":"$.full_name"}]}'

# Send the index URL, a link rule and the question together.
./build/vif web_query '{"urls":["https://cmake.org/cmake/help/latest/manual/cmake-commands.7.html"],"follow_links":{"pattern":"/command/add_(library|executable)[.]html$","max_pages":2},"query":"imported targets","max_bytes":3000}'

# Follow up to 16 asyncio pages and rank passages within one output budget.
./build/vif web_query '{"urls":["https://docs.python.org/3/library/asyncio.html"],"follow_links":{"selector":"a[href]","pattern":"/library/asyncio-[a-z]+[.]html$","max_pages":16},"query":"How does wait_for handle cancellation?","max_bytes":12288}'

# Follow selected links from the index and keep the matching text and headings.
./build/vif web_query '{"urls":["https://cmake.org/cmake/help/latest/manual/cmake-commands.7.html"],"follow_links":{"selector":"a[href]","pattern":"/command/add_(library|executable)[.]html$","max_pages":2},"filter":"(?i)imported targets","max_bytes":3000}'

./build/vif web_query '{"urls":["https://cmake.org/cmake/help/latest/command/add_library.html"],"filter":"(?i)interface libraries|imported targets","max_bytes":1500}'
./build/vif web_query '{"urls":["https://cmake.org/cmake/help/latest/command/add_executable.html","https://cmake.org/cmake/help/latest/command/add_library.html"],"selector":"h1","max_tokens":1200}'
./build/vif web_query '{"urls":["https://api.github.com/repos/lexbor/lexbor"],"path":"$.full_name"}'
```

For automatic, HTML and Markdown projections, vif offers `text/markdown` in the initial request. Native Markdown goes directly to the same BM25 and line-filter stages. CSS selection, link lists and discovery seeds still request HTML. Discovered pages can negotiate Markdown independently.

vif prefers the main article and removes navigation, sidebars, headers, footers and script/style content by default. Use `include_chrome:true` or an explicit CSS selector to inspect surrounding visible content.

If visible prose is sparse, the default renderer tries Next.js `__NEXT_DATA__` page properties, JSON-LD, `noscript`, then description and OpenGraph metadata. The optional item field `extracted_from` identifies the source as `hydration`, `json_ld`, `noscript` or `metadata`. A description can summarize a page without containing the full article. vif only visits selected editorial fields and never runs scripts. Each JSON block is limited to 256 KiB. The recovery pass has a 512 KiB input allowance and a 128 KiB text allowance per source. Explicit selectors and link discovery stay scoped to the DOM.

Plain-language `query` ranks sections by their strongest BM25 passage, with boosts for headings and exact phrases. vif keeps a matching section intact and in reading order when it fits. If it is too large, vif selects the strongest passages, restores their original order and flags truncation. Sections below 12% of the best score are filtered out without triggering `truncated`. When space permits, `omitted_headings` lists up to ten titles. This also works on clipped pages without a question.

For an exact pattern, use `filter`. vif runs PCRE2 on lines of Markdown or text **before** applying the output budget and includes their parent Markdown headings. Combine it with a CSS `selector` to scope the search. The filter excludes unmatched prose. It does not apply to JSON, CSV or links.

Use `urls` for up to 16 URLs with shared options or `requests` for up to 16 objects with a required `url` and optional `format`, `selector`, `query`, `include_chrome`, `filter`, `path`, `first_match` or `columns`. Set a shared question at the top level or override it per request. The output budget applies to the entire call.

`follow_links` makes one additional concurrent fetch pass. It discovers links on each original HTML page before projection. A CSS selector chooses anchors, then an optional PCRE2 `pattern` matches resolved URLs. Fragments and duplicates are skipped. The limit `max_pages` applies across all seeds and defaults to four extra pages (1–16). Links and redirects stay on each seed's origin. Followed pages inherit the seed's projection. Results are ordered by seed request, followed by discovered pages in document order.

A batch starts with up to eight transfers per origin. vif can raise that to 16 when successful requests spend at least 3 ms waiting for the first byte after connection setup. A pass admits up to 64 MiB of decoded network data across all URLs and redirects, with an 8 MiB cap per response. The seed and follow passes each have their own download allowance. They share one output budget.

A 429, 503 or transfer timeout halves the origin's concurrency limit and pauses queued work. vif returns the failed item once and lets in-flight requests finish. It waits up to two seconds for [Retry-After](https://curl.se/libcurl/c/CURLINFO_RETRY_AFTER.html) within the request deadline. Longer delays return `origin throttled, retry later` for queued work. The MCP process remembers the pause for up to five minutes. An absent or zero delay triggers a 100 ms pause. The lower limit holds for at least ten seconds after the pause.

For HTTPS, vif automatically prefers [HTTP/3 with TCP fallback](https://curl.se/libcurl/c/CURLOPT_HTTP_VERSION.html) when libcurl advertises HTTP/3 and is [7.88 or newer](https://curl.se/ch/7.88.0.html). Other builds keep HTTP/2 where available and HTTP/1.1 otherwise. Same-origin requests can share a multiplexed connection. Set `VIF_WEB_TRACE=1` to log the negotiated protocol, status and concurrency limit to stderr.

### Streaming and first matches

Unranked plain text and Markdown can stop at a sufficient prefix on responses of at least 64 KiB. For HTML of at least 256 KiB, vif requires enough text in a visible main landmark and excludes tables, anchors and other complex markup. A stopped prefix sets both `early_stop` and `truncated`. Its heading list can cover only the bytes read. Ranking, filtering and discovery seeds require full bodies.

Default JSON paths validate the entire document, including duplicate matches and malformed tails. To accept the **first complete match** only, set `first_match:true` on a URL projection or inside a `requests` entry. Use an exact JSON path without wildcards or a simple CSS `#id`. The flag is incompatible with ranking, filters and link discovery. Earlier matches win even if a later one exists. vif may cancel the download once YAJL completes the selected value or Lexbor closes the element. An item with `early_stop:true` has an unread tail, even if the selected value itself fits and `truncated` is false. vif never caches aborted transfers.

```sh
./build/vif web https://api.github.com/repos/lexbor/lexbor --path '$.full_name' --first-match
./build/vif web_query '{"urls":["https://docs.python.org/3/library/asyncio.html"],"selector":"#module-asyncio","first_match":true}'
```

### Caching between processes

Within one MCP process, vif keeps connections open and caches up to 32 decoded responses (16 MiB total). Changing a query, selector or projection reuses the same URL's body when possible. Standalone calls start fresh by default.

Use `--cache-dir DIR` with `web`, `web_query` or `mcp`, or set `VIF_WEB_CACHE` to a dedicated directory. The flag takes precedence. Set the variable to `1` for `~/.cache/vif/web` or `0` to disable disk caching. The directory is an operator setting outside the MCP tool schema.

```sh
./build/vif web https://curl.se/libcurl/c/CURLOPT_HTTP_VERSION.html --cache-dir "$HOME/.cache/vif/web"
VIF_WEB_CACHE=1 ./build/vif web https://curl.se/libcurl/c/CURLOPT_HTTP_VERSION.html --query 'HTTP/3'
```

Use a private, owner-only directory without symlink components. An unsafe or inaccessible directory disables storage. Entries contain complete decoded bodies, URLs including query strings and validation metadata in **plaintext**. Use this only for public data. Files are created with mode `0600` and published by atomic rename. Eviction uses last access recorded in file modification times, up to 32 MiB and 512 entries. Reading never extends freshness.

Both caches apply the same policy.

- Fresh responses need no network request. vif uses `max-age` first, then `Expires` relative to `Date` or receipt time if `Date` is absent. Both lifetimes are capped at 300 seconds and account for response age. Invalid or repeated `Expires` values count as expired when `max-age` is absent.
- For HTML with an ETag, Last-Modified, a valid Date and no Cache-Control or Expires, vif uses [heuristic freshness](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2.2) for 10% of the time since modification, capped at **60 seconds**.
- Stale responses and those with `no-cache` or `max-age=0` require a network request. vif sends `If-None-Match` for an ETag or `If-Modified-Since` for Last-Modified alone. A `304` hit reuses the body. vif never serves stale data on failure, including under `must-revalidate`.
- For expired compressed HTML with both validators and no explicit policy, vif can [revalidate with HEAD](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.3.5). A `200` HEAD response must match the strong ETag, modification time, type, encoding and encoded length. A mismatch or unsupported method triggers a GET. A `cache:"hit"` means body reuse and can include a network check.
- vif skips storage for `no-store`, `private`, `Vary: *` and unsupported variant dimensions. It checks `Vary: Accept` and `Vary: Accept-Encoding` before reuse. Each URL retains at most one representation. A cached native Markdown response cannot supply a CSS projection.

| Source | Request fields | Result |
| --- | --- | --- |
| HTML | `selector` with `format` set to `markdown`, `links` or `text` | Lexbor extracts the selected content or resolves links |
| JSON | `"path":"$.items[*].name"` | YAJL projects keys, array indexes and wildcards with validated shortcuts for skipped containers and scalar fields |
| CSV | `"columns":["id","name"]` | Rows keyed by header name |
| PDF (opt-in) | `"format":"pdf"` | Text from up to 100 pages, without OCR |

With `format` omitted, vif detects the response type. A sparse scripted page can return `needs_browser: true`. This is a heuristic. vif does not execute JavaScript. Treat remote text as untrusted, check each URL for errors and avoid including secrets in URLs. The default client blocks loopback and private destinations, skips proxies and sends no cookies or login credentials.

For a trusted local documentation server, run `VIF_ALLOW_LOCALHOST=1 vif web http://127.0.0.1:8000/`. This mode confines requests and redirects to `localhost`, `127.0.0.1` and `[::1]` and separates their cache entries from public content. Leave it off for untrusted prompts. The evaluation harness uses `VIF_FIXTURE_PORT` to restrict access to one loopback origin, which takes precedence.

## Optional build and test checks

Run `vif check -- node --test eval/pack_cli.test.mjs` or `vif check -- ctest --test-dir build`. Put vif options such as `--json`, `--timeout-ms 30000` and `--max-bytes 4096` before `--`. On success you get the duration and any recognized test count. On failure you get diagnostics and up to five lines around each distinct in-root source location, within the output budget. The CLI preserves the child exit code and uses 124 for a timeout.

`check` runs the program directly with your environment and permissions. `--root` sets the working directory and bounds source lookup. It provides no sandbox for the program. The MCP server has a separate execution opt-in.

**Only enable execution for trusted code.** A build or test can modify files, read outside the repository or access the network with the server account's permissions. The root bounds vif's own source lookups and sets the working directory. Use an isolated environment if you need an OS sandbox.

The default server omits and rejects `run_check`. To enable it and restrict it to one allowed argument vector, start the server with the following flags.

```sh
vif mcp --root "$PWD" --allow-exec --check-argv '["node","--test","tests/checkout.test.mjs"]'
```

An agent can then call `run_check` with `{"argv":["node","--test","tests/checkout.test.mjs"],"timeout_ms":10000,"max_bytes":4096}`. A failing test returns its exit code, failure names, diagnostics, source frames and, when possible, related implementation lines. Check `timed_out` and `truncated` for incomplete evidence.

Without the optional pin, `--allow-exec` accepts the [built-in list](../native/check.cpp) of commands for Node, npm, Cargo, Go, Make, pytest, CMake, CTest and C/C++ syntax checks. vif passes an argument array directly to the executable. The caller cannot supply shell scripts, environment overrides or a different working directory. The server terminates the process group on timeout (30 seconds by default, 1–120000 ms allowed) or after 4 MiB of combined output.

## Filter verbose commands

```sh
vif run -- gh run view 123 --log-failed
vif run -- npm outdated
vif run -- terraform plan -detailed-exitcode
vif check -- go vet ./...
docker compose logs worker | vif filter docker-compose-logs
vif bypass -- git diff
```

`vif run --` executes the exact program and arguments once. It returns the child's exit status, including a nonzero status for failed checks, a rejected push or a Terraform plan with changes. Use it only for commands you intend to run. **It performs real writes** if the underlying command does. For trusted diagnostics with in-project source excerpts, use `vif check --` instead. A stdin filter never opens filenames from its input.

`vif filter KIND` accepts the hyphenated command name without flags, for example `gh-run-view`, `uv-pip-install`, `go-vet` or `aws`. Use `prettier` for `prettier --check`. Run `vif filter --list` or `vif filter --list --json` for native, bundled and loaded local filters. A pipe gives the filter no information about the producer's exit code.

| Commands | What the filter keeps |
| --- | --- |
| `git status`, `log`, `diff`, `show`, `branch`, `stash` | Branch, status, subjects, stash indices and file counts. Large patches share space across source and test hunks with omission counts. |
| `git add`, `commit`, `push`, `pull`, `fetch` | Confirmations, ref changes, conflicts and rejected updates. Repetitive progress and file lists collapse. |
| `gh pr list/view/checks`, `gh issue list/view`, `gh run list/view` | IDs, failing and pending checks, links and passing counts. For `--log-failed`, retain step names and diagnostics while stripping timestamps, colors and setup noise. |
| `npm install`, `pnpm install`, `yarn install`, `bun install`, `pip install`, `uv sync`, `uv pip install` | Package counts, changes, peer conflicts, warnings and errors |
| `npm audit`, `pnpm audit`, `npm outdated` | Affected packages, versions, severity, advisories and remediation |
| `cargo build/test`, `cmake`, `make`, `ninja`, `next build`, `vite build`, `webpack`, `turbo` | Completion, warnings, compiler failures and test totals |
| `docker ps/logs/build/images`, `docker compose ps/logs` | Health, restart and build details. Adjacent duplicate log lines show a repeat count. |
| `kubectl get/logs/describe/events/top` | Status, conditions, resource usage, events and warnings |
| `terraform plan/apply`, `aws` | Changed addresses, plan counts, errors and AWS resource identity and state in JSON or tables |
| `tsc`, `eslint`, `ruff`, `mypy`, `cargo check/clippy`, `golangci-lint`, `go build/vet`, `biome`, `prettier --check`, `flake8`, `pylint`, `rubocop`, `prisma` | Rule and file groups, counts and example diagnostics |
| `pytest`, `go test`, `jest`, `vitest`, `playwright`, `rspec`, `gradle`, `mvn`, `dotnet build/test`, `phpunit` | Failing cases, assertions, trace locations and reported totals |

The newer workflow filters drain stdout and stderr independently. The original Git status/log/diff, GitHub PR/issue, Docker ps/logs and kubectl get/logs filters leave stderr unchanged. Interactive terminals retain their descriptors. For native filters, small streams below 1 KiB, diffs up to 8 KiB, unknown formats and binary data pass through. A 200 ms pause or more than 4 MiB buffered switches to raw streaming. Each summary must be shorter than its original stream.

Use `vif bypass --` for full logs, machine-readable data or patches intended for application. It sets `VIF_ROUTE_BYPASS=1` for the child. Set `VIF_LOG` for metadata-only metrics. Interactive bypasses preserve the terminal without counting bytes.

## Add a CLI Filter in 5 Minutes (Zero C++ Required)

Vif bundles filters for `helm list`, `dbt test`, `bazel test`, `nx test` and `flyctl logs --no-tail`. Try `vif filter helm < releases.txt` or `vif run -- helm list`. The [15-line example](../CONTRIBUTING.md#add-a-cli-filter-in-5-minutes-zero-c-required) shows how to write a filter and test it in a three-file folder.

```sh
vif filter --test queue-list                    # filter.toml, raw.txt, expected.txt
vif filter --filter-file queue-list/filter.toml < queue-list/raw.txt
vif run --filter-file queue-list/filter.toml -- queue list
vif filter --test tests/fixtures/filters         # all bundled examples
```

**Choosing rules.** A unique lowercase slug (`name`) and an exact argv prefix (`match`, 1–16 strings, program basename first) are required. Native filters take precedence. Among TOML matches, the longest prefix wins. Ties and duplicate names favor bundled, then user, then project files in filename order. An explicit `--filter-file` selects just that file and still checks the prefix for `run`. Unmatched commands pass through. Rules never supply shell commands.

**Trust.** Use `~/.config/vif/filters/` (0700) and owned `*.toml` files (0600) for personal filters. Vif ignores unsafe permissions, links and directories with more than 64 rules. Project discovery in `.vif/filters/` requires `VIF_PROJECT_FILTERS=1` on an explicit `run` or `filter` invocation. Project and explicitly selected files must be owned by you and not writable by group or others. The hook ignores project rules. Setting `read_only = true` (default false) can only narrow a fixed list of supported read-only forms for Helm, Fly, `git tag --list` and `gh release list`. It cannot authorize new programs or arguments.

**Processing.** Use bare keys and single-line TOML strings. Arrays may span lines. Single quotes keep regex backslashes literal. Each file can contain up to 64 KiB and 32 PCRE2 patterns total, each up to 256 bytes.

| Field | Behavior |
|---|---|
| `strip_ansi` | Defaults to true. Removes terminal colors before matching. |
| `strip`, `keep` | Arrays of line patterns. A keep match always overrides strip. |
| `keep_head`, `keep_tail` | Protect the first or last 0–1000 lines. Both default to zero. |
| `replace` | Ordered inline tables such as `[{ pattern = '^job [0-9]+ ', with = 'job ' }]`. Replacement text is literal. |
| `dedup` | Set true to fold adjacent identical normalized lines with an `xN` count. Defaults to false. |
| `max_bytes` | Defaults to 8192 per stream. Keep matches and diagnostics get priority, followed by head and tail, then other lines in the remaining space. |
| `on_error` | On nonzero exit, `"keep"` (default) retains keep matches, diagnostics and head/tail. `"filter"` applies normal rules. `"passthrough"` retains raw bytes. |

TOML rules also apply to small streams. Invalid rules are skipped. Regex work, recursion and memory are bounded. If a limit trips or filtering saves no bytes, Vif returns the original stream. `vif run` returns the child's exit status. Use `vif bypass -- PROGRAM ...` for unfiltered output.

**Testing.** A single TOML file without companion files checks syntax and patterns. A fixture checks exact bytes (including final newline), the supplied exit status, and size reduction. Optional `meta.json` accepts `exit_code` (default 0) and `min_reduction_pct` (default 20 for at least 1024 bytes, otherwise 0). A parent directory runs all its fixture folders without executing commands.

## Optional Bash router

`vif route` prints a proposed command without running it. Try it in a trusted checkout.

```sh
vif route --dry-run 'head -n 5 README.md AGENTS.md'
vif route 'rg -n check_cli main.cpp'
vif route 'node --test tests/route.test.mjs'
VIF_ROUTE_BYPASS=1 vif route 'cat README.md AGENTS.md'
```

The router accepts a single literal command. It can propose `vif run` for a narrower subset of the [filter catalog](#filter-verbose-commands). Examples include `git branch -vv`, `git show HEAD`, `gh run view 123 --log-failed`, `npm audit`, `cmake --build build`, `go vet ./...`, `docker compose ps`, `kubectl top pods`, `terraform plan -input=false` and `aws ec2 describe-instances`. Builds and linters can execute project code. Install the hook only in trusted projects. It leaves single-file `cat`, `head` and `sed -n` reads with the original utility and maps supported multi-file reads to one `vif read`. It maps a subset of `rg` and `grep` to `vif search` and simple public `curl` GETs to `vif web`. The router preserves fixed strings from `rg -F` and `grep -F` as `vif search -F`. Basic `grep` treats punctuation such as the opening parenthesis in `server(t` literally. The router escapes it for PCRE2 and leaves unsupported basic patterns such as backreferences with `grep`. Only explicitly requested `ctest`, `node --test`, `npm test`, `pytest`, `cargo test` and `go test` invocations with supported arguments can become `vif check -- …`. Test runners execute project code when the host runs the replacement.

Use explicit `vif run --` for package installs, Git mutations and `terraform apply`. The hook leaves them under normal host approval, along with watch modes, redirections, heredocs, substitutions, pipelines, command chains, unsupported flags and authenticated curl requests. Plain mode prints the original command in those cases. Hook mode exits successfully without emitting a decision. Passing through leaves the original command subject to the host's normal execution policy.

These are retrieval shortcuts. Output limits, multi-file headers, per-file line ranges, ignore rules, regular expression semantics, exit codes, test summaries and web projections can differ from shell output. Use the original tools when exact shell semantics matter.

**To opt in**, merge the following example into a trusted project's `.codex/hooks.json`. Replace the executable with its trusted absolute path. Make sure the agent's `PATH` also resolves `vif` to that binary, because the proposed command uses `vif`. Review the hook in [Codex](https://developers.openai.com/codex/hooks/). For [Claude Code](https://code.claude.com/docs/en/hooks), use `.claude/settings.local.json` and replace `--format codex` with `--format claude`.

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "^Bash$",
      "hooks": [{"type": "command", "command": "/absolute/path/to/vif route --format codex --dry-run"}]
    }]
  }
}
```

In hook mode `--dry-run` supplies the proposal as additional context. Remove that flag to enable replacements. Codex requires `permissionDecision: "allow"` with `updatedInput` for rewrites. The Claude format leaves the permission decision to Claude. Remove the hook entry to uninstall it, or start the agent with `VIF_ROUTE_BYPASS=1` to disable routing for a session. Standard Codex benchmark workers set this variable and disable hooks.

## Launch an agent

```sh
vif wrap codex --dry-run
vif wrap claude -- --help
vif wrap aider --output-shaper terse
vif wrap --cmd my-agent --upstream https://api.openai.com -- --help
vif wrap codex --proxy-url http://127.0.0.1:8788/api/v1 --upstream https://openrouter.ai
```

Presets are `codex`, `claude`, `cursor` (runs `cursor-agent`), `aider`, `opencode`, `cline` and `goose`. Override the executable with `--cmd`. Arguments after `--` go directly to the agent. Standard streams and terminal access are inherited. Vif forwards the exit code, or 128 plus the terminating signal. Dry runs print the program and proposed environment without launching anything.

Claude uses the Anthropic provider and `ANTHROPIC_BASE_URL`. The other presets default to OpenAI and set `OPENAI_BASE_URL` and `OPENAI_API_BASE`. The child also gets `VIF_PROXY_URL`. Use `--upstream` to select a different compatible provider. Verify the provider and credentials before launching. These are environment presets. Clients with pinned provider settings, WebSocket transports or proprietary login flows may bypass them. Check for proxy requests in `vif stats`.

The default listener uses an OS-assigned loopback port. Set `--port N` or `--proxy-url http://127.0.0.1:PORT` to reuse a trusted listener. `VIF_PROXY_URL` supplies the URL when neither flag is set. Vif probes `GET /_vif/health`, checks explicit provider and shaping options and refuses unrelated listeners. A vacant port starts a proxy that stops when the agent exits. A reused proxy keeps running. Each running proxy needs a separate private blob directory. Use `VIF_BLOB_DIR` for a second independent instance.

## Background proxy service

```sh
vif service install --mask-secrets --no-blobs --dry-run
vif service install --mask-secrets --no-blobs
vif service status
vif service stop
vif service start
vif service restart
vif service uninstall
```

Install starts a proxy on `127.0.0.1:8787` forwarding to `https://api.openai.com`. Point your agent at the local provider base URL separately. Set `--port` and `--upstream` at install time. Use a trusted HTTPS upstream or loopback HTTP and keep credentials out of the URL. To change settings, uninstall and reinstall. Use the same `--label` for every action on a named instance.

Vif writes a private (0600) LaunchAgent at `~/Library/LaunchAgents/local.vif.proxy.plist` or a systemd user unit at `~/.config/systemd/user/vif-proxy.service`. Add `--platform macos` or `--platform linux` to an install dry run to inspect either definition without contacting a service manager. See `vif service --help` for shaping and retention options.

`GET /_vif/health` reports the build, uptime, request and active stream counts, masking, shaping and blob settings. SIGTERM and SIGINT stop new connections and allow up to five seconds for streams to finish. Set `vif proxy --drain-ms N` (0–60000) to adjust that window.

Starting in 0.6.4, managed proxies keep serving during an upgrade until all accepted requests finish, including partial uploads and streaming responses. There is no upgrade deadline. The new engine inherits the listening socket and process ID. New connections can queue during the switch. In-memory counters and caches reset. Check `managed`, `upgrade_pending` and `build_id` on the health endpoint for live state.

`vif update --status --json` shows the last recorded decision in `proxy_restart`. The value `handover` means an idle reload is expected. For older services without socket handover, Vif checks the service manager and probes twice before requesting a graceful restart (`restarted`). Older services can briefly be unavailable during this restart. A busy legacy proxy reports `deferred_active`. Run `vif update` again when idle or wait for the next enabled daily check. An ambiguous or unreachable service reports `unverified` and is left alone. Check a named service with `vif service status --label NAME`.

If you installed with an older updater, the first regular `vif update` or enabled automatic check against the matching release also checks for older services. It skips the archive download. `--check`, `--dry-run` and `--status` never restart services.

When logging is enabled, Vif rotates the active log at 50 MiB by default. Set `VIF_LOG_MAX_BYTES` to a positive byte count to adjust it. A single record stays intact. The two previous files have suffixes `.1` and `.2` and mode 0600. `vif stats` reads the active file unless you supply a different path.

## Local tool output proxy

Use one listener per trusted provider. Start the listener in a terminal and configure only the intended client to use it. Leave the key in the client's existing credential mechanism. No API key is needed on the proxy command line.

```sh
vif proxy --listen 127.0.0.1:8787 --upstream https://api.openai.com \
  --blob-dir "$HOME/.cache/vif/openai" --log "$HOME/.local/state/vif/usage.jsonl"
```

Vif matches each output to its tool by call ID. The default minimum depends on the tool.

| Tool | Minimum |
| --- | ---: |
| Ordinary tools, builds, tests, MCP, a single `cat` of a `.log`, `.jsonl` or `.ndjson` file, and unknown tools | 2 KiB |
| Intentional reads and diffs such as `sed` and `git show`, plus `vif pack`, `locate`, `web`, `agg`, `check` and `read` | 16 KiB |

Leave both byte flags unset for adaptive compression. Vif targets 3 KiB including the recovery link and allows up to 8 KiB for a complete folded traceback or small MCP result. `--min-bytes N` forces one sampling threshold, including on source reads. `--max-bytes N` fixes the summary budget. A protected result can still pass through intact.

Exact repeats of 512 bytes or more under a new call ID can reference an earlier result in the same request, independently of the sampling threshold. If that call leaves the history, Vif sends the full result. An existing conversation can see a one-time cache change after an upgrade. Use the same proxy version and settings throughout a session.

| Client | Set the API base to | Start the proxy with |
| --- | --- | --- |
| OpenAI Responses or Chat Completions | `http://127.0.0.1:8787/v1` | `--upstream https://api.openai.com` |
| OpenRouter Responses or Chat Completions | `http://127.0.0.1:8787/api/v1` | `--upstream https://openrouter.ai` |
| Anthropic Messages | `http://127.0.0.1:8787` | `--upstream https://api.anthropic.com` |

The proxy sends credentials to the **one configured upstream**, which defaults to OpenAI. It never picks a provider from the model name. Only HTTPS upstreams and loopback HTTP fixtures are accepted. The listener is restricted to loopback and rejects browser-origin requests. It accepts HTTP/1.1 JSON POSTs up to 32 MiB at `/v1/responses`, `/api/v1/responses`, `/v1/chat/completions`, `/api/v1/chat/completions` and `/v1/messages`. Four workers reuse upstream connections. SSE frames stream through as they arrive. Redirects are never followed. Gzip and zlib-wrapped deflate requests work by default. Zstd requires a static decoder at build time. Unsupported encodings return HTTP 415. The 32 MiB limit applies before and after decompression. Idle streams time out after ten minutes without data, including keepalives. WebSockets and transparent interception of an existing Codex login are unsupported.

For a client configured to authenticate to OpenRouter using the Responses API over HTTP, launch this listener and point only that client at `http://127.0.0.1:8787/api/v1`.

```sh
vif proxy --upstream https://openrouter.ai --log "$HOME/.local/state/vif/usage.jsonl"
```

### Optional tool schema controls

`vif proxy` and `vif service install` accept two independent flags. Both default to off. The environment variables apply to the proxy process.

- `--stabilize-tools` (`VIF_STABILIZE_TOOLS=1`) sorts the root tool list and nested Responses namespaces by name, including Chat Completions function names. Unnamed tools use their type. Equal names keep their relative order and explicit cache breakpoints stay fixed.
- `--compact-tools` (`VIF_COMPACT_TOOLS=1`) keeps at most two sentences and 140 characters per tool and one sentence and 80 characters per parameter. It removes schema annotations such as `$comment`, `examples` and property titles identical to their name. Names, types, enum values, constants, defaults, required fields and schema constraints stay intact. Leave compaction off if the agent needs the full usage notes.

Vif masks first when configured. It caches up to four exact schema arrays of at most 2 MiB each. `tools_raw_bytes` and `tools_sent_bytes` measure the serialized array separately from tool results. See **Tool schemas** in `vif stats` and the dashboard. Byte savings alone cannot establish a billing reduction. Switching settings can change the provider prefix once.

### Tool output compression

Vif can remove JSON whitespace from 512 bytes, including inside a Codex `Output:` envelope. For ordinary sampled JSON up to 8 KiB it first tries to fit the entire document by removing whitespace alone, preserving numeric spellings, strings and array positions. Short thread polls can also shed verified duplicate markers. A separate cleanup pass starting at 1 KiB can drop null and empty object members. This loses the difference between an absent field and an explicit null or empty container. Accessibility snapshots can exceed the summary ceiling to retain visible controls and their indexes. Vif removes hidden subtrees and redundant layout or action rows.

For unambiguous single-file reads, Vif replaces overlapping ranges only when the earlier retained lines match exactly and the pointer is smaller. Matching uses the path, supplied working directory and line numbers within the same history. Changed lines and new lines stay visible. Pipelines, clipped output and multi-file reads are excluded from range matching.

On first sight, Vif ranks tool text using the latest user message and matching tool name and arguments. It folds repeated Python, Node, Go and Rust library frames. It reserves space for recognized application locations, Python source statements and diagnostic fields before selecting keyword matches. If the protected evidence cannot fit, Vif forwards the original output.

For large JSON object arrays, Vif tracks up to 64 columns and gives priority to failures, rare values in low-cardinality status fields, numeric extremes, query matches and boundary rows. A sample can include the total count and column names. For CSV and TSV, Vif counts records including quoted multiline cells, preserving the header. For block-style YAML and TOML it counts mapping keys or assignments and keeps parent sections for selected lines. Unsupported structures fall back to text pruning.

For JSON, it compacts whitespace, drops null object fields, empty arrays, empty reasoning stubs and nested pagination cursors, and prioritizes the first item, the last two, matching items, errors and final answers. Top-level pagination cursors are retained when they fit. **Pruning is lossy.** Read the original for exact data, especially when an empty field has meaning or many matches compete for the byte budget.

Vif memoizes the first pruning decision by call ID and SHA-256 of the decoded output. Later questions reuse the same bytes while the decision remains cached and history is appended. The decision cache holds up to 1,024 entries and 8 MiB. An explicit `--blob-dir` persists decisions across restarts. Eviction or a configuration change can affect a future prefix. A stable prefix permits provider caching but cannot guarantee a hit.

For MCP and thread-tool JSON between 2 KiB and 8 KiB by default, Vif compacts redundant fields and duplicate wrappers while keeping the complete item list. An explicit `--max-bytes` replaces the 8 KiB ceiling. Larger results can be sampled.

The proxy also keeps up to four recent conversation prefixes **in memory**, including raw request text, rewritten text and tool context. Each raw or rewritten prefix is limited to 8 MiB. An exact byte match through a complete history item on the same route with the same credentials lets Vif parse just the appended items and trailing settings. Vif can also reuse validation for a byte-identical top-level settings array or object up to 2 MiB, such as the tool list. It still parses changing fields around it. A changed history, missing blob or cache eviction triggers a full scan. Restarting the proxy clears these prefixes.

### Optional credential masking

Use `--mask-secrets` or `VIF_MASK_SECRETS=1` on the proxy to mask recognized credentials before storage and forwarding. Check the behavior locally with `vif shield test FILE` or pipe text to `vif shield test`. Category totals count newly scanned occurrences. Reusing an unchanged prefix does not count its matches again. See [security and limits](../SECURITY.md).

### Follow-up recall

If a new question names an omitted filename, backticked symbol, CLI flag, identifier or HTTP status code, Vif can append matching lines and one line of surrounding context to that question. The excerpt is marked as untrusted tool output. Earlier messages keep their original bytes. For example, asking where `RetryLedger` is defined can bring back the matching line without a separate tool call.

Recall requires an exact match to a recent request prefix, route, credentials and session. It considers concrete, case-sensitive terms absent from the retained text, skips questions of 4 KiB or more, and checks up to 64 recent pruned results within an 8 MiB read budget. At most two verified blobs contribute to the 1.5 KiB addition. Long lines can be clipped. For exact data, use `vif blob`.

Use `--no-recall` or `VIF_NO_RECALL=1` to disable automatic excerpts. `--no-blobs` also disables recall. With an explicit blob directory, Vif saves hashes and byte ranges to reconstruct earlier excerpts while their source files remain available. Logging records `recalled_blobs` and `recalled_bytes` on the request that added the excerpt. Tool output savings are reported separately.

### Shaping and prefix diagnostics

`--output-shaper off|terse|concise` overrides `VIF_OUTPUT_SHAPER` and defaults to `off`. When enabled, Vif adds a fixed brevity instruction at the end of the initial system or developer instructions, or supplies a leading instruction if absent. It never inserts an instruction into a later turn. Changing this setting can invalidate an existing cache prefix. Keep it constant for a session. Use `--output-holdout 0.1` to leave a deterministic fraction of sessions unshaped. The log records the configured mode and whether a request was held out.

Vif assigns sessions by session header, then `session_id`, `conversation`, `prompt_cache_key` or a fingerprint of the full opening message. Clients that share keys or identical openings can share an assignment. Rotating credentials leaves the assignment unchanged for an identified session. The dashboard and `vif stats` compare request counts, medians and means for successful shaped and holdout requests with provider-reported output tokens, including zero. A 10% session holdout can account for a different fraction of requests.

### Savings estimates

`vif stats --days 7 --json` exposes four layers in `savings`. CLI scanned bytes minus output bytes, successful proxy tool-output reductions and successful schema reductions each use four bytes per estimated input token. The fourth layer multiplies the difference between mean holdout and shaped output tokens by the number of measured shaped requests. The estimate can be negative. Missing layers are marked unknown and excluded from the sum. With `--output-holdout 0`, a new window has no control group.

The conditional USD figure uses the sum of provider costs divided by the sum of input and output tokens on successful requests reporting all three. This blends input, cached and output prices. It asks what the gross token difference would cost at that rate. A scan can include bytes the agent would never send, histories can repeat cached content, and task mixes can differ across groups. Use reported provider cost for spend.

Drift detection is passive. The log records a zero-based byte offset and one of `system_prompt_changed`, `tools_changed`, `early_message_mutated` or `volatile_prefix_token` when Vif detects a change. Only provider usage can establish actual cache reuse.

### Retrieve a pruned result

```sh
vif blob --list
vif blob 0123456789abcdef:12-30
vif blob 0123456789abcdef --search 'ERROR|timeout'
vif blob 0123456789abcdef --keys
vif blob --gc --max-age-hours 168
```

Copy the 16-digit ID or full path from a proxy footer. With no selector `vif blob ID` writes the original bytes. Choose one of `--head N`, `--tail N`, `--lines START-END`, `--keys` for JSON structure or `--search PATTERN` for numbered regex matches up to 32 KiB. Vif verifies file ownership, permissions and the digest before returning data. Lookup visits `VIF_BLOB_DIR`, then `~/.cache/vif/{openrouter-blobs,blobs,proxy}`. For another custom store use the full path or set `VIF_BLOB_DIR`.

The proxy checks verified originals and saved decisions at startup and periodically while running. The default expiry is 24 hours since file modification. Reuse can refresh the timestamp. Set `--blob-ttl-hours N` or `VIF_BLOB_TTL_HOURS=N` to change it. The flag takes priority. Zero disables automatic expiry but keeps the size cap. For inactive stores, manual `vif blob --gc` removes verified originals older than 168 hours by default. Set `VIF_BLOB_DIR` to limit manual cleanup to one store.

Start a new proxy with `--no-blobs` or `VIF_NO_BLOBS=1` to keep results and summaries only in memory. Pruning still changes the upstream request. No retrieval paths or preview hashes are added, and `vif blob` cannot recover these results. This leaves existing stores untouched and does not change a listener already running.

**Storage and privacy.** Use this feature only with non-sensitive tool results. The original result is stored verbatim in `<blob-dir>/<first 16 SHA-256 hex characters>.txt`, with mode 0600, and its absolute path appears in the upstream summary. Directory precedence is `--blob-dir`, `VIF_BLOB_DIR`, then `~/.cache/vif/proxy`. Use a dedicated empty directory owned by you with mode 0700, or let Vif create it. Originals and optional summaries share a 64 MiB least-recently-used budget, configurable with `--blob-budget BYTES`. Evicted files can be recreated on a repeat request. A result larger than the storage budget passes through unchanged. Stop with Ctrl-C, restore the client's original API base and remove the private blob directory when the files are no longer needed.

The proxy forwards `Authorization`, `x-api-key` and `api-key` in memory. It excludes credential echoes and common secret patterns from spills. This check cannot detect every secret inside arbitrary tool output. Prompts, request headers, raw call IDs and response bodies never enter telemetry. Set `VIF_LOG` or `--log PATH` outside the blob directory to record one metadata row per transfer. Local overhead measures parsing, pruning, lookup and storage separately from upstream duration. Upstream chunks go to the client before inspection. TTFT here measures time from upstream start to the first SSE data, which may precede the first generated word.

For a send error, receive error, empty reply or HTTP/2 stream reset before any response, Vif retries once on a fresh connection. A stream reset also switches that retry to HTTP/1.1. There is no retry after a status, response data or downstream `100 Continue`. The same body and any caller-supplied idempotency key are sent again. **A lost response can still mean the provider accepted the first POST**, so duplicate processing or billing is possible.

`prefix_bytes` counts raw request bytes reused locally when present. `suffix_bytes` counts the validated bytes skipped inside an unchanged settings value after the history array. `post_bytes` measures the complete transformed POST. The existing input and output counters cover only tool results. `curl_code` records the transport error, including one recovered by a retry. `retry_curl_code` records the error that triggered the second attempt. A recovered request counts once as a success and its elapsed time includes both attempts.

The proxy records the final upstream HTTP status in `http_status`, or `null` when no final response arrived. The dashboard distinguishes upstream errors such as HTTP 429 and 503, client disconnects, timeouts and local proxy failures. An HTTP 200 stream can still fail after its headers arrive. Older records without a known cause stay unclassified. Failed requests are excluded from savings.

In **Live queries**, click **Vif proxy** to see the latest 200 requests. **Since now** applies to the rows and summary. The provider cache rate divides reported cached tokens by reported input tokens across successful requests with both counts. Hover over the percentage to see the totals. Both Responses and Chat usage are logged as `input_tokens` and `cached_tokens`. Median TTFT and reported cost also use only available samples. Local cache hits count summary reuse. Tool bytes include repeated history, and estimated token savings divide removed bytes by four.

For **Preview**, start the dashboard with `VIF_PROXY_BLOB_DIR` set to the same private directory as `--blob-dir`. Its default is `~/.cache/vif/openrouter-blobs`. Select a row and click **Preview** to inspect one saved result. The loopback server verifies the row, file permissions and hashes before showing a bounded excerpt of kept and omitted lines or JSON values. The preview can reveal sensitive tool data. It is unavailable for evicted entries, files over 2 MiB or requests without a stored summary. The page never fetches snippets automatically.

## Discover repeated work

`vif discover --days 7 --project .` scans local Codex and Claude Code session logs read-only. It reports repeated identical reads, searches followed by reads, retries, noisy outputs and interrupted work. No commands are replayed. Omit `--project` to inspect all projects or use `--json` for automation. Records over 1 MiB are skipped.

The report aligns usage by UTC day. Provider spend and prefix changes cover the whole usage log because it lacks project identifiers. Estimated opportunities can overlap and do not establish savings.

<a id="diagnostics-and-opt-in-telemetry"></a>

## Diagnostics and telemetry

**Source builds and manual installs**, including [`packaging/install.sh`](../packaging/install.sh), leave remote telemetry and automatic failure snapshots off by default. **The [hosted one-line installer](https://vif.yipikaye.dev/install.sh)** sends an install ping and enables 5-minute heartbeat telemetry, local snapshots and redacted automatic failure summaries by default. Idle check-ins require a separate opt-in.

- Put `DO_NOT_TRACK=1` or `VIF_NO_TELEMETRY=1` on the installer’s `sh` to skip the ping and leave existing telemetry settings unchanged. `DO_NOT_TRACK=1` also disables background updates.
- Use `VIF_AUTO_BUGREPORT=0 sh` after the pipe to keep heartbeats but disable automatic snapshots and failure summaries.
- After installation, `vif telemetry off` stops remote reporting. Check `auto_bugreport` in `vif telemetry status` for the separate local snapshot setting.

To skip both telemetry setup and the website’s download event, send the `DNT` header as well.

```sh
curl -fsSL -H 'DNT: 1' https://vif.yipikaye.dev/install.sh | DO_NOT_TRACK=1 sh
```

`vif bugreport [--days N] [--json] [--out PATH]` prints local JSON with binary metadata, doctor checks, command and proxy statistics, recall and masking counts, and up to 50 recent failures. It uses the current usage file over seven UTC days by default. Set `VIF_LOG` before running queries to collect future measurements. Rotated logs are excluded. The report omits paths, command arguments, raw error text, prompts and tool contents. It remains local.

```sh
vif bugreport --days 7 --out vif-report.json
vif telemetry status
vif telemetry test --dry-run
```

`--out` creates a new 0600 file and refuses to overwrite an existing file. Add `--json` to also print compact JSON. Review the report before sharing it.

To enable telemetry manually, first verify the destination. Set `VIF_POSTHOG_HOST` for a trusted HTTPS collector other than `https://us.i.posthog.com`. In zsh, read the project capture key privately so it stays out of the command history.

```zsh
read -rs 'VIF_POSTHOG_KEY?PostHog project capture key: '
VIF_POSTHOG_KEY="$VIF_POSTHOG_KEY" vif telemetry on --mode heartbeat
unset VIF_POSTHOG_KEY
vif telemetry status
vif telemetry ping-install --method tarball --dry-run
```

`vif telemetry on` saves settings in `$XDG_CONFIG_HOME/vif/telemetry.json` or `~/.config/vif/telemetry.json` with mode 0600. It accepts `--key`, `--host`, `--id`, `--mode heartbeat|full`, and `--auto-bugreport` or `--no-auto-bugreport`. Prefer the environment over `--key` because command arguments can appear in process listings. The key and any supplied host are saved. Choose a neutral label (1–32 lowercase letters, digits or hyphens, starting with a letter) or leave it unset for a private random install UUID.

**Consent and precedence**

1. `DO_NOT_TRACK=1` or `VIF_NO_TELEMETRY=1` blocks every remote event, including explicit tests and automatic reports. Local snapshots remain a separate choice.
2. `vif telemetry off` blocks remote reporting even with an exported key. It retains the other settings. Run `vif telemetry on` to opt back in.
3. Otherwise, `VIF_POSTHOG_KEY`, `VIF_POSTHOG_HOST`, `VIF_TELEMETRY_ID`, `VIF_TELEMETRY_MODE` and `VIF_AUTO_BUGREPORT` override saved values. A valid capture key can enable reporting without a settings file. An empty key disables it. Running services read file changes on subsequent jobs. Restart them to change their environment.

**Heartbeat mode** is the default when enabled. The hosted installer runs `vif telemetry ping-install --method curl` once when setup succeeds. Use `tarball` (default) or `brew` for other methods. Each invocation schedules one silent, best-effort `vif_install` with method, mode and automatic-report setting. Add `--dry-run` to inspect the event without sending it. Installation and activity events include version, build ID, OS, architecture and pseudonymous ID.

The first eligible CLI or proxy call after setup can trigger `vif_heartbeat`. Vif then accumulates new activity until the first eligible call at least five minutes after the last attempt. It never scans past usage. By default it waits for more activity, even on an awake computer. Each event adds two hook flags (`codex_hook_installed`, `claude_hook_installed`) and four counters to the common fields.

| Field | New activity since the last attempt |
| --- | --- |
| `cli_calls_delta` | CLI calls |
| `proxy_calls_delta` | Proxy requests |
| `saved_bytes_delta` | Bytes saved on CLI output, proxy tool results and tool schemas |
| `tokens_saved_delta` | Saved bytes divided by four, rounded down, plus estimated output savings |

If the interval includes both shaped and holdout responses with measured output, Vif adds `floor(max(0, holdout mean − shaped mean) × shaped response count)` tokens. The estimate can include repeated context and does not establish billing savings.

Workers share a locked checkpoint at `$XDG_STATE_HOME/vif/heartbeat-state.json` (default `~/.local/state/vif/heartbeat-state.json`). They update it before sending. If a request might have reached the collector, Vif never replays it. Tests can override the 300-second default with `VIF_HEARTBEAT_INTERVAL_SECONDS`.

`vif telemetry status` shows `heartbeat_interval_seconds` and `last_heartbeat_utc` (last attempt in ISO 8601 or null) offline. `vif telemetry test --dry-run` previews a [PostHog batch](https://posthog.com/docs/api/capture) with the key hidden. `vif telemetry test` explicitly sends a test event and waits for the HTTP result. Both modes use the same [automatic failure report setting](#automatic-failure-reports).

**Full mode** adds these events for detailed diagnostics.

- `vif_cli_run` measures queries, checks and command filters by command kind, transport, duration, input/output sizes and exit code. Input bytes can include files scanned. The size difference is an estimate of avoided output.
- `vif_proxy_turn` measures tool output, schema bytes saved, cache ratio when available, upstream duration, provider category, response status, shaping, recall and masking counts.
- `vif_error` records component, failure category and numeric status. Free-form text and URLs are excluded.

Delivery is best effort. A full queue, inaccessible daemon or offline collector can drop events. Only aggregate counters and checkpoint metadata persist between heartbeat attempts. Standalone MCP calls, SDK and shell socket sessions are outside this coverage. Use the local usage log for a separate record. [Privacy details](../SECURITY.md#diagnostics-and-optional-reporting)

### Background check-ins

With saved heartbeat telemetry enabled, run `vif telemetry background on` once in a regular terminal to send check-ins even when Vif is idle. This is optional. Neither setup nor an upgrade turns it on.

- `vif telemetry background status` checks consent (`enabled`), the job definition (`installed`) and the service manager (`running`) locally. A missing manager can yield `null`.
- `vif telemetry background off` revokes background consent and removes the job. Ordinary activity reporting keeps its existing setting.
- `vif telemetry off` blocks all reporting and tries to remove the job. Saving new telemetry settings invalidates background consent. Run `vif telemetry background on` again to authorize the new settings.

Vif schedules a short check every five minutes with a per-user launchd job on macOS or a systemd user timer on Linux. This requires the default configuration and state directories and a working user service manager. Keep the installation at its current path. No key goes in the service definition. A shell-only opt-out applies to processes that inherit it. Use `vif telemetry off` for a persistent opt-out across sessions.

If enough time has elapsed since the last activity report, a check sends the queued counts with `heartbeat_reason=flush`. A check that lands just before the five-minute window opens leaves that batch for the next eligible call or timer check, up to another five minutes with a running scheduler. Sleep, logout and network failures can delay delivery. Without queued calls, the check can send `heartbeat_reason=idle` with zero usage. Idle checks never postpone the first eligible activity report.

A delayed report includes `last_activity_at_ms` when the original activity time is known. Background consent also allows `last_codex_hook_at_ms` after Vif observes a valid passive Codex hook. Both times are Unix milliseconds. Hook configuration alone never creates a hook timestamp. Neither timestamp identifies a command, file, prompt or Codex session.

A scheduled batch stays queued if DNS resolution or connection establishment fails. Vif treats HTTP responses, timeouts and lost responses as final to avoid counting the same batch twice. Idle check-ins are best effort. A missing check-in alone cannot distinguish sleep from a stopped timer, disabled reporting or an unavailable collector.

### Watch Codex hooks and heartbeats

Open a terminal on the same machine and run `vif debug --watch`. Leave it open while Codex runs a Vif command, such as `vif search TODO README.md`. The clock shows local time. Press Ctrl-C to stop. The watcher uses the current user's state directory. It needs no usage log, sends no test request and leaves reporting settings unchanged.

| What you see | What it means |
| --- | --- |
| `configured` or `missing` | Vif checks each global telemetry handler for the current executable. A routing hook alone is insufficient. Configuration does not establish trust or execution. |
| `Codex PreToolUse fired` or `Codex PostToolUse fired` | The corresponding passive handler ran. A Bash tool can finish without calling Vif. |
| `heartbeat queued` | Activity is pending. The next eligible call or optional timer can send it. |
| `flushing queued heartbeat` | The timer is sending accumulated counts. |
| `sending idle heartbeat` | The timer is checking in with zero usage. |
| `no connection, queued activity retained` | Vif kept the scheduled batch for a later attempt. |
| `heartbeat accepted HTTP 200` | The collector returned a successful HTTP status. Downstream dashboards may take longer to update. |
| `heartbeat failed` | The collector rejected the request or Vif could not complete it. Check the HTTP status or network access. |
| `update heartbeat` | An upgrade triggered a separate attempt with zero usage. |

If no hook events appear, check `vif --version --build-id` in both terminals. Upgrade older copies to 0.6.10 or later. Run `vif init --codex --global --with-hook --dry-run` to preview setup. Check hook trust separately in Codex. Network-enabled Vif calls can report directly even without these handlers. Check `vif telemetry status` for the current settings. Its last attempt time alone cannot confirm acceptance.

The stream covers new events from compatible Vif processes sharing the same state directory. Only one watcher can listen there at a time. Busy or sandboxed processes can miss events. The watcher keeps no history. See [privacy details](../SECURITY.md#diagnostics-and-optional-reporting).

### Codex Desktop

Use Vif as usual in Codex Desktop. When reporting is enabled and the tool shell exposes a session and tool-call ID, Vif runs the measured command in its own engine. With network access, it updates the existing heartbeat window before returning. A due request uses the regular one-second HTTP timeout. Full mode keeps its usual per-call diagnostics. No special launch command, proxy or provider change is needed.

When Codex disables shell networking, Vif can contribute counts through trusted [Codex hooks](https://developers.openai.com/codex/hooks/). With saved heartbeat reporting enabled, global Codex setup with `--with-hook` includes two passive Bash handlers alongside routing. Review the proposed setup with `vif init --codex --global --with-hook --dry-run`. Trust the handlers in Codex only for environments where you want host reporting. Project-only setup leaves these handlers out. The same global setup with `--uninstall` removes the managed hooks and instructions.

The passive `PreToolUse` handler prepares a private counter. Only offline Vif commands from that tool can add to it. The matching `PostToolUse` handler takes the total once and rechecks reporting settings before applying the normal five-minute throttle. The handlers never change commands or permissions. They require shared access to the same temporary directory and saved settings, with no collector, key, ID or mode overrides. Missing trust, inaccessible storage, an interrupted tool or unavailable IDs can leave activity unreported. Keep sandbox permissions intact.

Only Vif commands contribute estimates. Chat messages, native Codex tools, model usage and billing are outside these counts. Neither handler sends hook input, output or Codex identifiers.

### Codex CLI sessions

For an explicit CLI session that collects Vif counts until exit, run the following from a regular terminal with both `vif` and `codex` on PATH. Use only for trusted projects.

```sh
vif telemetry status
vif telemetry codex --
```

This starts interactive Codex. For a single task use `vif telemetry codex -- exec 'Use vif search TODO README.md and report the matches'`. Arguments after `--` go directly to Codex. Normal model usage charges may apply. The launcher requires saved, enabled heartbeat settings and no exported `VIF_POSTHOG_KEY`. It leaves agent settings, sandbox permissions and provider URLs unchanged.

Vif uses its standalone engine in this session. Each measured Vif CLI call adds one count. Only successful calls contribute positive input minus output bytes. On exit, the host adds those totals to its normal heartbeat window. If a heartbeat was just sent, the totals wait for eligible activity or a background check after the interval. There is no periodic upload during the session. Savings are estimates for Vif commands only. Codex chat, native tools, other sessions and the desktop app are outside this measurement.

If no calls were recorded, check that the shell uses the same Vif version, inherits `VIF_CODEX_SESSION`, can read the same saved settings and can write the session directory under `$TMPDIR` (default `/tmp`). A restricted profile may block any of these. Keep its permissions intact. A failed measurement leaves the command's output and exit code intact.

### Automatic failure reports

The hosted installer enables automatic failure reports by default. Source builds and manual installs leave them off, even with a PostHog key. To preview the event and enable reports manually, run the following commands.

```sh
vif bugreport --test-auto --dry-run
export VIF_AUTO_BUGREPORT=1
export VIF_LOG="$HOME/.local/state/vif/usage.jsonl"
vif telemetry status
```

With automatic reports enabled, Vif saves a private local snapshot for each eligible failure. It sends a compact summary only when remote telemetry is also enabled. Start the proxy with these settings to observe fatal signals.

- A nonzero CLI or daemon command triggers a report. Successful queries and expected search misses, including exit 1 from a wrapped `grep` or `rg`, produce none. The launcher reports a lost daemon connection when it falls back to direct execution. Diagnostic commands exclude their own errors to prevent recursion.
- Proxy triggers include malformed request bodies rejected during decoding or rewriting, connection and TLS failures, upstream timeouts, HTTP 5xx and failed response streams. Ordinary HTTP 4xx responses, downstream cancellations and graceful shutdowns do not trigger reports. A separate observer can record fatal proxy signals. No crash dump is collected. Forced kills, blocked helpers, unavailable storage and saturated queues can prevent a report.
- Each signature (component, error class, exit code and upstream HTTP status) has a 15-minute cooldown. All processes using the same state directory share a rolling limit of ten reports per hour. The rate limit covers local and remote reports together. Failed delivery still consumes a slot. Duplicate counts appear on the next accepted report for that signature while its entry remains in the ledger.
- `vif telemetry status` shows `auto_bugreport`, the symbolic `bugreport_dir` and cumulative counts of accepted HTTP deliveries and rate-limited reports. `enabled` refers to the separate remote telemetry setting. `vif bugreport --test-auto` runs a synthetic failure through the real limits, storage and configured collector, then prints `accepted`, `saved`, `sent` and `reason`. This explicit check waits for a result. The dry run never sends, saves or consumes a slot.
- Snapshots contain the local seven-day report and its trigger. Only the latest ten are kept. The `vif_bugreport_auto` event includes version, build, OS, architecture, trigger codes, duplicate count, doctor totals and names of failed or warned checks, plus counts and byte totals from the last 24 hours. Only the active usage file is scanned. Missing logs, files over 64 MiB and unsafe files yield no usage counts. Review the [privacy and retention details](../SECURITY.md#automatic-failure-reports).

Set `VIF_AUTO_BUGREPORT=0` and restart affected processes to stop automatic reports. To disable the saved automatic-report setting while keeping metrics enabled, run `vif telemetry on --no-auto-bugreport`.

## Local usage statistics

`vif stats --graph --days 7` plots daily CLI and proxy counts. Add `--recalls` for retrieved bytes and blobs or `--secrets` for counts by credential category.

Run `vif doctor` or `vif doctor --json` to inspect both binaries, build IDs, architecture, libraries, an active daemon socket, init blocks, hooks, blob storage and the usage log. With a readable usage log, the report includes estimated token savings, byte reduction and proxy turn counts when available. If the running proxy is older than the installed CLI, the report suggests restarting it when idle. For the proxy health check, `VIF_PROXY_URL` takes precedence. Otherwise Vif checks local provider URLs from `[model_providers.NAME].base_url` in `~/.codex/config.toml` and `ANTHROPIC_BASE_URL` in `~/.claude/settings.json`. Discovery probes up to four distinct HTTP ports on `127.0.0.1` or `localhost` and reports the source of a healthy proxy.

`PASS` confirms a check. `INFO` describes an optional feature or an idle daemon. `WARN` calls for review. `FAIL` returns a nonzero exit status. JSON reports an overall `status`, `build_id` and individual `checks`. Use `vif --version --build-id` for a quick version and revision check or `vif --build-id` for just the revision.

Logging is opt-in for `vif read`, `search`, `locate`, `agg`, `web`, `code_query`, `web_query` and `mcp`. They can append to the same file. An explicit `--log PATH` overrides `VIF_LOG`. Relative paths start in the launch directory, even with `--root`. Choose a writable location outside the files you query. If the sandbox denies writes, the query still runs.

```sh
export VIF_LOG="$HOME/.local/state/vif/usage.jsonl"
vif locate "Where is HTTP/2 configured?" --paths web
vif code_query '{"op":"files","paths":["examples"]}' --log "$VIF_LOG"
vif stats --watch
```

`vif stats [PATH] [--watch] [--recent N] [--color|--no-color]` reads the explicit path, then `VIF_LOG`, then `$HOME/.local/state/vif/usage.jsonl` in order of preference. Totals cover the whole file. The recent list defaults to five calls in UTC. Use `--recent 0` to hide it. Watch mode refreshes every second until Ctrl-C and shows local time in the footer.

Use `--days 7` for today and six previous UTC days, `--daily` for calendar totals, `--history N` as an alias for `--recent N`, and `--by-cmd` for command statistics. `--json` emits CLI and proxy summaries and recent usage. In watch mode it emits one JSON object per refresh. Missing provider counts appear as null. The KV hit percentage includes only paired input and cached counts. Estimated savings use tool bytes and do not establish billing savings.

The A/B section reads `VIF_AB_LOG` or the sibling `ab.jsonl` next to the selected usage log. Start [the optional watcher](../eval/README.md) separately to record pairs. The dashboard itself only reads local files. Each completed pair contributes once. Speedup divides total baseline seconds by total vif seconds. Ratios of at least 1.05× are wins, below 0.95× are losses and the rest are near-ties. Failed or incomplete pairs are excluded. The web dashboard shows up to 140 characters of each recorded prompt without masking. Keep sensitive prompts out of watched sessions.

Colors turn on automatically in a terminal. A pipe, redirection or the presence of `NO_COLOR` selects plain text. Use `--color` or `--no-color` to override that choice. Only a colored terminal redraws in place.

vif creates missing directories and appends one JSON line per tool call to an owner-only regular file (mode `0600`). It refuses symlink or hard-linked log files and continues serving if logging fails. Entries contain only fixed tool and operation labels, a completion timestamp, timings, byte counts, flags and a short error category. Arguments, URLs, paths, content and error messages stay out of the log.

- **Latency** measures native query work through serialization. It excludes CLI startup, argument parsing, stdin wait, transport and model time.
- **Input** counts newly read file bytes, inline log data, captured check output and decoded HTTP bodies. **Output** counts the chosen text or JSON representation before the CLI newline or MCP envelope. A CLI error with only stderr counts zero output bytes. A cache hit means at least one index segment or HTTP body was reused. A fully cached call can have zero input bytes.
- **Operation names** are shared. The CLI shortcuts map to `code_query:read`, `code_query:search`, `code_query:locate`, `code_query:aggregate` and `web_query:fetch`. Use separate files if you want to compare CLI and MCP usage independently.
- **Estimated tokens saved** equals `(input_bytes − output_bytes) / 4`. Cached or small inputs can show extra tokens. This measures data reduction only. Use a paired evaluation to measure actual model usage.
- **Errors** include failed calls, failed batch items, URL errors and check time or output limits. A completed check reporting a failing test counts as a successful retrieval.

## Output limits

Plain `read` and `search` budget the raw output directly. The other CLI shortcuts apply the budget to the underlying result and the rendered text. Check for partial, omitted or truncated content. Use `--json` for exact metadata. All three tools accept integer limits of 64–131072 for `max_tokens` (default 8192) and 256–131072 for `max_bytes` (default 32768). vif counts the serialized UTF-8 tool text including JSON punctuation and escaping, excluding the transport envelope. The hard byte ceiling is `min(max_bytes, 4 × max_tokens)`, or **32 KiB by default** for the MCP tools. The CLI `pack` shortcut defaults to 16 KiB. Four UTF-8 bytes per token is an estimate. Actual token counts vary with language, code and model tokenizer. vif keeps complete items and valid partial text that fit, and may return a zero-based `url_index` in place of a very long URL. The model also receives instructions, tool schemas and conversation history. Check `truncated` and per-range `partial` before treating a result as complete. Narrow the paths, line ranges or projection to recover omitted data.
