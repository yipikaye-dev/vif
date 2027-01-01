#!/bin/sh
# Prepare a local release. Review and run the printed commands separately.
set -eu
export LC_ALL=C
die() { echo "bump: $*" >&2; exit 1; }
usage='usage: sh packaging/bump.sh X.Y.Z[-beta.N]'
[ "$#" -eq 1 ] || die "$usage"
version=$1
case "$version" in *[!0-9.beta-]*) die "$usage" ;; esac
n='(0|[1-9][0-9]*)'
printf '%s\n' "$version" | grep -Eq "^${n}[.]${n}[.]${n}(-beta[.]${n})?$" || die "$usage"
cd "$(dirname "$0")/.."
old=$(sh packaging/version.sh) || die 'invalid release version in CMakeLists.txt'
core=${version%%-*}
suffix=${version#"$core"}
files='CMakeLists.txt packaging/install.sh packaging/vif.rb README.md docs/queries.md docs/facts.json packaging/README.md'
for file in $files; do
    [ -f "$file" ] && [ ! -L "$file" ] || die "expected regular file: $file"
    grep -qF "$old" "$file" || [ "$file" = CMakeLists.txt ] || die "missing $old in $file"
done
[ "$(sed -n 's/^version=//p' packaging/install.sh)" = "$old" ] || die 'installer version drift'
[ "$(sed -n 's/^  version "\(.*\)"$/\1/p' packaging/vif.rb)" = "$old" ] || die 'formula version drift'

# Stage and validate all replacements before the first rename. Each rename is
# atomic on this filesystem. Restore already-replaced files on a later failure.
stage=$(mktemp -d .vif-bump.XXXXXXXX)
done_files=
cleanup() {
    trap - EXIT HUP INT TERM
    for file in $done_files; do
        mv -f "$stage/old/$file" "$file" || die "restore $file from $stage/old"
    done
    for tree in "$stage/old" "$stage/new"; do
        for file in $files; do rm -f "$tree/$file"; done
        for dir in "$tree/docs" "$tree/packaging" "$tree"; do
            if [ -d "$dir" ]; then rmdir "$dir"; fi
        done
    done
    rmdir "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$stage/old/docs" "$stage/old/packaging" "$stage/new/docs" "$stage/new/packaging"
pattern=$(printf '%s\n' "$old" | sed 's/\./[.]/g')
for file in $files; do
    cp -p "$file" "$stage/old/$file"
    cp -p "$stage/old/$file" "$stage/new/$file"
    case "$file" in
        CMakeLists.txt)
            edit="s/^project(vif VERSION [0-9.]* /project(vif VERSION $core /;s/^set(VIF_PRERELEASE .*/set(VIF_PRERELEASE \"$suffix\")/" ;;
        packaging/install.sh) edit="s/^version=.*/version=$version/" ;;
        packaging/vif.rb) edit="s/^  version .*/  version \"$version\"/" ;;
        README.md) edit="/^Vif $pattern /s/$pattern/$version/; /\[v$pattern release files\]/s/$pattern/$version/" ;;
        docs/queries.md) edit="/^# vif v$pattern /s/$pattern/$version/; /prints .vif $pattern./s/$pattern/$version/" ;;
        docs/facts.json) edit="/^  \"version\":/s/$pattern/$version/" ;;
        packaging/README.md) edit="s/$pattern/$version/g" ;;
    esac
    sed "$edit" "$stage/old/$file" > "$stage/new/$file"
    if [ "$file" != CMakeLists.txt ]; then
        grep -qF "$version" "$stage/new/$file" || die "no release field updated in $file"
    fi
done
[ "$(cd "$stage/new" && sh ../../packaging/version.sh)" = "$version" ] || die 'invalid staged CMake version'
for file in $files; do
    cmp -s "$file" "$stage/old/$file" || die "$file was modified during the bump"
    if ! cmp -s "$file" "$stage/new/$file"; then
        done_files="$file $done_files"
        mv -f "$stage/new/$file" "$file"
    fi
done
git diff --stat
done_files=
cat <<STEPS

Vif $old -> $version. After review and testing, run locally:
  git add -- $files
  git commit -m "Release vif $version"
  git tag -a v$version -m "vif v$version" HEAD
  sh packaging/release.sh build-release dist/release-$version
  node packaging/manifest.mjs dist/release-$version
STEPS
