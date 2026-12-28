from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Mapping

from city_pack_builder.format import (
    DEFAULT_SAMPLE_HEIGHT_CM,
    GeoPoint,
    PlaceEntry,
    StreetSegmentRecord,
    encode_city_pack,
)
from city_pack_builder.horizon import (
    compute_segment_elevation_change,
    compute_segment_horizons,
)
from city_pack_builder.surface import prepare_surface

DEFAULT_AZIMUTH_BINS = 72
DEFAULT_SIDEWALK_OFFSET_M = 5.0


def build_city_pack_from_dict(fixture: Mapping[str, Any]) -> bytes:
    """Compile a synthetic city fixture mapping into an SWPK v2 binary payload."""
    azimuth_bins = int(fixture.get("azimuth_bins", DEFAULT_AZIMUTH_BINS))
    sample_height_cm = int(fixture.get("sample_height_cm", DEFAULT_SAMPLE_HEIGHT_CM))
    sample_height_m = sample_height_cm / 100.0

    center_raw = fixture["center"]
    center = GeoPoint(lat=float(center_raw["lat"]), lon=float(center_raw["lon"]))

    surface = prepare_surface(
        fixture["raster"],
        fixture.get("lidar_points", ()),
    )

    nodes = [
        GeoPoint(lat=float(n["lat"]), lon=float(n["lon"]))
        for n in fixture["nodes"]
    ]
    node_xy = [surface.lat_lon_to_xy(n.lat, n.lon) for n in nodes]

    segments: list[StreetSegmentRecord] = []
    for seg_raw in fixture["segments"]:
        start_idx = int(seg_raw["start_node"])
        end_idx = int(seg_raw["end_node"])
        start_xy = node_xy[start_idx]
        end_xy = node_xy[end_idx]

        length_meters = (
            float(seg_raw["length_meters"])
            if "length_meters" in seg_raw
            else math.hypot(end_xy[0] - start_xy[0], end_xy[1] - start_xy[1])
        )
        has_dual_sidewalks = bool(seg_raw.get("has_dual_sidewalks", False))
        sidewalk_offset_m = float(
            seg_raw.get(
                "sidewalk_offset_m",
                DEFAULT_SIDEWALK_OFFSET_M if has_dual_sidewalks else 0.0,
            )
        )
        is_stairs = bool(seg_raw.get("is_stairs", False))

        left_horizon, right_horizon = compute_segment_horizons(
            surface,
            start_xy,
            end_xy,
            has_dual_sidewalks=has_dual_sidewalks,
            sidewalk_offset_m=sidewalk_offset_m,
            azimuth_bins=azimuth_bins,
            sample_height_m=sample_height_m,
        )
        elevation_gain, elevation_loss = compute_segment_elevation_change(
            surface, start_xy, end_xy
        )

        segments.append(
            StreetSegmentRecord(
                start_node=start_idx,
                end_node=end_idx,
                length_meters=length_meters,
                has_dual_sidewalks=has_dual_sidewalks,
                is_stairs=is_stairs,
                elevation_gain_meters=elevation_gain,
                elevation_loss_meters=elevation_loss,
                left_horizon_deg=left_horizon,
                right_horizon_deg=right_horizon,
            )
        )

    places = [
        PlaceEntry(
            name=str(p["name"]),
            category=p["category"],
            lat=float(p["lat"]),
            lon=float(p["lon"]),
        )
        for p in fixture.get("places", ())
    ]

    return encode_city_pack(
        azimuth_bins=azimuth_bins,
        sample_height_cm=sample_height_cm,
        center=center,
        nodes=nodes,
        segments=segments,
        places=places,
    )


def build_city_pack_file(input_path: Path, output_path: Path) -> bytes:
    """Read a JSON city fixture file and write the compiled SWPK v2 City Pack."""
    fixture = json.loads(input_path.read_text(encoding="utf-8"))
    payload = build_city_pack_from_dict(fixture)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(payload)
    return payload


def build_city_pack_from_real_data(
    *,
    osm_pbf_path: Path,
    dgt_laz_dir: Path | None = None,
    dgt_mdt_dir: Path | None = None,
    dgt_mds_dir: Path | None = None,
    clip_to_lisbon: bool = True,
    cell_size_m: float = 2.0,
    azimuth_bins: int = DEFAULT_AZIMUTH_BINS,
    sample_height_cm: int = DEFAULT_SAMPLE_HEIGHT_CM,
    max_ray_dist_m: float | None = 500.0,
) -> bytes:
    """Compile real OSM .osm.pbf + DGT LiDAR (LAZ or GeoTIFF MDT/MDS) into an SWPK v2 City Pack."""
    has_laz = dgt_laz_dir is not None
    has_geotiff = dgt_mdt_dir is not None or dgt_mds_dir is not None
    if has_laz and has_geotiff:
        raise ValueError("Specify either dgt_laz_dir or (dgt_mdt_dir + dgt_mds_dir), not both")
    if not has_laz and not (dgt_mdt_dir is not None and dgt_mds_dir is not None):
        raise ValueError("Must specify either dgt_laz_dir or both dgt_mdt_dir and dgt_mds_dir")

    from city_pack_builder.dgt_ingest import load_dgt_geotiff_surface, load_dgt_laz_surface
    from city_pack_builder.horizon_fast import (
        compute_segments_elevation_batch,
        compute_segments_horizons_batch,
    )
    from city_pack_builder.osm_ingest import ingest_osm_pbf

    osm = ingest_osm_pbf(
        osm_pbf_path,
        clip_to_lisbon=clip_to_lisbon,
        extract_buildings=not has_laz,
    )

    if has_laz:
        assert dgt_laz_dir is not None
        surface = load_dgt_laz_surface(dgt_laz_dir, cell_size_m=cell_size_m)
    else:
        assert dgt_mdt_dir is not None and dgt_mds_dir is not None
        surface = load_dgt_geotiff_surface(
            dgt_mdt_dir,
            dgt_mds_dir,
            cell_size_m=cell_size_m,
            building_footprints=osm.building_footprints,
        )

    if osm.nodes:
        node_xs, node_ys = surface.lat_lons_to_xy(
            [n.lat for n in osm.nodes],
            [n.lon for n in osm.nodes],
        )
        node_xy = [
            (float(node_xs[i]), float(node_ys[i])) for i in range(len(osm.nodes))
        ]
    else:
        node_xy = []

    start_xys = [node_xy[seg.start_node] for seg in osm.segments]
    end_xys = [node_xy[seg.end_node] for seg in osm.segments]
    has_dual = [seg.has_dual_sidewalks for seg in osm.segments]
    offsets = [seg.sidewalk_offset_m for seg in osm.segments]

    left_horizons, right_horizons = compute_segments_horizons_batch(
        surface,
        start_xys,
        end_xys,
        has_dual,
        offsets,
        azimuth_bins=azimuth_bins,
        sample_height_m=sample_height_cm / 100.0,
        max_ray_dist_m=max_ray_dist_m,
    )
    elevations = compute_segments_elevation_batch(surface, start_xys, end_xys)

    segments = [
        StreetSegmentRecord(
            start_node=seg.start_node,
            end_node=seg.end_node,
            length_meters=seg.length_meters,
            has_dual_sidewalks=seg.has_dual_sidewalks,
            is_stairs=seg.is_stairs,
            elevation_gain_meters=gain,
            elevation_loss_meters=loss,
            left_horizon_deg=left_h,
            right_horizon_deg=right_h,
        )
        for seg, left_h, right_h, (gain, loss) in zip(
            osm.segments, left_horizons, right_horizons, elevations
        )
    ]

    return encode_city_pack(
        azimuth_bins=azimuth_bins,
        sample_height_cm=sample_height_cm,
        center=osm.center,
        nodes=osm.nodes,
        segments=segments,
        places=osm.places,
    )


def build_city_pack_file_from_real_data(
    *,
    output_path: Path,
    osm_pbf_path: Path,
    dgt_laz_dir: Path | None = None,
    dgt_mdt_dir: Path | None = None,
    dgt_mds_dir: Path | None = None,
    clip_to_lisbon: bool = True,
    cell_size_m: float = 2.0,
    azimuth_bins: int = DEFAULT_AZIMUTH_BINS,
    sample_height_cm: int = DEFAULT_SAMPLE_HEIGHT_CM,
    max_ray_dist_m: float | None = 500.0,
) -> bytes:
    """Compile real OSM + DGT LiDAR sources and write the SWPK v2 City Pack file."""
    payload = build_city_pack_from_real_data(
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
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(payload)
    return payload
