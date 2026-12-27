from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any, Mapping, Sequence

METERS_PER_DEG_LAT = 111_320.0

# ASPRS LiDAR classification codes for vegetation (dropped in v1 per ADR 0006)
VEGETATION_CLASS_CODES = frozenset({3, 4, 5})
VEGETATION_CLASS_LABELS = frozenset(
    {
        "vegetation",
        "low_vegetation",
        "medium_vegetation",
        "high_vegetation",
        "tree",
        "trees",
        "canopy",
    }
)


@dataclass(frozen=True)
class ElevationSurface:
    origin_lat: float
    origin_lon: float
    cell_size_m: float
    rows: int
    cols: int
    terrain_m: list[list[float]]
    surface_m: list[list[float]]
    dropped_vegetation_points: int = 0

    @property
    def meters_per_deg_lon(self) -> float:
        return METERS_PER_DEG_LAT * math.cos(math.radians(self.origin_lat))

    def lat_lon_to_xy(self, lat: float, lon: float) -> tuple[float, float]:
        x = (lon - self.origin_lon) * self.meters_per_deg_lon
        y = (lat - self.origin_lat) * METERS_PER_DEG_LAT
        return x, y

    def in_bounds(self, x: float, y: float) -> bool:
        col = int(math.floor(x / self.cell_size_m))
        row = int(math.floor(y / self.cell_size_m))
        return 0 <= row < self.rows and 0 <= col < self.cols

    def sample_terrain(self, x: float, y: float) -> float:
        """Bilinearly interpolate terrain elevation from cell centers."""
        gx = max(0.0, min(self.cols - 1.0, x / self.cell_size_m - 0.5))
        gy = max(0.0, min(self.rows - 1.0, y / self.cell_size_m - 0.5))

        c0 = int(math.floor(gx))
        r0 = int(math.floor(gy))
        c1 = min(self.cols - 1, c0 + 1)
        r1 = min(self.rows - 1, r0 + 1)
        tx = gx - c0
        ty = gy - r0

        z00 = self.terrain_m[r0][c0]
        z10 = self.terrain_m[r0][c1]
        z01 = self.terrain_m[r1][c0]
        z11 = self.terrain_m[r1][c1]

        z0 = z00 + (z10 - z00) * tx
        z1 = z01 + (z11 - z01) * tx
        return z0 + (z1 - z0) * ty

    def sample_surface(self, x: float, y: float) -> float | None:
        col = int(math.floor(x / self.cell_size_m))
        row = int(math.floor(y / self.cell_size_m))
        if 0 <= row < self.rows and 0 <= col < self.cols:
            return self.surface_m[row][col]
        return None


def is_vegetation_classification(classification: int | str) -> bool:
    if isinstance(classification, int):
        return classification in VEGETATION_CLASS_CODES
    return classification.strip().lower() in VEGETATION_CLASS_LABELS


def _validate_grid(grid: Sequence[Sequence[float]], rows: int, cols: int, name: str) -> None:
    if len(grid) != rows or any(len(row) != cols for row in grid):
        raise ValueError(f"{name} grid dimensions must match terrain_m ({rows}x{cols})")


def prepare_surface(
    raster: Mapping[str, Any],
    lidar_points: Sequence[Mapping[str, Any]] = (),
) -> ElevationSurface:
    """Prepare a building-and-terrain surface raster, dropping all vegetation (ADR 0006)."""
    origin_lat = float(raster["origin_lat"])
    origin_lon = float(raster["origin_lon"])
    cell_size_m = float(raster["cell_size_m"])
    if cell_size_m <= 0:
        raise ValueError(f"cell_size_m must be positive, got {cell_size_m}")

    raw_terrain = raster["terrain_m"]
    rows = len(raw_terrain)
    if rows == 0 or len(raw_terrain[0]) == 0:
        raise ValueError("terrain_m raster must be non-empty")
    cols = len(raw_terrain[0])
    _validate_grid(raw_terrain, rows, cols, "terrain_m")

    terrain_m = [[float(v) for v in row] for row in raw_terrain]
    surface_m = [list(row) for row in terrain_m]

    building_height = raster.get("building_height_m")
    if building_height is not None:
        _validate_grid(building_height, rows, cols, "building_height_m")
        for r in range(rows):
            for c in range(cols):
                h = float(building_height[r][c])
                if h > 0.0:
                    surface_m[r][c] = max(surface_m[r][c], terrain_m[r][c] + h)

    building_dsm = raster.get("building_dsm_m")
    if building_dsm is not None:
        _validate_grid(building_dsm, rows, cols, "building_dsm_m")
        for r in range(rows):
            for c in range(cols):
                surface_m[r][c] = max(surface_m[r][c], float(building_dsm[r][c]))

    # Note: any raster["vegetation_height_m"] is intentionally ignored in v1 (ADR 0006).

    meters_per_deg_lon = METERS_PER_DEG_LAT * math.cos(math.radians(origin_lat))
    dropped_vegetation = 0

    for pt in lidar_points:
        classification = pt["classification"]
        if is_vegetation_classification(classification):
            dropped_vegetation += 1
            continue

        if "x" in pt and "y" in pt:
            x = float(pt["x"])
            y = float(pt["y"])
        else:
            x = (float(pt["lon"]) - origin_lon) * meters_per_deg_lon
            y = (float(pt["lat"]) - origin_lat) * METERS_PER_DEG_LAT

        col = int(math.floor(x / cell_size_m))
        row = int(math.floor(y / cell_size_m))
        if 0 <= row < rows and 0 <= col < cols:
            z = float(pt["z"])
            surface_m[row][col] = max(surface_m[row][col], z)

    return ElevationSurface(
        origin_lat=origin_lat,
        origin_lon=origin_lon,
        cell_size_m=cell_size_m,
        rows=rows,
        cols=cols,
        terrain_m=terrain_m,
        surface_m=surface_m,
        dropped_vegetation_points=dropped_vegetation,
    )
