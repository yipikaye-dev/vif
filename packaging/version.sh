#!/bin/sh
# Read the release version without downloading or configuring dependencies.
set -eu
export LC_ALL=C
awk '
    /^project\(vif VERSION / { core=$3; projects++ }
    /^set\(VIF_PRERELEASE / {
        if (!/^set\(VIF_PRERELEASE "(-beta\.(0|[1-9][0-9]*))?"\)$/) exit 1
        split($0, parts, "\""); suffix=parts[2]; suffixes++
    }
    END {
        if (projects!=1 || suffixes!=1 || core !~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/) exit 1
        print core suffix
    }
' CMakeLists.txt
