from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

from city_pack_builder.format import GeoPoint, PlaceCategory, PlaceEntry
from city_pack_builder.lisbon import is_inside_concelho_de_lisboa

EARTH_RADIUS_M = 6_371_000.0
DEFAULT_LISBON_CENTER = GeoPoint(lat=38.7167, lon=-9.1390)

# Minimum estimated street width (meters) to sample left and right sidewalks separately (ADR 0002)
DUAL_SIDEWALK_MIN_WIDTH_M = 8.0
MIN_SIDEWALK_OFFSET_M = 2.5
MAX_SIDEWALK_OFFSET_M = 10.0

EXCLUDED_HIGHWAYS = frozenset(
    {
        "motorway",
        "motorway_link",
        "trunk",
        "trunk_link",
        "bus_guideway",
        "escape",
        "raceway",
        "proposed",
        "construction",
        "abandoned",
        "razed",
        "demolished",
        "elevator",
    }
)

WALKABLE_HIGHWAYS = frozenset(
    {
        "footway",
        "pedestrian",
        "path",
        "steps",
        "living_street",
        "residential",
        "unclassified",
        "tertiary",
        "tertiary_link",
        "secondary",
        "secondary_link",
        "primary",
        "primary_link",
        "service",
        "track",
        "corridor",
        "bridleway",
        "road",
    }
)

SINGLE_CENTERLINE_HIGHWAYS = frozenset(
    {"footway", "path", "steps", "corridor", "track"}
)

DEFAULT_DUAL_OFFSET_BY_HIGHWAY: dict[str, float] = {
    "primary": 6.5,
    "primary_link": 6.0,
    "secondary": 5.5,
    "secondary_link": 5.0,
    "tertiary": 4.5,
    "tertiary_link": 4.0,
}

DISALLOWED_ACCESS = frozenset({"no", "private", "military", "customers"})
DISALLOWED_FOOT = frozenset({"no", "private", "use_sidepath"})
ALLOWED_FOOT = frozenset({"yes", "designated", "permissive", "destination"})
EXCLUDED_SERVICE = frozenset({"driveway", "parking_aisle", "emergency_access"})

_NUMBER_RE = re.compile(r"([0-9]+(?:[.,][0-9]+)?)")

_SQUARE_NAME_PREFIXES = ("praça ", "praca ", "largo ", "rossio", "campo ")


@dataclass(frozen=True)
class OsmSegment:
    start_node: int
    end_node: int
    length_meters: float
    has_dual_sidewalks: bool
    sidewalk_offset_m: float
    is_stairs: bool


@dataclass(frozen=True)
class OsmIngestResult:
    center: GeoPoint
    nodes: list[GeoPoint]
    segments: list[OsmSegment]
    places: list[PlaceEntry]
    building_footprints: list[list[tuple[float, float]]]


def _haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi * 0.5) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda * 0.5) ** 2
    )
    return 2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def parse_width_meters(raw_width: str | None) -> float | None:
    """Parse an OSM width tag (e.g. '12', '12.5 m', '10,5m') into meters."""
    if not raw_width:
        return None
    match = _NUMBER_RE.search(raw_width)
    if not match:
        return None
    value = float(match.group(1).replace(",", "."))
    if value <= 0.0 or not math.isfinite(value):
        return None
    return value


def parse_lanes(raw_lanes: str | None) -> int | None:
    """Parse an OSM lanes tag into an integer count."""
    if not raw_lanes:
        return None
    match = _NUMBER_RE.search(raw_lanes)
    if not match:
        return None
    value = int(round(float(match.group(1).replace(",", "."))))
    return value if value > 0 else None


def is_walkable_way(tags: Mapping[str, str]) -> bool:
    """Return True when an OSM way represents a public walkable street, path, or stairs."""
    highway = tags.get("highway", "").strip().lower()
    if not highway or highway in EXCLUDED_HIGHWAYS:
        return False

    foot = tags.get("foot", "").strip().lower()
    if foot in DISALLOWED_FOOT:
        return False

    if highway == "cycleway":
        return foot in ALLOWED_FOOT

    if highway not in WALKABLE_HIGHWAYS:
        return False

    access = tags.get("access", "").strip().lower()
    if access in DISALLOWED_ACCESS and foot not in ALLOWED_FOOT:
        return False

    service = tags.get("service", "").strip().lower()
    if highway == "service" and service in EXCLUDED_SERVICE and foot not in ALLOWED_FOOT:
        return False

    return True


def estimate_sidewalk_geometry(tags: Mapping[str, str]) -> tuple[bool, float]:
    """Estimate whether a walkable way has dual sidewalks and its lateral offset in meters (ADR 0002)."""
    highway = tags.get("highway", "").strip().lower()
    if highway in SINGLE_CENTERLINE_HIGHWAYS:
        return False, 0.0

    sidewalk_tag = tags.get("sidewalk", "").strip().lower()
    sidewalk_none = sidewalk_tag in {"no", "none", "separate"}
    sidewalk_left = tags.get("sidewalk:left", "").strip().lower()
    sidewalk_right = tags.get("sidewalk:right", "").strip().lower()
    sidewalk_both = sidewalk_tag in {"both", "yes"} or (
        bool(sidewalk_left)
        and bool(sidewalk_right)
        and sidewalk_left not in {"no", "none", "separate"}
        and sidewalk_right not in {"no", "none", "separate"}
    )

    width_m = parse_width_meters(tags.get("width"))
    if width_m is not None:
        if width_m >= DUAL_SIDEWALK_MIN_WIDTH_M and not sidewalk_none:
            offset = min(
                MAX_SIDEWALK_OFFSET_M,
                max(MIN_SIDEWALK_OFFSET_M, width_m * 0.4),
            )
            return True, round(offset, 2)
        return False, 0.0

    if sidewalk_none:
        return False, 0.0

    lanes = parse_lanes(tags.get("lanes"))
    if lanes is not None and lanes >= 2:
        estimated_width = lanes * 3.2 + 3.0
        offset = min(
            MAX_SIDEWALK_OFFSET_M,
            max(MIN_SIDEWALK_OFFSET_M, estimated_width * 0.4),
        )
        return True, round(offset, 2)

    if highway in DEFAULT_DUAL_OFFSET_BY_HIGHWAY:
        return True, DEFAULT_DUAL_OFFSET_BY_HIGHWAY[highway]

    if highway in {"residential", "unclassified"} and sidewalk_both:
        return True, 3.8

    return False, 0.0


def classify_place_tags(tags: Mapping[str, str]) -> PlaceCategory | None:
    """Classify an OSM node or non-street way into a Sun Walk PlaceCategory, or None."""
    name = tags.get("name", "").strip()
    if not name:
        return None

    lower_name = name.casefold()
    tourism = tags.get("tourism", "").strip().lower()
    place = tags.get("place", "").strip().lower()
    railway = tags.get("railway", "").strip().lower()
    public_transport = tags.get("public_transport", "").strip().lower()
    amenity = tags.get("amenity", "").strip().lower()
    historic = tags.get("historic", "").strip().lower()
    highway = tags.get("highway", "").strip().lower()

    if tourism == "viewpoint" or "miradouro" in lower_name:
        return "miradouro"

    if (
        place == "square"
        or (highway == "pedestrian" and tags.get("area", "").strip().lower() == "yes")
        or lower_name.startswith(_SQUARE_NAME_PREFIXES)
    ):
        return "square"

    if (
        railway in {"station", "halt", "tram_stop", "subway_entrance"}
        or public_transport in {"station", "stop_position"}
        or amenity == "ferry_terminal"
    ):
        return "transit"

    if (
        tourism in {"attraction", "museum", "monument", "gallery", "castle"}
        or historic in {"monument", "castle", "memorial", "palace", "ruins", "fort"}
        or amenity in {"theatre", "arts_centre", "place_of_worship"}
    ):
        return "landmark"

    return None


def _import_osmium() -> Any:
    try:
        import osmium
    except ImportError as exc:
        raise ImportError(
            "osmium is required for OSM .osm.pbf ingestion. "
            "Install optional ingest dependencies with: pip install -e '.[ingest]'"
        ) from exc
    return osmium


def _tags_to_dict(osm_tags: Any) -> dict[str, str]:
    return {t.k: t.v for t in osm_tags}


def _stitch_outer_rings(way_refs_list: Sequence[Sequence[int]]) -> list[list[int]]:
    """Stitch one or more OSM outer way node-ref sequences into closed rings."""
    rings: list[list[int]] = []
    open_chains: list[list[int]] = []
    for refs in way_refs_list:
        if len(refs) < 2:
            continue
        if refs[0] == refs[-1] and len(refs) >= 4:
            rings.append(list(refs))
        else:
            open_chains.append(list(refs))

    while open_chains:
        chain = open_chains.pop(0)
        progressed = True
        while progressed and chain[0] != chain[-1]:
            progressed = False
            for idx, other in enumerate(open_chains):
                if other[0] == chain[-1]:
                    chain.extend(other[1:])
                    open_chains.pop(idx)
                    progressed = True
                    break
                if other[-1] == chain[-1]:
                    chain.extend(reversed(other[:-1]))
                    open_chains.pop(idx)
                    progressed = True
                    break
                if other[-1] == chain[0]:
                    chain = other[:-1] + chain
                    open_chains.pop(idx)
                    progressed = True
                    break
                if other[0] == chain[0]:
                    chain = list(reversed(other[1:])) + chain
                    open_chains.pop(idx)
                    progressed = True
                    break
        if len(chain) >= 4 and chain[0] == chain[-1]:
            rings.append(chain)

    return rings


def ingest_osm_pbf(
    pbf_path: Path,
    *,
    clip_to_lisbon: bool = True,
    extract_buildings: bool = True,
) -> OsmIngestResult:
    """Read an OSM .osm.pbf (or .osm) file and extract the pedestrian graph, gazetteer, and buildings."""
    if not pbf_path.exists():
        raise FileNotFoundError(f"OSM file not found: {pbf_path}")

    osmium = _import_osmium()

    walkable_ways: list[tuple[list[int], bool, bool, float, str | None]] = []
    building_way_refs: list[list[int]] = []
    multipolygon_outer_way_ids: list[list[int]] = []
    needed_mp_way_ids: set[int] = set()
    place_way_refs: list[tuple[str, PlaceCategory, list[int]]] = []
    node_way_count: dict[int, int] = {}
    needed_node_ids: set[int] = set()

    if extract_buildings:
        class _RelationScanner(osmium.SimpleHandler):
            def relation(self, r: Any) -> None:
                tags = _tags_to_dict(r.tags)
                if tags.get("type", "").strip().lower() != "multipolygon":
                    return
                bldg = tags.get("building", "").strip().lower()
                if not bldg or bldg in {"no", "false"}:
                    return
                outer_ids = [
                    m.ref
                    for m in r.members
                    if m.type == "w" and m.role in {"outer", ""}
                ]
                if outer_ids:
                    multipolygon_outer_way_ids.append(outer_ids)
                    needed_mp_way_ids.update(outer_ids)

        _RelationScanner().apply_file(str(pbf_path))

    mp_way_refs: dict[int, list[int]] = {}

    class _WayScanner(osmium.SimpleHandler):
        def way(self, w: Any) -> None:
            if len(w.nodes) < 2:
                return
            tags = _tags_to_dict(w.tags)
            refs = [n.ref for n in w.nodes]

            if is_walkable_way(tags):
                is_stairs = tags.get("highway", "").strip().lower() == "steps"
                has_dual, offset_m = estimate_sidewalk_geometry(tags)
                name = tags.get("name", "").strip() or None
                walkable_ways.append((refs, is_stairs, has_dual, offset_m, name))
                for nid in refs:
                    node_way_count[nid] = node_way_count.get(nid, 0) + 1
                    needed_node_ids.add(nid)

            if extract_buildings:
                if w.id in needed_mp_way_ids:
                    mp_way_refs[w.id] = refs
                    needed_node_ids.update(refs)
                bldg = tags.get("building", "").strip().lower()
                if bldg and bldg not in {"no", "false"} and len(refs) >= 4 and refs[0] == refs[-1]:
                    building_way_refs.append(refs)
                    needed_node_ids.update(refs)

            category = classify_place_tags(tags)
            if category is not None:
                place_name = tags["name"].strip()
                place_way_refs.append((place_name, category, refs))
                needed_node_ids.update(refs)

    _WayScanner().apply_file(str(pbf_path))

    # Assemble multipolygon building outer rings from member ways
    for outer_ids in multipolygon_outer_way_ids:
        segments_refs = [mp_way_refs[wid] for wid in outer_ids if wid in mp_way_refs]
        for ring_refs in _stitch_outer_rings(segments_refs):
            if len(ring_refs) >= 4:
                building_way_refs.append(ring_refs)

    node_coords: dict[int, tuple[float, float]] = {}
    raw_places: list[PlaceEntry] = []

    def _in_bounds(lat: float, lon: float) -> bool:
        return is_inside_concelho_de_lisboa(lat, lon) if clip_to_lisbon else True

    class _NodeCollector(osmium.SimpleHandler):
        def node(self, n: Any) -> None:
            if not n.location.valid():
                return
            lat = n.location.lat
            lon = n.location.lon
            if n.id in needed_node_ids:
                node_coords[n.id] = (lat, lon)

            if len(n.tags) > 0:
                tags = _tags_to_dict(n.tags)
                category = classify_place_tags(tags)
                if category is not None and _in_bounds(lat, lon):
                    raw_places.append(
                        PlaceEntry(
                            name=tags["name"].strip(),
                            category=category,
                            lat=lat,
                            lon=lon,
                        )
                    )

    _NodeCollector().apply_file(str(pbf_path))

    # Build graph nodes and split ways at intersections
    osm_id_to_idx: dict[int, int] = {}
    nodes: list[GeoPoint] = []
    segments: list[OsmSegment] = []
    street_coords: dict[str, list[tuple[float, float]]] = {}

    def _get_or_add_node(osm_id: int, lat: float, lon: float) -> int:
        idx = osm_id_to_idx.get(osm_id)
        if idx is None:
            idx = len(nodes)
            osm_id_to_idx[osm_id] = idx
            nodes.append(GeoPoint(lat=lat, lon=lon))
        return idx

    for refs, is_stairs, has_dual, offset_m, name in walkable_ways:
        # Split into contiguous chains of resolved nodes, then split at intersections.
        chain: list[int] = []
        chains: list[list[int]] = []
        for nid in refs:
            if nid in node_coords:
                chain.append(nid)
            else:
                if len(chain) >= 2:
                    chains.append(chain)
                chain = []
        if len(chain) >= 2:
            chains.append(chain)

        for valid_chain in chains:
            split_indices = [0]
            for i in range(1, len(valid_chain) - 1):
                if node_way_count.get(valid_chain[i], 0) >= 2:
                    split_indices.append(i)
            # Closed loop with no intermediate intersections: split at midpoint so it isn't dropped
            if (
                len(split_indices) == 1
                and valid_chain[0] == valid_chain[-1]
                and len(valid_chain) >= 3
            ):
                split_indices.append(len(valid_chain) // 2)
            split_indices.append(len(valid_chain) - 1)

            for s_idx, e_idx in zip(split_indices, split_indices[1:]):
                sub_refs = valid_chain[s_idx : e_idx + 1]
                start_osm = sub_refs[0]
                end_osm = sub_refs[-1]
                if start_osm == end_osm:
                    continue

                start_lat, start_lon = node_coords[start_osm]
                end_lat, end_lon = node_coords[end_osm]
                if not (_in_bounds(start_lat, start_lon) and _in_bounds(end_lat, end_lon)):
                    continue

                length_m = 0.0
                for a_id, b_id in zip(sub_refs, sub_refs[1:]):
                    a_lat, a_lon = node_coords[a_id]
                    b_lat, b_lon = node_coords[b_id]
                    length_m += _haversine_meters(a_lat, a_lon, b_lat, b_lon)

                if length_m < 0.5:
                    continue

                start_node = _get_or_add_node(start_osm, start_lat, start_lon)
                end_node = _get_or_add_node(end_osm, end_lat, end_lon)
                segments.append(
                    OsmSegment(
                        start_node=start_node,
                        end_node=end_node,
                        length_meters=length_m,
                        has_dual_sidewalks=has_dual,
                        sidewalk_offset_m=offset_m,
                        is_stairs=is_stairs,
                    )
                )

                if name:
                    mid_lat = (start_lat + end_lat) * 0.5
                    mid_lon = (start_lon + end_lon) * 0.5
                    street_coords.setdefault(name, []).append((mid_lat, mid_lon))

    # Add way-based places (squares, landmarks, miradouros, transit)
    for place_name, category, refs in place_way_refs:
        pts = [node_coords[nid] for nid in refs if nid in node_coords]
        if not pts:
            continue
        avg_lat = sum(p[0] for p in pts) / len(pts)
        avg_lon = sum(p[1] for p in pts) / len(pts)
        if _in_bounds(avg_lat, avg_lon):
            raw_places.append(
                PlaceEntry(name=place_name, category=category, lat=avg_lat, lon=avg_lon)
            )

    # Deduplicate non-street places first so squares/miradouros aren't duplicated as streets
    deduped: dict[tuple[PlaceCategory, str], PlaceEntry] = {}
    specific_names: set[str] = set()
    for entry in raw_places:
        norm = entry.name.casefold()
        key = (entry.category, norm)
        if key not in deduped:
            deduped[key] = entry
            if entry.category != "street":
                specific_names.add(norm)

    # Add named streets to gazetteer (skip names already classified as square/landmark/etc.)
    for street_name, pts in street_coords.items():
        norm = street_name.casefold()
        if norm in specific_names:
            continue
        mid_lat = sum(p[0] for p in pts) / len(pts)
        mid_lon = sum(p[1] for p in pts) / len(pts)
        if _in_bounds(mid_lat, mid_lon):
            key = ("street", norm)
            if key not in deduped:
                deduped[key] = PlaceEntry(
                    name=street_name, category="street", lat=mid_lat, lon=mid_lon
                )

    places = sorted(deduped.values(), key=lambda p: (p.category, p.name.casefold()))

    # Resolve building footprints clipped to boundary
    building_footprints: list[list[tuple[float, float]]] = []
    for refs in building_way_refs:
        ring = [node_coords[nid] for nid in refs if nid in node_coords]
        if len(ring) < 4:
            continue
        if ring[0] != ring[-1]:
            ring.append(ring[0])
        centroid_lat = sum(p[0] for p in ring[:-1]) / (len(ring) - 1)
        centroid_lon = sum(p[1] for p in ring[:-1]) / (len(ring) - 1)
        if _in_bounds(centroid_lat, centroid_lon):
            building_footprints.append(ring)

    if nodes:
        center = GeoPoint(
            lat=sum(n.lat for n in nodes) / len(nodes),
            lon=sum(n.lon for n in nodes) / len(nodes),
        )
    else:
        center = DEFAULT_LISBON_CENTER

    return OsmIngestResult(
        center=center,
        nodes=nodes,
        segments=segments,
        places=places,
        building_footprints=building_footprints,
    )
