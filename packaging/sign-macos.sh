#!/bin/sh
# Sign only the two final executables. Submit a ZIP to Apple and ship the
# same signed bytes in the tarball. Plain command-line tools cannot be stapled.
set -eu
if [ -z "${APPLE_CERTIFICATE_P12_BASE64:-}" ] || [ -z "${APPLE_CERTIFICATE_PASSWORD:-}" ] ||
   [ -z "${APPLE_API_KEY_BASE64:-}" ] || [ -z "${APPLE_API_KEY_ID:-}" ] || [ -z "${APPLE_API_ISSUER:-}" ]; then
  echo 'Apple credentials incomplete or absent. Keeping ad-hoc signatures.'
  exit 0
fi
test "$(uname -s)" = Darwin
version=$(sh packaging/version.sh)
test "$PACKAGE" = "vif-$version-macos-arm64"
umask 077
cd dist
shasum -a 256 -c "$PACKAGE.tar.gz.sha256"
tmp=$(mktemp -d "$PWD/.sign.XXXXXXXX")
chain="$tmp/signing.keychain-db"
cleanup() {
  security delete-keychain "$chain" >/dev/null 2>&1 || true
  python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1])' "$tmp"
}
trap cleanup EXIT
printf '%s' "$APPLE_CERTIFICATE_P12_BASE64" | base64 -D > "$tmp/identity.p12"
printf '%s' "$APPLE_API_KEY_BASE64" | base64 -D > "$tmp/key.p8"
unset APPLE_CERTIFICATE_P12_BASE64 APPLE_API_KEY_BASE64
password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$chain"
security set-keychain-settings -lut 1800 "$chain"
security unlock-keychain -p "$password" "$chain"
security import "$tmp/identity.p12" -k "$chain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
unset APPLE_CERTIFICATE_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$chain" >/dev/null
identity=$(security find-identity -v -p codesigning "$chain" | awk '/"Developer ID Application: / {print $2}')
test "${#identity}" -eq 40 && printf '%s\n' "$identity" | grep -Eq '^[0-9A-Fa-f]{40}$' || { echo 'Expected one Developer ID Application certificate' >&2; exit 1; }
tar -xzf "$PACKAGE.tar.gz" -C "$tmp"
for binary in vif vifd; do
  path="$tmp/$PACKAGE/$binary"
  test -f "$path" && test ! -L "$path" || exit 1
  codesign --force --options runtime --timestamp --keychain "$chain" --sign "$identity" "$path"
  codesign --verify --strict "$path"
done
ditto -c -k --keepParent "$tmp/$PACKAGE" "$tmp/notary.zip"
xcrun notarytool submit "$tmp/notary.zip" --key "$tmp/key.p8" --key-id "$APPLE_API_KEY_ID" \
  --issuer "$APPLE_API_ISSUER" --wait --timeout 15m --output-format json > "$tmp/notary.json"
test "$(plutil -extract status raw -o - "$tmp/notary.json")" = Accepted
COPYFILE_DISABLE=1 tar -czf "$tmp/signed.tar.gz" -C "$tmp" "$PACKAGE"
mv "$tmp/signed.tar.gz" "$PACKAGE.tar.gz"
shasum -a 256 "$PACKAGE.tar.gz" > "$PACKAGE.tar.gz.sha256"
echo 'Developer ID signatures verified and notarization accepted.'
