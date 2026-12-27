import type { GeoPoint } from '../city-pack/format';
import { evaluateSegmentAtSolar, hasSunnySideCue } from './segment-sun';
import {
  createMinuteSolarCache,
  findNearestNode,
  isNodeInShade,
  shadeStretchPenalty,
  WALKING_SPEED_MPS,
  type MinuteSolarCache,
  type RoutingGraph,
  type SunnyRouteStep,
  type WalkCandidate,
} from './sunny-route';

export type SunLoopDurationMinutes = 15 | 30 | 45 | 60;

export const SUN_LOOP_PRESET_MINUTES: readonly SunLoopDurationMinutes[] = [
  15, 30, 45, 60,
];

export const SUN_LOOP_DURATION_SLACK = 0.1;
export const PARALLEL_CORRIDOR_THRESHOLD_METERS = 40;
const PARALLEL_CORRIDOR_ALIGNMENT_MIN = 0.5;
const PARALLEL_CORRIDOR_PENALTY_WEIGHT = 8.0;
const LOOP_SHADE_WEIGHT = 4.0;
const METERS_PER_DEG_LAT = 111_320;

export type CompassSector = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

const COMPASS_SECTORS: readonly CompassSector[] = [
  'N',
  'NE',
  'E',
  'SE',
  'S',
  'SW',
  'W',
  'NW',
];

const SECTOR_LABELS: Record<CompassSector, string> = {
  N: 'North Loop',
  NE: 'Northeast Loop',
  E: 'East Loop',
  SE: 'Southeast Loop',
  S: 'South Loop',
  SW: 'Southwest Loop',
  W: 'West Loop',
  NW: 'Northwest Loop',
};

export interface SunLoopRequest {
  origin: GeoPoint;
  targetDurationMinutes: SunLoopDurationMinutes;
  departureTimestampMs: number;
}

export interface SunLoopCandidate extends WalkCandidate {
  sector: CompassSector;
  bearingDeg: number;
}

export interface SunLoopPlan {
  origin: GeoPoint;
  originNode: number;
  targetDurationMinutes: SunLoopDurationMinutes;
  minDurationSeconds: number;
  maxDurationSeconds: number;
  departureTimestampMs: number;
  candidates: SunLoopCandidate[];
}

interface RawEdge {
  fromNode: number;
  toNode: number;
  segmentId: number;
  durationSeconds: number;
}

interface PlanarSegment {
  segmentId: number;
  startNode: number;
  endNode: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dx: number;
  dy: number;
}

interface LoopSearchState {
  node: number;
  cost: number;
  elapsedSeconds: number;
  continuousShadeSeconds: number;
  parent: LoopSearchState | null;
  viaSegmentId: number;
}

function buildPlanarSegments(graph: RoutingGraph): PlanarSegment[] {
  const { pack } = graph;
  const centerLat = pack.center.lat;
  const centerLon = pack.center.lon;
  const metersPerLon =
    METERS_PER_DEG_LAT * Math.cos((centerLat * Math.PI) / 180);

  const result: PlanarSegment[] = new Array(pack.segmentCount);
  for (let i = 0; i < pack.segmentCount; i++) {
    const startNode = pack.segmentStartNode[i];
    const endNode = pack.segmentEndNode[i];
    const ax = (pack.nodeLonE6[startNode] / 1_000_000 - centerLon) * metersPerLon;
    const ay = (pack.nodeLatE6[startNode] / 1_000_000 - centerLat) * METERS_PER_DEG_LAT;
    const bx = (pack.nodeLonE6[endNode] / 1_000_000 - centerLon) * metersPerLon;
    const by = (pack.nodeLatE6[endNode] / 1_000_000 - centerLat) * METERS_PER_DEG_LAT;
    const vx = bx - ax;
    const vy = by - ay;
    const len = Math.hypot(vx, vy) || 1;
    result[i] = {
      segmentId: i,
      startNode,
      endNode,
      ax,
      ay,
      bx,
      by,
      dx: vx / len,
      dy: vy / len,
    };
  }
  return result;
}

function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) {
    return Math.hypot(px - ax, py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function segmentToSegmentDistanceMeters(
  a: PlanarSegment,
  b: PlanarSegment,
): number {
  return Math.min(
    pointToSegmentDistance(a.ax, a.ay, b.ax, b.ay, b.bx, b.by),
    pointToSegmentDistance(a.bx, a.by, b.ax, b.ay, b.bx, b.by),
    pointToSegmentDistance(b.ax, b.ay, a.ax, a.ay, a.bx, a.by),
    pointToSegmentDistance(b.bx, b.by, a.ax, a.ay, a.bx, a.by),
  );
}

function computeParallelCorridorPenalty(
  segmentId: number,
  durationSeconds: number,
  referenceSegmentIds: readonly number[],
  planarSegments: readonly PlanarSegment[],
): number {
  if (referenceSegmentIds.length === 0) return 0;
  const candidate = planarSegments[segmentId];
  let maxCloseness = 0;

  for (const refId of referenceSegmentIds) {
    if (refId === segmentId) continue;
    const ref = planarSegments[refId];
    // Adjacent segments naturally meet at an intersection
    if (
      candidate.startNode === ref.startNode ||
      candidate.startNode === ref.endNode ||
      candidate.endNode === ref.startNode ||
      candidate.endNode === ref.endNode
    ) {
      continue;
    }

    const alignment = Math.abs(candidate.dx * ref.dx + candidate.dy * ref.dy);
    if (alignment < PARALLEL_CORRIDOR_ALIGNMENT_MIN) continue;

    const dist = segmentToSegmentDistanceMeters(candidate, ref);
    if (dist < PARALLEL_CORRIDOR_THRESHOLD_METERS) {
      const closeness = 1 - dist / PARALLEL_CORRIDOR_THRESHOLD_METERS;
      if (closeness > maxCloseness) {
        maxCloseness = closeness;
      }
    }
  }

  if (maxCloseness <= 0) return 0;
  return (
    durationSeconds * PARALLEL_CORRIDOR_PENALTY_WEIGHT * (0.5 + maxCloseness)
  );
}

function bearingBetweenPoints(from: GeoPoint, to: GeoPoint): number {
  const cosLat = Math.cos(((from.lat + to.lat) * 0.5 * Math.PI) / 180);
  const dNorth = to.lat - from.lat;
  const dEast = (to.lon - from.lon) * cosLat;
  if (Math.abs(dNorth) < 1e-12 && Math.abs(dEast) < 1e-12) return 0;
  return ((Math.atan2(dEast, dNorth) * 180) / Math.PI + 360) % 360;
}

function bearingToSector(bearingDeg: number): CompassSector {
  const normalized = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.floor(((normalized + 22.5) % 360) / 45);
  return COMPASS_SECTORS[idx];
}

function angularDifferenceDeg(a: number, b: number): number {
  const diff = Math.abs((((a - b) % 360) + 360) % 360);
  return diff > 180 ? 360 - diff : diff;
}

function popMinState(queue: LoopSearchState[]): LoopSearchState | undefined {
  if (queue.length === 0) return undefined;
  let minIdx = 0;
  for (let i = 1; i < queue.length; i++) {
    if (queue[i].cost < queue[minIdx].cost) {
      minIdx = i;
    }
  }
  const item = queue[minIdx];
  queue[minIdx] = queue[queue.length - 1];
  queue.pop();
  return item;
}

function reconstructEdges(
  goalState: LoopSearchState,
  graph: RoutingGraph,
): RawEdge[] {
  const edges: RawEdge[] = [];
  let cursor: LoopSearchState | null = goalState;
  while (cursor && cursor.parent) {
    const geom = graph.segments[cursor.viaSegmentId];
    edges.push({
      fromNode: cursor.parent.node,
      toNode: cursor.node,
      segmentId: cursor.viaSegmentId,
      durationSeconds: geom.lengthMeters / WALKING_SPEED_MPS,
    });
    cursor = cursor.parent;
  }
  edges.reverse();
  return edges;
}

function findFastestShadedExitLeg(
  graph: RoutingGraph,
  originNode: number,
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
): { anchorNode: number; exitEdges: RawEdge[]; exitDurationSeconds: number } {
  if (!isNodeInShade(graph, originNode, departureTimestampMs, solarCache)) {
    return { anchorNode: originNode, exitEdges: [], exitDurationSeconds: 0 };
  }

  const { pack, adjacency } = graph;
  const bestElapsed = new Float64Array(pack.nodeCount).fill(
    Number.POSITIVE_INFINITY,
  );
  const queue: LoopSearchState[] = [
    {
      node: originNode,
      cost: 0,
      elapsedSeconds: 0,
      continuousShadeSeconds: 0,
      parent: null,
      viaSegmentId: -1,
    },
  ];
  bestElapsed[originNode] = 0;

  while (queue.length > 0) {
    const current = popMinState(queue)!;
    if (current.elapsedSeconds > bestElapsed[current.node] + 1e-6) continue;

    const arrivalMs = departureTimestampMs + current.elapsedSeconds * 1000;
    if (
      current.node !== originNode &&
      !isNodeInShade(graph, current.node, arrivalMs, solarCache)
    ) {
      return {
        anchorNode: current.node,
        exitEdges: reconstructEdges(current, graph),
        exitDurationSeconds: current.elapsedSeconds,
      };
    }

    for (const seg of adjacency[current.node]) {
      if (seg.segmentId === current.viaSegmentId) continue;
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed < bestElapsed[seg.toNode] - 1e-6) {
        bestElapsed[seg.toNode] = nextElapsed;
        queue.push({
          node: seg.toNode,
          cost: nextElapsed,
          elapsedSeconds: nextElapsed,
          continuousShadeSeconds: nextElapsed,
          parent: current,
          viaSegmentId: seg.segmentId,
        });
      }
    }
  }

  return { anchorNode: originNode, exitEdges: [], exitDurationSeconds: 0 };
}

function runOutboundTree(
  graph: RoutingGraph,
  anchorNode: number,
  startTimestampMs: number,
  maxElapsedSeconds: number,
  forbiddenSegments: ReadonlySet<number>,
  solarCache: MinuteSolarCache,
): Map<number, LoopSearchState> {
  const { pack, adjacency } = graph;
  const bestByNode = new Map<number, LoopSearchState>();
  const queue: LoopSearchState[] = [];

  const startState: LoopSearchState = {
    node: anchorNode,
    cost: 0,
    elapsedSeconds: 0,
    continuousShadeSeconds: 0,
    parent: null,
    viaSegmentId: -1,
  };
  bestByNode.set(anchorNode, startState);
  queue.push(startState);

  while (queue.length > 0) {
    const current = popMinState(queue)!;
    const best = bestByNode.get(current.node);
    if (best && current.cost > best.cost + 1e-6) continue;

    for (const seg of adjacency[current.node]) {
      if (
        seg.segmentId === current.viaSegmentId ||
        forbiddenSegments.has(seg.segmentId)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed > maxElapsedSeconds) continue;

      const arrivalMs = startTimestampMs + current.elapsedSeconds * 1000;
      const solar = solarCache.getSolar(arrivalMs);
      const sunState = evaluateSegmentAtSolar(
        pack,
        seg.segmentId,
        solar.binIndex,
        solar.elevationDeg,
      );

      const nextShade = sunState.sunlit
        ? 0
        : current.continuousShadeSeconds + seg.durationSeconds;
      const shadeDelta = sunState.sunlit
        ? 0
        : shadeStretchPenalty(nextShade, LOOP_SHADE_WEIGHT) -
          shadeStretchPenalty(current.continuousShadeSeconds, LOOP_SHADE_WEIGHT);

      const nextCost = current.cost + seg.durationSeconds + shadeDelta;
      const prev = bestByNode.get(seg.toNode);
      if (!prev || nextCost < prev.cost - 1e-6) {
        const nextState: LoopSearchState = {
          node: seg.toNode,
          cost: nextCost,
          elapsedSeconds: nextElapsed,
          continuousShadeSeconds: nextShade,
          parent: current,
          viaSegmentId: seg.segmentId,
        };
        bestByNode.set(seg.toNode, nextState);
        queue.push(nextState);
      }
    }
  }

  return bestByNode;
}

function searchLeg(
  graph: RoutingGraph,
  startNode: number,
  goalNode: number,
  startTimestampMs: number,
  initialShadeSeconds: number,
  maxLegSeconds: number,
  forbiddenSegments: ReadonlySet<number>,
  parallelReferenceSegments: readonly number[],
  planarSegments: readonly PlanarSegment[],
  solarCache: MinuteSolarCache,
): LoopSearchState | null {
  const { pack, adjacency } = graph;
  const bestCost = new Float64Array(pack.nodeCount).fill(
    Number.POSITIVE_INFINITY,
  );
  const queue: LoopSearchState[] = [
    {
      node: startNode,
      cost: 0,
      elapsedSeconds: 0,
      continuousShadeSeconds: initialShadeSeconds,
      parent: null,
      viaSegmentId: -1,
    },
  ];
  bestCost[startNode] = 0;

  while (queue.length > 0) {
    const current = popMinState(queue)!;
    if (current.node === goalNode) {
      return current;
    }
    if (current.cost > bestCost[current.node] + 1e-6) continue;

    for (const seg of adjacency[current.node]) {
      if (
        seg.segmentId === current.viaSegmentId ||
        forbiddenSegments.has(seg.segmentId)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed > maxLegSeconds) continue;

      const arrivalMs = startTimestampMs + current.elapsedSeconds * 1000;
      const solar = solarCache.getSolar(arrivalMs);
      const sunState = evaluateSegmentAtSolar(
        pack,
        seg.segmentId,
        solar.binIndex,
        solar.elevationDeg,
      );

      const nextShade = sunState.sunlit
        ? 0
        : current.continuousShadeSeconds + seg.durationSeconds;
      const shadeDelta = sunState.sunlit
        ? 0
        : shadeStretchPenalty(nextShade, LOOP_SHADE_WEIGHT) -
          shadeStretchPenalty(current.continuousShadeSeconds, LOOP_SHADE_WEIGHT);

      const parallelPenalty = computeParallelCorridorPenalty(
        seg.segmentId,
        seg.durationSeconds,
        parallelReferenceSegments,
        planarSegments,
      );

      const nextCost =
        current.cost + seg.durationSeconds + shadeDelta + parallelPenalty;
      if (nextCost < bestCost[seg.toNode] - 1e-6) {
        bestCost[seg.toNode] = nextCost;
        queue.push({
          node: seg.toNode,
          cost: nextCost,
          elapsedSeconds: nextElapsed,
          continuousShadeSeconds: nextShade,
          parent: current,
          viaSegmentId: seg.segmentId,
        });
      }
    }
  }

  return null;
}

function findBlockDetour(
  graph: RoutingGraph,
  startNode: number,
  goalNode: number,
  maxDetourSeconds: number,
  forbiddenSegments: ReadonlySet<number>,
  timestampMs: number,
  solarCache: MinuteSolarCache,
  maxHops = 5,
): RawEdge[] | null {
  interface DetourState {
    node: number;
    hops: number;
    elapsedSeconds: number;
    shadeSeconds: number;
    edges: RawEdge[];
    usedSegs: Set<number>;
  }

  const queue: DetourState[] = [
    {
      node: startNode,
      hops: 0,
      elapsedSeconds: 0,
      shadeSeconds: 0,
      edges: [],
      usedSegs: new Set<number>(),
    },
  ];

  let best: DetourState | null = null;
  const solar = solarCache.getSolar(timestampMs);

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.hops >= maxHops) continue;

    for (const seg of graph.adjacency[current.node]) {
      if (
        forbiddenSegments.has(seg.segmentId) ||
        current.usedSegs.has(seg.segmentId)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed > maxDetourSeconds) continue;

      const sunState = evaluateSegmentAtSolar(
        graph.pack,
        seg.segmentId,
        solar.binIndex,
        solar.elevationDeg,
      );
      const nextShade =
        current.shadeSeconds + (sunState.sunlit ? 0 : seg.durationSeconds);

      const nextEdge: RawEdge = {
        fromNode: current.node,
        toNode: seg.toNode,
        segmentId: seg.segmentId,
        durationSeconds: seg.durationSeconds,
      };
      const nextEdges = [...current.edges, nextEdge];

      if (seg.toNode === goalNode) {
        if (
          !best ||
          nextShade < best.shadeSeconds - 1e-3 ||
          (Math.abs(nextShade - best.shadeSeconds) <= 1e-3 &&
            nextElapsed > best.elapsedSeconds)
        ) {
          best = {
            node: seg.toNode,
            hops: current.hops + 1,
            elapsedSeconds: nextElapsed,
            shadeSeconds: nextShade,
            edges: nextEdges,
            usedSegs: current.usedSegs,
          };
        }
        continue;
      }

      if (current.hops + 1 < maxHops) {
        const nextUsed = new Set(current.usedSegs);
        nextUsed.add(seg.segmentId);
        queue.push({
          node: seg.toNode,
          hops: current.hops + 1,
          elapsedSeconds: nextElapsed,
          shadeSeconds: nextShade,
          edges: nextEdges,
          usedSegs: nextUsed,
        });
      }
    }
  }

  return best ? best.edges : null;
}

function expandLoopToMinDuration(
  graph: RoutingGraph,
  initialEdges: RawEdge[],
  bodyMinSec: number,
  bodyMaxSec: number,
  bodyStartMs: number,
  exitSegmentIds: ReadonlySet<number>,
  solarCache: MinuteSolarCache,
): RawEdge[] {
  const edges = [...initialEdges];
  let totalSec = edges.reduce((sum, e) => sum + e.durationSeconds, 0);

  for (let iter = 0; iter < 30 && totalSec < bodyMinSec; iter++) {
    const usedSegments = new Set<number>(exitSegmentIds);
    for (const e of edges) usedSegments.add(e.segmentId);

    let bestIndex = -1;
    let bestDetour: RawEdge[] | null = null;
    let bestGain = 0;

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      const maxAllowedDetour = bodyMaxSec - totalSec + edge.durationSeconds;
      if (maxAllowedDetour <= edge.durationSeconds + 1) continue;

      const detour = findBlockDetour(
        graph,
        edge.fromNode,
        edge.toNode,
        maxAllowedDetour,
        usedSegments,
        bodyStartMs + totalSec * 500,
        solarCache,
      );
      if (!detour) continue;

      const detourSec = detour.reduce((s, d) => s + d.durationSeconds, 0);
      const gain = detourSec - edge.durationSeconds;
      if (gain > 1 && totalSec + gain <= bodyMaxSec + 1e-6) {
        if (gain > bestGain) {
          bestGain = gain;
          bestIndex = i;
          bestDetour = detour;
        }
      }
    }

    if (bestIndex === -1 || !bestDetour) break;
    edges.splice(bestIndex, 1, ...bestDetour);
    totalSec += bestGain;
  }

  return edges;
}

interface ScoredLoopCandidate {
  candidate: SunLoopCandidate;
  score: number;
  signature: string;
}

function materializeLoopCandidate(
  graph: RoutingGraph,
  fullEdges: readonly RawEdge[],
  originPoint: GeoPoint,
  targetSeconds: number,
  departureTimestampMs: number,
  planarSegments: readonly PlanarSegment[],
  solarCache: MinuteSolarCache,
): ScoredLoopCandidate | null {
  const { pack, segments } = graph;
  const steps: SunnyRouteStep[] = [];
  let elapsedSeconds = 0;
  let distanceMeters = 0;
  let sunlitSeconds = 0;
  let currentShadeSeconds = 0;
  let longestShadeStretchSeconds = 0;
  let sunnySideCueCount = 0;

  const cosLat = Math.cos((originPoint.lat * Math.PI) / 180);
  let weightedNorth = 0;
  let weightedEast = 0;

  for (const raw of fullEdges) {
    const geom = segments[raw.segmentId];
    const durationSeconds = geom.lengthMeters / WALKING_SPEED_MPS;
    const arrivalTimestampMs = departureTimestampMs + elapsedSeconds * 1000;
    const solar = solarCache.getSolar(arrivalTimestampMs);
    const sunState = evaluateSegmentAtSolar(
      pack,
      raw.segmentId,
      solar.binIndex,
      solar.elevationDeg,
    );

    const start: GeoPoint = {
      lat: pack.nodeLatE6[raw.fromNode] / 1_000_000,
      lon: pack.nodeLonE6[raw.fromNode] / 1_000_000,
    };
    const end: GeoPoint = {
      lat: pack.nodeLatE6[raw.toNode] / 1_000_000,
      lon: pack.nodeLonE6[raw.toNode] / 1_000_000,
    };

    const midLat = (start.lat + end.lat) * 0.5;
    const midLon = (start.lon + end.lon) * 0.5;
    weightedNorth += (midLat - originPoint.lat) * geom.lengthMeters;
    weightedEast += (midLon - originPoint.lon) * cosLat * geom.lengthMeters;

    if (sunState.sunlit) {
      sunlitSeconds += durationSeconds;
      currentShadeSeconds = 0;
    } else {
      currentShadeSeconds += durationSeconds;
      if (currentShadeSeconds > longestShadeStretchSeconds) {
        longestShadeStretchSeconds = currentShadeSeconds;
      }
    }

    if (hasSunnySideCue(geom.hasDualSidewalks, sunState.sunnySide)) {
      sunnySideCueCount++;
    }

    steps.push({
      segmentId: raw.segmentId,
      fromNode: raw.fromNode,
      toNode: raw.toNode,
      start,
      end,
      segmentStart: geom.start,
      segmentEnd: geom.end,
      lengthMeters: geom.lengthMeters,
      durationSeconds,
      arrivalTimestampMs,
      sunlit: sunState.sunlit,
      sunnySide: sunState.sunnySide,
      hasDualSidewalks: geom.hasDualSidewalks,
      isEndpointLeg: false,
    });

    elapsedSeconds += durationSeconds;
    distanceMeters += geom.lengthMeters;
  }

  // Mark initial and final unbroken Shade stretches as Endpoint Legs
  for (let i = 0; i < steps.length && !steps[i].sunlit; i++) {
    steps[i].isEndpointLeg = true;
  }
  for (let i = steps.length - 1; i >= 0 && !steps[i].sunlit; i--) {
    steps[i].isEndpointLeg = true;
  }

  // Verify zero repeated Street Segments in the sunlit body
  const bodySegments = new Set<number>();
  for (const step of steps) {
    if (step.isEndpointLeg) continue;
    if (bodySegments.has(step.segmentId)) {
      return null;
    }
    bodySegments.add(step.segmentId);
  }

  // Compute parallel corridor overlap between first half and second half of body
  const bodySteps = steps.filter((s) => !s.isEndpointLeg);
  const splitIdx = Math.floor(bodySteps.length / 2);
  const firstHalfIds = bodySteps.slice(0, splitIdx).map((s) => s.segmentId);
  let totalParallelPenalty = 0;
  for (let i = splitIdx; i < bodySteps.length; i++) {
    totalParallelPenalty += computeParallelCorridorPenalty(
      bodySteps[i].segmentId,
      bodySteps[i].durationSeconds,
      firstHalfIds,
      planarSegments,
    );
  }

  const sunlitPercent =
    elapsedSeconds > 0
      ? Math.round((sunlitSeconds / elapsedSeconds) * 100)
      : 100;

  const bearingDeg =
    Math.abs(weightedNorth) < 1e-12 && Math.abs(weightedEast) < 1e-12
      ? 0
      : ((Math.atan2(weightedEast, weightedNorth) * 180) / Math.PI + 360) % 360;
  const sector = bearingToSector(bearingDeg);

  const durationErrorRatio =
    Math.abs(elapsedSeconds - targetSeconds) / Math.max(1, targetSeconds);

  // Higher score is better
  const score =
    sunlitPercent * 2.0 -
    shadeStretchPenalty(longestShadeStretchSeconds, 1.5) * 0.2 -
    totalParallelPenalty * 0.15 -
    durationErrorRatio * 20;

  const candidate: SunLoopCandidate = {
    id: `loop-${sector.toLowerCase()}`,
    label: SECTOR_LABELS[sector],
    sector,
    bearingDeg,
    durationSeconds: elapsedSeconds,
    distanceMeters,
    sunlitPercent,
    longestShadeStretchSeconds,
    sunnySideCueCount,
    steps,
  };

  return {
    candidate,
    score,
    signature: steps.map((s) => s.segmentId).join(','),
  };
}

function selectDirectionalChampions(
  championsBySector: Map<CompassSector, ScoredLoopCandidate>,
): SunLoopCandidate[] {
  const all = Array.from(championsBySector.values()).sort(
    (a, b) => b.score - a.score,
  );
  if (all.length <= 3) {
    return all.map((entry, idx) => ({
      ...entry.candidate,
      id: `loop-${entry.candidate.sector.toLowerCase()}-${idx}`,
    }));
  }

  const chosen: ScoredLoopCandidate[] = [all[0]];
  const remaining = all.slice(1);

  while (chosen.length < 3 && remaining.length > 0) {
    let bestIdx = 0;
    let bestCombined = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      let minAngle = 180;
      for (const picked of chosen) {
        const angle = angularDifferenceDeg(
          item.candidate.bearingDeg,
          picked.candidate.bearingDeg,
        );
        if (angle < minAngle) minAngle = angle;
      }
      // Strongly reward wide angular spread (~90-120 deg) alongside loop quality
      const combined = item.score + Math.min(minAngle, 120) * 1.2;
      if (combined > bestCombined) {
        bestCombined = combined;
        bestIdx = i;
      }
    }
    chosen.push(remaining[bestIdx]);
    remaining.splice(bestIdx, 1);
  }

  return chosen.map((entry, idx) => ({
    ...entry.candidate,
    id: `loop-${entry.candidate.sector.toLowerCase()}-${idx}`,
  }));
}

export function planSunLoopsOnGraph(
  graph: RoutingGraph,
  request: SunLoopRequest,
): SunLoopPlan {
  const { pack } = graph;
  const originNode = findNearestNode(pack, request.origin);
  const originPoint: GeoPoint = {
    lat: pack.nodeLatE6[originNode] / 1_000_000,
    lon: pack.nodeLonE6[originNode] / 1_000_000,
  };

  const targetSeconds = request.targetDurationMinutes * 60;
  const minDurationSeconds = Math.round(
    targetSeconds * (1 - SUN_LOOP_DURATION_SLACK),
  );
  const maxDurationSeconds = Math.round(
    targetSeconds * (1 + SUN_LOOP_DURATION_SLACK),
  );

  const solarCache = createMinuteSolarCache(pack);
  const planarSegments = buildPlanarSegments(graph);

  const { anchorNode, exitEdges, exitDurationSeconds } =
    findFastestShadedExitLeg(
      graph,
      originNode,
      request.departureTimestampMs,
      solarCache,
    );

  const exitSegmentIds = new Set(exitEdges.map((e) => e.segmentId));
  const reverseExitEdges: RawEdge[] = [...exitEdges].reverse().map((e) => ({
    fromNode: e.toNode,
    toNode: e.fromNode,
    segmentId: e.segmentId,
    durationSeconds: e.durationSeconds,
  }));

  const bodyTargetSec = Math.max(60, targetSeconds - 2 * exitDurationSeconds);
  const bodyMinSec = Math.max(0, minDurationSeconds - 2 * exitDurationSeconds);
  const bodyMaxSec = Math.max(60, maxDurationSeconds - 2 * exitDurationSeconds);
  const bodyStartMs = request.departureTimestampMs + exitDurationSeconds * 1000;

  const outboundTree = runOutboundTree(
    graph,
    anchorNode,
    bodyStartMs,
    bodyMaxSec * 0.65,
    exitSegmentIds,
    solarCache,
  );

  const anchorPoint: GeoPoint = {
    lat: pack.nodeLatE6[anchorNode] / 1_000_000,
    lon: pack.nodeLonE6[anchorNode] / 1_000_000,
  };

  // Bucket reachable turnaround nodes by compass sector from anchorNode
  const nodesBySector = new Map<
    CompassSector,
    Array<{ node: number; state: LoopSearchState; bearing: number }>
  >();
  for (const sector of COMPASS_SECTORS) {
    nodesBySector.set(sector, []);
  }

  for (const [node, state] of outboundTree.entries()) {
    if (node === anchorNode || state.elapsedSeconds <= 0) continue;
    const pt: GeoPoint = {
      lat: pack.nodeLatE6[node] / 1_000_000,
      lon: pack.nodeLonE6[node] / 1_000_000,
    };
    const bearing = bearingBetweenPoints(anchorPoint, pt);
    const sector = bearingToSector(bearing);
    nodesBySector.get(sector)!.push({ node, state, bearing });
  }

  const championsBySector = new Map<CompassSector, ScoredLoopCandidate>();

  const considerBody = (rawBodyEdges: RawEdge[]) => {
    let bodyEdges = rawBodyEdges;
    let bodyDuration = bodyEdges.reduce((s, e) => s + e.durationSeconds, 0);

    if (bodyDuration < bodyMinSec) {
      bodyEdges = expandLoopToMinDuration(
        graph,
        bodyEdges,
        bodyMinSec,
        bodyMaxSec,
        bodyStartMs,
        exitSegmentIds,
        solarCache,
      );
      bodyDuration = bodyEdges.reduce((s, e) => s + e.durationSeconds, 0);
    }

    const totalDuration = bodyDuration + 2 * exitDurationSeconds;
    if (
      totalDuration < minDurationSeconds - 1e-6 ||
      totalDuration > maxDurationSeconds + 1e-6
    ) {
      return;
    }

    const fullEdges = [...exitEdges, ...bodyEdges, ...reverseExitEdges];
    const scored = materializeLoopCandidate(
      graph,
      fullEdges,
      originPoint,
      targetSeconds,
      request.departureTimestampMs,
      planarSegments,
      solarCache,
    );
    if (!scored) return;

    const existing = championsBySector.get(scored.candidate.sector);
    if (!existing || scored.score > existing.score) {
      championsBySector.set(scored.candidate.sector, scored);
    }
  };

  // Try direct turnaround loops + two-waypoint loops in every compass sector
  const targetRadii = [
    bodyTargetSec * 0.48,
    bodyTargetSec * 0.36,
    bodyTargetSec * 0.56,
  ];

  for (let sIdx = 0; sIdx < COMPASS_SECTORS.length; sIdx++) {
    const sector = COMPASS_SECTORS[sIdx];
    const bucket = nodesBySector.get(sector)!;
    if (bucket.length === 0) continue;

    // Pick up to 3 turnaround waypoints near target radii
    const pickedNodes = new Set<number>();
    const waypoints: Array<{ node: number; state: LoopSearchState }> = [];
    for (const radius of targetRadii) {
      let best: { node: number; state: LoopSearchState } | null = null;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const item of bucket) {
        if (pickedNodes.has(item.node)) continue;
        const diff = Math.abs(item.state.elapsedSeconds - radius);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = item;
        }
      }
      if (best) {
        pickedNodes.add(best.node);
        waypoints.push(best);
      }
    }

    // Strategy 1: single turnaround (anchor -> W -> anchor)
    for (const wp of waypoints) {
      const outEdges = reconstructEdges(wp.state, graph);
      const outSegIds = outEdges.map((e) => e.segmentId);
      const forbidden = new Set<number>(exitSegmentIds);
      for (const id of outSegIds) forbidden.add(id);

      const retGoal = searchLeg(
        graph,
        wp.node,
        anchorNode,
        bodyStartMs + wp.state.elapsedSeconds * 1000,
        wp.state.continuousShadeSeconds,
        bodyMaxSec - wp.state.elapsedSeconds,
        forbidden,
        outSegIds,
        planarSegments,
        solarCache,
      );
      if (retGoal) {
        considerBody([...outEdges, ...reconstructEdges(retGoal, graph)]);
      }
    }

    // Strategy 2: two-waypoint loop (anchor -> W1 -> W2 -> anchor) using adjacent sector
    const nextSector = COMPASS_SECTORS[(sIdx + 1) % COMPASS_SECTORS.length];
    const nextBucket = nodesBySector.get(nextSector)!;
    if (nextBucket.length > 0 && waypoints.length > 0) {
      const w1 = waypoints[0];
      const w2Target = bodyTargetSec * 0.34;
      let w2 = nextBucket[0];
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const item of nextBucket) {
        const diff = Math.abs(item.state.elapsedSeconds - w2Target);
        if (diff < bestDiff) {
          bestDiff = diff;
          w2 = item;
        }
      }

      const leg1 = reconstructEdges(w1.state, graph);
      const leg1Ids = leg1.map((e) => e.segmentId);
      const forbidLeg2 = new Set<number>(exitSegmentIds);
      for (const id of leg1Ids) forbidLeg2.add(id);

      const leg2Goal = searchLeg(
        graph,
        w1.node,
        w2.node,
        bodyStartMs + w1.state.elapsedSeconds * 1000,
        w1.state.continuousShadeSeconds,
        bodyMaxSec - w1.state.elapsedSeconds,
        forbidLeg2,
        leg1Ids,
        planarSegments,
        solarCache,
      );
      if (leg2Goal) {
        const leg2 = reconstructEdges(leg2Goal, graph);
        const leg12Ids = [...leg1Ids, ...leg2.map((e) => e.segmentId)];
        const forbidLeg3 = new Set<number>(exitSegmentIds);
        for (const id of leg12Ids) forbidLeg3.add(id);

        const elapsed12 = w1.state.elapsedSeconds + leg2Goal.elapsedSeconds;
        const leg3Goal = searchLeg(
          graph,
          w2.node,
          anchorNode,
          bodyStartMs + elapsed12 * 1000,
          leg2Goal.continuousShadeSeconds,
          bodyMaxSec - elapsed12,
          forbidLeg3,
          leg12Ids,
          planarSegments,
          solarCache,
        );
        if (leg3Goal) {
          considerBody([...leg1, ...leg2, ...reconstructEdges(leg3Goal, graph)]);
        }
      }
    }
  }

  return {
    origin: request.origin,
    originNode,
    targetDurationMinutes: request.targetDurationMinutes,
    minDurationSeconds,
    maxDurationSeconds,
    departureTimestampMs: request.departureTimestampMs,
    candidates: selectDirectionalChampions(championsBySector),
  };
}
