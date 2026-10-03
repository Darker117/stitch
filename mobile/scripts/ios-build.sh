#!/usr/bin/env bash
# Builds the iPhone app as an unsigned .ipa for Sideloadly (which signs it with the user's Apple ID while installing).
# Runs on a Mac with Xcode (Codemagic: codemagic.yaml at the repo root). Expects `npm run build` + `npx cap sync ios`
# to have run in mobile/. Output: mobile/ios/App/build/Stitch-iOS-<version>.ipa and build/xcodebuild.log.
#   bash mobile/scripts/ios-build.sh [build-number]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mobile="$(cd "$here/.." && pwd)"
app="$mobile/ios/App"
version="$(node -p "require('$mobile/../package.json').version")"
build="${1:-${BUILD_NUMBER:-1}}"
out="$app/build"
rm -rf "$out/ipa" "$out/App.xcarchive" "$out"/*.ipa
mkdir -p "$out"

echo "[ios] Stitch $version ($build)"
cd "$app"
set +e
xcodebuild \
  -project App.xcodeproj \
  -scheme App \
  -configuration Release \
  -sdk iphoneos \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$out/dd" \
  -archivePath "$out/App.xcarchive" \
  -skipPackagePluginValidation \
  -skipMacroValidation \
  archive \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  MARKETING_VERSION="$version" \
  CURRENT_PROJECT_VERSION="$build" \
  > "$out/xcodebuild.log" 2>&1
status=$?
set -e
if [ $status -ne 0 ]; then
  echo "[ios] xcodebuild failed ($status). Errors:"
  grep -E "error:|fatal error|Undefined symbol|ld: |\*\* ARCHIVE FAILED" "$out/xcodebuild.log" | sort -u | head -80
  tail -40 "$out/xcodebuild.log"
  exit $status
fi
grep -E "warning:.*Stitch/" "$out/xcodebuild.log" | sort -u | head -40 || true

mkdir -p "$out/ipa/Payload"
cp -R "$out/App.xcarchive/Products/Applications/App.app" "$out/ipa/Payload/Stitch.app"
(cd "$out/ipa" && zip -qry "../Stitch-iOS-$version.ipa" Payload)
ls -la "$out"/*.ipa
echo "[ios] done"
