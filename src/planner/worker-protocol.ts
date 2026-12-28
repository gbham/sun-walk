import {
  createWalkPlanner,
  type CityPackInfo,
  type DaylightTimeline,
  type PlaceSearchRequest,
  type PlaceSearchResult,
  type ReplannedWalk,
  type ReplanWalkRequest,
  type SunLoopPlan,
  type SunLoopRequest,
  type SunMapSnapshot,
  type SunlitPlaceSuggestion,
  type SunlitSuggestionsRequest,
  type SunnyRoutePlan,
  type SunnyRouteRequest,
  type WalkPlanner,
} from './walk-planner';

export type PlannerWorkerRequest =
  | { id: number; type: 'load-pack'; packBuffer: ArrayBuffer }
  | { id: number; type: 'get-daylight-timeline'; referenceTimestampMs: number }
  | { id: number; type: 'evaluate-sun-map'; timestampMs: number }
  | { id: number; type: 'plan-sunny-routes'; request: SunnyRouteRequest }
  | { id: number; type: 'plan-sun-loops'; request: SunLoopRequest }
  | { id: number; type: 'replan-walk'; request: ReplanWalkRequest }
  | { id: number; type: 'search-places'; request: PlaceSearchRequest }
  | {
      id: number;
      type: 'suggest-sunlit-places';
      request: SunlitSuggestionsRequest;
    };

export type PlannerWorkerResponse =
  | { id: number; ok: true; type: 'pack-loaded'; packInfo: CityPackInfo }
  | {
      id: number;
      ok: true;
      type: 'daylight-timeline';
      timeline: DaylightTimeline;
    }
  | { id: number; ok: true; type: 'sun-map'; snapshot: SunMapSnapshot }
  | { id: number; ok: true; type: 'sunny-routes'; plan: SunnyRoutePlan }
  | { id: number; ok: true; type: 'sun-loops'; plan: SunLoopPlan }
  | { id: number; ok: true; type: 'replanned-walk'; result: ReplannedWalk }
  | {
      id: number;
      ok: true;
      type: 'place-search-results';
      results: PlaceSearchResult[];
    }
  | {
      id: number;
      ok: true;
      type: 'sunlit-suggestions';
      suggestions: SunlitPlaceSuggestion[];
    }
  | { id: number; ok: false; error: string };

export function createPlannerWorkerHandler(): (
  request: PlannerWorkerRequest,
) => PlannerWorkerResponse {
  let planner: WalkPlanner | null = null;

  return (request: PlannerWorkerRequest): PlannerWorkerResponse => {
    try {
      if (request.type === 'load-pack') {
        planner = createWalkPlanner(request.packBuffer);
        return {
          id: request.id,
          ok: true,
          type: 'pack-loaded',
          packInfo: planner.getPackInfo(),
        };
      }

      if (!planner) {
        return {
          id: request.id,
          ok: false,
          error: 'City Pack is not loaded yet',
        };
      }

      switch (request.type) {
        case 'get-daylight-timeline':
          return {
            id: request.id,
            ok: true,
            type: 'daylight-timeline',
            timeline: planner.getDaylightTimeline(request.referenceTimestampMs),
          };
        case 'evaluate-sun-map':
          return {
            id: request.id,
            ok: true,
            type: 'sun-map',
            snapshot: planner.evaluateSunMap(request.timestampMs),
          };
        case 'plan-sunny-routes':
          return {
            id: request.id,
            ok: true,
            type: 'sunny-routes',
            plan: planner.planSunnyRoutes(request.request),
          };
        case 'plan-sun-loops':
          return {
            id: request.id,
            ok: true,
            type: 'sun-loops',
            plan: planner.planSunLoops(request.request),
          };
        case 'replan-walk':
          return {
            id: request.id,
            ok: true,
            type: 'replanned-walk',
            result: planner.replanWalk(request.request),
          };
        case 'search-places':
          return {
            id: request.id,
            ok: true,
            type: 'place-search-results',
            results: planner.searchPlaces(request.request),
          };
        case 'suggest-sunlit-places':
          return {
            id: request.id,
            ok: true,
            type: 'sunlit-suggestions',
            suggestions: planner.suggestSunlitPlaces(request.request),
          };
      }
    } catch (err) {
      return {
        id: request.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
