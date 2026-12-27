from __future__ import annotations

import math

from city_pack_builder.surface import ElevationSurface


def compute_point_horizon_profile(
    surface: ElevationSurface,
    x: float,
    y: float,
    *,
    azimuth_bins: int,
    sample_height_m: float,
    max_ray_distance_m: float | None = None,
) -> list[float]:
    """Cast rays at each azimuth bin center using exact 2D DDA grid traversal."""
    observer_z = surface.sample_terrain(x, y) + sample_height_m
    cell = surface.cell_size_m
    max_dist = (
        max_ray_distance_m
        if max_ray_distance_m is not None
        else math.hypot(surface.cols * cell, surface.rows * cell)
    )
    bin_width_deg = 360.0 / azimuth_bins
    start_col = int(math.floor(x / cell))
    start_row = int(math.floor(y / cell))
    profile: list[float] = []

    for bin_idx in range(azimuth_bins):
        azimuth_rad = math.radians((bin_idx + 0.5) * bin_width_deg)
        dx = math.sin(azimuth_rad)
        dy = math.cos(azimuth_rad)

        col = start_col
        row = start_row

        if dx > 0.0:
            step_col = 1
            t_max_x = ((col + 1) * cell - x) / dx
            t_delta_x = cell / dx
        elif dx < 0.0:
            step_col = -1
            t_max_x = (x - col * cell) / (-dx)
            t_delta_x = cell / (-dx)
        else:
            step_col = 0
            t_max_x = math.inf
            t_delta_x = math.inf

        if dy > 0.0:
            step_row = 1
            t_max_y = ((row + 1) * cell - y) / dy
            t_delta_y = cell / dy
        elif dy < 0.0:
            step_row = -1
            t_max_y = (y - row * cell) / (-dy)
            t_delta_y = cell / (-dy)
        else:
            step_row = 0
            t_max_y = math.inf
            t_delta_y = math.inf

        max_angle_rad = 0.0
        while True:
            if t_max_x < t_max_y:
                dist = t_max_x
                t_max_x += t_delta_x
                col += step_col
            else:
                dist = t_max_y
                t_max_y += t_delta_y
                row += step_row

            if dist > max_dist:
                break
            if not (0 <= row < surface.rows and 0 <= col < surface.cols):
                if (
                    (col < 0 and step_col <= 0)
                    or (col >= surface.cols and step_col >= 0)
                    or (row < 0 and step_row <= 0)
                    or (row >= surface.rows and step_row >= 0)
                ):
                    break
                continue

            if dist > 0.0:
                dz = surface.surface_m[row][col] - observer_z
                if dz > 0.0:
                    angle_rad = math.atan2(dz, dist)
                    if angle_rad > max_angle_rad:
                        max_angle_rad = angle_rad

        profile.append(math.degrees(max_angle_rad))

    return profile


def compute_segment_horizons(
    surface: ElevationSurface,
    start_xy: tuple[float, float],
    end_xy: tuple[float, float],
    *,
    has_dual_sidewalks: bool,
    sidewalk_offset_m: float,
    azimuth_bins: int,
    sample_height_m: float,
) -> tuple[list[float], list[float]]:
    """Compute left and right sidewalk horizon profiles for a Street Segment."""
    sx, sy = start_xy
    ex, ey = end_xy
    mid_x = (sx + ex) * 0.5
    mid_y = (sy + ey) * 0.5

    if not has_dual_sidewalks or sidewalk_offset_m <= 0.0:
        center_profile = compute_point_horizon_profile(
            surface,
            mid_x,
            mid_y,
            azimuth_bins=azimuth_bins,
            sample_height_m=sample_height_m,
        )
        return center_profile, list(center_profile)

    vx = ex - sx
    vy = ey - sy
    length = math.hypot(vx, vy)
    if length == 0.0:
        center_profile = compute_point_horizon_profile(
            surface,
            mid_x,
            mid_y,
            azimuth_bins=azimuth_bins,
            sample_height_m=sample_height_m,
        )
        return center_profile, list(center_profile)

    # Left normal is 90 deg CCW from heading (start -> end); right is 90 deg CW.
    left_nx = -vy / length
    left_ny = vx / length

    left_profile = compute_point_horizon_profile(
        surface,
        mid_x + left_nx * sidewalk_offset_m,
        mid_y + left_ny * sidewalk_offset_m,
        azimuth_bins=azimuth_bins,
        sample_height_m=sample_height_m,
    )
    right_profile = compute_point_horizon_profile(
        surface,
        mid_x - left_nx * sidewalk_offset_m,
        mid_y - left_ny * sidewalk_offset_m,
        azimuth_bins=azimuth_bins,
        sample_height_m=sample_height_m,
    )
    return left_profile, right_profile


def compute_segment_elevation_change(
    surface: ElevationSurface,
    start_xy: tuple[float, float],
    end_xy: tuple[float, float],
) -> tuple[float, float]:
    """Accumulate terrain elevation gain and loss along a Street Segment."""
    sx, sy = start_xy
    ex, ey = end_xy
    length = math.hypot(ex - sx, ey - sy)
    steps = max(1, int(math.ceil(length / surface.cell_size_m)))

    gain = 0.0
    loss = 0.0
    prev_z = surface.sample_terrain(sx, sy)
    for i in range(1, steps + 1):
        t = i / steps
        z = surface.sample_terrain(sx + (ex - sx) * t, sy + (ey - sy) * t)
        delta = z - prev_z
        if delta > 0.0:
            gain += delta
        elif delta < 0.0:
            loss += -delta
        prev_z = z

    return gain, loss
