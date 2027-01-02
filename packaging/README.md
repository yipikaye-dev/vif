# Standalone archives

[The release workflow](../.github/workflows/release.yml) builds three native archives. Each comes with a `.sha256` file.

| Host | Archive |
| --- | --- |
| Apple Silicon | `vif-0.6.10-macos-arm64.tar.gz` |
| Linux x86-64 | `vif-0.6.10-linux-x86_64.tar.gz` |
| Linux arm64 | `vif-0.6.10-linux-arm64.tar.gz` |

## Install a published release

Keep the **`vif` launcher and `vifd` engine together** in the same directory. Run `vif` as usual. It starts a private local engine for repeated queries and falls back to direct execution when needed. Set `VIF_NO_DAEMON=1` to always run the engine directly.

For development, [build from source](../README.md#build-from-source). To install the version pinned in a release checkout, run the [installer](install.sh). It uses HTTPS, verifies the archive SHA-256 and stages both executables before replacing either in `$HOME/.local/bin`. If replacing the launcher fails it restores the previous engine. It never runs a downloaded program or edits your shell profile. Use `--bin-dir /absolute/directory` to change the destination.

```sh
sh packaging/install.sh
export PATH="$HOME/.local/bin:$PATH"
vif --version
vif --version --build-id
```

The installer and packaged links default to `yipikaye-dev/vif`. To install from a different release location, pass `--repository owner/repo`. For local builds set `GITHUB_REPOSITORY=owner/repo` to generate matching links. The installer trusts the GitHub release for both files. For independent verification, provide a trusted lowercase digest with `--sha256 HEX` in place of the downloaded checksum.

To verify a downloaded archive manually, run `shasum -a 256 -c vif-0.6.10-macos-arm64.tar.gz.sha256` in the download directory. On Linux use `sha256sum -c` with the matching filename.

Automatic updates are off by default. To opt in after installation, run `vif update --auto on`. For a separate trusted release feed, append `--manifest-url URL`. Use `vif update --status --json` to verify the saved setting offline and `vif update --auto off` to disable it. See [automatic updates](../docs/queries.md#automatic-updates) for environment overrides.

With all three release archives and their checksum files in `dist/`, run `sh packaging/formula.sh dist`. It verifies each digest before rendering the [Homebrew template](vif.rb) to `dist/vif.rb`. Test the formula in your tap before publishing it.

## Release v0.6.10

Use `sh packaging/bump.sh X.Y.Z` or `sh packaging/bump.sh X.Y.Z-beta.N` from a checkout. The script checks and updates CMake, the installer, the Homebrew template and current release references, then prints a diff summary and the local commit, tag and packaging commands for review. Run `sh packaging/version.sh` to see the full version. CMake keeps the numeric project version separate from the optional beta suffix.

After packaging, run `node packaging/manifest.mjs dist/release-0.6.10` in the pinned checkout. This verifies the checksum sidecars, engine release IDs and matching launcher identities, then writes `manifest.json` for the platforms present. The URLs refer to the intended release host. This command publishes nothing.

The launcher delegates version queries to its sibling engine. Its embedded ID tracks the launcher sources and local protocol. With the same toolchain and signing inputs, an engine-only change leaves the launcher byte-identical. Both `vif update` and `packaging/install.sh` keep that executable in place. A changed signature or launcher still requires replacement.

Older updaters check the launcher for a release-specific build ID. To migrate those installations, serve a one-time bridge built with `VIF_LEGACY_LAUNCHER=ON sh packaging/release.sh build-bridge dist/bridge` on the old update feed, or reinstall once with the current installer. Keep bridge artifacts separate from regular releases. The bridge updater accepts stable launchers on subsequent upgrades.

[The release workflow](../.github/workflows/release.yml) supports manual runs that produce test artifacts only. To publish, use an unused version tag matching CMake on a tested commit with a tracked, nonempty `LICENSE`. The workflow verifies the license and checksums, then publishes three tarballs, their SHA-256 files and the generated Homebrew formula. Beta tags create prereleases. Only the publication job has write access. A retry can finish a draft and leaves published releases alone.

## macOS arm64

Use an Apple Silicon machine with Xcode command line tools, CMake, Node.js, Python 3, pkg-config, PCRE2, ripgrep, zstd and the openssl CLI for the loopback TLS test.

```sh
sh packaging/release.sh
(cd dist && shasum -a 256 -c vif-0.6.10-macos-arm64.tar.gz.sha256)
```

The C launcher links only libSystem. The C++ engine adds libc++, links PCRE2 statically and loads the Apple-supplied libcurl on first web or proxy use. Custom libcurl builds use their configured library. The script checks the architecture and library paths, strips both executables and verifies their ad hoc signatures. Local builds use ad hoc signing. The release job signs the two executables with Developer ID and waits for Apple notarization only when you configure all five secrets, `APPLE_CERTIFICATE_P12_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64` (the App Store Connect .p8 key), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. Otherwise the ad hoc signatures remain. A failed signing or notarization attempt stops the release. Standalone CLI binaries have no stapled ticket.

## Linux x86-64 and arm64

Run on the corresponding native Docker host. For x86-64 set `platform=linux/amd64` and `target=linux-x86_64`.

```sh
platform=linux/arm64
target=linux-arm64
docker build --platform "$platform" -f packaging/linux.Dockerfile -t vif-release packaging
mkdir -p dist
docker run --rm --platform "$platform" --env GITHUB_REPOSITORY --env VIF_BUILD_ID="$(git rev-parse HEAD)" \
  -v "$PWD:/src:ro" -v "$PWD/dist:/dist" \
  vif-release sh packaging/release.sh /build /dist
(cd dist && sha256sum -c "vif-0.6.10-$target.tar.gz.sha256")
```

The Alpine builder links both executables statically with musl so they also run on glibc hosts. The engine includes PCRE2, zstd and stock [libcurl](https://curl.se/download.html) built for HTTP(S) with OpenSSL, zlib and nghttp2. Keep the host CA bundle at `/etc/ssl/certs/ca-certificates.crt` or a CA directory at `/etc/ssl/certs` available for HTTPS. Review and update the image and pinned dependencies before distributing a release. Dynamic Linux builds defer system `libcurl.so.4` until the first web request.

## Verification

Build from a clean commit. A Git checkout or `git archive <commit>` supplies the source revision. For an isolated builder without Git metadata, pass the full pinned commit as `VIF_BUILD_ID`. Both executables report its first 12 hex digits with `--build-id`. Verify the SHA-256 separately to check the actual archive bytes. `--version` alone still prints `vif 0.6.10`.

Each build runs CTest before packaging, installs the CMake `vif` component into a staging directory and checks the extracted pair. Both binaries must report the expected version. The launcher must read the sample log with and without `VIF_NO_DAEMON=1`, pass `init --codex --dry-run` and run all eight offline MCP fixtures. The release workflow also runs the extracted pair on the host outside the Linux build container.

The release script sets `VIF_REQUIRE_HTTP2=1`. A local TLS server must see two initial requests and two followed links share one HTTP/2 connection. A second server verifies concurrent HTTP/1.1 fallback. The test generates a temporary certificate and scopes trust to its loopback fixture. These checks require Node, curl and openssl in the builder. End users only need both executables and the platform libraries or trust store described above.

Archives include `vif`, `vifd`, the project README and dashboard image, the query guide, a sample worker log and third-party notices. Local builds also include the root project license when present. PDF support stays off. The build downloads dependency sources and notice files with verified hashes.
