from __future__ import annotations

from dataclasses import dataclass, field
import math
from pathlib import Path
from typing import Any, Sequence

LISBON_CRS = "EPSG:3763"
WGS84_CRS = "EPSG:4326"

# ASPRS LiDAR classification codes kept in v1 (ADR 0006: buildings and terrain only)
ASPRS_GROUND = 2
ASPRS_BUILDING = 6


def _import_ingest_deps() -> tuple[Any, Any]:
    try:
        import numpy as np
        from pyproj import Transformer
    except ImportError as exc:
        raise ImportError(
            "numpy and pyproj are required for DGT LiDAR ingestion. "
            "Install optional ingest dependencies with: pip install -e '.[ingest]'"
        ) from exc
    return np, Transformer


@dataclass
class MetricElevationSurface:
    """Metric EPSG:3763 elevation surface backed by float32 NumPy arrays (row 0 = southmost)."""

    origin_x: float
    origin_y: float
    cell_size_m: float
    rows: int
    cols: int
    terrain_m: Any  # np.ndarray float32 (rows, cols)
    surface_m: Any  # np.ndarray float32 (rows, cols)
    crs: str = LISBON_CRS
    _transformer: Any = field(default=None, init=False, repr=False, compare=False)

    def _get_transformer(self) -> Any:
        if self._transformer is None:
            _, Transformer = _import_ingest_deps()
            self._transformer = Transformer.from_crs(
                WGS84_CRS, self.crs, always_xy=True
            )
        return self._transformer

    def lat_lon_to_xy(self, lat: float, lon: float) -> tuple[float, float]:
        """Project WGS84 (lat, lon) into local grid coordinates (x=East, y=North) in meters."""
        easting, northing = self._get_transformer().transform(lon, lat)
        return float(easting - self.origin_x), float(northing - self.origin_y)

    def lat_lons_to_xy(
        self, lats: Sequence[float], lons: Sequence[float]
    ) -> tuple[Any, Any]:
        """Vectorized projection of WGS84 coordinate sequences into local grid (x, y) arrays."""
        np, _ = _import_ingest_deps()
        easting, northing = self._get_transformer().transform(
            np.asarray(lons, dtype=np.float64),
            np.asarray(lats, dtype=np.float64),
        )
        return (
            np.asarray(easting, dtype=np.float64) - self.origin_x,
            np.asarray(northing, dtype=np.float64) - self.origin_y,
        )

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

        z00 = float(self.terrain_m[r0, c0])
        z10 = float(self.terrain_m[r0, c1])
        z01 = float(self.terrain_m[r1, c0])
        z11 = float(self.terrain_m[r1, c1])

        z0 = z00 + (z10 - z00) * tx
        z1 = z01 + (z11 - z01) * tx
        return z0 + (z1 - z0) * ty

    def sample_terrain_batch(self, xs: Any, ys: Any) -> Any:
        """Vectorized bilinear interpolation of terrain elevation for coordinate arrays."""
        np, _ = _import_ingest_deps()
        xs_arr = np.asarray(xs, dtype=np.float64)
        ys_arr = np.asarray(ys, dtype=np.float64)
        gx = np.clip(xs_arr / self.cell_size_m - 0.5, 0.0, float(self.cols - 1))
        gy = np.clip(ys_arr / self.cell_size_m - 0.5, 0.0, float(self.rows - 1))

        c0 = np.floor(gx).astype(np.int32)
        r0 = np.floor(gy).astype(np.int32)
        c1 = np.minimum(self.cols - 1, c0 + 1)
        r1 = np.minimum(self.rows - 1, r0 + 1)
        tx = gx - c0
        ty = gy - r0

        z00 = self.terrain_m[r0, c0].astype(np.float64)
        z10 = self.terrain_m[r0, c1].astype(np.float64)
        z01 = self.terrain_m[r1, c0].astype(np.float64)
        z11 = self.terrain_m[r1, c1].astype(np.float64)

        z0 = z00 + (z10 - z00) * tx
        z1 = z01 + (z11 - z01) * tx
        return z0 + (z1 - z0) * ty


def _fill_voids_iterative(grid: Any, valid_mask: Any, max_iters: int = 32) -> Any:
    """Fill empty/nodata cells by iterative 4-neighbor averaging, falling back to median."""
    np, _ = _import_ingest_deps()
    filled = np.where(valid_mask, grid, 0.0).astype(np.float32)
    mask = np.asarray(valid_mask, dtype=bool).copy()

    if np.all(mask):
        return filled
    if not np.any(mask):
        return np.zeros_like(filled, dtype=np.float32)

    for _ in range(max_iters):
        if np.all(mask):
            break
        neighbor_sum = np.zeros_like(filled, dtype=np.float64)
        neighbor_cnt = np.zeros(filled.shape, dtype=np.int32)

        # Up, Down, Left, Right neighbors
        neighbor_sum[1:, :] += np.where(mask[:-1, :], filled[:-1, :], 0.0)
        neighbor_cnt[1:, :] += mask[:-1, :]
        neighbor_sum[:-1, :] += np.where(mask[1:, :], filled[1:, :], 0.0)
        neighbor_cnt[:-1, :] += mask[1:, :]
        neighbor_sum[:, 1:] += np.where(mask[:, :-1], filled[:, :-1], 0.0)
        neighbor_cnt[:, 1:] += mask[:, :-1]
        neighbor_sum[:, :-1] += np.where(mask[:, 1:], filled[:, 1:], 0.0)
        neighbor_cnt[:, :-1] += mask[:, 1:]

        fillable = (~mask) & (neighbor_cnt > 0)
        if not np.any(fillable):
            break
        filled[fillable] = (neighbor_sum[fillable] / neighbor_cnt[fillable]).astype(
            np.float32
        )
        mask[fillable] = True

    if not np.all(mask):
        median_val = float(np.median(filled[mask]))
        filled[~mask] = median_val

    return filled


def _discover_files(directory: Path, suffixes: tuple[str, ...]) -> list[Path]:
    if not directory.exists():
        raise FileNotFoundError(f"Directory not found: {directory}")
    files = sorted(
        p
        for p in directory.iterdir()
        if p.is_file() and p.suffix.lower() in suffixes
    )
    if not files:
        raise FileNotFoundError(
            f"No {'/'.join(suffixes)} files found in {directory}"
        )
    return files


def load_dgt_laz_surface(
    laz_dir: Path,
    *,
    cell_size_m: float = 2.0,
    bounds_3763: tuple[float, float, float, float] | None = None,
    crs: str = LISBON_CRS,
) -> MetricElevationSurface:
    """Load classified DGT .laz/.las tiles in EPSG:3763, keeping only ground (2) and building (6) classes."""
    if cell_size_m <= 0.0:
        raise ValueError(f"cell_size_m must be positive, got {cell_size_m}")

    np, _ = _import_ingest_deps()
    try:
        import laspy
    except ImportError as exc:
        raise ImportError(
            "laspy[lazrs] is required for DGT .laz/.las ingestion. "
            "Install optional ingest dependencies with: pip install -e '.[ingest]'"
        ) from exc

    files = _discover_files(laz_dir, (".laz", ".las"))

    if bounds_3763 is not None:
        min_x, min_y, max_x, max_y = bounds_3763
    else:
        min_x = math.inf
        min_y = math.inf
        max_x = -math.inf
        max_y = -math.inf
        for path in files:
            with laspy.open(path) as reader:
                header = reader.header
                if header.point_count == 0:
                    continue
                min_x = min(min_x, float(header.x_min))
                min_y = min(min_y, float(header.y_min))
                max_x = max(max_x, float(header.x_max))
                max_y = max(max_y, float(header.y_max))
        if not math.isfinite(min_x):
            raise ValueError(f"All LAS/LAZ files in {laz_dir} contain 0 points")

    origin_x = math.floor(min_x / cell_size_m) * cell_size_m
    origin_y = math.floor(min_y / cell_size_m) * cell_size_m
    cols = max(1, int(math.ceil((max_x - origin_x) / cell_size_m)) + 1)
    rows = max(1, int(math.ceil((max_y - origin_y) / cell_size_m)) + 1)

    ground_sum = np.zeros((rows, cols), dtype=np.float64)
    ground_count = np.zeros((rows, cols), dtype=np.int32)
    building_max = np.full((rows, cols), -np.inf, dtype=np.float32)

    for path in files:
        with laspy.open(path) as reader:
            for chunk in reader.chunk_iterator(2_000_000):
                cls = np.asarray(chunk.classification)
                # Strictly keep ASPRS class 2 (ground) and class 6 (building); drop vegetation 3-5 & noise (ADR 0006)
                keep = (cls == ASPRS_GROUND) | (cls == ASPRS_BUILDING)
                if not np.any(keep):
                    continue

                xs = np.asarray(chunk.x[keep], dtype=np.float64)
                ys = np.asarray(chunk.y[keep], dtype=np.float64)
                zs = np.asarray(chunk.z[keep], dtype=np.float64)
                kept_cls = cls[keep]

                c = np.floor((xs - origin_x) / cell_size_m).astype(np.int32)
                r = np.floor((ys - origin_y) / cell_size_m).astype(np.int32)
                in_grid = (r >= 0) & (r < rows) & (c >= 0) & (c < cols)
                if not np.any(in_grid):
                    continue

                r = r[in_grid]
                c = c[in_grid]
                zs = zs[in_grid]
                kept_cls = kept_cls[in_grid]

                g_mask = kept_cls == ASPRS_GROUND
                if np.any(g_mask):
                    np.add.at(ground_sum, (r[g_mask], c[g_mask]), zs[g_mask])
                    np.add.at(ground_count, (r[g_mask], c[g_mask]), 1)

                b_mask = kept_cls == ASPRS_BUILDING
                if np.any(b_mask):
                    np.maximum.at(
                        building_max,
                        (r[b_mask], c[b_mask]),
                        zs[b_mask].astype(np.float32),
                    )

    valid_ground = ground_count > 0
    raw_terrain = np.where(
        valid_ground,
        ground_sum / np.where(valid_ground, ground_count, 1),
        0.0,
    ).astype(np.float32)
    terrain_m = _fill_voids_iterative(raw_terrain, valid_ground)

    surface_m = np.where(
        np.isfinite(building_max),
        np.maximum(terrain_m, building_max),
        terrain_m,
    ).astype(np.float32)

    return MetricElevationSurface(
        origin_x=origin_x,
        origin_y=origin_y,
        cell_size_m=float(cell_size_m),
        rows=rows,
        cols=cols,
        terrain_m=terrain_m,
        surface_m=surface_m,
        crs=crs,
    )


def load_dgt_geotiff_surface(
    mdt_dir: Path,
    mds_dir: Path,
    *,
    cell_size_m: float | None = None,
    building_footprints: Sequence[Sequence[tuple[float, float]]] | None = None,
    crs: str = LISBON_CRS,
) -> MetricElevationSurface:
    """Load and mosaic DGT EPSG:3763 GeoTIFF MDT + MDS tiles, masking MDS to OSM buildings (ADR 0006)."""
    if cell_size_m is not None and cell_size_m <= 0.0:
        raise ValueError(f"cell_size_m must be positive, got {cell_size_m}")

    np, Transformer = _import_ingest_deps()
    try:
        import rasterio
        from rasterio.features import rasterize
        from rasterio.merge import merge
    except ImportError as exc:
        raise ImportError(
            "rasterio is required for DGT GeoTIFF MDT/MDS ingestion. "
            "Install optional ingest dependencies with: pip install -e '.[ingest]'"
        ) from exc

    from pyproj import CRS

    expected_crs = CRS.from_user_input(crs)
    mdt_files = _discover_files(mdt_dir, (".tif", ".tiff"))
    mds_files = _discover_files(mds_dir, (".tif", ".tiff"))

    res = (float(cell_size_m), float(cell_size_m)) if cell_size_m is not None else None

    def _validate_crs(datasets: list[Any], label: str) -> None:
        for ds in datasets:
            if ds.crs is None or CRS.from_user_input(ds.crs) != expected_crs:
                raise ValueError(
                    f"{label} tile {ds.name} has CRS {ds.crs!r}, expected {crs}"
                )

    mdt_datasets = [rasterio.open(p) for p in mdt_files]
    try:
        _validate_crs(mdt_datasets, "MDT")
        mdt_mosaic, mdt_transform = merge(
            mdt_datasets,
            res=res,
            nodata=np.nan,
            dtype="float32",
        )
        mdt_band = mdt_mosaic[0].astype(np.float32)
        out_rows, out_cols = mdt_band.shape
        res_x = abs(float(mdt_transform.a))
        res_y = abs(float(mdt_transform.e))
        if abs(res_x - res_y) > 1e-6:
            raise ValueError(
                f"MDT raster has non-square pixels ({res_x}m x {res_y}m); specify cell_size_m to resample"
            )
        left = float(mdt_transform.c)
        top = float(mdt_transform.f)
        right = left + out_cols * res_x
        bottom = top - out_rows * res_y
    finally:
        for ds in mdt_datasets:
            ds.close()

    mdt_valid = np.isfinite(mdt_band)
    mdt_filled = _fill_voids_iterative(mdt_band, mdt_valid)

    mds_datasets = [rasterio.open(p) for p in mds_files]
    try:
        _validate_crs(mds_datasets, "MDS")
        mds_mosaic, _ = merge(
            mds_datasets,
            bounds=(left, bottom, right, top),
            res=(res_x, res_y),
            nodata=np.nan,
            dtype="float32",
        )
        mds_band = mds_mosaic[0].astype(np.float32)
    finally:
        for ds in mds_datasets:
            ds.close()

    # Align shapes if floating-point rounding caused a 1-pixel difference
    if mds_band.shape != mdt_filled.shape:
        aligned = np.full(mdt_filled.shape, np.nan, dtype=np.float32)
        h = min(mdt_filled.shape[0], mds_band.shape[0])
        w = min(mdt_filled.shape[1], mds_band.shape[1])
        aligned[:h, :w] = mds_band[:h, :w]
        mds_band = aligned

    mds_valid = np.isfinite(mds_band)
    mds_clean = np.where(mds_valid, np.maximum(mdt_filled, mds_band), mdt_filled)

    if building_footprints is not None:
        # Mask MDS strictly to OSM building footprints so street trees/canopy are excluded (ADR 0006)
        transformer = Transformer.from_crs(WGS84_CRS, crs, always_xy=True)
        shapes = []
        for ring in building_footprints:
            if len(ring) < 4:
                continue
            lats = [pt[0] for pt in ring]
            lons = [pt[1] for pt in ring]
            xs, ys = transformer.transform(lons, lats)
            coords = list(zip(xs, ys))
            shapes.append(({"type": "Polygon", "coordinates": [coords]}, 1))

        if shapes:
            building_mask = rasterize(
                shapes,
                out_shape=(out_rows, out_cols),
                transform=mdt_transform,
                fill=0,
                all_touched=True,
                dtype="uint8",
            )
            surface_north_up = np.where(building_mask > 0, mds_clean, mdt_filled)
        else:
            surface_north_up = mdt_filled.copy()
    else:
        surface_north_up = mds_clean

    # Flip north-up GeoTIFF arrays to south-up (row 0 = origin_y = bottom) for horizon raycasting
    terrain_m = np.ascontiguousarray(np.flipud(mdt_filled), dtype=np.float32)
    surface_m = np.ascontiguousarray(np.flipud(surface_north_up), dtype=np.float32)

    return MetricElevationSurface(
        origin_x=left,
        origin_y=bottom,
        cell_size_m=res_x,
        rows=out_rows,
        cols=out_cols,
        terrain_m=terrain_m,
        surface_m=surface_m,
        crs=crs,
    )
