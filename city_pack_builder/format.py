from __future__ import annotations

from dataclasses import dataclass
import math
import struct
from typing import Literal, NamedTuple, Sequence

CITY_PACK_MAGIC = b"SWPK"
CITY_PACK_VERSION = 2
CITY_PACK_HEADER_BYTES = 32
NODE_RECORD_BYTES = 8
SEGMENT_RECORD_BYTES_V1 = 12
SEGMENT_RECORD_BYTES = 16
PLACE_RECORD_HEADER_BYTES = 12
DEFAULT_SAMPLE_HEIGHT_CM = 160

SEGMENT_FLAG_DUAL_SIDEWALKS = 1 << 0
SEGMENT_FLAG_IS_STAIRS = 1 << 1

COORD_SCALE = 1_000_000
LENGTH_SCALE = 10  # decimeters

PlaceCategory = Literal["street", "square", "transit", "landmark", "miradouro"]

PLACE_CATEGORIES: tuple[PlaceCategory, ...] = (
    "street",
    "square",
    "transit",
    "landmark",
    "miradouro",
)
PLACE_CATEGORY_TO_CODE: dict[str, int] = {
    category: idx for idx, category in enumerate(PLACE_CATEGORIES)
}

HEADER_STRUCT = struct.Struct("<4sHHIIiiHHI")
NODE_STRUCT = struct.Struct("<ii")
SEGMENT_V1_STRUCT = struct.Struct("<IIHH")
SEGMENT_V2_STRUCT = struct.Struct("<IIHHHH")
PLACE_HEADER_STRUCT = struct.Struct("<iiBBH")


@dataclass(frozen=True)
class GeoPoint:
    lat: float
    lon: float


@dataclass(frozen=True)
class PlaceEntry:
    name: str
    category: PlaceCategory
    lat: float
    lon: float


@dataclass(frozen=True)
class StreetSegmentRecord:
    start_node: int
    end_node: int
    length_meters: float
    has_dual_sidewalks: bool
    is_stairs: bool
    elevation_gain_meters: float
    elevation_loss_meters: float
    left_horizon_deg: list[float]
    right_horizon_deg: list[float]


@dataclass(frozen=True)
class CityPackData:
    version: int
    azimuth_bins: int
    sample_height_cm: int
    center: GeoPoint
    nodes: list[GeoPoint]
    segments: list[StreetSegmentRecord]
    places: list[PlaceEntry]


def _round_half_up(value: float) -> int:
    """Match JS Math.round() for consistent cross-language quantization."""
    return int(math.floor(value + 0.5))


def encode_horizon_byte(angle_deg: float) -> int:
    clamped = max(0.0, min(90.0, angle_deg))
    return _round_half_up((clamped / 90.0) * 255.0)


def decode_horizon_byte(byte_value: int) -> float:
    return (byte_value / 255.0) * 90.0


def _encode_decimeters(meters: float) -> int:
    return max(0, min(65535, _round_half_up(meters * LENGTH_SCALE)))


def encode_city_pack(
    *,
    azimuth_bins: int,
    center: GeoPoint,
    nodes: Sequence[GeoPoint],
    segments: Sequence[StreetSegmentRecord],
    places: Sequence[PlaceEntry] = (),
    sample_height_cm: int = DEFAULT_SAMPLE_HEIGHT_CM,
) -> bytes:
    if not (1 <= azimuth_bins <= 65535):
        raise ValueError(f"azimuth_bins must be 1..65535, got {azimuth_bins}")

    encoded_names: list[bytes] = []
    for idx, place in enumerate(places):
        if place.category not in PLACE_CATEGORY_TO_CODE:
            raise ValueError(f"Place {idx} has unknown category {place.category!r}")
        name_bytes = place.name.encode("utf-8")
        if len(name_bytes) > 65535:
            raise ValueError(f"Place {idx} name exceeds 65535 UTF-8 bytes")
        encoded_names.append(name_bytes)

    parts: list[bytes] = [
        HEADER_STRUCT.pack(
            CITY_PACK_MAGIC,
            CITY_PACK_VERSION,
            azimuth_bins,
            len(nodes),
            len(segments),
            _round_half_up(center.lat * COORD_SCALE),
            _round_half_up(center.lon * COORD_SCALE),
            sample_height_cm,
            0,
            len(places),
        )
    ]

    for node in nodes:
        parts.append(
            NODE_STRUCT.pack(
                _round_half_up(node.lat * COORD_SCALE),
                _round_half_up(node.lon * COORD_SCALE),
            )
        )

    for idx, seg in enumerate(segments):
        if seg.start_node < 0 or seg.start_node >= len(nodes):
            raise ValueError(f"Segment {idx} start_node out of range: {seg.start_node}")
        if seg.end_node < 0 or seg.end_node >= len(nodes):
            raise ValueError(f"Segment {idx} end_node out of range: {seg.end_node}")
        if len(seg.left_horizon_deg) != azimuth_bins or len(seg.right_horizon_deg) != azimuth_bins:
            raise ValueError(
                f"Segment {idx} horizon arrays must each have {azimuth_bins} bins"
            )
        flags = 0
        if seg.has_dual_sidewalks:
            flags |= SEGMENT_FLAG_DUAL_SIDEWALKS
        if seg.is_stairs:
            flags |= SEGMENT_FLAG_IS_STAIRS

        parts.append(
            SEGMENT_V2_STRUCT.pack(
                seg.start_node,
                seg.end_node,
                _encode_decimeters(seg.length_meters),
                flags,
                _encode_decimeters(seg.elevation_gain_meters),
                _encode_decimeters(seg.elevation_loss_meters),
            )
        )

    horizons = bytearray(len(segments) * 2 * azimuth_bins)
    cursor = 0
    for seg in segments:
        for angle in seg.left_horizon_deg:
            horizons[cursor] = encode_horizon_byte(angle)
            cursor += 1
        for angle in seg.right_horizon_deg:
            horizons[cursor] = encode_horizon_byte(angle)
            cursor += 1
    parts.append(bytes(horizons))

    for place, name_bytes in zip(places, encoded_names):
        parts.append(
            PLACE_HEADER_STRUCT.pack(
                _round_half_up(place.lat * COORD_SCALE),
                _round_half_up(place.lon * COORD_SCALE),
                PLACE_CATEGORY_TO_CODE[place.category],
                0,
                len(name_bytes),
            )
        )
        parts.append(name_bytes)

    return b"".join(parts)


class _RawSegmentHeader(NamedTuple):
    start_node: int
    end_node: int
    length_dm: int
    flags: int
    gain_dm: int
    loss_dm: int


def decode_city_pack(payload: bytes) -> CityPackData:
    if len(payload) < CITY_PACK_HEADER_BYTES:
        raise ValueError("City Pack buffer is smaller than 32-byte header")

    (
        magic,
        version,
        azimuth_bins,
        node_count,
        segment_count,
        center_lat_e6,
        center_lon_e6,
        sample_height_cm,
        _header_flags,
        raw_place_count,
    ) = HEADER_STRUCT.unpack_from(payload, 0)

    if magic != CITY_PACK_MAGIC:
        raise ValueError(f"Invalid City Pack magic: {magic!r}")
    if version not in (1, CITY_PACK_VERSION):
        raise ValueError(f"Unsupported City Pack version: {version}")
    if azimuth_bins < 1:
        raise ValueError("City Pack azimuth_bins must be at least 1")

    place_count = raw_place_count if version >= 2 else 0
    segment_bytes = SEGMENT_RECORD_BYTES if version >= 2 else SEGMENT_RECORD_BYTES_V1
    fixed_bytes = (
        CITY_PACK_HEADER_BYTES
        + node_count * NODE_RECORD_BYTES
        + segment_count * segment_bytes
        + segment_count * 2 * azimuth_bins
    )
    if len(payload) < fixed_bytes:
        raise ValueError(
            f"City Pack size mismatch: expected at least {fixed_bytes} bytes, got {len(payload)}"
        )

    offset = CITY_PACK_HEADER_BYTES
    nodes: list[GeoPoint] = []
    for _ in range(node_count):
        lat_e6, lon_e6 = NODE_STRUCT.unpack_from(payload, offset)
        nodes.append(GeoPoint(lat=lat_e6 / COORD_SCALE, lon=lon_e6 / COORD_SCALE))
        offset += NODE_RECORD_BYTES

    raw_segments: list[_RawSegmentHeader] = []
    for _ in range(segment_count):
        if version >= 2:
            start_node, end_node, length_dm, flags, gain_dm, loss_dm = (
                SEGMENT_V2_STRUCT.unpack_from(payload, offset)
            )
        else:
            start_node, end_node, length_dm, flags = SEGMENT_V1_STRUCT.unpack_from(
                payload, offset
            )
            gain_dm = 0
            loss_dm = 0
        raw_segments.append(
            _RawSegmentHeader(start_node, end_node, length_dm, flags, gain_dm, loss_dm)
        )
        offset += segment_bytes

    segments: list[StreetSegmentRecord] = []
    for seg_header in raw_segments:
        left = [
            decode_horizon_byte(payload[offset + i]) for i in range(azimuth_bins)
        ]
        offset += azimuth_bins
        right = [
            decode_horizon_byte(payload[offset + i]) for i in range(azimuth_bins)
        ]
        offset += azimuth_bins
        segments.append(
            StreetSegmentRecord(
                start_node=seg_header.start_node,
                end_node=seg_header.end_node,
                length_meters=seg_header.length_dm / LENGTH_SCALE,
                has_dual_sidewalks=(seg_header.flags & SEGMENT_FLAG_DUAL_SIDEWALKS) != 0,
                is_stairs=(seg_header.flags & SEGMENT_FLAG_IS_STAIRS) != 0,
                elevation_gain_meters=seg_header.gain_dm / LENGTH_SCALE,
                elevation_loss_meters=seg_header.loss_dm / LENGTH_SCALE,
                left_horizon_deg=left,
                right_horizon_deg=right,
            )
        )

    places: list[PlaceEntry] = []
    for idx in range(place_count):
        if offset + PLACE_RECORD_HEADER_BYTES > len(payload):
            raise ValueError(f"City Pack truncated inside place record {idx}")
        lat_e6, lon_e6, category_code, _reserved, name_len = (
            PLACE_HEADER_STRUCT.unpack_from(payload, offset)
        )
        if category_code >= len(PLACE_CATEGORIES):
            raise ValueError(f"Unknown place category code: {category_code}")
        offset += PLACE_RECORD_HEADER_BYTES
        if offset + name_len > len(payload):
            raise ValueError(f"City Pack truncated inside place {idx} name")
        name = payload[offset : offset + name_len].decode("utf-8")
        offset += name_len
        places.append(
            PlaceEntry(
                name=name,
                category=PLACE_CATEGORIES[category_code],
                lat=lat_e6 / COORD_SCALE,
                lon=lon_e6 / COORD_SCALE,
            )
        )

    if offset != len(payload):
        raise ValueError(
            f"City Pack size mismatch: parsed {offset} bytes, got {len(payload)}"
        )

    return CityPackData(
        version=version,
        azimuth_bins=azimuth_bins,
        sample_height_cm=sample_height_cm,
        center=GeoPoint(
            lat=center_lat_e6 / COORD_SCALE,
            lon=center_lon_e6 / COORD_SCALE,
        ),
        nodes=nodes,
        segments=segments,
        places=places,
    )
