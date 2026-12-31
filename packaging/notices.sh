#!/bin/sh
# These are notices for the bundled dependencies only.
set -eu
build=$1
stage=$2
target=$3
fetch() {
    curl -fsSL --retry 2 --max-time 60 "$2" -o "$stage/notice"
    if [ "$target" = macos-arm64 ]; then
        actual=$(shasum -a 256 "$stage/notice" | cut -d' ' -f1)
    else
        actual=$(sha256sum "$stage/notice" | cut -d' ' -f1)
    fi
    [ "$actual" = "$1" ] || { echo "Notice checksum mismatch for $2" >&2; exit 1; }
}
notice() {
    printf '\n--- %s ---\n\n' "$1"
    shift
    cat "$@"
    printf '\n'
}

notice Lexbor "$build/_deps/lexbor-src/LICENSE" "$build/_deps/lexbor-src/NOTICE"
notice YAJL "$build/_deps/yajl-src/COPYING"
fetch 46a65cffd1ea955132d95a8dd921640714a8d6b537d2e4e482d31145ae95b603 \
    https://raw.githubusercontent.com/nlohmann/json/v3.12.0/LICENSE.MIT
notice nlohmann/json "$stage/notice"
if [ "$target" = macos-arm64 ]; then
    notice PCRE2 "$(pkg-config --variable=prefix libpcre2-8)/LICENCE.md"
    if grep -q '^VIF_ZSTD_ARCHIVE:FILEPATH=/' "$build/CMakeCache.txt"; then
        notice Zstandard "$(pkg-config --variable=prefix libzstd)/LICENSE"
    fi
    exit
fi

notice libcurl /usr/local/share/curl-COPYING
if grep -q '^VIF_ZSTD_ARCHIVE:FILEPATH=/' "$build/CMakeCache.txt"; then
    fetch 7055266497633c9025b777c78eb7235af13922117480ed5c674677adc381c9d8 \
        https://raw.githubusercontent.com/facebook/zstd/v1.6.0/LICENSE
    notice Zstandard "$stage/notice"
fi
fetch 6b94f3abc1aabd0c72a7c7d92a77f79dda7c8a0cb3df839a97890b4116a2de2a \
    https://raw.githubusercontent.com/nghttp2/nghttp2/v1.69.0/COPYING
notice nghttp2 "$stage/notice"
fetch 9cf7ac6976099a1d856826d3ef1b093bd6b84489dc6100628ac79e740cf9885a \
    https://raw.githubusercontent.com/PCRE2Project/pcre2/pcre2-10.46/LICENCE.md
notice PCRE2 "$stage/notice"
fetch 7d5450cb2d142651b8afa315b5f238efc805dad827d91ba367d8516bc9d49e7a \
    https://raw.githubusercontent.com/openssl/openssl/openssl-3.5.10/LICENSE.txt
notice OpenSSL "$stage/notice"
fetch e32ff4e00d9d94930537635291da39e7e612703334bf6fde8c7f1686fe8a45a2 \
    https://raw.githubusercontent.com/madler/zlib/v1.4/LICENSE
notice zlib "$stage/notice"
fetch a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4 \
    https://musl.libc.org/releases/musl-1.2.5.tar.gz
tar -xOzf "$stage/notice" musl-1.2.5/COPYRIGHT > "$stage/musl"
notice musl "$stage/musl"
fetch 9d6b43ce4d8de0c878bf16b54d8e7a10d9bd42b75178153e3af6a815bdc90f74 \
    https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-14.2.0/COPYING.RUNTIME
notice 'GCC runtime exception' "$stage/notice"
fetch 8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903 \
    https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-14.2.0/COPYING3
notice 'GCC runtime terms' "$stage/notice"
