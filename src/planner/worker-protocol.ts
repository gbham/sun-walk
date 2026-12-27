import {
  createWalkPlanner,
  type CityPackInfo,
  type PlaceSearchRequest,
  type PlaceSearchResult,
  type SunMapSnapshot,
  type SunlitPlaceSuggestion,
  type SunlitSuggestionsRequest,
  type SunnyRoutePlan,
  type SunnyRouteRequest,
  type WalkPlanner,
} from './walk-planner';

export type PlannerWorkerRequest =
  | { id: number; type: 'load-pack'; packBuffer: ArrayBuffer }
  | { id: number; type: 'evaluate-sun-map'; timestampMs: number }
  | { id: number; type: 'plan-sunny-routes'; request: SunnyRouteRequest }
  | { id: number; type: 'search-places'; request: PlaceSearchRequest }
  | {
      id: number;
      type: 'suggest-sunlit-places';
      request: SunlitSuggestionsRequest;
    };

export type PlannerWorkerResponse =
  | { id: number; ok: true; type: 'pack-loaded'; packInfo: CityPackInfo }
  | { id: number; ok: true; type: 'sun-map'; snapshot: SunMapSnapshot }
  | { id: number; ok: true; type: 'sunny-routes'; plan: SunnyRoutePlan }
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
      switch (request.type) {
        case 'load-pack': {
          planner = createWalkPlanner(request.packBuffer);
          return {
            id: request.id,
            ok: true,
            type: 'pack-loaded',
            packInfo: planner.getPackInfo(),
          };
        }
        case 'evaluate-sun-map': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sun-map',
            snapshot: planner.evaluateSunMap(request.timestampMs),
          };
        }
        case 'plan-sunny-routes': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sunny-routes',
            plan: planner.planSunnyRoutes(request.request),
          };
        }
        case 'search-places': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'place-search-results',
            results: planner.searchPlaces(request.request),
          };
        }
        case 'suggest-sunlit-places': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sunlit-suggestions',
            suggestions: planner.suggestSunlitPlaces(request.request),
          };
        }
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
