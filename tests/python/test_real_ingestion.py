from __future__ import annotations

import json
import math
from pathlib import Path
import subprocess
import sys
import time

import laspy
import numpy as np
import osmium
from pyproj import Transformer
import pytest
import rasterio
from rasterio.transform import from_origin

from city_pack_builder.builder import build_city_pack_from_real_data
from city_pack_builder.dgt_ingest import (
    LISBON_CRS,
    WGS84_CRS,
    load_dgt_geotiff_surface,
    load_dgt_laz_surface,
)
from city_pack_builder.format import decode_city_pack
from city_pack_builder.horizon import compute_point_horizon_profile
from city_pack_builder.horizon_fast import (
    compute_points_horizon_profiles_fast,
    compute_segments_horizons_batch,
)
from city_pack_builder.osm_ingest import ingest_osm_pbf
from city_pack_builder.surface import ElevationSurface


def _write_osm_pbf(
    path: Path,
    *,
    nodes: list[tuple[int, float, float, dict[str, str]]],
    ways: list[tuple[int, list[int], dict[str, str]]],
    relations: list[tuple[int, list[tuple[str, int, str]], dict[str, str]]] = (),
) -> Path:
    """Write a real .osm.pbf file using osmium.SimpleWriter."""
    writer = osmium.SimpleWriter(str(path))
    try:
        for nid, lat, lon, tags in nodes:
            writer.add_node(
                osmium.osm.mutable.Node(
                    id=nid,
                    location=(lon, lat),
                    tags=tags,
                )
            )
        for wid, refs, tags in ways:
            writer.add_way(
                osmium.osm.mutable.Way(
                    id=wid,
                    nodes=refs,
                    tags=tags,
                )
            )
        for rid, members, tags in relations:
            writer.add_relation(
                osmium.osm.mutable.Relation(
                    id=rid,
                    members=members,
                    tags=tags,
                )
            )
    finally:
        writer.close()
    return path


def _xy_to_lat_lon(
    transformer_to_wgs: Transformer, origin_x: float, origin_y: float, x: float, y: float
) -> tuple[float, float]:
    lon, lat = transformer_to_wgs.transform(origin_x + x, origin_y + y)
    return float(lat), float(lon)


def test_osm_ingest_extracts_pedestrian_graph_stairs_widths_gazetteer_and_clips_lisbon(
    tmp_path: Path,
) -> None:
    pbf_path = tmp_path / "lisbon_sample.osm.pbf"

    # Coordinates inside Baixa, Lisbon + Almada (south bank) to verify clipping
    nodes = [
        # Wide avenue (Avenida da Liberdade style): 1 -> 2 -> 3
        (1, 38.7110, -9.1370, {}),
        (2, 38.7115, -9.1370, {}),  # intersection with narrow street & stairs
        (3, 38.7120, -9.1370, {}),
        # Narrow residential street: 2 -> 4
        (4, 38.7115, -9.1360, {}),
        # Stairs: 2 -> 5
        (5, 38.7115, -9.1380, {}),
        # Motorway (excluded): 6 -> 7
        (6, 38.7130, -9.1370, {}),
        (7, 38.7140, -9.1370, {}),
        # Private road (excluded): 8 -> 9
        (8, 38.7125, -9.1360, {}),
        (9, 38.7125, -9.1350, {}),
        # South-bank Almada street (clipped out): 10 -> 11
        (10, 38.6800, -9.1550, {}),
        (11, 38.6810, -9.1550, {}),
        # Gazetteer POIs
        (20, 38.7118, -9.1303, {"name": "Miradouro de Santa Luzia", "tourism": "viewpoint"}),
        (21, 38.7078, -9.1366, {"name": "Praça do Comércio", "place": "square"}),
        (22, 38.7106, -9.1401, {"name": "Baixa-Chiado", "railway": "station"}),
        (23, 38.7139, -9.1335, {"name": "Castelo de São Jorge", "historic": "castle"}),
        # South-bank Almada POI (clipped out)
        (24, 38.6786, -9.1714, {"name": "Cristo Rei", "tourism": "attraction"}),
        # Lisbon building polygon: 30..33
        (30, 38.7112, -9.1368, {}),
        (31, 38.7112, -9.1366, {}),
        (32, 38.7114, -9.1366, {}),
        (33, 38.7114, -9.1368, {}),
        # Almada building polygon (clipped out): 40..43
        (40, 38.6800, -9.1560, {}),
        (41, 38.6800, -9.1558, {}),
        (42, 38.6802, -9.1558, {}),
        (43, 38.6802, -9.1560, {}),
    ]
    ways = [
        (100, [1, 2, 3], {"highway": "secondary", "name": "Avenida Teste", "width": "16 m"}),
        (101, [2, 4], {"highway": "residential", "name": "Rua Estreita", "width": "5"}),
        (102, [2, 5], {"highway": "steps", "name": "Escadinhas Teste"}),
        (103, [6, 7], {"highway": "motorway", "name": "Autoestrada"}),
        (104, [8, 9], {"highway": "residential", "access": "private", "name": "Privada"}),
        (105, [10, 11], {"highway": "residential", "name": "Rua de Almada"}),
        (200, [30, 31, 32, 33, 30], {"building": "yes"}),
        (201, [40, 41, 42, 43, 40], {"building": "yes"}),
    ]
    _write_osm_pbf(pbf_path, nodes=nodes, ways=ways)

    result = ingest_osm_pbf(pbf_path, clip_to_lisbon=True, extract_buildings=True)

    # Wide avenue split at intersection node 2 into 2 segments + narrow street + stairs = 4 segments
    assert len(result.segments) == 4
    dual_segs = [s for s in result.segments if s.has_dual_sidewalks]
    stair_segs = [s for s in result.segments if s.is_stairs]
    assert len(dual_segs) == 2
    assert all(s.sidewalk_offset_m >= 5.0 for s in dual_segs)
    assert len(stair_segs) == 1
    assert stair_segs[0].has_dual_sidewalks is False

    # Gazetteer contains all 5 categories, deduplicated, and no Almada or excluded street entries
    names = {p.name for p in result.places}
    by_cat = {p.category for p in result.places}
    assert by_cat == {"street", "square", "transit", "landmark", "miradouro"}
    assert "Miradouro de Santa Luzia" in names
    assert "Praça do Comércio" in names
    assert "Baixa-Chiado" in names
    assert "Castelo de São Jorge" in names
    assert "Avenida Teste" in names
    assert "Cristo Rei" not in names
    assert "Rua de Almada" not in names
    assert "Autoestrada" not in names
    assert "Privada" not in names
    assert sum(1 for p in result.places if p.name == "Avenida Teste") == 1

    # Building footprints clipped to Lisbon
    assert len(result.building_footprints) == 1


def test_real_geotiff_mdt_mds_ingestion_masks_trees_and_compiles_swpk(
    tmp_path: Path,
) -> None:
    to_3763 = Transformer.from_crs(WGS84_CRS, LISBON_CRS, always_xy=True)
    to_wgs = Transformer.from_crs(LISBON_CRS, WGS84_CRS, always_xy=True)

    # Pick a metric origin in Baixa, Lisbon (EPSG:3763)
    base_x, base_y = to_3763.transform(-9.1375, 38.7110)
    origin_x = math.floor(base_x / 2.0) * 2.0
    origin_y = math.floor(base_y / 2.0) * 2.0
    cell_size = 2.0
    rows, cols = 60, 60  # 120 m x 120 m patch

    # Build north-up arrays for GeoTIFF writing (row 0 = top = origin_y + rows*cell_size)
    mdt = np.full((rows, cols), 10.0, dtype=np.float32)
    mds = mdt.copy()

    # East building: local x in [70 m, 80 m) -> cols 35..39, local y in [20 m, 100 m) -> height +11.6 m (z=21.6)
    # In north-up array, local row r_south corresponds to north_row = rows - 1 - r_south
    for r_south in range(10, 50):
        r_north = rows - 1 - r_south
        mds[r_north, 35:40] = 21.6

    # West street trees (NO OSM building footprint): local x in [40 m, 50 m) -> cols 20..24, height +25 m (z=35.0)
    for r_south in range(10, 50):
        r_north = rows - 1 - r_south
        mds[r_north, 20:25] = 35.0

    mdt_dir = tmp_path / "mdt"
    mds_dir = tmp_path / "mds"
    mdt_dir.mkdir()
    mds_dir.mkdir()

    transform = from_origin(origin_x, origin_y + rows * cell_size, cell_size, cell_size)
    profile = {
        "driver": "GTiff",
        "height": rows,
        "width": cols,
        "count": 1,
        "dtype": "float32",
        "crs": LISBON_CRS,
        "transform": transform,
        "nodata": -9999.0,
    }
    with rasterio.open(mdt_dir / "tile_01.tif", "w", **profile) as dst:
        dst.write(mdt, 1)
    with rasterio.open(mds_dir / "tile_01.tif", "w", **profile) as dst:
        dst.write(mds, 1)

    # Create OSM PBF with a wide N-S street along x = 60 m, y = 20..100 m (midpoint x=60, y=60)
    # and the east building footprint polygon covering x in [70, 80], y in [20, 100].
    p_start = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 60.0, 20.0)
    p_end = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 60.0, 100.0)
    b0 = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 70.0, 20.0)
    b1 = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 80.0, 20.0)
    b2 = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 80.0, 100.0)
    b3 = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 70.0, 100.0)

    pbf_path = tmp_path / "baixa_geotiff.osm.pbf"
    _write_osm_pbf(
        pbf_path,
        nodes=[
            (1, p_start[0], p_start[1], {}),
            (2, p_end[0], p_end[1], {}),
            (10, b0[0], b0[1], {}),
            (11, b1[0], b1[1], {}),
            (12, b2[0], b2[1], {}),
            (13, b3[0], b3[1], {}),
        ],
        ways=[
            (100, [1, 2], {"highway": "secondary", "name": "Rua da Prata", "width": "15"}),
            (200, [10, 11, 12, 13, 10], {"building": "yes"}),
        ],
    )

    payload = build_city_pack_from_real_data(
        osm_pbf_path=pbf_path,
        dgt_mdt_dir=mdt_dir,
        dgt_mds_dir=mds_dir,
        cell_size_m=2.0,
        clip_to_lisbon=True,
    )
    pack = decode_city_pack(payload)

    assert pack.version == 2
    assert len(pack.segments) == 1
    seg = pack.segments[0]
    assert seg.has_dual_sidewalks is True
    assert abs(seg.length_meters - 80.0) < 1.0

    # Sidewalk offset for width=15 is 6.0 m:
    # Left sidewalk is West (x=54 -> d=16 m to east building, delta_z=10.0 m -> atan2(10,16)=32.0 deg)
    # Right sidewalk is East (x=66 -> d=4 m to east building, delta_z=10.0 m -> atan2(10,4)=68.2 deg)
    east_bin = 18  # 90 deg
    west_bin = 54  # 270 deg (tree canopy outside building footprints must be masked out!)

    assert abs(seg.left_horizon_deg[east_bin] - math.degrees(math.atan2(10.0, 16.0))) < 4.0
    assert abs(seg.right_horizon_deg[east_bin] - math.degrees(math.atan2(10.0, 4.0))) < 4.0
    assert seg.right_horizon_deg[east_bin] > seg.left_horizon_deg[east_bin] + 25.0

    # West street trees were excluded by OSM building footprint mask (ADR 0006)
    assert seg.left_horizon_deg[west_bin] < 1.0
    assert seg.right_horizon_deg[west_bin] < 1.0


def test_real_classified_laz_ingestion_drops_vegetation_and_compiles_release_via_cli(
    tmp_path: Path,
) -> None:
    to_3763 = Transformer.from_crs(WGS84_CRS, LISBON_CRS, always_xy=True)
    to_wgs = Transformer.from_crs(LISBON_CRS, WGS84_CRS, always_xy=True)

    base_x, base_y = to_3763.transform(-9.1375, 38.7110)
    origin_x = math.floor(base_x / 2.0) * 2.0
    origin_y = math.floor(base_y / 2.0) * 2.0

    # Generate classified points in EPSG:3763 over 80 m x 80 m
    xs_list: list[float] = []
    ys_list: list[float] = []
    zs_list: list[float] = []
    cls_list: list[int] = []

    # Ground points (ASPRS class 2): gentle northward slope from z=10 m at y=0 to z=18 m at y=80 m
    for gy in range(0, 80, 2):
        for gx in range(0, 80, 2):
            xs_list.append(origin_x + gx + 1.0)
            ys_list.append(origin_y + gy + 1.0)
            zs_list.append(10.0 + gy * 0.1)
            cls_list.append(2)

    # Building points (ASPRS class 6) east of street x=40 at x in [48, 54], y in [20, 60]: z = terrain + 15.6 m
    for gy in range(20, 60, 2):
        for gx in range(48, 54, 2):
            xs_list.append(origin_x + gx + 1.0)
            ys_list.append(origin_y + gy + 1.0)
            zs_list.append(10.0 + gy * 0.1 + 15.6)
            cls_list.append(6)

    # Tall vegetation (ASPRS classes 3, 4, 5) + noise (class 7) west of street at x in [28, 34]: z = 50.0 m
    veg_classes = (3, 4, 5, 7)
    for idx, gy in enumerate(range(20, 60, 2)):
        for gx in range(28, 34, 2):
            xs_list.append(origin_x + gx + 1.0)
            ys_list.append(origin_y + gy + 1.0)
            zs_list.append(50.0)
            cls_list.append(veg_classes[idx % len(veg_classes)])

    laz_dir = tmp_path / "laz"
    laz_dir.mkdir()
    laz_path = laz_dir / "lisbon_tile.laz"

    header = laspy.LasHeader(point_format=6, version="1.4")
    header.offsets = np.array([origin_x, origin_y, 0.0])
    header.scales = np.array([0.01, 0.01, 0.01])
    las = laspy.LasData(header)
    las.x = np.array(xs_list, dtype=np.float64)
    las.y = np.array(ys_list, dtype=np.float64)
    las.z = np.array(zs_list, dtype=np.float64)
    las.classification = np.array(cls_list, dtype=np.uint8)
    las.write(str(laz_path))

    # Verify surface directly first
    surface = load_dgt_laz_surface(laz_dir, cell_size_m=2.0)
    # West vegetation cell (col=15, row=20 -> x=30, y=40) must equal terrain (~14 m), NOT 50 m
    assert abs(float(surface.surface_m[20, 15]) - float(surface.terrain_m[20, 15])) < 0.1
    # East building cell (col=25, row=20 -> x=50, y=40) must retain building height (~29.6 m)
    assert float(surface.surface_m[20, 25]) > float(surface.terrain_m[20, 25]) + 14.0

    # OSM street running North along x=40 m, y=10..70 m (climbs 6.0 m)
    p_start = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 40.0, 10.0)
    p_end = _xy_to_lat_lon(to_wgs, origin_x, origin_y, 40.0, 70.0)
    pbf_path = tmp_path / "baixa_laz.osm.pbf"
    _write_osm_pbf(
        pbf_path,
        nodes=[
            (1, p_start[0], p_start[1], {}),
            (2, p_end[0], p_end[1], {}),
        ],
        ways=[
            (100, [1, 2], {"highway": "footway", "name": "Travessa do Sol"}),
        ],
    )

    release_dir = tmp_path / "release"
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--osm-pbf",
            str(pbf_path),
            "--dgt-laz-dir",
            str(laz_dir),
            "--cell-size-m",
            "2.0",
            "--version",
            "2025.04",
            "--release-dir",
            str(release_dir),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr

    manifest = json.loads((release_dir / "city-pack-manifest.json").read_text(encoding="utf-8"))
    pack_path = release_dir / manifest["pack"]["url"].lstrip("/")
    assert pack_path.exists()
    pack = decode_city_pack(pack_path.read_bytes())

    assert len(pack.segments) == 1
    seg = pack.segments[0]
    east_bin = 18  # 90 deg -> building at d=8 m, delta_z=14 m -> atan2(14, 8) = 60.3 deg
    west_bin = 54  # 270 deg -> vegetation dropped -> ~0 deg

    assert abs(seg.left_horizon_deg[east_bin] - math.degrees(math.atan2(14.0, 8.0))) < 4.0
    assert seg.left_horizon_deg[west_bin] < 1.0
    assert abs(seg.elevation_gain_meters - 6.0) < 0.5
    assert seg.elevation_loss_meters < 0.5


def test_vectorized_horizon_raycaster_matches_reference_and_benchmarks_fast() -> None:
    rng = np.random.default_rng(42)
    rows, cols = 200, 200
    cell_size = 2.0

    yy, xx = np.meshgrid(
        np.arange(rows, dtype=np.float32),
        np.arange(cols, dtype=np.float32),
        indexing="ij",
    )
    terrain = 10.0 + 0.04 * yy + 0.02 * xx
    surface = terrain.copy()

    # Add 40 random urban building blocks
    for _ in range(40):
        r0 = int(rng.integers(5, rows - 15))
        c0 = int(rng.integers(5, cols - 15))
        h = int(rng.integers(4, 12))
        w = int(rng.integers(4, 12))
        b_height = float(rng.uniform(8.0, 26.0))
        surface[r0 : r0 + h, c0 : c0 + w] = np.maximum(
            surface[r0 : r0 + h, c0 : c0 + w],
            terrain[r0 : r0 + h, c0 : c0 + w] + b_height,
        )

    py_surface = ElevationSurface(
        origin_lat=38.7110,
        origin_lon=-9.1375,
        cell_size_m=cell_size,
        rows=rows,
        cols=cols,
        terrain_m=terrain.tolist(),
        surface_m=surface.tolist(),
    )

    # 1. Exactness check vs pure-Python DDA reference on 20 random points x 72 bins
    sample_xs = rng.uniform(20.0, 380.0, size=20)
    sample_ys = rng.uniform(20.0, 380.0, size=20)

    fast_profiles = compute_points_horizon_profiles_fast(
        py_surface,
        sample_xs,
        sample_ys,
        azimuth_bins=72,
        sample_height_m=1.6,
        max_ray_dist_m=None,
    )

    max_err_deg = 0.0
    for i in range(20):
        ref = compute_point_horizon_profile(
            py_surface,
            float(sample_xs[i]),
            float(sample_ys[i]),
            azimuth_bins=72,
            sample_height_m=1.6,
        )
        err = float(np.max(np.abs(fast_profiles[i] - np.asarray(ref, dtype=np.float32))))
        max_err_deg = max(max_err_deg, err)

    assert max_err_deg < 0.05, f"Vectorized DDA deviated from reference by {max_err_deg:.4f} deg"

    # 2. Performance benchmark: 1,000 dual-sidewalk segments (2,000 points x 72 bins = 144,000 rays)
    n_segs = 1000
    s_xs = rng.uniform(30.0, 370.0, size=n_segs)
    s_ys = rng.uniform(30.0, 370.0, size=n_segs)
    e_xs = s_xs + rng.uniform(-20.0, 20.0, size=n_segs)
    e_ys = s_ys + rng.uniform(-20.0, 20.0, size=n_segs)
    start_xys = list(zip(s_xs.tolist(), s_ys.tolist()))
    end_xys = list(zip(e_xs.tolist(), e_ys.tolist()))
    has_dual = [True] * n_segs
    offsets = [5.0] * n_segs

    t0 = time.perf_counter()
    left_list, right_list = compute_segments_horizons_batch(
        py_surface,
        start_xys,
        end_xys,
        has_dual,
        offsets,
        azimuth_bins=72,
        sample_height_m=1.6,
        max_ray_dist_m=400.0,
    )
    elapsed = time.perf_counter() - t0

    assert len(left_list) == n_segs
    assert len(right_list) == n_segs
    assert elapsed < 2.0, f"1,000 dual-sidewalk segments took {elapsed:.2f}s (target < 2.0s)"


def test_cli_rejects_invalid_real_data_flag_combinations(tmp_path: Path) -> None:
    fake_pbf = tmp_path / "dummy.osm.pbf"
    fake_pbf.write_bytes(b"")

    missing_lidar = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--osm-pbf",
            str(fake_pbf),
            "--output",
            str(tmp_path / "out.swpk"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert missing_lidar.returncode != 0
    assert "--dgt-laz-dir" in missing_lidar.stderr

    both_lidar = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--osm-pbf",
            str(fake_pbf),
            "--dgt-laz-dir",
            str(tmp_path),
            "--dgt-mdt-dir",
            str(tmp_path),
            "--output",
            str(tmp_path / "out.swpk"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert both_lidar.returncode != 0
    assert "Cannot combine" in both_lidar.stderr

    fake_json = tmp_path / "fixture.json"
    fake_json.write_text("{}", encoding="utf-8")
    input_with_dgt = subprocess.run(
        [
            sys.executable,
            "-m",
            "city_pack_builder",
            "--input",
            str(fake_json),
            "--dgt-laz-dir",
            str(tmp_path),
            "--output",
            str(tmp_path / "out.swpk"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert input_with_dgt.returncode != 0
    assert "cannot be used with --input" in input_with_dgt.stderr


def test_osm_ingest_handles_multipolygon_buildings_closed_loops_and_square_dedup(
    tmp_path: Path,
) -> None:
    pbf_path = tmp_path / "multipolygon_and_loop.osm.pbf"
    nodes = [
        # Closed pedestrian square loop (Praça): 1 -> 2 -> 3 -> 4 -> 1
        (1, 38.7110, -9.1370, {}),
        (2, 38.7110, -9.1365, {}),
        (3, 38.7114, -9.1365, {}),
        (4, 38.7114, -9.1370, {}),
        # Multipolygon building outer ring split across 2 ways: (10->11->12) + (12->13->10)
        (10, 38.7120, -9.1370, {}),
        (11, 38.7120, -9.1366, {}),
        (12, 38.7123, -9.1366, {}),
        (13, 38.7123, -9.1370, {}),
    ]
    ways = [
        (
            100,
            [1, 2, 3, 4, 1],
            {"highway": "pedestrian", "area": "yes", "name": "Praça da Figueira"},
        ),
        (201, [10, 11, 12], {}),
        (202, [12, 13, 10], {}),
    ]
    relations = [
        (
            300,
            [("w", 201, "outer"), ("w", 202, "outer")],
            {"type": "multipolygon", "building": "yes"},
        )
    ]
    _write_osm_pbf(pbf_path, nodes=nodes, ways=ways, relations=relations)

    result = ingest_osm_pbf(pbf_path, clip_to_lisbon=True, extract_buildings=True)

    # Closed loop split into 2 valid Street Segments instead of dropped
    assert len(result.segments) == 2
    # Multipolygon building outer ring stitched into 1 building footprint
    assert len(result.building_footprints) == 1
    assert len(result.building_footprints[0]) == 5
    # Praça da Figueira appears once as square, not duplicated as street
    praca_entries = [p for p in result.places if p.name == "Praça da Figueira"]
    assert len(praca_entries) == 1
    assert praca_entries[0].category == "square"


def test_geotiff_ingestion_rejects_wrong_crs(tmp_path: Path) -> None:
    mdt_dir = tmp_path / "mdt"
    mds_dir = tmp_path / "mds"
    mdt_dir.mkdir()
    mds_dir.mkdir()

    arr = np.full((10, 10), 10.0, dtype=np.float32)
    profile = {
        "driver": "GTiff",
        "height": 10,
        "width": 10,
        "count": 1,
        "dtype": "float32",
        "crs": "EPSG:4326",
        "transform": from_origin(-9.14, 38.72, 0.0001, 0.0001),
    }
    with rasterio.open(mdt_dir / "bad.tif", "w", **profile) as dst:
        dst.write(arr, 1)
    with rasterio.open(mds_dir / "bad.tif", "w", **profile) as dst:
        dst.write(arr, 1)

    with pytest.raises(ValueError, match="expected EPSG:3763"):
        load_dgt_geotiff_surface(mdt_dir, mds_dir)
