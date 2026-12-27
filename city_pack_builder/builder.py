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
