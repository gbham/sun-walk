import type { GeoPoint } from '../city-pack/format';
import { findDaylightWindow } from './daylight';
import { MinHeap } from './min-heap';
import { evaluateSegmentAtSolar } from './segment-sun';
import {
  createMinuteSolarCache,
  evaluateWalkTraversals,
  findNearestNode,
  heuristicSecondsToNode,
  isNodeInShade,
  shadeStretchPenalty,
  type MinuteSolarCache,
  type RoutingGraph,
  type SegmentTraversal,
  type WalkCandidate,
  type WalkPreferences,
} from './sunny-route';
import {
  computeDirectedSegmentMetrics,
  computeTerrainPenaltySeconds,
  isSegmentAllowed,
  type DirectedSegmentMetrics,
} from './terrain-pace';

export type SunLoopDurationMinutes = 15 | 30 | 45 | 60;

export const SUN_LOOP_PRESET_MINUTES: readonly SunLoopDurationMinutes[] = [
  15, 30, 45, 60,
];

export const SUN_LOOP_DURATION_SLACK = 0.1;
export const PARALLEL_CORRIDOR_THRESHOLD_METERS = 40;
const PARALLEL_CORRIDOR_ALIGNMENT_MIN = 0.5;
const PARALLEL_CORRIDOR_PENALTY_WEIGHT = 8.0;
const LOOP_SHADE_WEIGHT = 4.0;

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

export interface SunLoopRequest extends WalkPreferences {
  origin: GeoPoint;
  targetDurationMinutes: SunLoopDurationMinutes;
  departureTimestampMs: number;
  capAtSunset?: boolean;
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
  cappedAtSunset: boolean;
  sunsetTimestampMs: number | null;
  remainingDaylightSeconds: number | null;
  candidates: SunLoopCandidate[];
}

export interface TimedSegmentTraversal extends SegmentTraversal {
  durationSeconds: number;
}

export interface PlanarSegment {
  segmentId: number;
  startNode: number;
  endNode: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  dx: number;
  dy: number;
}

export interface LoopSearchState {
  node: number;
  cost: number;
  elapsedSeconds: number;
  continuousShadeSeconds: number;
  parent: LoopSearchState | null;
  viaSegmentId: number;
}

export interface LoopPlanContext {
  graph: RoutingGraph;
  planarSegments: readonly PlanarSegment[];
  solarCache: MinuteSolarCache;
  exitSegmentIds: ReadonlySet<number>;
  preferences: WalkPreferences;
  sunsetTimestampMs: number | null;
}

const planarSegmentsCache = new WeakMap<RoutingGraph, PlanarSegment[]>();

export function buildPlanarSegments(graph: RoutingGraph): PlanarSegment[] {
  const { pack, nodeX, nodeY } = graph;
  const result: PlanarSegment[] = new Array(pack.segmentCount);
  for (let i = 0; i < pack.segmentCount; i++) {
    const startNode = pack.segmentStartNode[i];
    const endNode = pack.segmentEndNode[i];
    const ax = nodeX[startNode];
    const ay = nodeY[startNode];
    const bx = nodeX[endNode];
    const by = nodeY[endNode];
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
      minX: ax < bx ? ax : bx,
      maxX: ax > bx ? ax : bx,
      minY: ay < by ? ay : by,
      maxY: ay > by ? ay : by,
      dx: vx / len,
      dy: vy / len,
    };
  }
  return result;
}

export function getPlanarSegments(graph: RoutingGraph): PlanarSegment[] {
  let cached = planarSegmentsCache.get(graph);
  if (!cached) {
    cached = buildPlanarSegments(graph);
    planarSegmentsCache.set(graph, cached);
  }
  return cached;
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

    if (
      candidate.maxX + PARALLEL_CORRIDOR_THRESHOLD_METERS < ref.minX ||
      ref.maxX + PARALLEL_CORRIDOR_THRESHOLD_METERS < candidate.minX ||
      candidate.maxY + PARALLEL_CORRIDOR_THRESHOLD_METERS < ref.minY ||
      ref.maxY + PARALLEL_CORRIDOR_THRESHOLD_METERS < candidate.minY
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

function getDirectedDurationSeconds(
  graph: RoutingGraph,
  fromNode: number,
  toNode: number,
  segmentId: number,
): number {
  const directed = graph.adjacency[fromNode].find(
    (adj) => adj.segmentId === segmentId && adj.toNode === toNode,
  );
  if (directed) {
    return directed.durationSeconds;
  }
  const geom = graph.segments[segmentId];
  return computeDirectedSegmentMetrics(
    geom,
    fromNode === graph.pack.segmentStartNode[segmentId] ? 'forward' : 'reverse',
  ).durationSeconds;
}

export function reconstructSegments(
  goalState: LoopSearchState,
  graph: RoutingGraph,
): TimedSegmentTraversal[] {
  const traversals: TimedSegmentTraversal[] = [];
  let cursor: LoopSearchState | null = goalState;
  while (cursor && cursor.parent) {
    traversals.push({
      fromNode: cursor.parent.node,
      toNode: cursor.node,
      segmentId: cursor.viaSegmentId,
      durationSeconds: getDirectedDurationSeconds(
        graph,
        cursor.parent.node,
        cursor.node,
        cursor.viaSegmentId,
      ),
    });
    cursor = cursor.parent;
  }
  traversals.reverse();
  return traversals;
}

function findFastestShadedExit(
  graph: RoutingGraph,
  originNode: number,
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences,
  forbiddenSegments?: ReadonlySet<number>,
): {
  anchorNode: number;
  exitSegments: TimedSegmentTraversal[];
  exitDurationSeconds: number;
} | null {
  const { adjacency } = graph;
  const bestCost = new Map<number, number>();
  const heap = new MinHeap<LoopSearchState>();
  const startState: LoopSearchState = {
    node: originNode,
    cost: 0,
    elapsedSeconds: 0,
    continuousShadeSeconds: 0,
    parent: null,
    viaSegmentId: -1,
  };
  bestCost.set(originNode, 0);
  heap.push(startState, 0);

  while (heap.size > 0) {
    const current = heap.pop()!;
    const currentBest = bestCost.get(current.node);
    if (currentBest !== undefined && current.cost > currentBest + 1e-6) {
      continue;
    }

    const arrivalMs = departureTimestampMs + current.elapsedSeconds * 1000;
    if (
      current.node !== originNode &&
      !isNodeInShade(graph, current.node, arrivalMs, solarCache, preferences)
    ) {
      return {
        anchorNode: current.node,
        exitSegments: reconstructSegments(current, graph),
        exitDurationSeconds: current.elapsedSeconds,
      };
    }

    for (const seg of adjacency[current.node]) {
      if (
        seg.segmentId === current.viaSegmentId ||
        forbiddenSegments?.has(seg.segmentId) ||
        !isSegmentAllowed(seg, preferences)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      const nextCost =
        current.cost +
        seg.durationSeconds +
        computeTerrainPenaltySeconds(seg, preferences);
      const prevBest = bestCost.get(seg.toNode);
      if (prevBest === undefined || nextCost < prevBest - 1e-6) {
        bestCost.set(seg.toNode, nextCost);
        heap.push(
          {
            node: seg.toNode,
            cost: nextCost,
            elapsedSeconds: nextElapsed,
            continuousShadeSeconds: nextElapsed,
            parent: current,
            viaSegmentId: seg.segmentId,
          },
          nextCost,
        );
      }
    }
  }

  return null;
}

function findUnavoidableShadedEndpointLeg(
  graph: RoutingGraph,
  originNode: number,
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences,
): {
  anchorNode: number;
  exitSegments: TimedSegmentTraversal[];
  exitDurationSeconds: number;
} {
  if (
    !isNodeInShade(
      graph,
      originNode,
      departureTimestampMs,
      solarCache,
      preferences,
    )
  ) {
    return { anchorNode: originNode, exitSegments: [], exitDurationSeconds: 0 };
  }

  const fastest = findFastestShadedExit(
    graph,
    originNode,
    departureTimestampMs,
    solarCache,
    preferences,
  );
  if (!fastest || fastest.exitSegments.length === 0) {
    return { anchorNode: originNode, exitSegments: [], exitDurationSeconds: 0 };
  }

  // Only retrace the Endpoint Leg when the origin has a single fast way out;
  // if another shaded exit reaches sunlight just as quickly, keep the full loop
  // segment-disjoint instead of forcing a retrace.
  const firstExitIds = new Set(fastest.exitSegments.map((s) => s.segmentId));
  const alternative = findFastestShadedExit(
    graph,
    originNode,
    departureTimestampMs,
    solarCache,
    preferences,
    firstExitIds,
  );
  if (
    alternative &&
    alternative.exitDurationSeconds <=
      Math.max(fastest.exitDurationSeconds * 1.5, 30)
  ) {
    return { anchorNode: originNode, exitSegments: [], exitDurationSeconds: 0 };
  }

  return fastest;
}

function evaluateSegmentStepCost(
  ctx: LoopPlanContext,
  segmentId: number,
  metrics: Pick<
    DirectedSegmentMetrics,
    'climbMeters' | 'maxSlope' | 'durationSeconds'
  >,
  arrivalTimestampMs: number,
  currentShadeSeconds: number,
  parallelReferenceSegments: readonly number[],
): { nextShadeSeconds: number; stepCost: number } {
  const { durationSeconds } = metrics;
  const solar = ctx.solarCache.getSolar(arrivalTimestampMs);
  const sunState = evaluateSegmentAtSolar(
    ctx.graph.pack,
    segmentId,
    solar.binIndex,
    solar.elevationDeg,
  );
  const nextShadeSeconds = sunState.sunlit
    ? 0
    : currentShadeSeconds + durationSeconds;
  const shadeDelta = sunState.sunlit
    ? 0
    : shadeStretchPenalty(nextShadeSeconds, LOOP_SHADE_WEIGHT) -
      shadeStretchPenalty(currentShadeSeconds, LOOP_SHADE_WEIGHT);
  const terrainPenalty = computeTerrainPenaltySeconds(metrics, ctx.preferences);
  const parallelPenalty = computeParallelCorridorPenalty(
    segmentId,
    durationSeconds,
    parallelReferenceSegments,
    ctx.planarSegments,
  );

  return {
    nextShadeSeconds,
    stepCost: durationSeconds + terrainPenalty + shadeDelta + parallelPenalty,
  };
}

export function runShortestTree(
  ctx: LoopPlanContext,
  startNode: number,
  goalNode: number | null,
  startTimestampMs: number,
  initialShadeSeconds: number,
  maxElapsedSeconds: number,
  forbiddenSegments: ReadonlySet<number>,
  parallelReferenceSegments: readonly number[],
): Map<number, LoopSearchState> {
  const { adjacency } = ctx.graph;
  const bestByNode = new Map<number, LoopSearchState>();
  const heap = new MinHeap<LoopSearchState>();

  const startState: LoopSearchState = {
    node: startNode,
    cost: 0,
    elapsedSeconds: 0,
    continuousShadeSeconds: initialShadeSeconds,
    parent: null,
    viaSegmentId: -1,
  };
  bestByNode.set(startNode, startState);
  heap.push(
    startState,
    goalNode !== null ? heuristicSecondsToNode(ctx.graph, startNode, goalNode) : 0,
  );

  while (heap.size > 0) {
    const current = heap.pop()!;
    if (goalNode !== null && current.node === goalNode) {
      bestByNode.set(goalNode, current);
      return bestByNode;
    }
    const best = bestByNode.get(current.node);
    if (best && current.cost > best.cost + 1e-6) continue;

    for (const seg of adjacency[current.node]) {
      if (
        seg.segmentId === current.viaSegmentId ||
        forbiddenSegments.has(seg.segmentId) ||
        !isSegmentAllowed(seg, ctx.preferences)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed > maxElapsedSeconds) continue;

      const h =
        goalNode !== null
          ? heuristicSecondsToNode(ctx.graph, seg.toNode, goalNode)
          : 0;
      if (goalNode !== null && nextElapsed + h > maxElapsedSeconds + 1e-6) {
        continue;
      }

      const arrivalMs = startTimestampMs + current.elapsedSeconds * 1000;
      const { nextShadeSeconds, stepCost } = evaluateSegmentStepCost(
        ctx,
        seg.segmentId,
        seg,
        arrivalMs,
        current.continuousShadeSeconds,
        parallelReferenceSegments,
      );

      const nextCost = current.cost + stepCost;
      const prev = bestByNode.get(seg.toNode);
      if (!prev || nextCost < prev.cost - 1e-6) {
        const nextState: LoopSearchState = {
          node: seg.toNode,
          cost: nextCost,
          elapsedSeconds: nextElapsed,
          continuousShadeSeconds: nextShadeSeconds,
          parent: current,
          viaSegmentId: seg.segmentId,
        };
        bestByNode.set(seg.toNode, nextState);
        heap.push(nextState, nextCost + h);
      }
    }
  }

  return bestByNode;
}

function findBlockDetour(
  ctx: LoopPlanContext,
  startNode: number,
  goalNode: number,
  maxDetourSeconds: number,
  forbiddenSegments: ReadonlySet<number>,
  loopReferenceSegments: readonly number[],
  startTimestampMs: number,
  maxHops = 5,
): { segments: TimedSegmentTraversal[]; extraPenalty: number } | null {
  interface DetourState {
    node: number;
    hops: number;
    elapsedSeconds: number;
    continuousShadeSeconds: number;
    extraPenalty: number;
    segments: TimedSegmentTraversal[];
    usedSegments: Set<number>;
  }

  const queue: DetourState[] = [
    {
      node: startNode,
      hops: 0,
      elapsedSeconds: 0,
      continuousShadeSeconds: 0,
      extraPenalty: 0,
      segments: [],
      usedSegments: new Set<number>(),
    },
  ];

  let best: DetourState | null = null;
  let head = 0;

  while (head < queue.length) {
    const current = queue[head++];
    if (current.hops >= maxHops) continue;

    for (const seg of ctx.graph.adjacency[current.node]) {
      if (
        forbiddenSegments.has(seg.segmentId) ||
        current.usedSegments.has(seg.segmentId) ||
        !isSegmentAllowed(seg, ctx.preferences)
      ) {
        continue;
      }
      const nextElapsed = current.elapsedSeconds + seg.durationSeconds;
      if (nextElapsed > maxDetourSeconds) continue;

      const arrivalMs = startTimestampMs + current.elapsedSeconds * 1000;
      const { nextShadeSeconds, stepCost } = evaluateSegmentStepCost(
        ctx,
        seg.segmentId,
        seg,
        arrivalMs,
        current.continuousShadeSeconds,
        loopReferenceSegments,
      );
      const nextExtraPenalty =
        current.extraPenalty + (stepCost - seg.durationSeconds);

      const nextSegment: TimedSegmentTraversal = {
        fromNode: current.node,
        toNode: seg.toNode,
        segmentId: seg.segmentId,
        durationSeconds: seg.durationSeconds,
      };
      const nextSegments = [...current.segments, nextSegment];

      if (seg.toNode === goalNode) {
        if (
          !best ||
          nextExtraPenalty < best.extraPenalty - 1e-3 ||
          (Math.abs(nextExtraPenalty - best.extraPenalty) <= 1e-3 &&
            nextElapsed > best.elapsedSeconds)
        ) {
          best = {
            node: seg.toNode,
            hops: current.hops + 1,
            elapsedSeconds: nextElapsed,
            continuousShadeSeconds: nextShadeSeconds,
            extraPenalty: nextExtraPenalty,
            segments: nextSegments,
            usedSegments: current.usedSegments,
          };
        }
        continue;
      }

      if (current.hops + 1 < maxHops) {
        const nextUsed = new Set(current.usedSegments);
        nextUsed.add(seg.segmentId);
        queue.push({
          node: seg.toNode,
          hops: current.hops + 1,
          elapsedSeconds: nextElapsed,
          continuousShadeSeconds: nextShadeSeconds,
          extraPenalty: nextExtraPenalty,
          segments: nextSegments,
          usedSegments: nextUsed,
        });
      }
    }
  }

  return best
    ? { segments: best.segments, extraPenalty: best.extraPenalty }
    : null;
}

export function expandLoopToMinDuration(
  ctx: LoopPlanContext,
  initialSegments: TimedSegmentTraversal[],
  bodyMinSec: number,
  bodyMaxSec: number,
  bodyStartMs: number,
): TimedSegmentTraversal[] {
  const segments = [...initialSegments];
  let totalSec = segments.reduce((sum, s) => sum + s.durationSeconds, 0);

  for (let iter = 0; iter < 30 && totalSec < bodyMinSec; iter++) {
    const usedSegments = new Set<number>(ctx.exitSegmentIds);
    const loopSegmentIds: number[] = [];
    for (const s of segments) {
      usedSegments.add(s.segmentId);
      loopSegmentIds.push(s.segmentId);
    }

    let bestIndex = -1;
    let bestDetour: TimedSegmentTraversal[] | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestGain = 0;
    let elapsedBeforeSegment = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const maxAllowedDetour = bodyMaxSec - totalSec + seg.durationSeconds;
      if (maxAllowedDetour > seg.durationSeconds + 1) {
        const detourResult = findBlockDetour(
          ctx,
          seg.fromNode,
          seg.toNode,
          maxAllowedDetour,
          usedSegments,
          loopSegmentIds,
          bodyStartMs + elapsedBeforeSegment * 1000,
        );
        if (detourResult) {
          const detourSec = detourResult.segments.reduce(
            (sum, d) => sum + d.durationSeconds,
            0,
          );
          const gain = detourSec - seg.durationSeconds;
          if (gain > 1 && totalSec + gain <= bodyMaxSec + 1e-6) {
            const spliceScore = gain - detourResult.extraPenalty;
            if (spliceScore > bestScore) {
              bestScore = spliceScore;
              bestGain = gain;
              bestIndex = i;
              bestDetour = detourResult.segments;
            }
          }
        }
      }
      elapsedBeforeSegment += seg.durationSeconds;
    }

    if (bestIndex === -1 || !bestDetour) break;
    segments.splice(bestIndex, 1, ...bestDetour);
    totalSec += bestGain;
  }

  return segments;
}

interface ScoredLoopCandidate {
  candidate: SunLoopCandidate;
  score: number;
}

function materializeLoopCandidate(
  ctx: LoopPlanContext,
  fullSegments: readonly TimedSegmentTraversal[],
  endpointLegCount: number,
  originPoint: GeoPoint,
  targetSeconds: number,
  departureTimestampMs: number,
): ScoredLoopCandidate | null {
  const metrics = evaluateWalkTraversals(
    ctx.graph,
    fullSegments,
    departureTimestampMs,
    ctx.solarCache,
    ctx.preferences,
    endpointLegCount,
    ctx.sunsetTimestampMs,
  );
  const { terrainPenaltySeconds, ...publicMetrics } = metrics;
  const { steps } = publicMetrics;

  // Verify zero repeated Street Segments in the sunlit body
  const bodySteps =
    endpointLegCount > 0
      ? steps.slice(endpointLegCount, steps.length - endpointLegCount)
      : steps.filter((step) => !step.isEndpointLeg);
  const bodySegments = new Set<number>();
  for (const step of bodySteps) {
    if (bodySegments.has(step.segmentId)) {
      return null;
    }
    bodySegments.add(step.segmentId);
  }

  // Compute compass bearing from origin to the length-weighted centroid of the loop
  const cosLat = Math.cos((originPoint.lat * Math.PI) / 180);
  let weightedNorth = 0;
  let weightedEast = 0;
  for (const step of steps) {
    const midLat = (step.start.lat + step.end.lat) * 0.5;
    const midLon = (step.start.lon + step.end.lon) * 0.5;
    weightedNorth += (midLat - originPoint.lat) * step.lengthMeters;
    weightedEast += (midLon - originPoint.lon) * cosLat * step.lengthMeters;
  }

  // Measure parallel return corridor overlap between outbound and return halves
  const splitIdx = Math.floor(bodySteps.length / 2);
  const firstHalfIds = bodySteps.slice(0, splitIdx).map((s) => s.segmentId);
  let totalParallelPenalty = 0;
  for (let i = splitIdx; i < bodySteps.length; i++) {
    totalParallelPenalty += computeParallelCorridorPenalty(
      bodySteps[i].segmentId,
      bodySteps[i].durationSeconds,
      firstHalfIds,
      ctx.planarSegments,
    );
  }

  const bearingDeg =
    Math.abs(weightedNorth) < 1e-12 && Math.abs(weightedEast) < 1e-12
      ? 0
      : ((Math.atan2(weightedEast, weightedNorth) * 180) / Math.PI + 360) % 360;
  const sector = bearingToSector(bearingDeg);

  const durationErrorRatio =
    Math.abs(metrics.durationSeconds - targetSeconds) /
    Math.max(1, targetSeconds);

  const score =
    publicMetrics.sunlitPercent * 2.0 -
    shadeStretchPenalty(publicMetrics.longestShadeStretchSeconds, 1.5) * 0.2 -
    terrainPenaltySeconds * 0.1 -
    totalParallelPenalty * 0.15 -
    durationErrorRatio * 20;

  return {
    candidate: {
      id: `loop-${sector.toLowerCase()}`,
      label: SECTOR_LABELS[sector],
      sector,
      bearingDeg,
      ...publicMetrics,
    },
    score,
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
  const originNode = findNearestNode(pack, request.origin, graph.spatialIndex);
  const originPoint: GeoPoint = {
    lat: pack.nodeLatE6[originNode] / 1_000_000,
    lon: pack.nodeLonE6[originNode] / 1_000_000,
  };

  const { sunsetTimestampMs } = findDaylightWindow(
    request.departureTimestampMs,
    pack.center.lat,
    pack.center.lon,
  );
  const remainingDaylightSeconds =
    sunsetTimestampMs !== null
      ? Math.max(
          0,
          Math.floor((sunsetTimestampMs - request.departureTimestampMs) / 1000),
        )
      : null;

  const rawTargetSeconds = request.targetDurationMinutes * 60;
  const rawMinDurationSeconds = Math.round(
    rawTargetSeconds * (1 - SUN_LOOP_DURATION_SLACK),
  );
  const rawMaxDurationSeconds = Math.round(
    rawTargetSeconds * (1 + SUN_LOOP_DURATION_SLACK),
  );

  let targetSeconds = rawTargetSeconds;
  let minDurationSeconds = rawMinDurationSeconds;
  let maxDurationSeconds = rawMaxDurationSeconds;
  let cappedAtSunset = false;

  if (request.capAtSunset && remainingDaylightSeconds !== null) {
    if (remainingDaylightSeconds <= 0) {
      return {
        origin: request.origin,
        originNode,
        targetDurationMinutes: request.targetDurationMinutes,
        minDurationSeconds: 0,
        maxDurationSeconds: 0,
        departureTimestampMs: request.departureTimestampMs,
        cappedAtSunset: true,
        sunsetTimestampMs,
        remainingDaylightSeconds: 0,
        candidates: [],
      };
    }

    if (rawMaxDurationSeconds > remainingDaylightSeconds) {
      cappedAtSunset = true;
      maxDurationSeconds = remainingDaylightSeconds;
      targetSeconds = Math.min(rawTargetSeconds, remainingDaylightSeconds);
      minDurationSeconds = Math.min(
        maxDurationSeconds,
        Math.max(
          60,
          Math.round(targetSeconds * (1 - SUN_LOOP_DURATION_SLACK * 2)),
        ),
      );
    }
  }

  const solarCache = createMinuteSolarCache(pack);
  const planarSegments = getPlanarSegments(graph);
  const preferences: WalkPreferences = {
    avoidStairsAndSteepClimbs: request.avoidStairsAndSteepClimbs ?? false,
  };

  const { anchorNode, exitSegments, exitDurationSeconds } =
    findUnavoidableShadedEndpointLeg(
      graph,
      originNode,
      request.departureTimestampMs,
      solarCache,
      preferences,
    );

  const exitSegmentIds = new Set(exitSegments.map((s) => s.segmentId));
  const reverseExitSegments: TimedSegmentTraversal[] = [...exitSegments]
    .reverse()
    .map((s) => ({
      fromNode: s.toNode,
      toNode: s.fromNode,
      segmentId: s.segmentId,
      durationSeconds: getDirectedDurationSeconds(
        graph,
        s.toNode,
        s.fromNode,
        s.segmentId,
      ),
    }));
  const returnExitDurationSeconds = reverseExitSegments.reduce(
    (sum, s) => sum + s.durationSeconds,
    0,
  );
  const totalExitDurationSeconds =
    exitDurationSeconds + returnExitDurationSeconds;

  const ctx: LoopPlanContext = {
    graph,
    planarSegments,
    solarCache,
    exitSegmentIds,
    preferences,
    sunsetTimestampMs,
  };

  const bodyTargetSec = Math.max(60, targetSeconds - totalExitDurationSeconds);
  const bodyMinSec = Math.max(0, minDurationSeconds - totalExitDurationSeconds);
  const bodyMaxSec = Math.max(60, maxDurationSeconds - totalExitDurationSeconds);
  const bodyStartMs = request.departureTimestampMs + exitDurationSeconds * 1000;

  const outboundTree = runShortestTree(
    ctx,
    anchorNode,
    null,
    bodyStartMs,
    0,
    bodyMaxSec * 0.65,
    exitSegmentIds,
    [],
  );

  const anchorPoint: GeoPoint = {
    lat: pack.nodeLatE6[anchorNode] / 1_000_000,
    lon: pack.nodeLonE6[anchorNode] / 1_000_000,
  };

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

  const considerBody = (rawBodySegments: TimedSegmentTraversal[]) => {
    let bodySegments = rawBodySegments;
    let bodyDuration = bodySegments.reduce((s, t) => s + t.durationSeconds, 0);

    if (bodyDuration < bodyMinSec) {
      bodySegments = expandLoopToMinDuration(
        ctx,
        bodySegments,
        bodyMinSec,
        bodyMaxSec,
        bodyStartMs,
      );
      bodyDuration = bodySegments.reduce((s, t) => s + t.durationSeconds, 0);
    }

    const totalDuration = bodyDuration + totalExitDurationSeconds;
    if (
      totalDuration < minDurationSeconds - 1e-6 ||
      totalDuration > maxDurationSeconds + 1e-6
    ) {
      return;
    }

    const fullSegments = [
      ...exitSegments,
      ...bodySegments,
      ...reverseExitSegments,
    ];
    const scored = materializeLoopCandidate(
      ctx,
      fullSegments,
      exitSegments.length,
      originPoint,
      targetSeconds,
      request.departureTimestampMs,
    );
    if (!scored) return;

    const existing = championsBySector.get(scored.candidate.sector);
    if (!existing || scored.score > existing.score) {
      championsBySector.set(scored.candidate.sector, scored);
    }
  };

  const targetRadii = [
    bodyTargetSec * 0.48,
    bodyTargetSec * 0.36,
    bodyTargetSec * 0.56,
  ];

  for (let sIdx = 0; sIdx < COMPASS_SECTORS.length; sIdx++) {
    const sector = COMPASS_SECTORS[sIdx];
    const bucket = nodesBySector.get(sector)!;
    if (bucket.length === 0) continue;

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
      const outboundSegments = reconstructSegments(wp.state, graph);
      const outboundSegmentIds = outboundSegments.map((s) => s.segmentId);
      const forbidden = new Set<number>(exitSegmentIds);
      for (const id of outboundSegmentIds) forbidden.add(id);

      const retGoal = runShortestTree(
        ctx,
        wp.node,
        anchorNode,
        bodyStartMs + wp.state.elapsedSeconds * 1000,
        wp.state.continuousShadeSeconds,
        bodyMaxSec - wp.state.elapsedSeconds,
        forbidden,
        outboundSegmentIds,
      ).get(anchorNode);
      if (retGoal) {
        considerBody([
          ...outboundSegments,
          ...reconstructSegments(retGoal, graph),
        ]);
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

      const leg1 = reconstructSegments(w1.state, graph);
      const leg1Ids = leg1.map((s) => s.segmentId);
      const forbidLeg2 = new Set<number>(exitSegmentIds);
      for (const id of leg1Ids) forbidLeg2.add(id);

      const leg2Goal = runShortestTree(
        ctx,
        w1.node,
        w2.node,
        bodyStartMs + w1.state.elapsedSeconds * 1000,
        w1.state.continuousShadeSeconds,
        bodyMaxSec - w1.state.elapsedSeconds,
        forbidLeg2,
        leg1Ids,
      ).get(w2.node);
      if (leg2Goal) {
        const leg2 = reconstructSegments(leg2Goal, graph);
        const leg12Ids = [...leg1Ids, ...leg2.map((s) => s.segmentId)];
        const forbidLeg3 = new Set<number>(exitSegmentIds);
        for (const id of leg12Ids) forbidLeg3.add(id);

        const elapsed12 = w1.state.elapsedSeconds + leg2Goal.elapsedSeconds;
        const leg3Goal = runShortestTree(
          ctx,
          w2.node,
          anchorNode,
          bodyStartMs + elapsed12 * 1000,
          leg2Goal.continuousShadeSeconds,
          bodyMaxSec - elapsed12,
          forbidLeg3,
          leg12Ids,
        ).get(anchorNode);
        if (leg3Goal) {
          considerBody([
            ...leg1,
            ...leg2,
            ...reconstructSegments(leg3Goal, graph),
          ]);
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
    cappedAtSunset,
    sunsetTimestampMs,
    remainingDaylightSeconds,
    candidates: selectDirectionalChampions(championsBySector),
  };
}
