#!/usr/bin/env bash
# Boot an iOS Simulator (if needed), install the freshly built app, and launch it.
#
# Usage:
#   bash ios/scripts/run-sim.sh
#   DEVICE='iPhone 17 Pro' bash ios/scripts/run-sim.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${HERE}/.." && pwd)"
REPO_DIR="$(cd "${IOS_DIR}/.." && pwd)"

cd "${REPO_DIR}"
bash ios/scripts/build.sh

APP="${IOS_DIR}/build/Build/Products/Debug-iphonesimulator/isochat.app"
if [ ! -d "${APP}" ]; then
  echo "Built app not found at ${APP}" >&2
  exit 1
fi

UDID="$(xcrun simctl list devices booted | sed -n 's/.*(\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -n 1)"
if [ -z "${UDID}" ]; then
  if [ -n "${DEVICE:-}" ]; then
    UDID="$(xcrun simctl list devices available | grep -F "${DEVICE} (" | sed -n 's/.*(\([0-9A-F-]\{36\}\)).*/\1/p' | head -n 1)"
  else
    UDID="$(xcrun simctl list devices available | grep -E 'iPhone .*\(' | sed -n 's/.*(\([0-9A-F-]\{36\}\)).*/\1/p' | head -n 1)"
  fi
fi
if [ -z "${UDID}" ]; then
  echo "No available iPhone simulator found. Open Xcode › Window › Devices and Simulators." >&2
  exit 1
fi

xcrun simctl boot "${UDID}" >/dev/null 2>&1 || true
open -a Simulator || true
xcrun simctl bootstatus "${UDID}" -b
xcrun simctl install "${UDID}" "${APP}"
xcrun simctl launch "${UDID}" com.octopilot.isochat
echo "Launched com.octopilot.isochat on simulator ${UDID}."
