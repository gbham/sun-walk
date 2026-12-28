import type {
  CityPack,
  GeoPoint,
  StreetSegmentGeometry,
} from '../city-pack/format';

const COORD_SCALE = 1_000_000;
const DEG_TO_RAD = Math.PI / 180;
const MIN_CELL_SPAN = 1e-6;
const MAX_GRID_DIM = 256;
const TARGET_ITEMS_PER_CELL = 6;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function chooseGridDimensions(
  count: number,
  lonSpan: number,
  latSpan: number,
  cosCenterLat: number,
): { cols: number; rows: number; cellLon: number; cellLat: number } {
  const safeLonSpan = Math.max(lonSpan, MIN_CELL_SPAN);
  const safeLatSpan = Math.max(latSpan, MIN_CELL_SPAN);
  const targetCells = Math.max(1, count / TARGET_ITEMS_PER_CELL);
  const aspect = Math.max(
    0.1,
    Math.min(10, (safeLonSpan * Math.max(cosCenterLat, 0.1)) / safeLatSpan),
  );
  const cols = clamp(
    Math.round(Math.sqrt(targetCells * aspect)),
    1,
    MAX_GRID_DIM,
  );
  const rows = clamp(
    Math.round(Math.sqrt(targetCells / aspect)),
    1,
    MAX_GRID_DIM,
  );
  // Pad cell size slightly so maxLon/maxLat land inside the last cell
  const cellLon = (safeLonSpan * 1.000001) / cols;
  const cellLat = (safeLatSpan * 1.000001) / rows;
  return { cols, rows, cellLon, cellLat };
}

interface GridBounds {
  minLon: number;
  minLat: number;
  cellLon: number;
  cellLat: number;
  cols: number;
  rows: number;
}

/**
 * Lower bound on squared distance from `point` to any point outside the
 * visited cell box `[qcx - r .. qcx + r] x [qcy - r .. qcy + r]`.
 */
function minUnvisitedDistSq(
  point: GeoPoint,
  grid: GridBounds,
  qcx: number,
  qcy: number,
  r: number,
  minCosLat: number,
): number {
  const minCx = Math.max(0, qcx - r);
  const maxCx = Math.min(grid.cols - 1, qcx + r);
  const minCy = Math.max(0, qcy - r);
  const maxCy = Math.min(grid.rows - 1, qcy + r);
  let bound = Number.POSITIVE_INFINITY;

  if (minCx > 0) {
    const westLon = grid.minLon + minCx * grid.cellLon;
    const d = Math.max(0, point.lon - westLon) * minCosLat;
    const dSq = d * d;
    if (dSq < bound) bound = dSq;
  }
  if (maxCx < grid.cols - 1) {
    const eastLon = grid.minLon + (maxCx + 1) * grid.cellLon;
    const d = Math.max(0, eastLon - point.lon) * minCosLat;
    const dSq = d * d;
    if (dSq < bound) bound = dSq;
  }
  if (minCy > 0) {
    const southLat = grid.minLat + minCy * grid.cellLat;
    const d = Math.max(0, point.lat - southLat);
    const dSq = d * d;
    if (dSq < bound) bound = dSq;
  }
  if (maxCy < grid.rows - 1) {
    const northLat = grid.minLat + (maxCy + 1) * grid.cellLat;
    const d = Math.max(0, northLat - point.lat);
    const dSq = d * d;
    if (dSq < bound) bound = dSq;
  }

  return bound;
}

function visitGridRing(
  qcx: number,
  qcy: number,
  r: number,
  cols: number,
  rows: number,
  visit: (cx: number, cy: number) => void,
): void {
  if (r === 0) {
    visit(qcx, qcy);
    return;
  }

  const minCx = Math.max(0, qcx - r);
  const maxCx = Math.min(cols - 1, qcx + r);
  if (qcy - r >= 0) {
    const cy = qcy - r;
    for (let cx = minCx; cx <= maxCx; cx++) visit(cx, cy);
  }
  if (qcy + r < rows) {
    const cy = qcy + r;
    for (let cx = minCx; cx <= maxCx; cx++) visit(cx, cy);
  }

  const innerMinCy = Math.max(0, qcy - r + 1);
  const innerMaxCy = Math.min(rows - 1, qcy + r - 1);
  if (qcx - r >= 0) {
    const cx = qcx - r;
    for (let cy = innerMinCy; cy <= innerMaxCy; cy++) visit(cx, cy);
  }
  if (qcx + r < cols) {
    const cx = qcx + r;
    for (let cy = innerMinCy; cy <= innerMaxCy; cy++) visit(cx, cy);
  }
}

export interface SegmentSpatialIndex {
  findNearestSegment(point: GeoPoint): number | null;
}

export interface SpatialIndex extends SegmentSpatialIndex {
  findNearestNode(point: GeoPoint): number;
}

/**
 * Uniform-grid spatial index for exact O(1) nearest Street Segment lookups.
 * Uses the exact same planar point-to-segment distance metric as linear scan.
 */
export function createSegmentSpatialIndex(
  segments: readonly StreetSegmentGeometry[],
): SegmentSpatialIndex {
  const count = segments.length;
  if (count === 0) {
    return {
      findNearestSegment: () => null,
    };
  }

  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;

  const startLat = new Float64Array(count);
  const startLon = new Float64Array(count);
  const endLat = new Float64Array(count);
  const endLon = new Float64Array(count);
  const segmentIds = new Int32Array(count);

  for (let i = 0; i < count; i++) {
    const seg = segments[i];
    const sLat = seg.start.lat;
    const sLon = seg.start.lon;
    const eLat = seg.end.lat;
    const eLon = seg.end.lon;

    startLat[i] = sLat;
    startLon[i] = sLon;
    endLat[i] = eLat;
    endLon[i] = eLon;
    segmentIds[i] = seg.segmentId;

    if (sLat < minLat) minLat = sLat;
    if (sLat > maxLat) maxLat = sLat;
    if (eLat < minLat) minLat = eLat;
    if (eLat > maxLat) maxLat = eLat;
    if (sLon < minLon) minLon = sLon;
    if (sLon > maxLon) maxLon = sLon;
    if (eLon < minLon) minLon = eLon;
    if (eLon > maxLon) maxLon = eLon;
  }

  const centerLat = (minLat + maxLat) * 0.5;
  const { cols, rows, cellLon, cellLat } = chooseGridDimensions(
    count,
    maxLon - minLon,
    maxLat - minLat,
    Math.cos(centerLat * DEG_TO_RAD),
  );
  const grid: GridBounds = { minLon, minLat, cellLon, cellLat, cols, rows };
  const totalCells = cols * rows;
  const invCellLon = 1 / cellLon;
  const invCellLat = 1 / cellLat;

  // Pass 1: count segment-cell intersections
  const cellCounts = new Int32Array(totalCells);
  for (let i = 0; i < count; i++) {
    const sMinLon = startLon[i] < endLon[i] ? startLon[i] : endLon[i];
    const sMaxLon = startLon[i] > endLon[i] ? startLon[i] : endLon[i];
    const sMinLat = startLat[i] < endLat[i] ? startLat[i] : endLat[i];
    const sMaxLat = startLat[i] > endLat[i] ? startLat[i] : endLat[i];

    const c0 = clamp(Math.floor((sMinLon - minLon) * invCellLon), 0, cols - 1);
    const c1 = clamp(Math.floor((sMaxLon - minLon) * invCellLon), 0, cols - 1);
    const r0 = clamp(Math.floor((sMinLat - minLat) * invCellLat), 0, rows - 1);
    const r1 = clamp(Math.floor((sMaxLat - minLat) * invCellLat), 0, rows - 1);

    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        cellCounts[rowBase + c]++;
      }
    }
  }

  // Prefix sums for CSR layout
  const cellOffsets = new Int32Array(totalCells + 1);
  for (let i = 0; i < totalCells; i++) {
    cellOffsets[i + 1] = cellOffsets[i] + cellCounts[i];
  }

  const cellItems = new Int32Array(cellOffsets[totalCells]);
  const writeCursor = cellOffsets.slice(0, totalCells);

  // Pass 2: populate CSR cell arrays
  for (let i = 0; i < count; i++) {
    const sMinLon = startLon[i] < endLon[i] ? startLon[i] : endLon[i];
    const sMaxLon = startLon[i] > endLon[i] ? startLon[i] : endLon[i];
    const sMinLat = startLat[i] < endLat[i] ? startLat[i] : endLat[i];
    const sMaxLat = startLat[i] > endLat[i] ? startLat[i] : endLat[i];

    const c0 = clamp(Math.floor((sMinLon - minLon) * invCellLon), 0, cols - 1);
    const c1 = clamp(Math.floor((sMaxLon - minLon) * invCellLon), 0, cols - 1);
    const r0 = clamp(Math.floor((sMinLat - minLat) * invCellLat), 0, rows - 1);
    const r1 = clamp(Math.floor((sMaxLat - minLat) * invCellLat), 0, rows - 1);

    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        const cell = rowBase + c;
        cellItems[writeCursor[cell]++] = i;
      }
    }
  }

  // Reusable per-query dedup stamp so multi-cell segments are evaluated once
  const seenStamp = new Uint32Array(count);
  let currentStamp = 0;

  return {
    findNearestSegment(point: GeoPoint): number | null {
      currentStamp++;
      if (currentStamp === 0xffffffff) {
        seenStamp.fill(0);
        currentStamp = 1;
      }

      const cosLat = Math.cos(point.lat * DEG_TO_RAD);
      const qcx = clamp(
        Math.floor((point.lon - minLon) * invCellLon),
        0,
        cols - 1,
      );
      const qcy = clamp(
        Math.floor((point.lat - minLat) * invCellLat),
        0,
        rows - 1,
      );

      let bestIdx = -1;
      let bestSegmentId = segmentIds[0];
      let bestDistSq = Number.POSITIVE_INFINITY;

      const evaluateCell = (cx: number, cy: number) => {
        const cell = cy * cols + cx;
        const start = cellOffsets[cell];
        const end = cellOffsets[cell + 1];
        for (let k = start; k < end; k++) {
          const idx = cellItems[k];
          if (seenStamp[idx] === currentStamp) continue;
          seenStamp[idx] = currentStamp;

          const ax = (startLon[idx] - point.lon) * cosLat;
          const ay = startLat[idx] - point.lat;
          const bx = (endLon[idx] - point.lon) * cosLat;
          const by = endLat[idx] - point.lat;

          const abx = bx - ax;
          const aby = by - ay;
          const abLenSq = abx * abx + aby * aby;

          let t = 0;
          if (abLenSq > 0) {
            t = -(ax * abx + ay * aby) / abLenSq;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
          }

          const px = ax + t * abx;
          const py = ay + t * aby;
          const distSq = px * px + py * py;

          if (
            distSq < bestDistSq ||
            (distSq === bestDistSq && (bestIdx === -1 || idx < bestIdx))
          ) {
            bestDistSq = distSq;
            bestIdx = idx;
            bestSegmentId = segmentIds[idx];
          }
        }
      };

      const maxRadius = Math.max(qcx, cols - 1 - qcx, qcy, rows - 1 - qcy);
      for (let r = 0; r <= maxRadius; r++) {
        visitGridRing(qcx, qcy, r, cols, rows, evaluateCell);

        if (bestIdx !== -1) {
          const bound = minUnvisitedDistSq(point, grid, qcx, qcy, r, cosLat);
          if (bestDistSq < bound) {
            break;
          }
        }
      }

      return bestSegmentId;
    },
  };
}

/**
 * Uniform-grid spatial index for exact O(1) nearest-node and nearest-segment
 * lookups on a loaded City Pack.
 */
export function createCityPackSpatialIndex(
  pack: CityPack,
  segments: readonly StreetSegmentGeometry[],
): SpatialIndex {
  const segmentIndex = createSegmentSpatialIndex(segments);
  const nodeCount = pack.nodeCount;

  if (nodeCount === 0) {
    return {
      findNearestNode: () => 0,
      findNearestSegment: segmentIndex.findNearestSegment,
    };
  }

  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;

  const nodeLat = new Float64Array(nodeCount);
  const nodeLon = new Float64Array(nodeCount);

  for (let i = 0; i < nodeCount; i++) {
    const lat = pack.nodeLatE6[i] / COORD_SCALE;
    const lon = pack.nodeLonE6[i] / COORD_SCALE;
    nodeLat[i] = lat;
    nodeLon[i] = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const centerLat = (minLat + maxLat) * 0.5;
  const maxAbsGridLat = Math.max(Math.abs(minLat), Math.abs(maxLat));
  const { cols, rows, cellLon, cellLat } = chooseGridDimensions(
    nodeCount,
    maxLon - minLon,
    maxLat - minLat,
    Math.cos(centerLat * DEG_TO_RAD),
  );
  const grid: GridBounds = { minLon, minLat, cellLon, cellLat, cols, rows };
  const totalCells = cols * rows;
  const invCellLon = 1 / cellLon;
  const invCellLat = 1 / cellLat;

  const cellCounts = new Int32Array(totalCells);
  const nodeCell = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) {
    const c = clamp(
      Math.floor((nodeLon[i] - minLon) * invCellLon),
      0,
      cols - 1,
    );
    const r = clamp(
      Math.floor((nodeLat[i] - minLat) * invCellLat),
      0,
      rows - 1,
    );
    const cell = r * cols + c;
    nodeCell[i] = cell;
    cellCounts[cell]++;
  }

  const cellOffsets = new Int32Array(totalCells + 1);
  for (let i = 0; i < totalCells; i++) {
    cellOffsets[i + 1] = cellOffsets[i] + cellCounts[i];
  }

  const cellItems = new Int32Array(nodeCount);
  const writeCursor = cellOffsets.slice(0, totalCells);
  for (let i = 0; i < nodeCount; i++) {
    const cell = nodeCell[i];
    cellItems[writeCursor[cell]++] = i;
  }

  return {
    findNearestSegment: segmentIndex.findNearestSegment,

    findNearestNode(point: GeoPoint): number {
      const qcx = clamp(
        Math.floor((point.lon - minLon) * invCellLon),
        0,
        cols - 1,
      );
      const qcy = clamp(
        Math.floor((point.lat - minLat) * invCellLat),
        0,
        rows - 1,
      );
      // Lower bound on cos((point.lat + node.lat) * 0.5) across the whole grid
      const minCosLat = Math.cos(
        Math.max(maxAbsGridLat, Math.abs(point.lat)) * DEG_TO_RAD,
      );

      let bestNode = -1;
      let bestDistSq = Number.POSITIVE_INFINITY;

      const evaluateCell = (cx: number, cy: number) => {
        const cell = cy * cols + cx;
        const start = cellOffsets[cell];
        const end = cellOffsets[cell + 1];
        for (let k = start; k < end; k++) {
          const nodeId = cellItems[k];
          const nLat = nodeLat[nodeId];
          const nLon = nodeLon[nodeId];
          const cosLat = Math.cos(((point.lat + nLat) * 0.5) * DEG_TO_RAD);
          const dLat = point.lat - nLat;
          const dLon = (point.lon - nLon) * cosLat;
          const distSq = dLat * dLat + dLon * dLon;

          if (
            distSq < bestDistSq ||
            (distSq === bestDistSq && (bestNode === -1 || nodeId < bestNode))
          ) {
            bestDistSq = distSq;
            bestNode = nodeId;
          }
        }
      };

      const maxRadius = Math.max(qcx, cols - 1 - qcx, qcy, rows - 1 - qcy);
      for (let r = 0; r <= maxRadius; r++) {
        visitGridRing(qcx, qcy, r, cols, rows, evaluateCell);

        if (bestNode !== -1) {
          const bound = minUnvisitedDistSq(point, grid, qcx, qcy, r, minCosLat);
          if (bestDistSq < bound) {
            break;
          }
        }
      }

      return bestNode === -1 ? 0 : bestNode;
    },
  };
}
