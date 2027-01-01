#!/usr/bin/env bash
# Build a standalone macOS .app bundle for isochat.
#
# Usage:
#   bash scripts/build.sh              # build for the host architecture
#   ARCH=arm64 bash scripts/build.sh   # build for Apple Silicon
#   ARCH=x64 bash scripts/build.sh     # build for Intel
#   ZIP=1 bash scripts/build.sh        # also create dist/isochat-<platform>-<arch>.zip
#   ELECTRON_ZIP_DIR=/path/to/zips bash scripts/build.sh   # offline Electron zip cache
#
# The resulting bundle is unsigned; sign it with your Developer ID certificate
# before distributing it.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

APP_NAME="isochat"
BUNDLE_ID="com.octopilot.isochat"
OUT_DIR="dist"
HOST_ARCH="$(uname -m)"
REQUESTED_ARCH="${ARCH:-$HOST_ARCH}"

case "$REQUESTED_ARCH" in
  arm64|aarch64) TARGET_ARCH="arm64" ;;
  x86_64|amd64) TARGET_ARCH="x64" ;;
  *)
    echo "Unsupported architecture: $REQUESTED_ARCH (use arm64 or x64)" >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required (Node 22.13+ or 24+ for the PDF reader)." >&2
  exit 1
fi

if [ ! -x node_modules/.bin/electron-packager ] \
  || [ ! -d node_modules/pdfjs-dist ] \
  || [ ! -f node_modules/electron/dist/version ]; then
  echo "Installing dependencies with npm ci..."
  npm ci --no-audit --no-fund
fi

PACKAGER_ARGS=(
  . "$APP_NAME"
  --platform=darwin
  --arch="$TARGET_ARCH"
  --out="$OUT_DIR"
  --overwrite
  --icon="assets/icon.icns"
  --app-bundle-id="$BUNDLE_ID"
  --app-category-type="public.app-category.productivity"
  --ignore='^/(dist|scripts|tests|ios|local|\.github|\.opencode|\.git|AGENTS\.md|BUILD\.md|README\.md|screen\.png|build\.sh|\.DS_Store)($|/)'
)

if [ -n "${ELECTRON_ZIP_DIR:-}" ]; then
  PACKAGER_ARGS+=(--electron-zip-dir="$ELECTRON_ZIP_DIR")
fi

echo "Regenerating THIRD-PARTY-NOTICES.md..."
node scripts/third-party-notices.js

echo "Building $APP_NAME for macOS ($TARGET_ARCH)..."
./node_modules/.bin/electron-packager "${PACKAGER_ARGS[@]}" "$@"

APP_PATH="$OUT_DIR/$APP_NAME-darwin-$TARGET_ARCH/$APP_NAME.app"
if [ ! -d "$APP_PATH" ]; then
  echo "Build finished, but $APP_PATH was not found." >&2
  exit 1
fi

echo "Built: $ROOT/$APP_PATH"

if [ "${ZIP:-0}" = "1" ]; then
  ZIP_PATH="$OUT_DIR/$APP_NAME-darwin-$TARGET_ARCH.zip"
  rm -f "$ZIP_PATH"
  echo "Creating $ZIP_PATH..."
  ditto -c -k --keepParent "$APP_PATH" "$ZIP_PATH"
  echo "Archive: $ROOT/$ZIP_PATH"
fi

echo
echo "Next: sign the bundle with scripts/sign-app.sh (Developer ID + hardening + JIT entitlements)."
echo "  bash scripts/sign-app.sh --identity \"Developer ID Application: ...\" \\"
echo "    --apple-id you@example.com --team-id TEAMID --password APP_SPECIFIC_PASSWORD"
