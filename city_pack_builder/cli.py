from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

from city_pack_builder.benchmark import DEFAULT_MIN_BENCHMARK_ACCURACY
from city_pack_builder.builder import build_city_pack_file
from city_pack_builder.release import (
    BASEMAP_PMTILES_MAX_BYTES,
    LISBON_PACK_MAX_BYTES,
    build_lisbon_release,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="city_pack_builder",
        description=(
            "Compile synthetic or city elevation, street-graph, and place "
            "fixtures into a versioned SWPK binary City Pack or full release bundle."
        ),
    )
    parser.add_argument(
        "-i",
        "--input",
        required=True,
        type=Path,
        help="Path to input JSON fixture file.",
    )
    output_group = parser.add_mutually_exclusive_group(required=True)
    output_group.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Path to output .swpk binary City Pack file.",
    )
    output_group.add_argument(
        "--release-dir",
        type=Path,
        help=(
            "Output directory for a versioned static release bundle "
            "(packs/*.swpk, basemaps/*.pmtiles, city-pack-manifest.json, _headers)."
        ),
    )
    parser.add_argument(
        "--version",
        default="1.0.0",
        help="Release version tag embedded in versioned asset filenames and manifest.",
    )
    parser.add_argument(
        "--city",
        default="lisbon",
        help="City slug for versioned filenames (default: lisbon).",
    )
    parser.add_argument(
        "--clip-lisbon",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Filter input nodes, segments, and places to Concelho de Lisboa (default: enabled in release mode).",
    )
    parser.add_argument(
        "--basemap-pmtiles",
        type=Path,
        default=None,
        help="Optional pre-extracted muted Protomaps PMTiles v3 basemap to validate and version.",
    )
    parser.add_argument(
        "--basemap-pmtiles-source",
        default=None,
        help="Optional Protomaps PMTiles source archive/URL to extract for Concelho de Lisboa via pmtiles CLI.",
    )
    parser.add_argument(
        "--benchmark",
        type=Path,
        default=None,
        help="Optional timestamped geotagged street photo benchmark JSON to verify before publishing.",
    )
    parser.add_argument(
        "--min-benchmark-accuracy",
        type=float,
        default=DEFAULT_MIN_BENCHMARK_ACCURACY,
        help=f"Minimum photo benchmark accuracy required (default: {DEFAULT_MIN_BENCHMARK_ACCURACY}).",
    )
    parser.add_argument(
        "--max-pack-bytes",
        type=int,
        default=LISBON_PACK_MAX_BYTES,
        help=f"Maximum allowed City Pack size in bytes (default: {LISBON_PACK_MAX_BYTES}).",
    )
    parser.add_argument(
        "--max-basemap-bytes",
        type=int,
        default=BASEMAP_PMTILES_MAX_BYTES,
        help=f"Maximum allowed PMTiles basemap size in bytes (default: {BASEMAP_PMTILES_MAX_BYTES}).",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.release_dir is not None:
        result = build_lisbon_release(
            input_path=args.input,
            release_dir=args.release_dir,
            version=args.version,
            city=args.city,
            clip_to_lisbon=args.clip_lisbon,
            basemap_pmtiles_path=args.basemap_pmtiles,
            basemap_pmtiles_source=args.basemap_pmtiles_source,
            benchmark_path=args.benchmark,
            min_benchmark_accuracy=args.min_benchmark_accuracy,
            max_pack_bytes=args.max_pack_bytes,
            max_basemap_bytes=args.max_basemap_bytes,
        )
        print(
            f"Built {result.pack_path} ({result.pack_bytes} bytes) "
            f"and manifest {result.manifest_path}"
        )
        return 0

    payload = build_city_pack_file(args.input, args.output)
    print(f"Wrote {len(payload)} bytes to {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
