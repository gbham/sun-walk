from __future__ import annotations

import json
import math
from pathlib import Path
import struct
import subprocess
import sys

from city_pack_builder.builder import build_city_pack_from_dict
from city_pack_builder.format import (
    CITY_PACK_MAGIC,
    CITY_PACK_VERSION,
    GeoPoint,
    PlaceEntry,
    StreetSegmentRecord,
    decode_city_pack,
    encode_city_pack,
)


def test_encodes_and_decodes_swpk_v2_with_elevation_stairs_and_places() -> None:
    nodes = [
        GeoPoint(lat=38.7110, lon=-9.1370),
        GeoPoint(lat=38.7120, lon=-9.1370),
        GeoPoint(lat=38.7120, lon=-9.1360),
    ]
    segments = [
        StreetSegmentRecord(
            start_node=0,
            end_node=1,
            length_meters=111.0,
            has_dual_sidewalks=True,
            is_stairs=False,
            elevation_gain_meters=8.5,
            elevation_loss_meters=1.2,
            left_horizon_deg=[12.0] * 72,
            right_horizon_deg=[45.0] * 72,
        ),
        StreetSegmentRecord(
            start_node=1,
            end_node=2,
            length_meters=42.5,
            has_dual_sidewalks=False,
            is_stairs=True,
            elevation_gain_meters=14.3,
            elevation_loss_meters=0.0,
            left_horizon_deg=[68.0] * 72,
            right_horizon_deg=[68.0] * 72,
        ),
    ]
    places = [
        PlaceEntry(
            name="Miradouro de Santa Luzia",
            category="miradouro",
            lat=38.7118,
            lon=-9.1303,
        ),
        PlaceEntry(
            name="Praça do Comércio",
            category="square",
            lat=38.7078,
            lon=-9.1366,
        ),
    ]

    payload = encode_city_pack(
        azimuth_bins=72,
        sample_height_cm=160,
        center=GeoPoint(lat=38.7117, lon=-9.1369),
        nodes=nodes,
        segments=segments,
        places=places,
    )

    # Check raw 32-byte header fields directly against docs/city-pack-format.md
    magic, version, bins, n_nodes, n_segs, clat, clon, sample_cm, hflags, n_places = (
        struct.unpack_from("<4sHHIIiiHHI", payload, 0)
    )
    assert magic == CITY_PACK_MAGIC
    assert version == CITY_PACK_VERSION == 2
    assert bins == 72
    assert n_nodes == 3
    assert n_segs == 2
    assert clat == 38711700
    assert clon == -9136900
    assert sample_cm == 160
    assert hflags == 0
    assert n_places == 2

    decoded = decode_city_pack(payload)
    assert decoded.version == 2
    assert decoded.azimuth_bins == 72
    assert decoded.sample_height_cm == 160
    assert decoded.nodes == nodes
    assert len(decoded.segments) == 2
    assert decoded.segments[0].has_dual_sidewalks is True
    assert decoded.segments[0].is_stairs is False
    assert decoded.segments[0].elevation_gain_meters == 8.5
    assert decoded.segments[0].elevation_loss_meters == 1.2
    assert abs(decoded.segments[0].left_horizon_deg[0] - 12.0) < 0.25
    assert abs(decoded.segments[0].right_horizon_deg[0] - 45.0) < 0.25
    assert decoded.segments[1].has_dual_sidewalks is False
    assert decoded.segments[1].is_stairs is True
    assert decoded.segments[1].elevation_gain_meters == 14.3
    assert decoded.segments[1].elevation_loss_meters == 0.0
    assert decoded.places == places


def _lat_lon_from_xy(
    origin_lat: float, origin_lon: float, x_m: float, y_m: float
) -> dict[str, float]:
    meters_per_deg_lat = 111_320.0
    meters_per_deg_lon = 111_320.0 * math.cos(math.radians(origin_lat))
    return {
        "lat": origin_lat + y_m / meters_per_deg_lat,
        "lon": origin_lon + x_m / meters_per_deg_lon,
    }


def test_computes_accurate_face_height_horizons_on_left_and_right_sidewalk_offsets() -> None:
    # 50x50 grid at 2 m resolution -> 100 m x 100 m synthetic patch
    origin_lat = 38.7110
    origin_lon = -9.1375
    cell_size = 2.0
    rows = 50
    cols = 50

    terrain = [[10.0 for _ in range(cols)] for _ in range(rows)]
    buildings = [[0.0 for _ in range(cols)] for _ in range(rows)]

    # Building wall on the east side at x in [60 m, 70 m) (cols 30..34), height 11.6 m above terrain
    # Observer face height is 1.6 m above terrain => delta_z = 11.6 - 1.6 = 10.0 m
    for r in range(10, 40):
        for c in range(30, 35):
            buildings[r][c] = 11.6

    # North-South wide Street Segment along x = 50 m, y = 20 m -> 80 m (midpoint at x = 50, y = 50)
    # Heading North: left sidewalk is West (x = 44 m, d = 16 m to east wall -> atan2(10, 16) = 32.0 deg)
    #                right sidewalk is East (x = 56 m, d = 4 m to east wall -> atan2(10, 4) = 68.2 deg)
    fixture = {
        "center": _lat_lon_from_xy(origin_lat, origin_lon, 50.0, 50.0),
        "azimuth_bins": 72,
        "sample_height_cm": 160,
        "raster": {
            "origin_lat": origin_lat,
            "origin_lon": origin_lon,
            "cell_size_m": cell_size,
            "terrain_m": terrain,
            "building_height_m": buildings,
        },
        "nodes": [
            _lat_lon_from_xy(origin_lat, origin_lon, 50.0, 20.0),
            _lat_lon_from_xy(origin_lat, origin_lon, 50.0, 80.0),
        ],
        "segments": [
            {
                "start_node": 0,
                "end_node": 1,
                "has_dual_sidewalks": True,
                "sidewalk_offset_m": 6.0,
            }
        ],
        "places": [],
    }

    payload = build_city_pack_from_dict(fixture)
    pack = decode_city_pack(payload)

    assert pack.sample_height_cm == 160
    seg = pack.segments[0]
    assert seg.has_dual_sidewalks is True
    assert abs(seg.length_meters - 60.0) < 0.5

    # East bin: 90 deg -> bin 18 (covers 90..95 deg, center 92.5 deg)
    east_bin = 18
    west_bin = 54  # 270 deg -> open flat terrain

    expected_left_east = math.degrees(math.atan2(10.0, 16.0))   # ~32.0 deg
    expected_right_east = math.degrees(math.atan2(10.0, 4.0))   # ~68.2 deg

    assert abs(seg.left_horizon_deg[east_bin] - expected_left_east) < 3.0
    assert abs(seg.right_horizon_deg[east_bin] - expected_right_east) < 3.0
    assert seg.left_horizon_deg[east_bin] < seg.right_horizon_deg[east_bin] - 25.0
    assert seg.left_horizon_deg[west_bin] < 1.0
    assert seg.right_horizon_deg[west_bin] < 1.0


def test_drops_lidar_vegetation_points_and_keeps_buildings_and_terrain_in_shade() -> None:
    origin_lat = 38.7110
    origin_lon = -9.1375
    rows = 40
    cols = 40
    terrain = [[10.0 for _ in range(cols)] for _ in range(rows)]
    # Synthetic vegetation raster along the west side (must be ignored in v1 per ADR 0006)
    vegetation = [[0.0 for _ in range(cols)] for _ in range(rows)]
    for r in range(5, 35):
        for c in range(12, 16):
            vegetation[r][c] = 28.0

    # Synthetic LiDAR points:
    # - Tall vegetation points (ASPRS 3, 4, 5 + string label) and noise (ASPRS 7) west at x = 34 m
    # - Building points (ASPRS 6) immediately east at x = 46 m, z = 25.6 m (delta_z = 14.0 m at d = 6 m)
    lidar_points = [
        {"x": 34.0, "y": 40.0, "z": 36.0, "classification": 3},
        {"x": 34.0, "y": 40.0, "z": 38.0, "classification": 4},
        {"x": 34.0, "y": 40.0, "z": 40.0, "classification": 5},
        {"x": 34.0, "y": 40.0, "z": 42.0, "classification": "high_vegetation"},
        {"x": 34.0, "y": 40.0, "z": 45.0, "classification": 7},
        {"x": 46.0, "y": 38.0, "z": 25.6, "classification": 6},
        {"x": 46.0, "y": 40.0, "z": 25.6, "classification": 6},
        {"x": 46.0, "y": 42.0, "z": 25.6, "classification": 6},
    ]

    fixture = {
        "center": _lat_lon_from_xy(origin_lat, origin_lon, 40.0, 40.0),
        "azimuth_bins": 72,
        "sample_height_cm": 160,
        "raster": {
            "origin_lat": origin_lat,
            "origin_lon": origin_lon,
            "cell_size_m": 2.0,
            "terrain_m": terrain,
            "vegetation_height_m": vegetation,
        },
        "lidar_points": lidar_points,
        "nodes": [
            _lat_lon_from_xy(origin_lat, origin_lon, 40.0, 20.0),
            _lat_lon_from_xy(origin_lat, origin_lon, 40.0, 60.0),
        ],
        "segments": [
            {
                "start_node": 0,
                "end_node": 1,
                "has_dual_sidewalks": False,
            }
        ],
        "places": [],
    }

    payload = build_city_pack_from_dict(fixture)
    pack = decode_city_pack(payload)
    seg = pack.segments[0]

    # Narrow street samples centerline: left and right profiles are identical
    assert seg.has_dual_sidewalks is False
    assert seg.left_horizon_deg == seg.right_horizon_deg

    west_bin = 54  # 270 deg: vegetation was dropped => flat 0 deg horizon
    east_bin = 18  # 90 deg: building at x=46 (d=6 m, delta_z=14 m => atan2(14, 6) = 66.8 deg)
    expected_east = math.degrees(math.atan2(14.0, 6.0))

    assert seg.left_horizon_deg[west_bin] < 1.0
    assert abs(seg.left_horizon_deg[east_bin] - expected_east) < 2.0


def test_preserves_elevation_gain_loss_mapped_stairs_and_place_gazetteer() -> None:
    origin_lat = 38.7110
    origin_lon = -9.1375
    rows = 30
    cols = 30
    # Terrain climbs linearly northward by 0.5 m per row (1 m per 2 m cell) up to row 20, then drops
    terrain = []
    for r in range(rows):
        if r <= 20:
            z = 10.0 + r * 0.5
        else:
            z = 20.0 - (r - 20) * 0.5
        terrain.append([z for _ in range(cols)])

    fixture = {
        "center": _lat_lon_from_xy(origin_lat, origin_lon, 30.0, 30.0),
        "azimuth_bins": 72,
        "sample_height_cm": 160,
        "raster": {
            "origin_lat": origin_lat,
            "origin_lon": origin_lon,
            "cell_size_m": 2.0,
            "terrain_m": terrain,
        },
        "nodes": [
            _lat_lon_from_xy(origin_lat, origin_lon, 30.0, 5.0),   # row 2 center -> z = 11.0 m
            _lat_lon_from_xy(origin_lat, origin_lon, 30.0, 41.0),  # row 20 center -> z = 20.0 m
            _lat_lon_from_xy(origin_lat, origin_lon, 30.0, 53.0),  # row 26 center -> z = 17.0 m
        ],
        "segments": [
            {
                "start_node": 0,
                "end_node": 1,
                "has_dual_sidewalks": False,
                "is_stairs": True,
            },
            {
                "start_node": 0,
                "end_node": 2,
                "has_dual_sidewalks": True,
                "is_stairs": False,
            },
        ],
        "places": [
            {
                "name": "Rua Augusta",
                "category": "street",
                "lat": 38.7117,
                "lon": -9.1369,
            },
            {
                "name": "Praça do Comércio",
                "category": "square",
                "lat": 38.7078,
                "lon": -9.1366,
            },
            {
                "name": "Baixa-Chiado",
                "category": "transit",
                "lat": 38.7106,
                "lon": -9.1401,
            },
            {
                "name": "Elevador de Santa Justa",
                "category": "landmark",
                "lat": 38.7121,
                "lon": -9.1394,
            },
            {
                "name": "Miradouro de Santa Luzia",
                "category": "miradouro",
                "lat": 38.7118,
                "lon": -9.1303,
            },
        ],
    }

    payload = build_city_pack_from_dict(fixture)
    pack = decode_city_pack(payload)

    # Segment 0: monotonic stairs from 11.0 m to 20.0 m => gain 9.0 m, loss 0.0 m
    assert pack.segments[0].is_stairs is True
    assert abs(pack.segments[0].elevation_gain_meters - 9.0) < 0.2
    assert pack.segments[0].elevation_loss_meters == 0.0

    # Segment 1: climbs over ridge 11.0 m -> 20.0 m -> 17.0 m => gain 9.0 m, loss 3.0 m
    assert pack.segments[1].is_stairs is False
    assert abs(pack.segments[1].elevation_gain_meters - 9.0) < 0.2
    assert abs(pack.segments[1].elevation_loss_meters - 3.0) < 0.2

    assert [p.category for p in pack.places] == [
        "street",
        "square",
        "transit",
        "landmark",
        "miradouro",
    ]
    assert pack.places[-1].name == "Miradouro de Santa Luzia"


def test_cli_compiles_fixture_file_repeatably(tmp_path: Path) -> None:
    origin_lat = 38.7110
    origin_lon = -9.1375
    fixture = {
        "center": _lat_lon_from_xy(origin_lat, origin_lon, 20.0, 20.0),
        "azimuth_bins": 72,
        "sample_height_cm": 160,
        "raster": {
            "origin_lat": origin_lat,
            "origin_lon": origin_lon,
            "cell_size_m": 2.0,
            "terrain_m": [[5.0] * 20 for _ in range(20)],
        },
        "nodes": [
            _lat_lon_from_xy(origin_lat, origin_lon, 20.0, 10.0),
            _lat_lon_from_xy(origin_lat, origin_lon, 20.0, 30.0),
        ],
        "segments": [{"start_node": 0, "end_node": 1, "has_dual_sidewalks": True}],
        "places": [
            {
                "name": "Miradouro da Graça",
                "category": "miradouro",
                "lat": 38.7164,
                "lon": -9.1315,
            }
        ],
    }

    input_file = tmp_path / "fixture.json"
    out_a = tmp_path / "out_a.swpk"
    out_b = tmp_path / "out_b.swpk"
    input_file.write_text(json.dumps(fixture), encoding="utf-8")

    for out_path in (out_a, out_b):
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "city_pack_builder",
                "--input",
                str(input_file),
                "--output",
                str(out_path),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr

    bytes_a = out_a.read_bytes()
    bytes_b = out_b.read_bytes()
    assert bytes_a == bytes_b

    pack = decode_city_pack(bytes_a)
    assert pack.version == 2
    assert len(pack.segments) == 1
    assert pack.places[0].name == "Miradouro da Graça"


