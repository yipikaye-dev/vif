#!/bin/bash
# CTest runs the whole suite by default. Only CI distributes the Node files.
set -euo pipefail
shard=${1:-}
case $shard in
  1) set -- ;;
  2|3|4) set -- -R '^vif-integration$' ;;
  *) echo 'Expected TSan shard 1 through 4' >&2; exit 2 ;;
esac
echo "::group::Build TSan shard $shard/4"
cmake -S . -B build-tsan -DBUILD_TESTING=ON -DCMAKE_BUILD_TYPE=Release \
  -DVIF_SANITIZERS=thread -DVIF_TSAN_SHARD="$shard/4"
cmake --build build-tsan --target vif --parallel 4
echo "::endgroup::"
echo "Running TSan shard $shard/4"
LC_ALL=en_US.UTF-8 ctest --test-dir build-tsan --no-tests=error -V "$@"
