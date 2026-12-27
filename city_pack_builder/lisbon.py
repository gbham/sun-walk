from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

# Approximate Concelho de Lisboa municipal boundary (~100 km^2, north bank of the Tagus).
# Ordered counter-clockwise as (lat, lon) pairs tracing the Tagus riverfront from Algés/Belém
# through Baixa and Parque das Nações to the Trancão mouth, then west along the northern
# municipal border (Moscavide, Lumiar, Carnide, Benfica, Monsanto).
CONCELHO_DE_LISBOA_POLYGON: tuple[tuple[float, float], ...] = (
    (38.6915, -9.2295),  # Algés / Belém riverfront (SW)
    (38.6930, -9.2060),  # Belém
    (38.6990, -9.1770),  # Alcântara
    (38.7050, -9.1450),  # Cais do Sodré
    (38.7065, -9.1365),  # Praça do Comércio
    (38.7125, -9.1220),  # Santa Apolónia
    (38.7380, -9.1015),  # Marvila riverfront
    (38.7700, -9.0915),  # Parque das Nações
    (38.7925, -9.0905),  # Trancão mouth (NE)
    (38.7965, -9.1220),  # Moscavide / Prior Velho border
    (38.7920, -9.1520),  # Ameixoeira / Lumiar north
    (38.7860, -9.1720),  # Lumiar / Odivelas border
    (38.7710, -9.1960),  # Carnide
    (38.7550, -9.2130),  # Benfica
    (38.7340, -9.2260),  # Monsanto west
    (38.7140, -9.2310),  # Algés / Cruz Quebrada border
)

# Bounding box (min_lon, min_lat, max_lon, max_lat) for Protomaps pmtiles extract.
CONCELHO_DE_LISBOA_BBOX: tuple[float, float, float, float] = (
    -9.235,
    38.690,
    -9.088,
    38.798,
)


@dataclass(frozen=True)
class BoundaryFilterStats:
    kept_nodes: int
    dropped_nodes: int
    kept_segments: int
    dropped_segments: int
    kept_places: int
    dropped_places: int
    dropped_lidar_points: int


def is_inside_concelho_de_lisboa(lat: float, lon: float) -> bool:
    """Return True when (lat, lon) lies inside Concelho de Lisboa (north bank of the Tagus)."""
    min_lon, min_lat, max_lon, max_lat = CONCELHO_DE_LISBOA_BBOX
    if not (min_lat <= lat <= max_lat and min_lon <= lon <= max_lon):
        return False

    inside = False
    n = len(CONCELHO_DE_LISBOA_POLYGON)
    for i in range(n):
        lat1, lon1 = CONCELHO_DE_LISBOA_POLYGON[i]
        lat2, lon2 = CONCELHO_DE_LISBOA_POLYGON[(i + 1) % n]
        if (lat1 > lat) != (lat2 > lat):
            intersect_lon = lon1 + (lat - lat1) * (lon2 - lon1) / (lat2 - lat1)
            if lon < intersect_lon:
                inside = not inside
    return inside


def filter_fixture_to_concelho_de_lisboa(
    fixture: Mapping[str, Any],
) -> tuple[dict[str, Any], BoundaryFilterStats]:
    """Clip a city fixture's nodes, segments, places, and geolocated LiDAR points to Concelho de Lisboa."""
    raw_nodes = fixture["nodes"]
    kept_nodes: list[dict[str, Any]] = []
    index_map: dict[int, int] = {}

    for old_idx, node in enumerate(raw_nodes):
        lat = float(node["lat"])
        lon = float(node["lon"])
        if is_inside_concelho_de_lisboa(lat, lon):
            index_map[old_idx] = len(kept_nodes)
            kept_nodes.append(dict(node))

    kept_segments: list[dict[str, Any]] = []
    for seg in fixture["segments"]:
        start_old = int(seg["start_node"])
        end_old = int(seg["end_node"])
        if start_old in index_map and end_old in index_map:
            remapped = dict(seg)
            remapped["start_node"] = index_map[start_old]
            remapped["end_node"] = index_map[end_old]
            kept_segments.append(remapped)

    raw_places = fixture.get("places", ())
    kept_places = [
        dict(place)
        for place in raw_places
        if is_inside_concelho_de_lisboa(float(place["lat"]), float(place["lon"]))
    ]

    raw_lidar = fixture.get("lidar_points", ())
    kept_lidar: list[dict[str, Any]] = []
    dropped_lidar = 0
    for pt in raw_lidar:
        if "lat" in pt and "lon" in pt:
            if is_inside_concelho_de_lisboa(float(pt["lat"]), float(pt["lon"])):
                kept_lidar.append(dict(pt))
            else:
                dropped_lidar += 1
        else:
            kept_lidar.append(dict(pt))

    filtered = dict(fixture)
    filtered["nodes"] = kept_nodes
    filtered["segments"] = kept_segments
    filtered["places"] = kept_places
    if "lidar_points" in fixture:
        filtered["lidar_points"] = kept_lidar

    stats = BoundaryFilterStats(
        kept_nodes=len(kept_nodes),
        dropped_nodes=len(raw_nodes) - len(kept_nodes),
        kept_segments=len(kept_segments),
        dropped_segments=len(fixture["segments"]) - len(kept_segments),
        kept_places=len(kept_places),
        dropped_places=len(raw_places) - len(kept_places),
        dropped_lidar_points=dropped_lidar,
    )
    return filtered, stats
