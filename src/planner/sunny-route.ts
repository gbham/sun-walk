import type {
  CityPack,
  GeoPoint,
  StreetSegmentGeometry,
} from '../city-pack/format';
import { computeSolarPosition } from './solar';
import {
  evaluateSegmentAtSolar,
  azimuthToBin,
  type SunnySide,
} from './segment-sun';

export const WALKING_SPEED_KMH = 4.5;
export const WALKING_SPEED_MPS = WALKING_SPEED_KMH / 3.6; // 1.25 m/s
export const CROSSING_FORGIVENESS_SECONDS = 30;

export type SunnyRouteProfile = 'balanced' | 'sunnier' | 'max-sun';

export interface SunnyRouteRequest {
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
  arrivalTimestampMs: number;
  sunlit: boolean;
  sunnySide: SunnySide;
  hasDualSidewalks: boolean;
  isEndpointLeg: boolean;
}

export interface SunnyRouteCandidate {
  id: string;
  profile: SunnyRouteProfile;
  label: string;
  durationSeconds: number;
  distanceMeters: number;
  sunlitPercent: number;
  longestShadeStretchSeconds: number;
  sunnySideCueCount: number;
  steps: SunnyRouteStep[];
}

export interface SunnyRoutePlan {
  origin: GeoPoint;
  destination: GeoPoint;
  originNode: number;
  destinationNode: number;
  departureTimestampMs: number;
  candidates: SunnyRouteCandidate[];
}

interface AdjacencyEdge {
  segmentId: number;
  toNode: number;
  lengthMeters: number;
  durationSeconds: number;
}

export interface RoutingGraph {
  pack: CityPack;
  segments: readonly StreetSegmentGeometry[];
  adjacency: AdjacencyEdge[][];
}

export function buildRoutingGraph(
  pack: CityPack,
  segments: readonly StreetSegmentGeometry[],
): RoutingGraph {
  const adjacency: AdjacencyEdge[][] = Array.from(
    { length: pack.nodeCount },
    () => [],
  );

  for (let i = 0; i < segments.length; i++) {
    const geom = segments[i];
    const startNode = pack.segmentStartNode[i];
    const endNode = pack.segmentEndNode[i];
    const durationSeconds = geom.lengthMeters / WALKING_SPEED_MPS;

    adjacency[startNode].push({
      segmentId: i,
      toNode: endNode,
      lengthMeters: geom.lengthMeters,
      durationSeconds,
    });
    adjacency[endNode].push({
      segmentId: i,
      toNode: startNode,
      lengthMeters: geom.lengthMeters,
      durationSeconds,
    });
  }

  return { pack, segments, adjacency };
}

function approxDistanceSq(a: GeoPoint, b: GeoPoint): number {
  const cosLat = Math.cos(((a.lat + b.lat) * 0.5 * Math.PI) / 180);
  const dLat = a.lat - b.lat;
  const dLon = (a.lon - b.lon) * cosLat;
  return dLat * dLat + dLon * dLon;
}

function findNearestNode(pack: CityPack, point: GeoPoint): number {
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

interface MinuteSolarCache {
  getSolar(timestampMs: number): { binIndex: number; elevationDeg: number };
}

function createMinuteSolarCache(pack: CityPack): MinuteSolarCache {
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

interface SearchState {
  node: number;
  cost: number;
  elapsedSeconds: number;
  continuousShadeSeconds: number;
  parent: SearchState | null;
  viaSegmentId: number;
}

function shadeStretchPenalty(
  shadeSeconds: number,
  shadeWeight: number,
): number {
  if (shadeSeconds < CROSSING_FORGIVENESS_SECONDS) {
    return 0;
  }
  const minutes = shadeSeconds / 60;
  return shadeWeight * minutes * minutes * 60;
}

function popMinState(queue: SearchState[]): SearchState | undefined {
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

function searchRoute(
  graph: RoutingGraph,
  originNode: number,
  destinationNode: number,
  departureTimestampMs: number,
  shadeWeight: number,
  solarCache: MinuteSolarCache,
  penalizedSegments?: ReadonlySet<number>,
): SearchState | null {
  const { pack, adjacency } = graph;
  const labelsPerNode: SearchState[][] = Array.from(
    { length: pack.nodeCount },
    () => [],
  );
  const queue: SearchState[] = [];

  const startState: SearchState = {
    node: originNode,
    cost: 0,
    elapsedSeconds: 0,
    continuousShadeSeconds: 0,
    parent: null,
    viaSegmentId: -1,
  };
  labelsPerNode[originNode].push(startState);
  queue.push(startState);

  const MAX_LABELS_PER_NODE = 24;

  while (queue.length > 0) {
    const current = popMinState(queue)!;
    if (current.node === destinationNode) {
      return current;
    }

    for (const edge of adjacency[current.node]) {
      // Avoid immediate U-turn onto the same Street Segment
      if (edge.segmentId === current.viaSegmentId) continue;

      const arrivalMs = departureTimestampMs + current.elapsedSeconds * 1000;
      const solar = solarCache.getSolar(arrivalMs);
      const sunState = evaluateSegmentAtSolar(
        pack,
        edge.segmentId,
        solar.binIndex,
        solar.elevationDeg,
      );

      const nextElapsed = current.elapsedSeconds + edge.durationSeconds;
      const nextShade = sunState.sunlit
        ? 0
        : current.continuousShadeSeconds + edge.durationSeconds;

      const shadeDelta = sunState.sunlit
        ? 0
        : shadeStretchPenalty(nextShade, shadeWeight) -
          shadeStretchPenalty(current.continuousShadeSeconds, shadeWeight);

      const overlapMultiplier =
        penalizedSegments && penalizedSegments.has(edge.segmentId) ? 3.0 : 1;

      const nextCost =
        current.cost + (edge.durationSeconds + shadeDelta) * overlapMultiplier;

      const existingLabels = labelsPerNode[edge.toNode];
      let dominated = false;
      for (const label of existingLabels) {
        if (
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
          nextCost <= label.cost + 1e-6 &&
          nextShade <= label.continuousShadeSeconds + 1e-6 &&
          nextElapsed <= label.elapsedSeconds + 1e-6
        ) {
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
        existingLabels.splice(worstIdx, 1);
      }

      const nextState: SearchState = {
        node: edge.toNode,
        cost: nextCost,
        elapsedSeconds: nextElapsed,
        continuousShadeSeconds: nextShade,
        parent: current,
        viaSegmentId: edge.segmentId,
      };
      existingLabels.push(nextState);
      queue.push(nextState);
    }
  }

  return null;
}

function materializeCandidate(
  graph: RoutingGraph,
  goalState: SearchState,
  departureTimestampMs: number,
  solarCache: MinuteSolarCache,
): Omit<SunnyRouteCandidate, 'id' | 'profile' | 'label'> {
  const { pack, segments } = graph;
  const reversed: Array<{ fromNode: number; toNode: number; segmentId: number }> =
    [];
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

  const steps: SunnyRouteStep[] = [];
  let elapsedSeconds = 0;
  let distanceMeters = 0;
  let sunlitSeconds = 0;
  let currentShadeSeconds = 0;
  let longestShadeStretchSeconds = 0;
  let sunnySideCueCount = 0;

  for (const raw of reversed) {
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

    if (sunState.sunlit) {
      sunlitSeconds += durationSeconds;
      currentShadeSeconds = 0;
    } else {
      currentShadeSeconds += durationSeconds;
      if (currentShadeSeconds > longestShadeStretchSeconds) {
        longestShadeStretchSeconds = currentShadeSeconds;
      }
    }

    if (
      geom.hasDualSidewalks &&
      (sunState.sunnySide === 'left' || sunState.sunnySide === 'right')
    ) {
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

  const sunlitPercent =
    elapsedSeconds > 0
      ? Math.round((sunlitSeconds / elapsedSeconds) * 100)
      : 100;

  return {
    durationSeconds: elapsedSeconds,
    distanceMeters,
    sunlitPercent,
    longestShadeStretchSeconds,
    sunnySideCueCount,
    steps,
  };
}

type RawCandidate = Omit<SunnyRouteCandidate, 'id' | 'profile' | 'label'>;

function routeSignature(steps: readonly SunnyRouteStep[]): string {
  return steps.map((s) => s.segmentId).join(',');
}

function isStrictlyDominatedBy(
  candidate: RawCandidate,
  other: RawCandidate,
): boolean {
  const notFaster = other.durationSeconds <= candidate.durationSeconds + 1e-3;
  const notSunnier = other.sunlitPercent >= candidate.sunlitPercent;
  const notLessShade =
    other.longestShadeStretchSeconds <=
    candidate.longestShadeStretchSeconds + 1e-3;
  const strictlyWorseInSome =
    other.durationSeconds < candidate.durationSeconds - 1e-3 ||
    other.sunlitPercent > candidate.sunlitPercent ||
    other.longestShadeStretchSeconds <
      candidate.longestShadeStretchSeconds - 1e-3;
  return notFaster && notSunnier && notLessShade && strictlyWorseInSome;
}

export function planSunnyRoutesOnGraph(
  graph: RoutingGraph,
  request: SunnyRouteRequest,
): SunnyRoutePlan {
  const { pack } = graph;
  const originNode = findNearestNode(pack, request.origin);
  const destinationNode = findNearestNode(pack, request.destination);
  const solarCache = createMinuteSolarCache(pack);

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
          steps: [],
        },
      ],
    };
  }

  const seen = new Map<string, RawCandidate>();

  const addIfUnique = (goal: SearchState | null) => {
    if (!goal) return;
    const candidate = materializeCandidate(
      graph,
      goal,
      request.departureTimestampMs,
      solarCache,
    );
    const sig = routeSignature(candidate.steps);
    if (!seen.has(sig)) {
      seen.set(sig, candidate);
    }
  };

  // Sweep from fastest (0) through Balanced to Max Sun shade weights
  const weights = [0, 0.25, 1.0, 3.0, 10.0, 30.0];
  for (const weight of weights) {
    addIfUnique(
      searchRoute(
        graph,
        originNode,
        destinationNode,
        request.departureTimestampMs,
        weight,
        solarCache,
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
  // look for a distinct non-dominated alternative using a soft segment-overlap penalty.
  if (nonDominated.length === 1) {
    const first = nonDominated[0];
    const usedSegments = new Set(first.steps.map((s) => s.segmentId));
    const altGoal = searchRoute(
      graph,
      originNode,
      destinationNode,
      request.departureTimestampMs,
      2.5,
      solarCache,
      usedSegments,
    );
    if (altGoal) {
      const alt = materializeCandidate(
        graph,
        altGoal,
        request.departureTimestampMs,
        solarCache,
      );
      if (
        routeSignature(alt.steps) !== routeSignature(first.steps) &&
        alt.durationSeconds <= first.durationSeconds * 1.6 &&
        !isStrictlyDominatedBy(alt, first)
      ) {
        nonDominated.push(alt);
      }
    }
  }

  // Sort from fastest (Balanced) to sunniest (Max Sun)
  nonDominated.sort((a, b) => {
    if (Math.abs(a.durationSeconds - b.durationSeconds) > 1e-3) {
      return a.durationSeconds - b.durationSeconds;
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
      return a.durationSeconds - b.durationSeconds;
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

    return {
      id: `${profile}-${idx}`,
      profile,
      label,
      ...c,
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
