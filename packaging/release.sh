#!/bin/sh
# Run from the project root. Linux uses the pinned static toolchain image.
set -eu
# Exercise the exact pinned binaries even on hosts enrolled in updates.
export VIF_NO_AUTO_UPDATE=1
build=${1:-build-release}
out=${2:-dist}
repository=${GITHUB_REPOSITORY:-yipikaye-dev/vif}
# The slug is interpolated into sed replacements and Markdown links.
valid_repository=no
case "$repository" in
    *[!A-Za-z0-9._/-]*|*/*/*|/*|*/|./*|../*|*/.|*/..) ;;
    */*) valid_repository=yes ;;
esac
if [ "$valid_repository" != yes ]; then
    echo "Expected GITHUB_REPOSITORY in owner/repo form" >&2
    exit 1
fi
set --
case "$(uname -s)-$(uname -m)" in
    Darwin-arm64)
        target=macos-arm64
        # A Homebrew curl on PATH must not replace the lazy-loaded SDK curl.
        sdk=$(xcrun --sdk macosx --show-sdk-path)
        set -- -DCURL_NO_CURL_CMAKE=ON "-DCURL_INCLUDE_DIR=$sdk/usr/include" \
            "-DCURL_LIBRARY_RELEASE=$sdk/usr/lib/libcurl.tbd"
        ;;
    Linux-x86_64) target=linux-x86_64 ;;
    Linux-aarch64|Linux-arm64) target=linux-arm64 ;;
    *) echo "Expected macOS arm64 or Linux x86_64/arm64" >&2; exit 1 ;;
esac

node_bin=$(command -v node)
revision=$(cat packaging/revision)
override=
case "$revision" in
    '$Format:%H$')
        revision=
        if [ -e .git ]; then revision=$(git rev-parse --verify HEAD 2>/dev/null || true); fi
        if [ -z "$revision" ]; then override=${VIF_BUILD_ID:-}; fi
        ;;
esac
if [ -n "${VIF_BUILD_ID:-}" ] && [ -n "$revision" ] && [ "$VIF_BUILD_ID" != "$revision" ]; then
    echo "VIF_BUILD_ID does not match the source revision" >&2
    exit 1
fi
revision=${revision:-${VIF_BUILD_ID:-}}
if ! printf '%s\n' "$revision" | grep -Eq '^[0-9a-f]{40}([0-9a-f]{24})?$'; then
    echo "Release builds require a pinned Git commit" >&2
    exit 1
fi
short=$(printf '%.12s' "$revision")
cmake -S . -B "$build" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON \
    "-DVIF_BUILD_ID:STRING=$override" \
    "-DVIF_LEGACY_LAUNCHER:BOOL=${VIF_LEGACY_LAUNCHER:-OFF}" \
    -DVIF_ENABLE_PDF=OFF -DVIF_STANDALONE=ON "-DNODE_EXECUTABLE:FILEPATH=$node_bin" "$@"
cmake --build "$build" --parallel 4 --target vif
VIF_REQUIRE_HTTP2=1 ctest --test-dir "$build" --output-on-failure --no-tests=error

version=$(sh packaging/version.sh)
name=vif-$version-$target
mkdir -p "$out"
stage=$(mktemp -d "$build/pack.XXXXXXXX")
cleanup() {
    python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1])' "$stage"
}
trap cleanup EXIT
stage=$(cd "$stage" && pwd -P)
mkdir -p "$stage/$name" "$stage/check"
cmake --install "$build" --component vif --prefix "$stage/install"
for program in vif vifd; do
    bin="$stage/$name/$program"
    cp "$stage/install/bin/$program" "$bin"
    if [ "$target" = macos-arm64 ]; then
        lipo "$bin" -verify_arch arm64
        # Only the engine needs C++. Neither binary may load curl eagerly.
        otool -L "$bin" | awk -v engine="$program" 'NR>1 {seen[$1]++; n++}
            END {cxx=(engine=="vifd")
                exit !(n==1+cxx && seen["/usr/lib/libSystem.B.dylib"]==1 &&
                       seen["/usr/lib/libc++.1.dylib"]+0==cxx)}'
        strip -x "$bin"
        codesign --force --sign - "$bin"
        codesign --verify "$bin"
    else
        # Both Alpine-built binaries must run on glibc hosts too.
        case "$target" in
            linux-x86_64) arch=x86-64 ;;
            linux-arm64) arch=aarch64 ;;
        esac
        file "$bin" | grep -E "$arch.*static(ally linked|-pie linked)"
        strip "$bin"
    fi
done

mkdir -p "$stage/$name/docs" "$stage/$name/examples"
cp CHANGELOG.md "$stage/$name/"
mkdir -p "$stage/$name/sdk/node" "$stage/$name/sdk/python"
cp sdk/node/vif-client.mjs "$stage/$name/sdk/node/"
cp sdk/python/vif_client.py "$stage/$name/sdk/python/"
cp examples/workers.log "$stage/$name/examples/"
mkdir -p "$stage/$name/filters" "$stage/$name/tests/fixtures/filters"
for rule in filters/*.toml; do
    slug=$(basename "$rule" .toml)
    dest="$stage/$name/tests/fixtures/filters/$slug"
    mkdir -p "$dest"
    cp "$rule" "$stage/$name/filters/"
    for fixture in raw.txt expected.txt meta.json; do
        src="tests/fixtures/filters/$slug/$fixture"
        if [ -f "$src" ] && [ ! -L "$src" ]; then cp "$src" "$dest/"; fi
    done
done
cp docs/dashboard.png "$stage/$name/docs/"
# Point links to files outside the archive at the matching source tag.
source_url="https://github.com/$repository/blob/v$version"
for doc in SECURITY.md CONTRIBUTING.md; do
    sed -e "s|](eval/|]($source_url/eval/|g" -e "s|](packaging/|]($source_url/packaging/|g" \
        "$doc" > "$stage/$name/$doc"
done
sed -e "s|https://github\.com/yipikaye-dev/vif/|https://github.com/$repository/|g" \
    -e "s|](eval/|]($source_url/eval/|g" -e "s|](packaging/|]($source_url/packaging/|g" \
    README.md > "$stage/$name/README.md"
sed -e "s|](\.\./native/|]($source_url/native/|g" -e "s|](\.\./eval/|]($source_url/eval/|g" \
    docs/queries.md > "$stage/$name/docs/queries.md"
if [ -s LICENSE ] && [ ! -L LICENSE ]; then
    cp LICENSE "$stage/$name/"
fi
sh packaging/notices.sh "$build" "$stage" "$target" > "$stage/$name/THIRD_PARTY_NOTICES"
COPYFILE_DISABLE=1 tar -czf "$out/$name.tar.gz" -C "$stage" "$name"
tar -xzf "$out/$name.tar.gz" -C "$stage/check"
extracted="$stage/check/$name/vif"
for program in vif vifd; do
    cmp "$stage/$name/$program" "$stage/check/$name/$program"
    test "$("$stage/check/$name/$program" --version)" = "vif $version"
    test "$("$stage/check/$name/$program" --build-id)" = "$short"
    test "$("$stage/check/$name/$program" --version --build-id)" = "vif $version ($short)"
done
mkdir -m 700 "$stage/home"
(
    cd "$stage/check/$name"
    env -i HOME="$stage/home" PATH=/usr/bin:/bin ./vif filter --test tests/fixtures/filters
    env -i HOME="$stage/home" PATH=/usr/bin:/bin VIF_NO_DAEMON=1 ./vif doctor > "$stage/doctor"
)
cat "$stage/doctor"
for program in vif vifd; do grep -Eq "^PASS[[:space:]]+$program[[:space:]]" "$stage/doctor"; done
if grep -Eq '^(WARN|FAIL)[[:space:]]' "$stage/doctor"; then exit 1; fi
"$extracted" init --codex --dry-run >/dev/null
for bypass in 0 1; do
    VIF_LOG= VIF_NO_DAEMON="$bypass" "$extracted" read examples/workers.log > "$stage/read"
    cmp "$stage/read" examples/workers.log
done
cmp sdk/node/vif-client.mjs "$stage/check/$name/sdk/node/vif-client.mjs"
cmp sdk/python/vif_client.py "$stage/check/$name/sdk/python/vif_client.py"
VIF_DAEMON_IDLE=1 "$extracted" shell-init zsh > "$stage/shell.zsh"
grep -q '^function vif ' "$stage/shell.zsh"
test -s "$stage/check/$name/docs/queries.md"
test -s "$stage/check/$name/docs/dashboard.png"
test -s "$stage/check/$name/examples/workers.log"
if [ -f "$stage/$name/LICENSE" ]; then cmp LICENSE "$stage/check/$name/LICENSE"; fi
VIF_LOG= VIF_WEB_CACHE=0 node eval/run.mjs --binary "$extracted" --smoke --suite agent
(
    cd "$out"
    if [ "$target" = macos-arm64 ]; then
        shasum -a 256 "$name.tar.gz" > "$name.tar.gz.sha256"
    else
        sha256sum "$name.tar.gz" > "$name.tar.gz.sha256"
    fi
)
echo "$out/$name.tar.gz"
