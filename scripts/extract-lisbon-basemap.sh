#!/usr/bin/env bash
set -euo pipefail

# Extract a muted Protomaps PMTiles v3 basemap clipped to Concelho de Lisboa.
# Usage:
#   ./scripts/extract-lisbon-basemap.sh <source-pmtiles-url-or-file> [output-path] [max-zoom]
#
# Example:
#   ./scripts/extract-lisbon-basemap.sh https://build.protomaps.com/20250320.pmtiles data/cache/lisbon-muted.pmtiles 15

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <source-pmtiles-url-or-file> [output-path] [max-zoom]" >&2
  exit 1
fi

SOURCE="$1"
OUTPUT="${2:-data/cache/lisbon-muted.pmtiles}"
MAX_ZOOM="${3:-15}"
LISBON_BBOX="-9.235,38.690,-9.085,38.800"

if ! command -v pmtiles >/dev/null 2>&1; then
  echo "Error: pmtiles CLI not found on PATH. Install from https://github.com/protomaps/go-pmtiles/releases" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUTPUT")"

echo "Extracting Concelho de Lisboa basemap (bbox=${LISBON_BBOX}, maxzoom=${MAX_ZOOM})..."
pmtiles extract "$SOURCE" "$OUTPUT" --bbox="$LISBON_BBOX" --maxzoom="$MAX_ZOOM"
echo "Wrote $OUTPUT ($(wc -c < "$OUTPUT" | tr -d ' ') bytes)"
