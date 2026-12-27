from __future__ import annotations

from dataclasses import dataclass
import json
import math
from pathlib import Path
from typing import Literal, Sequence

from city_pack_builder.format import CityPackData, GeoPoint
from city_pack_builder.solar import (
    MIN_SUNLIT_ELEVATION_DEG,
    azimuth_to_bin,
    compute_solar_position,
)
from city_pack_builder.surface import METERS_PER_DEG_LAT

SunState = Literal["sunlit", "shade"]
SidewalkTarget = Literal["left", "right", "center"]

DEFAULT_MIN_BENCHMARK_ACCURACY = 0.85
DEFAULT_MAX_MATCH_DISTANCE_M = 50.0


@dataclass(frozen=True)
class PhotoObservation:
    id: str
    location_name: str
    lat: float
    lon: float
    timestamp_utc: str
    sidewalk: SidewalkTarget
    expected_state: SunState
    notes: str = ""


@dataclass(frozen=True)
class PhotoBenchmarkResult:
    observation_id: str
    location_name: str
    segment_id: int
    distance_m: float
    solar_azimuth_deg: float
    solar_elevation_deg: float
    horizon_deg: float
    predicted_state: SunState
    expected_state: SunState
    matched: bool


@dataclass(frozen=True)
class BenchmarkReport:
    total: int
    correct: int
    accuracy: float
    min_accuracy: float
    passed: bool
    results: tuple[PhotoBenchmarkResult, ...]


def load_photo_benchmark(path: Path) -> list[PhotoObservation]:
    """Load timestamped, geotagged street photo observations from a JSON file."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    entries = raw["observations"] if isinstance(raw, dict) else raw
    observations: list[PhotoObservation] = []
    for item in entries:
        sidewalk = str(item.get("sidewalk", "center"))
        if sidewalk not in ("left", "right", "center"):
            raise ValueError(f"Unsupported sidewalk target: {sidewalk!r}")
        expected = str(item["expected_state"])
        if expected not in ("sunlit", "shade"):
            raise ValueError(f"Unsupported expected_state: {expected!r}")
        observations.append(
            PhotoObservation(
                id=str(item["id"]),
                location_name=str(item["location_name"]),
                lat=float(item["lat"]),
                lon=float(item["lon"]),
                timestamp_utc=str(item["timestamp_utc"]),
                sidewalk=sidewalk,  # type: ignore[arg-type]
                expected_state=expected,  # type: ignore[arg-type]
                notes=str(item.get("notes", "")),
            )
        )
    return observations


def _point_to_segment_distance_m(
    point: GeoPoint, start: GeoPoint, end: GeoPoint
) -> float:
    meters_per_deg_lon = METERS_PER_DEG_LAT * math.cos(math.radians(point.lat))
    sx = (start.lon - point.lon) * meters_per_deg_lon
    sy = (start.lat - point.lat) * METERS_PER_DEG_LAT
    ex = (end.lon - point.lon) * meters_per_deg_lon
    ey = (end.lat - point.lat) * METERS_PER_DEG_LAT

    vx = ex - sx
    vy = ey - sy
    length_sq = vx * vx + vy * vy
    if length_sq == 0.0:
        return math.hypot(sx, sy)

    t = max(0.0, min(1.0, -(sx * vx + sy * vy) / length_sq))
    closest_x = sx + t * vx
    closest_y = sy + t * vy
    return math.hypot(closest_x, closest_y)


def _find_nearest_segment(
    pack: CityPackData, lat: float, lon: float
) -> tuple[int, float]:
    if not pack.segments:
        raise ValueError("City Pack contains no Street Segments to benchmark")
    target = GeoPoint(lat=lat, lon=lon)
    best_id = -1
    best_dist = math.inf
    for seg_id, seg in enumerate(pack.segments):
        dist = _point_to_segment_distance_m(
            target, pack.nodes[seg.start_node], pack.nodes[seg.end_node]
        )
        if dist < best_dist:
            best_dist = dist
            best_id = seg_id
    return best_id, best_dist


def evaluate_photo_benchmark(
    pack: CityPackData,
    observations: Sequence[PhotoObservation],
    *,
    min_accuracy: float = DEFAULT_MIN_BENCHMARK_ACCURACY,
    max_match_distance_m: float = DEFAULT_MAX_MATCH_DISTANCE_M,
) -> BenchmarkReport:
    """Compare compiled City Pack Sunlit/Shade predictions against geotagged street photos."""
    if not observations:
        raise ValueError("Photo benchmark must include at least one observation")

    results: list[PhotoBenchmarkResult] = []
    correct = 0

    for obs in observations:
        seg_id, dist_m = _find_nearest_segment(pack, obs.lat, obs.lon)
        if dist_m > max_match_distance_m:
            raise ValueError(
                f"Observation {obs.id} ({obs.location_name}) is {dist_m:.1f} m from "
                f"nearest Street Segment (max {max_match_distance_m:.1f} m)"
            )

        solar = compute_solar_position(obs.timestamp_utc, obs.lat, obs.lon)
        bin_idx = azimuth_to_bin(solar.azimuth_deg, pack.azimuth_bins)
        seg = pack.segments[seg_id]

        if obs.sidewalk == "left":
            horizon_deg = seg.left_horizon_deg[bin_idx]
        elif obs.sidewalk == "right":
            horizon_deg = seg.right_horizon_deg[bin_idx]
        else:
            horizon_deg = min(
                seg.left_horizon_deg[bin_idx], seg.right_horizon_deg[bin_idx]
            )

        is_sunlit = (
            solar.elevation_deg >= MIN_SUNLIT_ELEVATION_DEG
            and solar.elevation_deg > horizon_deg
        )
        predicted: SunState = "sunlit" if is_sunlit else "shade"
        matched = predicted == obs.expected_state
        if matched:
            correct += 1

        results.append(
            PhotoBenchmarkResult(
                observation_id=obs.id,
                location_name=obs.location_name,
                segment_id=seg_id,
                distance_m=dist_m,
                solar_azimuth_deg=solar.azimuth_deg,
                solar_elevation_deg=solar.elevation_deg,
                horizon_deg=horizon_deg,
                predicted_state=predicted,
                expected_state=obs.expected_state,
                matched=matched,
            )
        )

    total = len(observations)
    accuracy = correct / total
    return BenchmarkReport(
        total=total,
        correct=correct,
        accuracy=accuracy,
        min_accuracy=min_accuracy,
        passed=accuracy >= min_accuracy,
        results=tuple(results),
    )
