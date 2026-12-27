from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import math

DEG_TO_RAD = math.pi / 180.0
RAD_TO_DEG = 180.0 / math.pi
SECONDS_PER_DAY = 86_400.0
UNIX_EPOCH_JULIAN_DAY = 2440587.5
J2000_JULIAN_DAY = 2451545.0

MIN_SUNLIT_ELEVATION_DEG = 3.0


@dataclass(frozen=True)
class SolarPosition:
    """Topocentric solar position (azimuth clockwise from North, elevation above horizon)."""

    azimuth_deg: float
    elevation_deg: float


def parse_utc_timestamp_seconds(timestamp_utc: str) -> float:
    """Parse an ISO-8601 UTC timestamp into Unix epoch seconds."""
    normalized = timestamp_utc.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def compute_solar_position(
    timestamp_utc: str, lat_deg: float, lon_deg: float
) -> SolarPosition:
    """Compute NOAA/Meeus solar azimuth and elevation matching src/planner/solar.ts."""
    epoch_seconds = parse_utc_timestamp_seconds(timestamp_utc)
    jd = epoch_seconds / SECONDS_PER_DAY + UNIX_EPOCH_JULIAN_DAY
    jc = (jd - J2000_JULIAN_DAY) / 36525.0

    mean_long_deg = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360.0
    mean_anomaly_deg = 357.52911 + jc * (35999.05029 - 0.0001537 * jc)
    mean_anomaly_rad = mean_anomaly_deg * DEG_TO_RAD

    eccent = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
    sun_eq_of_ctr = (
        math.sin(mean_anomaly_rad) * (1.914602 - jc * (0.004817 + 0.000014 * jc))
        + math.sin(2.0 * mean_anomaly_rad) * (0.019993 - 0.000101 * jc)
        + math.sin(3.0 * mean_anomaly_rad) * 0.000289
    )

    sun_true_long_deg = mean_long_deg + sun_eq_of_ctr
    omega_deg = 125.04 - 1934.136 * jc
    sun_app_long_rad = (
        sun_true_long_deg - 0.00569 - 0.00478 * math.sin(omega_deg * DEG_TO_RAD)
    ) * DEG_TO_RAD

    mean_obliq_deg = (
        23.0
        + (26.0 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60.0)
        / 60.0
    )
    obliq_corr_rad = (
        mean_obliq_deg + 0.00256 * math.cos(omega_deg * DEG_TO_RAD)
    ) * DEG_TO_RAD

    sin_decl = math.sin(obliq_corr_rad) * math.sin(sun_app_long_rad)
    decl_rad = math.asin(sin_decl)

    var_y = math.tan(obliq_corr_rad / 2.0) ** 2
    mean_long_rad = mean_long_deg * DEG_TO_RAD
    eq_of_time_min = (
        4.0
        * RAD_TO_DEG
        * (
            var_y * math.sin(2.0 * mean_long_rad)
            - 2.0 * eccent * math.sin(mean_anomaly_rad)
            + 4.0
            * eccent
            * var_y
            * math.sin(mean_anomaly_rad)
            * math.cos(2.0 * mean_long_rad)
            - 0.5 * var_y * var_y * math.sin(4.0 * mean_long_rad)
            - 1.25 * eccent * eccent * math.sin(2.0 * mean_anomaly_rad)
        )
    )

    utc_minutes = (epoch_seconds % SECONDS_PER_DAY) / 60.0
    true_solar_time_min = (utc_minutes + eq_of_time_min + 4.0 * lon_deg + 1440.0) % 1440.0
    hour_angle_deg = (
        true_solar_time_min / 4.0 + 180.0
        if true_solar_time_min / 4.0 < 0.0
        else true_solar_time_min / 4.0 - 180.0
    )
    hour_angle_rad = hour_angle_deg * DEG_TO_RAD

    lat_rad = lat_deg * DEG_TO_RAD
    cos_zenith = max(
        -1.0,
        min(
            1.0,
            math.sin(lat_rad) * math.sin(decl_rad)
            + math.cos(lat_rad) * math.cos(decl_rad) * math.cos(hour_angle_rad),
        ),
    )
    zenith_rad = math.acos(cos_zenith)
    elevation_deg = 90.0 - zenith_rad * RAD_TO_DEG

    denom = math.cos(lat_rad) * math.sin(zenith_rad)
    if abs(denom) < 1e-10:
        azimuth_deg = 180.0
    else:
        cos_az = max(
            -1.0,
            min(
                1.0,
                (math.sin(lat_rad) * cos_zenith - math.sin(decl_rad)) / denom,
            ),
        )
        az_from_north = math.acos(cos_az) * RAD_TO_DEG
        azimuth_deg = (
            (az_from_north + 180.0) % 360.0
            if hour_angle_deg > 0.0
            else (540.0 - az_from_north) % 360.0
        )

    return SolarPosition(azimuth_deg=azimuth_deg, elevation_deg=elevation_deg)


def azimuth_to_bin(azimuth_deg: float, azimuth_bins: int) -> int:
    normalized = azimuth_deg % 360.0
    return int(math.floor((normalized / 360.0) * azimuth_bins)) % azimuth_bins
