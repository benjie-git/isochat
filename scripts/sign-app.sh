#!/usr/bin/env bash
set -euo pipefail

IDENTITY=""
APPLE_ID=""
TEAM_ID=""
PASSWORD=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --identity) IDENTITY="$2"; shift 2 ;;
    --apple-id) APPLE_ID="$2"; shift 2 ;;
    --team-id)  TEAM_ID="$2";  shift 2 ;;
    --password) PASSWORD="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

: "${IDENTITY:?--identity is required}"
: "${APPLE_ID:?--apple-id is required}"
: "${TEAM_ID:?--team-id is required}"
: "${PASSWORD:?--password is required}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

ENTITLEMENTS="${ENTITLEMENTS:-$SCRIPT_DIR/entitlements.mac.plist}"
if [[ ! -f "$ENTITLEMENTS" ]]; then
  echo "Entitlements file not found: $ENTITLEMENTS" >&2
  exit 1
fi

APP_PATH="${APP_PATH:-dist/isochat.app}"
if [[ ! -d "$APP_PATH" ]]; then
  shopt -s nullglob
  CANDIDATES=(dist/isochat-darwin-*/isochat.app)
  shopt -u nullglob
  if [[ ${#CANDIDATES[@]} -eq 1 ]]; then
    APP_PATH="${CANDIDATES[0]}"
  else
    echo "App bundle not found at $APP_PATH" >&2
    exit 1
  fi
fi
ZIP_PATH="$(dirname "$APP_PATH")/isochat.zip"

sign_path() {
  local path="$1"
  echo "Signing $path"
  codesign --force --sign "$IDENTITY" --options runtime --timestamp \
    --entitlements "$ENTITLEMENTS" "$path"
}

# Sign nested code inside-out: Mach-O binaries first, then the bundles that contain them.
sign_nested() {
  local dir="$1"
  local entry

  while IFS= read -r -d '' entry; do
    if [[ -L "$entry" ]]; then
      continue
    elif [[ -d "$entry" ]]; then
      sign_nested "$entry"
    elif [[ -f "$entry" ]] && file -b "$entry" | grep -q 'Mach-O'; then
      sign_path "$entry"
    fi
  done < <(find "$dir" -mindepth 1 -maxdepth 1 -print0)

  case "$dir" in
    *.framework)
      if [[ -d "$dir/Versions" ]]; then
        sign_path "$dir"
      fi
      ;;
    *.app)
      if [[ -f "$dir/Contents/Info.plist" ]]; then
        sign_path "$dir"
      fi
      ;;
  esac
}

sign_nested "$APP_PATH/Contents/Frameworks"
sign_nested "$APP_PATH/Contents/Resources"

# Sign the main app last; nested code is already signed inside-out above.
# Electron's V8 requires the JIT entitlements when hardened runtime is enabled.
echo "Signing main app bundle $APP_PATH"
codesign --force --sign "$IDENTITY" --options runtime --timestamp \
  --entitlements "$ENTITLEMENTS" "$APP_PATH"

echo "Verifying signature..."
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

# Zip it
rm -f "$ZIP_PATH"
ditto -c -k --keepParent "$APP_PATH" "$ZIP_PATH"

# Submit and capture output
SUBMIT_OUT=$(xcrun notarytool submit --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$PASSWORD" --output-format json "$ZIP_PATH")
SUB_ID=$(echo "$SUBMIT_OUT" | jq -r '.id')
echo "Notarytool submission id: $SUB_ID"

# Wait for processing to complete
xcrun notarytool wait "$SUB_ID" --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$PASSWORD"

# wait exits 0 even when the submission is Invalid; check the real status
STATUS=$(xcrun notarytool log "$SUB_ID" --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$PASSWORD" | jq -r '.status')
if [[ "$STATUS" != "Accepted" ]]; then
  echo "Notarization failed (status: $STATUS); submission log:" >&2
  xcrun notarytool log "$SUB_ID" --apple-id "$APPLE_ID" --team-id "$TEAM_ID" --password "$PASSWORD" | jq .
  exit 1
fi

# Staple ticket (retry once in case of transient CloudKit lookup errors)
if ! xcrun stapler staple -v "$APP_PATH"; then
  echo "staple failed; retrying after 30s (CloudKit lookup can be flaky)" >&2
  sleep 30
  xcrun stapler staple -v "$APP_PATH"
fi
rm -f "$ZIP_PATH"
