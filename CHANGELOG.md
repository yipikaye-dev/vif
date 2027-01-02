# Changelog

## 0.6.11

- With heartbeat telemetry enabled, run `vif telemetry background on` once to schedule five-minute checks on macOS or Linux. Vif can send queued usage or check in with zero usage while idle. Upgrading leaves this option off by default.
- Use `vif telemetry background status` to check the schedule and `vif telemetry background off` to remove it.

## 0.6.10

- Run `vif debug --watch` to see live Codex hook activity, pending usage and collector responses to usage and update heartbeats. The local watcher preserves telemetry settings and stores no history.

## 0.6.9

- With telemetry enabled, Vif now attempts an immediate heartbeat after a successful manual or automatic update. It reports the installed version and build ID with zero usage, leaving pending activity and the five-minute timer unchanged.
- The updater sends this heartbeat. Installations upgrading from an older version will first report it on their next successful update.

## 0.6.8

- With heartbeat reporting enabled, ordinary Vif commands in Codex Desktop now count toward estimated savings. Networked shells report directly. For offline shells, review and trust the optional global Codex hooks before using them.
- Run `vif telemetry codex --` to include Vif calls from an explicit Codex CLI session when it exits. Reporting settings and the five-minute interval still apply. Estimates cover Vif commands only.
- Fix macOS archive verification and preserve identical launchers during engine updates. Restore usage and proxy checks in `vif doctor`.

## 0.6.7

- Set up detected agents together with `vif init --all`. Add `--project` to include Cursor. Use `--all --uninstall` in the same scope to remove Vif instructions and hooks.
- Interactive setup suggests `all` for multiple detected agents and asks whether to route shell commands through Vif.

## 0.6.6

- `vif init` now sets up Codex globally by default. Claude Code also defaults to global scope. Use `--project` to update or remove older project setups. Cursor stays project-only.
- Interactive setup now offers the Bash hook by default. Type `n` to skip it. Scripts still require `--with-hook`.
- Opt-in telemetry now reports new calls and estimated savings at most once every five minutes while active. `vif telemetry off` blocks remote events even with an exported capture key.

## 0.6.4

- Managed proxies now reload a verified binary pair when idle after manual or automatic updates. The listener stays open and in-flight requests can finish without an upgrade deadline.
- `vif update --status` reports the last proxy handover decision. Busy older services defer restart. Foreground proxies keep running until you restart them.

## 0.6.3

- Lowered the default proxy sampling threshold to 2 KiB and summary target to 3 KiB. Intentional code reads and curated Vif results retain a 16 KiB threshold.
- Added smaller duplicate references, more compact thread polls and shorter opt-in tool descriptions. The proxy prioritizes assertion details, application frames and relevant declarations.
- Added a four-part savings estimate to `vif stats` with separate provider billing and holdout figures.

## 0.6.2

- Added opt-in background updates for standalone installations. The engine checks at most once per 24 hours, verifies releases with the manual updater and leaves running proxies uninterrupted.
- Added `vif update --auto on`, `vif update --auto off` and offline update status in `vif update --status` and `vif doctor`.

## 0.6.1

- Added manual self-update with manifest checks, exact version pins, verified previews and rollback if the launcher replacement fails.
- Added a release version helper for stable and beta builds, plus local manifest generation from checksummed archives.

## 0.6.0

- Added an offline demo, interactive agent setup, per-user proxy services, graceful stream shutdown, health diagnostics and bounded log rotation.
- Added sanitizer and locale gates, verified Homebrew release assets and optional macOS signing and notarization.
- Added data-only TOML filters, `vif filter --list` and byte-exact fixture tests. Includes Helm, dbt, Bazel, Nx and Fly examples.
- Expanded command filters to GitHub Actions, package managers, builds, cloud operations and more language diagnostics. Local history discovery now scans independent sessions in parallel and parses only the fields needed for its report.
- Added opt-in proxy credential masking, an offline `shield test` command and count-only masking telemetry.
- Added `discover` for local Codex and Claude Code histories and daily activity, recall and masking reports in `stats`.
- Grouped compiler, linter and test failures with source examples. Large diffs share space across files and hunks. Failed pull request checks retain links and their exit status.
- Made persistent clients reconnect after an engine upgrade. Added sanitizer builds, boundary tests and concurrent daemon and proxy stress tests.

## 0.5.0

- Added `wrap`, `blob`, `doctor`, command filters and proxy usage diagnostics.
- Added direct reads and literal searches in the C launcher, persistent VIF1 clients for zsh, Node and Python, and fixed-string search.
- Added matching build IDs for the launcher and engine. Optional integrations now appear as information on first run.
- Added 24-hour proxy file expiry and memory-only pruning. Failed Python checks keep the application frame and source statement.
- Added bounded follow-up recall and output-token comparisons for stable shaping and holdout groups. Expanded safe command filters and made installer validation independent of locale.

## 0.4.1

- Split the native executable into a small C launcher and a resident C++ engine.
- Accelerated regular expression searches and reuse of unchanged proxy request prefixes. Added recovery for transport errors before a response.

## 0.4.0

- Added `init` for agent setup and automated checks for standalone release packages.
- Added opt-in Bash routing and a loopback proxy for tool output. Compared the CLI and proxy in paired full-turn trials.

## 0.3.0

- Made the CLI the primary interface and retained optional MCP support.
- Added web response caching across processes, embedded page data extraction and early stopping on a match.
- Added the local comparison dashboard, `pack` for code context and `check` for failure summaries.

## 0.2.0 development period

The project went directly from 0.1.0 to 0.3.0 in the build metadata. Work in between added code tracing, structured log aggregation and ranked web sections.
