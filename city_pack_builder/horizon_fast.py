from __future__ import annotations

import math
from typing import Any, Sequence

DEFAULT_MAX_RAY_DIST_M = 500.0
DEFAULT_RAY_CHUNK_SIZE = 8192


def _import_numpy() -> Any:
    try:
        import numpy as np
    except ImportError as exc:
        raise ImportError(
            "numpy is required for vectorized horizon raycasting. "
            "Install optional ingest dependencies with: pip install -e '.[ingest]'"
        ) from exc
    return np


def _sample_terrain_batch(surface: Any, xs: Any, ys: Any) -> Any:
    np = _import_numpy()
    if hasattr(surface, "sample_terrain_batch"):
        return surface.sample_terrain_batch(xs, ys)

    terrain_arr = np.asarray(surface.terrain_m, dtype=np.float64)
    xs_arr = np.asarray(xs, dtype=np.float64)
    ys_arr = np.asarray(ys, dtype=np.float64)
    gx = np.clip(xs_arr / surface.cell_size_m - 0.5, 0.0, float(surface.cols - 1))
    gy = np.clip(ys_arr / surface.cell_size_m - 0.5, 0.0, float(surface.rows - 1))

    c0 = np.floor(gx).astype(np.int32)
    r0 = np.floor(gy).astype(np.int32)
    c1 = np.minimum(surface.cols - 1, c0 + 1)
    r1 = np.minimum(surface.rows - 1, r0 + 1)
    tx = gx - c0
    ty = gy - r0

    z00 = terrain_arr[r0, c0]
    z10 = terrain_arr[r0, c1]
    z01 = terrain_arr[r1, c0]
    z11 = terrain_arr[r1, c1]

    z0 = z00 + (z10 - z00) * tx
    z1 = z01 + (z11 - z01) * tx
    return z0 + (z1 - z0) * ty


def compute_points_horizon_profiles_fast(
    surface: Any,
    xs: Sequence[float] | Any,
    ys: Sequence[float] | Any,
    *,
    azimuth_bins: int = 72,
    sample_height_m: float = 1.6,
    max_ray_dist_m: float | None = DEFAULT_MAX_RAY_DIST_M,
    ray_chunk_size: int = DEFAULT_RAY_CHUNK_SIZE,
) -> Any:
    """Vectorized 2D DDA horizon raycaster matching the pure-Python reference."""
    np = _import_numpy()
    xs_arr = np.asarray(xs, dtype=np.float64)
    ys_arr = np.asarray(ys, dtype=np.float64)
    n_points = xs_arr.shape[0]
    if n_points == 0:
        return np.zeros((0, azimuth_bins), dtype=np.float32)

    surface_arr = np.asarray(surface.surface_m, dtype=np.float32)
    rows = int(surface.rows)
    cols = int(surface.cols)
    cell = float(surface.cell_size_m)
    grid_diag = math.hypot(cols * cell, rows * cell)
    max_dist = grid_diag if max_ray_dist_m is None else min(grid_diag, float(max_ray_dist_m))

    observer_z_all = (_sample_terrain_batch(surface, xs_arr, ys_arr) + sample_height_m).astype(
        np.float32
    )

    bin_width_deg = 360.0 / azimuth_bins
    az_rad = np.deg2rad((np.arange(azimuth_bins, dtype=np.float64) + 0.5) * bin_width_deg)
    dx_bins = np.sin(az_rad)
    dy_bins = np.cos(az_rad)

    out_deg = np.zeros((n_points, azimuth_bins), dtype=np.float32)
    points_per_chunk = max(1, ray_chunk_size // max(1, azimuth_bins))

    for start in range(0, n_points, points_per_chunk):
        end = min(n_points, start + points_per_chunk)
        p_count = end - start
        m_rays = p_count * azimuth_bins

        rx = np.repeat(xs_arr[start:end], azimuth_bins)
        ry = np.repeat(ys_arr[start:end], azimuth_bins)
        rz = np.repeat(observer_z_all[start:end], azimuth_bins)
        rdx = np.tile(dx_bins, p_count)
        rdy = np.tile(dy_bins, p_count)

        col = np.floor(rx / cell).astype(np.int32)
        row = np.floor(ry / cell).astype(np.int32)

        step_col = np.where(rdx > 0.0, 1, np.where(rdx < 0.0, -1, 0)).astype(np.int32)
        step_row = np.where(rdy > 0.0, 1, np.where(rdy < 0.0, -1, 0)).astype(np.int32)

        with np.errstate(divide="ignore", invalid="ignore"):
            t_max_x = np.where(
                rdx > 0.0,
                ((col + 1) * cell - rx) / rdx,
                np.where(rdx < 0.0, (rx - col * cell) / (-rdx), np.inf),
            )
            t_delta_x = np.where(rdx != 0.0, cell / np.abs(rdx), np.inf)

            t_max_y = np.where(
                rdy > 0.0,
                ((row + 1) * cell - ry) / rdy,
                np.where(rdy < 0.0, (ry - row * cell) / (-rdy), np.inf),
            )
            t_delta_y = np.where(rdy != 0.0, cell / np.abs(rdy), np.inf)

        max_tan = np.zeros(m_rays, dtype=np.float32)
        active_idx = np.arange(m_rays, dtype=np.int32)

        while active_idx.size > 0:
            step_x = t_max_x < t_max_y
            dist = np.where(step_x, t_max_x, t_max_y)
            t_max_x = np.where(step_x, t_max_x + t_delta_x, t_max_x)
            t_max_y = np.where(step_x, t_max_y, t_max_y + t_delta_y)
            col = np.where(step_x, col + step_col, col)
            row = np.where(step_x, row, row + step_row)

            exited = (
                (dist > max_dist)
                | ((col < 0) & (step_col <= 0))
                | ((col >= cols) & (step_col >= 0))
                | ((row < 0) & (step_row <= 0))
                | ((row >= rows) & (step_row >= 0))
            )

            in_bounds = (~exited) & (row >= 0) & (row < rows) & (col >= 0) & (col < cols)
            if np.any(in_bounds):
                dz = surface_arr[row[in_bounds], col[in_bounds]] - rz[in_bounds]
                pos = dz > 0.0
                if np.any(pos):
                    ib_idx = active_idx[in_bounds][pos]
                    dist_pos = dist[in_bounds][pos]
                    with np.errstate(divide="ignore", invalid="ignore"):
                        tan_val = np.where(
                            dist_pos > 0.0,
                            dz[pos] / dist_pos,
                            np.inf,
                        ).astype(np.float32)
                    max_tan[ib_idx] = np.maximum(max_tan[ib_idx], tan_val)

            if np.any(exited):
                keep = ~exited
                active_idx = active_idx[keep]
                col = col[keep]
                row = row[keep]
                t_max_x = t_max_x[keep]
                t_max_y = t_max_y[keep]
                t_delta_x = t_delta_x[keep]
                t_delta_y = t_delta_y[keep]
                step_col = step_col[keep]
                step_row = step_row[keep]
                rz = rz[keep]

        out_deg[start:end, :] = np.rad2deg(np.arctan(max_tan)).reshape(
            p_count, azimuth_bins
        )

    return out_deg


def compute_segments_horizons_batch(
    surface: Any,
    start_xys: Sequence[tuple[float, float]],
    end_xys: Sequence[tuple[float, float]],
    has_dual_sidewalks: Sequence[bool],
    sidewalk_offsets_m: Sequence[float],
    *,
    azimuth_bins: int = 72,
    sample_height_m: float = 1.6,
    max_ray_dist_m: float | None = DEFAULT_MAX_RAY_DIST_M,
) -> tuple[list[list[float]], list[list[float]]]:
    """Batch-compute left and right sidewalk horizon profiles for many Street Segments."""
    n = len(start_xys)
    if n == 0:
        return [], []

    sample_xs: list[float] = []
    sample_ys: list[float] = []
    left_indices: list[int] = []
    right_indices: list[int] = []

    for i in range(n):
        sx, sy = start_xys[i]
        ex, ey = end_xys[i]
        mid_x = (sx + ex) * 0.5
        mid_y = (sy + ey) * 0.5
        vx = ex - sx
        vy = ey - sy
        length = math.hypot(vx, vy)
        offset = float(sidewalk_offsets_m[i])

        if not has_dual_sidewalks[i] or offset <= 0.0 or length == 0.0:
            idx = len(sample_xs)
            sample_xs.append(mid_x)
            sample_ys.append(mid_y)
            left_indices.append(idx)
            right_indices.append(idx)
        else:
            left_nx = -vy / length
            left_ny = vx / length
            l_idx = len(sample_xs)
            sample_xs.append(mid_x + left_nx * offset)
            sample_ys.append(mid_y + left_ny * offset)
            r_idx = len(sample_xs)
            sample_xs.append(mid_x - left_nx * offset)
            sample_ys.append(mid_y - left_ny * offset)
            left_indices.append(l_idx)
            right_indices.append(r_idx)

    profiles = compute_points_horizon_profiles_fast(
        surface,
        sample_xs,
        sample_ys,
        azimuth_bins=azimuth_bins,
        sample_height_m=sample_height_m,
        max_ray_dist_m=max_ray_dist_m,
    )

    left_list = [profiles[idx].tolist() for idx in left_indices]
    right_list = [profiles[idx].tolist() for idx in right_indices]
    return left_list, right_list


def compute_segments_elevation_batch(
    surface: Any,
    start_xys: Sequence[tuple[float, float]],
    end_xys: Sequence[tuple[float, float]],
) -> list[tuple[float, float]]:
    """Compute (elevation_gain_m, elevation_loss_m) along each Street Segment."""
    np = _import_numpy()
    cell = float(surface.cell_size_m)
    results: list[tuple[float, float]] = []

    for (sx, sy), (ex, ey) in zip(start_xys, end_xys):
        length = math.hypot(ex - sx, ey - sy)
        steps = max(1, int(math.ceil(length / cell)))
        ts = np.linspace(0.0, 1.0, steps + 1, dtype=np.float64)
        xs = sx + (ex - sx) * ts
        ys = sy + (ey - sy) * ts
        zs = _sample_terrain_batch(surface, xs, ys)
        deltas = np.diff(zs)
        gain = float(np.sum(deltas[deltas > 0.0]))
        loss = float(np.sum(-deltas[deltas < 0.0]))
        results.append((gain, loss))

    return results
