from __future__ import annotations

import argparse
from pathlib import Path
from typing import Sequence

from city_pack_builder.benchmark import DEFAULT_MIN_BENCHMARK_ACCURACY
from city_pack_builder.builder import (
    DEFAULT_AZIMUTH_BINS,
    build_city_pack_file,
    build_city_pack_file_from_real_data,
)
from city_pack_builder.format import DEFAULT_SAMPLE_HEIGHT_CM
from city_pack_builder.release import (
    BASEMAP_PMTILES_MAX_BYTES,
    LISBON_PACK_MAX_BYTES,
    build_lisbon_release,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="city_pack_builder",
        description=(
            "Compile synthetic fixtures or real OSM + DGT LiDAR data into a "
            "versioned SWPK binary City Pack or full release bundle."
        ),
    )
    input_group = parser.add_mutually_exclusive_group(required=True)
    input_group.add_argument(
        "-i",
        "--input",
        type=Path,
        help="Path to input JSON fixture file.",
    )
    input_group.add_argument(
        "--osm-pbf",
        type=Path,
        help="Path to OpenStreetMap .osm.pbf extract (e.g. portugal-latest.osm.pbf).",
    )
    parser.add_argument(
        "--dgt-laz-dir",
        type=Path,
        default=None,
        help="Directory of classified DGT EPSG:3763 .laz/.las point clouds (keeps classes 2 & 6).",
    )
    parser.add_argument(
        "--dgt-mdt-dir",
        type=Path,
        default=None,
        help="Directory of DGT EPSG:3763 MDT (terrain) GeoTIFF tiles (pair with --dgt-mds-dir).",
    )
    parser.add_argument(
        "--dgt-mds-dir",
        type=Path,
        default=None,
        help="Directory of DGT EPSG:3763 MDS (surface) GeoTIFF tiles (pair with --dgt-mdt-dir).",
    )
    parser.add_argument(
        "--cell-size-m",
        type=float,
        default=2.0,
        help="Target raster resolution in meters for real LiDAR ingestion (default: 2.0).",
    )
    parser.add_argument(
        "--max-ray-dist-m",
        type=float,
        default=500.0,
        help="Maximum horizon raycast distance in meters for real LiDAR ingestion (default: 500.0).",
    )
    parser.add_argument(
        "--azimuth-bins",
        type=int,
        default=DEFAULT_AZIMUTH_BINS,
        help=f"Number of compass azimuth bins for horizon profiles (default: {DEFAULT_AZIMUTH_BINS}).",
    )
    parser.add_argument(
        "--sample-height-cm",
        type=int,
        default=DEFAULT_SAMPLE_HEIGHT_CM,
        help=f"Observer face height above terrain in centimeters (default: {DEFAULT_SAMPLE_HEIGHT_CM}).",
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
        help="Filter input nodes, segments, and places to Concelho de Lisboa (default: enabled).",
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


def _validate_real_data_args(parser: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    has_laz = args.dgt_laz_dir is not None
    has_mdt = args.dgt_mdt_dir is not None
    has_mds = args.dgt_mds_dir is not None
    if args.osm_pbf is None:
        if has_laz or has_mdt or has_mds:
            parser.error(
                "--dgt-* options require --osm-pbf and cannot be used with --input"
            )
        return
    if has_laz and (has_mdt or has_mds):
        parser.error("Cannot combine --dgt-laz-dir with --dgt-mdt-dir/--dgt-mds-dir")
    if not has_laz and not (has_mdt and has_mds):
        parser.error(
            "--osm-pbf requires either --dgt-laz-dir or both --dgt-mdt-dir and --dgt-mds-dir"
        )


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    _validate_real_data_args(parser, args)

    if args.release_dir is not None:
        result = build_lisbon_release(
            input_path=args.input,
            osm_pbf_path=args.osm_pbf,
            dgt_laz_dir=args.dgt_laz_dir,
            dgt_mdt_dir=args.dgt_mdt_dir,
            dgt_mds_dir=args.dgt_mds_dir,
            cell_size_m=args.cell_size_m,
            azimuth_bins=args.azimuth_bins,
            sample_height_cm=args.sample_height_cm,
            max_ray_dist_m=args.max_ray_dist_m,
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

    if args.input is not None:
        payload = build_city_pack_file(args.input, args.output)
    else:
        payload = build_city_pack_file_from_real_data(
            output_path=args.output,
            osm_pbf_path=args.osm_pbf,
            dgt_laz_dir=args.dgt_laz_dir,
            dgt_mdt_dir=args.dgt_mdt_dir,
            dgt_mds_dir=args.dgt_mds_dir,
            clip_to_lisbon=args.clip_lisbon,
            cell_size_m=args.cell_size_m,
            azimuth_bins=args.azimuth_bins,
            sample_height_cm=args.sample_height_cm,
            max_ray_dist_m=args.max_ray_dist_m,
        )
    print(f"Wrote {len(payload)} bytes to {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
