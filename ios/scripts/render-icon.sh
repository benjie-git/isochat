#!/usr/bin/env bash
# Render the full-bleed square iOS app icon from ios/AppIcon-square.svg.
# iOS applies its own rounded-corner mask, so the PNG must be an opaque square.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${HERE}/.." && pwd)"
SVG="${IOS_DIR}/AppIcon-square.svg"
OUT="${IOS_DIR}/isochat/Assets.xcassets/AppIcon.appiconset/AppIcon.png"

if command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 1024 -h 1024 "${SVG}" -o "${OUT}"
elif command -v magick >/dev/null 2>&1; then
  magick -background none "${SVG}" -resize 1024x1024! "${OUT}"
else
  echo "rsvg-convert or ImageMagick (magick) is required." >&2
  exit 1
fi

if command -v magick >/dev/null 2>&1; then
  # Strip alpha so iOS never composites transparent margins as a border.
  magick "${OUT}" -background '#ff5a2f' -alpha remove -alpha off -strip "${OUT}"
fi

echo "Rendered ${OUT}"
