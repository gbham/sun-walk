import type { GeoPoint } from '../city-pack/format';
import { findDaylightWindow } from './daylight';
import {
  createMinuteSolarCache,
  evaluateWalkTraversals,
  findNearestNode,
  planSunnyRoutesOnGraph,
  type RoutingGraph,
  type SunnyRouteProfile,
  type WalkCandidate,
  type WalkPreferences,
} from './sunny-route';
import {
  expandLoopToMinDuration,
  getPlanarSegments,
  reconstructSegments,
  runShortestTree,
  SUN_LOOP_DURATION_SLACK,
  type LoopPlanContext,
  type LoopSearchState,
  type TimedSegmentTraversal,
} from './sun-loop';

export interface ReplanSunnyRouteRequest extends WalkPreferences {
  kind: 'sunny-route';
  currentPosition: GeoPoint;
  destination: GeoPoint;
  currentTimestampMs: number;
  preferredProfile?: SunnyRouteProfile;
}

export interface ReplanSunLoopRequest extends WalkPreferences {
  kind: 'sun-loop';
  currentPosition: GeoPoint;
  originalStart: GeoPoint;
  currentTimestampMs: number;
  remainingSeconds: number;
}

export type ReplanWalkRequest =
  | ReplanSunnyRouteRequest
  | ReplanSunLoopRequest;

export type ReplanReturnMode =
  | 'sunny-route'
  | 'loop-budget'
  | 'fastest-sunlit-return';

export interface ReplannedWalk {
  kind: 'sunny-route' | 'sun-loop';
  returnMode: ReplanReturnMode;
  currentPosition: GeoPoint;
  targetPoint: GeoPoint;
  currentTimestampMs: number;
  remainingSeconds: number | null;
  candidate: WalkCandidate | null;
}

function scoreLoopReturn(
  candidate: WalkCandidate,
  targetSeconds: number,
  minSeconds: number,
  maxSeconds: number,
): number {
  const inWindow =
    candidate.durationSeconds >= minSeconds - 1e-6 &&
    candidate.durationSeconds <= maxSeconds + 1e-6;
  const durationError = Math.abs(candidate.durationSeconds - targetSeconds);
  return (
    (inWindow ? 1000 : 0) +
    candidate.sunlitPercent * 4 -
    candidate.longestShadeStretchSeconds * 0.5 -
    durationError * 0.35
  );
}

function buildFastestReturnResult(
  request: ReplanSunLoopRequest,
  fastestReturn: WalkCandidate | null,
): ReplannedWalk {
  return {
    kind: 'sun-loop',
    returnMode: 'fastest-sunlit-return',
    currentPosition: request.currentPosition,
    targetPoint: request.originalStart,
    currentTimestampMs: request.currentTimestampMs,
    remainingSeconds: Math.max(0, request.remainingSeconds),
    candidate: fastestReturn
      ? {
          ...fastestReturn,
          id: 'replan-fastest-return',
          label: 'Fastest Sunlit Return',
        }
      : null,
  };
}

function replanSunLoopOnGraph(
  graph: RoutingGraph,
  request: ReplanSunLoopRequest,
): ReplannedWalk {
  const preferences: WalkPreferences = {
    avoidStairsAndSteepClimbs: request.avoidStairsAndSteepClimbs ?? false,
  };
  const directPlan = planSunnyRoutesOnGraph(graph, {
    origin: request.currentPosition,
    destination: request.originalStart,
    departureTimestampMs: request.currentTimestampMs,
    avoidStairsAndSteepClimbs: preferences.avoidStairsAndSteepClimbs,
  });
  const fastestReturn = directPlan.candidates[0] ?? null;

  if (request.remainingSeconds <= 0 || !fastestReturn) {
    return buildFastestReturnResult(request, fastestReturn);
  }

  const targetSeconds = request.remainingSeconds;
  const minDurationSeconds = Math.round(
    targetSeconds * (1 - SUN_LOOP_DURATION_SLACK),
  );
  const maxDurationSeconds = Math.round(
    targetSeconds * (1 + SUN_LOOP_DURATION_SLACK),
  );

  if (fastestReturn.durationSeconds > maxDurationSeconds) {
    return buildFastestReturnResult(request, fastestReturn);
  }

  const { pack } = graph;
  const { sunsetTimestampMs } = findDaylightWindow(
    request.currentTimestampMs,
    pack.center.lat,
    pack.center.lon,
  );
  const currentNode = findNearestNode(
    pack,
    request.currentPosition,
    graph.spatialIndex,
  );
  const startNode = findNearestNode(
    pack,
    request.originalStart,
    graph.spatialIndex,
  );
  const solarCache = createMinuteSolarCache(pack);
  const planarSegments = getPlanarSegments(graph);
  const ctx: LoopPlanContext = {
    graph,
    planarSegments,
    solarCache,
    exitSegmentIds: new Set<number>(),
    preferences,
    sunsetTimestampMs,
  };

  let bestCandidate: WalkCandidate = fastestReturn;
  let bestScore = scoreLoopReturn(
    bestCandidate,
    targetSeconds,
    minDurationSeconds,
    maxDurationSeconds,
  );

  const considerCandidate = (candidate: WalkCandidate) => {
    if (candidate.durationSeconds > maxDurationSeconds + 1e-6) return;
    const score = scoreLoopReturn(
      candidate,
      targetSeconds,
      minDurationSeconds,
      maxDurationSeconds,
    );
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = candidate;
    }
  };

  const considerSegments = (rawSegments: TimedSegmentTraversal[]) => {
    if (rawSegments.length === 0) return;
    let segments = rawSegments;
    let totalSec = segments.reduce((sum, s) => sum + s.durationSeconds, 0);
    if (totalSec < minDurationSeconds) {
      segments = expandLoopToMinDuration(
        ctx,
        segments,
        minDurationSeconds,
        maxDurationSeconds,
        request.currentTimestampMs,
      );
      totalSec = segments.reduce((sum, s) => sum + s.durationSeconds, 0);
    }
    if (totalSec > maxDurationSeconds + 1e-6) return;

    const evaluated = evaluateWalkTraversals(
      graph,
      segments,
      request.currentTimestampMs,
      solarCache,
      preferences,
      0,
      sunsetTimestampMs,
    );
    considerCandidate({
      id: 'replan-loop-return',
      label: 'Sun Loop Return',
      durationSeconds: evaluated.durationSeconds,
      distanceMeters: evaluated.distanceMeters,
      sunlitPercent: evaluated.sunlitPercent,
      longestShadeStretchSeconds: evaluated.longestShadeStretchSeconds,
      sunnySideCueCount: evaluated.sunnySideCueCount,
      crossesSunset: evaluated.crossesSunset,
      sunsetTimestampMs: evaluated.sunsetTimestampMs,
      postSunsetSeconds: evaluated.postSunsetSeconds,
      steps: evaluated.steps,
    });
  };

  // Consider all direct Sunny Route profiles that fit the remaining clock
  for (const directCandidate of directPlan.candidates) {
    considerCandidate(directCandidate);
  }

  // Try expanding the fastest direct return with sunlit block detours
  if (fastestReturn.steps.length > 0 && fastestReturn.durationSeconds < minDurationSeconds) {
    considerSegments(
      fastestReturn.steps.map((step) => ({
        fromNode: step.fromNode,
        toNode: step.toNode,
        segmentId: step.segmentId,
        durationSeconds: step.durationSeconds,
      })),
    );
  }

  // Try waypoint-detour returns (currentNode -> waypoint -> startNode) when spare time exists
  if (fastestReturn.durationSeconds < minDurationSeconds) {
    const outboundTree = runShortestTree(
      ctx,
      currentNode,
      null,
      request.currentTimestampMs,
      0,
      maxDurationSeconds * 0.65,
      new Set<number>(),
      [],
    );

    const targetRadii = [
      targetSeconds * 0.35,
      targetSeconds * 0.45,
      targetSeconds * 0.55,
    ];
    const pickedNodes = new Set<number>([currentNode, startNode]);
    const waypoints: LoopSearchState[] = [];

    for (const radius of targetRadii) {
      const scoredNodes: Array<{ state: LoopSearchState; diff: number }> = [];
      for (const [node, state] of outboundTree.entries()) {
        if (pickedNodes.has(node) || state.elapsedSeconds <= 0) continue;
        scoredNodes.push({
          state,
          diff: Math.abs(state.elapsedSeconds - radius),
        });
      }
      scoredNodes.sort((a, b) => a.diff - b.diff);
      for (const entry of scoredNodes.slice(0, 4)) {
        pickedNodes.add(entry.state.node);
        waypoints.push(entry.state);
      }
    }

    for (const wp of waypoints) {
      const leg1 = reconstructSegments(wp, graph);
      const leg1Ids = leg1.map((s) => s.segmentId);
      const forbidden = new Set<number>(leg1Ids);
      const leg2Goal = runShortestTree(
        ctx,
        wp.node,
        startNode,
        request.currentTimestampMs + wp.elapsedSeconds * 1000,
        wp.continuousShadeSeconds,
        maxDurationSeconds - wp.elapsedSeconds,
        forbidden,
        leg1Ids,
      ).get(startNode);
      if (leg2Goal) {
        considerSegments([...leg1, ...reconstructSegments(leg2Goal, graph)]);
      }
    }
  }

  return {
    kind: 'sun-loop',
    returnMode: 'loop-budget',
    currentPosition: request.currentPosition,
    targetPoint: request.originalStart,
    currentTimestampMs: request.currentTimestampMs,
    remainingSeconds: targetSeconds,
    candidate: {
      ...bestCandidate,
      id: 'replan-loop-return',
      label: 'Sun Loop Return',
    },
  };
}

export function replanWalkOnGraph(
  graph: RoutingGraph,
  request: ReplanWalkRequest,
): ReplannedWalk {
  if (request.kind === 'sunny-route') {
    const plan = planSunnyRoutesOnGraph(graph, {
      origin: request.currentPosition,
      destination: request.destination,
      departureTimestampMs: request.currentTimestampMs,
      avoidStairsAndSteepClimbs: request.avoidStairsAndSteepClimbs,
    });
    const matched = request.preferredProfile
      ? plan.candidates.find((c) => c.profile === request.preferredProfile)
      : undefined;
    const candidate = matched ?? plan.candidates[0] ?? null;

    return {
      kind: 'sunny-route',
      returnMode: 'sunny-route',
      currentPosition: request.currentPosition,
      targetPoint: request.destination,
      currentTimestampMs: request.currentTimestampMs,
      remainingSeconds: null,
      candidate,
    };
  }

  return replanSunLoopOnGraph(graph, request);
}
