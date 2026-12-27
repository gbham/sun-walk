from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys

import pytest

from city_pack_builder.benchmark import (
    PhotoObservation,
    evaluate_photo_benchmark,
    load_photo_benchmark,
)
from city_pack_builder.builder import build_city_pack_from_dict
from city_pack_builder.format import decode_city_pack
from city_pack_builder.lisbon import (
    filter_fixture_to_concelho_de_lisboa,
    is_inside_concelho_de_lisboa,
)
from city_pack_builder.release import (
    BASEMAP_PMTILES_MAX_BYTES,
    LISBON_PACK_MAX_BYTES,
    PMTILES_V3_MAGIC,
    build_pmtiles_extract_command,
    check_asset_size_budget,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DISTRICT_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "synthetic_lisbon_district.json"
PHOTO_BENCHMARK_FIXTURE = REPO_ROOT / "tests" / "fixtures" / "lisbon_photo_benchmark.json"


@pytest.mark.parametrize(
    ("name", "lat", "lon"),
    [
        ("Praça do Comércio", 38.7078, -9.1366),
        ("Baixa / Rua Augusta", 38.7117, -9.1369),
        ("Alfama", 38.7116, -9.1299),
        ("Avenida da Liberdade", 38.7204, -9.1456),
        ("Belém", 38.6959, -9.2063),
        ("Parque das Nações", 38.7684, -9.0942),
        ("Lumiar", 38.7745, -9.1592),
        ("Benfica", 38.7495, -9.2010),
    ],
)
def test_concelho_de_lisboa_includes_lisbon_neighborhoods(
    name: str, lat: float, lon: float
) -> None:
    assert is_inside_concelho_de_lisboa(lat, lon), f"Expected {name} inside Lisbon"


@pytest.mark.parametrize(
    ("name", "lat", "lon"),
    [
        ("Almada (Cristo Rei)", 38.6786, -9.1714),
        ("Almada (Cacilhas)", 38.6860, -9.1476),
        ("Costa da Caparica", 38.6446, -9.2356),
        ("Seixal", 38.6416, -9.1011),
        ("Barreiro", 38.6631, -9.0724),
        ("Montijo", 38.7068, -8.9731),
        ("Oeiras (Algés west)", 38.6980, -9.2520),
        ("Loures (north)", 38.8300, -9.1680),
    ],
)
def test_concelho_de_lisboa_excludes_south_bank_and_outer_municipalities(
    name: str, lat: float, lon: float
) -> None:
    assert not is_inside_concelho_de_lisboa(lat, lon), (
        f"Expected {name} outside Concelho de Lisboa"
    )


def test_filter_fixture_drops_south_bank_nodes_segments_and_places() -> None:
    fixture = {
        "center": {"lat": 38.7117, "lon": -9.1369},
        "azimuth_bins": 72,
        "sample_height_cm": 160,
        "raster": {
            "origin_lat": 38.67,
            "origin_lon": -9.18,
            "cell_size_m": 10.0,
            "terrain_m": [[10.0] * 4 for _ in range(4)],
        },
        "nodes": [
            {"lat": 38.7078, "lon": -9.1366},  # 0: Praça do Comércio (in)
            {"lat": 38.7117, "lon": -9.1369},  # 1: Rua Augusta (in)
            {"lat": 38.6860, "lon": -9.1476},  # 2: Cacilhas / Almada (out)
            {"lat": 38.6786, "lon": -9.1714},  # 3: Cristo Rei / Almada (out)
        ],
        "segments": [
            {"start_node": 0, "end_node": 1, "has_dual_sidewalks": True},
            {"start_node": 0, "end_node": 2, "has_dual_sidewalks": False},
            {"start_node": 2, "end_node": 3, "has_dual_sidewalks": False},
        ],
        "places": [
            {
                "name": "Praça do Comércio",
                "category": "square",
                "lat": 38.7078,
                "lon": -9.1366,
            },
            {
                "name": "Terminal Fluvial de Cacilhas",
                "category": "transit",
                "lat": 38.6860,
                "lon": -9.1476,
            },
        ],
    }

    filtered, stats = filter_fixture_to_concelho_de_lisboa(fixture)

    assert len(filtered["nodes"]) == 2
    assert len(filtered["segments"]) == 1
    assert filtered["segments"][0]["start_node"] == 0
    assert filtered["segments"][0]["end_node"] == 1
    assert [p["name"] for p in filtered["places"]] == ["Praça do Comércio"]
    assert stats.dropped_nodes == 2
    assert stats.dropped_segments == 2
    assert stats.dropped_places == 1


def test_runs_20_photo_lisbon_benchmark_against_compiled_city_pack() -> None:
    fixture = json.loads(DISTRICT_FIXTURE.read_text(encoding="utf-8"))
    pack = decode_city_pack(build_city_pack_from_dict(fixture))
    observations = load_photo_benchmark(PHOTO_BENCHMARK_FIXTURE)

    assert len(observations) == 20

    report = evaluate_photo_benchmark(pack, observations, min_accuracy=0.90)

    assert report.total == 20
    assert report.passed is True
    assert report.accuracy >= 0.90, [
        (r.observation_id, r.expected_state, r.predicted_state, r.solar_azimuth_deg, r.solar_elevation_deg, r.horizon_deg)
        for r in report.results
        if not r.matched
    ]


def test_photo_benchmark_fails_when_ground_truth_disagrees_with_pack() -> None:
    fixture = json.loads(DISTRICT_FIXTURE.read_text(encoding="utf-8"))
    pack = decode_city_pack(build_city_pack_from_dict(fixture))

    # Invert the ground truth for a narrow canyon morning photo (really Shade, claimed Sunlit)
    wrong_observations = [
        PhotoObservation(
            id="bad-01",
            location_name="Baixa Narrow Canyon (morning)",
            lat=38.71145,
            lon=-9.136026,
            timestamp_utc="2025-03-20T09:30:00Z",
            sidewalk="center",
            expected_state="sunlit",
        )
    ]

    report = evaluate_photo_benchmark(pack, wrong_observations, min_accuracy=0.90)
    assert report.total == 1
    assert report.correct == 0
    assert report.passed is False
    assert report.results[0].predicted_state == "shade"


def test_size_budget_checks_accept_within_budget_and_reject_oversized_assets() -> None:
    # 5 MB City Pack is within the 6 MB Lisbon budget
    check_asset_size_budget(5 * 1024 * 1024, max_bytes=LISBON_PACK_MAX_BYTES, label="Lisbon City Pack")
    # 12 MB muted PMTiles basemap is within the 15 MB budget
    check_asset_size_budget(12 * 1024 * 1024, max_bytes=BASEMAP_PMTILES_MAX_BYTES, label="Muted PMTiles basemap")

    with pytest.raises(ValueError, match="exceeds budget"):
        check_asset_size_budget(
            LISBON_PACK_MAX_BYTES + 1,
            max_bytes=LISBON_PACK_MAX_BYTES,
            label="Lisbon City Pack",
        )

    with pytest.raises(ValueError, match="exceeds budget"):
        check_asset_size_budget(
            BASEMAP_PMTILES_MAX_BYTES + 1,
            max_bytes=BASEMAP_PMTILES_MAX_BYTES,
            label="Muted PMTiles basemap",
        )


def test_pmtiles_extract_command_targets_concelho_de_lisboa_bbox() -> None:
    cmd = build_pmtiles_extract_command(
        source="https://build.protomaps.com/20250320.pmtiles",
        output_path=Path("lisbon-muted.pmtiles"),
        max_zoom=15,
    )
    assert cmd[0] == "pmtiles"
    assert cmd[1] == "extract"
    assert any(arg.startswith("--bbox=-9.235,38.69,") for arg in cmd)
    assert "--maxzoom=15" in cmd


def test_cli_builds_repeatable_lisbon_release_with_manifest_headers_and_benchmark(
    tmp_path: Path,
) -> None:
    # Inject a south-bank Almada node/segment into a copy of the Lisbon district fixture
    fixture = json.loads(DISTRICT_FIXTURE.read_text(encoding="utf-8"))
    almada_a = len(fixture["nodes"])
    almada_b = almada_a + 1
    fixture["nodes"].extend(
        [
            {"lat": 38.6860, "lon": -9.1476},  # Cacilhas / Almada
            {"lat": 38.6786, "lon": -9.1714},  # Cristo Rei / Almada
        ]
    )
    fixture["segments"].append(
        {"start_node": almada_a, "end_node": almada_b, "has_dual_sidewalks": False}
    )
    fixture["places"].append(
        {
            "name": "Cristo Rei (Almada)",
            "category": "landmark",
            "lat": 38.6786,
            "lon": -9.1714,
        }
    )

    input_fixture = tmp_path / "lisbon_with_south_bank.json"
    input_fixture.write_text(json.dumps(fixture), encoding="utf-8")

    # Lightweight valid PMTiles v3 header stub (no multi-MB binary in git)
    pmtiles_in = tmp_path / "lisbon-muted.pmtiles"
    pmtiles_in.write_bytes(PMTILES_V3_MAGIC + b"\x00" * 120)

    release_a = tmp_path / "release_a"
    release_b = tmp_path / "release_b"

    for release_dir in (release_a, release_b):
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "city_pack_builder",
                "--input",
                str(input_fixture),
                "--release-dir",
                str(release_dir),
                "--version",
                "2025.03",
                "--clip-lisbon",
                "--basemap-pmtiles",
                str(pmtiles_in),
                "--benchmark",
                str(PHOTO_BENCHMARK_FIXTURE),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr

    manifest_a_bytes = (release_a / "city-pack-manifest.json").read_bytes()
    manifest_b_bytes = (release_b / "city-pack-manifest.json").read_bytes()
    assert manifest_a_bytes == manifest_b_bytes

    headers_a = (release_a / "_headers").read_text(encoding="utf-8")
    headers_b = (release_b / "_headers").read_text(encoding="utf-8")
    assert headers_a == headers_b
    assert "Cache-Control: public, max-age=31536000, immutable" in headers_a
    assert "/assets/packs/*" in headers_a
    assert "/assets/basemaps/*" in headers_a
    assert "/city-pack-manifest.json" in headers_a

    manifest = json.loads(manifest_a_bytes.decode("utf-8"))
    assert manifest["schemaVersion"] == 1
    assert manifest["city"] == "lisbon"
    assert manifest["municipality"] == "Concelho de Lisboa"
    assert manifest["version"] == "2025.03"
    assert "Direção-Geral do Território (CC BY 4.0)" in manifest["attribution"]["lidar"]
    assert "© OpenStreetMap contributors" in manifest["attribution"]["osm"]

    # Verify versioned pack file exists, matches hash, and excluded Almada segment/place
    pack_rel = manifest["pack"]["url"].lstrip("/")
    pack_path = release_a / pack_rel
    assert pack_path.exists()
    pack = decode_city_pack(pack_path.read_bytes())
    assert len(pack.segments) == 4  # Almada segment was filtered out
    assert all("Almada" not in p.name for p in pack.places)

    # Verify versioned PMTiles file exists
    basemap_rel = manifest["basemap"]["pmtilesUrl"].lstrip("/")
    basemap_path = release_a / basemap_rel
    assert basemap_path.exists()
    assert basemap_path.read_bytes().startswith(PMTILES_V3_MAGIC)

    # Verify 20-photo benchmark summary in manifest
    assert manifest["benchmark"]["total"] == 20
    assert manifest["benchmark"]["passed"] is True
    assert manifest["benchmark"]["accuracy"] >= 0.90


def test_cli_release_rejects_oversized_pack_or_invalid_pmtiles(tmp_path: Path) -> None:
    bad_pmtiles = tmp_path / "not-pmtiles.pmtiles"
    bad_pmtiles.write_bytes(b"INVALID_HEADER")

    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--input",
            str(DISTRICT_FIXTURE),
            "--release-dir",
            str(tmp_path / "out_bad_pmtiles"),
            "--basemap-pmtiles",
            str(bad_pmtiles),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "PMTiles v3" in result.stderr

    # Enforce an artificially tiny pack byte budget to confirm budget gate fails build
    budget_result = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--input",
            str(DISTRICT_FIXTURE),
            "--release-dir",
            str(tmp_path / "out_over_budget"),
            "--max-pack-bytes",
            "64",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert budget_result.returncode != 0
    assert "exceeds budget" in budget_result.stderr



