#!/usr/bin/env bash
# Build isochat for the iOS Simulator (or a connected device with DESTINATION).
#
# Usage:
#   bash ios/scripts/build.sh                 # generic iOS Simulator build
#   DESTINATION='platform=iOS Simulator,name=iPhone 16' bash ios/scripts/build.sh
#   CONFIGURATION=Release bash ios/scripts/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${HERE}/.." && pwd)"
REPO_DIR="$(cd "${IOS_DIR}/.." && pwd)"

cd "${REPO_DIR}"
node ios/scripts/sync-web.mjs

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "xcodegen is required (brew install xcodegen)" >&2
  exit 1
fi

cd "${IOS_DIR}"
xcodegen generate --spec project.yml --quiet

DERIVED="${IOS_DIR}/build"
DESTINATION="${DESTINATION:-generic/platform=iOS Simulator}"
CONFIGURATION="${CONFIGURATION:-Debug}"

xcodebuild \
  -project isochat.xcodeproj \
  -scheme isochat \
  -configuration "${CONFIGURATION}" \
  -destination "${DESTINATION}" \
  -derivedDataPath "${DERIVED}" \
  CODE_SIGNING_ALLOWED=NO \
  build

echo "Built isochat for iOS (${CONFIGURATION}, ${DESTINATION})."
