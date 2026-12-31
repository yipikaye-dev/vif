#!/bin/sh
# Render only after recomputing all three checksums from the release files.
set -eu
export LC_ALL=C
dir=${1:-dist}
repo=${GITHUB_REPOSITORY:-yipikaye-dev/vif}
case "$repo" in
    *[!A-Za-z0-9_./-]*|*/*/*|/*|*/|./*|../*|*/.|*/..) echo "Invalid repository" >&2; exit 1 ;;
    */*) ;;
    *) echo "Expected owner/repository" >&2; exit 1 ;;
esac
template=$(dirname "$0")/vif.rb
version=$(sed -nE 's/^  version "([0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?)"$/\1/p' "$template")
test -n "$version"
test "$version" = "${VERSION:-$version}"
digest() (
    cd "$dir"
    name=vif-$version-$1.tar.gz
    test -s "$name" && test ! -L "$name" && test ! -L "$name.sha256" || exit 1
    if command -v sha256sum >/dev/null; then
        line=$(sha256sum "$name")
    else
        line=$(shasum -a 256 "$name")
    fi
    printf '%s\n' "$line" | cmp - "$name.sha256" >&2 || exit 1
    printf '%s\n' "${line%% *}"
)
mac=$(digest macos-arm64)
arm=$(digest linux-arm64)
intel=$(digest linux-x86_64)
tmp=$(mktemp "$dir/.vif.rb.XXXXXX")
trap 'rm -f "$tmp"' EXIT
sed -e '/^#/d' -e "s@yipikaye-dev/vif@$repo@g" -e "s/SHA256_MACOS_ARM64/$mac/" \
    -e "s/SHA256_LINUX_ARM64/$arm/" -e "s/SHA256_LINUX_X86_64/$intel/" "$template" > "$tmp"
test "$(grep -Ec '^ +sha256 "[0-9a-f]{64}"$' "$tmp")" -eq 3
if grep -Fq SHA256_ "$tmp"; then exit 1; fi
chmod 644 "$tmp"
mv -f "$tmp" "$dir/vif.rb"
