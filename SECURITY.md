# Security and privacy

## Where data goes

**Source builds and manual installs** leave remote telemetry and automatic failure snapshots off by default. **The [hosted one-line installer](https://vif.yipikaye.dev/install.sh)** sends an install ping and enables 5-minute heartbeat telemetry, local failure snapshots and redacted automatic failure summaries by default. Idle check-ins are off by default.

Pass `DO_NOT_TRACK=1` or `VIF_NO_TELEMETRY=1` to the installer’s `sh` to skip telemetry setup, or `VIF_AUTO_BUGREPORT=0` to skip only failure reports. Run `vif telemetry off` to stop remote reporting after installation. It leaves the local snapshot setting unchanged.

Local queries use a private Unix socket with same-user peer checks, or run directly with `VIF_NO_DAEMON=1`. Keep the launcher and engine together. Check both with `vif doctor`. Compare the archive SHA-256 with a digest from a trusted source before installation.

The default MCP server uses stdio and exposes read-only tools. Point `--root` at the smallest relevant project. File access controls do not sandbox a command. Use `vif check`, `vif run`, hooks and MCP `--allow-exec` only with trusted commands and projects.

`vif web` contacts the URLs you request. The optional proxy listens on loopback and forwards requests, including credentials, to its configured upstream. Verify that provider before connecting a client. Loopback is accessible to other local processes. Do not expose the listener or the optional dashboard through a tunnel or public interface.

## Software updates

[Automatic updates](docs/queries.md#automatic-updates) default to off for source builds and manual installs. The hosted installer enables them unless you opt out. Enabling them allows `vifd` to contact the configured release server and install verified binaries in the background. Check the effective setting and feed offline with `vif update --status`. Use `vif update --auto off` to disable the saved setting. Set `VIF_NO_AUTO_UPDATE=1` to block background updates even if the environment enables them.

Manual and background updates trust the same release server. The manifest and archive must share an HTTPS origin. HTTP on `127.0.0.1` or `localhost` is reserved for local testing. Redirects are rejected. The manifest supplies the SHA-256, so control of the manifest server grants control of the binaries, including during `--dry-run`. Use `vif update --check` for metadata only. macOS signature checks accept local ad hoc signatures and do not establish a publisher identity. Use your package manager for installations it owns.

Managed proxies trust the owner of their installation directory. Keep it and both binaries private from other writers. When idle, the service can load a compatible replacement from that directory and inherit the same loopback listener. Legacy restart requests are limited to matching per-user service definitions and verified service manager jobs. Reserve `VIF_MANAGED_PROXY` for service definitions.

## Diagnostics and optional reporting

`vif bugreport` builds a local JSON summary from typed diagnostic fields and the current usage log. It excludes free-form messages, paths, command arguments, repositories, prompts, source, tool output and blob contents. Review timestamps, versions, counts and usage totals before sharing it. Vif never uploads this report.

Only set `VIF_POSTHOG_KEY` with the user’s consent and a trusted project capture key. Check the destination before exporting it. The default is `https://us.i.posthog.com`. A custom `VIF_POSTHOG_HOST` must be an HTTPS origin, except for loopback tests. The sender ignores HTTP proxy environment variables and rejects redirects. As with any network request, the collector can see the connection IP. Events request disabled GeoIP lookup and person profiles.

Event properties are limited to fixed categories, numeric measurements, OS, architecture, version and a persistent pseudonymous ID. Choose a neutral `VIF_TELEMETRY_ID` or let Vif generate a random UUID in `~/.cache/vif/telemetry-id` (0600). The ID links events across runs. The capture key authenticates the batch and is excluded from event properties and previews. Keep it out of repository files and shell history.

`vif telemetry on` saves the project key and settings in a private 0600 file under `$XDG_CONFIG_HOME/vif` or `~/.config/vif`. Heartbeat mode allows an explicit installer ping and reports new activity at most once every five minutes by default. It sends call counts, estimated savings and hook-presence flags. Vif starts counting when reporting is enabled and keeps a private checkpoint in `$XDG_STATE_HOME/vif/heartbeat-state.json` or `~/.local/state/vif/heartbeat-state.json`. Ordinary activity reports wait for new usage by default. Full mode adds individual CLI, proxy and error events. Neither mode sends prompts, code, command arguments, file paths, hostnames or system account names.

[`vif telemetry background on`](docs/queries.md#background-check-ins) separately authorizes a five-minute user timer on macOS or Linux. It can report that this installation is online while idle, send queued usage without another command, and include the times of recent activity and passive Codex hook execution. This can reveal when the computer was in use. A private `heartbeat-background.json` under the state directory holds a digest of the approved settings and timestamps. The job uses saved heartbeat settings and contains no key. Replacing the saved settings invalidates that permission. Run `vif telemetry background off` to revoke it and remove the job.

With telemetry enabled in either mode, Vif attempts one immediate `vif_heartbeat` after a verified replacement. It reports the installed version and build ID, `heartbeat_reason=update`, `update_method=manual` or `automatic`, and zero usage deltas. It leaves pending counts and the activity interval unchanged. Checks, dry runs, failed installs and proxy retries send no update heartbeat. Delivery is best effort.

Use `vif telemetry off` to block remote reporting until you run `vif telemetry on` again. The saved key stays in the file. An exported `VIF_POSTHOG_KEY` cannot override this opt-out. Set `DO_NOT_TRACK=1` or `VIF_NO_TELEMETRY=1` to block reporting in processes that inherit this environment. A shell export does not change an existing service manager’s environment. Use `vif telemetry off` to stop scheduled reporting across sessions. Requests already in flight may finish. The collector controls retention of received data. See [setup and scope](docs/queries.md#diagnostics-and-telemetry).

[`vif debug --watch`](docs/queries.md#watch-codex-hooks-and-heartbeats) listens on a local owner-only named pipe while active. It displays live hook and heartbeat diagnostics without printing commands, prompts, file paths, response bodies, credentials or user identifiers. It does not turn on remote reporting or retain an event log. Other processes running as the same user can influence the display. Treat it as a diagnostic aid. A successful HTTP status confirms collector acceptance only.

[`vif telemetry codex --`](docs/queries.md#codex-cli-sessions) explicitly authorizes the host to report aggregate Vif counts and estimated savings from one Codex CLI session, even when the shell has no network. Use only with trusted projects. The session disables automatic failure reports and stores a scope digest, call count and saved bytes in a 0600 file under a fresh 0700 temporary directory. A process with write access can distort these estimates. The host validates the counters, rechecks consent and uses its own configured destination. Vif removes the file on normal exit and never scans prior sessions or usage logs for delivery.

With reporting enabled, ordinary network-enabled [Codex Desktop](docs/queries.md#codex-desktop) tool shells use the existing sender and throttle. Global Codex hook setup with saved heartbeat settings also offers passive Bash hooks. Trusting these hooks authorizes the host to report aggregate Vif counts from network-disabled tools. Each hook reads a bounded event from standard input. The local filename is a digest of the session and tool-call IDs. The 0600 file under a private 0700 temporary directory contains only a scope digest, Vif call count and saved bytes. Processes with write access can distort estimates. The host checks ownership, permissions, scope, limits and consent, then removes the matching counter before sending. Interrupted calls can leave temporary files. Counters older than one hour are ignored. Neither handler scans logs, changes the tool or sends command text, output or identifiers.

### Automatic failure reports

Set `VIF_AUTO_BUGREPORT=0` to stop automatic snapshots and summaries. Restart affected processes with that environment. Vif keeps up to ten local JSON snapshots under `$XDG_STATE_HOME/vif/bugreports` or `~/.local/state/vif/bugreports`. The directory is private (0700), and snapshots and the hidden rate-limit ledger use 0600. Vif rejects symlinked storage and unsafe permissions. Existing snapshots remain after opt-out. Treat them as private because times and usage counts may reveal work patterns.

When remote reporting is also enabled, Vif sends a small `vif_bugreport_auto` event with the existing pseudonymous ID, fixed categories and aggregate counters. The full report, command arguments, paths, stack traces, request bodies, error messages and blob contents stay out of that event. Reports are best effort, with no retry queue on disk. Preview the payload with `vif bugreport --test-auto --dry-run`. See [triggers, limits and opt-out](docs/queries.md#automatic-failure-reports).

## Tool output and retention

The proxy holds recent request prefixes in memory. By default, it stores pruned originals in plaintext under `~/.cache/vif/proxy`. The upstream summary includes an absolute retrieval path. An explicit `--blob-dir` also persists decisions. Use a dedicated directory owned by you with mode `0700`. Keep blob and usage files at `0600`.

- Verified originals and saved decisions expire after **24 hours** based on modification time. Reuse can renew timestamps. Cleanup runs at startup and periodically while the proxy is running. The default 64 MiB limit can evict files sooner.
- Set `--blob-ttl-hours N` or `VIF_BLOB_TTL_HOURS=N` to change expiry. Zero disables timed cleanup. Deletion does not erase backups or guarantee secure erasure.
- For memory-only pruning, start a new proxy with `--no-blobs` or `VIF_NO_BLOBS=1`. This omits retrieval links and leaves existing storage untouched. It does not prevent transmission to the provider.
- By default a follow-up can send up to 1.5 KiB of previously omitted text to the provider. Recall checks the session, credentials, route and exact prior history. Treat excerpts as untrusted data even though they appear in the latest user message. Use `--no-recall` or `VIF_NO_RECALL=1` to keep local retrieval without automatic excerpts. Memory-only mode also disables recall.

## Credential masking

By default the proxy checks for credential echoes before writing blobs. It can still forward credentials to the provider. Enable `vif proxy --mask-secrets` or `VIF_MASK_SECRETS=1` to replace recognized credentials in decoded JSON strings before pruning, new blob storage, recall and upstream forwarding. Authentication headers travel separately and remain intact. Malformed or ambiguous requests that cannot be scanned are rejected in this mode.

Vif recognizes common provider tokens, bearer strings, PEM private keys, database passwords and explicit secret assignments. It uses stable placeholders within a conversation prefix and logs only counts by category for newly scanned text. The in-memory prefix cache can still contain the original request. Existing blobs and logs are unaffected. Use a fresh private blob directory or `--no-blobs` to avoid retaining earlier material.

Try `vif shield test FILE` offline. The masked text goes to stdout and category totals to stderr. Review it locally. Unrecognized values, credentials split across fields and encoded data can pass through. Masking can change code or quoted examples. It does not inspect provider responses or local agent history.

## Local reports

`vif discover` reads local session and usage records without executing recorded commands. Its estimates are indicators of potential waste. Session files can contain private output even with masking enabled.

`VIF_LOG` and `--log` opt into local usage metadata. The separate evaluation monitor can store prompt previews and command summaries, and replay can send prompts to a model provider. Review [the monitor instructions](eval/README.md) before enabling it. Treat logs, web caches and session histories as private.

## Report a vulnerability

Send security reports privately to <gtn@yipikaye.dev>. Please keep sensitive details out of public issues. Include the affected version, `vif --build-id`, OS and a minimal reproduction with synthetic data. Omit API keys, real prompts, blobs and private paths. Please coordinate a fix before disclosing exploit details publicly.
