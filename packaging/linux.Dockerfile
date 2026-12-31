FROM alpine:3.22
# Monitor tests use absolute paths on macOS and Ubuntu.
RUN apk add --no-cache build-base cmake ninja pkgconf ca-certificates curl xz file \
    coreutils findutils gawk grep sed ripgrep tar git python3 zsh \
    nodejs pcre2-dev pcre2-static openssl openssl-dev openssl-libs-static zlib-dev zlib-static \
    zstd-dev zstd-static nghttp2-dev nghttp2-static && \
    ln -sf /bin/grep /usr/bin/grep && ln -sf /bin/sed /usr/bin/sed

# Stock libcurl, limited to HTTP(S). No custom TLS implementation or patches.
# Avoid picking up optional libraries from the host's libcurl.pc.
WORKDIR /tmp
RUN curl -fsSLo curl.tar.xz https://curl.se/download/curl-8.24.0.tar.xz && \
    echo "fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174  curl.tar.xz" | sha256sum -c - && \
    tar -xf curl.tar.xz && \
    cmake -S curl-8.24.0 -B curl-build -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_CURL_EXE=OFF -DBUILD_TESTING=OFF -DBUILD_SHARED_LIBS=OFF \
      -DBUILD_STATIC_LIBS=ON -DBUILD_LIBCURL_DOCS=OFF -DBUILD_MISC_DOCS=OFF \
      -DHTTP_ONLY=ON -DCURL_USE_OPENSSL=ON -DCURL_USE_LIBPSL=OFF -DCURL_ZLIB=ON -DCURL_ZSTD=OFF -DUSE_NGHTTP2=ON \
      -DCURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt -DCURL_CA_PATH=/etc/ssl/certs && \
    cmake --build curl-build --parallel 5 && cmake --install curl-build && \
    cp curl-8.24.0/COPYING /usr/local/share/curl-COPYING && \
    pkg-config --static --libs libcurl | grep -- '-lnghttp2'
WORKDIR /src
