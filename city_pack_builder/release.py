from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
from typing import Any

from city_pack_builder.benchmark import (
    DEFAULT_MIN_BENCHMARK_ACCURACY,
    BenchmarkReport,
    evaluate_photo_benchmark,
    load_photo_benchmark,
)
from city_pack_builder.builder import (
    DEFAULT_AZIMUTH_BINS,
    build_city_pack_from_dict,
    build_city_pack_from_real_data,
)
from city_pack_builder.format import DEFAULT_SAMPLE_HEIGHT_CM, decode_city_pack
from city_pack_builder.lisbon import (
    CONCELHO_DE_LISBOA_BBOX,
    BoundaryFilterStats,
    filter_fixture_to_concelho_de_lisboa,
)

# Target asset size budgets for Concelho de Lisboa (~100 km^2)
LISBON_PACK_MAX_BYTES = 6 * 1024 * 1024
BASEMAP_PMTILES_MAX_BYTES = 15 * 1024 * 1024

PMTILES_V3_MAGIC = b"PMTiles\x03"
MANIFEST_SCHEMA_VERSION = 1

DEFAULT_FALLBACK_BUILDINGS_URL = "/fixtures/lisbon-baixa-buildings.geojson"
DGT_ATTRIBUTION = "Direção-Geral do Território (CC BY 4.0)"
OSM_ATTRIBUTION = "© OpenStreetMap contributors"
PROTOMAPS_ATTRIBUTION = "Protomaps · © OpenStreetMap contributors"


@dataclass(frozen=True)
class ReleaseBuildResult:
    pack_path: Path
    pack_bytes: int
    basemap_path: Path | None
    basemap_bytes: int | None
    manifest_path: Path
    headers_path: Path
    manifest: dict[str, Any]
    filter_stats: BoundaryFilterStats | None
    benchmark_report: BenchmarkReport | None


def check_asset_size_budget(
    size_bytes: int,
    *,
    max_bytes: int,
    label: str,
    min_bytes: int = 0,
) -> None:
    """Validate that a compiled City Pack or basemap stays within its target byte budget."""
    if size_bytes <= 0:
        raise ValueError(f"{label} is empty ({size_bytes} bytes)")
    if size_bytes > max_bytes:
        raise ValueError(
            f"{label} size ({size_bytes} bytes) exceeds budget ({max_bytes} bytes)"
        )
    if min_bytes > 0 and size_bytes < min_bytes:
        raise ValueError(
            f"{label} size ({size_bytes} bytes) is below minimum target ({min_bytes} bytes)"
        )


def build_pmtiles_extract_command(
    *,
    source: str,
    output_path: Path,
    max_zoom: int = 15,
    bbox: tuple[float, float, float, float] = CONCELHO_DE_LISBOA_BBOX,
) -> list[str]:
    """Build the repeatable Protomaps CLI command to extract the Concelho de Lisboa PMTiles basemap."""
    min_lon, min_lat, max_lon, max_lat = bbox
    return [
        "pmtiles",
        "extract",
        source,
        str(output_path),
        f"--bbox={min_lon},{min_lat},{max_lon},{max_lat}",
        f"--maxzoom={max_zoom}",
    ]


def render_cloudflare_pages_headers() -> str:
    """Render Cloudflare Pages static `_headers` for immutable versioned packs and basemaps."""
    return (
        "# Cloudflare Pages static headers for Sun Walk\n"
        "/*\n"
        "  X-Content-Type-Options: nosniff\n"
        "  Referrer-Policy: no-referrer\n"
        "\n"
        "/assets/packs/*\n"
        "  Cache-Control: public, max-age=31536000, immutable\n"
        "  Content-Type: application/octet-stream\n"
        "\n"
        "/assets/basemaps/*\n"
        "  Cache-Control: public, max-age=31536000, immutable\n"
        "  Content-Type: application/octet-stream\n"
        "  Accept-Ranges: bytes\n"
        "\n"
        "/city-pack-manifest.json\n"
        "  Cache-Control: public, max-age=300, must-revalidate\n"
        "  Content-Type: application/json; charset=utf-8\n"
    )


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_lisbon_release(
    *,
    input_path: Path | None = None,
    osm_pbf_path: Path | None = None,
    dgt_laz_dir: Path | None = None,
    dgt_mdt_dir: Path | None = None,
    dgt_mds_dir: Path | None = None,
    cell_size_m: float = 2.0,
    azimuth_bins: int = DEFAULT_AZIMUTH_BINS,
    sample_height_cm: int = DEFAULT_SAMPLE_HEIGHT_CM,
    max_ray_dist_m: float | None = 500.0,
    release_dir: Path,
    version: str,
    city: str = "lisbon",
    municipality: str = "Concelho de Lisboa",
    clip_to_lisbon: bool = True,
    basemap_pmtiles_path: Path | None = None,
    basemap_pmtiles_source: str | None = None,
    benchmark_path: Path | None = None,
    min_benchmark_accuracy: float = DEFAULT_MIN_BENCHMARK_ACCURACY,
    max_pack_bytes: int = LISBON_PACK_MAX_BYTES,
    max_basemap_bytes: int = BASEMAP_PMTILES_MAX_BYTES,
    fallback_buildings_url: str = DEFAULT_FALLBACK_BUILDINGS_URL,
) -> ReleaseBuildResult:
    """Build versioned immutable Lisbon City Pack, basemap asset, manifest, and Cloudflare Pages _headers."""
    if input_path is not None and osm_pbf_path is not None:
        raise ValueError("Specify either input_path or osm_pbf_path, not both")
    if input_path is None and osm_pbf_path is None:
        raise ValueError("Must specify either input_path or osm_pbf_path")

    filter_stats: BoundaryFilterStats | None = None
    if input_path is not None:
        fixture = json.loads(input_path.read_text(encoding="utf-8"))
        if clip_to_lisbon:
            fixture, filter_stats = filter_fixture_to_concelho_de_lisboa(fixture)
        pack_payload = build_city_pack_from_dict(fixture)
    else:
        assert osm_pbf_path is not None
        pack_payload = build_city_pack_from_real_data(
            osm_pbf_path=osm_pbf_path,
            dgt_laz_dir=dgt_laz_dir,
            dgt_mdt_dir=dgt_mdt_dir,
            dgt_mds_dir=dgt_mds_dir,
            clip_to_lisbon=clip_to_lisbon,
            cell_size_m=cell_size_m,
            azimuth_bins=azimuth_bins,
            sample_height_cm=sample_height_cm,
            max_ray_dist_m=max_ray_dist_m,
        )
    check_asset_size_budget(
        len(pack_payload),
        max_bytes=max_pack_bytes,
        label=f"{municipality} City Pack",
    )
    decoded_pack = decode_city_pack(pack_payload)

    benchmark_report: BenchmarkReport | None = None
    if benchmark_path is not None:
        observations = load_photo_benchmark(benchmark_path)
        benchmark_report = evaluate_photo_benchmark(
            decoded_pack,
            observations,
            min_accuracy=min_benchmark_accuracy,
        )
        if not benchmark_report.passed:
            raise ValueError(
                f"Photo benchmark failed: {benchmark_report.correct}/{benchmark_report.total} "
                f"({benchmark_report.accuracy:.1%} < {benchmark_report.min_accuracy:.1%})"
            )

    pack_sha256 = _sha256_hex(pack_payload)
    pack_filename = f"{city}-{version}-{pack_sha256[:8]}.swpk"
    pack_rel_url = f"/assets/packs/{pack_filename}"
    pack_out_path = release_dir / "assets" / "packs" / pack_filename
    pack_out_path.parent.mkdir(parents=True, exist_ok=True)
    pack_out_path.write_bytes(pack_payload)

    basemap_out_path: Path | None = None
    basemap_url: str | None = None
    basemap_sha256: str | None = None
    basemap_bytes: int | None = None

    if basemap_pmtiles_path is not None or basemap_pmtiles_source is not None:
        if basemap_pmtiles_path is not None:
            basemap_payload = basemap_pmtiles_path.read_bytes()
        else:
            assert basemap_pmtiles_source is not None
            with tempfile.TemporaryDirectory() as tmpdir:
                extracted = Path(tmpdir) / f"{city}-muted.pmtiles"
                cmd = build_pmtiles_extract_command(
                    source=basemap_pmtiles_source,
                    output_path=extracted,
                )
                subprocess.run(cmd, check=True)
                basemap_payload = extracted.read_bytes()
        if not basemap_payload.startswith(PMTILES_V3_MAGIC):
            raise ValueError(
                "Basemap file is not a valid PMTiles v3 archive"
            )
        check_asset_size_budget(
            len(basemap_payload),
            max_bytes=max_basemap_bytes,
            label=f"{municipality} muted PMTiles basemap",
        )
        basemap_sha256 = _sha256_hex(basemap_payload)
        basemap_bytes = len(basemap_payload)
        basemap_filename = f"{city}-muted-{version}-{basemap_sha256[:8]}.pmtiles"
        basemap_url = f"/assets/basemaps/{basemap_filename}"
        basemap_out_path = release_dir / "assets" / "basemaps" / basemap_filename
        basemap_out_path.parent.mkdir(parents=True, exist_ok=True)
        basemap_out_path.write_bytes(basemap_payload)

    manifest: dict[str, Any] = {
        "schemaVersion": MANIFEST_SCHEMA_VERSION,
        "city": city,
        "municipality": municipality,
        "version": version,
        "attribution": {
            "lidar": DGT_ATTRIBUTION,
            "osm": OSM_ATTRIBUTION,
            "basemap": PROTOMAPS_ATTRIBUTION,
        },
        "pack": {
            "url": pack_rel_url,
            "sha256": pack_sha256,
            "bytes": len(pack_payload),
            "formatVersion": decoded_pack.version,
            "nodeCount": len(decoded_pack.nodes),
            "segmentCount": len(decoded_pack.segments),
            "placeCount": len(decoded_pack.places),
            "budgetMaxBytes": max_pack_bytes,
        },
        "basemap": {
            "pmtilesUrl": basemap_url,
            "sha256": basemap_sha256,
            "bytes": basemap_bytes,
            "budgetMaxBytes": max_basemap_bytes,
            "fallbackBuildingsUrl": fallback_buildings_url,
        },
    }

    if benchmark_report is not None:
        manifest["benchmark"] = {
            "total": benchmark_report.total,
            "correct": benchmark_report.correct,
            "accuracy": round(benchmark_report.accuracy, 4),
            "minAccuracy": benchmark_report.min_accuracy,
            "passed": benchmark_report.passed,
        }

    manifest_path = release_dir / "city-pack-manifest.json"
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    headers_path = release_dir / "_headers"
    headers_path.write_text(render_cloudflare_pages_headers(), encoding="utf-8")

    return ReleaseBuildResult(
        pack_path=pack_out_path,
        pack_bytes=len(pack_payload),
        basemap_path=basemap_out_path,
        basemap_bytes=basemap_bytes,
        manifest_path=manifest_path,
        headers_path=headers_path,
        manifest=manifest,
        filter_stats=filter_stats,
        benchmark_report=benchmark_report,
    )
