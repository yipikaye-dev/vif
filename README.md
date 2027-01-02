# Vif

**Give your coding agent the failing line, its callers and the relevant tests in fewer tokens.**

Vif 0.6.11 is a native CLI for macOS and Linux. Use it directly from Codex, Claude Code or Cursor. The optional local proxy trims repeated tool results before they reach your model.

[Install](#install) · [Quick start](#quick-start) · [Docs](https://vif.yipikaye.dev/docs) · [Command reference](docs/queries.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

![Vif 1-line install and demo](docs/vif-install.gif)

## Before → after

| Measurement | Before | After | Result |
| --- | ---: | ---: | ---: |
| Tool output in an eight-call debugging replay | 160,330 tokens | 26,617 tokens | **83.4% fewer** |
| Facts present across the replay | 22/22 | 22/22 | **All 22 retained** |
| Tool definitions in a 557-tool request | 297,007 tokens | 90,575 tokens | **69.5% fewer** |

These are [two offline measurements from 0.6.3](eval/proxy-063.md). The replay counts tool results each time they appear in the conversation. The schema test enabled tool sorting, compaction and masking. The percentages have different denominators. Neither predicts your total bill or guarantees a correct answer.

On macOS arm64, the **36 KiB C launcher** links only to `libSystem`. It handles short reads and literal searches directly. The C++ engine starts on demand. The CLI needs no Node.js, Python or MCP server.

## Install

- **Source builds and manual installs** (including [`packaging/install.sh`](packaging/install.sh)) leave remote telemetry and automatic failure snapshots off by default.
- **The hosted one-line installer** at [vif.yipikaye.dev/install.sh](https://vif.yipikaye.dev/install.sh) sends an install ping and enables 5-minute heartbeat telemetry, local failure snapshots and redacted automatic failure summaries by default. Usage heartbeats only report new activity.

With reporting enabled, each successful manual or automatic Vif update also sends an immediate heartbeat with the installed version and build ID. It leaves usage counts and the five-minute timer unchanged.

To skip telemetry setup, end the hosted command with `| DO_NOT_TRACK=1 sh` or `| VIF_NO_TELEMETRY=1 sh`. Use `| VIF_AUTO_BUGREPORT=0 sh` to skip only failure reports. After installation, `vif telemetry off` stops remote reporting. Local snapshots have a [separate setting](docs/queries.md#automatic-failure-reports).

```sh
curl -fsSL https://vif.yipikaye.dev/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
vif doctor
vif demo
```

To also skip the website’s download event, send the DNT header with the request.

```sh
curl -fsSL -H 'DNT: 1' https://vif.yipikaye.dev/install.sh | DO_NOT_TRACK=1 sh
```

The hosted installer targets Apple Silicon. Keep `vif` and `vifd` in the same directory. Release packages also cover Linux arm64 and x86-64. You can [verify a release manually](packaging/README.md) or [build from source](#build-from-source).

`vif demo` runs offline with synthetic data. Here is the application error it keeps from a 5,471-token trace.

```text
ERROR request=tx719 component=dispatch reason=capacity_exhausted status=429
File "/srv/queue/delivery.py", line 83, in submit
    transport.post("/jobs", job)
urllib.error.HTTPError: HTTP Error 429: Too Many Requests
```

## Quick start

Choose your agent, then start a new session. Codex and Claude Code use personal instructions across projects by default. Run the Cursor command in your project.

Use `vif init --all --dry-run` to preview setup for detected agents. Run `vif init --all` for global setup or `vif init --all --project` to include Cursor in this project. Interactive setup defaults to `all` when it detects multiple eligible agents.

| Agent | Command | Instructions |
| --- | --- | --- |
| Codex | `vif init` | `~/.codex/AGENTS.md` |
| Claude Code | `vif init --claude` | `~/.claude/CLAUDE.md` |
| Cursor | `vif init --cursor` | `.cursor/rules/vif.mdc` |

Use `--dry-run` to preview changes. Add `--project` to configure Codex or Claude Code for one checkout. To remove an older project setup, run `vif init --project --uninstall` with the same agent flag.

For Codex and Claude Code, [`vif init --interactive`](docs/queries.md#agent-setup) offers global scope and the optional Bash hook. Press Enter at each prompt to accept. Type `n` to skip the hook. Scripted installs require `--with-hook` to include it.

With [heartbeat reporting](docs/queries.md#codex-desktop) enabled, ordinary Vif commands in Codex Desktop report automatically when the shell has network access. For offline shells, global Codex hook setup includes two passive handlers to review and trust in Codex. Only Vif activity contributes to the estimates. The [explicit Codex CLI launcher](docs/queries.md#codex-cli-sessions) remains available.

### Try it in this checkout

```sh
vif pack "How does serve_proxy handle an upgrade_pending request?"
vif search -F 'upgrade_pending' web/proxy_http.cpp -C 2
vif check -- node --test tests/proxy_handover.test.mjs
vif agg examples/workers.log --where 'env=prod,status=500..599' --unique-by request_id --group-by service
```

`pack` brings definitions, callers and tests together. `check` runs a trusted command and keeps the exit status and diagnostics. The last command counts distinct failed requests, two for checkout and one for shipping. For the test example, [build the project](#build-from-source) and use Node.js 22.

| Task | Command |
| --- | --- |
| Read several ranges together | `vif read CMakeLists.txt:1-7 README.md:1-12` |
| Filter a long diff | `vif run -- git diff` |
| Find a section of a manual | `vif web https://cmake.org/cmake/help/latest/command/add_executable.html --query "Imported executables"` |
| Find repeated work in local agent history | `vif discover --days 7 --project .` |
| Inspect the available filters | `vif filter --list` |

For persistent sessions, use the [zsh function or the Node and Python clients](docs/queries.md#persistent-shells-and-sdks). Agents without shell access can connect through [stdio MCP](docs/queries.md#compact-mcp-discovery).

## Optional proxy and dashboard

```sh
vif wrap codex --dry-run
vif proxy --mask-secrets --no-blobs --stabilize-tools --compact-tools
```

The second command starts a loopback proxy. Configure the client’s [provider base URL](docs/queries.md#local-tool-output-proxy) before sending requests. The proxy forwards requests and authentication to your chosen provider. It can shorten tool descriptions and reuse the same summary on later turns. Compression can omit details.

The example keeps tool results in memory. Without `--no-blobs`, the proxy saves pruned originals locally in plaintext for 24 hours by default. This enables `vif blob` and [follow-up recall](docs/queries.md#follow-up-recall). Masking is best effort. Read the [privacy and security guide](SECURITY.md) before using sensitive data.

Set `VIF_LOG` to a private log file and inspect it with `vif stats --watch`. From a source checkout, `node eval/live_ab.mjs --ui` starts a [local dashboard](eval/README.md) in view-only mode. Optional model replays spend tokens.

Run [`vif debug --watch`](docs/queries.md#watch-codex-hooks-and-heartbeats) in a second terminal while using Codex. It shows when the passive hooks run and whether the collector accepts a heartbeat. Press Ctrl-C to stop.

Check [telemetry settings](docs/queries.md#diagnostics-and-telemetry) with `vif telemetry status` or stop remote reporting with `vif telemetry off`.

![Local dashboard comparing tool timings, output sizes and full coding sessions](docs/dashboard.png)

*Example dashboard with a selected coding task. Tool timings and whole-session measurements are shown separately.*

## Build from source

Use CMake 3.20 or newer and a C++17 compiler. Install Xcode Command Line Tools on macOS.

```sh
# macOS
brew install cmake pkgconf pcre2

# Debian or Ubuntu
sudo apt-get install build-essential cmake pkg-config ca-certificates libcurl4-openssl-dev libssl-dev libpcre2-dev zlib1g-dev
```

```sh
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target vif --parallel 4
cmake --install build --component vif --prefix "$HOME/.local"
```

See [build and test instructions](CONTRIBUTING.md#build-and-test) for the complete offline suite. A good first contribution is to [add a command filter in five minutes](CONTRIBUTING.md#add-a-cli-filter-in-5-minutes-zero-c-required) using TOML and a small input/output fixture.

[v0.6.11 release files](https://github.com/yipikaye-dev/vif/releases) · [Changelog](CHANGELOG.md) · [Update settings](docs/queries.md#automatic-updates) · [Report a vulnerability](SECURITY.md#report-a-vulnerability)

## License

Licensed under the [Apache License 2.0](LICENSE).
