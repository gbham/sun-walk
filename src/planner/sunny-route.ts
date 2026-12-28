import type {
  CityPack,
  GeoPoint,
  StreetSegmentGeometry,
} from '../city-pack/format';
import { computeSolarPosition } from './solar';
import { findDaylightWindow } from './daylight';
import {
  azimuthToBin,
  evaluateSegmentAtSolar,
  hasSunnySideCue,
  type SunnySide,
} from './segment-sun';
import {
  computeDirectedSegmentMetrics,
  computeTerrainPenaltySeconds,
  isSegmentAllowed,
  MAX_WALKING_SPEED_MPS,
  WALKING_SPEED_KMH,
  WALKING_SPEED_MPS,
  type DirectedSegmentMetrics,
  type WalkPreferences,
} from './terrain-pace';
import { MinHeap } from './min-heap';
import {
  createCityPackSpatialIndex,
  type SpatialIndex,
} from './spatial-index';

export { WALKING_SPEED_KMH, WALKING_SPEED_MPS, type WalkPreferences };
export const CROSSING_FORGIVENESS_SECONDS = 30;
const ENDPOINT_LEG_PENALTY_FACTOR = 1.5;
const METERS_PER_DEG_LAT = 111_320;

export type SunnyRouteProfile = 'balanced' | 'sunnier' | 'max-sun';

export interface SunnyRouteRequest extends WalkPreferences {
  origin: GeoPoint;
  destination: GeoPoint;
  departureTimestampMs: number;
}

export interface SunnyRouteStep {
  segmentId: number;
  fromNode: number;
  toNode: number;
  start: GeoPoint;
  end: GeoPoint;
  segmentStart: GeoPoint;
  segmentEnd: GeoPoint;
  lengthMeters: number;
  durationSeconds: number;
  isStairs: boolean;
  arrivalTimestampMs: number;
  sunlit: boolean;
  sunnySide: SunnySide;
  hasDualSidewalks: boolean;
  isEndpointLeg: boolean;
}

export interface WalkMetricsBase {
  durationSeconds: number;
  distanceMeters: number;
  sunlitPercent: number;
  longestShadeStretchSeconds: number;
  sunnySideCueCount: number;
  crossesSunset: boolean;
  sunsetTimestampMs: number | null;
  postSunsetSeconds: number;
  steps: SunnyRouteStep[];
}

export interface WalkCandidate extends WalkMetricsBase {
  id: string;
  label: string;
}

export interface SunnyRouteCandidate extends WalkCandidate {
  profile: SunnyRouteProfile;
}

export interface SunnyRoutePlan {
  origin: GeoPoint;
  destination: GeoPoint;
  originNode: number;
  destinationNode: number;
  departureTimestampMs: number;
  candidates: SunnyRouteCandidate[];
}

interface AdjacentSegment extends DirectedSegmentMetrics {
  segmentId: number;
  toNode: number;
}

export interface RoutingGraph {
  pack: CityPack;
  segments: readonly StreetSegmentGeometry[];
  adjacency: AdjacentSegment[][];
  spatialIndex: SpatialIndex;
  nodeX: Float64Array;
  nodeY: Float64Array;
  invMaxEffectiveSpeedMps: number;
}

export function buildRoutingGraph(
  pack: CityPack,
  segments: readonly StreetSegmentGeometry[],
): RoutingGraph {
  const adjacency: AdjacentSegment[][] = Array.from(
    { length: pack.nodeCount },
    () => [],
  );

  const centerLat = pack.center.lat;
  const centerLon = pack.center.lon;
  const metersPerLon =
    METERS_PER_DEG_LAT * Math.cos((centerLat * Math.PI) / 180);
  const nodeX = new Float64Array(pack.nodeCount);
  const nodeY = new Float64Array(pack.nodeCount);
  for (let i = 0; i < pack.nodeCount; i++) {
    nodeX[i] = (pack.nodeLonE6[i] / 1_000_000 - centerLon) * metersPerLon;
    nodeY[i] = (pack.nodeLatE6[i] / 1_000_000 - centerLat) * METERS_PER_DEG_LAT;
  }

  let maxEffectiveSpeedMps = MAX_WALKING_SPEED_MPS;

  for (let i = 0; i < segments.length; i++) {
    const geom = segments[i];
    const startNode = pack.segmentStartNode[i];
    const endNode = pack.segmentEndNode[i];
    const forward = computeDirectedSegmentMetrics(geom, 'forward');
    const reverse = computeDirectedSegmentMetrics(geom, 'reverse');

    adjacency[startNode].push({
      segmentId: i,
      toNode: endNode,
      ...forward,
    });
    adjacency[endNode].push({
      segmentId: i,
      toNode: startNode,
      ...reverse,
    });

    const straightDist = Math.hypot(
      nodeX[endNode] - nodeX[startNode],
      nodeY[endNode] - nodeY[startNode],
    );
    const minDuration = Math.min(
      forward.durationSeconds,
      reverse.durationSeconds,
    );
    if (minDuration > 0) {
      const ratio = straightDist / minDuration;
      if (ratio > maxEffectiveSpeedMps) {
        maxEffectiveSpeedMps = ratio;
      }
    } else if (straightDist > 0) {
      maxEffectiveSpeedMps = Number.POSITIVE_INFINITY;
    }
  }

  const invMaxEffectiveSpeedMps =
    Number.isFinite(maxEffectiveSpeedMps) && maxEffectiveSpeedMps > 0
      ? 1 / maxEffectiveSpeedMps
      : 0;
  const spatialIndex = createCityPackSpatialIndex(pack, segments);

  return {
    pack,
    segments,
    adjacency,
    spatialIndex,
    nodeX,
    nodeY,
    invMaxEffectiveSpeedMps,
  };
}

export function heuristicSecondsToNode(
  graph: RoutingGraph,
  fromNode: number,
  toNode: number,
): number {
  if (graph.invMaxEffectiveSpeedMps === 0 || fromNode === toNode) return 0;
  const dx = graph.nodeX[fromNode] - graph.nodeX[toNode];
  const dy = graph.nodeY[fromNode] - graph.nodeY[toNode];
  return Math.hypot(dx, dy) * graph.invMaxEffectiveSpeedMps;
}

function approxDistanceSq(a: GeoPoint, b: GeoPoint): number {
  const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180);
  const dLat = a.lat - b.lat;
  const dLon = (a.lon - b.lon) * cosLat;
  return dLat * dLat + dLon * dLon;
}

export function findNearestNode(
  pack: CityPack,
  point: GeoPoint,
  spatialIndex?: SpatialIndex,
): number {
  if (spatialIndex) {
    return spatialIndex.findNearestNode(point);
  }
  let bestNode = 0;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pack.nodeCount; i++) {
    const nodePoint: GeoPoint = {
      lat: pack.nodeLatE6[i] / 1_000_000,
      lon: pack.nodeLonE6[i] / 1_000_000,
    };
    const distSq = approxDistanceSq(point, nodePoint);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestNode = i;
    }
  }
  return bestNode;
}

export interface MinuteSolarCache {
  getSolar(timestampMs: number): { binIndex: number; elevationDeg: number };
}

export function createMinuteSolarCache(pack: CityPack): MinuteSolarCache {
  const cache = new Map<number, { binIndex: number; elevationDeg: number }>();

  return {
    getSolar(timestampMs: number) {
      const minuteBucket = Math.floor(timestampMs / 60_000);
      let entry = cache.get(minuteBucket);
      if (!entry) {
        const minuteTimestampMs = minuteBucket * 60_000;
        const solar = computeSolarPosition(
          minuteTimestampMs,
          pack.center.lat,
          pack.center.lon,
        );
        entry = {
          binIndex: azimuthToBin(solar.azimuthDeg, pack.azimuthBins),
          elevationDeg: solar.elevationDeg,
        };
        cache.set(minuteBucket, entry);
      }
      return entry;
    },
  };
}

export function isNodeInShade(
  graph: RoutingGraph,
  nodeId: number,
  timestampMs: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences,
): boolean {
  const incident = graph.adjacency[nodeId];
  let checkedAllowed = false;
  const solar = solarCache.getSolar(timestampMs);
  for (const segment of incident) {
    if (!isSegmentAllowed(segment, preferences)) continue;
    checkedAllowed = true;
    const sunState = evaluateSegmentAtSolar(
      graph.pack,
      segment.segmentId,
      solar.binIndex,
      solar.elevationDeg,
    );
    if (sunState.sunlit) {
      return false;
    }
  }
  return checkedAllowed;
}

interface SearchState {
  node: number;
  cost: number;
  elapsedSeconds: number;
  continuousShadeSeconds: number;
  hasReachedSun: boolean;
  parent: SearchState | null;
  viaSegmentId: number;
  pruned: boolean;
}

export function shadeStretchPenalty(
  shadeSeconds: number,
  shadeWeight: number,
): number {
  if (shadeSeconds < CROSSING_FORGIVENESS_SECONDS) {
    return 0;
  }
  const minutes = shadeSeconds / 60;
  return shadeWeight * minutes * minutes * 60;
}

function searchRoute(
  graph: RoutingGraph,
  originNode: number,
  destinationNode: number,
  departureTimestampMs: number,
  shadeWeight: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences,
  penalizedSegments?: ReadonlySet<number>,
): SearchState | null {
  const { pack, adjacency } = graph;
  const labelsPerNode = new Map<number, SearchState[]>();
  const heap = new MinHeap<SearchState>();

  const originInShade = isNodeInShade(
    graph,
    originNode,
    departureTimestampMs,
    solarCache,
    preferences,
  );

  const startState: SearchState = {
    node: originNode,
    cost: 0,
    elapsedSeconds: 0,
    continuousShadeSeconds: 0,
    hasReachedSun: !originInShade,
    parent: null,
    viaSegmentId: -1,
    pruned: false,
  };
  labelsPerNode.set(originNode, [startState]);
  heap.push(startState, heuristicSecondsToNode(graph, originNode, destinationNode));

  const MAX_LABELS_PER_NODE = 24;

  while (heap.size > 0) {
    const current = heap.pop()!;
    if (current.pruned) continue;
    if (current.node === destinationNode) {
      return current;
    }

    for (const segment of adjacency[current.node]) {
      // Avoid immediate U-turn onto the same Street Segment
      if (segment.segmentId === current.viaSegmentId) continue;
      // Hard-exclude disallowed segments (e.g. mapped stairs when toggle is active)
      if (!isSegmentAllowed(segment, preferences)) continue;

      const arrivalMs = departureTimestampMs + current.elapsedSeconds * 1000;
      const solar = solarCache.getSolar(arrivalMs);
      const sunState = evaluateSegmentAtSolar(
        pack,
        segment.segmentId,
        solar.binIndex,
        solar.elevationDeg,
      );

      const nextElapsed = current.elapsedSeconds + segment.durationSeconds;
      const nextHasReachedSun = current.hasReachedSun || sunState.sunlit;
      const nextShade = sunState.sunlit
        ? 0
        : current.continuousShadeSeconds + segment.durationSeconds;

      let shadeDelta = 0;
      if (!sunState.sunlit) {
        const enteringShadedDestination =
          segment.toNode === destinationNode &&
          isNodeInShade(
            graph,
            destinationNode,
            arrivalMs,
            solarCache,
            preferences,
          );
        const isEndpointShade =
          !current.hasReachedSun || enteringShadedDestination;

        shadeDelta =
          shadeStretchPenalty(nextShade, shadeWeight) -
          shadeStretchPenalty(current.continuousShadeSeconds, shadeWeight);

        if (isEndpointShade) {
          // Keep Endpoint Legs out of or into Shade as fast on foot as possible,
          // even when shorter than the 30-second street-crossing forgiveness threshold.
          shadeDelta +=
            segment.durationSeconds * ENDPOINT_LEG_PENALTY_FACTOR * shadeWeight;
        }
      }

      const terrainPenalty = computeTerrainPenaltySeconds(segment, preferences);
      const overlapMultiplier =
        penalizedSegments && penalizedSegments.has(segment.segmentId) ? 3.0 : 1;

      const nextCost =
        current.cost +
        (segment.durationSeconds + terrainPenalty + shadeDelta) *
          overlapMultiplier;

      let existingLabels = labelsPerNode.get(segment.toNode);
      if (!existingLabels) {
        existingLabels = [];
        labelsPerNode.set(segment.toNode, existingLabels);
      }

      let dominated = false;
      for (const label of existingLabels) {
        if (
          label.hasReachedSun === nextHasReachedSun &&
          label.cost <= nextCost + 1e-6 &&
          label.continuousShadeSeconds <= nextShade + 1e-6 &&
          label.elapsedSeconds <= nextElapsed + 1e-6
        ) {
          dominated = true;
          break;
        }
      }
      if (dominated) continue;

      // Prune existing labels dominated by the new state
      for (let i = existingLabels.length - 1; i >= 0; i--) {
        const label = existingLabels[i];
        if (
          label.hasReachedSun === nextHasReachedSun &&
          nextCost <= label.cost + 1e-6 &&
          nextShade <= label.continuousShadeSeconds + 1e-6 &&
          nextElapsed <= label.elapsedSeconds + 1e-6
        ) {
          label.pruned = true;
          existingLabels.splice(i, 1);
        }
      }

      if (existingLabels.length >= MAX_LABELS_PER_NODE) {
        let worstIdx = 0;
        for (let i = 1; i < existingLabels.length; i++) {
          if (existingLabels[i].cost > existingLabels[worstIdx].cost) {
            worstIdx = i;
          }
        }
        if (nextCost >= existingLabels[worstIdx].cost) {
          continue;
        }
        existingLabels[worstIdx].pruned = true;
        existingLabels.splice(worstIdx, 1);
      }

      const nextState: SearchState = {
        node: segment.toNode,
        cost: nextCost,
        elapsedSeconds: nextElapsed,
        continuousShadeSeconds: nextShade,
        hasReachedSun: nextHasReachedSun,
        parent: current,
        viaSegmentId: segment.segmentId,
        pruned: false,
      };
      existingLabels.push(nextState);
      heap.push(
        nextState,
        nextCost + heuristicSecondsToNode(graph, segment.toNode, destinationNode),
      );
    }
  }

  return null;
}

export interface SegmentTraversal {
  fromNode: number;
  toNode: number;
  segmentId: number;
}

export interface EvaluatedWalkMetrics extends WalkMetricsBase {
  terrainPenaltySeconds: number;
}

export function evaluateWalkTraversals(
  graph: RoutingGraph,
  traversals: readonly SegmentTraversal[],
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences = {},
  forcedEndpointLegCount = 0,
  knownSunsetTimestampMs?: number | null,
): EvaluatedWalkMetrics {
  const { pack, segments } = graph;
  const sunsetTimestampMs =
    knownSunsetTimestampMs !== undefined
      ? knownSunsetTimestampMs
      : findDaylightWindow(
          departureTimestampMs,
          pack.center.lat,
          pack.center.lon,
        ).sunsetTimestampMs;
  const steps: SunnyRouteStep[] = [];
  let elapsedSeconds = 0;
  let distanceMeters = 0;
  let terrainPenaltySeconds = 0;
  let sunlitSeconds = 0;
  let postSunsetSeconds = 0;
  let currentShadeSeconds = 0;
  let longestShadeStretchSeconds = 0;
  let sunnySideCueCount = 0;

  for (const raw of traversals) {
    const geom = segments[raw.segmentId];
    const directed = graph.adjacency[raw.fromNode].find(
      (adj) => adj.segmentId === raw.segmentId && adj.toNode === raw.toNode,
    );
    const metrics =
      directed ??
      computeDirectedSegmentMetrics(
        geom,
        raw.fromNode === pack.segmentStartNode[raw.segmentId]
          ? 'forward'
          : 'reverse',
      );
    const durationSeconds = metrics.durationSeconds;
    const arrivalTimestampMs = departureTimestampMs + elapsedSeconds * 1000;
    const stepEndTimestampMs = arrivalTimestampMs + durationSeconds * 1000;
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

    const stepPostSunsetSeconds =
      sunsetTimestampMs !== null && stepEndTimestampMs > sunsetTimestampMs
        ? Math.min(
            durationSeconds,
            (stepEndTimestampMs -
              Math.max(arrivalTimestampMs, sunsetTimestampMs)) /
              1000,
          )
        : 0;
    postSunsetSeconds += stepPostSunsetSeconds;

    if (sunState.sunlit && stepPostSunsetSeconds === 0) {
      sunlitSeconds += durationSeconds;
      currentShadeSeconds = 0;
    } else if (sunState.sunlit && stepPostSunsetSeconds > 0) {
      sunlitSeconds += durationSeconds - stepPostSunsetSeconds;
      currentShadeSeconds = stepPostSunsetSeconds;
      if (currentShadeSeconds > longestShadeStretchSeconds) {
        longestShadeStretchSeconds = currentShadeSeconds;
      }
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
      isStairs: metrics.isStairs,
      arrivalTimestampMs,
      sunlit: sunState.sunlit,
      sunnySide: sunState.sunnySide,
      hasDualSidewalks: geom.hasDualSidewalks,
      isEndpointLeg: false,
    });

    elapsedSeconds += durationSeconds;
    distanceMeters += geom.lengthMeters;
    terrainPenaltySeconds += computeTerrainPenaltySeconds(metrics, preferences);
  }

  if (forcedEndpointLegCount > 0) {
    const count = Math.min(forcedEndpointLegCount, steps.length);
    for (let i = 0; i < count; i++) {
      steps[i].isEndpointLeg = true;
      steps[steps.length - 1 - i].isEndpointLeg = true;
    }
  } else {
    // Mark initial and final unbroken Shade stretches as Endpoint Legs
    for (let i = 0; i < steps.length && !steps[i].sunlit; i++) {
      steps[i].isEndpointLeg = true;
    }
    for (let i = steps.length - 1; i >= 0 && !steps[i].sunlit; i--) {
      steps[i].isEndpointLeg = true;
    }
  }

  const sunlitPercent =
    elapsedSeconds > 0
      ? Math.round((sunlitSeconds / elapsedSeconds) * 100)
      : 100;
  const walkEndTimestampMs = departureTimestampMs + elapsedSeconds * 1000;
  const crossesSunset =
    sunsetTimestampMs !== null &&
    departureTimestampMs < sunsetTimestampMs &&
    walkEndTimestampMs > sunsetTimestampMs;

  return {
    durationSeconds: elapsedSeconds,
    distanceMeters,
    terrainPenaltySeconds,
    sunlitPercent,
    longestShadeStretchSeconds,
    sunnySideCueCount,
    crossesSunset,
    sunsetTimestampMs,
    postSunsetSeconds,
    steps,
  };
}

type RawCandidate = EvaluatedWalkMetrics;

function materializeCandidate(
  graph: RoutingGraph,
  goalState: SearchState,
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
  preferences: WalkPreferences,
  sunsetTimestampMs: number | null,
): RawCandidate {
  const reversed: SegmentTraversal[] = [];
  let cursor: SearchState | null = goalState;
  while (cursor && cursor.parent) {
    reversed.push({
      fromNode: cursor.parent.node,
      toNode: cursor.node,
      segmentId: cursor.viaSegmentId,
    });
    cursor = cursor.parent;
  }
  reversed.reverse();

  return evaluateWalkTraversals(
    graph,
    reversed,
    departureTimestampMs,
    solarCache,
    preferences,
    0,
    sunsetTimestampMs,
  );
}

function routeSignature(steps: readonly SunnyRouteStep[]): string {
  return steps.map((s) => s.segmentId).join(',');
}

function candidateEffortSeconds(candidate: RawCandidate): number {
  return candidate.durationSeconds + candidate.terrainPenaltySeconds;
}

function isStrictlyDominatedBy(
  candidate: RawCandidate,
  other: RawCandidate,
): boolean {
  const candidateEffort = candidateEffortSeconds(candidate);
  const otherEffort = candidateEffortSeconds(other);
  const otherNoHigherEffort = otherEffort <= candidateEffort + 1e-3;
  const otherAtLeastAsSunlit = other.sunlitPercent >= candidate.sunlitPercent;
  const otherNoLongerShade =
    other.longestShadeStretchSeconds <=
    candidate.longestShadeStretchSeconds + 1e-3;
  const otherStrictlyBetter =
    otherEffort < candidateEffort - 1e-3 ||
    other.sunlitPercent > candidate.sunlitPercent ||
    other.longestShadeStretchSeconds <
      candidate.longestShadeStretchSeconds - 1e-3;
  return (
    otherNoHigherEffort &&
    otherAtLeastAsSunlit &&
    otherNoLongerShade &&
    otherStrictlyBetter
  );
}

export function planSunnyRoutesOnGraph(
  graph: RoutingGraph,
  request: SunnyRouteRequest,
): SunnyRoutePlan {
  const { pack } = graph;
  const originNode = findNearestNode(pack, request.origin, graph.spatialIndex);
  const destinationNode = findNearestNode(
    pack,
    request.destination,
    graph.spatialIndex,
  );
  const solarCache = createMinuteSolarCache(pack);
  const { sunsetTimestampMs } = findDaylightWindow(
    request.departureTimestampMs,
    pack.center.lat,
    pack.center.lon,
  );

  if (originNode === destinationNode) {
    return {
      origin: request.origin,
      destination: request.destination,
      originNode,
      destinationNode,
      departureTimestampMs: request.departureTimestampMs,
      candidates: [
        {
          id: 'balanced',
          profile: 'balanced',
          label: 'Balanced',
          durationSeconds: 0,
          distanceMeters: 0,
          sunlitPercent: 100,
          longestShadeStretchSeconds: 0,
          sunnySideCueCount: 0,
          crossesSunset: false,
          sunsetTimestampMs,
          postSunsetSeconds: 0,
          steps: [],
        },
      ],
    };
  }

  const seen = new Map<string, RawCandidate>();
  const preferences: WalkPreferences = {
    avoidStairsAndSteepClimbs: request.avoidStairsAndSteepClimbs ?? false,
  };

  const addIfUnique = (goal: SearchState | null) => {
    if (!goal) return;
    const candidate = materializeCandidate(
      graph,
      goal,
      request.departureTimestampMs,
      solarCache,
      preferences,
      sunsetTimestampMs,
    );
    const sig = routeSignature(candidate.steps);
    if (!seen.has(sig)) {
      seen.set(sig, candidate);
    }
  };

  // Sweep from Balanced through Max Sun shade weights (every profile penalizes Shade Stretches)
  const weights = [0.6, 2.0, 6.0, 20.0];
  for (const weight of weights) {
    addIfUnique(
      searchRoute(
        graph,
        originNode,
        destinationNode,
        request.departureTimestampMs,
        weight,
        solarCache,
        preferences,
      ),
    );
  }

  // Prune any strictly dominated candidates (slower, less sunlit, and longer Shade Stretch)
  const rawList = Array.from(seen.values());
  const nonDominated = rawList.filter(
    (candidate, i) =>
      !rawList.some(
        (other, j) => i !== j && isStrictlyDominatedBy(candidate, other),
      ),
  );

  // If only 1 non-dominated route emerged (e.g. a grid with equally fast sunlit corridors),
  // look for a distinct non-dominated alternative using a segment-overlap penalty.
  if (nonDominated.length === 1) {
    const first = nonDominated[0];
    const usedSegments = new Set(first.steps.map((s) => s.segmentId));
    const altGoal = searchRoute(
      graph,
      originNode,
      destinationNode,
      request.departureTimestampMs,
      2.0,
      solarCache,
      preferences,
      usedSegments,
    );
    if (altGoal) {
      const alt = materializeCandidate(
        graph,
        altGoal,
        request.departureTimestampMs,
        solarCache,
        preferences,
        sunsetTimestampMs,
      );
      if (
        routeSignature(alt.steps) !== routeSignature(first.steps) &&
        candidateEffortSeconds(alt) <= candidateEffortSeconds(first) * 1.6 &&
        !isStrictlyDominatedBy(alt, first)
      ) {
        nonDominated.push(alt);
      }
    }
  }

  // Sort from lowest effort (Balanced) to sunniest (Max Sun)
  nonDominated.sort((a, b) => {
    const effortDiff = candidateEffortSeconds(a) - candidateEffortSeconds(b);
    if (Math.abs(effortDiff) > 1e-3) {
      return effortDiff;
    }
    if (a.sunlitPercent !== b.sunlitPercent) {
      return a.sunlitPercent - b.sunlitPercent;
    }
    return b.longestShadeStretchSeconds - a.longestShadeStretchSeconds;
  });

  // Keep at most 3 candidates spanning Balanced -> Max Sun
  let selected = nonDominated;
  if (selected.length > 3) {
    const fastest = selected[0];
    const sunniest = [...selected].sort((a, b) => {
      if (b.sunlitPercent !== a.sunlitPercent) {
        return b.sunlitPercent - a.sunlitPercent;
      }
      if (
        Math.abs(a.longestShadeStretchSeconds - b.longestShadeStretchSeconds) >
        1e-3
      ) {
        return a.longestShadeStretchSeconds - b.longestShadeStretchSeconds;
      }
      return candidateEffortSeconds(a) - candidateEffortSeconds(b);
    })[0];

    const middle = selected.find(
      (c) =>
        routeSignature(c.steps) !== routeSignature(fastest.steps) &&
        routeSignature(c.steps) !== routeSignature(sunniest.steps),
    );
    selected = middle ? [fastest, middle, sunniest] : [fastest, sunniest];
  }

  const candidates: SunnyRouteCandidate[] = selected.map((c, idx) => {
    let profile: SunnyRouteProfile;
    let label: string;
    if (selected.length === 1) {
      profile = 'balanced';
      label = 'Balanced';
    } else if (idx === 0) {
      profile = 'balanced';
      label = 'Balanced';
    } else if (idx === selected.length - 1) {
      profile = 'max-sun';
      label = 'Max Sun';
    } else {
      profile = 'sunnier';
      label = 'Sunnier';
    }

    const { terrainPenaltySeconds: _ignored, ...publicCandidate } = c;
    return {
      id: `${profile}-${idx}`,
      profile,
      label,
      ...publicCandidate,
    };
  });

  return {
    origin: request.origin,
    destination: request.destination,
    originNode,
    destinationNode,
    departureTimestampMs: request.departureTimestampMs,
    candidates,
  };
}
