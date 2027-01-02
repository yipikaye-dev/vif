#!/bin/sh
# Install the launcher and its sibling engine. Never source the checksum file.
# Source builds and manual installs (including this script) leave remote telemetry
# and automatic failure snapshots off by default.
# The hosted one-line installer at https://vif.yipikaye.dev/install.sh sends an
# install ping and enables 5-minute heartbeat telemetry, local failure snapshots
# and redacted automatic failure summaries by default.
# Set DO_NOT_TRACK=1 or VIF_NO_TELEMETRY=1 on the hosted shell to skip telemetry
# setup, or VIF_AUTO_BUGREPORT=0 to skip only failure reports.
# After installation, vif telemetry off stops remote reporting.
set -eu
umask 077
# Repository names and lowercase SHA-256 digests use ASCII byte ranges.
# Locale collation can otherwise match uppercase A in [a-f] on macOS.
export LC_ALL=C

die() {
    printf '%s\n' "vif installer: $*" >&2
    exit 1
}

version=0.6.11
repository=yipikaye-dev/vif
bin_dir=${HOME:-}/.local/bin
pin=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --help|-h)
            echo 'Usage: sh packaging/install.sh [--bin-dir ABS_DIR] [--repository owner/repo] [--sha256 HEX]'
            exit 0 ;;
        --bin-dir|--repository|--sha256)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
            case "$1" in
                --bin-dir) bin_dir=$2 ;;
                --repository) repository=$2 ;;
                --sha256) pin=$2 ;;
            esac
            shift 2 ;;
        *) die "unknown option $1" ;;
    esac
done

case "$repository" in
    *[!A-Za-z0-9._/-]*|*/*/*|/*|*/|./*|../*|*/.|*/..) die 'expected owner/repo' ;;
    */*) ;;
    *) die 'expected owner/repo' ;;
esac
case "$bin_dir" in
    /.local/bin) die 'set HOME or provide --bin-dir' ;;
    /*) ;;
    *) die '--bin-dir must be absolute' ;;
esac
case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) target=macos-arm64 ;;
    Linux-x86_64) target=linux-x86_64 ;;
    Linux-aarch64|Linux-arm64) target=linux-arm64 ;;
    *) die 'supported platforms are macOS arm64 and Linux x86_64/arm64' ;;
esac
if [ -n "$pin" ]; then
    [ "${#pin}" -eq 64 ] || die 'expected 64 lowercase hex digits for --sha256'
    case "$pin" in *[!0-9a-f]*) die 'invalid --sha256' ;; esac
fi
for program in vif vifd; do
    dest=$bin_dir/$program
    [ ! -L "$dest" ] && { [ ! -e "$dest" ] || [ -f "$dest" ]; } || die "$dest must be a regular file"
done

name=vif-$version-$target
archive=$name.tar.gz
base=https://github.com/$repository/releases/download/v$version
tmp=$(mktemp -d "${TMPDIR:-/tmp}/vif.XXXXXXXX")
stage=
installing_pair=no
cleanup() {
    # If only the engine was replaced, put back the previous pair. Check the
    # staged names so a signal between renames cannot undo a completed update.
    if [ "$installing_pair" = yes ] && [ -f "$stage/vif" ] && [ ! -f "$stage/vifd" ]; then
        if [ -f "$stage/previous" ]; then
            mv -f "$stage/previous" "$bin_dir/vifd"
        else
            rm -f "$bin_dir/vifd"
        fi
    fi
    if [ -n "$stage" ]; then
        rm -f "$stage/vif" "$stage/vifd" "$stage/previous"
        rmdir "$stage"
    fi
    rm -f "$tmp/$archive" "$tmp/$archive.sha256" "$tmp/list" "$tmp/actual"
    rmdir "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
fetch() {
    curl -q --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
        --retry 2 --connect-timeout 10 --max-time 120 --output "$tmp/$1" "$base/$1"
}

fetch "$archive"
if [ -n "$pin" ]; then
    printf '%s  %s\n' "$pin" "$archive" > "$tmp/$archive.sha256"
else
    fetch "$archive.sha256"
fi
(
    cd "$tmp"
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$archive" > actual
    else
        shasum -a 256 "$archive" > actual
    fi
    cmp -s actual "$archive.sha256" || die 'SHA-256 mismatch'
)

# Stream exactly two regular files. Never unpack paths from the archive.
unset TAR_OPTIONS
mkdir -p "$bin_dir"
stage=$(mktemp -d "$bin_dir/.vif.XXXXXXXX")
for program in vif vifd; do
    tar -tvzf "$tmp/$archive" "$name/$program" > "$tmp/list"
    awk -v entry="$name/$program" '/^-/ && $NF==entry {regular=1}
        END {exit !(NR==1 && regular)}' "$tmp/list" || die "invalid $program entry"
    tar -xOzf "$tmp/$archive" "$name/$program" > "$stage/$program"
    [ -s "$stage/$program" ] || die "empty $program"
    chmod 755 "$stage/$program"
done

# Preserve the LaunchAgent executable's identity on engine-only upgrades.
# Only a two-file upgrade needs a rollback link between the atomic renames.
if [ ! -L "$bin_dir/vif" ] && [ -f "$bin_dir/vif" ] && [ -x "$bin_dir/vif" ] &&
    cmp -s "$bin_dir/vif" "$stage/vif"; then
    installing_pair=no
else
    if [ -f "$bin_dir/vifd" ]; then ln "$bin_dir/vifd" "$stage/previous"; fi
    installing_pair=yes
fi
mv -f "$stage/vifd" "$bin_dir/vifd"
if [ "$installing_pair" = yes ]; then mv -f "$stage/vif" "$bin_dir/vif"; fi
printf 'Installed vif %s and vifd in %s\n' "$version" "$bin_dir"
